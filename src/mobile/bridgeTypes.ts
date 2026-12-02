// JSON-serializable bridge contract between the portable web app (WKWebView)
// and the native iOS/iPadOS Swift host (`WKScriptMessageHandlerWithReply`).

import type { ProviderId } from '../llm/providers';

export interface IosEnvironment {
	appName: string;
	version: string;
	icloudAvailable: boolean;
	/** Ubiquity container Documents directory path when available, or empty string. */
	icloudContainerPath: string;
	/** App-private on-device books directory (Documents/Books). */
	localBooksPath: string;
}

export interface IosStatResult {
	exists: boolean;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
	size: number;
	mtimeMs: number;
}

export interface IosDirEntry {
	name: string;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}

export interface IosReadResult {
	exists: boolean;
	base64?: string;
}

export interface IosWriteData {
	base64?: string;
	utf8?: string;
	exclusive?: boolean;
	expectedSha256?: string;
}

export interface IosTrashOptions {
	expectedSha256?: string;
}

export interface IosConflictReplaceInput {
	originalPath: string;
	copyPath: string;
	beforeHash: string;
	afterHash: string;
}

export interface IosHttpStreamStartInput {
	streamId: string;
	url: string;
	method?: string;
	headers: Record<string, string>;
	body: string;
	/**
	 * Optional LLM provider identifier. When the Swift host keeps API keys
	 * strictly inside Keychain (without exposing `secretsGet`), Swift injects
	 * `x-api-key` (anthropic) or `authorization: Bearer <key>` (OpenAI-compatible)
	 * if the header is not already present.
	 */
	provider?: ProviderId;
}

export type IosLifecycleState = 'willResignActive' | 'didEnterBackground' | 'didBecomeActive';

export type IosNativeEvent =
	| { type: 'httpChunk'; streamId: string; base64: string }
	| { type: 'httpEnd'; streamId: string }
	| { type: 'httpError'; streamId: string; message: string }
	| { type: 'bookFilesChanged'; root: string; paths?: string[] }
	| { type: 'icloudBooksChanged'; roots: string[] }
	| { type: 'appLifecycle'; state: IosLifecycleState; generation?: number };

export interface IosBridgeError extends Error {
	code?: string;
}

export interface IosNativeBridge {
	getEnvironment(): Promise<IosEnvironment>;
	listLocalBooks(): Promise<string[]>;
	listExternalBookBookmarks(): Promise<string[]>;
	listICloudBooks(): Promise<string[]>;
	pickFolder(): Promise<string | null>;
	createBookFolder(input: { name: string; location: 'local' | 'icloud' }): Promise<{ root: string }>;
	revealPath(path: string): Promise<void>;

	fsStat(path: string): Promise<IosStatResult>;
	fsLstat(path: string): Promise<IosStatResult>;
	fsReaddir(path: string): Promise<IosDirEntry[]>;
	fsReadFile(path: string): Promise<IosReadResult>;
	fsWriteFileAtomic(path: string, data: IosWriteData): Promise<void>;
	fsMkdir(path: string, recursive: boolean): Promise<void>;
	fsRenameExclusive(fromPath: string, toPath: string): Promise<void>;
	fsTrash(path: string, options?: IosTrashOptions): Promise<void>;
	fsResolveConflictReplace?(input: IosConflictReplaceInput): Promise<void>;
	fsCopyBookToICloud?(sourceRoot: string, bookName: string): Promise<{ targetRoot: string }>;

	appDataRead(relPath: string): Promise<string | null>;
	appDataWriteAtomic(relPath: string, content: string): Promise<void>;
	appDataDelete(relPath: string): Promise<void>;
	appDataList(relDir: string): Promise<string[]>;

	secretsHas(provider: ProviderId): Promise<boolean>;
	secretsGet?(provider: ProviderId): Promise<string | null>;
	secretsSet(provider: ProviderId, key: string): Promise<void>;
	secretsClear(provider: ProviderId): Promise<void>;

	httpStreamStart(input: IosHttpStreamStartInput): Promise<{ status: number }>;
	httpStreamAbort(input: { streamId: string }): Promise<void>;

	lifecycleFlushComplete?(input?: { generation?: number }): Promise<void>;
	openExternalUrl?(url: string): Promise<void>;
	onEvent(listener: (event: IosNativeEvent) => void): () => void;
}

export interface WebKitMessageHandler {
	postMessage(payload: { method: string; params?: Record<string, unknown> }): Promise<unknown>;
}

interface BridgeReplyError {
	message?: string;
	code?: string;
}

function asBridgeError(error: unknown): IosBridgeError {
	if (error instanceof Error || typeof error === 'string') {
		const err: IosBridgeError = typeof error === 'string' ? new Error(error) : error;
		const match =
			err.code === undefined &&
			/^\[?(ENOENT|EEXIST|ENOTDIR|EISDIR|EACCES|EPERM|EINVAL|ETIMEDOUT|EIO|EBUSY|ECONFLICT)\]?:\s*(.*)$/.exec(err.message);
		if (match) {
			err.code = match[1];
			err.message = match[2] || err.message;
		}
		return err;
	}
	if (typeof error === 'object' && error !== null) {
		const obj = error as BridgeReplyError;
		const err = new Error(typeof obj.message === 'string' ? obj.message : JSON.stringify(error)) as IosBridgeError;
		if (typeof obj.code === 'string') {
			err.code = obj.code;
		}
		return err;
	}
	return new Error(String(error));
}

export function isWebKitBridgeAvailable(): boolean {
	if (typeof window === 'undefined') {
		return false;
	}
	const webkit = (window as unknown as { webkit?: { messageHandlers?: { hebi8l?: WebKitMessageHandler } } }).webkit;
	return typeof webkit?.messageHandlers?.hebi8l?.postMessage === 'function';
}

export function createWebKitBridge(): IosNativeBridge {
	const win = window as unknown as {
		webkit?: { messageHandlers?: { hebi8l?: WebKitMessageHandler } };
		__hebi8lNativeEvent?: (event: IosNativeEvent) => void;
	};
	const handler = win.webkit?.messageHandlers?.hebi8l;
	if (!handler) {
		throw new Error('iOS WebKit message handler "hebi8l" is not available');
	}

	const listeners = new Set<(event: IosNativeEvent) => void>();
	win.__hebi8lNativeEvent = (event: IosNativeEvent) => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch (err) {
				console.error('Native bridge event listener failed:', err);
			}
		}
	};

	const invoke = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
		try {
			return (await handler.postMessage(params ? { method, params } : { method })) as T;
		} catch (error) {
			throw asBridgeError(error);
		}
	};

	return {
		getEnvironment: () => invoke<IosEnvironment>('getEnvironment'),
		listLocalBooks: () => invoke<string[]>('listLocalBooks'),
		listExternalBookBookmarks: () => invoke<string[]>('listExternalBookBookmarks'),
		listICloudBooks: () => invoke<string[]>('listICloudBooks'),
		pickFolder: () => invoke<string | null>('pickFolder'),
		createBookFolder: (input) => invoke<{ root: string }>('createBookFolder', input),
		revealPath: (path) => invoke<void>('revealPath', { path }),

		fsStat: (path) => invoke<IosStatResult>('fsStat', { path }),
		fsLstat: (path) => invoke<IosStatResult>('fsLstat', { path }),
		fsReaddir: (path) => invoke<IosDirEntry[]>('fsReaddir', { path }),
		fsReadFile: (path) => invoke<IosReadResult>('fsReadFile', { path }),
		fsWriteFileAtomic: (path, data) => invoke<void>('fsWriteFileAtomic', { path, ...data }),
		fsMkdir: (path, recursive) => invoke<void>('fsMkdir', { path, recursive }),
		fsRenameExclusive: (fromPath, toPath) => invoke<void>('fsRenameExclusive', { fromPath, toPath }),
		fsTrash: (path, options) =>
			invoke<void>('fsTrash', options?.expectedSha256 !== undefined ? { path, expectedSha256: options.expectedSha256 } : { path }),
		fsResolveConflictReplace: (input) => invoke<void>('fsResolveConflictReplace', input as unknown as Record<string, unknown>),

		appDataRead: (relPath) => invoke<string | null>('appDataRead', { relPath }),
		appDataWriteAtomic: (relPath, content) => invoke<void>('appDataWriteAtomic', { relPath, content }),
		appDataDelete: (relPath) => invoke<void>('appDataDelete', { relPath }),
		appDataList: (relDir) => invoke<string[]>('appDataList', { relDir }),

		secretsHas: (provider) => invoke<boolean>('secretsHas', { provider }),
		secretsSet: (provider, key) => invoke<void>('secretsSet', { provider, key }),
		secretsClear: (provider) => invoke<void>('secretsClear', { provider }),

		httpStreamStart: (input) => invoke<{ status: number }>('httpStreamStart', input as unknown as Record<string, unknown>),
		httpStreamAbort: (input) => invoke<void>('httpStreamAbort', input),

		lifecycleFlushComplete: (input) =>
			invoke<void>('lifecycleFlushComplete', input?.generation !== undefined ? { generation: input.generation } : undefined),
		openExternalUrl: (url) => invoke<void>('openExternalUrl', { url }),
		onEvent: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
