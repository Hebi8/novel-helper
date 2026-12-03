import * as assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import {
	ApiAssistant,
	isAutoAllowedWritePath,
	repairMessageHistory,
	sliceMessageHistory,
	type BookHostAdapter,
	type BookHostEntry,
	type BookHostStat,
} from '../core/apiAssistant';
import { changeKind, MAX_FILE_BYTES, type Change, type SnapshotRecord } from '../core/snapshot';
import { assistantUsageKey, type Usage } from '../core/usage';
import { buildAgentHttpRequest, streamAgentStep, type AgentMessage } from '../llm/agent';
import type { ProviderId } from '../llm/providers';
import { fetchStreamTransport, type HttpStreamTransport } from '../llm/transport';
import { createMemoryIosBridge, type MemoryIosBridge } from '../mobile/mockBridge';
import { MobileSnapshotStore, MobileUsageStore } from '../mobile/stores';
import { base64ToBytes, dirnamePath, joinPath, normalizePosixPath } from '../mobile/utils';
import { defaults, type Settings } from '../shared/defaults';
import type { AssistantEvent } from '../shared/assistant';
import { fakeServer, OPENAI_END, OPENAI_START, openaiText, openaiUsage, stream } from './fakeServer';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => {
	await Promise.all(servers.map((s) => s.close()));
});

async function serve(respond: Parameters<typeof fakeServer>[0]) {
	const server = await fakeServer(respond);
	servers.push(server);
	return server;
}

function redirectTransport(baseUrl: string): HttpStreamTransport {
	return (req) => {
		const parsed = new URL(req.url);
		const target = new URL(baseUrl);
		parsed.protocol = target.protocol;
		parsed.host = target.host;
		return fetchStreamTransport({ ...req, url: parsed.toString() });
	};
}

interface Harness {
	root: string;
	bridge: MemoryIosBridge;
	settings: Settings;
	usageStore: MobileUsageStore;
	snapshots: MobileSnapshotStore;
	assistant: ApiAssistant;
	events: AssistantEvent[];
	recordedUsage: Array<{ modelKey: string; usage: Usage; cost: number | undefined }>;
	changedPaths: string[][];
}

async function createHarness(options: {
	serverUrl: string;
	files?: Record<string, string | Uint8Array>;
	settings?: Partial<Settings>;
	secrets?: Partial<Record<ProviderId, string>>;
}): Promise<Harness> {
	const root = '/iCloud/Documents/test-book';
	const seeded: Record<string, string | Uint8Array> = {
		[`${root}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '测试书', language: 'zh' }),
		[`${root}/正文/第1章.md`]: '# 第1章\n\n第一段。\n第二段。\n',
		[`${root}/设定/林小满.md`]: '---\ntype: 人物\n---\n\n年轻记者。\n',
		...Object.fromEntries(Object.entries(options.files ?? {}).map(([rel, val]) => [`${root}/${rel}`, val])),
	};
	const bridge = createMemoryIosBridge({
		files: seeded,
		secrets: { anthropic: 'sk-ant-test', deepseek: 'sk-ds-test', openai: 'sk-oai-test', ...options.secrets },
	});
	const settings: Settings = { ...defaults, ...options.settings };
	const usageStore = new MobileUsageStore(bridge);
	await usageStore.load();
	const snapshots = new MobileSnapshotStore(
		root,
		bridge,
		() => settings['assistant.snapshots.keep'],
		() => settings['snapshots.keep'],
	);

	const recordedUsage: Harness['recordedUsage'] = [];
	const changedPaths: string[][] = [];
	let sessionJson: string | undefined;
	let selectedOptions: Record<string, string> | undefined;

	const abs = (rel: string) => (rel ? joinPath(root, rel) : normalizePosixPath(root));

	const adapter: BookHostAdapter = {
		names: async () => ({ language: 'zh', chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'], book: '全书' }),
		settings: () => settings,
		getKey: async (provider) => (await bridge.secretsGet?.(provider)) ?? undefined,
		hasKey: (provider) => bridge.secretsHas(provider),
		transport: redirectTransport(options.serverUrl),

		async stat(rel): Promise<BookHostStat> {
			const st = await bridge.fsLstat(abs(rel));
			return { exists: st.exists, isFile: st.isFile, isDirectory: st.isDirectory, isSymbolicLink: st.isSymbolicLink };
		},
		async readdir(rel): Promise<BookHostEntry[]> {
			try {
				return await bridge.fsReaddir(abs(rel));
			} catch {
				return [];
			}
		},
		async readBytes(rel): Promise<Uint8Array | undefined> {
			const res = await bridge.fsReadFile(abs(rel));
			return res.exists && res.base64 !== undefined ? base64ToBytes(res.base64) : undefined;
		},
		async writeTextAtomic(rel, text, writeOpts): Promise<void> {
			const target = abs(rel);
			await bridge.fsMkdir(dirnamePath(target), true);
			await bridge.fsWriteFileAtomic(target, {
				utf8: text,
				...(writeOpts?.exclusive ? { exclusive: true } : {}),
				...(writeOpts?.expectedSha256 !== undefined ? { expectedSha256: writeOpts.expectedSha256 } : {}),
			});
		},
		async moveExclusive(fromPath, toPath): Promise<void> {
			const target = abs(toPath);
			await bridge.fsMkdir(dirnamePath(target), true);
			await bridge.fsRenameExclusive(abs(fromPath), target);
		},
		async trash(rel, trashOpts): Promise<void> {
			await bridge.fsTrash(abs(rel), trashOpts);
		},
		async beginTurnSnapshot(title): Promise<SnapshotRecord> {
			return snapshots.begin({ kind: 'turn', title });
		},
		async finishTurnSnapshot(id): Promise<Change[]> {
			return snapshots.finish(id);
		},
		async loadSession() {
			return sessionJson;
		},
		async saveSession(json) {
			sessionJson = json;
		},
		async recordUsage(modelKey, usage, cost) {
			recordedUsage.push({ modelKey, usage, cost });
			await usageStore.add(modelKey, usage, cost);
		},
		async loadSelectedOptions() {
			return selectedOptions;
		},
		async saveSelectedOptions(selected) {
			selectedOptions = { ...selected };
		},
		async onFilesChanged(paths) {
			changedPaths.push([...paths]);
		},
	};

	const assistant = new ApiAssistant(adapter);
	await assistant.load();
	const events: AssistantEvent[] = [];
	assistant.onChanged((event) => events.push(event));
	return { root, bridge, settings, usageStore, snapshots, assistant, events, recordedUsage, changedPaths };
}

function anthropicToolTurn(options: {
	thinking?: string;
	signature?: string;
	text?: string;
	tools?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
	stopReason?: string;
	inputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	outputTokens?: number;
}): string[] {
	const steps: string[] = [
		`event: message_start\ndata: ${JSON.stringify({
			type: 'message_start',
			message: {
				id: 'msg_test',
				type: 'message',
				role: 'assistant',
				content: [],
				usage: {
					input_tokens: options.inputTokens ?? 100,
					cache_read_input_tokens: options.cacheRead ?? 200,
					cache_creation_input_tokens: options.cacheWrite ?? 50,
					output_tokens: 1,
				},
			},
		})}\n\n`,
	];
	let idx = 0;
	if (options.thinking !== undefined) {
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: options.thinking } })}\n\n`,
		);
		if (options.signature) {
			steps.push(
				`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: options.signature } })}\n\n`,
			);
		}
		steps.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`);
		idx++;
	}
	if (options.text) {
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: options.text } })}\n\n`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
		);
		idx++;
	}
	for (const tool of options.tools ?? []) {
		const raw = JSON.stringify(tool.input);
		const mid = Math.max(1, Math.floor(raw.length / 2));
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(0, mid) } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(mid) } })}\n\n`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
		);
		idx++;
	}
	steps.push(
		`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: options.stopReason ?? (options.tools?.length ? 'tool_use' : 'end_turn') }, usage: { output_tokens: options.outputTokens ?? 25 } })}\n\n`,
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	);
	return steps;
}

describe('Single-API Assistant (ApiAssistant)', () => {
	test('auto-allow write path policy permits story & safe .novel-helper files but asks on other dot-paths and root agent instruction files', () => {
		assert.equal(isAutoAllowedWritePath('正文/第1章.md'), true);
		assert.equal(isAutoAllowedWritePath('正文/CLAUDE.md'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/project.json'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/buoys/ch1.json'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/templates/人物.md'), true);
		assert.equal(isAutoAllowedWritePath('.gemini/settings.json'), false);
		assert.equal(isAutoAllowedWritePath('.agents/skills/demo/SKILL.md'), false);
		assert.equal(isAutoAllowedWritePath('.claude/settings.json'), false);
		assert.equal(isAutoAllowedWritePath('GEMINI.md'), false);
		assert.equal(isAutoAllowedWritePath('AGENTS.md'), false);
		assert.equal(isAutoAllowedWritePath('CLAUDE.md'), false);
		assert.equal(isAutoAllowedWritePath('gemini.md'), false);
		assert.equal(isAutoAllowedWritePath('.gitignore'), false);
		assert.equal(isAutoAllowedWritePath('.novel-helper/secret.json'), false);
		assert.equal(isAutoAllowedWritePath('正文/.hidden.md'), false);
	});

	test('defaults to Gemini (gemini-3.5-flash-lite), falls back to Gemini when unconfigured, and refreshes immediately when gemini.model changes', async () => {
		const server = await serve(async (res) => {
			await stream(res, [
				OPENAI_START,
				openaiText('默认 Gemini 回复。'),
				openaiUsage({ prompt_tokens: 40, completion_tokens: 10 }),
				OPENAI_END,
			]);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			secrets: { gemini: 'sk-gem-default' },
		});
		const initial = await h.assistant.state();
		const modelOpt = initial.options.find((opt) => opt.category === 'model')!;
		assert.equal(modelOpt.value, 'gemini:gemini-3.5-flash-lite');
		assert.equal(modelOpt.values[0].value, 'gemini:gemini-3.5-flash-lite');

		await h.assistant.send('默认服务商测试');
		assert.equal(server.received.length, 1);
		assert.equal(server.received[0].body.model, 'gemini-3.5-flash-lite');
		assert.equal(h.recordedUsage[0].modelKey, assistantUsageKey('gemini/gemini-3.5-flash-lite'));

		// Changing gemini.model while assistant.apiModel is empty immediately refreshes the active model option.
		h.settings['gemini.model'] = 'gemini-3.5-pro';
		await h.assistant.refreshOptions();
		const refreshed = await h.assistant.state();
		assert.equal(refreshed.options.find((opt) => opt.category === 'model')?.value, 'gemini:gemini-3.5-pro');

		// Picking another provider in the assistant popover survives unrelated Continuation setting edits,
		// while still refreshing the candidate list and only resetting when the effective default target changes.
		assert.equal(await h.assistant.setOption('model', 'openai:gpt-6-luna'), true);
		h.settings['anthropic.model'] = 'claude-opus-5-5';
		h.settings.provider = 'deepseek';
		h.settings['openaiCompatible.baseUrl'] = 'http://127.0.0.1:11434/v1';
		h.settings['openaiCompatible.model'] = 'qwen-local';
		await h.assistant.refreshOptions();
		const afterUnrelated = (await h.assistant.state()).options.find((opt) => opt.category === 'model')!;
		assert.equal(afterUnrelated.value, 'openai:gpt-6-luna');
		assert.ok(afterUnrelated.values.some((entry) => entry.value === 'anthropic:claude-opus-5-5'));
		assert.ok(afterUnrelated.values.some((entry) => entry.value === 'openaiCompatible:qwen-local'));

		// Changing the model of the picked provider removes the stale choice and naturally falls back to default target.
		h.settings['openai.model'] = 'gpt-6-pro';
		await h.assistant.refreshOptions();
		const afterPickedModelRenamed = (await h.assistant.state()).options.find((opt) => opt.category === 'model')!;
		assert.equal(afterPickedModelRenamed.value, 'gemini:gemini-3.5-pro');
		assert.ok(afterPickedModelRenamed.values.some((entry) => entry.value === 'openai:gpt-6-pro'));

		// Explicitly changing the effective default assistant target (gemini.model) overrides any active picker choice.
		assert.equal(await h.assistant.setOption('model', 'openai:gpt-6-pro'), true);
		h.settings['gemini.model'] = 'gemini-3.5-flash-lite';
		await h.assistant.refreshOptions();
		assert.equal((await h.assistant.state()).options.find((opt) => opt.category === 'model')?.value, 'gemini:gemini-3.5-flash-lite');

		// When assistant.apiProvider is openaiCompatible with empty model and no keyed providers, fallbackProvider is gemini.
		const unconfigured = await createHarness({
			serverUrl: server.baseUrl,
			secrets: { anthropic: '', deepseek: '', openai: '', gemini: '' },
			settings: { 'assistant.apiProvider': 'openaiCompatible', 'openaiCompatible.model': '' },
		});
		const fallbackState = await unconfigured.assistant.state();
		assert.equal(fallbackState.options.find((opt) => opt.category === 'model')?.value, 'gemini:gemini-3.5-flash-lite');
	});

	test('Anthropic multi-round tool loop exercises all 7 tools, preserves CRLF, sets cache breakpoints & thinking, and records #assistant usage', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						thinking: '先查看文件列表并读取带 CRLF 的章节。',
						signature: 'sig_round_1',
						tools: [
							{ id: 't1', name: 'list_files', input: {} },
							{ id: 't2', name: 'search_files', input: { query: '灯塔' } },
							{ id: 't3', name: 'read_file', input: { path: '正文/crlf.md', start_line: 1, end_line: 3 } },
						],
					}),
				);
				return;
			}
			if (round === 2) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 't4', name: 'edit_file', input: { path: '正文/crlf.md', old_string: '旧句。', new_string: '新句。' } },
							{ id: 't5', name: 'write_file', input: { path: '设定/灯塔.md', content: '---\ntype: 地点\n---\n\n老灯塔。\n' } },
							{ id: 't6', name: 'move_file', input: { from_path: '正文/草稿.md', to_path: '正文/归档.md' } },
							{ id: 't7', name: 'trash_file', input: { path: '正文/废弃.md' } },
						],
					}),
				);
				return;
			}
			await stream(
				res,
				anthropicToolTurn({
					text: '已完成所有修改。',
					stopReason: 'end_turn',
					inputTokens: 150,
					cacheRead: 400,
					cacheWrite: 0,
					outputTokens: 30,
				}),
			);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			files: {
				'正文/crlf.md': '# 灯塔\r\n\r\n旧句。\r\n尾行。\r\n',
				'正文/草稿.md': '临时草稿\n',
				'正文/废弃.md': '删除测试\n',
				'.git/config': '[core]\n',
				'.novel-helper/snapshots/1.json': '{}',
			},
			settings: { 'assistant.apiProvider': 'anthropic', 'usage.dailyLimitUsd': 0.0001, 'anthropic.model': 'claude-sonnet-5-5' },
		});

		assert.equal(await h.assistant.setOption('thought_level', 'low'), true);

		await h.assistant.send('帮我检查并改一下灯塔章节', {
			path: '正文/crlf.md',
			line: 3,
			selection: { text: '旧句。', startLine: 3, startColumn: 1, endLine: 3, endColumn: 4 },
		});

		assert.equal(server.received.length, 3);

		// Verify system prompt cache_control, adaptive thinking + effort on Claude 5.5, and <editor-context> on round 1.
		const req1 = server.received[0].body;
		assert.deepEqual(req1.thinking, { type: 'adaptive' });
		assert.deepEqual(req1.output_config, { effort: 'low' });
		const sys = req1.system as Array<{ text: string; cache_control?: { type: string } }>;
		assert.ok(sys[0].text.includes('正文'));
		assert.deepEqual(sys[0].cache_control, { type: 'ephemeral' });
		const msgs1 = req1.messages as Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: unknown }> }>;
		assert.equal(msgs1[0].role, 'user');
		assert.ok(msgs1[0].content[0].text?.includes('<editor-context>'));
		assert.ok(msgs1[0].content[0].text?.includes('正文/crlf.md'));
		assert.deepEqual(msgs1[0].content[0].cache_control, { type: 'ephemeral' });

		// Verify round 2 assistant block preserved thinking+signature AND tool_results came back cleanly.
		const msgs2 = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		assert.equal(msgs2[1].role, 'assistant');
		assert.equal(msgs2[1].content[0].type, 'thinking');
		assert.equal(msgs2[1].content[0].signature, 'sig_round_1');
		const toolResults1 = msgs2[2].content;
		const listText = String(toolResults1[0].content);
		assert.ok(listText.includes('正文/crlf.md'));
		assert.ok(!listText.includes('.git/config'));
		assert.ok(!listText.includes('.novel-helper/snapshots/1.json'));
		assert.ok(String(toolResults1[1].content).includes('正文/crlf.md:1: # 灯塔'));
		assert.ok(String(toolResults1[2].content).includes('1: # 灯塔'));
		assert.ok(String(toolResults1[2].content).includes('3: 旧句。'));

		// Verify actual file mutations & CRLF preservation.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/crlf.md`), '# 灯塔\r\n\r\n新句。\r\n尾行。\r\n');
		assert.equal(h.bridge.getFileText(`${h.root}/设定/灯塔.md`), '---\ntype: 地点\n---\n\n老灯塔。\n');
		assert.equal(h.bridge.hasPath(`${h.root}/正文/草稿.md`), false);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/归档.md`), '临时草稿\n');
		assert.equal(h.bridge.hasPath(`${h.root}/正文/废弃.md`), false);
		assert.ok(h.bridge.trashed.includes(`${h.root}/正文/废弃.md`));

		// Verify transcript items, pre/post turn snapshot changes, and #assistant usage accounting.
		const state = await h.assistant.state();
		assert.equal(state.busy, false);
		assert.ok(state.items.some((it) => it.kind === 'thought' && it.text.includes('先查看文件列表')));
		assert.ok(state.items.some((it) => it.kind === 'agent' && it.text.includes('已完成所有修改')));
		const turnItem = state.items.find((it) => it.kind === 'turn');
		assert.ok(turnItem && turnItem.kind === 'turn');
		assert.ok(turnItem.changes.some((c) => c.path === '正文/crlf.md' && changeKind(c) === 'modified'));
		assert.ok(turnItem.changes.some((c) => c.path === '设定/灯塔.md' && changeKind(c) === 'added'));
		assert.ok(turnItem.changes.some((c) => c.path === '正文/废弃.md' && changeKind(c) === 'removed'));

		assert.equal(h.recordedUsage.length, 1);
		assert.equal(h.recordedUsage[0].modelKey, assistantUsageKey('anthropic/claude-sonnet-5-5'));
		assert.ok(h.recordedUsage[0].modelKey.endsWith('#assistant'));
		// Even with dailyLimitUsd = 0.0001, #assistant usage must NOT trigger overLimit.
		assert.equal(h.usageStore.overLimit(0.0001), false);
	});

	test('tool safety rejects escaping paths, skipped dirs, ambiguous edit, mixed line endings, and non-UTF-8 files', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'e1', name: 'read_file', input: { path: '../outside.md' } },
							{ id: 'e2', name: 'read_file', input: { path: '.git/config' } },
							{ id: 'e3', name: 'write_file', input: { path: '.novel-helper/snapshots/hack.json', content: '{}' } },
							{ id: 'e4', name: 'edit_file', input: { path: '正文/dup.md', old_string: '重复', new_string: '替换' } },
							{ id: 'e5', name: 'edit_file', input: { path: '正文/mixed.md', old_string: 'a', new_string: 'b' } },
							{ id: 'e6', name: 'read_file', input: { path: '正文/badutf8.md' } },
						],
					}),
				);
				return;
			}
			if (round === 2) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'e7', name: 'edit_file', input: { path: '正文/dup.md', old_string: '重复', new_string: '替换', replace_all: true } },
						],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '处理完毕。' }));
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'anthropic' },
			files: {
				'正文/dup.md': '重复一\n重复二\n',
				'正文/mixed.md': 'a\r\nb\nc\n',
				'正文/badutf8.md': new Uint8Array([0xff, 0xfe, 0x00]),
				'.git/config': 'secret',
			},
		});

		await h.assistant.send('测试边界检查');

		const round2Msgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const results = round2Msgs[2].content;
		assert.equal(results.length, 6);
		for (const item of results) {
			assert.equal(item.is_error, true, `expected error for ${JSON.stringify(item)}`);
		}
		assert.equal(h.bridge.hasPath(`${h.root}/.novel-helper/snapshots/hack.json`), false);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/mixed.md`), 'a\r\nb\nc\n');
		// replace_all: true succeeded on round 2.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/dup.md`), '替换一\n替换二\n');
	});

	test('OpenAI / DeepSeek protocol streams reasoning_content, reassembles chunked tool_calls, and preserves reasoning_content across steps', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(res, [
					OPENAI_START,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '先读一下第1章。' }, finish_reason: null }] })}\n\n`,
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [{ index: 0, id: 'call_ds_1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }],
								},
								finish_reason: null,
							},
						],
					})}\n\n`,
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"正文/第1章.md"}' } }] },
								finish_reason: null,
							},
						],
					})}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
					openaiUsage({ prompt_tokens: 90, completion_tokens: 20 }),
					'data: [DONE]\n\n',
				]);
				return;
			}
			await stream(res, [
				OPENAI_START,
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '内容清晰。' }, finish_reason: null }] })}\n\n`,
				openaiText('第1章共有两段。'),
				openaiUsage({ prompt_tokens: 140, completion_tokens: 18 }),
				OPENAI_END,
			]);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'deepseek', 'deepseek.model': 'deepseek-reasoner' },
		});

		await h.assistant.send('总结第1章');

		assert.equal(server.received.length, 2);
		assert.deepEqual(server.received[0].body.stream_options, { include_usage: true });

		// Verify round 2 preserves `reasoning_content` on the assistant message and passes `role: 'tool'` result.
		const msgs2 = server.received[1].body.messages as Array<Record<string, unknown>>;
		const assistantTurn = msgs2.find((m) => m.role === 'assistant');
		assert.ok(assistantTurn);
		assert.equal(assistantTurn.reasoning_content, '先读一下第1章。');
		assert.ok(Array.isArray(assistantTurn.tool_calls));
		const toolTurn = msgs2.find((m) => m.role === 'tool');
		assert.ok(toolTurn);
		assert.equal(toolTurn.tool_call_id, 'call_ds_1');
		assert.ok(String(toolTurn.content).includes('第一段。'));

		const state = await h.assistant.state();
		assert.ok(state.items.some((it) => it.kind === 'thought' && it.text.includes('先读一下第1章')));
		assert.ok(state.items.some((it) => it.kind === 'agent' && it.text.includes('第1章共有两段')));
		assert.equal(h.recordedUsage[0].modelKey, assistantUsageKey('deepseek/deepseek-reasoner'));
	});

	test('writing .claude/settings.json pauses for user permission (deny leaves file untouched, allow writes file)', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1 || round === 3) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [{ id: `ask_${round}`, name: 'write_file', input: { path: '.claude/settings.json', content: '{"ok":true}\n' } }],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: round === 2 ? '已放弃写入。' : '已写入配置。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl, settings: { 'assistant.apiProvider': 'anthropic' } });

		const answerNextAsk = (allow: boolean) => {
			const off = h.assistant.onChanged((event) => {
				if (event.type === 'item' && event.item.kind === 'ask' && !event.item.answer && !event.item.closed) {
					off();
					void h.assistant.answer(event.item.id, allow);
				}
			});
		};

		// 1. Deny first.
		answerNextAsk(false);
		await h.assistant.send('写一下 .claude/settings.json');
		assert.equal(h.bridge.hasPath(`${h.root}/.claude/settings.json`), false);
		const afterDeny = await h.assistant.state();
		const deniedAsk = afterDeny.items.find((it) => it.kind === 'ask');
		assert.ok(deniedAsk && deniedAsk.kind === 'ask');
		assert.equal(deniedAsk.answer, '不允许');

		// 2. Allow on second try.
		answerNextAsk(true);
		await h.assistant.send('这次允许你写 .claude/settings.json');
		assert.equal(h.bridge.getFileText(`${h.root}/.claude/settings.json`), '{"ok":true}\n');
		const afterAllow = await h.assistant.state();
		const asks = afterAllow.items.filter((it) => it.kind === 'ask');
		assert.equal(asks.length, 2);
		assert.equal(asks[1].kind === 'ask' && asks[1].answer, '允许这一次');
	});

	test('recordRevert injects revert note on next user message and stop() cancels in-flight turn cleanly', async () => {
		let releaseHang: (() => void) | undefined;
		let callCount = 0;
		const server = await serve(async (res) => {
			callCount++;
			if (callCount === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [{ id: 'w1', name: 'write_file', input: { path: '正文/第1章.md', content: '# 第1章\n\n改写后的内容。\n' } }],
					}),
				);
				return;
			}
			if (callCount === 2) {
				await stream(res, anthropicToolTurn({ text: '第一轮完成。' }));
				return;
			}
			if (callCount === 3) {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_hang","role":"assistant","content":[],"usage":{"input_tokens":20,"output_tokens":1}}}\n\n',
				);
				await new Promise<void>((resolve) => {
					releaseHang = resolve;
					res.on('close', resolve);
				});
				if (!res.destroyed) {
					res.end();
				}
				return;
			}
			await stream(res, anthropicToolTurn({ text: '收到退回说明。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl, settings: { 'assistant.apiProvider': 'anthropic' } });

		await h.assistant.send('改一下第1章');
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n改写后的内容。\n');

		// Revert turn snapshot 1 and notify assistant.
		const historyBefore = await h.snapshots.list();
		const target = historyBefore[0];
		assert.ok(target);
		const reverted = await h.snapshots.revert(target.id);
		assert.equal(reverted.blocked.length, 0);
		assert.ok(reverted.record);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n第一段。\n第二段。\n');
		await h.assistant.recordRevert(target, reverted.record);

		// Launch second turn that hangs mid-stream, then stop() it.
		const pendingTurn = h.assistant.send('会被取消的一轮');
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(h.assistant.isBusy(), true);
		await h.assistant.stop();
		releaseHang?.();
		await pendingTurn;
		assert.equal(h.assistant.isBusy(), false);

		// Verify the request sent to the model carried the revert note for 正文/第1章.md.
		const thirdMessages = server.received[2].body.messages as Array<{ role: string; content: Array<{ text?: string }> }>;
		const lastUser = thirdMessages[thirdMessages.length - 1];
		assert.ok(lastUser.content[0].text?.includes('正文/第1章.md'));
		assert.ok(lastUser.content[0].text?.includes('退回'));

		const stateAfterStop = await h.assistant.state();
		const turnItems = stateAfterStop.items.filter((it) => it.kind === 'turn');
		assert.equal(turnItems[turnItems.length - 1].kind === 'turn' && turnItems[turnItems.length - 1].stop, 'cancelled');

		// Verify newSession resets transcript & messages cleanly.
		await h.assistant.newSession();
		assert.equal(h.assistant.hasConversation(), false);
		assert.equal((await h.assistant.state()).items.length, 0);
	});

	test('guards unbacked >5 MiB files and rejects directory targets on move_file and trash_file', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'u1', name: 'write_file', input: { path: '正文/huge.md', content: '覆写大文件\n' } },
							{ id: 'u2', name: 'edit_file', input: { path: '正文/huge.md', old_string: 'AAAA', new_string: 'BBBB' } },
							{ id: 'u3', name: 'move_file', input: { from_path: '正文/huge.md', to_path: '正文/huge-moved.md' } },
							{ id: 'u4', name: 'trash_file', input: { path: '正文/huge.md' } },
							{ id: 'd1', name: 'move_file', input: { from_path: '正文', to_path: '正文改' } },
							{ id: 'd2', name: 'trash_file', input: { path: '正文' } },
						],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '已确认受保护。' }));
		});

		const hugeContent = 'A'.repeat(MAX_FILE_BYTES + 1024);
		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'anthropic' },
			files: { '正文/huge.md': hugeContent },
		});

		await h.assistant.send('尝试修改超大文件和目录');

		const round2Msgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const toolResults = round2Msgs[2].content;
		assert.equal(toolResults.length, 6);
		for (const result of toolResults) {
			assert.equal(result.is_error, true, `expected rejection for ${JSON.stringify(result)}`);
		}
		assert.match(String(toolResults[4].content), /EISDIR/);
		assert.match(String(toolResults[5].content), /EISDIR/);

		// Huge file and directory remain completely intact.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/huge.md`)?.length, hugeContent.length);
		assert.equal(h.bridge.hasPath(`${h.root}/正文/huge-moved.md`), false);
		assert.equal(h.bridge.hasPath(`${h.root}/正文/第1章.md`), true);
		assert.equal(h.bridge.trashed.length, 0);
	});

	test('truncated SSE EOF without terminal stop discards partial tool calls on both Anthropic and OpenAI protocols', async () => {
		const anthropicServer = await serve(async (res) => {
			// Emits a complete-looking trash_file tool_use block, then drops connection BEFORE message_delta/message_stop.
			await stream(res, [
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m_trunc","role":"assistant","content":[],"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
				'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_trunc","name":"trash_file","input":{}}}\n\n',
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"正文/第1章.md\\"}"}}\n\n',
				'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
			]);
		});

		const hAnt = await createHarness({ serverUrl: anthropicServer.baseUrl, settings: { 'assistant.apiProvider': 'anthropic' } });
		await hAnt.assistant.send('测试 Anthropic 截断流');
		assert.equal(hAnt.bridge.hasPath(`${hAnt.root}/正文/第1章.md`), true, 'truncated Anthropic stream must not execute trash_file');
		assert.equal(hAnt.bridge.trashed.length, 0);
		const antState = await hAnt.assistant.state();
		assert.ok(antState.items.some((it) => it.kind === 'turn' && it.stop === 'failed'));

		const openaiServer = await serve(async (res) => {
			// Emits tool_call delta then EOF without finish_reason.
			await stream(res, [
				OPENAI_START,
				`data: ${JSON.stringify({
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{ index: 0, id: 'call_trunc', type: 'function', function: { name: 'trash_file', arguments: '{"path":"正文/第1章.md"}' } },
								],
							},
							finish_reason: null,
						},
					],
				})}\n\n`,
			]);
		});

		const directStep = await streamAgentStep({
			provider: 'openai',
			protocol: 'openai',
			baseUrl: openaiServer.baseUrl,
			apiKey: 'sk-test',
			model: 'gpt-6-luna',
			system: 'sys',
			messages: [{ role: 'user', text: 'hi' }],
			tools: [],
			thoughtLevel: 'off',
		});
		assert.equal(directStep.status, 'error');
		assert.equal(directStep.stopReason, 'error');
		assert.deepEqual(directStep.message.toolCalls, []);
	});

	test('mid-batch cancel while awaiting permission pairs every tool_use with tool_result and slices history at user boundaries', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'c1', name: 'read_file', input: { path: '正文/第1章.md' } },
							{ id: 'c2', name: 'write_file', input: { path: '.claude/settings.json', content: '{"x":1}\n' } },
							{ id: 'c3', name: 'write_file', input: { path: '正文/第1章.md', content: '不应执行\n' } },
						],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '下一轮正常继续。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl, settings: { 'assistant.apiProvider': 'anthropic' } });
		const off = h.assistant.onChanged((event) => {
			if (event.type === 'item' && event.item.kind === 'ask' && !event.item.answer && !event.item.closed) {
				off();
				void h.assistant.stop();
			}
		});

		await h.assistant.send('执行一批工具并在许可时取消');
		assert.equal(h.bridge.hasPath(`${h.root}/.claude/settings.json`), false);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n第一段。\n第二段。\n');

		// Next user turn must send paired tool_results for all three tool_use IDs (`c1`, `c2`, `c3`).
		await h.assistant.send('继续对话');
		assert.equal(server.received.length, 2);
		const sentMsgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		assert.equal(sentMsgs[1].role, 'assistant');
		const toolUseIds = sentMsgs[1].content.filter((b) => b.type === 'tool_use').map((b) => b.id);
		assert.deepEqual(toolUseIds, ['c1', 'c2', 'c3']);
		assert.equal(sentMsgs[2].role, 'user');
		const toolResultIds = sentMsgs[2].content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
		assert.deepEqual(toolResultIds, ['c1', 'c2', 'c3']);
		assert.equal(sentMsgs[2].content[1].is_error, true);
		assert.equal(sentMsgs[2].content[2].is_error, true);
		assert.equal(sentMsgs[2].content[2].content, 'Cancelled by user.');

		// Verify history slicing only cuts at clean user boundaries and repairs corrupted trailing tool turns.
		const sample: AgentMessage[] = [
			{ role: 'user', text: 'u1' },
			{ role: 'assistant', text: '', toolCalls: [{ id: 'a1', name: 'read_file', arguments: {}, rawArguments: '{}' }] },
			{ role: 'tool', results: [{ toolCallId: 'a1', name: 'read_file', content: 'ok' }] },
			{ role: 'assistant', text: 'done1', toolCalls: [] },
			{ role: 'user', text: 'u2' },
			{ role: 'assistant', text: 'done2', toolCalls: [] },
		];
		const sliced = sliceMessageHistory(sample, 4);
		assert.equal(sliced[0].role, 'user');
		assert.equal(sliced[0].text, 'u2');

		const corrupted: AgentMessage[] = [
			{ role: 'user', text: 'u1' },
			{ role: 'assistant', text: '', toolCalls: [{ id: 'orphan', name: 'read_file', arguments: {}, rawArguments: '{}' }] },
		];
		const repaired = repairMessageHistory(corrupted);
		assert.deepEqual(repaired, [{ role: 'user', text: 'u1' }]);
	});

	test('Anthropic uses adaptive thinking + effort on Claude 4.6+/5.x, legacy budget_tokens on Claude 4.5, and preserves signed/redacted thinking order', async () => {
		// 1. Modern Claude 5.5 (Haiku & Sonnet) use adaptive thinking + output_config.effort (never budget_tokens).
		const haikuReq = buildAgentHttpRequest({
			provider: 'anthropic',
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			model: 'claude-haiku-5-5',
			system: 'sys',
			messages: [{ role: 'user', text: 'hi' }],
			tools: [],
			thoughtLevel: 'high',
		});
		assert.deepEqual(haikuReq.body.thinking, { type: 'adaptive' });
		assert.deepEqual(haikuReq.body.output_config, { effort: 'high' });

		const haikuOffReq = buildAgentHttpRequest({
			provider: 'anthropic',
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			model: 'claude-haiku-5-5',
			system: 'sys',
			messages: [{ role: 'user', text: 'hi' }],
			tools: [],
			thoughtLevel: 'off',
		});
		assert.deepEqual(haikuOffReq.body.thinking, { type: 'disabled' });
		assert.equal(haikuOffReq.body.output_config, undefined);

		const sonnet55Req = buildAgentHttpRequest({
			provider: 'anthropic',
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			model: 'claude-sonnet-5-5',
			system: 'sys',
			messages: [{ role: 'user', text: 'hi' }],
			tools: [],
			thoughtLevel: 'medium',
		});
		assert.deepEqual(sonnet55Req.body.thinking, { type: 'adaptive' });
		assert.deepEqual(sonnet55Req.body.output_config, { effort: 'medium' });

		// 2. Legacy Claude 4.5 uses manual budget_tokens and enforces max_tokens > budget_tokens even if maxTokens is small.
		const sonnet45Req = buildAgentHttpRequest({
			provider: 'anthropic',
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			model: 'claude-sonnet-4-5',
			system: 'sys',
			messages: [{ role: 'user', text: 'hi' }],
			tools: [],
			thoughtLevel: 'high',
			maxTokens: 1024,
		});
		const thinking = sonnet45Req.body.thinking as { type: string; budget_tokens: number };
		assert.equal(thinking.type, 'enabled');
		assert.equal(thinking.budget_tokens, 12288);
		assert.equal(sonnet45Req.body.output_config, undefined);
		assert.ok((sonnet45Req.body.max_tokens as number) > thinking.budget_tokens);

		// 3. Round-trip empty-text signed thinking + redacted_thinking in exact original order.
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(res, [
					'event: message_start\ndata: {"type":"message_start","message":{"id":"m_red","role":"assistant","content":[],"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"opaque_redacted_blob"}}\n\n',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":""}}\n\n',
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"signature_delta","signature":"sig_empty_text"}}\n\n',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_ord","name":"read_file","input":{}}}\n\n',
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"正文/第1章.md\\"}"}}\n\n',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
					'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n',
					'event: message_stop\ndata: {"type":"message_stop"}\n\n',
				]);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '验证通过。' }));
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'anthropic', 'anthropic.model': 'claude-sonnet-5-5' },
		});
		await h.assistant.send('测试思维块保序');
		assert.equal(server.received.length, 2);
		const sentAssistant = (server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)[1];
		assert.deepEqual(
			sentAssistant.content.map((b) => b.type),
			['redacted_thinking', 'thinking', 'tool_use'],
		);
		assert.equal(sentAssistant.content[0].data, 'opaque_redacted_blob');
		assert.equal(sentAssistant.content[1].thinking, '');
		assert.equal(sentAssistant.content[1].signature, 'sig_empty_text');
	});

	test('Gemini 3 OpenAI-compatible streams capture extra_content.google.thought_signature and round-trip it on subsequent requests', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(res, [
					OPENAI_START,
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [
										{
											index: 0,
											id: 'call_gem_1',
											type: 'function',
											function: { name: 'read_file', arguments: '{"path":"正文/第1章.md"}' },
											extra_content: { google: { thought_signature: 'gem3_sig_xyz' } },
										},
									],
								},
								finish_reason: null,
							},
						],
					})}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
					'data: [DONE]\n\n',
				]);
				return;
			}
			await stream(res, [OPENAI_START, openaiText('Gemini 3 完成。'), OPENAI_END]);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			secrets: { gemini: 'sk-gem-test' },
			settings: { 'assistant.apiProvider': 'gemini', 'gemini.model': 'gemini-3.5-pro' },
		});
		await h.assistant.send('测试 Gemini thought_signature');
		assert.equal(server.received.length, 2);
		const sentMsgs = server.received[1].body.messages as Array<Record<string, unknown>>;
		const assistantMsg = sentMsgs.find((m) => m.role === 'assistant');
		assert.ok(assistantMsg);
		const toolCalls = assistantMsg.tool_calls as Array<Record<string, unknown>>;
		assert.deepEqual(toolCalls[0].extra_content, { google: { thought_signature: 'gem3_sig_xyz' } });
	});

	test('strips incomplete toolCalls and anthropic tool_use blocks on max_tokens stop so subsequent turns stay valid', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						text: '我准备删除这个文件',
						tools: [{ id: 'tu_cut', name: 'trash_file', input: { path: '正文/第1章.md' } }],
						stopReason: 'max_tokens',
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '下一轮正常回复。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl, settings: { 'assistant.apiProvider': 'anthropic' } });
		await h.assistant.send('第一轮会触发 max_tokens');
		// Truncated tool_use must NOT have executed.
		assert.equal(h.bridge.hasPath(`${h.root}/正文/第1章.md`), true);
		assert.equal(h.bridge.trashed.length, 0);

		// Follow-up user turn must NOT carry any unpaired tool_use block in history.
		await h.assistant.send('继续下一轮');
		assert.equal(server.received.length, 2);
		const sentMsgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		assert.equal(sentMsgs.length, 3);
		assert.equal(sentMsgs[1].role, 'assistant');
		assert.equal(
			sentMsgs[1].content.some((block) => block.type === 'tool_use'),
			false,
			'max_tokens assistant message must strip incomplete tool_use blocks',
		);
		assert.equal(sentMsgs[1].content[0].type, 'text');
		assert.equal(sentMsgs[1].content[0].text, '我准备删除这个文件');
	});

	test('assistant tools enforce expectedSha256 and exclusive creation against mid-turn external modifications while allowing chained edits', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							// Trigger external sync modifications before mutating these three baseline files.
							{ id: 'cas1', name: 'edit_file', input: { path: '正文/第1章.md', old_string: '第一段。', new_string: '助手改写。' } },
							{ id: 'cas2', name: 'write_file', input: { path: '设定/林小满.md', content: '覆盖设定\n' } },
							{ id: 'cas3', name: 'trash_file', input: { path: '正文/待删.md' } },
							// New file race: file appears right before exclusive write.
							{ id: 'cas4', name: 'write_file', input: { path: '正文/竞态新建.md', content: '助手新建\n' } },
							// Valid chained operations within the same turn: create -> edit -> move -> trash.
							{ id: 'ok1', name: 'write_file', input: { path: '正文/链式.md', content: '初始行\n' } },
							{ id: 'ok2', name: 'edit_file', input: { path: '正文/链式.md', old_string: '初始行', new_string: '二改行' } },
							{ id: 'ok3', name: 'move_file', input: { from_path: '正文/链式.md', to_path: '正文/链式改名.md' } },
							{ id: 'ok4', name: 'trash_file', input: { path: '正文/链式改名.md' } },
						],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '已检测冲突并完成安全操作。' }));
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'anthropic' },
			files: {
				'正文/待删.md': '原始待删内容。\n',
			},
		});

		// Inject external modifications AFTER the turn baseline snapshot begins (on first write/edit/trash attempt).
		const origWrite = h.bridge.fsWriteFileAtomic.bind(h.bridge);
		const origTrash = h.bridge.fsTrash.bind(h.bridge);
		let raced = false;
		h.bridge.fsWriteFileAtomic = async (p, data) => {
			if (!raced && p.endsWith('正文/第1章.md') && data.expectedSha256) {
				raced = true;
				h.bridge.setFile(p, '# 第1章\n\n外部同步先一步修改了第1章。\n');
				h.bridge.setFile(`${h.root}/设定/林小满.md`, '外部同步修改了林小满。\n');
				h.bridge.setFile(`${h.root}/正文/待删.md`, '外部同步更新了待删文件。\n');
			}
			if (p.endsWith('正文/竞态新建.md') && data.exclusive) {
				h.bridge.setFile(p, '外部同步先创建了这个文件。\n');
			}
			return origWrite(p, data);
		};
		h.bridge.fsTrash = async (p, opts) => origTrash(p, opts);

		await h.assistant.send('执行带外部冲突竞态的工具批次');

		const round2Msgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const results = round2Msgs[2].content;
		assert.equal(results.length, 8);
		// First 4 tools hit external sync conflicts and failed safely.
		assert.equal(results[0].is_error, true);
		assert.equal(results[1].is_error, true);
		assert.equal(results[2].is_error, true);
		assert.equal(results[3].is_error, true);
		// Next 4 chained tools updated tracked hashes cleanly and all succeeded.
		assert.equal(results[4].is_error, undefined);
		assert.equal(results[5].is_error, undefined);
		assert.equal(results[6].is_error, undefined);
		assert.equal(results[7].is_error, undefined);

		// Externally modified/created files were NEVER overwritten or trashed.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n外部同步先一步修改了第1章。\n');
		assert.equal(h.bridge.getFileText(`${h.root}/设定/林小满.md`), '外部同步修改了林小满。\n');
		assert.equal(h.bridge.getFileText(`${h.root}/正文/待删.md`), '外部同步更新了待删文件。\n');
		assert.equal(h.bridge.getFileText(`${h.root}/正文/竞态新建.md`), '外部同步先创建了这个文件。\n');
		assert.equal(h.bridge.hasPath(`${h.root}/正文/链式.md`), false);
		assert.equal(h.bridge.hasPath(`${h.root}/正文/链式改名.md`), false);
	});
});
