// In-memory IosNativeBridge implementation for Node unit tests (`mobileRuntime.test.ts`)
// and browser/Playwright demo mode (`?mobile=demo`). Zero Node built-in dependencies.

import type { ProviderId } from '../llm/providers';
import type {
	IosBridgeError,
	IosConflictReplaceInput,
	IosDirEntry,
	IosEnvironment,
	IosHttpStreamStartInput,
	IosNativeBridge,
	IosNativeEvent,
	IosReadResult,
	IosStatResult,
	IosTrashOptions,
	IosWriteData,
} from './bridgeTypes';
import { base64ToBytes, bytesToBase64, dirnamePath, joinPath, normalizePosixPath, sha256Hex, utf8ToBytes } from './utils';

type FsNode =
	| { kind: 'dir'; mtimeMs: number }
	| { kind: 'file'; bytes: Uint8Array; mtimeMs: number }
	| { kind: 'symlink'; target: string; mtimeMs: number };

export interface MemoryBridgeOptions {
	environment?: Partial<IosEnvironment>;
	/** Initial files as absolute path -> UTF-8 string or raw bytes. */
	files?: Record<string, string | Uint8Array>;
	/** Initial directories (useful for empty book folders). */
	dirs?: string[];
	/** Initial persisted security-scoped external bookmark roots. */
	externalBookmarks?: string[];
	/** Initial appData files (relative path -> string). */
	appData?: Record<string, string>;
	/** Initial Keychain secrets. */
	secrets?: Partial<Record<ProviderId, string>>;
	/** Whether to expose `secretsGet` (set false to test strict Keychain header injection). */
	exposeSecretsGet?: boolean;
	/** Next folder returned by `pickFolder()`. */
	pickFolderResult?: () => Promise<string | null> | string | null;
	/** Custom HTTP stream handler; defaults to `fetch` if omitted. */
	onHttpStream?: (
		input: IosHttpStreamStartInput,
		emit: (event: IosNativeEvent) => void,
		signal: AbortSignal,
	) => Promise<{ status: number }>;
}

export interface MemoryIosBridge extends IosNativeBridge {
	readonly trashed: string[];
	readonly revealed: string[];
	readonly openedUrls: string[];
	readonly lifecycleFlushGenerations: Array<number | undefined>;
	lifecycleFlushCount: number;
	emitEvent(event: IosNativeEvent): void;
	setFile(path: string, content: string | Uint8Array): void;
	setSymlink(path: string, target: string): void;
	getFileBytes(path: string): Uint8Array | undefined;
	getFileText(path: string): string | undefined;
	hasPath(path: string): boolean;
	getAppData(relPath: string): string | undefined;
}

function makeError(code: string, message: string): IosBridgeError {
	const err = new Error(message) as IosBridgeError;
	err.code = code;
	return err;
}

export function createMemoryIosBridge(options: MemoryBridgeOptions = {}): MemoryIosBridge {
	const env: IosEnvironment = {
		appName: 'hebi8L',
		version: '0.4.0',
		icloudAvailable: true,
		icloudContainerPath: '/iCloud/Documents',
		localBooksPath: '/Local/Books',
		...options.environment,
	};

	const nodes = new Map<string, FsNode>();
	const appData = new Map<string, string>(Object.entries(options.appData ?? {}));
	const secrets = new Map<ProviderId, string>(
		Object.entries(options.secrets ?? {}).filter(
			(entry): entry is [ProviderId, string] => typeof entry[1] === 'string' && entry[1].length > 0,
		),
	);
	const externalBookmarks = new Set<string>((options.externalBookmarks ?? []).map((p) => normalizePosixPath(p)));
	const listeners = new Set<(event: IosNativeEvent) => void>();
	const activeStreams = new Map<string, AbortController>();
	const trashed: string[] = [];
	const revealed: string[] = [];
	const openedUrls: string[] = [];
	const lifecycleFlushGenerations: Array<number | undefined> = [];
	let clock = Date.now();
	const tick = () => ++clock;

	const ensureDir = (dirPath: string) => {
		const norm = normalizePosixPath(dirPath);
		const parts = norm.split('/').filter(Boolean);
		let cur = '/';
		if (!nodes.has('/')) {
			nodes.set('/', { kind: 'dir', mtimeMs: tick() });
		}
		for (const part of parts) {
			cur = cur === '/' ? `/${part}` : `${cur}/${part}`;
			if (!nodes.has(cur)) {
				nodes.set(cur, { kind: 'dir', mtimeMs: tick() });
			}
		}
	};

	ensureDir('/');
	if (env.localBooksPath) {
		ensureDir(env.localBooksPath);
	}
	if (env.icloudAvailable && env.icloudContainerPath) {
		ensureDir(env.icloudContainerPath);
	}
	for (const dir of options.dirs ?? []) {
		ensureDir(dir);
	}
	for (const [rawPath, value] of Object.entries(options.files ?? {})) {
		const norm = normalizePosixPath(rawPath);
		ensureDir(dirnamePath(norm));
		const bytes = typeof value === 'string' ? utf8ToBytes(value) : new Uint8Array(value);
		nodes.set(norm, { kind: 'file', bytes, mtimeMs: tick() });
	}

	const emitEvent = (event: IosNativeEvent) => {
		for (const listener of [...listeners]) {
			listener(event);
		}
	};

	const listDirectChildDirs = (root: string): string[] => {
		const norm = normalizePosixPath(root);
		const prefix = norm === '/' ? '/' : `${norm}/`;
		const out: string[] = [];
		for (const [p, node] of nodes) {
			if (node.kind !== 'dir' || !p.startsWith(prefix)) {
				continue;
			}
			const rest = p.slice(prefix.length);
			if (!rest || rest.includes('/') || rest.startsWith('.') || rest.endsWith('.partial')) {
				continue;
			}
			out.push(p);
		}
		return out.sort();
	};

	const defaultFetchStream = async (
		input: IosHttpStreamStartInput,
		emit: (event: IosNativeEvent) => void,
		signal: AbortSignal,
	): Promise<{ status: number }> => {
		const headers: Record<string, string> = { ...input.headers };
		if (input.provider) {
			const secret = secrets.get(input.provider);
			if (secret) {
				if (input.provider === 'anthropic' && !headers['x-api-key']) {
					headers['x-api-key'] = secret;
				} else if (input.provider !== 'anthropic' && !headers.authorization) {
					headers.authorization = `Bearer ${secret}`;
				}
			}
		}
		const response = await fetch(input.url, {
			method: input.method ?? 'POST',
			headers,
			body: input.body,
			signal,
		});
		const status = response.status;
		void (async () => {
			try {
				if (response.body) {
					const reader = response.body.getReader();
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) {
								break;
							}
							if (value?.byteLength) {
								emit({ type: 'httpChunk', streamId: input.streamId, base64: bytesToBase64(value) });
							}
						}
					} finally {
						reader.releaseLock();
					}
				}
				emit({ type: 'httpEnd', streamId: input.streamId });
			} catch (err) {
				if (!signal.aborted) {
					emit({ type: 'httpError', streamId: input.streamId, message: err instanceof Error ? err.message : String(err) });
				}
			} finally {
				activeStreams.delete(input.streamId);
			}
		})();
		return { status };
	};

	const bridge: MemoryIosBridge = {
		trashed,
		revealed,
		openedUrls,
		lifecycleFlushGenerations,
		lifecycleFlushCount: 0,
		emitEvent,
		setFile(path, content) {
			const norm = normalizePosixPath(path);
			ensureDir(dirnamePath(norm));
			const bytes = typeof content === 'string' ? utf8ToBytes(content) : new Uint8Array(content);
			nodes.set(norm, { kind: 'file', bytes, mtimeMs: tick() });
		},
		setSymlink(path, target) {
			const norm = normalizePosixPath(path);
			ensureDir(dirnamePath(norm));
			nodes.set(norm, { kind: 'symlink', target, mtimeMs: tick() });
		},
		getFileBytes(path) {
			const node = nodes.get(normalizePosixPath(path));
			return node?.kind === 'file' ? new Uint8Array(node.bytes) : undefined;
		},
		getFileText(path) {
			const node = nodes.get(normalizePosixPath(path));
			return node?.kind === 'file' ? new TextDecoder('utf-8').decode(node.bytes) : undefined;
		},
		hasPath(path) {
			return nodes.has(normalizePosixPath(path));
		},
		getAppData(relPath) {
			return appData.get(relPath);
		},

		async getEnvironment() {
			return { ...env };
		},
		async listLocalBooks() {
			return env.localBooksPath ? listDirectChildDirs(env.localBooksPath) : [];
		},
		async listExternalBookBookmarks() {
			return [...externalBookmarks].filter((p) => nodes.get(p)?.kind === 'dir');
		},
		async listICloudBooks() {
			return env.icloudAvailable && env.icloudContainerPath ? listDirectChildDirs(env.icloudContainerPath) : [];
		},
		async pickFolder() {
			const picked = options.pickFolderResult ? await options.pickFolderResult() : null;
			if (picked) {
				const norm = normalizePosixPath(picked);
				externalBookmarks.add(norm);
				return norm;
			}
			return null;
		},
		async createBookFolder({ name, location }) {
			const clean = name.trim();
			if (!clean || clean.includes('/') || clean === '.' || clean === '..') {
				throw makeError('EINVAL', 'Invalid folder name');
			}
			const base = location === 'icloud' ? env.icloudContainerPath : env.localBooksPath;
			if (!base || (location === 'icloud' && !env.icloudAvailable)) {
				throw makeError('ENOENT', 'Target storage location unavailable');
			}
			const target = joinPath(base, clean);
			if (nodes.has(target)) {
				throw makeError('EEXIST', `Book folder already exists: ${clean}`);
			}
			ensureDir(target);
			return { root: target };
		},
		async revealPath(path) {
			revealed.push(normalizePosixPath(path));
		},

		async fsStat(path): Promise<IosStatResult> {
			const norm = normalizePosixPath(path);
			const node = nodes.get(norm);
			if (!node) {
				return { exists: false, isFile: false, isDirectory: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
			}
			if (node.kind === 'symlink') {
				const resolved = nodes.get(normalizePosixPath(node.target));
				if (!resolved) {
					return { exists: false, isFile: false, isDirectory: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
				}
				return {
					exists: true,
					isFile: resolved.kind === 'file',
					isDirectory: resolved.kind === 'dir',
					isSymbolicLink: false,
					size: resolved.kind === 'file' ? resolved.bytes.byteLength : 0,
					mtimeMs: resolved.mtimeMs,
				};
			}
			return {
				exists: true,
				isFile: node.kind === 'file',
				isDirectory: node.kind === 'dir',
				isSymbolicLink: false,
				size: node.kind === 'file' ? node.bytes.byteLength : 0,
				mtimeMs: node.mtimeMs,
			};
		},

		async fsLstat(path): Promise<IosStatResult> {
			const norm = normalizePosixPath(path);
			const node = nodes.get(norm);
			if (!node) {
				return { exists: false, isFile: false, isDirectory: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
			}
			return {
				exists: true,
				isFile: node.kind === 'file',
				isDirectory: node.kind === 'dir',
				isSymbolicLink: node.kind === 'symlink',
				size: node.kind === 'file' ? node.bytes.byteLength : 0,
				mtimeMs: node.mtimeMs,
			};
		},

		async fsReaddir(path): Promise<IosDirEntry[]> {
			const norm = normalizePosixPath(path);
			const node = nodes.get(norm);
			if (!node) {
				throw makeError('ENOENT', `No such directory: ${norm}`);
			}
			if (node.kind !== 'dir') {
				throw makeError('ENOTDIR', `Not a directory: ${norm}`);
			}
			const prefix = norm === '/' ? '/' : `${norm}/`;
			const entries: IosDirEntry[] = [];
			for (const [p, child] of nodes) {
				if (!p.startsWith(prefix)) {
					continue;
				}
				const rest = p.slice(prefix.length);
				if (!rest || rest.includes('/')) {
					continue;
				}
				entries.push({
					name: rest,
					isFile: child.kind === 'file',
					isDirectory: child.kind === 'dir',
					isSymbolicLink: child.kind === 'symlink',
				});
			}
			return entries;
		},

		async fsReadFile(path): Promise<IosReadResult> {
			const norm = normalizePosixPath(path);
			const node = nodes.get(norm);
			if (!node) {
				return { exists: false };
			}
			if (node.kind !== 'file') {
				throw makeError('EISDIR', `Not a file: ${norm}`);
			}
			return { exists: true, base64: bytesToBase64(node.bytes) };
		},

		async fsWriteFileAtomic(path: string, data: IosWriteData): Promise<void> {
			if (data.exclusive && data.expectedSha256 !== undefined) {
				throw makeError('EINVAL', 'Cannot combine exclusive with expectedSha256');
			}
			const norm = normalizePosixPath(path);
			const parent = dirnamePath(norm);
			const parentNode = nodes.get(parent);
			if (!parentNode || parentNode.kind !== 'dir') {
				throw makeError('ENOENT', `Parent directory does not exist: ${parent}`);
			}
			const existing = nodes.get(norm);
			if (data.exclusive && existing) {
				throw makeError('EEXIST', `File already exists: ${norm}`);
			}
			if (existing && existing.kind === 'dir') {
				throw makeError('EISDIR', `Cannot overwrite directory with file: ${norm}`);
			}
			if (data.expectedSha256 !== undefined) {
				if (!existing || existing.kind !== 'file' || sha256Hex(existing.bytes) !== data.expectedSha256.toLowerCase()) {
					throw makeError('ECONFLICT', `Target file changed before save: ${norm}`);
				}
			}
			const bytes = data.base64 !== undefined ? base64ToBytes(data.base64) : utf8ToBytes(data.utf8 ?? '');
			nodes.set(norm, { kind: 'file', bytes, mtimeMs: tick() });
		},

		async fsMkdir(path: string, recursive: boolean): Promise<void> {
			const norm = normalizePosixPath(path);
			const existing = nodes.get(norm);
			if (existing) {
				if (recursive && existing.kind === 'dir') {
					return;
				}
				throw makeError('EEXIST', `Path already exists: ${norm}`);
			}
			if (recursive) {
				ensureDir(norm);
				return;
			}
			const parent = dirnamePath(norm);
			const parentNode = nodes.get(parent);
			if (!parentNode || parentNode.kind !== 'dir') {
				throw makeError('ENOENT', `Parent directory missing: ${parent}`);
			}
			nodes.set(norm, { kind: 'dir', mtimeMs: tick() });
		},

		async fsRenameExclusive(fromPath: string, toPath: string): Promise<void> {
			const from = normalizePosixPath(fromPath);
			const to = normalizePosixPath(toPath);
			const srcNode = nodes.get(from);
			if (!srcNode) {
				throw makeError('ENOENT', `Source does not exist: ${from}`);
			}
			if (nodes.has(to)) {
				throw makeError('EEXIST', `Destination already exists: ${to}`);
			}
			const parent = dirnamePath(to);
			const parentNode = nodes.get(parent);
			if (!parentNode || parentNode.kind !== 'dir') {
				throw makeError('ENOENT', `Destination parent missing: ${parent}`);
			}
			const prefix = `${from}/`;
			const moved: Array<[string, FsNode]> = [];
			for (const [p, node] of [...nodes.entries()]) {
				if (p === from) {
					moved.push([to, node]);
					nodes.delete(p);
				} else if (p.startsWith(prefix)) {
					moved.push([`${to}/${p.slice(prefix.length)}`, node]);
					nodes.delete(p);
				}
			}
			for (const [p, node] of moved) {
				nodes.set(p, node);
			}
		},

		async fsTrash(path: string, options?: IosTrashOptions): Promise<void> {
			const norm = normalizePosixPath(path);
			const node = nodes.get(norm);
			if (!node) {
				if (options?.expectedSha256 !== undefined) {
					throw makeError('ECONFLICT', `File changed: ${norm}`);
				}
				throw makeError('ENOENT', `Path does not exist: ${norm}`);
			}
			if (options?.expectedSha256 !== undefined) {
				if (node.kind !== 'file' || sha256Hex(node.bytes) !== options.expectedSha256.toLowerCase()) {
					throw makeError('ECONFLICT', `File changed: ${norm}`);
				}
			}
			const prefix = `${norm}/`;
			for (const p of [...nodes.keys()]) {
				if (p === norm || p.startsWith(prefix)) {
					nodes.delete(p);
				}
			}
			trashed.push(norm);
		},

		async fsResolveConflictReplace(input: IosConflictReplaceInput): Promise<void> {
			const orig = normalizePosixPath(input.originalPath);
			const copy = normalizePosixPath(input.copyPath);
			if (orig === copy) {
				throw makeError('EINVAL', 'Original and conflict copy paths must differ');
			}
			const origNode = nodes.get(orig);
			const copyNode = nodes.get(copy);
			if (!origNode || origNode.kind !== 'file' || !copyNode || copyNode.kind !== 'file') {
				throw makeError('ECONFLICT', 'Conflict files missing before replacement');
			}
			if (sha256Hex(origNode.bytes) !== input.beforeHash.toLowerCase() || sha256Hex(copyNode.bytes) !== input.afterHash.toLowerCase()) {
				throw makeError('ECONFLICT', 'Conflict files changed before replacement');
			}
			nodes.set(orig, { kind: 'file', bytes: new Uint8Array(copyNode.bytes), mtimeMs: tick() });
			nodes.delete(copy);
			trashed.push(copy);
		},

		async appDataRead(relPath: string): Promise<string | null> {
			return appData.get(relPath) ?? null;
		},

		async appDataWriteAtomic(relPath: string, content: string): Promise<void> {
			appData.set(relPath, content);
		},

		async appDataDelete(relPath: string): Promise<void> {
			appData.delete(relPath);
		},

		async appDataList(relDir: string): Promise<string[]> {
			const prefix = relDir ? `${relDir.replace(/\/+$/g, '')}/` : '';
			const names = new Set<string>();
			for (const key of appData.keys()) {
				if (!key.startsWith(prefix)) {
					continue;
				}
				const rest = key.slice(prefix.length);
				if (rest && !rest.includes('/')) {
					names.add(rest);
				}
			}
			return [...names].sort();
		},

		async secretsHas(provider: ProviderId): Promise<boolean> {
			return secrets.has(provider);
		},

		...(options.exposeSecretsGet !== false
			? {
					async secretsGet(provider: ProviderId): Promise<string | null> {
						return secrets.get(provider) ?? null;
					},
				}
			: {}),

		async secretsSet(provider: ProviderId, key: string): Promise<void> {
			if (key.trim()) {
				secrets.set(provider, key.trim());
			} else {
				secrets.delete(provider);
			}
		},

		async secretsClear(provider: ProviderId): Promise<void> {
			secrets.delete(provider);
		},

		async httpStreamStart(input: IosHttpStreamStartInput): Promise<{ status: number }> {
			const controller = new AbortController();
			activeStreams.set(input.streamId, controller);
			const handler = options.onHttpStream ?? defaultFetchStream;
			return handler(input, emitEvent, controller.signal);
		},

		async httpStreamAbort({ streamId }: { streamId: string }): Promise<void> {
			const controller = activeStreams.get(streamId);
			if (controller) {
				activeStreams.delete(streamId);
				controller.abort();
			}
		},

		async lifecycleFlushComplete(input?: { generation?: number }): Promise<void> {
			bridge.lifecycleFlushCount++;
			lifecycleFlushGenerations.push(input?.generation);
		},

		async openExternalUrl(url: string): Promise<void> {
			openedUrls.push(url);
		},

		onEvent(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};

	return bridge;
}

/**
 * Rich seeded demo bridge for `?mobile=demo` browser testing and Playwright E2E.
 * Contains an iCloud book (`雾港`), a local book (`海风手记`), and a local mock SSE
 * responder for both ghost text continuations and Single-API Assistant turns.
 */
export function createDemoIosBridge(): MemoryIosBridge {
	const icloudBook = '/iCloud/Documents/雾港';
	const localBook = '/Local/Books/海风手记';

	const demoFiles: Record<string, string> = {
		[`${icloudBook}/.novel-helper/project.json`]: JSON.stringify(
			{
				version: 1,
				title: '雾港',
				language: 'zh',
				folders: { chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'] },
				book: '全书',
			},
			null,
			2,
		),
		[`${icloudBook}/正文/第一卷 雾港/第一幕 来信/第1章 来信.md`]:
			'# 第1章 来信\n\n信封没有邮戳，只有一枚淡蓝色的盐花印。林小满在港口茶室里拆开信纸，看见周伯留下的字迹。\n',
		[`${icloudBook}/正文/第一卷 雾港/第一幕 来信/第2章 灯塔.md`]:
			'# 第2章 灯塔\n\n周伯的旧屋在镇子东头，门前的石阶长满了青苔。林小满敲了三下，没人应。\n\n身后有人说话。林小满回头，是陆青，拎着一只空鱼篓，裤脚还在滴水。\n\n「你怎么在这儿？」',
		[`${icloudBook}/大纲/全书.md`]: '# 全书\n\n海雾笼罩的小镇里，林小满寻找失踪的守塔人周伯。\n',
		[`${icloudBook}/大纲/第一卷 雾港.md`]:
			'# 第一卷 雾港\n\n## 来信\n\n林小满收到神秘来信，重返雾港。\n\n→ 灯塔\n\n## 灯塔\n\n在灯塔旧屋遇见陆青，发现旧日志。\n',
		[`${icloudBook}/摘要/第一卷 雾港/第一幕 来信/第1章 来信.md`]: '林小满收到没有邮戳的信，决定回到雾港调查周伯的下落。\n',
		[`${icloudBook}/设定/林小满.md`]:
			'---\ntype: 人物\naliases: [小满]\nsummary: 返乡寻人的年轻记者，观察敏锐。\n---\n\n林小满二十六岁，习惯随身带一本牛皮纸笔记本。\n',
		[`${icloudBook}/设定/陆青.md`]:
			'---\ntype: 人物\naliases: [阿青]\nsummary: 雾港的年轻船工，熟悉潮汐与暗礁。\n---\n\n陆青话不多，却总在起雾前出现在码头。\n',
		[`${icloudBook}/设定/文风.md`]: '---\ntype: 文风\nalways: true\n---\n\n克制、沉静、注重海雾与咸湿气息的细节描写。\n',

		[`${localBook}/.novel-helper/project.json`]: JSON.stringify(
			{
				version: 1,
				title: '海风手记',
				language: 'zh',
				folders: { chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'] },
				book: '全书',
			},
			null,
			2,
		),
		[`${localBook}/正文/第1章 港口晨雾.md`]: '# 第1章 港口晨雾\n\n清晨的码头安静极了，缆绳浸在海水里发出细微的吱呀声。\n',
		[`${localBook}/大纲/全书.md`]: '# 全书\n\n关于海港四季的短篇合集。\n',
	};

	const mockStream = async (
		input: IosHttpStreamStartInput,
		emit: (event: IosNativeEvent) => void,
		signal: AbortSignal,
	): Promise<{ status: number }> => {
		let parsed: Record<string, unknown> = {};
		try {
			parsed = JSON.parse(input.body) as Record<string, unknown>;
		} catch {
			// Ignore malformed body.
		}
		const isAnthropic = input.url.includes('/v1/messages');
		const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;

		const events: string[] = [];
		if (hasTools) {
			if (isAnthropic) {
				events.push(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_demo","role":"assistant","content":[],"usage":{"input_tokens":120,"output_tokens":1}}}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先结合当前打开的章节与设定构思回复。"}}\n\n',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"已收到你的要求。当前场景里林小满与陆青在灯塔旧屋前碰面，气氛克制而带有悬念，可以接着写陆青从鱼篓里取出一把生锈的黄铜钥匙。"}}\n\n',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
					'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
					'event: message_stop\ndata: {"type":"message_stop"}\n\n',
				);
			} else {
				events.push(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '结合当前章节构思。' } }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '已收到你的要求，可以接着写陆青取出一把生锈的黄铜钥匙。' } }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\n`,
					'data: [DONE]\n\n',
				);
			}
		} else {
			const continuationText = '海雾从礁石缝里涌上来，沾湿了她的袖口。远处灯塔的光束慢慢扫过水面。';
			if (isAnthropic) {
				events.push(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ghost","role":"assistant","content":[],"usage":{"input_tokens":80,"cache_read_input_tokens":200,"output_tokens":1}}}\n\n',
					'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
					`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: continuationText } })}\n\n`,
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
					'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":28}}\n\n',
					'event: message_stop\ndata: {"type":"message_stop"}\n\n',
				);
			} else {
				events.push(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: continuationText } }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 280, completion_tokens: 28 } })}\n\n`,
					'data: [DONE]\n\n',
				);
			}
		}

		setTimeout(() => {
			if (signal.aborted) {
				return;
			}
			for (const chunk of events) {
				if (signal.aborted) {
					return;
				}
				emit({ type: 'httpChunk', streamId: input.streamId, base64: bytesToBase64(utf8ToBytes(chunk)) });
			}
			if (!signal.aborted) {
				emit({ type: 'httpEnd', streamId: input.streamId });
			}
		}, 20);

		return { status: 200 };
	};

	return createMemoryIosBridge({
		files: demoFiles,
		secrets: { anthropic: 'sk-demo-key', gemini: 'sk-demo-gemini-key' },
		appData: {
			'settings.json': JSON.stringify({ enabled: true, trigger: 'manual', 'snapshots.intervalMinutes': 0 }),
		},
		onHttpStream: mockStream,
	});
}
