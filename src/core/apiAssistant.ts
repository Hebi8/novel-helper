// Pure-TypeScript Single-API tool-calling assistant implementing AssistantAPI.
// Decoupled from Node `fs` via BookHostAdapter so it runs identically on iOS
// WKWebView (backed by the Swift native bridge) and in Node.js unit tests.

import { editorContextBlock, revertNote, workspaceBrief, type EditorContext } from './assistantBrief';
import { comparePaths } from './naturalSort';
import { isAgentInstructionFile } from './permission';
import type { StoryNames } from './scaffold';
import { MAX_FILE_BYTES, skipsFolder, titleOf, type Change, type SnapshotRecord } from './snapshot';
import { leadsOut } from './story';
import { Transcript, type AskOption, type Item } from './transcript';
import { assistantUsageKey, costOf, ratesFor, type Usage } from './usage';
import {
	streamAgentStep,
	type AgentMessage,
	type AgentToolCall,
	type AgentToolDefinition,
	type AgentToolResult,
	type ThoughtLevel,
} from '../llm/agent';
import { PROVIDERS, type ProviderId } from '../llm/providers';
import type { HttpStreamTransport } from '../llm/transport';
import { sha256Hex, sha256Text } from '../mobile/utils';
import type { AssistantAPI, AssistantEvent, AssistantOption, AssistantOptionValue, AssistantState } from '../shared/assistant';
import type { Settings } from '../shared/defaults';
import { assistantMessages as m, zh } from '../shared/strings';

export interface BookHostEntry {
	name: string;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink?: boolean;
}

export interface BookHostStat {
	exists: boolean;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}

export interface BookHostWriteOptions {
	exclusive?: boolean;
	expectedSha256?: string;
}

export interface BookHostTrashOptions {
	expectedSha256?: string;
}

export interface BookHostAdapter {
	names(): Promise<StoryNames>;
	settings(): Settings;
	getKey(provider: ProviderId): Promise<string | undefined> | string | undefined;
	/** Optional presence check when the host injects Keychain auth headers natively without exposing the raw secret to JS. */
	hasKey?(provider: ProviderId): Promise<boolean> | boolean;
	transport?: HttpStreamTransport;
	/** Optional provider-aware transport factory (used by iOS native URLSession bridge for Keychain header injection). */
	transportFor?(provider: ProviderId): HttpStreamTransport;

	stat(path: string): Promise<BookHostStat>;
	readdir(path: string): Promise<BookHostEntry[]>;
	readBytes(path: string): Promise<Uint8Array | undefined>;
	writeTextAtomic(path: string, text: string, options?: BookHostWriteOptions): Promise<void>;
	moveExclusive(fromPath: string, toPath: string): Promise<void>;
	trash(path: string, options?: BookHostTrashOptions): Promise<void>;

	beforeTurn?<T>(work: () => Promise<T>): Promise<T>;
	beginTurnSnapshot(title: string): Promise<SnapshotRecord>;
	finishTurnSnapshot(id: number): Promise<Change[]>;
	isReverting?(): boolean;

	loadSession(): Promise<string | undefined>;
	saveSession(json: string): Promise<void>;

	recordUsage?(modelKey: string, usage: Usage, cost: number | undefined): Promise<void>;

	loadSelectedOptions?(): Promise<Record<string, string> | undefined> | Record<string, string> | undefined;
	saveSelectedOptions?(selected: Record<string, string>): Promise<void> | void;

	onFilesChanged?(paths: readonly string[]): Promise<void> | void;
	openLink?(href: string): Promise<void> | void;
}

interface SavedApiSession {
	messages: AgentMessage[];
	items: Item[];
	notes?: string[];
}

const MAX_TOOL_ROUNDS = 25;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 800;
const KEPT_MESSAGES = 80;
const PROVIDER_ORDER: readonly ProviderId[] = ['gemini', 'anthropic', 'openai', 'deepseek', 'openaiCompatible'];

const SEARCHABLE_EXTENSIONS = /\.(md|txt|json)$/i;

type LineEnding = '\n' | '\r\n' | '\r';

function decodeUtf8Strict(bytes: Uint8Array): string {
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error(zh.nonUtf8);
	}
}

function parseLineEndings(raw: string): { text: string; lineEnding: LineEnding } {
	const endings = new Set(raw.match(/\r\n|\r|\n/g));
	if (endings.size > 1) {
		throw new Error(zh.mixedLines);
	}
	const lineEnding = (endings.values().next().value ?? '\n') as LineEnding;
	return { text: raw.replace(/\r\n|\r/g, '\n'), lineEnding };
}

function normalizeBookRelPath(raw: string, allowEmpty = false): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed === '.' || trimmed === './') {
		if (allowEmpty) {
			return '';
		}
		throw new Error(zh.outsideBook);
	}
	if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
		throw new Error(zh.outsideBook);
	}
	const cleaned = trimmed.replace(/^\.\//, '').replace(/\/+$/g, '').replace(/\/+/g, '/');
	if (!cleaned) {
		if (allowEmpty) {
			return '';
		}
		throw new Error(zh.outsideBook);
	}
	if (leadsOut(cleaned)) {
		throw new Error(zh.outsideBook);
	}
	const segments = cleaned.split('/');
	if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
		throw new Error(zh.outsideBook);
	}
	let prefix = '';
	for (const seg of segments) {
		prefix = prefix ? `${prefix}/${seg}` : seg;
		if (skipsFolder(prefix)) {
			throw new Error(zh.outsideBook);
		}
	}
	return cleaned;
}

/**
 * Normal story folders/files and `.novel-helper/{buoys,templates,project.json}`
 * are auto-allowed for mutating tools; any other dot-file, dot-folder
 * (e.g. `.gemini/...`, `.agents/...`, `.claude/...`, `.gitignore`), or root-level
 * agent instruction file (`GEMINI.md`, `AGENTS.md`, `CLAUDE.md`) must ask the writer first.
 */
export function isAutoAllowedWritePath(relPath: string): boolean {
	const parts = relPath.split('/');
	if (parts.length === 0 || isAgentInstructionFile(parts)) {
		return false;
	}
	if (parts[0] === '.novel-helper') {
		if (relPath === '.novel-helper/project.json') {
			return true;
		}
		if ((parts[1] === 'buoys' || parts[1] === 'templates') && parts.length >= 3) {
			return parts.slice(2).every((seg) => !seg.startsWith('.'));
		}
		return false;
	}
	return parts.every((seg) => !seg.startsWith('.'));
}

export const API_ASSISTANT_TOOLS: readonly AgentToolDefinition[] = [
	{
		name: 'list_files',
		description: 'List files inside the book folder (relative to book root), skipping .git, node_modules, and legacy snapshots.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Optional relative folder path inside the book (omit for book root).' },
			},
			additionalProperties: false,
		},
	},
	{
		name: 'search_files',
		description: 'Case-insensitive literal search across .md, .txt, and .json files in the book (returns up to 100 matches).',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Literal text to search for.' },
				path: { type: 'string', description: 'Optional relative folder or file path inside the book.' },
			},
			required: ['query'],
			additionalProperties: false,
		},
	},
	{
		name: 'read_file',
		description: 'Read a UTF-8 text file in the book with 1-based line numbers.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Relative path inside the book.' },
				start_line: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive start line.' },
				end_line: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive end line.' },
			},
			required: ['path'],
			additionalProperties: false,
		},
	},
	{
		name: 'write_file',
		description: 'Create or overwrite a UTF-8 text file atomically inside the book.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Relative path inside the book.' },
				content: { type: 'string', description: 'Full file text to write.' },
			},
			required: ['path', 'content'],
			additionalProperties: false,
		},
	},
	{
		name: 'edit_file',
		description: 'Lossless exact text replacement in an existing UTF-8 file inside the book, preserving original line endings.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Relative path inside the book.' },
				old_string: { type: 'string', description: 'Exact text to find and replace.' },
				new_string: { type: 'string', description: 'Replacement text.' },
				replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
			},
			required: ['path', 'old_string', 'new_string'],
			additionalProperties: false,
		},
	},
	{
		name: 'move_file',
		description: 'Move or rename a file inside the book without overwriting an existing destination.',
		inputSchema: {
			type: 'object',
			properties: {
				from_path: { type: 'string', description: 'Existing relative path inside the book.' },
				to_path: { type: 'string', description: 'New relative path inside the book (must not already exist).' },
			},
			required: ['from_path', 'to_path'],
			additionalProperties: false,
		},
	},
	{
		name: 'trash_file',
		description: 'Move a file inside the book to the trash.',
		inputSchema: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Relative path inside the book to move to trash.' },
			},
			required: ['path'],
			additionalProperties: false,
		},
	},
];

function toolKindOf(name: string): string {
	switch (name) {
		case 'list_files':
		case 'search_files':
			return 'search';
		case 'read_file':
			return 'read';
		case 'write_file':
		case 'edit_file':
			return 'edit';
		case 'move_file':
			return 'move';
		case 'trash_file':
			return 'delete';
		default:
			return 'other';
	}
}

function toolPathsOf(call: AgentToolCall): string[] {
	const args = call.arguments;
	const paths: string[] = [];
	if (typeof args.path === 'string' && args.path.trim()) {
		paths.push(args.path.trim());
	}
	if (typeof args.from_path === 'string' && args.from_path.trim()) {
		paths.push(args.from_path.trim());
	}
	if (typeof args.to_path === 'string' && args.to_path.trim()) {
		paths.push(args.to_path.trim());
	}
	return paths;
}

function toolTitleOf(call: AgentToolCall): string {
	const paths = toolPathsOf(call);
	if (call.name === 'search_files' && typeof call.arguments.query === 'string') {
		return `search_files ${call.arguments.query}`;
	}
	return paths.length ? `${call.name} ${paths.join(' → ')}` : call.name;
}

function addUsage(into: Usage, from: Usage | undefined): boolean {
	if (!from) {
		return false;
	}
	let hasAny = false;
	if (from.input !== undefined) {
		into.input = (into.input ?? 0) + from.input;
		hasAny = true;
	}
	if (from.cacheRead !== undefined) {
		into.cacheRead = (into.cacheRead ?? 0) + from.cacheRead;
		hasAny = true;
	}
	if (from.cacheWrite !== undefined) {
		into.cacheWrite = (into.cacheWrite ?? 0) + from.cacheWrite;
		hasAny = true;
	}
	if (from.output !== undefined) {
		into.output = (into.output ?? 0) + from.output;
		hasAny = true;
	}
	if (from.outputEstimated) {
		into.outputEstimated = true;
	}
	return hasAny;
}

function encodeModelChoice(provider: ProviderId, model: string): string {
	return `${provider}:${model}`;
}

function decodeModelChoice(value: string): { provider: ProviderId; model: string } | undefined {
	const colon = value.indexOf(':');
	if (colon <= 0) {
		return undefined;
	}
	const provider = value.slice(0, colon) as ProviderId;
	const model = value.slice(colon + 1);
	if (!(provider in PROVIDERS) || !model) {
		return undefined;
	}
	return { provider, model };
}

function resolveDefaultModelTarget(settings: Settings): { provider: ProviderId; model: string } {
	const apiProvider = settings['assistant.apiProvider'];
	const provider: ProviderId = apiProvider && apiProvider !== 'follow' && apiProvider in PROVIDERS ? apiProvider : (settings.provider as ProviderId);
	const preset = PROVIDERS[provider];
	const customModel = settings['assistant.apiModel'].trim();
	const model = customModel || settings[`${provider}.model`] || preset.defaultModel;
	return { provider, model };
}

export function repairMessageHistory(messages: readonly AgentMessage[]): AgentMessage[] {
	const repaired: AgentMessage[] = [];
	let i = 0;
	while (i < messages.length) {
		const msg = messages[i];
		if (!msg || typeof msg !== 'object') {
			i++;
			continue;
		}
		if (msg.role === 'user') {
			repaired.push(msg);
			i++;
			continue;
		}
		if (repaired.length === 0) {
			i++;
			continue;
		}
		if (msg.role === 'assistant') {
			const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
			if (!calls.length) {
				repaired.push(msg);
				i++;
				continue;
			}
			const next = messages[i + 1];
			if (next && next.role === 'tool' && Array.isArray(next.results)) {
				const validCallIds = new Set(calls.map((c) => c.id));
				const seen = new Set<string>();
				const paired: AgentToolResult[] = [];
				for (const res of next.results) {
					if (validCallIds.has(res.toolCallId) && !seen.has(res.toolCallId)) {
						seen.add(res.toolCallId);
						paired.push(res);
					}
				}
				if (seen.size === validCallIds.size) {
					repaired.push(msg, { role: 'tool', results: paired });
				} else if (i + 2 < messages.length) {
					for (const call of calls) {
						if (!seen.has(call.id)) {
							paired.push({
								toolCallId: call.id,
								name: call.name,
								content: 'Cancelled by user.',
								isError: true,
							});
						}
					}
					repaired.push(msg, { role: 'tool', results: paired });
				}
				// If corrupted partially paired tool turn is trailing at end, drop it.
				i += 2;
				continue;
			}
			if (i + 1 >= messages.length) {
				// Drop corrupted trailing assistant(toolCalls) without matching tool_result.
				i++;
				continue;
			}
			repaired.push(msg, {
				role: 'tool',
				results: calls.map((call) => ({
					toolCallId: call.id,
					name: call.name,
					content: 'Cancelled by user.',
					isError: true,
				})),
			});
			i++;
			continue;
		}
		// Drop orphaned tool message without preceding assistant(toolCalls).
		i++;
	}
	return repaired;
}

export function sliceMessageHistory(messages: readonly AgentMessage[], maxMessages = KEPT_MESSAGES): AgentMessage[] {
	const clean = repairMessageHistory(messages);
	if (clean.length <= maxMessages) {
		return clean;
	}
	const targetStart = clean.length - maxMessages;
	let start = targetStart;
	while (start < clean.length && clean[start].role !== 'user') {
		start++;
	}
	if (start < clean.length) {
		return clean.slice(start);
	}
	let back = targetStart;
	while (back > 0 && clean[back].role !== 'user') {
		back--;
	}
	return clean.slice(back);
}

export class ApiAssistant implements AssistantAPI {
	private transcript = new Transcript();
	private messages: AgentMessage[] = [];
	private notes: string[] = [];
	private busy = false;
	private status = '';
	private stopped = false;
	private disposed = false;
	private resetting = false;
	private activeAbort?: AbortController;
	private running?: Promise<unknown>;
	private saving: Promise<void> = Promise.resolve();
	private askCount = 0;
	private readonly asks = new Map<string, (allow?: boolean) => void>();
	private readonly listeners = new Set<(event: AssistantEvent) => void>();
	private readonly turnListeners = new Set<(changes: Change[]) => void>();
	private selected: Record<string, string> = {};
	private cachedOptions: AssistantOption[] = [];
	private lastOptionsJson = '[]';
	private lastSettingsSig = '';
	private persisted = false;

	constructor(private readonly adapter: BookHostAdapter) {
		this.lastSettingsSig = this.defaultTargetSignature();
	}

	private defaultTargetSignature(): string {
		const s = this.adapter.settings();
		const target = resolveDefaultModelTarget(s);
		return JSON.stringify([s['assistant.apiProvider'], s['assistant.apiModel'], target.provider, target.model]);
	}

	async load(): Promise<void> {
		const storedSelected = await this.adapter.loadSelectedOptions?.();
		if (storedSelected && typeof storedSelected === 'object') {
			this.selected = { ...storedSelected };
		}
		const raw = await this.adapter.loadSession();
		if (raw !== undefined) {
			try {
				const parsed = JSON.parse(raw) as Partial<SavedApiSession>;
				this.persisted = true;
				this.messages = Array.isArray(parsed.messages) ? repairMessageHistory(parsed.messages) : [];
				this.notes = Array.isArray(parsed.notes) ? parsed.notes : [];
				this.transcript = new Transcript(Array.isArray(parsed.items) ? parsed.items : []);
				for (const item of this.transcript.items) {
					if (item.kind === 'ask' && !item.answer) {
						item.closed = true;
					}
					if (item.kind === 'tool' && (item.status === 'pending' || item.status === 'in_progress')) {
						item.status = 'stopped';
					}
				}
			} catch {
				// Ignore corrupt saved transcript and start clean.
			}
		}
		await this.rebuildOptions(false);
	}

	hasConversation(): boolean {
		return this.messages.length > 0 || this.transcript.items.length > 0;
	}

	isBusy(): boolean {
		return this.busy;
	}

	onChanged(listener: (event: AssistantEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	onTurnEnded(listener: (changes: Change[]) => void): () => void {
		this.turnListeners.add(listener);
		return () => {
			this.turnListeners.delete(listener);
		};
	}

	private emit(event: AssistantEvent): void {
		if (!this.disposed) {
			this.listeners.forEach((listener) => listener(event));
		}
	}

	private show(index: number): void {
		this.emit({ type: 'item', index, item: structuredClone(this.transcript.items[index]) });
	}

	private notice(level: 'info' | 'error', text: string, detail?: string): void {
		this.show(this.transcript.push({ kind: 'notice', level, text, detail }));
	}

	private setStatus(status: string): void {
		this.status = status;
		this.emit({ type: 'status', busy: this.busy, status });
	}

	private emitState(): void {
		this.emit({ type: 'state', state: this.snapshotState() });
	}

	private snapshotState(): AssistantState {
		return {
			items: structuredClone(this.transcript.items),
			busy: this.busy,
			status: this.status,
			options: structuredClone(this.cachedOptions),
		};
	}

	async state(): Promise<AssistantState> {
		if (!this.cachedOptions.length) {
			await this.rebuildOptions(false);
		}
		return this.snapshotState();
	}

	async probe(): Promise<boolean> {
		await this.rebuildOptions(true);
		return this.cachedOptions.length > 0;
	}

	async refreshOptions(): Promise<void> {
		const sig = this.defaultTargetSignature();
		if (sig !== this.lastSettingsSig) {
			this.lastSettingsSig = sig;
			// Settings changed the effective default assistant target: drop stale picker override so settings take effect.
			delete this.selected.model;
			await this.adapter.saveSelectedOptions?.({ ...this.selected });
		}
		await this.rebuildOptions(true);
	}

	private async rebuildOptions(notify: boolean): Promise<void> {
		const settings = this.adapter.settings();
		const target = resolveDefaultModelTarget(settings);
		const modelValues: AssistantOptionValue[] = [];
		const seenValues = new Set<string>();

		const addChoice = (provider: ProviderId, model: string, description?: string) => {
			if (!model) {
				return;
			}
			const value = encodeModelChoice(provider, model);
			if (seenValues.has(value)) {
				return;
			}
			seenValues.add(value);
			modelValues.push({
				value,
				name: `${zh.providers[provider]} · ${model}`,
				...(description ? { description } : {}),
			});
		};

		// Always include the effective configured target first.
		addChoice(target.provider, target.model);

		// Include all configured providers that have an API key (or local openaiCompatible with model & URL).
		for (const pid of PROVIDER_ORDER) {
			const preset = PROVIDERS[pid];
			const model = settings[`${pid}.model`] || preset.defaultModel;
			if (!model) {
				continue;
			}
			const hasKey = this.adapter.hasKey ? await this.adapter.hasKey(pid) : Boolean(await this.adapter.getKey(pid));
			const ready = preset.keyRequired ? hasKey : Boolean(settings['openaiCompatible.baseUrl'].trim() && model);
			if (ready || pid === target.provider) {
				addChoice(pid, model);
			}
		}

		// Ensure there is always at least one choice even when openaiCompatible has no model configured yet.
		if (!modelValues.length) {
			const fallbackProvider: ProviderId = 'gemini';
			addChoice(fallbackProvider, PROVIDERS[fallbackProvider].defaultModel);
		}

		const wantedModel = this.selected.model;
		const activeModel =
			wantedModel && modelValues.some((entry) => entry.value === wantedModel)
				? wantedModel
				: modelValues[0].value;

		const thoughtValues: AssistantOptionValue[] = [
			{ value: 'off', name: zh.assistantThoughtLevels.off },
			{ value: 'low', name: zh.assistantThoughtLevels.low },
			{ value: 'medium', name: zh.assistantThoughtLevels.medium },
			{ value: 'high', name: zh.assistantThoughtLevels.high },
		];
		const wantedThought = this.selected.thought_level;
		const activeThought: ThoughtLevel =
			wantedThought === 'off' || wantedThought === 'low' || wantedThought === 'medium' || wantedThought === 'high'
				? wantedThought
				: 'off';

		const nextOptions: AssistantOption[] = [
			{ id: 'model', name: zh.model, category: 'model', value: activeModel, values: modelValues },
			{ id: 'thought_level', name: zh.assistantEffort, category: 'thought_level', value: activeThought, values: thoughtValues },
		];

		this.cachedOptions = nextOptions;
		const serialized = JSON.stringify(nextOptions);
		if (notify && serialized !== this.lastOptionsJson) {
			this.lastOptionsJson = serialized;
			this.emit({ type: 'options', options: structuredClone(nextOptions) });
		} else {
			this.lastOptionsJson = serialized;
		}
	}

	async setOption(id: string, value: string): Promise<boolean> {
		if (this.busy || this.disposed || this.resetting) {
			return false;
		}
		if (!this.cachedOptions.length) {
			await this.rebuildOptions(false);
		}
		const option = this.cachedOptions.find((item) => item.id === id);
		if (!option || !option.values.some((entry) => entry.value === value)) {
			return false;
		}
		this.selected[id] = value;
		await this.adapter.saveSelectedOptions?.({ ...this.selected });
		await this.rebuildOptions(true);
		return true;
	}

	private activeModelConfig(): { provider: ProviderId; model: string; thoughtLevel: ThoughtLevel } {
		const modelOpt = this.cachedOptions.find((item) => item.id === 'model');
		const decoded = modelOpt ? decodeModelChoice(modelOpt.value) : undefined;
		const fallback = resolveDefaultModelTarget(this.adapter.settings());
		const thoughtOpt = this.cachedOptions.find((item) => item.id === 'thought_level');
		const thoughtValue = thoughtOpt?.value;
		const thoughtLevel: ThoughtLevel =
			thoughtValue === 'off' || thoughtValue === 'low' || thoughtValue === 'medium' || thoughtValue === 'high'
				? thoughtValue
				: 'off';
		return {
			provider: decoded?.provider ?? fallback.provider,
			model: decoded?.model ?? fallback.model,
			thoughtLevel,
		};
	}

	private save(): Promise<void> {
		const saved: SavedApiSession = {
			messages: sliceMessageHistory(this.messages, KEPT_MESSAGES),
			items: this.transcript.kept(),
			notes: this.notes,
		};
		const text = JSON.stringify(saved);
		const next = this.saving.then(async () => {
			await this.adapter.saveSession(text);
			this.persisted = true;
		});
		this.saving = next.catch(() => {});
		return next;
	}

	private ask(title: string, detail: string, signal?: AbortSignal): Promise<boolean> {
		if (this.stopped || this.disposed || signal?.aborted) {
			return Promise.resolve(false);
		}
		const options: AskOption[] = [
			{ id: 'allow', name: m.allow, kind: 'allow_once' },
			{ id: 'reject', name: m.reject, kind: 'reject_once' },
		];
		const id = String(++this.askCount);
		const item: Extract<Item, { kind: 'ask' }> = { kind: 'ask', id, title, detail, options };
		const index = this.transcript.push(item);
		return new Promise((resolve) => {
			const abort = () => this.asks.get(id)?.();
			this.asks.set(id, (allow) => {
				this.asks.delete(id);
				signal?.removeEventListener('abort', abort);
				const chosen = allow === undefined ? undefined : options.find((opt) => opt.kind === (allow ? 'allow_once' : 'reject_once'));
				if (chosen) {
					item.answer = chosen.name;
				} else {
					item.closed = true;
				}
				this.show(index);
				resolve(allow === true);
			});
			signal?.addEventListener('abort', abort, { once: true });
			this.show(index);
		});
	}

	async answer(id: string, allow: boolean): Promise<void> {
		this.asks.get(id)?.(allow);
	}

	async openLink(href: string): Promise<void> {
		await this.adapter.openLink?.(href);
	}

	private async ensureNoSymlinkInPath(relPath: string): Promise<void> {
		if (!relPath) {
			return;
		}
		const parts = relPath.split('/');
		let current = '';
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			const st = await this.adapter.stat(current);
			if (st.exists && st.isSymbolicLink) {
				throw new Error(zh.renameLink);
			}
		}
	}

	private async ensureWriteAllowed(actionLabel: string, paths: readonly string[], signal: AbortSignal): Promise<void> {
		const needsAsk = paths.filter((p) => !isAutoAllowedWritePath(p));
		if (!needsAsk.length) {
			return;
		}
		const allowed = await this.ask(actionLabel, needsAsk.join('\n'), signal);
		if (!allowed) {
			throw new Error(m.denied);
		}
	}

	private async walkBookFiles(startDir: string): Promise<string[]> {
		const results: string[] = [];
		const visit = async (dir: string): Promise<void> => {
			if (results.length >= MAX_LIST_ENTRIES) {
				return;
			}
			const entries = await this.adapter.readdir(dir);
			const sorted = [...entries].sort((a, b) => comparePaths(a.name, b.name));
			for (const entry of sorted) {
				if (results.length >= MAX_LIST_ENTRIES) {
					return;
				}
				if (entry.isSymbolicLink) {
					continue;
				}
				const child = dir ? `${dir}/${entry.name}` : entry.name;
				if (skipsFolder(child)) {
					continue;
				}
				if (entry.isDirectory) {
					await visit(child);
				} else if (entry.isFile) {
					results.push(child);
				}
			}
		};
		await visit(startDir);
		return results.sort(comparePaths);
	}

	private assertExistingFileBacked(rel: string, st: BookHostStat, trackedHashes: ReadonlyMap<string, string>): void {
		if (!st.exists) {
			return;
		}
		if (st.isSymbolicLink) {
			throw new Error(zh.renameLink);
		}
		if (st.isDirectory) {
			throw new Error(`EISDIR: ${rel} is a directory; this tool only operates on regular files.`);
		}
		if (!st.isFile) {
			throw new Error(`${rel} is not a regular file.`);
		}
		if (!trackedHashes.has(rel)) {
			throw new Error(
				`Cannot modify ${rel}: existing file is not backed up in the turn snapshot (exceeds 5 MiB limit or binary/untracked).`,
			);
		}
	}

	private async executeTool(
		call: AgentToolCall,
		signal: AbortSignal,
		trackedHashes: Map<string, string>,
	): Promise<{ content: string; isError?: boolean; mutatedPaths: string[] }> {
		if (call.parseError) {
			return { content: `Invalid tool arguments JSON: ${call.parseError}`, isError: true, mutatedPaths: [] };
		}
		if (signal.aborted || this.stopped || this.disposed) {
			return { content: m.denied, isError: true, mutatedPaths: [] };
		}
		const args = call.arguments;
		try {
			switch (call.name) {
				case 'list_files': {
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const rel = normalizeBookRelPath(rawPath, true);
					await this.ensureNoSymlinkInPath(rel);
					if (rel) {
						const st = await this.adapter.stat(rel);
						if (!st.exists) {
							return { content: m.fileMissing, isError: true, mutatedPaths: [] };
						}
						if (st.isFile) {
							return { content: rel, mutatedPaths: [] };
						}
					}
					const files = await this.walkBookFiles(rel);
					if (!files.length) {
						return { content: '(empty)', mutatedPaths: [] };
					}
					const suffix = files.length >= MAX_LIST_ENTRIES ? `\n… (truncated at ${MAX_LIST_ENTRIES} files)` : '';
					return { content: `${files.join('\n')}${suffix}`, mutatedPaths: [] };
				}

				case 'search_files': {
					const query = typeof args.query === 'string' ? args.query : '';
					if (!query) {
						return { content: 'query must be non-empty', isError: true, mutatedPaths: [] };
					}
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const rel = normalizeBookRelPath(rawPath, true);
					await this.ensureNoSymlinkInPath(rel);
					let targets: string[];
					if (rel) {
						const st = await this.adapter.stat(rel);
						if (!st.exists) {
							return { content: m.fileMissing, isError: true, mutatedPaths: [] };
						}
						targets = st.isFile ? [rel] : await this.walkBookFiles(rel);
					} else {
						targets = await this.walkBookFiles('');
					}
					const needle = query.toLowerCase();
					const matches: string[] = [];
					for (const filePath of targets) {
						if (matches.length >= MAX_SEARCH_MATCHES) {
							break;
						}
						if (!SEARCHABLE_EXTENSIONS.test(filePath)) {
							continue;
						}
						const bytes = await this.adapter.readBytes(filePath);
						if (!bytes || bytes.byteLength > MAX_SEARCH_FILE_BYTES) {
							continue;
						}
						let text: string;
						try {
							text = decodeUtf8Strict(bytes);
						} catch {
							continue;
						}
						const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
						for (let i = 0; i < lines.length && matches.length < MAX_SEARCH_MATCHES; i++) {
							if (lines[i].toLowerCase().includes(needle)) {
								matches.push(`${filePath}:${i + 1}: ${lines[i].slice(0, 200)}`);
							}
						}
					}
					return {
						content: matches.length ? matches.join('\n') : '(no matches)',
						mutatedPaths: [],
					};
				}

				case 'read_file': {
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const rel = normalizeBookRelPath(rawPath, false);
					await this.ensureNoSymlinkInPath(rel);
					const bytes = await this.adapter.readBytes(rel);
					if (bytes === undefined) {
						return { content: m.fileMissing, isError: true, mutatedPaths: [] };
					}
					const text = decodeUtf8Strict(bytes).replace(/\r\n|\r/g, '\n');
					const allLines = text.split('\n');
					const startLine = typeof args.start_line === 'number' && Number.isFinite(args.start_line) ? Math.max(1, Math.floor(args.start_line)) : 1;
					const requestedEnd =
						typeof args.end_line === 'number' && Number.isFinite(args.end_line)
							? Math.max(startLine, Math.floor(args.end_line))
							: Math.min(allLines.length, startLine + MAX_READ_LINES - 1);
					const endLine = Math.min(allLines.length, requestedEnd);
					const numbered: string[] = [];
					for (let line = startLine; line <= endLine; line++) {
						numbered.push(`${line}: ${allLines[line - 1]}`);
					}
					const truncated = endLine < allLines.length ? `\n… (${allLines.length - endLine} more lines)` : '';
					return { content: `${numbered.join('\n')}${truncated}`, mutatedPaths: [] };
				}

				case 'write_file': {
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const content = typeof args.content === 'string' ? args.content : undefined;
					if (content === undefined) {
						return { content: 'content must be a string', isError: true, mutatedPaths: [] };
					}
					const rel = normalizeBookRelPath(rawPath, false);
					await this.ensureNoSymlinkInPath(rel);
					const st = await this.adapter.stat(rel);
					this.assertExistingFileBacked(rel, st, trackedHashes);
					await this.ensureWriteAllowed(`write_file ${rel}`, [rel], signal);

					const incoming = parseLineEndings(content);
					const expectedHash = trackedHashes.get(rel);
					let targetEnding: LineEnding = incoming.lineEnding;
					if (expectedHash !== undefined) {
						const existingBytes = await this.adapter.readBytes(rel);
						if (existingBytes === undefined) {
							throw new Error(`ECONFLICT: ${rel} was removed externally during this turn.`);
						}
						if (existingBytes.byteLength > MAX_FILE_BYTES) {
							throw new Error(
								`Cannot modify ${rel}: existing file is not backed up in the turn snapshot (exceeds 5 MiB limit or binary/untracked).`,
							);
						}
						if (sha256Hex(existingBytes) !== expectedHash) {
							throw new Error(`ECONFLICT: ${rel} was modified externally during this turn.`);
						}
						const existingRaw = decodeUtf8Strict(existingBytes);
						targetEnding = parseLineEndings(existingRaw).lineEnding;
					}
					const outText = incoming.text.replaceAll('\n', targetEnding);
					await this.adapter.writeTextAtomic(
						rel,
						outText,
						expectedHash !== undefined ? { expectedSha256: expectedHash } : { exclusive: true },
					);
					trackedHashes.set(rel, sha256Text(outText));
					return { content: `Wrote ${rel} (${incoming.text.length} chars).`, mutatedPaths: [rel] };
				}

				case 'edit_file': {
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const oldString = typeof args.old_string === 'string' ? args.old_string : '';
					const newString = typeof args.new_string === 'string' ? args.new_string : undefined;
					const replaceAll = args.replace_all === true;
					if (!oldString || newString === undefined) {
						return { content: 'old_string (non-empty) and new_string are required', isError: true, mutatedPaths: [] };
					}
					const rel = normalizeBookRelPath(rawPath, false);
					await this.ensureNoSymlinkInPath(rel);
					const st = await this.adapter.stat(rel);
					if (!st.exists) {
						return { content: m.fileMissing, isError: true, mutatedPaths: [] };
					}
					this.assertExistingFileBacked(rel, st, trackedHashes);
					const expectedHash = trackedHashes.get(rel)!;
					await this.ensureWriteAllowed(`edit_file ${rel}`, [rel], signal);

					const existingBytes = await this.adapter.readBytes(rel);
					if (existingBytes === undefined) {
						return { content: m.fileMissing, isError: true, mutatedPaths: [] };
					}
					if (existingBytes.byteLength > MAX_FILE_BYTES) {
						throw new Error(
							`Cannot modify ${rel}: existing file is not backed up in the turn snapshot (exceeds 5 MiB limit or binary/untracked).`,
						);
					}
					if (sha256Hex(existingBytes) !== expectedHash) {
						throw new Error(`ECONFLICT: ${rel} was modified externally during this turn.`);
					}
					const existingRaw = decodeUtf8Strict(existingBytes);
					const doc = parseLineEndings(existingRaw);
					const normalizedOld = oldString.replace(/\r\n|\r/g, '\n');
					const normalizedNew = parseLineEndings(newString).text;

					let count = 0;
					let searchFrom = 0;
					while (true) {
						const idx = doc.text.indexOf(normalizedOld, searchFrom);
						if (idx === -1) {
							break;
						}
						count++;
						searchFrom = idx + normalizedOld.length;
					}
					if (count === 0) {
						return { content: `old_string not found in ${rel}`, isError: true, mutatedPaths: [] };
					}
					if (count > 1 && !replaceAll) {
						return {
							content: `old_string matched ${count} places in ${rel}; provide more context or set replace_all: true`,
							isError: true,
							mutatedPaths: [],
						};
					}
					const updated = replaceAll
						? doc.text.split(normalizedOld).join(normalizedNew)
						: (() => {
								const at = doc.text.indexOf(normalizedOld);
								return doc.text.slice(0, at) + normalizedNew + doc.text.slice(at + normalizedOld.length);
							})();
					const outText = updated.replaceAll('\n', doc.lineEnding);
					await this.adapter.writeTextAtomic(rel, outText, { expectedSha256: expectedHash });
					trackedHashes.set(rel, sha256Text(outText));
					return { content: `Edited ${rel} (${replaceAll ? count : 1} replacement${count > 1 && replaceAll ? 's' : ''}).`, mutatedPaths: [rel] };
				}

				case 'move_file': {
					const rawFrom = typeof args.from_path === 'string' ? args.from_path : '';
					const rawTo = typeof args.to_path === 'string' ? args.to_path : '';
					const from = normalizeBookRelPath(rawFrom, false);
					const to = normalizeBookRelPath(rawTo, false);
					await this.ensureNoSymlinkInPath(from);
					await this.ensureNoSymlinkInPath(to);
					const fromSt = await this.adapter.stat(from);
					if (!fromSt.exists) {
						return { content: m.fileMissing, isError: true, mutatedPaths: [] };
					}
					this.assertExistingFileBacked(from, fromSt, trackedHashes);
					const toSt = await this.adapter.stat(to);
					if (toSt.exists) {
						return { content: zh.fileExists, isError: true, mutatedPaths: [] };
					}
					await this.ensureWriteAllowed(`move_file ${from} → ${to}`, [from, to], signal);
					const movedHash = trackedHashes.get(from);
					await this.adapter.moveExclusive(from, to);
					trackedHashes.delete(from);
					if (movedHash !== undefined) {
						trackedHashes.set(to, movedHash);
					}
					return { content: `Moved ${from} → ${to}.`, mutatedPaths: [from, to] };
				}

				case 'trash_file': {
					const rawPath = typeof args.path === 'string' ? args.path : '';
					const rel = normalizeBookRelPath(rawPath, false);
					await this.ensureNoSymlinkInPath(rel);
					const st = await this.adapter.stat(rel);
					if (!st.exists) {
						return { content: m.fileMissing, isError: true, mutatedPaths: [] };
					}
					this.assertExistingFileBacked(rel, st, trackedHashes);
					const expectedHash = trackedHashes.get(rel)!;
					await this.ensureWriteAllowed(`trash_file ${rel}`, [rel], signal);
					await this.adapter.trash(rel, { expectedSha256: expectedHash });
					trackedHashes.delete(rel);
					return { content: `Moved ${rel} to trash.`, mutatedPaths: [rel] };
				}

				default:
					return { content: `Unknown tool: ${call.name}`, isError: true, mutatedPaths: [] };
			}
		} catch (error) {
			return {
				content: error instanceof Error ? error.message : String(error),
				isError: true,
				mutatedPaths: [],
			};
		}
	}

	async send(text: string, context: Partial<EditorContext> = {}): Promise<boolean> {
		const trimmed = text.trim();
		if (!trimmed) {
			return false;
		}
		if (context.path !== undefined) {
			normalizeBookRelPath(context.path, false);
		}
		if (this.busy || this.disposed || this.resetting || this.adapter.isReverting?.()) {
			return false;
		}
		this.busy = true;
		this.stopped = false;
		this.setStatus(m.working);
		const runTask = this.runTurn(trimmed, context).finally(async () => {
			try {
				await this.save();
			} finally {
				this.activeAbort = undefined;
				this.busy = false;
				this.setStatus('');
			}
		});
		this.running = runTask.catch(() => undefined);
		return runTask;
	}

	private async runTurn(text: string, context: Partial<EditorContext>): Promise<boolean> {
		await this.rebuildOptions(true);
		const settings = this.adapter.settings();
		const { provider, model, thoughtLevel } = this.activeModelConfig();
		const preset = PROVIDERS[provider];
		const baseUrl = provider === 'openaiCompatible' ? settings['openaiCompatible.baseUrl'] : preset.baseUrl;
		const apiKey = await this.adapter.getKey(provider);
		const hasKey = this.adapter.hasKey ? await this.adapter.hasKey(provider) : Boolean(apiKey);

		if (!model) {
			this.notice('error', zh.assistantMissingModel);
			return false;
		}
		if (preset.keyRequired && !hasKey) {
			this.notice('error', zh.assistantMissingKey(zh.providers[provider]));
			return false;
		}
		if (!baseUrl.trim()) {
			this.notice('error', zh.assistantMissingModel);
			return false;
		}

		const names = await this.adapter.names();
		if (this.stopped || this.disposed) {
			return false;
		}

		const beginSnapshot = () => (this.stopped || this.disposed ? Promise.resolve(undefined) : this.adapter.beginTurnSnapshot(titleOf(text)));
		const record = await (this.adapter.beforeTurn ? this.adapter.beforeTurn(beginSnapshot) : beginSnapshot());
		if (!record) {
			return false;
		}

		const pendingNotes = this.notes.splice(0);
		const block = editorContextBlock({ ...context, notes: pendingNotes }, names.language);
		this.show(
			this.transcript.push({
				kind: 'user',
				text,
				context:
					context.path === undefined ? undefined : m.context(context.path, context.line, [...(context.selection?.text ?? '')].length),
			}),
		);

		const userPayload = block ? `${block}\n\n${text}` : text;
		this.messages.push({ role: 'user', text: userPayload });
		await this.save();

		const abort = new AbortController();
		this.activeAbort = abort;
		const systemPrompt = workspaceBrief(names);
		const extraBody: Record<string, unknown> = { ...settings.extraRequestBody };

		let stop = 'end_turn';
		const turnUsage: Usage = {};
		let anyUsage = false;
		const mutatedPaths = new Set<string>();
		const trackedHashes = new Map<string, string>(Object.entries(record.files));

		try {
			for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
				if (this.stopped || this.disposed || abort.signal.aborted) {
					stop = 'cancelled';
					break;
				}
				const step = await streamAgentStep(
					{
						provider,
						protocol: preset.protocol,
						baseUrl,
						apiKey,
						model,
						system: systemPrompt,
						messages: this.messages,
						tools: API_ASSISTANT_TOOLS,
						thoughtLevel,
						maxTokensField: preset.maxTokensField,
						extraBody,
						transport: this.adapter.transportFor ? this.adapter.transportFor(provider) : this.adapter.transport,
					},
					{
						signal: abort.signal,
						onThoughtDelta: (delta) => {
							const idx = this.transcript.apply({
								sessionUpdate: 'agent_thought_chunk',
								content: { type: 'text', text: delta },
							});
							if (idx !== undefined) {
								this.show(idx);
							}
						},
						onTextDelta: (delta) => {
							const idx = this.transcript.apply({
								sessionUpdate: 'agent_message_chunk',
								content: { type: 'text', text: delta },
							});
							if (idx !== undefined) {
								this.show(idx);
							}
						},
						onToolCallStart: ({ id, name }) => {
							const idx = this.transcript.apply({
								sessionUpdate: 'tool_call',
								toolCallId: id,
								title: name,
								kind: toolKindOf(name) as 'read' | 'edit' | 'delete' | 'move' | 'search' | 'other',
								status: 'in_progress',
							});
							if (idx !== undefined) {
								this.show(idx);
							}
						},
					},
				);
				if (addUsage(turnUsage, step.usage)) {
					anyUsage = true;
				}
				if (step.status === 'cancelled' || step.stopReason === 'cancelled' || this.stopped || this.disposed || abort.signal.aborted) {
					stop = 'cancelled';
					break;
				}
				if (step.status === 'error' || step.stopReason === 'error') {
					stop = 'failed';
					this.notice('error', m.failure(step.error ?? 'Stream interrupted before completion'));
					break;
				}

				const willRunTools = step.stopReason === 'tool_use' && step.message.toolCalls.length > 0;
				const filteredAnthropicBlocks = step.message.anthropicBlocks?.filter((block) => block.kind !== 'tool_use');
				const assistantMessage: Extract<AgentMessage, { role: 'assistant' }> = willRunTools
					? step.message
					: {
							...step.message,
							toolCalls: [],
							...(step.message.anthropicBlocks
								? { anthropicBlocks: filteredAnthropicBlocks?.length ? filteredAnthropicBlocks : undefined }
								: {}),
						};
				if (
					willRunTools ||
					assistantMessage.text ||
					assistantMessage.thinking ||
					assistantMessage.thinkingBlocks?.length ||
					assistantMessage.anthropicBlocks?.length
				) {
					this.messages.push(assistantMessage);
				}
				stop = step.stopReason;

				if (!willRunTools) {
					break;
				}

				const results: AgentToolResult[] = [];
				try {
					for (const call of step.message.toolCalls) {
						if (this.stopped || this.disposed || abort.signal.aborted) {
							stop = 'cancelled';
							break;
						}
						const paths = toolPathsOf(call);
						const startIdx = this.transcript.apply({
							sessionUpdate: 'tool_call_update',
							toolCallId: call.id,
							title: toolTitleOf(call),
							kind: toolKindOf(call.name) as 'read' | 'edit' | 'delete' | 'move' | 'search' | 'other',
							status: 'in_progress',
							locations: paths.map((p) => ({ path: p })),
						});
						if (startIdx !== undefined) {
							this.show(startIdx);
						}

						const outcome = await this.executeTool(call, abort.signal, trackedHashes);
						outcome.mutatedPaths.forEach((p) => mutatedPaths.add(p));
						const cancelledDuringTool = this.stopped || this.disposed || abort.signal.aborted;
						if (!cancelledDuringTool) {
							const endIdx = this.transcript.apply({
								sessionUpdate: 'tool_call_update',
								toolCallId: call.id,
								status: outcome.isError ? 'failed' : 'completed',
							});
							if (endIdx !== undefined) {
								this.show(endIdx);
							}
						}
						results.push({
							toolCallId: call.id,
							name: call.name,
							content: cancelledDuringTool ? 'Cancelled by user.' : outcome.content,
							...(cancelledDuringTool || outcome.isError ? { isError: true } : {}),
						});
						if (cancelledDuringTool) {
							stop = 'cancelled';
							break;
						}
					}
				} finally {
					// Guarantee every tool_use id in `step.message` is paired with a tool_result,
					// even if stopped/cancelled or an error occurs mid-batch.
					const answeredIds = new Set(results.map((r) => r.toolCallId));
					for (const call of step.message.toolCalls) {
						if (!answeredIds.has(call.id)) {
							results.push({
								toolCallId: call.id,
								name: call.name,
								content: 'Cancelled by user.',
								isError: true,
							});
						}
					}
					this.messages.push({ role: 'tool', results });
				}
				if (stop === 'cancelled') {
					break;
				}
				if (round === MAX_TOOL_ROUNDS - 1) {
					stop = 'max_turn_requests';
				}
			}
		} catch (error) {
			if (this.stopped || this.disposed || abort.signal.aborted) {
				stop = 'cancelled';
			} else {
				stop = 'failed';
				this.notice('error', m.failure(error instanceof Error ? error.message : String(error)));
			}
		}

		for (const settle of this.asks.values()) {
			settle();
		}

		const changes = await this.adapter.finishTurnSnapshot(record.id);
		this.transcript
			.endTurn({ kind: 'turn', ...(changes.length && { record: record.id }), stop, changes })
			.forEach((index) => this.show(index));

		const changedPaths = [...new Set([...changes.map((c) => c.path), ...mutatedPaths])];
		if (changedPaths.length) {
			await this.adapter.onFilesChanged?.(changedPaths);
		}
		this.turnListeners.forEach((listener) => listener(changes));

		if (anyUsage && this.adapter.recordUsage) {
			const rates = ratesFor(model, new Date(), preset.pricing, settings['usage.prices']);
			const cost = rates ? costOf(turnUsage, rates) : undefined;
			try {
				await this.adapter.recordUsage(assistantUsageKey(`${provider}/${model}`), turnUsage, cost);
			} catch (error) {
				this.notice('error', m.failure(error instanceof Error ? error.message : String(error)));
			}
		}

		return true;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const settle of this.asks.values()) {
			settle();
		}
		this.activeAbort?.abort();
	}

	async newSession(): Promise<void> {
		if (this.resetting || this.disposed || this.adapter.isReverting?.()) {
			return;
		}
		this.resetting = true;
		try {
			await this.stop();
			await this.running;
			this.messages = [];
			this.notes = [];
			this.transcript = new Transcript();
			await this.save();
			this.emitState();
		} finally {
			this.resetting = false;
		}
	}

	async recordRevert(target: SnapshotRecord, record: SnapshotRecord): Promise<void> {
		if (this.disposed || !record.changes?.length) {
			return;
		}
		this.transcript.push({
			kind: 'turn',
			record: record.id,
			stop: 'reverted',
			...((target.kind === 'turn' || target.kind === 'revert') && { target: target.id }),
			changes: record.changes,
		});
		this.notes.push(
			revertNote(
				record.changes.map((change) => change.path),
				(await this.adapter.names()).language,
			),
		);
		this.emitState();
		await this.save();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.stop();
		await this.running;
		if (this.persisted || this.hasConversation() || this.notes.length > 0) {
			await this.save();
		}
		this.listeners.clear();
		this.turnListeners.clear();
	}
}
