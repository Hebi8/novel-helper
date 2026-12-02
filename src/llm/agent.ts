// Streaming tool-calling client for Anthropic Messages API and OpenAI-compatible
// Chat Completions endpoints. Reuses the pluggable HttpStreamTransport so iOS
// WKWebView runs requests through Swift URLSession without CORS failures.

import { estimateTokens, type Usage } from '../core/usage';
import { ANTHROPIC_VERSION, type HttpRequest, type Protocol, redact } from './client';
import type { ProviderId } from './providers';
import { readSse } from './sse';
import { fetchStreamTransport, type HttpStreamTransport } from './transport';

export type ThoughtLevel = 'off' | 'low' | 'medium' | 'high';

export interface AgentToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface AgentToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	rawArguments: string;
	parseError?: string;
}

export interface AgentToolResult {
	toolCallId: string;
	name: string;
	content: string;
	isError?: boolean;
}

export type AgentMessage =
	| { role: 'user'; text: string }
	| {
			role: 'assistant';
			text: string;
			thinking?: string;
			thinkingSignature?: string;
			toolCalls: AgentToolCall[];
	  }
	| { role: 'tool'; results: AgentToolResult[] };

export interface AgentStepRequest {
	provider: ProviderId;
	protocol: Protocol;
	baseUrl: string;
	apiKey?: string;
	model: string;
	system: string;
	messages: readonly AgentMessage[];
	tools: readonly AgentToolDefinition[];
	thoughtLevel: ThoughtLevel;
	maxTokens?: number;
	maxTokensField?: 'max_tokens' | 'max_completion_tokens';
	extraBody?: Record<string, unknown>;
	timeoutMs?: number;
	transport?: HttpStreamTransport;
}

export interface AgentStepCallbacks {
	signal?: AbortSignal;
	onTextDelta?(text: string): void;
	onThoughtDelta?(text: string): void;
	onToolCallStart?(call: { id: string; name: string }): void;
}

export type AgentStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'cancelled';

export interface AgentStepResult {
	message: Extract<AgentMessage, { role: 'assistant' }>;
	stopReason: AgentStopReason;
	usage?: Usage;
}

const DEFAULT_AGENT_MAX_TOKENS = 4096;
const DEFAULT_AGENT_TIMEOUT_MS = 120_000;

const ANTHROPIC_THINKING_BUDGET: Record<Exclude<ThoughtLevel, 'off'>, number> = {
	low: 2048,
	medium: 6144,
	high: 12288,
};

function count(value: unknown): number | undefined {
	return typeof value === 'number' ? value : undefined;
}

function known(usage: Usage): Usage {
	return Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));
}

function errorMessage(body: string): string {
	try {
		const json = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
		const message = (typeof json?.error === 'object' && json.error ? json.error.message : json?.error) ?? json?.message;
		if (typeof message === 'string') {
			return message;
		}
	} catch {
		// Fall through to raw body slice.
	}
	return body.slice(0, 300);
}

function describeError(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}
	const cause = error.cause instanceof Error ? error.cause.message : error.cause;
	return cause ? `${error.message} (${cause})` : error.message;
}

function parseToolArguments(raw: string, fallback?: Record<string, unknown>): { arguments: Record<string, unknown>; rawArguments: string; parseError?: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		const base = fallback ?? {};
		return { arguments: base, rawArguments: JSON.stringify(base) };
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return { arguments: parsed as Record<string, unknown>, rawArguments: trimmed };
		}
		return { arguments: {}, rawArguments: trimmed, parseError: 'tool arguments must be a JSON object' };
	} catch (error) {
		return {
			arguments: {},
			rawArguments: trimmed,
			parseError: error instanceof Error ? error.message : String(error),
		};
	}
}

export function buildAgentHttpRequest(req: AgentStepRequest): HttpRequest {
	const base = req.baseUrl.replace(/\/+$/, '');
	const baseMaxTokens = req.maxTokens ?? DEFAULT_AGENT_MAX_TOKENS;
	let request: HttpRequest;

	if (req.protocol === 'anthropic') {
		const thinkingBudget = req.thoughtLevel === 'off' ? undefined : ANTHROPIC_THINKING_BUDGET[req.thoughtLevel];
		const maxTokens = thinkingBudget ? Math.max(baseMaxTokens, thinkingBudget + 4096) : baseMaxTokens;
		const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

		for (const msg of req.messages) {
			if (msg.role === 'user') {
				anthropicMessages.push({
					role: 'user',
					content: [{ type: 'text', text: msg.text }],
				});
			} else if (msg.role === 'assistant') {
				const blocks: Array<Record<string, unknown>> = [];
				if (msg.thinking && msg.thinkingSignature) {
					blocks.push({ type: 'thinking', thinking: msg.thinking, signature: msg.thinkingSignature });
				}
				if (msg.text) {
					blocks.push({ type: 'text', text: msg.text });
				}
				for (const call of msg.toolCalls) {
					blocks.push({
						type: 'tool_use',
						id: call.id,
						name: call.name,
						input: call.arguments,
					});
				}
				if (!blocks.length) {
					blocks.push({ type: 'text', text: '' });
				}
				anthropicMessages.push({ role: 'assistant', content: blocks });
			} else {
				anthropicMessages.push({
					role: 'user',
					content: msg.results.map((result) => ({
						type: 'tool_result',
						tool_use_id: result.toolCallId,
						content: result.content,
						...(result.isError ? { is_error: true } : {}),
					})),
				});
			}
		}

		// Place an ephemeral cache breakpoint on the conversation tail (last user/tool_result block).
		for (let i = anthropicMessages.length - 1; i >= 0; i--) {
			const message = anthropicMessages[i];
			if (message.role === 'user' && message.content.length > 0) {
				message.content[message.content.length - 1].cache_control = { type: 'ephemeral' };
				break;
			}
		}

		request = {
			url: `${base}/v1/messages`,
			headers: {
				'content-type': 'application/json',
				'anthropic-version': ANTHROPIC_VERSION,
				...(req.apiKey ? { 'x-api-key': req.apiKey } : {}),
			},
			body: {
				model: req.model,
				max_tokens: maxTokens,
				stream: true,
				system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
				messages: anthropicMessages,
				...(req.tools.length
					? {
							tools: req.tools.map((tool) => ({
								name: tool.name,
								description: tool.description,
								input_schema: tool.inputSchema,
							})),
						}
					: {}),
				thinking: thinkingBudget ? { type: 'enabled', budget_tokens: thinkingBudget } : { type: 'disabled' },
			},
		};
	} else {
		const openaiMessages: Array<Record<string, unknown>> = [{ role: 'system', content: req.system }];
		for (const msg of req.messages) {
			if (msg.role === 'user') {
				openaiMessages.push({ role: 'user', content: msg.text });
			} else if (msg.role === 'assistant') {
				const entry: Record<string, unknown> = {
					role: 'assistant',
					content: msg.text || (msg.toolCalls.length ? null : ''),
				};
				if (msg.thinking !== undefined && msg.thinking !== '') {
					entry.reasoning_content = msg.thinking;
				}
				if (msg.toolCalls.length) {
					entry.tool_calls = msg.toolCalls.map((call) => ({
						id: call.id,
						type: 'function',
						function: { name: call.name, arguments: call.rawArguments },
					}));
				}
				openaiMessages.push(entry);
			} else {
				for (const result of msg.results) {
					openaiMessages.push({
						role: 'tool',
						tool_call_id: result.toolCallId,
						content: result.content,
					});
				}
			}
		}

		const thinkingFields: Record<string, unknown> = {};
		if (req.provider === 'openai') {
			thinkingFields.reasoning_effort = req.thoughtLevel === 'off' ? 'none' : req.thoughtLevel;
		} else if (req.provider === 'deepseek') {
			thinkingFields.thinking = { type: req.thoughtLevel === 'off' ? 'disabled' : 'enabled' };
		} else if (req.provider === 'gemini' && req.thoughtLevel !== 'off') {
			thinkingFields.reasoning_effort = req.thoughtLevel;
		}

		request = {
			url: `${base}/chat/completions`,
			headers: {
				'content-type': 'application/json',
				...(req.apiKey ? { authorization: `Bearer ${req.apiKey}` } : {}),
			},
			body: {
				model: req.model,
				stream: true,
				stream_options: { include_usage: true },
				...(req.maxTokensField ? { [req.maxTokensField]: baseMaxTokens } : {}),
				messages: openaiMessages,
				...(req.tools.length
					? {
							tools: req.tools.map((tool) => ({
								type: 'function',
								function: {
									name: tool.name,
									description: tool.description,
									parameters: tool.inputSchema,
								},
							})),
						}
					: {}),
				...thinkingFields,
			},
		};
	}

	if (req.extraBody) {
		for (const [key, value] of Object.entries(req.extraBody)) {
			if (value === null) {
				delete request.body[key];
			} else {
				request.body[key] = value;
			}
		}
	}
	return request;
}

interface AnthropicPendingTool {
	id: string;
	name: string;
	rawJson: string;
	initialInput?: Record<string, unknown>;
}

interface OpenAIPendingTool {
	id: string;
	name: string;
	rawJson: string;
	announced: boolean;
}

export async function streamAgentStep(req: AgentStepRequest, callbacks: AgentStepCallbacks = {}): Promise<AgentStepResult> {
	const signal = callbacks.signal;
	if (signal?.aborted) {
		return { message: { role: 'assistant', text: '', toolCalls: [] }, stopReason: 'cancelled' };
	}

	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal?.addEventListener('abort', onAbort, { once: true });
	const timeoutMs = req.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);

	const send = req.transport ?? fetchStreamTransport;
	const usage: Usage = {};
	let answered = false;
	let text = '';
	let thinking = '';
	let thinkingSignature = '';
	let stopReason: AgentStopReason = 'end_turn';

	const anthropicTools = new Map<number, AnthropicPendingTool>();
	const anthropicToolOrder: number[] = [];
	const openaiTools = new Map<number, OpenAIPendingTool>();

	const finalizeMessage = (): Extract<AgentMessage, { role: 'assistant' }> => {
		const toolCalls: AgentToolCall[] = [];
		if (req.protocol === 'anthropic') {
			for (const idx of anthropicToolOrder) {
				const pending = anthropicTools.get(idx);
				if (!pending) {
					continue;
				}
				const parsed = parseToolArguments(pending.rawJson, pending.initialInput);
				toolCalls.push({
					id: pending.id,
					name: pending.name,
					arguments: parsed.arguments,
					rawArguments: parsed.rawArguments,
					...(parsed.parseError ? { parseError: parsed.parseError } : {}),
				});
			}
		} else {
			const indices = [...openaiTools.keys()].sort((a, b) => a - b);
			for (const idx of indices) {
				const pending = openaiTools.get(idx)!;
				const parsed = parseToolArguments(pending.rawJson);
				toolCalls.push({
					id: pending.id || `call_${idx}`,
					name: pending.name,
					arguments: parsed.arguments,
					rawArguments: parsed.rawArguments,
					...(parsed.parseError ? { parseError: parsed.parseError } : {}),
				});
			}
		}
		return {
			role: 'assistant',
			text,
			...(thinking ? { thinking } : {}),
			...(thinkingSignature ? { thinkingSignature } : {}),
			toolCalls,
		};
	};

	try {
		const { url, headers, body } = buildAgentHttpRequest(req);
		const response = await send({
			url,
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`HTTP ${response.status}: ${errorMessage(await response.text())}`);
		}
		if (!response.body) {
			throw new Error('response has no body');
		}
		answered = true;

		for await (const event of readSse(response.body)) {
			if (signal?.aborted) {
				break;
			}
			if (req.protocol === 'anthropic') {
				const json = JSON.parse(event.data) as Record<string, unknown>;
				if (json.type === 'error') {
					const err = json.error as { message?: string } | undefined;
					throw new Error(err?.message ?? event.data);
				}
				if (json.type === 'message_start') {
					const msg = json.message as { usage?: Record<string, unknown> } | undefined;
					if (msg?.usage) {
						Object.assign(
							usage,
							known({
								input: count(msg.usage.input_tokens),
								cacheRead: count(msg.usage.cache_read_input_tokens),
								cacheWrite: count(msg.usage.cache_creation_input_tokens),
							}),
						);
					}
				} else if (json.type === 'content_block_start') {
					const index = typeof json.index === 'number' ? json.index : anthropicToolOrder.length;
					const block = json.content_block as Record<string, unknown> | undefined;
					if (block?.type === 'tool_use') {
						const id = typeof block.id === 'string' ? block.id : `toolu_${index}`;
						const name = typeof block.name === 'string' ? block.name : '';
						const initialInput =
							block.input && typeof block.input === 'object' && !Array.isArray(block.input) && Object.keys(block.input).length > 0
								? (block.input as Record<string, unknown>)
								: undefined;
						anthropicTools.set(index, { id, name, rawJson: '', initialInput });
						anthropicToolOrder.push(index);
						callbacks.onToolCallStart?.({ id, name });
					}
				} else if (json.type === 'content_block_delta') {
					const index = typeof json.index === 'number' ? json.index : 0;
					const delta = json.delta as Record<string, unknown> | undefined;
					if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
						text += delta.text;
						callbacks.onTextDelta?.(delta.text);
					} else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
						thinking += delta.thinking;
						callbacks.onThoughtDelta?.(delta.thinking);
					} else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
						thinkingSignature += delta.signature;
					} else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
						const tool = anthropicTools.get(index);
						if (tool) {
							tool.rawJson += delta.partial_json;
						}
					}
				} else if (json.type === 'message_delta') {
					const delta = json.delta as { stop_reason?: string } | undefined;
					const msgUsage = json.usage as Record<string, unknown> | undefined;
					if (msgUsage) {
						Object.assign(usage, known({ output: count(msgUsage.output_tokens) }));
					}
					if (delta?.stop_reason === 'tool_use') {
						stopReason = 'tool_use';
					} else if (delta?.stop_reason === 'max_tokens') {
						stopReason = 'max_tokens';
					} else if (delta?.stop_reason === 'refusal') {
						stopReason = 'refusal';
					} else if (delta?.stop_reason === 'end_turn') {
						stopReason = 'end_turn';
					}
				}
			} else {
				if (event.data === '[DONE]') {
					break;
				}
				const json = JSON.parse(event.data) as Record<string, unknown>;
				if (json.error) {
					const err = json.error as { message?: string };
					throw new Error(err.message ?? JSON.stringify(json.error));
				}
				const choices = json.choices as
					| Array<{
							delta?: {
								content?: unknown;
								reasoning_content?: unknown;
								reasoning?: unknown;
								tool_calls?: Array<{
									index?: number;
									id?: string;
									function?: { name?: string; arguments?: string };
								}>;
							};
							finish_reason?: string | null;
					  }>
					| undefined;
				const choice = choices?.[0];
				const delta = choice?.delta;
				if (delta) {
					const thoughtChunk =
						typeof delta.reasoning_content === 'string'
							? delta.reasoning_content
							: typeof delta.reasoning === 'string'
								? delta.reasoning
								: '';
					if (thoughtChunk) {
						thinking += thoughtChunk;
						callbacks.onThoughtDelta?.(thoughtChunk);
					}
					if (typeof delta.content === 'string' && delta.content) {
						text += delta.content;
						callbacks.onTextDelta?.(delta.content);
					}
					if (Array.isArray(delta.tool_calls)) {
						for (const callDelta of delta.tool_calls) {
							const index = typeof callDelta.index === 'number' ? callDelta.index : 0;
							let pending = openaiTools.get(index);
							if (!pending) {
								pending = { id: callDelta.id ?? '', name: '', rawJson: '', announced: false };
								openaiTools.set(index, pending);
							}
							if (typeof callDelta.id === 'string' && callDelta.id) {
								pending.id = callDelta.id;
							}
							if (typeof callDelta.function?.name === 'string' && callDelta.function.name) {
								pending.name += callDelta.function.name;
							}
							if (typeof callDelta.function?.arguments === 'string') {
								pending.rawJson += callDelta.function.arguments;
							}
							if (!pending.announced && pending.name) {
								pending.announced = true;
								callbacks.onToolCallStart?.({ id: pending.id || `call_${index}`, name: pending.name });
							}
						}
					}
				}
				if (choice?.finish_reason) {
					if (choice.finish_reason === 'tool_calls') {
						stopReason = 'tool_use';
					} else if (choice.finish_reason === 'length') {
						stopReason = 'max_tokens';
					} else if (choice.finish_reason === 'content_filter') {
						stopReason = 'refusal';
					} else if (choice.finish_reason === 'stop') {
						stopReason = 'end_turn';
					}
				}
				const rawUsage = json.usage as Record<string, unknown> | undefined;
				const prompt = count(rawUsage?.prompt_tokens);
				if (prompt !== undefined && rawUsage) {
					const details = rawUsage.prompt_tokens_details as Record<string, unknown> | undefined;
					const cacheRead = count(rawUsage.prompt_cache_hit_tokens) ?? count(details?.cached_tokens);
					const cacheWrite = count(details?.cache_write_tokens);
					Object.assign(
						usage,
						known({
							input: prompt - (cacheRead ?? 0) - (cacheWrite ?? 0),
							cacheRead,
							cacheWrite,
							output: count(rawUsage.completion_tokens),
						}),
					);
				}
			}
		}
	} catch (error) {
		if (signal?.aborted) {
			if (answered && usage.input !== undefined && usage.output === undefined) {
				usage.output = estimateTokens(text + thinking);
				usage.outputEstimated = true;
			}
			return {
				message: finalizeMessage(),
				stopReason: 'cancelled',
				usage: answered ? usage : undefined,
			};
		}
		const message = timedOut ? `no complete answer within ${timeoutMs} ms` : describeError(error);
		throw new Error(redact(message, req.apiKey));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
		controller.abort();
	}

	if (signal?.aborted) {
		if (answered && usage.input !== undefined && usage.output === undefined) {
			usage.output = estimateTokens(text + thinking);
			usage.outputEstimated = true;
		}
		return {
			message: finalizeMessage(),
			stopReason: 'cancelled',
			usage: answered ? usage : undefined,
		};
	}

	const message = finalizeMessage();
	if (message.toolCalls.length > 0 && stopReason === 'end_turn') {
		stopReason = 'tool_use';
	}
	if (answered && usage.input !== undefined && usage.output === undefined) {
		usage.output = estimateTokens(text + thinking);
		usage.outputEstimated = true;
	}
	return { message, stopReason, usage: answered ? usage : undefined };
}
