// Portable application-data stores backed by IosNativeBridge (`appData*` and `fs*`).
// Zero Node built-in dependencies; reuses src/core/* domain logic directly.

import type { ContextLimits } from '../core/context';
import {
	afterManifest,
	diff,
	expired,
	looksBinary,
	MAX_FILE_BYTES,
	parseRecord,
	referenced,
	restorePlan,
	skipsFolder,
	type Change,
	type Manifest,
	type RestorePlan,
	type SnapshotRecord,
} from '../core/snapshot';
import { dayKey, overDailyLimit, prune, record, sum, totalsFor, type Ledger, type Rates, type Totals, type Usage } from '../core/usage';
import { hourBucketKey, pruneWordHours, sumDayWords } from '../core/words';
import { maxOutputTokens, PROVIDERS, REQUEST_TIMEOUT_MS, type ProviderId } from '../llm/providers';
import type { SessionState, SnapshotDiff } from '../shared/api';
import { defaults, type SettingKey, type Settings } from '../shared/defaults';
import { errorMessage } from '../shared/errors';
import { assistantMessages as m, zh } from '../shared/strings';
import type { Blocked } from '../storage/snapshotStore';
import type { IosBridgeError, IosNativeBridge } from './bridgeTypes';
import {
	base64ToBytes,
	bytesToBase64,
	dirnamePath,
	fromPortableBookRef,
	joinPath,
	normalizePosixPath,
	sha256Hex,
	sha256Text,
	toPortableBookRef,
	validateBookPath,
	type BookLocationEnv,
} from './utils';

export function legacyMobileBookId(root: string): string {
	return sha256Text(normalizePosixPath(root)).slice(0, 16);
}

export function mobileBookId(root: string, env?: BookLocationEnv): string {
	const key = env ? toPortableBookRef(root, env) : normalizePosixPath(root);
	return sha256Text(key).slice(0, 16);
}

export class MobileSettingsStore {
	private value: Settings = structuredClone(defaults);
	private apiSelected: Record<string, string> = {};
	private saving: Promise<void> = Promise.resolve();

	constructor(private readonly bridge: IosNativeBridge) {}

	async load(): Promise<void> {
		const raw = await this.bridge.appDataRead('settings.json');
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			const { 'assistant.apiSelected': savedSelected, 'assistant.options': _ignoredOptions, ...rest } = parsed;
			if (savedSelected && typeof savedSelected === 'object' && !Array.isArray(savedSelected)) {
				this.apiSelected = { ...(savedSelected as Record<string, string>) };
			}
			this.value = { ...structuredClone(defaults), ...(rest as Partial<Settings>) };
		} catch {
			// Keep defaults if settings.json is unreadable.
		}
	}

	private persist(): Promise<void> {
		const payload = Object.keys(this.apiSelected).length ? { ...this.value, 'assistant.apiSelected': this.apiSelected } : this.value;
		const serialized = JSON.stringify(payload, null, 2);
		const next = this.saving.then(() => this.bridge.appDataWriteAtomic('settings.json', serialized));
		this.saving = next.catch(() => {});
		return next;
	}

	get(): Settings {
		return structuredClone(this.value);
	}

	async set<K extends SettingKey>(key: K, nextValue: Settings[K]): Promise<void> {
		this.value[key] = nextValue;
		await this.persist();
	}

	selectedApiOptions(): Record<string, string> {
		return { ...this.apiSelected };
	}

	async setSelectedApiOptions(selected: Record<string, string>): Promise<void> {
		this.apiSelected = { ...selected };
		await this.persist();
	}

	model() {
		const c = this.value;
		const provider = c.provider as ProviderId;
		const preset = PROVIDERS[provider];
		return {
			provider,
			protocol: preset.protocol,
			baseUrl: provider === 'openaiCompatible' ? c['openaiCompatible.baseUrl'] : preset.baseUrl,
			model: c[`${provider}.model`] || preset.defaultModel,
			maxTokens: maxOutputTokens(c.maxSuggestionChars),
			maxTokensField: preset.maxTokensField,
			extraBody: { ...preset.extraBody, ...c.extraRequestBody },
			cacheBreakpoints: preset.cacheBreakpoints,
			timeoutMs: REQUEST_TIMEOUT_MS,
			usageWaitMs: preset.usageWaitMs,
			keyRequired: preset.keyRequired,
			pricing: preset.pricing,
		};
	}

	limits(): ContextLimits & { previousChapters: number } {
		return Object.fromEntries(
			Object.entries(this.value)
				.filter(([key]) => key.startsWith('context.'))
				.map(([key, value]) => [key.slice(8), value]),
		) as unknown as ContextLimits & { previousChapters: number };
	}

	prices(): Record<string, Rates> {
		return this.value['usage.prices'];
	}
}

export class MobileUsageStore {
	private ledger: Ledger = {};
	private queue: Promise<void> = Promise.resolve();
	private readonly listeners = new Set<() => void>();

	constructor(private readonly bridge: IosNativeBridge) {}

	onDidChange(listener: () => void): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	private async read(): Promise<Ledger | undefined> {
		const raw = await this.bridge.appDataRead('usage.json');
		if (raw === null) {
			return undefined;
		}
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			throw new Error('corrupt usage ledger');
		}
		return parsed as Ledger;
	}

	async load(): Promise<Ledger> {
		const read = await this.read();
		if (read !== undefined) {
			this.ledger = read;
		}
		this.listeners.forEach((listener) => listener());
		return this.ledger;
	}

	async loadSafe(onError?: (error: unknown) => void): Promise<Ledger> {
		try {
			return await this.load();
		} catch (error) {
			onError?.(error);
			return this.ledger;
		}
	}

	add(model: string, usage: Usage, cost: number | undefined): Promise<void> {
		const next = this.queue.then(async () => {
			const now = new Date();
			const ledger = (await this.read()) ?? structuredClone(this.ledger);
			record(ledger, dayKey(now), model, usage, cost);
			prune(ledger, now);
			await this.bridge.appDataWriteAtomic('usage.json', JSON.stringify(ledger));
			this.ledger = ledger;
			this.listeners.forEach((listener) => listener());
		});
		this.queue = next.catch(() => {});
		return next;
	}

	current(): Ledger {
		return this.ledger;
	}

	today(): Totals {
		return sum(totalsFor(this.ledger, dayKey(new Date())));
	}

	month(): Totals {
		return sum(totalsFor(this.ledger, dayKey(new Date()).slice(0, 7)));
	}

	overLimit(limit: number): boolean {
		return overDailyLimit(this.ledger, dayKey(new Date()), limit);
	}
}

interface StoredBookWords {
	book: string;
	total: number;
	hours: Record<string, number>;
}

export class MobileWordCountStore {
	private readonly entries = new Map<string, StoredBookWords>();
	private saving: Promise<void> = Promise.resolve();

	constructor(
		private readonly bridge: IosNativeBridge,
		private readonly now: () => Date = () => new Date(),
		private readonly env?: BookLocationEnv,
	) {}

	private relPath(root: string): string {
		return `word-counts/${mobileBookId(root, this.env)}.json`;
	}

	private async loadEntry(root: string, fallbackTotal: number): Promise<StoredBookWords> {
		const norm = normalizePosixPath(root);
		const cached = this.entries.get(norm);
		if (cached) {
			return cached;
		}
		const primaryRel = this.relPath(norm);
		let raw = await this.bridge.appDataRead(primaryRel);
		if (raw === null && this.env) {
			const legacyRel = `word-counts/${legacyMobileBookId(norm)}.json`;
			if (legacyRel !== primaryRel) {
				raw = await this.bridge.appDataRead(legacyRel);
			}
		}
		let entry: StoredBookWords;
		if (raw !== null) {
			try {
				const parsed = JSON.parse(raw) as Partial<StoredBookWords>;
				entry = {
					book: norm,
					total: typeof parsed.total === 'number' ? parsed.total : fallbackTotal,
					hours: parsed.hours && typeof parsed.hours === 'object' ? { ...parsed.hours } : {},
				};
			} catch {
				entry = { book: norm, total: fallbackTotal, hours: {} };
			}
		} else {
			entry = { book: norm, total: fallbackTotal, hours: {} };
		}
		this.entries.set(norm, entry);
		return entry;
	}

	private saveEntry(root: string, entry: StoredBookWords): Promise<void> {
		const rel = this.relPath(root);
		const payload = JSON.stringify(entry, null, 2);
		const next = this.saving.then(() => this.bridge.appDataWriteAtomic(rel, payload));
		this.saving = next.catch(() => {});
		return next;
	}

	async openBook(root: string, currentTotal: number): Promise<void> {
		const norm = normalizePosixPath(root);
		const entry = await this.loadEntry(norm, currentTotal);
		entry.total = currentTotal;
		pruneWordHours(entry.hours, this.now());
		await this.saveEntry(norm, entry);
	}

	async recordTotal(root: string, nextTotal: number): Promise<void> {
		const norm = normalizePosixPath(root);
		const entry = await this.loadEntry(norm, nextTotal);
		const delta = nextTotal - entry.total;
		if (delta === 0) {
			return;
		}
		const date = this.now();
		const bucket = hourBucketKey(date);
		entry.hours[bucket] = (entry.hours[bucket] ?? 0) + delta;
		entry.total = nextTotal;
		pruneWordHours(entry.hours, date);
		await this.saveEntry(norm, entry);
	}

	today(root: string, startHour = 0): number {
		const norm = normalizePosixPath(root);
		const entry = this.entries.get(norm);
		if (!entry) {
			return 0;
		}
		return sumDayWords(entry.hours, this.now(), startHour);
	}
}

export interface MobileWindowData {
	open: string[];
	active?: string;
	recent: string[];
	books: Record<string, SessionState>;
}

const MAX_RECENT = 10;

export class MobileWindowStore {
	value: MobileWindowData = { open: [], recent: [], books: {} };
	private saving: Promise<void> = Promise.resolve();

	constructor(
		private readonly bridge: IosNativeBridge,
		private readonly env?: BookLocationEnv,
	) {}

	private decodeRef(ref: string): string {
		return fromPortableBookRef(ref, this.env);
	}

	private encodeRef(root: string): string {
		return this.env ? toPortableBookRef(root, this.env) : normalizePosixPath(root);
	}

	private dedupeList(items: readonly string[]): string[] {
		const out: string[] = [];
		for (const item of items) {
			if (item && !out.includes(item)) {
				out.push(item);
			}
		}
		return out;
	}

	async load(): Promise<void> {
		const raw = await this.bridge.appDataRead('windows.json');
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Partial<MobileWindowData>;
			const decodedBooks: Record<string, SessionState> = {};
			if (parsed.books && typeof parsed.books === 'object') {
				for (const [key, session] of Object.entries(parsed.books)) {
					const resolved = this.decodeRef(key);
					if (resolved) {
						decodedBooks[resolved] = session;
					}
				}
			}
			this.value = {
				open: Array.isArray(parsed.open) ? this.dedupeList(parsed.open.map((item) => this.decodeRef(String(item)))) : [],
				active: typeof parsed.active === 'string' ? this.decodeRef(parsed.active) || undefined : undefined,
				recent: Array.isArray(parsed.recent) ? this.dedupeList(parsed.recent.map((item) => this.decodeRef(String(item)))) : [],
				books: decodedBooks,
			};
		} catch {
			// Fall back to empty state.
		}
	}

	private persist(): Promise<void> {
		const encodedBooks: Record<string, SessionState> = {};
		for (const [root, session] of Object.entries(this.value.books)) {
			encodedBooks[this.encodeRef(root)] = session;
		}
		const serialized: MobileWindowData = {
			open: this.dedupeList(this.value.open.map((item) => this.encodeRef(item))),
			...(this.value.active ? { active: this.encodeRef(this.value.active) } : {}),
			recent: this.dedupeList(this.value.recent.map((item) => this.encodeRef(item))),
			books: encodedBooks,
		};
		const payload = JSON.stringify(serialized, null, 2);
		const next = this.saving.then(() => this.bridge.appDataWriteAtomic('windows.json', payload));
		this.saving = next.catch(() => {});
		return next;
	}

	save(): Promise<void> {
		return this.persist();
	}

	opened(root: string): Promise<void> {
		const norm = normalizePosixPath(root);
		if (!this.value.open.includes(norm)) {
			this.value.open.push(norm);
		}
		this.value.active = norm;
		this.value.recent = [norm, ...this.value.recent.filter((item) => item !== norm)].slice(0, MAX_RECENT);
		return this.persist();
	}

	closed(root: string): Promise<void> {
		const norm = normalizePosixPath(root);
		const idx = this.value.open.indexOf(norm);
		if (idx >= 0) {
			this.value.open.splice(idx, 1);
		}
		if (this.value.active === norm) {
			this.value.active = this.value.open[Math.min(idx, this.value.open.length - 1)];
		}
		return this.persist();
	}

	setActive(root: string | undefined): Promise<void> {
		this.value.active = root ? normalizePosixPath(root) : undefined;
		return this.persist();
	}

	replaceBook(oldRoot: string, newRoot: string): Promise<void> {
		const oldNorm = normalizePosixPath(oldRoot);
		const newNorm = normalizePosixPath(newRoot);
		this.value.open = [...new Set(this.value.open.map((item) => (item === oldNorm ? newNorm : item)))];
		if (this.value.active === oldNorm) {
			this.value.active = newNorm;
		}
		const replaced = this.value.recent.map((item) => (item === oldNorm ? newNorm : item));
		const deduped: string[] = [];
		for (const item of replaced) {
			if (!deduped.includes(item)) {
				deduped.push(item);
			}
		}
		this.value.recent = deduped.slice(0, MAX_RECENT);
		if (this.value.books[oldNorm]) {
			this.value.books[newNorm] = this.value.books[oldNorm];
			delete this.value.books[oldNorm];
		}
		return this.persist();
	}

	sessionOf(root: string): SessionState {
		return structuredClone(this.value.books[normalizePosixPath(root)] ?? { tabs: [] });
	}

	saveSession(root: string, session: SessionState): Promise<void> {
		this.value.books[normalizePosixPath(root)] = structuredClone(session);
		return this.persist();
	}
}

const TIMED_ID_START = 1_000_000_000;
const byTime = (a: SnapshotRecord, b: SnapshotRecord) => Date.parse(a.time) - Date.parse(b.time) || a.id - b.id;

export interface MobileSnapshotSeed {
	files: Manifest;
	contents: Map<string, Uint8Array>;
}

export class MobileSnapshotStore {
	private readonly baseDir: string;
	private readonly legacyDir?: string;
	private readonly objectsDir: string;
	private readonly turnsDir: string;
	private readonly timedFile: string;
	private readonly bookFile: string;
	private legacyMigrated = false;
	private queue: Promise<void> = Promise.resolve();
	readonly story: string;

	constructor(
		story: string,
		private readonly bridge: IosNativeBridge,
		private readonly keep: () => number,
		private readonly timedKeep: () => number = () => 100,
		private readonly env?: BookLocationEnv,
	) {
		this.story = normalizePosixPath(story);
		const portableId = mobileBookId(this.story, this.env);
		const legacyId = legacyMobileBookId(this.story);
		this.baseDir = `snapshots/${portableId}`;
		this.legacyDir = this.env && legacyId !== portableId ? `snapshots/${legacyId}` : undefined;
		this.objectsDir = `${this.baseDir}/objects`;
		this.turnsDir = `${this.baseDir}/turns`;
		this.timedFile = `${this.baseDir}/timed.json`;
		this.bookFile = `${this.baseDir}/book.json`;
	}

	private async ensureLegacyMigrated(): Promise<void> {
		if (this.legacyMigrated || !this.legacyDir) {
			this.legacyMigrated = true;
			return;
		}
		this.legacyMigrated = true;
		const [hasBook, hasTurns, hasTimed] = await Promise.all([
			this.bridge.appDataRead(this.bookFile),
			this.bridge.appDataList(this.turnsDir),
			this.bridge.appDataRead(this.timedFile),
		]);
		if (hasBook !== null || hasTurns.length > 0 || hasTimed !== null) {
			return;
		}
		const legacyObjectsDir = `${this.legacyDir}/objects`;
		const legacyTurnsDir = `${this.legacyDir}/turns`;
		const legacyTimedFile = `${this.legacyDir}/timed.json`;
		const legacyBookFile = `${this.legacyDir}/book.json`;
		const [legacyBook, legacyTurns, legacyTimed, legacyObjects] = await Promise.all([
			this.bridge.appDataRead(legacyBookFile),
			this.bridge.appDataList(legacyTurnsDir),
			this.bridge.appDataRead(legacyTimedFile),
			this.bridge.appDataList(legacyObjectsDir),
		]);
		if (legacyBook === null && legacyTurns.length === 0 && legacyTimed === null) {
			return;
		}
		for (const name of legacyObjects) {
			const data = await this.bridge.appDataRead(`${legacyObjectsDir}/${name}`);
			if (data !== null) {
				await this.bridge.appDataWriteAtomic(`${this.objectsDir}/${name}`, data);
			}
		}
		for (const name of legacyTurns) {
			const data = await this.bridge.appDataRead(`${legacyTurnsDir}/${name}`);
			if (data !== null) {
				await this.bridge.appDataWriteAtomic(`${this.turnsDir}/${name}`, data);
			}
		}
		if (legacyTimed !== null) {
			await this.bridge.appDataWriteAtomic(this.timedFile, legacyTimed);
		}
		await this.bridge.appDataWriteAtomic(
			this.bookFile,
			`${JSON.stringify({ root: this.env ? toPortableBookRef(this.story, this.env) : this.story }, null, 2)}\n`,
		);
	}

	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private objectRel(hash: string): string {
		if (!/^[0-9a-f]{64}$/.test(hash)) {
			throw new Error(`not a content hash: ${hash}`);
		}
		return `${this.objectsDir}/${hash}`;
	}

	private recordRel(id: number): string {
		return `${this.turnsDir}/${String(id).padStart(6, '0')}.json`;
	}

	private async put(content: Uint8Array): Promise<string> {
		const hash = sha256Hex(content);
		const rel = this.objectRel(hash);
		const existing = await this.bridge.appDataRead(rel);
		if (existing !== null) {
			return hash;
		}
		await this.bridge.appDataWriteAtomic(rel, bytesToBase64(content));
		return hash;
	}

	async hashOf(file: string): Promise<string | undefined> {
		const res = await this.bridge.fsReadFile(joinPath(this.story, file));
		if (!res.exists || res.base64 === undefined) {
			return undefined;
		}
		return sha256Hex(base64ToBytes(res.base64));
	}

	async read(hash: string): Promise<Uint8Array> {
		await this.ensureLegacyMigrated();
		const raw = await this.bridge.appDataRead(this.objectRel(hash));
		if (raw === null) {
			throw new Error(`missing snapshot object: ${hash}`);
		}
		return base64ToBytes(raw);
	}

	private async walk(relative: string, visit: (child: string, content: Uint8Array) => Promise<void>): Promise<void> {
		const dir = relative ? joinPath(this.story, relative) : this.story;
		let entries;
		try {
			entries = await this.bridge.fsReaddir(dir);
		} catch (error) {
			const code = (error as IosBridgeError | undefined)?.code;
			// Only ignore a vanished child directory; never silently treat an unreadable folder or missing root as empty.
			if (relative && (code === 'ENOENT' || code === 'ENOTDIR')) {
				return;
			}
			throw error;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink) {
				continue;
			}
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory) {
				if (!skipsFolder(child)) {
					await this.walk(child, visit);
				}
			} else if (entry.isFile) {
				const full = joinPath(this.story, child);
				let st;
				try {
					st = await this.bridge.fsStat(full);
				} catch (error) {
					const code = (error as IosBridgeError | undefined)?.code;
					if (code === 'ENOENT' || code === 'ENOTDIR') {
						continue;
					}
					throw error;
				}
				if (!st.exists || st.size > MAX_FILE_BYTES) {
					continue;
				}
				let read;
				try {
					read = await this.bridge.fsReadFile(full);
				} catch (error) {
					const code = (error as IosBridgeError | undefined)?.code;
					if (code === 'ENOENT' || code === 'ENOTDIR') {
						continue;
					}
					throw error;
				}
				if (!read.exists || read.base64 === undefined) {
					continue;
				}
				const bytes = base64ToBytes(read.base64);
				if (!looksBinary(bytes)) {
					await visit(child, bytes);
				}
			}
		}
	}

	async seed(): Promise<MobileSnapshotSeed> {
		const files: Manifest = {};
		const contents = new Map<string, Uint8Array>();
		await this.walk('', async (child, content) => {
			const hash = sha256Hex(content);
			files[child] = hash;
			if (!contents.has(hash)) {
				contents.set(hash, content);
			}
		});
		return { files, contents };
	}

	private async scanAll(): Promise<Manifest> {
		await this.ensureLegacyMigrated();
		if ((await this.bridge.appDataRead(this.bookFile)) === null) {
			const storedRoot = this.env ? toPortableBookRef(this.story, this.env) : this.story;
			await this.bridge.appDataWriteAtomic(this.bookFile, `${JSON.stringify({ root: storedRoot }, null, 2)}\n`);
		}
		const manifest: Manifest = {};
		await this.walk('', async (child, content) => {
			manifest[child] = await this.put(content);
		});
		return manifest;
	}

	private async listTurns(): Promise<SnapshotRecord[]> {
		await this.ensureLegacyMigrated();
		const names = await this.bridge.appDataList(this.turnsDir);
		const records: SnapshotRecord[] = [];
		for (const name of names) {
			if (!name.endsWith('.json')) {
				continue;
			}
			const text = await this.bridge.appDataRead(`${this.turnsDir}/${name}`);
			if (text === null) {
				continue;
			}
			const parsed = parseRecord(text);
			if (parsed) {
				records.push(parsed);
			}
		}
		return records.sort((a, b) => a.id - b.id);
	}

	private async listTimed(): Promise<SnapshotRecord[]> {
		await this.ensureLegacyMigrated();
		const text = await this.bridge.appDataRead(this.timedFile);
		if (text === null) {
			return [];
		}
		try {
			const parsed: unknown = JSON.parse(text);
			if (!Array.isArray(parsed)) {
				return [];
			}
			const out: SnapshotRecord[] = [];
			for (const item of parsed) {
				const rec = parseRecord(JSON.stringify(item));
				if (rec && (rec.kind === 'timed' || rec.kind === 'conflict')) {
					out.push(rec);
				}
			}
			return out.sort((a, b) => a.id - b.id);
		} catch {
			return [];
		}
	}

	async list(): Promise<SnapshotRecord[]> {
		const [turns, timed] = await Promise.all([this.listTurns(), this.listTimed()]);
		return [...turns, ...timed].sort(byTime);
	}

	async get(id: number): Promise<SnapshotRecord | undefined> {
		await this.ensureLegacyMigrated();
		if (id <= TIMED_ID_START) {
			const raw = await this.bridge.appDataRead(this.recordRel(id));
			const parsed = raw ? parseRecord(raw) : undefined;
			if (parsed) {
				return parsed;
			}
		}
		return (await this.listTimed()).find((rec) => rec.id === id);
	}

	private async writeTurn(record: SnapshotRecord): Promise<void> {
		await this.bridge.appDataWriteAtomic(this.recordRel(record.id), JSON.stringify(record));
	}

	private async writeTimed(records: SnapshotRecord[]): Promise<void> {
		if (!records.length) {
			await this.bridge.appDataDelete(this.timedFile);
			return;
		}
		await this.bridge.appDataWriteAtomic(this.timedFile, JSON.stringify(records));
	}

	private nextTime(existing: readonly SnapshotRecord[], now = Date.now()): string {
		const latest = existing.reduce((max, rec) => Math.max(max, Date.parse(rec.time) || 0), 0);
		return new Date(Math.max(now, latest + 1)).toISOString();
	}

	begin(about: Pick<SnapshotRecord, 'kind' | 'title' | 'target'>): Promise<SnapshotRecord> {
		const timedTrack = about.kind === 'conflict';
		return this.exclusive(async () => {
			const files = await this.scanAll();
			const [turns, timed] = await Promise.all([this.listTurns(), this.listTimed()]);
			if (timedTrack) {
				const last = timed.at(-1)?.id ?? TIMED_ID_START;
				const rec: SnapshotRecord = { id: last + 1, time: this.nextTime([...turns, ...timed]), ...about, files };
				await this.writeTimed([...timed, rec]);
				return rec;
			}
			const last = turns.at(-1)?.id ?? 0;
			const rec: SnapshotRecord = { id: last + 1, time: this.nextTime([...turns, ...timed]), ...about, files };
			await this.writeTurn(rec);
			return rec;
		});
	}

	timed(baseline?: MobileSnapshotSeed, now?: number): Promise<SnapshotRecord | undefined> {
		return this.exclusive(async () => {
			const [turns, timed] = await Promise.all([this.listTurns(), this.listTimed()]);
			const all = [...turns, ...timed].sort(byTime);
			if (baseline && !all.length) {
				const currentSeed = await this.seed();
				if (!diff(baseline.files, currentSeed.files).length) {
					return undefined;
				}
			}
			const files = await this.scanAll();
			const latest = all.at(-1);
			const previous = latest ? afterManifest(latest) : (baseline?.files ?? {});
			const changes = diff(previous, files);
			if (!changes.length) {
				await this.prune();
				return undefined;
			}
			for (const change of changes) {
				if (change.before !== undefined) {
					const fallback = baseline?.contents.get(change.before);
					if (fallback) {
						await this.put(fallback);
					}
				}
			}
			const last = timed.at(-1)?.id ?? TIMED_ID_START;
			const rec: SnapshotRecord = {
				id: last + 1,
				time: this.nextTime(all, now),
				kind: 'timed',
				files,
				changes,
			};
			await this.writeTimed([...timed, rec]);
			await this.prune();
			return rec;
		});
	}

	finish(id: number): Promise<Change[]> {
		return this.exclusive(async () => {
			const rec = await this.get(id);
			if (!rec) {
				return [];
			}
			const after = await this.scanAll();
			const changes = diff(rec.files, after);
			if (rec.kind === 'conflict') {
				const timed = await this.listTimed();
				await this.writeTimed(
					changes.length ? timed.map((item) => (item.id === id ? { ...rec, changes } : item)) : timed.filter((item) => item.id !== id),
				);
			} else if (changes.length) {
				await this.writeTurn({ ...rec, changes });
			} else {
				await this.bridge.appDataDelete(this.recordRel(id));
			}
			await this.prune();
			return changes;
		});
	}

	discard(id: number): Promise<void> {
		return this.exclusive(async () => {
			if (id > TIMED_ID_START) {
				const timed = await this.listTimed();
				if (timed.some((item) => item.id === id)) {
					await this.writeTimed(timed.filter((item) => item.id !== id));
				}
			} else {
				await this.bridge.appDataDelete(this.recordRel(id));
			}
			await this.prune();
		});
	}

	private async inTheWay(file: string): Promise<Blocked['why'] | undefined> {
		const parts = file.split('/');
		for (let depth = 1; depth <= parts.length; depth++) {
			const full = joinPath(this.story, ...parts.slice(0, depth));
			const st = await this.bridge.fsLstat(full);
			if (!st.exists) {
				return undefined;
			}
			if (st.isSymbolicLink) {
				return 'link';
			}
			if (depth < parts.length ? !st.isDirectory : !st.isFile) {
				return 'taken';
			}
			if (depth === parts.length) {
				if (st.size > MAX_FILE_BYTES) {
					return 'large';
				}
				const read = await this.bridge.fsReadFile(full);
				if (read.exists && read.base64 !== undefined && looksBinary(base64ToBytes(read.base64))) {
					return 'binary';
				}
				return undefined;
			}
		}
		return undefined;
	}

	private async blocked(plan: RestorePlan, current: Manifest): Promise<Blocked[]> {
		const blocked: Blocked[] = [];
		for (const { path: file } of plan.write) {
			const why = file in current ? undefined : await this.inTheWay(file);
			if (why) {
				blocked.push({ path: file, why });
			}
		}
		return blocked;
	}

	async preview(id: number): Promise<(RestorePlan & { blocked: Blocked[] }) | undefined> {
		const rec = await this.get(id);
		if (!rec) {
			return undefined;
		}
		const current = await this.exclusive(() => this.scanAll());
		const plan = restorePlan(rec.files, current);
		return { ...plan, blocked: await this.blocked(plan, current) };
	}

	async revert(id: number): Promise<{ record?: SnapshotRecord; blocked: Blocked[] }> {
		const target = await this.get(id);
		if (!target) {
			return { blocked: [] };
		}
		const rec = await this.begin({ kind: 'revert', ...((target.kind === 'turn' || target.kind === 'revert') && { target: id }) });
		const plan = restorePlan(target.files, rec.files);
		const blocked = await this.blocked(plan, rec.files);
		if (!blocked.length) {
			for (const { path: file, hash } of plan.write) {
				const full = joinPath(this.story, file);
				const parent = dirnamePath(full);
				if (parent) {
					await this.bridge.fsMkdir(parent, true);
				}
				const content = await this.read(hash);
				await this.bridge.fsWriteFileAtomic(full, { base64: bytesToBase64(content) });
			}
			for (const file of plan.remove) {
				const full = joinPath(this.story, file);
				const st = await this.bridge.fsLstat(full);
				if (st.exists) {
					await this.bridge.fsTrash(full);
				}
			}
		}
		const changes = await this.finish(rec.id);
		return { blocked, ...(changes.length && { record: { ...rec, changes } }) };
	}

	private async prune(): Promise<void> {
		const turns = await this.listTurns();
		const dropTurns = new Set(
			expired(
				turns.map((r) => r.id),
				this.keep(),
			),
		);
		for (const id of dropTurns) {
			await this.bridge.appDataDelete(this.recordRel(id));
		}
		const keptTurns = turns.filter((r) => !dropTurns.has(r.id));

		const timed = await this.listTimed();
		const dropTimed = new Set(
			expired(
				timed.map((r) => r.id),
				this.timedKeep(),
			),
		);
		const keptTimed = timed.filter((r) => !dropTimed.has(r.id));
		if (dropTimed.size) {
			await this.writeTimed(keptTimed);
		}

		const needed = referenced([...keptTurns, ...keptTimed]);
		const objectNames = await this.bridge.appDataList(this.objectsDir);
		for (const name of objectNames) {
			if (!needed.has(name)) {
				await this.bridge.appDataDelete(`${this.objectsDir}/${name}`);
			}
		}
	}
}

interface OpenBookSnapshot {
	generation: number;
	openedAt?: number;
	ready: boolean;
	seed?: MobileSnapshotSeed;
}

export interface MobileRevertOutcome {
	target: SnapshotRecord;
	record?: SnapshotRecord;
	blocked: Blocked[];
	noop: boolean;
}

function validRecord(id: number): void {
	if (!Number.isSafeInteger(id) || id < 1) {
		throw new Error(m.invalidRecord);
	}
}

export async function isTurnRevertTarget(
	target: SnapshotRecord,
	lookup: (id: number) => Promise<SnapshotRecord | undefined>,
): Promise<boolean> {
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

export function shouldRecordRevert(
	hasConversation: boolean,
	target: SnapshotRecord,
	lookup: (id: number) => Promise<SnapshotRecord | undefined>,
): Promise<boolean> {
	return hasConversation ? Promise.resolve(true) : isTurnRevertTarget(target, lookup);
}

export class MobileBookSnapshots {
	private readonly stores = new Map<string, MobileSnapshotStore>();
	private readonly openBooks = new Map<string, OpenBookSnapshot>();
	private readonly queues = new Map<string, Promise<void>>();
	private readonly warned = new Set<string>();
	private readonly reverting = new Map<string, number>();

	constructor(
		private readonly bridge: IosNativeBridge,
		private readonly settings: () => Settings,
		private readonly busy: (root: string) => boolean | Promise<boolean> = () => false,
		private readonly onError?: (root: string, message: string) => void,
		private readonly env?: BookLocationEnv,
	) {}

	store(root: string): MobileSnapshotStore {
		const norm = normalizePosixPath(root);
		let store = this.stores.get(norm);
		if (!store) {
			store = new MobileSnapshotStore(
				norm,
				this.bridge,
				() => this.settings()['assistant.snapshots.keep'],
				() => this.settings()['snapshots.keep'],
				this.env,
			);
			this.stores.set(norm, store);
		}
		return store;
	}

	private enqueue<T>(root: string, work: () => Promise<T>): Promise<T> {
		const norm = normalizePosixPath(root);
		const previous = this.queues.get(norm) ?? Promise.resolve();
		const next = previous.then(work);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		this.queues.set(norm, settled);
		void settled.finally(() => {
			if (this.queues.get(norm) === settled) {
				this.queues.delete(norm);
			}
		});
		return next;
	}

	private fail(root: string, error: unknown): void {
		const norm = normalizePosixPath(root);
		if (!this.warned.has(norm)) {
			this.warned.add(norm);
			this.onError?.(norm, zh.snapshotFailed(errorMessage(error)));
		}
	}

	private async buildBaseline(root: string, entry: OpenBookSnapshot, generation: number): Promise<void> {
		const norm = normalizePosixPath(root);
		if (
			this.openBooks.get(norm) !== entry ||
			entry.generation !== generation ||
			entry.ready ||
			this.settings()['snapshots.intervalMinutes'] <= 0
		) {
			return;
		}
		try {
			const store = this.store(norm);
			const records = await store.list();
			const seed = records.length ? undefined : await store.seed();
			if (this.openBooks.get(norm) !== entry || entry.generation !== generation || this.settings()['snapshots.intervalMinutes'] <= 0) {
				return;
			}
			entry.seed = seed;
			entry.ready = true;
			this.warned.delete(norm);
		} catch (error) {
			this.fail(norm, error);
		}
	}

	open(root: string, now = Date.now()): Promise<void> {
		const norm = normalizePosixPath(root);
		this.store(norm);
		this.warned.delete(norm);
		const enabled = this.settings()['snapshots.intervalMinutes'] > 0;
		const entry: OpenBookSnapshot = { generation: 1, openedAt: enabled ? now : undefined, ready: false };
		this.openBooks.set(norm, entry);
		return enabled ? this.enqueue(norm, () => this.buildBaseline(norm, entry, entry.generation)) : Promise.resolve();
	}

	async reconfigure(now = Date.now()): Promise<void> {
		if (this.settings()['snapshots.intervalMinutes'] <= 0) {
			this.warned.clear();
			for (const entry of this.openBooks.values()) {
				entry.generation++;
				entry.openedAt = undefined;
				entry.ready = false;
				entry.seed = undefined;
			}
			return;
		}
		const tasks: Promise<void>[] = [];
		for (const [root, entry] of this.openBooks) {
			if (!entry.ready) {
				entry.openedAt ??= now;
				const gen = entry.generation;
				tasks.push(this.enqueue(root, () => this.buildBaseline(root, entry, gen)));
			}
		}
		await Promise.all(tasks);
	}

	beforeWrite<T = void>(root: string, work: () => Promise<T> = async () => undefined as T, now = Date.now()): Promise<T> {
		const norm = normalizePosixPath(root);
		return this.enqueue(norm, async () => {
			const entry = this.openBooks.get(norm);
			if (entry && !entry.ready && this.settings()['snapshots.intervalMinutes'] > 0) {
				entry.openedAt ??= now;
				await this.buildBaseline(norm, entry, entry.generation);
			}
			return work();
		});
	}

	schedule(root: string, now = Date.now()): void {
		const norm = normalizePosixPath(root);
		void this.afterSave(norm, now).catch((error) => this.fail(norm, error));
	}

	write<T>(root: string, work: () => Promise<T>, shouldSchedule: (result: T) => boolean = () => true, now = Date.now()): Promise<T> {
		const norm = normalizePosixPath(root);
		return this.beforeWrite(
			norm,
			async () => {
				const result = await work();
				if (shouldSchedule(result)) {
					this.schedule(norm, now);
				}
				return result;
			},
			now,
		);
	}

	afterSave(root: string, now = Date.now()): Promise<SnapshotRecord | undefined> {
		const norm = normalizePosixPath(root);
		const entry = this.openBooks.get(norm);
		return this.enqueue(norm, async () => {
			const interval = this.settings()['snapshots.intervalMinutes'];
			if (!entry || !entry.ready || entry.openedAt === undefined || interval <= 0 || (await this.busy(norm))) {
				return undefined;
			}
			const store = this.store(norm);
			const records = await store.list();
			if (records.length) {
				entry.seed = undefined;
			}
			const reference = records.length ? Date.parse(records.at(-1)!.time) : entry.openedAt;
			if (now - reference < interval * 60_000) {
				return undefined;
			}
			const created = await store.timed(entry.seed, now);
			if (created) {
				entry.seed = undefined;
				this.warned.delete(norm);
			}
			return created;
		});
	}

	close(root: string, now = Date.now(), skip?: Promise<boolean>): Promise<SnapshotRecord | undefined> {
		const norm = normalizePosixPath(root);
		const entry = this.openBooks.get(norm);
		this.openBooks.delete(norm);
		return this.enqueue(norm, async () => {
			const interval = this.settings()['snapshots.intervalMinutes'];
			const busy = await (skip ?? this.busy(norm));
			if (!entry || !entry.ready || interval <= 0 || busy) {
				return undefined;
			}
			const store = this.store(norm);
			const records = await store.list();
			const created = await store.timed(records.length ? undefined : entry.seed, now);
			entry.seed = undefined;
			return created;
		});
	}

	isReverting(root: string): boolean {
		return (this.reverting.get(normalizePosixPath(root)) ?? 0) > 0;
	}

	async history(root: string): Promise<SnapshotRecord[]> {
		await this.flush(root);
		return this.store(root).list();
	}

	async diff(root: string, id: number, filePath: string): Promise<SnapshotDiff> {
		validRecord(id);
		validateBookPath(filePath);
		const store = this.store(root);
		const rec = await store.get(id);
		const change = rec?.changes?.find((item) => item.path === filePath);
		if (!change) {
			throw new Error(m.expired);
		}
		const text = async (hash?: string) => (hash ? new TextDecoder('utf-8').decode(await store.read(hash)) : '');
		const canOpen = change.after !== undefined && (await store.hashOf(filePath)) === change.after;
		return {
			path: filePath,
			before: await text(change.before),
			after: await text(change.after),
			canOpen,
			...((rec?.kind === 'timed' || rec?.kind === 'conflict') && { timed: true }),
		};
	}

	async revert(root: string, id: number, afterRevert?: (outcome: MobileRevertOutcome) => Promise<void>): Promise<MobileRevertOutcome> {
		validRecord(id);
		const norm = normalizePosixPath(root);
		this.reverting.set(norm, (this.reverting.get(norm) ?? 0) + 1);
		try {
			return await this.write(
				norm,
				async () => {
					if (await this.busy(norm)) {
						throw new Error(zh.snapshotRevertBusy);
					}
					const store = this.store(norm);
					const target = await store.get(id);
					const plan = target ? await store.preview(id) : undefined;
					if (!target || !plan) {
						throw new Error(m.expired);
					}
					if (plan.blocked.length) {
						return { target, blocked: plan.blocked, noop: false };
					}
					if (!plan.write.length && !plan.remove.length) {
						return { target, blocked: [], noop: true };
					}
					const { record: created, blocked } = await store.revert(id);
					const outcome: MobileRevertOutcome = { target, record: created, blocked, noop: false };
					if (!blocked.length && created?.changes?.length && afterRevert) {
						await afterRevert(outcome);
					}
					return outcome;
				},
				() => false,
			);
		} finally {
			const remaining = (this.reverting.get(norm) ?? 1) - 1;
			if (remaining > 0) {
				this.reverting.set(norm, remaining);
			} else {
				this.reverting.delete(norm);
			}
		}
	}

	async flush(root: string): Promise<void> {
		const norm = normalizePosixPath(root);
		while (this.queues.has(norm)) {
			await this.queues.get(norm);
		}
	}

	async drain(): Promise<void> {
		while (this.queues.size) {
			await Promise.all([...this.queues.values()]);
		}
	}
}
