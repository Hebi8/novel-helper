// Browser & WKWebView portable helpers with zero Node built-in imports:
// pure-TS SHA-256 (works in file:// non-secure contexts), chunked base64,
// strict UTF-8 / line-ending validation, POSIX path helpers, glob matching,
// and native bridge HTTP streaming transport.

import { leadsOut } from '../core/story';
import type { ProviderId } from '../llm/providers';
import type { HttpStreamTransport } from '../llm/transport';
import { zh } from '../shared/strings';
import type { IosNativeBridge } from './bridgeTypes';

export type LineEnding = '\n' | '\r\n' | '\r';
export class FileFormatError extends Error {}

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
	0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
	0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
	0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
	0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
	0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous FIPS 180-4 SHA-256 returning 64 lowercase hex digits. */
export function sha256Hex(data: Uint8Array): string {
	const bitLenHi = Math.floor(data.length / 0x20000000);
	const bitLenLo = (data.length << 3) >>> 0;
	const paddedLen = ((data.length + 9 + 63) >> 6) << 6;
	const buf = new Uint8Array(paddedLen);
	buf.set(data);
	buf[data.length] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, bitLenHi, false);
	view.setUint32(paddedLen - 4, bitLenLo, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i++) {
			const v0 = w[i - 15];
			const s0 = ((v0 >>> 7) | (v0 << 25)) ^ ((v0 >>> 18) | (v0 << 14)) ^ (v0 >>> 3);
			const v1 = w[i - 2];
			const s1 = ((v1 >>> 17) | (v1 << 15)) ^ ((v1 >>> 19) | (v1 << 13)) ^ (v1 >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export function sha256Text(text: string): string {
	return sha256Hex(utf8ToBytes(text));
}

export function utf8ToBytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

export function bytesToUtf8Strict(bytes: Uint8Array): string {
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new FileFormatError(zh.nonUtf8);
	}
}

export function documentText(raw: string): { text: string; lineEnding: LineEnding } {
	const endings = new Set(raw.match(/\r\n|\r|\n/g));
	if (endings.size > 1) {
		throw new FileFormatError(zh.mixedLines);
	}
	const lineEnding = (endings.values().next().value ?? '\n') as LineEnding;
	return { text: raw.replace(/\r\n|\r/g, '\n'), lineEnding };
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
	if (typeof Buffer !== 'undefined') {
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
	}
	let out = '';
	const len = bytes.length;
	for (let i = 0; i < len; i += 3) {
		const a = bytes[i];
		const b = i + 1 < len ? bytes[i + 1] : 0;
		const c = i + 2 < len ? bytes[i + 2] : 0;
		const triple = (a << 16) | (b << 8) | c;
		out += B64_CHARS[(triple >>> 18) & 63];
		out += B64_CHARS[(triple >>> 12) & 63];
		out += i + 1 < len ? B64_CHARS[(triple >>> 6) & 63] : '=';
		out += i + 2 < len ? B64_CHARS[triple & 63] : '=';
	}
	return out;
}

export function base64ToBytes(b64: string): Uint8Array {
	if (typeof Buffer !== 'undefined') {
		const buf = Buffer.from(b64, 'base64');
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

export function normalizePosixPath(input: string): string {
	const absolute = input.startsWith('/');
	const parts: string[] = [];
	for (const seg of input.split('/')) {
		if (!seg || seg === '.') {
			continue;
		}
		if (seg === '..') {
			if (parts.length && parts[parts.length - 1] !== '..') {
				parts.pop();
			} else if (!absolute) {
				parts.push('..');
			}
		} else {
			parts.push(seg);
		}
	}
	const joined = parts.join('/');
	return absolute ? `/${joined}` : joined;
}

export function joinPath(...parts: string[]): string {
	const filtered = parts.filter((p) => p !== '');
	if (!filtered.length) {
		return '';
	}
	return normalizePosixPath(filtered.join('/'));
}

export function dirnamePath(p: string): string {
	const norm = normalizePosixPath(p);
	const slash = norm.lastIndexOf('/');
	if (slash < 0) {
		return '';
	}
	return slash === 0 ? '/' : norm.slice(0, slash);
}

export function basenamePath(p: string): string {
	const norm = normalizePosixPath(p);
	if (norm === '/') {
		return '/';
	}
	const slash = norm.lastIndexOf('/');
	return slash < 0 ? norm : norm.slice(slash + 1);
}

export function isUnderPath(child: string, root: string): boolean {
	if (!root) {
		return false;
	}
	const normChild = normalizePosixPath(child);
	const normRoot = normalizePosixPath(root);
	if (normRoot === '/') {
		return normChild.startsWith('/') && normChild.length > 1;
	}
	return normChild === normRoot || normChild.startsWith(`${normRoot}/`);
}

export interface BookLocationEnv {
	localBooksPath?: string;
	icloudContainerPath?: string;
	externalBookmarkPaths?: readonly string[];
}

const LEGACY_IOS_BOOKS_CONTAINER_RE = /^(?:\/private)?\/(?:.*\/)?Containers\/Data\/Application\/[^/]+\/Documents\/Books(?:\/(.*))?$/;

/**
 * Encodes a book folder path into a portable reference (`local:<rel>`, `icloud:<rel>`,
 * or raw absolute path for external bookmarks) so iOS container UUID changes across
 * app updates never orphan tabs, sessions, word counts, snapshots, or assistant chats.
 */
export function toPortableBookRef(root: string, env?: BookLocationEnv): string {
	if (!root) {
		return '';
	}
	if (root.startsWith('local:') || root.startsWith('icloud:')) {
		const colon = root.indexOf(':');
		const rel = normalizePosixPath(root.slice(colon + 1)).replace(/^\/+/, '');
		return `${root.slice(0, colon + 1)}${rel}`;
	}
	const norm = normalizePosixPath(root);
	if (env?.localBooksPath && isUnderPath(norm, env.localBooksPath)) {
		const normLocal = normalizePosixPath(env.localBooksPath);
		const rel = norm === normLocal ? '' : norm.slice(normLocal.length + 1);
		return `local:${rel}`;
	}
	if (env?.icloudContainerPath && isUnderPath(norm, env.icloudContainerPath)) {
		const normCloud = normalizePosixPath(env.icloudContainerPath);
		const rel = norm === normCloud ? '' : norm.slice(normCloud.length + 1);
		return `icloud:${rel}`;
	}
	return norm;
}

/**
 * Resolves a portable book reference (`local:<rel>`, `icloud:<rel>`), a legacy
 * iOS container-UUID local path (when not under an active external bookmark), or
 * an external bookmark path into the current runtime's absolute path.
 */
export function fromPortableBookRef(ref: string, env?: BookLocationEnv, externalBookmarks?: readonly string[]): string {
	if (!ref) {
		return '';
	}
	if (ref.startsWith('local:')) {
		const rel = normalizePosixPath(ref.slice('local:'.length)).replace(/^\/+/, '');
		if (!env?.localBooksPath) {
			return ref;
		}
		return rel ? joinPath(env.localBooksPath, rel) : normalizePosixPath(env.localBooksPath);
	}
	if (ref.startsWith('icloud:')) {
		const rel = normalizePosixPath(ref.slice('icloud:'.length)).replace(/^\/+/, '');
		if (!env?.icloudContainerPath) {
			return ref;
		}
		return rel ? joinPath(env.icloudContainerPath, rel) : normalizePosixPath(env.icloudContainerPath);
	}
	const norm = normalizePosixPath(ref);
	const bookmarks = externalBookmarks ?? env?.externalBookmarkPaths ?? [];
	if (bookmarks.some((bookmark) => isUnderPath(norm, bookmark))) {
		return norm;
	}
	const legacyMatch = LEGACY_IOS_BOOKS_CONTAINER_RE.exec(norm);
	if (legacyMatch && env?.localBooksPath) {
		const rel = legacyMatch[1] ?? '';
		return rel ? joinPath(env.localBooksPath, rel) : normalizePosixPath(env.localBooksPath);
	}
	return norm;
}

export function validateBookPath(relPath: string): string {
	if (leadsOut(relPath) || relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath) || relPath.includes('\0')) {
		throw new Error(zh.outsideBook);
	}
	return relPath;
}

function expandBraces(pattern: string): string[] {
	const open = pattern.indexOf('{');
	if (open === -1) {
		return [pattern];
	}
	let depth = 0;
	let close = -1;
	for (let i = open; i < pattern.length; i++) {
		if (pattern[i] === '{') {
			depth++;
		} else if (pattern[i] === '}') {
			depth--;
			if (depth === 0) {
				close = i;
				break;
			}
		}
	}
	if (close === -1) {
		return [pattern];
	}
	const prefix = pattern.slice(0, open);
	const suffix = pattern.slice(close + 1);
	const inner = pattern.slice(open + 1, close);
	const alts: string[] = [];
	let cur = '';
	let innerDepth = 0;
	for (const ch of inner) {
		if (ch === '{') {
			innerDepth++;
			cur += ch;
		} else if (ch === '}') {
			innerDepth--;
			cur += ch;
		} else if (ch === ',' && innerDepth === 0) {
			alts.push(cur);
			cur = '';
		} else {
			cur += ch;
		}
	}
	alts.push(cur);
	return alts.flatMap((alt) => expandBraces(prefix + alt + suffix));
}

function globToRegex(glob: string): RegExp {
	let re = '^';
	let i = 0;
	while (i < glob.length) {
		const ch = glob[i];
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				if (glob[i + 2] === '/') {
					re += '(?:.*/)?';
					i += 3;
				} else {
					re += '.*';
					i += 2;
				}
			} else {
				re += '[^/]*';
				i++;
			}
		} else if (ch === '?') {
			re += '[^/]';
			i++;
		} else if (ch === '[') {
			const end = glob.indexOf(']', i + 1);
			if (end === -1) {
				re += '\\[';
				i++;
			} else {
				const body = glob.slice(i + 1, end).replace(/^!/, '^');
				re += `[${body}]`;
				i = end + 1;
			}
		} else if (/[\\^$+?.()|{}]/.test(ch)) {
			re += `\\${ch}`;
			i++;
		} else {
			re += ch;
			i++;
		}
	}
	re += '$';
	return new RegExp(re);
}

const globCache = new Map<string, RegExp[]>();

/** Pure-TS glob matcher compatible with Node's `path.matchesGlob` for story globs. */
export function matchesGlob(filePath: string, pattern: string): boolean {
	let regexes = globCache.get(pattern);
	if (!regexes) {
		regexes = expandBraces(pattern).map(globToRegex);
		globCache.set(pattern, regexes);
	}
	return regexes.some((re) => re.test(filePath));
}

export function randomId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Wraps the native iOS URLSession streaming bridge into an `HttpStreamTransport`
 * compatible with `src/llm/client.ts` and `src/llm/agent.ts`.
 */
export function createBridgeHttpTransport(bridge: IosNativeBridge, provider?: ProviderId): HttpStreamTransport {
	return async (request) => {
		if (request.signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		const streamId = randomId();
		let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
		let finished = false;
		const buffered: Uint8Array[] = [];
		let pendingError: Error | undefined;
		let pendingEnd = false;

		const cleanup = () => {
			if (!finished) {
				finished = true;
				offEvent();
				request.signal.removeEventListener('abort', onAbort);
			}
		};

		const onAbort = () => {
			if (finished) {
				return;
			}
			const abortErr = new DOMException('Aborted', 'AbortError');
			cleanup();
			void bridge.httpStreamAbort({ streamId }).catch(() => {});
			if (streamController) {
				try {
					streamController.error(abortErr);
				} catch {
					// Already closed/errored.
				}
			} else {
				pendingError = abortErr;
			}
		};

		const offEvent = bridge.onEvent((event) => {
			if (event.type !== 'httpChunk' && event.type !== 'httpEnd' && event.type !== 'httpError') {
				return;
			}
			if (event.streamId !== streamId || finished) {
				return;
			}
			if (event.type === 'httpChunk') {
				const bytes = base64ToBytes(event.base64);
				if (streamController) {
					streamController.enqueue(bytes);
				} else {
					buffered.push(bytes);
				}
			} else if (event.type === 'httpEnd') {
				cleanup();
				if (streamController) {
					try {
						streamController.close();
					} catch {
						// Ignore double close.
					}
				} else {
					pendingEnd = true;
				}
			} else if (event.type === 'httpError') {
				const err = new Error(event.message);
				cleanup();
				if (streamController) {
					try {
						streamController.error(err);
					} catch {
						// Ignore already closed.
					}
				} else {
					pendingError = err;
				}
			}
		});

		request.signal.addEventListener('abort', onAbort, { once: true });

		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				streamController = controller;
				for (const chunk of buffered.splice(0)) {
					controller.enqueue(chunk);
				}
				if (pendingError) {
					controller.error(pendingError);
				} else if (pendingEnd) {
					controller.close();
				}
			},
			cancel() {
				if (!finished) {
					cleanup();
					void bridge.httpStreamAbort({ streamId }).catch(() => {});
				}
			},
		});

		let status: number;
		try {
			const started = await bridge.httpStreamStart({
				streamId,
				url: request.url,
				method: request.method ?? 'POST',
				headers: request.headers,
				body: request.body,
				...(provider ? { provider } : {}),
			});
			status = started.status;
		} catch (error) {
			cleanup();
			throw error;
		}

		const text = async (): Promise<string> => {
			const reader = body.getReader();
			const decoder = new TextDecoder('utf-8');
			let out = '';
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					out += decoder.decode(value, { stream: true });
				}
				out += decoder.decode();
			} finally {
				reader.releaseLock();
			}
			return out;
		};

		return { status, body, text };
	};
}
