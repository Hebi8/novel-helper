import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
	AgentClient,
	AgentFailure,
	agentCommand,
	DEFAULT_AGY_MODEL,
	resolveAgentPreset,
	resolveAgyBinary,
	type AgentCommand,
	type AgentHandlers,
	type AgentPreset,
	type SessionConfigOption,
} from '../../acp/client';
import { whereIs } from '../../acp/places';
import { editorContextBlock, revertNote, workspaceBrief, type EditorContext } from '../../core/assistantBrief';
import { allowOnce, decide, pathsOf } from '../../core/permission';
import type { StoryNames } from '../../core/scaffold';
import { titleOf, type Change, type SnapshotRecord } from '../../core/snapshot';
import { Transcript, type AskOption, type Item } from '../../core/transcript';
import { assistantUsageKey, type Usage } from '../../core/usage';
import { SnapshotStore } from '../../storage/snapshotStore';
import type { UsageStore } from '../../storage/usageStore';
import type { Settings } from '../../shared/defaults';
import type { AssistantEvent, AssistantOption, AssistantOptionCategory, AssistantState } from '../../shared/assistant';
import type { StoredAgentOptions } from '../settings/store';
import { assistantMessages as m } from '../../shared/strings';
import { atomicWrite, readOptional } from '../book/files';
import { bookPath } from '../book/paths';
import { prepareAgentEnvironment } from './environment';
import { agentError, readForAgent, writeTarget } from './files';

interface Saved {
	session?: { agent: string; id?: string; cost?: number };
	items: Item[];
	notes?: string[];
}

export function assistantTranscriptPath(userData: string, root: string): string {
	const id = createHash('sha256').update(root).digest('hex');
	return join(userData, 'assistant', `${id}.json`);
}

export type SnapshotRecordLookup = (id: number) => Promise<SnapshotRecord | undefined>;

export function defaultSnapshotLookup(userData: string, root: string): SnapshotRecordLookup {
	let store: SnapshotStore | undefined;
	return (id) => {
		store ??= new SnapshotStore(root, userData, () => 1);
		return store.get(id);
	};
}

export async function isTurnRevertTarget(target: SnapshotRecord, lookup: SnapshotRecordLookup): Promise<boolean> {
	const seen = new Set<number>();
	let current: SnapshotRecord | undefined = target;
	while (current) {
		if (current.kind === 'turn') {
			return true;
		}
		if (current.kind !== 'revert' || current.target === undefined || seen.has(current.id)) {
			return false;
		}
		seen.add(current.id);
		current = await lookup(current.target);
	}
	return false;
}

export function shouldRecordRevert(hasConversation: boolean, target: SnapshotRecord, lookup: SnapshotRecordLookup): Promise<boolean> {
	return hasConversation ? Promise.resolve(true) : isTurnRevertTarget(target, lookup);
}

export async function recordRevertToDisk(
	userData: string,
	root: string,
	target: SnapshotRecord,
	record: SnapshotRecord,
	language: StoryNames['language'],
	lookup: SnapshotRecordLookup = defaultSnapshotLookup(userData, root),
): Promise<boolean> {
	if (!record.changes?.length) {
		return false;
	}
	const file = assistantTranscriptPath(userData, root);
	const raw = await readOptional(file);
	let saved: Saved | undefined;
	if (raw !== undefined) {
		try {
			saved = JSON.parse(raw) as Saved;
		} catch {
			return false;
		}
	}
	const hasHistory = Boolean(saved && (saved.session || saved.items.length > 0));
	if (!(await shouldRecordRevert(hasHistory, target, lookup))) {
		return false;
	}
	const transcript = new Transcript(saved?.items);
	transcript.push({
		kind: 'turn',
		record: record.id,
		stop: 'reverted',
		...((target.kind === 'turn' || target.kind === 'revert') && { target: target.id }),
		changes: record.changes,
	});
	const notes = [
		...(saved?.notes ?? []),
		revertNote(
			record.changes.map((change) => change.path),
			language,
		),
	];
	const next: Saved = { session: saved?.session, items: transcript.kept(), notes };
	await mkdir(dirname(file), { recursive: true });
	await atomicWrite(file, JSON.stringify(next));
	return true;
}

export interface AssistantOptions {
	root: string;
	userData: string;
	settings(): Settings;
	store?: SnapshotStore;
	usage?: UsageStore;
	beforeTurn?<T>(work: () => Promise<T>): Promise<T>;
	isReverting?(): boolean;
	assistantOptions?(agent: string): StoredAgentOptions | undefined;
	selectAssistantOption?(agent: string, id: string, value: string, options?: AssistantOption[]): void;
	syncAssistantOptions?(agent: string, options: AssistantOption[]): void;
	names(): Promise<StoryNames>;
	environment?(): Promise<void>;
	resolveAgy?(): string | undefined;
}

interface AgentTarget {
	preset: AgentPreset;
	/** Logical identity for session persistence and stored options ('agy' for Antigravity; command JSON for Claude/custom). */
	agentKey: string;
	/** Settings-derived process launch signature (changes when agyCustomizations or command/args change, independent of PATH). */
	launchKey: string;
	command: AgentCommand;
	agyCustomizations: boolean;
}

const categories: AssistantOptionCategory[] = ['model', 'thought_level'];
function extractOptions(configOptions: readonly SessionConfigOption[]): AssistantOption[] {
	return categories.flatMap((category) =>
		configOptions.flatMap((option) => {
			if (option.type !== 'select' || option.category !== category) {
				return [];
			}
			const values = option.options
				.flatMap((entry) => ('options' in entry ? entry.options : [entry]))
				.map(({ value, name, description }) => ({
					value,
					name,
					...(description ? { description } : {}),
				}));
			return values.length ? [{ id: option.id, name: option.name, category, value: option.currentValue, values }] : [];
		}),
	);
}

export class AssistantService {
	private transcript = new Transcript();
	private session?: Saved['session'];
	private client?: AgentClient;
	private clientAgentKey?: string;
	private clientLaunchKey?: string;
	private briefPending = false;
	private notes: string[] = [];
	private busy = false;
	private probing = false;
	private status = '';
	private stopped = false;
	private disposed = false;
	private resetting = false;
	private starting?: AbortController;
	private connecting?: {
		launchKey: string;
		controller: AbortController;
		promise: Promise<{ client: AgentClient; names: StoryNames; agentKey: string; launchKey: string }>;
	};
	private probingTask?: Promise<boolean>;
	private running?: Promise<unknown>;
	private configuring: Promise<void> = Promise.resolve();
	private saving: Promise<void> = Promise.resolve();
	private lastOptions = '[]';
	private askCount = 0;
	private seenFiles = new Map<string, string>();
	private readonly probedAgents = new Set<string>();
	private readonly localAgentOptions = new Map<string, StoredAgentOptions>();
	private readonly asks = new Map<string, (allow?: boolean) => void>();
	private readonly listeners = new Set<(event: AssistantEvent) => void>();
	private readonly turnListeners = new Set<(changes: Change[]) => void>();
	private readonly store: SnapshotStore;
	private readonly file: string;
	private readonly logFile: string;
	private persisted = false;
	constructor(private readonly options: AssistantOptions) {
		const id = createHash('sha256').update(options.root).digest('hex');
		this.file = assistantTranscriptPath(options.userData, options.root);
		this.logFile = join(options.userData, 'logs', `assistant-${id}.log`);
		this.store =
			options.store ??
			new SnapshotStore(
				options.root,
				options.userData,
				() => options.settings()['assistant.snapshots.keep'],
				() => options.settings()['snapshots.keep'],
			);
	}
	async load(): Promise<void> {
		await mkdir(dirname(this.file), { recursive: true });
		mkdirSync(dirname(this.logFile), { recursive: true });
		const text = await readOptional(this.file);
		if (text !== undefined) {
			this.persisted = true;
			const saved = JSON.parse(text) as Saved;
			this.session = saved.session;
			this.notes = saved.notes ?? [];
			this.transcript = new Transcript(saved.items);
			for (const item of this.transcript.items) {
				if (item.kind === 'ask' && !item.answer) {
					item.closed = true;
				}
				if (item.kind === 'tool' && (item.status === 'pending' || item.status === 'in_progress')) {
					item.status = 'stopped';
				}
			}
		}
		this.lastOptions = JSON.stringify(this.currentOptions());
	}
	hasConversation(): boolean {
		return Boolean(this.session || this.transcript.items.length > 0);
	}
	state(): AssistantState {
		const options = this.currentOptions();
		this.lastOptions = JSON.stringify(options);
		return {
			items: structuredClone(this.transcript.items),
			busy: this.busy,
			status: this.status,
			options,
			...(this.probing && { probing: true }),
		};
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
	refreshOptions(): void {
		const target = this.currentTarget();
		if (!this.busy && this.connecting && this.connecting.launchKey !== target?.launchKey) {
			this.connecting.controller.abort();
		}
		this.emitOptions();
	}
	private beforeTurn<T>(work: () => Promise<T>): Promise<T> {
		return this.options.beforeTurn ? this.options.beforeTurn(work) : work();
	}
	private getStored(agent: string): StoredAgentOptions | undefined {
		if (this.options.assistantOptions) {
			return this.options.assistantOptions(agent);
		}
		const stored = this.localAgentOptions.get(agent);
		return stored ? structuredClone(stored) : undefined;
	}
	private selectStored(agent: string, id: string, value: string, options?: AssistantOption[]): void {
		if (this.options.selectAssistantOption) {
			this.options.selectAssistantOption(agent, id, value, options);
			return;
		}
		const current = this.localAgentOptions.get(agent);
		const nextOptions = options ? structuredClone(options) : (current?.options ?? []);
		this.localAgentOptions.set(agent, { options: nextOptions, selected: { ...current?.selected, [id]: value } });
	}
	private syncStoredOptions(agent: string, options: AssistantOption[]): void {
		if (this.options.syncAssistantOptions) {
			this.options.syncAssistantOptions(agent, options);
			return;
		}
		const selected = { ...this.localAgentOptions.get(agent)?.selected };
		if (!options.length && !Object.keys(selected).length) {
			this.localAgentOptions.delete(agent);
		} else {
			this.localAgentOptions.set(agent, { options: structuredClone(options), selected });
		}
	}
	private agyGeminiDir(): string {
		return join(this.options.userData, 'agy-gemini');
	}
	private currentTarget(): AgentTarget | undefined {
		const settings = this.options.settings();
		const preset = resolveAgentPreset(settings['assistant.agent']);
		const agyCustomizations = settings['assistant.agyCustomizations'];
		const command = agentCommand({
			agent: preset,
			command: settings['assistant.command'],
			args: settings['assistant.args'],
			agyCustomizations,
			agyGeminiDir: this.agyGeminiDir(),
			// Defer actual agy binary lookup to connect() after prepareAgentEnvironment() loads login PATH.
			...(preset === 'agy' && { agyBinary: 'agy' }),
		});
		if (!command) {
			return undefined;
		}
		const launchKey = JSON.stringify(command);
		const agentKey = preset === 'agy' ? 'agy' : launchKey;
		return { preset, agentKey, launchKey, command, agyCustomizations };
	}
	private currentModelName(client: AgentClient, preset = resolveAgentPreset(this.options.settings()['assistant.agent'])): string {
		const modelOption = extractOptions(client.configOptions).find((option) => option.category === 'model');
		if (modelOption) {
			return modelOption.values.find((entry) => entry.value === modelOption.value)?.name ?? modelOption.value;
		}
		return preset === 'custom' ? 'custom' : preset === 'claude' ? 'Claude Code' : 'Google Antigravity';
	}
	private currentOptions(): AssistantOption[] {
		const target = this.currentTarget();
		if (!target) {
			return [];
		}
		if (this.client?.sessionId !== undefined && this.clientLaunchKey === target.launchKey && this.clientAgentKey === target.agentKey) {
			return extractOptions(this.client.configOptions);
		}
		const stored = this.getStored(target.agentKey);
		if (!stored) {
			return [];
		}
		return stored.options.map((option) => {
			const wanted = stored.selected[option.id];
			const value = wanted !== undefined && option.values.some((entry) => entry.value === wanted) ? wanted : option.value;
			return { ...option, value, values: option.values.map((entry) => ({ ...entry })) };
		});
	}
	private emitOptions(): void {
		if (this.disposed) {
			return;
		}
		const options = this.currentOptions();
		const next = JSON.stringify(options);
		if (next !== this.lastOptions) {
			this.lastOptions = next;
			this.emit({ type: 'options', options });
		}
	}
	private setProbing(probing: boolean): void {
		if (this.probing === probing) {
			return;
		}
		this.probing = probing;
		if (!this.disposed) {
			this.emit({ type: 'probing', probing });
		}
	}
	private syncLiveOptions(): void {
		if (!this.client || !this.clientAgentKey) {
			return;
		}
		this.syncStoredOptions(this.clientAgentKey, extractOptions(this.client.configOptions));
		this.emitOptions();
	}
	private async restoreStoredOptions(agentKey: string, client: AgentClient, preset: AgentPreset): Promise<void> {
		for (const category of categories) {
			for (const option of extractOptions(client.configOptions)) {
				if (option.category !== category) {
					continue;
				}
				const saved = this.getStored(agentKey)?.selected[option.id];
				const wanted = saved === undefined && preset === 'agy' && category === 'model' ? DEFAULT_AGY_MODEL : saved;
				if (wanted !== undefined && option.values.some((entry) => entry.value === wanted) && option.value !== wanted) {
					await client.setConfigOption(option.id, wanted);
				}
			}
		}
	}
	async probe(): Promise<boolean> {
		await this.configuring;
		if (this.busy || this.disposed || this.resetting) {
			return false;
		}
		const target = this.currentTarget();
		if (!target) {
			return false;
		}
		if (this.connecting?.launchKey === target.launchKey && this.probingTask) {
			return this.probingTask;
		}
		if (
			(this.client?.sessionId !== undefined && this.clientLaunchKey === target.launchKey) ||
			(this.getStored(target.agentKey)?.options.length ?? 0) > 0 ||
			this.probedAgents.has(target.launchKey)
		) {
			return false;
		}
		this.setProbing(true);
		const { controller, promise } = this.connectShared(target);
		const task = promise
			.then(
				({ agentKey, launchKey }) => {
					this.probedAgents.add(launchKey);
					return (this.getStored(agentKey)?.options.length ?? 0) > 0;
				},
				() => {
					if (!controller.signal.aborted) {
						this.probedAgents.add(target.launchKey);
					}
					return false;
				},
			)
			.finally(() => {
				if (this.probingTask === task) {
					this.probingTask = undefined;
					this.setProbing(false);
				}
			});
		this.probingTask = task;
		return task;
	}
	async setOption(id: string, value: string): Promise<boolean> {
		if (this.busy || this.disposed || this.resetting) {
			return false;
		}
		const task = this.configuring.then(async () => {
			if (this.busy || this.disposed || this.resetting) {
				return false;
			}
			const target = this.currentTarget();
			if (!target) {
				return false;
			}
			const current = this.currentOptions().find((option) => option.id === id);
			if (!current || !current.values.some((entry) => entry.value === value)) {
				return false;
			}
			if (this.client?.sessionId !== undefined && this.clientLaunchKey === target.launchKey && this.clientAgentKey === target.agentKey) {
				await this.client.setConfigOption(id, value);
				const options = extractOptions(this.client.configOptions);
				const actual = options.find((option) => option.id === id)?.value ?? value;
				this.selectStored(target.agentKey, id, actual, options);
			} else {
				this.selectStored(target.agentKey, id, value);
			}
			this.emitOptions();
			return true;
		});
		this.configuring = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}
	private changed(): void {
		this.emit({ type: 'state', state: this.state() });
	}
	private emit(event: AssistantEvent): void {
		this.listeners.forEach((listener) => listener(event));
	}
	private show(index: number): void {
		this.emit({ type: 'item', index, item: structuredClone(this.transcript.items[index]) });
	}
	private save(): Promise<void> {
		const saved: Saved = { session: this.session, items: this.transcript.kept(), notes: this.notes };
		const text = JSON.stringify(saved);
		const next = this.saving.then(async () => {
			await atomicWrite(this.file, text);
			this.persisted = true;
		});
		this.saving = next.catch(() => {});
		return next;
	}
	private notice(level: 'info' | 'error', text: string, detail?: string): void {
		this.show(this.transcript.push({ kind: 'notice', level, text, detail }));
	}
	private setStatus(status: string): void {
		this.status = status;
		this.emit({ type: 'status', busy: this.busy, status });
	}
	private async exclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
		if (this.busy || this.disposed || this.resetting || this.options.isReverting?.()) {
			return;
		}
		this.busy = true;
		this.setStatus(this.status);
		const running = work().finally(async () => {
			try {
				await this.save();
			} finally {
				this.busy = false;
				this.setStatus('');
			}
		});
		this.running = running.catch(() => undefined);
		return running;
	}
	private ask(title: string, detail: string, options: AskOption[], signal?: AbortSignal): Promise<string | undefined> {
		if (this.stopped || this.disposed || signal?.aborted) {
			return Promise.resolve(undefined);
		}
		const id = String(++this.askCount);
		const item: Extract<Item, { kind: 'ask' }> = { kind: 'ask', id, title, detail, options };
		const index = this.transcript.push(item);
		return new Promise((resolve) => {
			const abort = () => this.asks.get(id)?.();
			this.asks.set(id, (allow) => {
				this.asks.delete(id);
				signal?.removeEventListener('abort', abort);
				const chosen = allow === undefined ? undefined : options.find((option) => option.kind === (allow ? 'allow_once' : 'reject_once'));
				if (chosen) {
					item.answer = chosen.name;
				} else {
					item.closed = true;
				}
				this.show(index);
				resolve(chosen?.id);
			});
			signal?.addEventListener('abort', abort);
			this.show(index);
		});
	}
	answer(id: string, allow: boolean): void {
		this.asks.get(id)?.(allow);
	}
	private async confirm(title: string, detail: string): Promise<boolean> {
		return (
			(await this.ask(title, detail, [
				{ id: 'allow', name: m.allow, kind: 'allow_once' },
				{ id: 'reject', name: m.reject, kind: 'reject_once' },
			])) === 'allow'
		);
	}
	private handlers(): Omit<AgentHandlers, 'closed'> {
		const root = this.options.root;
		const name = (file: string) => {
			const local = relative(root, resolve(root, file));
			return local && !local.startsWith('..') && !isAbsolute(local) ? local : file;
		};
		return {
			update: (update) => {
				if (update.sessionUpdate === 'config_option_update') {
					this.syncLiveOptions();
					return;
				}
				const index = this.transcript.apply(update, name);
				if (index !== undefined) {
					this.show(index);
				}
			},
			permission: async (request, signal) => {
				if (this.stopped || this.disposed || signal.aborted) {
					return undefined;
				}
				const call = request.toolCall;
				const files = pathsOf(call);
				const places = await Promise.all(files.map((file) => whereIs(root, file)));
				if (this.stopped || this.disposed || signal.aborted) {
					return undefined;
				}
				const allowed = decide(call.kind, places) === 'allow' ? allowOnce(request.options) : undefined;
				if (allowed !== undefined) {
					return allowed;
				}
				const said = (call.content ?? []).flatMap((content) =>
					content.type === 'content' && content.content.type === 'text' ? [content.content.text] : [],
				);
				const options = request.options
					.filter((option) => option.kind === 'allow_once' || option.kind === 'reject_once')
					.map((option) => ({ id: option.optionId, name: option.kind === 'allow_once' ? m.allow : m.reject, kind: option.kind }));
				return this.ask(call.title ?? m.permission, [...said, ...files.map(name)].join('\n'), options, signal);
			},
			readFile: async (file) => {
				const full = await writeTarget(resolve(root, file));
				if (this.stopped || this.disposed || ((await whereIs(root, full)) === 'outside' && !(await this.confirm(m.readOutside, full)))) {
					throw await agentError(m.denied);
				}
				const text = await readForAgent(full);
				if (text === undefined) {
					throw await agentError(m.fileMissing);
				}
				this.seenFiles.set(full, this.hash(text));
				return text;
			},
			writeFile: async (file, content) => {
				const full = await writeTarget(resolve(root, file));
				if (this.stopped || this.disposed) {
					throw await agentError(m.denied);
				}
				const refuseChanged = async () => {
					const current = await readForAgent(full);
					if (current !== undefined && this.hash(current) !== this.seenFiles.get(full)) {
						throw await agentError(m.fileChanged);
					}
				};
				await refuseChanged();
				if ((await whereIs(root, full)) !== 'inside') {
					if (!(await this.confirm(m.writeUnkept, full))) {
						throw await agentError(m.denied);
					}
					// The file may have changed while the question was open.
					await refuseChanged();
				}
				await mkdir(dirname(full), { recursive: true });
				await atomicWrite(full, content);
				this.seenFiles.set(full, this.hash(content));
			},
			log: (text) => appendFileSync(this.logFile, `${new Date().toISOString()} ${text}\n`),
		};
	}
	private hash(text: string): string {
		return createHash('sha256').update(text).digest('hex');
	}
	private connectShared(target: AgentTarget): {
		controller: AbortController;
		promise: Promise<{ client: AgentClient; names: StoryNames; agentKey: string; launchKey: string }>;
	} {
		const previous = this.connecting;
		if (previous) {
			if (previous.launchKey === target.launchKey && !previous.controller.signal.aborted) {
				return { controller: previous.controller, promise: previous.promise };
			}
			previous.controller.abort();
		}
		const controller = new AbortController();
		const entry = {
			launchKey: target.launchKey,
			controller,
			promise: (async () => {
				await previous?.promise.catch(() => undefined);
				if (controller.signal.aborted) {
					throw new Error(m.denied);
				}
				const names = await this.options.names();
				if (controller.signal.aborted) {
					throw new Error(m.denied);
				}
				const client = await this.connect(target, names, controller.signal);
				return { client, names, agentKey: target.agentKey, launchKey: target.launchKey };
			})().finally(() => {
				if (this.connecting === entry) {
					this.connecting = undefined;
				}
			}),
		};
		this.connecting = entry;
		return { controller, promise: entry.promise };
	}
	private async connect(target: AgentTarget, names: StoryNames, signal: AbortSignal): Promise<AgentClient> {
		if (this.client && this.clientLaunchKey !== target.launchKey) {
			const old = this.client;
			this.client = undefined;
			this.clientAgentKey = undefined;
			this.clientLaunchKey = undefined;
			this.emitOptions();
			await old.stop();
		}
		let client = this.client;
		if (!client) {
			await (this.options.environment ?? prepareAgentEnvironment)();
			if (signal.aborted) {
				throw new Error(m.denied);
			}
			let activeCommand = target.command;
			if (target.preset === 'agy') {
				const resolved = (this.options.resolveAgy ?? resolveAgyBinary)();
				if (!resolved) {
					throw new AgentFailure('not-found', 'agy not found');
				}
				activeCommand = { ...target.command, command: resolved };
				if (!target.agyCustomizations) {
					await mkdir(this.agyGeminiDir(), { recursive: true });
				}
			}
			let started: AgentClient | undefined;
			started = await AgentClient.start(
				activeCommand,
				this.options.root,
				{
					...this.handlers(),
					closed: (failure) => {
						if (started && this.client === started) {
							this.client = undefined;
							this.clientAgentKey = undefined;
							this.clientLaunchKey = undefined;
							this.emitOptions();
							if (!this.busy && !this.disposed) {
								this.explain(failure, activeCommand, 'turn', target.preset);
								void this.save().catch(() => {});
							}
						}
					},
				},
				signal,
			);
			client = started;
		}
		if (client.sessionId === undefined) {
			const abort = () => {
				void client.stop();
			};
			signal.addEventListener('abort', abort, { once: true });
			try {
				if (signal.aborted) {
					throw new Error(m.denied);
				}
				const sameLogicalAgent = this.session?.agent === target.agentKey;
				const previous = sameLogicalAgent ? this.session?.id : undefined;
				const previousCost = sameLogicalAgent ? (this.session?.cost ?? 0) : 0;
				const { briefed } = await client.open(this.options.root, workspaceBrief(names), previous, previousCost);
				if (signal.aborted) {
					throw new Error(m.denied);
				}
				await this.restoreStoredOptions(target.agentKey, client, target.preset);
				if (signal.aborted) {
					throw new Error(m.denied);
				}
				this.client = client;
				this.clientAgentKey = target.agentKey;
				this.clientLaunchKey = target.launchKey;
				this.briefPending = !briefed;
				this.probedAgents.add(target.launchKey);
				this.syncStoredOptions(target.agentKey, extractOptions(client.configOptions));
				this.emitOptions();
			} catch (error) {
				if (this.client === client) {
					this.client = undefined;
					this.clientAgentKey = undefined;
					this.clientLaunchKey = undefined;
				}
				await client.stop();
				throw error;
			} finally {
				signal.removeEventListener('abort', abort);
			}
		}
		return client;
	}
	private explain(
		error: unknown,
		command: AgentCommand,
		during: 'start' | 'turn',
		preset = resolveAgentPreset(this.options.settings()['assistant.agent']),
	): void {
		if (!(error instanceof AgentFailure)) {
			this.notice('error', m.failure(error instanceof Error ? error.message : String(error)));
			return;
		}
		switch (error.kind) {
			case 'not-found':
				this.notice('error', preset === 'agy' ? m.agyMissing : preset === 'claude' ? m.npxMissing : m.commandMissing(command.command));
				break;
			case 'auth':
				this.notice('error', preset === 'agy' ? m.authAgy : preset === 'claude' ? m.authClaude : m.authCustom, error.detail);
				break;
			case 'exited': {
				const exit = error.exit ?? error.message;
				const startMessage =
					preset === 'claude' ? m.exitedStartClaude(exit) : preset === 'agy' ? m.exitedStartAgy(exit) : m.exitedStart(exit);
				this.notice('error', during === 'start' ? startMessage : m.exitedTurn(exit), error.detail);
				break;
			}
			default:
				this.notice('error', m.failure(error.message), error.detail);
		}
	}
	async send(text: string, context: Partial<EditorContext> = {}): Promise<boolean> {
		if (!text.trim()) {
			return false;
		}
		if (context.path !== undefined) {
			bookPath(context.path);
			if ((await whereIs(this.options.root, context.path)) === 'outside') {
				throw new Error(m.denied);
			}
		}
		return (await this.exclusive(() => this.run(text.trim(), context))) ?? false;
	}
	private async run(text: string, context: Partial<EditorContext>): Promise<boolean> {
		await this.configuring;
		this.stopped = false;
		const target = this.currentTarget();
		if (!target) {
			this.notice('error', m.noCommand);
			return false;
		}
		const sameClient = Boolean(this.client && this.clientLaunchKey === target.launchKey);
		this.setStatus(sameClient ? m.working : target.preset === 'claude' ? m.firstStart : m.starting);
		const connection = this.connectShared(target);
		this.starting = connection.controller;
		const signal = connection.controller.signal;
		let client: AgentClient;
		let names: StoryNames;
		let agentKey: string;
		try {
			({ client, names, agentKey } = await connection.promise);
		} catch (error) {
			if (!signal.aborted) {
				this.explain(error, target.command, 'start', target.preset);
			}
			return false;
		} finally {
			this.starting = undefined;
		}
		if (this.stopped || this.disposed) {
			return false;
		}
		const record = await this.beforeTurn(async () =>
			this.stopped || this.disposed ? undefined : this.store.begin({ kind: 'turn', title: titleOf(text) }),
		);
		if (!record) {
			return false;
		}
		if (this.session && this.session.agent !== agentKey) {
			this.session = undefined;
			this.notes = [];
			this.transcript = new Transcript();
			this.changed();
		}
		const previousId = this.session?.id;
		const previousCost = this.session?.cost ?? 0;
		const resumed = previousId !== undefined && previousId === client.sessionId;
		this.session = {
			agent: agentKey,
			id: client.sessionId,
			...(resumed && previousCost > 0 ? { cost: previousCost } : {}),
		};
		if (previousId !== undefined && !resumed) {
			this.notice('info', m.newConversation);
		}
		const root = await realpath(this.options.root);
		this.seenFiles = new Map(Object.entries(record.files).map(([path, hash]) => [resolve(root, path), hash]));
		const block = editorContextBlock({ ...context, notes: this.notes.splice(0) }, names.language);
		this.show(
			this.transcript.push({
				kind: 'user',
				text,
				context:
					context.path === undefined ? undefined : m.context(context.path, context.line, [...(context.selection?.text ?? '')].length),
			}),
		);
		await this.save();
		this.setStatus(m.working);
		let stop = 'failed';
		let promptSent = false;
		let turnUsage: Usage | undefined;
		const turnSessionId = client.sessionId;
		try {
			if (this.stopped || this.disposed) {
				stop = 'cancelled';
			} else {
				const blocks = [...(this.briefPending ? [workspaceBrief(names)] : []), ...(block ? [block] : []), text];
				this.briefPending = false;
				promptSent = true;
				client.beginTurn();
				const turn = await client.promptWithUsage(blocks);
				stop = turn.stopReason;
				turnUsage = turn.usage;
			}
		} catch (error) {
			if (this.disposed) {
				stop = 'cancelled';
			} else {
				this.explain(error, target.command, 'turn', target.preset);
			}
		}
		for (const settle of this.asks.values()) {
			settle();
		}
		const changes = await this.store.finish(record.id);
		this.transcript
			.endTurn({ kind: 'turn', ...(changes.length && { record: record.id }), stop, changes })
			.forEach((index) => this.show(index));
		this.turnListeners.forEach((listener) => listener(changes));
		if (promptSent) {
			const settled = client.settleTurn(turnUsage);
			if (this.session && this.session.id === turnSessionId && settled.sessionCost > 0) {
				this.session.cost = settled.sessionCost;
			}
			if (settled.usage || settled.cost !== undefined) {
				try {
					await this.options.usage?.add(
						assistantUsageKey(this.currentModelName(client, target.preset)),
						settled.usage ?? { input: 0, output: 0 },
						settled.cost,
					);
				} catch (error) {
					this.notice('error', m.failure(error instanceof Error ? error.message : String(error)));
				}
			}
		}
		return true;
	}
	stop(): void {
		this.stopped = true;
		for (const settle of this.asks.values()) {
			settle();
		}
		if (this.starting) {
			this.starting.abort();
			void this.client?.stop();
			this.client = undefined;
			this.clientAgentKey = undefined;
			this.clientLaunchKey = undefined;
			this.emitOptions();
		} else if (this.busy) {
			void this.client?.cancel();
		}
	}
	async newSession(): Promise<void> {
		if (this.resetting || this.disposed || this.options.isReverting?.()) {
			return;
		}
		this.resetting = true;
		try {
			this.stop();
			this.connecting?.controller.abort();
			await this.probingTask;
			await this.running;
			await this.configuring;
			await this.client?.close();
			this.session = undefined;
			this.notes = [];
			this.transcript = new Transcript();
			await this.save();
			this.changed();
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
				(await this.options.names()).language,
			),
		);
		this.changed();
		await this.save();
	}
	async dispose(): Promise<void> {
		this.disposed = true;
		this.stop();
		this.connecting?.controller.abort();
		const old = this.client;
		this.client = undefined;
		this.clientAgentKey = undefined;
		this.clientLaunchKey = undefined;
		await old?.stop();
		await this.probingTask;
		await this.running;
		await this.configuring;
		if (this.persisted || this.hasConversation() || this.notes.length > 0) {
			await this.save();
		}
		this.listeners.clear();
		this.turnListeners.clear();
	}
}
