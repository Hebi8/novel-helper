// The assistant's end of the Agent Client Protocol: starts an agent as a
// child process, speaks ACP with it over its stdin and stdout, and hands on
// what the agent sends and asks for. Nothing of VS Code in here, and no keys:
// the agent uses its own login.

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import type {
	AgentCapabilities,
	ClientConnection,
	ContentBlock,
	NewSessionRequest,
	RequestPermissionRequest,
	SessionConfigOption,
	SessionModeState,
	SessionUpdate,
	StopReason,
	SystemPrompt,
} from '@agentclientprotocol/sdk/unstable' with { 'resolution-mode': 'import' };
import type { Usage } from '../core/usage';

export type { ContentBlock, RequestPermissionRequest, SessionConfigOption, SessionUpdate, StopReason };

export interface PromptTurn {
	stopReason: StopReason;
	usage?: Usage;
	cost?: number;
}

/**
 * The Claude adapter the preset starts. A fixed version, not the latest:
 * the adapter is released often and is still 0.x, `npx` runs whatever the
 * name resolves to with the writer's files in reach, and a fixed version is
 * started from npx's cache without asking the registry.
 */
export const CLAUDE_ADAPTER = '@agentclientprotocol/claude-agent-acp@0.106.0';
export const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen';

export type AgentPreset = 'agy' | 'claude' | 'custom';

export function resolveAgentPreset(agent: string): AgentPreset {
	if (agent === 'claude' || agent === 'custom') {
		return agent;
	}
	return 'agy';
}

const IDE_LAUNCHER_PATTERNS = [/\/Antigravity\.app\//i, /\/Contents\/Resources\/app\/bin\/antigravity$/i];

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
	try {
		if (!statSync(filePath).isFile()) {
			return false;
		}
		accessSync(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export interface ResolveAgyBinaryOptions {
	envPath?: string;
	homeDir?: string;
	platform?: NodeJS.Platform;
	exists?: (filePath: string) => boolean;
	realpath?: (filePath: string) => string;
}

/**
 * Resolves the real `antigravity-cli` (`agy`) binary while skipping macOS Antigravity IDE
 * launcher symlinks (`Antigravity.app/.../bin/antigravity`), which open the GUI instead of ACP.
 * Returns `undefined` when no valid non-IDE executable is found so callers never spawn the IDE launcher.
 */
export function resolveAgyBinary(options: ResolveAgyBinaryOptions = {}): string | undefined {
	const platform = options.platform ?? process.platform;
	const envPath = options.envPath ?? process.env.PATH ?? '';
	const homeDir = options.homeDir ?? homedir();
	const exists = options.exists ?? ((filePath: string) => isExecutableFile(filePath, platform));
	const resolveReal = options.realpath ?? ((filePath: string) => realpathSync(filePath));
	const sep = platform === 'win32' ? ';' : ':';
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];

	const dirs: string[] = [];
	const seenDirs = new Set<string>();
	const addDir = (raw: string) => {
		const trimmed = platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw.trim();
		if (!trimmed) {
			return;
		}
		const normalized = pathApi.normalize(trimmed);
		if (!seenDirs.has(normalized)) {
			seenDirs.add(normalized);
			dirs.push(normalized);
		}
	};
	for (const entry of envPath.split(sep)) {
		addDir(entry);
	}
	if (homeDir) {
		addDir(pathApi.join(homeDir, '.local', 'bin'));
		addDir(pathApi.join(homeDir, '.gemini', 'antigravity-cli', 'bin'));
	}

	for (const dir of dirs) {
		for (const name of names) {
			const candidate = pathApi.join(dir, name);
			if (!exists(candidate)) {
				continue;
			}
			let resolved: string;
			try {
				resolved = resolveReal(candidate);
			} catch {
				continue;
			}
			const normalized = resolved.replace(/\\/g, '/');
			if (IDE_LAUNCHER_PATTERNS.some((pattern) => pattern.test(normalized))) {
				continue;
			}
			return candidate;
		}
	}
	return undefined;
}

export interface AgentCommand {
	command: string;
	args: string[];
	/** The session mode to put the agent in, if it has one by that name: the mode in which it asks before it acts. */
	mode?: string;
	/** Set when a preset binary could not be resolved to a valid executable (e.g. only an IDE launcher exists). */
	notFound?: boolean;
}

/** The command that starts the agent the settings choose; undefined when a custom agent is chosen and no command is set. */
export function agentCommand(settings: {
	agent: string;
	command: string;
	args: readonly string[];
	agyCustomizations?: boolean;
	agyGeminiDir?: string;
	agyBinary?: string;
	resolveAgy?: () => string | undefined;
}): AgentCommand | undefined {
	const preset = resolveAgentPreset(settings.agent);
	if (preset === 'custom') {
		return settings.command.trim() ? { command: settings.command.trim(), args: [...settings.args] } : undefined;
	}
	if (preset === 'claude') {
		// Claude Code starts in the mode of its own settings, which can be one that decides by itself; `default` asks.
		return { command: 'npx', args: ['-y', CLAUDE_ADAPTER], mode: 'default' };
	}
	const resolved = settings.agyBinary !== undefined ? settings.agyBinary || undefined : (settings.resolveAgy ?? resolveAgyBinary)();
	const args = settings.agyCustomizations
		? ['acp']
		: settings.agyGeminiDir
			? ['acp', '--gemini-dir', settings.agyGeminiDir, '--include-default-customizations=false']
			: ['acp', '--include-default-customizations=false'];
	return resolved ? { command: resolved, args, mode: 'default' } : { command: 'agy', args, mode: 'default', notFound: true };
}

/**
 * - `not-found`: the command is not on the PATH (no Node.js, or a wrong custom command).
 * - `exited`: the process ended: on start, or in the middle of a session.
 * - `auth`: the agent is not logged in.
 * - `failed`: the agent answered a request with an error.
 */
export type FailureKind = 'not-found' | 'exited' | 'auth' | 'failed';

export class AgentFailure extends Error {
	constructor(
		readonly kind: FailureKind,
		message: string,
		/** The end of what the process wrote to stderr. */
		readonly detail = '',
		/** How the process ended, when it did: its exit code, or the signal that ended it. */
		readonly exit?: string,
	) {
		super(message);
	}
}

export interface AgentHandlers {
	/** Something happened in the session: text, a thought, a tool call… */
	update(update: SessionUpdate): void;
	/** The agent asks before doing something. Resolves to the id of the option chosen, or undefined for none of them. `signal` aborts when the agent no longer waits. */
	permission(request: RequestPermissionRequest, signal: AbortSignal): Promise<string | undefined>;
	/** The text of a file, for agents that read through the client. */
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	/** The process ended though nobody stopped it. */
	closed(failure: AgentFailure): void;
	/** What the process wrote to stderr. */
	log(text: string): void;
}

/** ACP's error code for "log in first". */
const AUTH_REQUIRED = -32000;
const STDERR_KEPT = 2000;

const text = (value: string): ContentBlock => ({ type: 'text', text: value });

export class AgentClient {
	/** What the agent said it can do when the connection was set up. */
	capabilities: AgentCapabilities = {};
	sessionId?: string;
	configOptions: SessionConfigOption[] = [];
	private connection!: ClientConnection;
	private stderr = '';
	private stopped = false;
	/** While a session is loaded, the agent replays its history; the panel has its own copy. */
	private replaying = false;
	private lastSessionCost = 0;
	private latestSessionCost = 0;
	private turnSawCost = false;
	private readonly exited: Promise<AgentFailure>;

	private constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly command: AgentCommand,
		handlers: AgentHandlers,
	) {
		const label = command.command;
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-STDERR_KEPT);
			handlers.log(chunk.trimEnd());
		});
		// Writing to a process that is gone must not take the extension host down with it.
		child.stdin.on('error', () => undefined);
		this.exited = new Promise((resolve) => {
			child.once('error', (error: NodeJS.ErrnoException) =>
				resolve(new AgentFailure(error.code === 'ENOENT' ? 'not-found' : 'exited', `${label}: ${error.message}`)),
			);
			child.once('exit', (code, signal) => resolve(new AgentFailure('exited', `${label} exited (${signal ?? code})`, this.stderr.trim(), String(signal ?? code))));
		});
	}

	/**
	 * Starts the agent in `cwd` and sets up the connection. Rejects with an
	 * `AgentFailure` when the process cannot be started or ends before it
	 * answers; aborting `signal` ends it.
	 */
	static async start(command: AgentCommand, cwd: string, handlers: AgentHandlers, signal?: AbortSignal): Promise<AgentClient> {
		if (command.notFound) {
			const failure = new AgentFailure('not-found', `${command.command}: not found`);
			handlers.closed(failure);
			throw failure;
		}
		const acp = await import('@agentclientprotocol/sdk/unstable');
		// On Windows npx is a .cmd file, which only a shell can run.
		const child = spawn(command.command, command.args, { cwd, shell: process.platform === 'win32' });
		const client = new AgentClient(child, command, handlers);
		const giveUp = () => {
			void client.stop();
		};
		signal?.addEventListener('abort', giveUp);
		if (signal?.aborted) {
			giveUp();
		}
		const mine = (sessionId: string) => sessionId === client.sessionId && !client.replaying;
		client.connection = acp
			.client({ name: 'novel-helper' })
			.onNotification(acp.methods.client.session.update, ({ params }) => {
				if (mine(params.sessionId)) {
					if (params.update.sessionUpdate === 'config_option_update') {
						client.configOptions = params.update.configOptions;
					} else if (
						params.update.sessionUpdate === 'usage_update' &&
						typeof params.update.cost?.amount === 'number' &&
						(!params.update.cost.currency || params.update.cost.currency === 'USD')
					) {
						client.latestSessionCost = params.update.cost.amount;
						client.turnSawCost = true;
					}
					handlers.update(params.update);
				}
			})
			.onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
				const optionId = await handlers.permission(params, signal);
				return { outcome: optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } };
			})
			.onRequest(acp.methods.client.fs.readTextFile, async ({ params }) => {
				const content = await handlers.readFile(params.path);
				if (params.line === null || params.line === undefined) {
					return { content: params.limit ? content.split('\n').slice(0, params.limit).join('\n') : content };
				}
				const from = params.line - 1;
				return { content: content.split('\n').slice(from, params.limit ? from + params.limit : undefined).join('\n') };
			})
			.onRequest(acp.methods.client.fs.writeTextFile, async ({ params }) => {
				await handlers.writeFile(params.path, params.content);
				return {};
			})
			.connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
		// An agent that stopped talking is of no use, whether or not its process is still there.
		void client.connection.closed.then(() => child.kill());
		void client.exited.then((failure) => {
			client.connection.close(failure);
			if (!client.stopped) {
				client.stopped = true;
				handlers.closed(failure);
			}
		});
		const response = await client
			.ask(
				client.connection.agent.request(acp.methods.agent.initialize, {
					protocolVersion: acp.PROTOCOL_VERSION,
					clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
					clientInfo: { name: 'novel-helper', version: '1' },
				}),
			)
			.catch(async (error: unknown) => {
				// The caller gets no client to stop: a process that answered with an error and lives on is ended here.
				await client.stop();
				throw error;
			})
			.finally(() => signal?.removeEventListener('abort', giveUp));
		client.capabilities = response.agentCapabilities ?? {};
		return client;
	}

	/** The answer to a request; an `AgentFailure` instead when the process ends first, the agent is not logged in, or it answers with an error. */
	private async ask<T>(request: Promise<T>): Promise<T> {
		try {
			return await Promise.race([request, this.exited.then((failure) => Promise.reject(failure))]);
		} catch (error) {
			if (error instanceof AgentFailure) {
				throw error;
			}
			// The output of a process that ends closes a moment before its exit is known.
			if (this.connection.signal.aborted) {
				throw await this.exited;
			}
			const { code, message } = error as { code?: number; message?: string };
			throw new AgentFailure(code === AUTH_REQUIRED ? 'auth' : 'failed', message ?? String(error), this.stderr.trim());
		}
	}

	/**
	 * Opens a session in `cwd`: the one called `previous` if the agent can
	 * pick it up again, else a new one. `brief` is what the agent is to know
	 * about the workspace. `briefed` says whether the agent took it as part
	 * of its system prompt; if not, it has to go in front of the first message.
	 * The client has a session only once it is in the mode the command asks
	 * for: when that fails, there is none, and the next call starts over.
	 */
	async open(cwd: string, brief: string, previous?: string, previousCost = 0): Promise<{ resumed: boolean; briefed: boolean }> {
		const acp = await import('@agentclientprotocol/sdk/unstable');
		const session = this.capabilities.sessionCapabilities;
		const systemPrompt: SystemPrompt | undefined = session?.systemPrompt ? { mode: 'append', content: [text(brief)] } : undefined;
		const base: NewSessionRequest = { cwd, mcpServers: [], ...(systemPrompt && { systemPrompt }) };
		const briefed = systemPrompt !== undefined;
		this.sessionId = undefined;
		this.configOptions = [];
		this.lastSessionCost = 0;
		this.latestSessionCost = 0;
		this.turnSawCost = false;
		if (previous !== undefined && (session?.resume || this.capabilities.loadSession)) {
			this.replaying = true;
			try {
				const request = { ...base, sessionId: previous };
				const response = await this.ask(
					session?.resume ? this.connection.agent.request(acp.methods.agent.session.resume, request) : this.connection.agent.request(acp.methods.agent.session.load, request),
				);
				await this.enterMode(previous, response.modes);
				this.configOptions = response.configOptions ?? [];
				this.sessionId = previous;
				this.lastSessionCost = previousCost;
				this.latestSessionCost = previousCost;
				return { resumed: true, briefed: true };
			} catch (error) {
				// A session the agent no longer has is no reason to stop: a new one is opened. Anything else is.
				if (!(error instanceof AgentFailure) || error.kind !== 'failed') {
					throw error;
				}
			} finally {
				this.replaying = false;
			}
		}
		const response = await this.ask(this.connection.agent.request(acp.methods.agent.session.new, base));
		await this.enterMode(response.sessionId, response.modes);
		this.configOptions = response.configOptions ?? [];
		this.sessionId = response.sessionId;
		return { resumed: false, briefed };
	}

	private async enterMode(sessionId: string, modes: SessionModeState | null | undefined): Promise<void> {
		const mode = this.command.mode;
		if (mode !== undefined && modes && modes.currentModeId !== mode && modes.availableModes.some((available) => available.id === mode)) {
			const acp = await import('@agentclientprotocol/sdk/unstable');
			await this.ask(this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: mode }));
		}
	}

	/** Sets a session configuration option and updates `configOptions` with what the agent reports back. */
	async setConfigOption(configId: string, value: string): Promise<SessionConfigOption[]> {
		const acp = await import('@agentclientprotocol/sdk/unstable');
		const response = await this.ask(
			this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
				sessionId: this.sessionId!,
				configId,
				value,
			}),
		);
		this.configOptions = response.configOptions;
		return this.configOptions;
	}

	/** Ends the session, for an agent that can; the process stays for the next one. */
	async close(): Promise<void> {
		const sessionId = this.sessionId;
		this.sessionId = undefined;
		this.configOptions = [];
		this.lastSessionCost = 0;
		this.latestSessionCost = 0;
		this.turnSawCost = false;
		if (sessionId !== undefined && this.capabilities.sessionCapabilities?.close) {
			const acp = await import('@agentclientprotocol/sdk/unstable');
			await this.connection.agent.request(acp.methods.agent.session.close, { sessionId }).catch(() => undefined);
		}
	}

	/** Marks the start of a prompt turn before sending `session/prompt`. */
	beginTurn(): void {
		this.turnSawCost = false;
	}

	/** Sends a message and resolves with the stop reason and any reported token usage. */
	async promptWithUsage(blocks: string[]): Promise<{ stopReason: StopReason; usage?: Usage }> {
		const acp = await import('@agentclientprotocol/sdk/unstable');
		const response = await this.ask(this.connection.agent.request(acp.methods.agent.session.prompt, { sessionId: this.sessionId!, prompt: blocks.map(text) }));
		const usage = response.usage
			? {
					input: response.usage.inputTokens,
					output: response.usage.outputTokens,
					cacheRead: response.usage.cachedReadTokens ?? 0,
					cacheWrite: response.usage.cachedWriteTokens ?? 0,
				}
			: undefined;
		return { stopReason: response.stopReason, usage };
	}

	/** Settles whatever usage and cumulative cost delta arrived during the turn that just ended. */
	settleTurn(usage?: Usage): { usage?: Usage; cost?: number; sessionCost: number } {
		let cost: number | undefined;
		if (this.turnSawCost) {
			cost = Math.max(0, this.latestSessionCost - this.lastSessionCost);
			this.lastSessionCost = this.latestSessionCost;
			this.turnSawCost = false;
		}
		return { usage, cost, sessionCost: this.lastSessionCost };
	}

	/** Sends a message and resolves with the stop reason and any reported token usage / session cost delta. */
	async promptTurn(blocks: string[]): Promise<PromptTurn> {
		this.beginTurn();
		const turn = await this.promptWithUsage(blocks);
		const settled = this.settleTurn(turn.usage);
		return { stopReason: turn.stopReason, usage: settled.usage, cost: settled.cost };
	}

	/** Sends a message and resolves when the agent's turn is over. What the agent does meanwhile arrives through the handlers. */
	async prompt(blocks: string[]): Promise<StopReason> {
		return (await this.promptTurn(blocks)).stopReason;
	}

	/** Asks the agent to stop the turn that is running; `prompt` then resolves with `cancelled`. */
	async cancel(): Promise<void> {
		const acp = await import('@agentclientprotocol/sdk/unstable');
		await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId! }).catch(() => undefined);
	}

	/** Ends the process. Closing its stdin first: an agent started through npx may not get the signal, but it does see its input end. */
	stop(): Promise<void> {
		this.stopped = true;
		this.child.stdin.end();
		this.child.kill();
		return this.exited.then(() => undefined);
	}
}
