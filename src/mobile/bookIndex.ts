// Portable book indexer, structure/scaffold operations, reference/lore service,
// conflict resolution, search, and verified iCloud copy backed by IosNativeBridge.
// Zero Node built-in dependencies.

import { nameProblem, suggestChapterName, suggestLevelName } from '../core/book';
import { BUOY_FOLDER, hasOpenMarks, markAt, parseBuoyFile, renameState, serializeBuoyFile, type BuoyFile } from '../core/buoy';
import { conflictCandidate, conflictOriginal, findConflictCopies, type ConflictCopy } from '../core/conflict';
import { FrontmatterError, setField, type FieldValue } from '../core/frontmatter';
import { globFolders, globRootDepth, Library, type BookNode, type FileKind, type Rename } from '../core/library';
import { builtinTemplate, fillTemplate, planNewLore, templateNames } from '../core/loreGroups';
import { comparePaths } from '../core/naturalSort';
import { buildOutline, firstLeaf, waysFrom, type OutlineGraph } from '../core/outline';
import { firstNames, markerOf, scaffold, storyNames, type StoryNames } from '../core/scaffold';
import { skipsFolder } from '../core/snapshot';
import {
	MARKER_FILE,
	namesLanguageOf,
	parseMarker,
	SCAN_DEPTH,
	SCAN_EXCLUDE,
	serializeMarker,
	setMarkerTitle,
	storiesFromMarkers,
	type Marker,
	type NamesLanguage,
} from '../core/story';
import { countWords, frontmatterLength, stem } from '../core/text';
import type {
	Book,
	ConflictDiff,
	ConflictResolveInput,
	ConflictResolveResult,
	DiskFile,
	ListedBook,
	QuickItem,
	ReferenceData,
	SaveResult,
} from '../shared/api';
import { defaults, type Settings } from '../shared/defaults';
import { errorMessage } from '../shared/errors';
import { movedPath } from '../shared/paths';
import type { SearchResult } from '../shared/search';
import { translateReport, zh } from '../shared/strings';
import type { RenameResult, StructureAction, StructureInput, TrashPreview, TrashResult, TrashTarget } from '../shared/structure';
import type { IosBridgeError, IosNativeBridge } from './bridgeTypes';
import type { MobileBookSnapshots } from './stores';
import {
	base64ToBytes,
	basenamePath,
	bytesToUtf8Strict,
	dirnamePath,
	documentText,
	FileFormatError,
	isUnderPath,
	joinPath,
	matchesGlob,
	normalizePosixPath,
	sha256Hex,
	validateBookPath,
	type LineEnding,
} from './utils';

const groupsFor = (settings: Settings) =>
	[
		['lore', settings['files.lore']],
		['chapter', settings['files.chapters']],
		['outline', settings['files.outlines']],
		['summary', settings['files.summaries']],
	] as const;

function isMissingFsError(error: unknown): boolean {
	const code = (error as IosBridgeError | undefined)?.code ?? '';
	return code === 'ENOENT' || code === 'ENOTDIR';
}

function isUnreadableFsError(error: unknown): boolean {
	const code = (error as IosBridgeError | undefined)?.code ?? '';
	return code === 'EACCES' || code === 'EPERM' || code === 'ETIMEDOUT' || code === 'EIO';
}

function isScanSkippableError(error: unknown): boolean {
	const code = (error as IosBridgeError | undefined)?.code ?? '';
	return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM';
}

function visiblePath(relPath: string): boolean {
	return relPath.split('/').every((seg) => !seg.startsWith('.'));
}

function insideSkippedFolder(relPath: string): boolean {
	const parts = relPath.split('/');
	let current = '';
	for (let i = 0; i < parts.length - 1; i++) {
		current = current ? `${current}/${parts[i]}` : parts[i];
		if (skipsFolder(current)) {
			return true;
		}
	}
	return false;
}

function proseFile(relPath: string): boolean {
	return visiblePath(relPath) && !insideSkippedFolder(relPath) && /\.(md|txt)$/.test(relPath);
}

export function isMobileBookInTargetICloud(bookRoot: string, icloudContainerPath: string): boolean {
	const norm = normalizePosixPath(bookRoot);
	return Boolean(icloudContainerPath && isUnderPath(norm, icloudContainerPath));
}

export function isMobileBookInICloud(bookRoot: string, icloudContainerPath: string): boolean {
	const norm = normalizePosixPath(bookRoot);
	if (isMobileBookInTargetICloud(norm, icloudContainerPath)) {
		return true;
	}
	return norm.includes('/Mobile Documents/');
}

export async function readBridgeBytes(bridge: IosNativeBridge, fullPath: string): Promise<Uint8Array | undefined> {
	try {
		const res = await bridge.fsReadFile(fullPath);
		if (!res.exists || res.base64 === undefined) {
			return undefined;
		}
		return base64ToBytes(res.base64);
	} catch (error) {
		if (isMissingFsError(error)) {
			return undefined;
		}
		throw error;
	}
}

export async function readBridgeOptional(bridge: IosNativeBridge, fullPath: string): Promise<string | undefined> {
	const bytes = await readBridgeBytes(bridge, fullPath);
	return bytes === undefined ? undefined : bytesToUtf8Strict(bytes);
}

export async function readBridgeDocument(
	bridge: IosNativeBridge,
	fullPath: string,
): Promise<{ text: string; lineEnding: LineEnding } | undefined> {
	const raw = await readBridgeOptional(bridge, fullPath);
	return raw === undefined ? undefined : documentText(raw);
}

async function readBridgeVersionedDocument(
	bridge: IosNativeBridge,
	fullPath: string,
): Promise<{ text: string; lineEnding: LineEnding; hash: string } | undefined> {
	const bytes = await readBridgeBytes(bridge, fullPath);
	if (!bytes) {
		return undefined;
	}
	const raw = bytesToUtf8Strict(bytes);
	return {
		...documentText(raw),
		hash: sha256Hex(bytes),
	};
}

export async function isBridgeConflictCopy(
	bridge: IosNativeBridge,
	root: string,
	relativePath: string,
	inICloud: boolean,
	extensions: readonly string[] = ['.json'],
): Promise<boolean> {
	const candidate = conflictCandidate(relativePath, inICloud, extensions);
	if (candidate === undefined) {
		return false;
	}
	const st = await bridge.fsStat(joinPath(root, candidate));
	return st.exists && st.isFile;
}

export async function readBridgeAuxiliaryOptional(
	bridge: IosNativeBridge,
	root: string,
	relativePath: string,
	inICloud: boolean,
	extensions: readonly string[] = ['.json'],
): Promise<string | undefined> {
	return (await isBridgeConflictCopy(bridge, root, relativePath, inICloud, extensions))
		? undefined
		: readBridgeOptional(bridge, joinPath(root, relativePath));
}

async function safeBridgePath(bridge: IosNativeBridge, root: string, relativePath: string): Promise<string> {
	const clean = validateBookPath(relativePath);
	const normRoot = normalizePosixPath(root);
	if (!clean) {
		return normRoot;
	}
	const parts = clean.split('/').filter(Boolean);
	let current = normRoot;
	for (const part of parts) {
		current = joinPath(current, part);
		const st = await bridge.fsLstat(current);
		if (st.exists && st.isSymbolicLink) {
			throw new Error(zh.renameLink);
		}
	}
	return current;
}

async function createBridgeFileExclusive(bridge: IosNativeBridge, root: string, relativePath: string, content: string): Promise<void> {
	const full = await safeBridgePath(bridge, root, relativePath);
	const parent = dirnamePath(full);
	if (parent) {
		await bridge.fsMkdir(parent, true);
	}
	try {
		await bridge.fsWriteFileAtomic(full, { utf8: content, exclusive: true });
	} catch (error) {
		if ((error as IosBridgeError).code === 'EEXIST') {
			const err = new Error(zh.fileExists) as IosBridgeError;
			err.code = 'EEXIST';
			throw err;
		}
		throw error;
	}
}

async function scanBridgeFiles(bridge: IosNativeBridge, root: string, relative: string): Promise<string[]> {
	const dir = relative ? joinPath(root, relative) : root;
	let entries;
	try {
		entries = await bridge.fsReaddir(dir);
	} catch (error) {
		if (isScanSkippableError(error)) {
			return [];
		}
		throw error;
	}
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink) {
			continue;
		}
		const child = relative ? `${relative}/${entry.name}` : entry.name;
		if (!visiblePath(child)) {
			continue;
		}
		if (entry.isDirectory) {
			if (!skipsFolder(child)) {
				out.push(...(await scanBridgeFiles(bridge, root, child)));
			}
		} else if (entry.isFile && proseFile(child)) {
			out.push(child);
		}
	}
	return out;
}

export async function findMobileStories(bridge: IosNativeBridge, root: string, icloudContainerPath: string): Promise<string[]> {
	const normRoot = normalizePosixPath(root);
	const markers: string[] = [];
	async function visit(relative: string, depth: number): Promise<void> {
		const marker = relative ? `${relative}/${MARKER_FILE}` : MARKER_FILE;
		try {
			const dirFull = relative ? joinPath(normRoot, relative) : normRoot;
			const text = await readBridgeAuxiliaryOptional(bridge, normRoot, marker, isMobileBookInICloud(dirFull, icloudContainerPath));
			if (text !== undefined && parseMarker(text)) {
				markers.push(marker);
			}
		} catch (error) {
			if (!isScanSkippableError(error) && !(error instanceof FileFormatError)) {
				throw error;
			}
		}
		if (depth === SCAN_DEPTH) {
			return;
		}
		let entries;
		try {
			entries = await bridge.fsReaddir(relative ? joinPath(normRoot, relative) : normRoot);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory || entry.isSymbolicLink || entry.name.startsWith('.')) {
				continue;
			}
			if (matchesGlob(`${relative}/${entry.name}/file`, SCAN_EXCLUDE)) {
				continue;
			}
			await visit(relative ? `${relative}/${entry.name}` : entry.name, depth + 1);
		}
	}
	await visit('', 0);
	return storiesFromMarkers(markers)
		.slice(0, 50)
		.map((rel) => (rel ? joinPath(normRoot, rel) : normRoot));
}

export async function readMobileBookTitle(bridge: IosNativeBridge, root: string, icloudContainerPath: string): Promise<string> {
	const norm = normalizePosixPath(root);
	const fallback = basenamePath(norm);
	try {
		const text = await readBridgeAuxiliaryOptional(bridge, norm, MARKER_FILE, isMobileBookInICloud(norm, icloudContainerPath));
		return (text !== undefined ? parseMarker(text)?.title : undefined) ?? fallback;
	} catch {
		return fallback;
	}
}

export async function mobileBookEntries(
	bridge: IosNativeBridge,
	roots: readonly string[],
	icloudContainerPath: string,
): Promise<ListedBook[]> {
	return Promise.all(
		roots.map(async (root) => ({ root: normalizePosixPath(root), name: await readMobileBookTitle(bridge, root, icloudContainerPath) })),
	);
}

export class MobileBookIndex {
	library = new Library(defaults['files.bookNames']);
	private settings: Settings = defaults;
	private referenceVersion = 0;
	private buoyVersion = 0;
	private referenceContents = new Map<string, string | undefined>();
	private unreadableOutlines = new Set<string>();
	private graph?: { key: string; value: OutlineGraph & { unreadable: string[] } };
	private files = new Set<string>();
	private conflicts = new Map<string, string>();
	private contents = new Map<string, string>();
	private wordCounts = new Map<string, number>();
	private lineEndings = new Map<string, LineEnding>();
	private opened = new Set<string>();
	private queue: Promise<void> = Promise.resolve();
	private disposed = false;
	marker?: Marker;
	readonly inICloud: boolean;
	readonly inTargetICloud: boolean;
	readonly root: string;
	private readonly changedListeners = new Set<(book: Book) => void>();
	private readonly fileListeners = new Set<(file: DiskFile) => void>();

	constructor(
		readonly bridge: IosNativeBridge,
		root: string,
		settings: Settings = defaults,
		readonly icloudContainerPath = '',
	) {
		this.root = normalizePosixPath(root);
		this.settings = settings;
		this.inTargetICloud = isMobileBookInTargetICloud(this.root, icloudContainerPath);
		this.inICloud = isMobileBookInICloud(this.root, icloudContainerPath);
		this.library = new Library(settings['files.bookNames']);
	}

	get configuration(): Settings {
		return this.settings;
	}

	private get groups() {
		return groupsFor(this.settings);
	}

	private get roots() {
		return [...new Set(this.groups.flatMap(([, patterns]) => patterns.flatMap(globFolders)))];
	}

	onChanged(listener: (book: Book) => void): () => void {
		this.changedListeners.add(listener);
		return () => {
			this.changedListeners.delete(listener);
		};
	}

	onFileChanged(listener: (file: DiskFile) => void): () => void {
		this.fileListeners.add(listener);
		return () => {
			this.fileListeners.delete(listener);
		};
	}

	private fileChanged(file: DiskFile): void {
		this.fileListeners.forEach((listener) => listener(file));
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation);
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	async load(): Promise<void> {
		try {
			const marker = await readBridgeAuxiliaryOptional(this.bridge, this.root, MARKER_FILE, this.inICloud);
			const metadata = marker !== undefined ? parseMarker(marker) : undefined;
			this.marker = metadata;
			if (metadata?.book && this.library.empty) {
				this.library = new Library([...new Set([metadata.book, ...this.settings['files.bookNames']])]);
			}
		} catch (error) {
			if (!isScanSkippableError(error) && !(error instanceof FileFormatError)) {
				throw error;
			}
		}
		const paths = (await Promise.all(this.roots.map((r) => scanBridgeFiles(this.bridge, this.root, r)))).flat();
		paths.forEach((p) => this.files.add(p));
		this.syncConflicts();
		await Promise.all(paths.map((p) => this.updateFile(p, false)));
		const extraOpened = [...this.opened].filter((p) => !this.files.has(p));
		await Promise.all(extraOpened.map((p) => this.updateFile(p, false)));
	}

	conflictOriginalOf(relPath: string): string | undefined {
		return this.conflicts.get(relPath);
	}

	private conflictList(): ConflictCopy[] {
		const outlines = new Set(this.library.outlines().files.map((f) => f.path));
		const rank = (orig: string) => (this.library.isChapter(orig) ? 0 : outlines.has(orig) ? 1 : this.library.entry(orig) ? 2 : 3);
		return [...this.conflicts.entries()]
			.map(([path, original]) => ({ path, original }))
			.sort((a, b) => rank(a.original) - rank(b.original) || comparePaths(a.path, b.path));
	}

	get title(): string {
		return this.marker?.title ?? basenamePath(this.root);
	}

	get book(): Book {
		return {
			root: this.root,
			name: this.title,
			inICloud: this.inICloud,
			inTargetICloud: this.inTargetICloud,
			tree: this.library.tree(),
			conflicts: this.conflictList(),
			referenceVersion: this.referenceVersion,
			buoyVersion: this.buoyVersion,
		};
	}

	followRenames(renames: Rename[]): void {
		this.opened = new Set([...this.opened].map((p) => movedPath(p, renames)));
	}

	untrackRemoved(paths: readonly string[]): void {
		this.opened = new Set([...this.opened].filter((p) => !paths.some((removed) => p === removed || p.startsWith(`${removed}/`))));
	}

	async setTitle(title: string): Promise<void> {
		const clean = title.trim();
		if (!clean) {
			throw new Error(zh.invalidName);
		}
		await this.enqueue(async () => {
			const full = await safeBridgePath(this.bridge, this.root, MARKER_FILE);
			const before = await readBridgeOptional(this.bridge, full);
			let after: string;
			if (before === undefined) {
				after = serializeMarker({ ...markerOf(mobileBookNames(this)), title: clean });
			} else {
				const updated = setMarkerTitle(before, clean);
				if (updated === undefined) {
					throw new Error(zh.invalidMarker);
				}
				after = updated;
			}
			await this.bridge.fsMkdir(dirnamePath(full), true);
			await this.bridge.fsWriteFileAtomic(full, { utf8: after });
			this.marker = parseMarker(after);
			this.notify();
		});
	}

	totalChapterWords(): number {
		let sum = 0;
		for (const p of this.library.chapterList()) {
			sum += this.wordCounts.get(p) ?? 0;
		}
		return sum;
	}

	chapterWordCounts(): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const p of this.library.chapterList()) {
			counts[p] = this.wordCounts.get(p) ?? 0;
		}
		return counts;
	}

	async proseFiles(): Promise<string[]> {
		const paths = await scanBridgeFiles(this.bridge, this.root, '');
		return paths.filter((p) => !this.conflicts.has(p));
	}

	async readText(relPath: string): Promise<string> {
		validateBookPath(relPath);
		return (await readBridgeDocument(this.bridge, joinPath(this.root, relPath)))?.text ?? '';
	}

	async read(relPath: string): Promise<DiskFile> {
		validateBookPath(relPath);
		const content = await readBridgeDocument(this.bridge, joinPath(this.root, relPath));
		if (!content) {
			return { path: relPath, text: '', missing: true };
		}
		this.opened.add(relPath);
		this.lineEndings.set(relPath, content.lineEnding);
		this.contents.set(relPath, content.text);
		this.wordCounts.set(relPath, countWords(content.text));
		return { path: relPath, text: content.text };
	}

	save(relPath: string, text: string, base: string, force = false): Promise<SaveResult> {
		validateBookPath(relPath);
		return this.enqueue(async () => {
			const full = force ? await safeBridgePath(this.bridge, this.root, relPath) : joinPath(this.root, relPath);
			const disk = await readBridgeVersionedDocument(this.bridge, full);
			if (!disk && !force) {
				return { saved: false, disk: '', missing: true };
			}
			if (disk && !force && disk.text !== base) {
				return { saved: false, disk: disk.text };
			}
			const safeFull = !disk ? await safeBridgePath(this.bridge, this.root, relPath) : full;
			if (!disk) {
				await this.bridge.fsMkdir(dirnamePath(safeFull), true);
			}
			const ending = disk?.lineEnding ?? this.lineEndings.get(relPath) ?? '\n';
			try {
				await this.bridge.fsWriteFileAtomic(safeFull, {
					utf8: text.replaceAll('\n', ending),
					...(!force && disk ? { expectedSha256: disk.hash } : {}),
				});
			} catch (error) {
				if (!force && (error as IosBridgeError).code === 'ECONFLICT') {
					const latest = await readBridgeDocument(this.bridge, safeFull);
					return latest ? { saved: false, disk: latest.text } : { saved: false, disk: '', missing: true };
				}
				throw error;
			}
			this.opened.add(relPath);
			this.lineEndings.set(relPath, ending);
			this.contents.set(relPath, text);
			this.wordCounts.set(relPath, countWords(text));
			this.add(relPath, text);
			this.notify();
			return { saved: true };
		});
	}

	private indexFile(relPath: string, text?: string): void {
		for (const [kind, patterns] of this.groups) {
			for (const pattern of patterns) {
				if (!matchesGlob(relPath, pattern)) {
					continue;
				}
				if (
					(kind === 'lore' || kind === 'outline') &&
					(!this.referenceContents.has(relPath) || this.referenceContents.get(relPath) !== text)
				) {
					this.referenceContents.set(relPath, text);
					this.referenceVersion++;
				}
				if (kind === 'lore') {
					if (text !== undefined) {
						this.library.setLore(relPath, text);
					}
				} else {
					this.library.addFile(kind as FileKind, relPath, globRootDepth(pattern));
				}
			}
		}
	}

	private unindexFile(relPath: string): void {
		if (this.referenceContents.delete(relPath)) {
			this.referenceVersion++;
		}
		this.library.deleteLore(relPath);
		for (const kind of ['chapter', 'outline', 'summary'] as const) {
			this.library.deleteFile(kind, relPath);
		}
	}

	private syncConflicts(): void {
		const next = new Map(findConflictCopies(this.files, this.inICloud).map((item) => [item.path, item.original]));
		for (const previous of [...this.conflicts.keys()]) {
			if (!next.has(previous)) {
				this.conflicts.delete(previous);
				if (this.files.has(previous)) {
					this.indexFile(previous, this.contents.get(previous));
				}
			}
		}
		for (const [copy, original] of next) {
			if (!this.conflicts.has(copy)) {
				this.unindexFile(copy);
			}
			this.conflicts.set(copy, original);
		}
	}

	private add(relPath: string, text?: string): void {
		const added = !this.files.has(relPath);
		this.files.add(relPath);
		if (added) {
			this.syncConflicts();
		}
		if (!this.conflicts.has(relPath)) {
			this.indexFile(relPath, text);
		}
	}

	private remove(relPath: string): void {
		this.files.delete(relPath);
		this.unindexFile(relPath);
		this.contents.delete(relPath);
		this.wordCounts.delete(relPath);
		this.syncConflicts();
	}

	private async updateFile(relPath: string, notify: boolean): Promise<void> {
		let content;
		try {
			content = await readBridgeDocument(this.bridge, joinPath(this.root, relPath));
		} catch (error) {
			if (error instanceof FileFormatError || isUnreadableFsError(error)) {
				this.library.deleteLore(relPath);
				this.contents.delete(relPath);
				this.wordCounts.delete(relPath);
				this.add(relPath);
				if (notify && this.opened.has(relPath)) {
					this.fileChanged({ path: relPath, text: '', error: String(error) });
				}
				return;
			}
			throw error;
		}
		if (this.disposed) {
			return;
		}
		const previous = this.contents.get(relPath);
		const hadFile = this.files.has(relPath) || this.contents.has(relPath);
		const tracked = hadFile || this.opened.has(relPath);
		if (!content) {
			this.remove(relPath);
			if (notify && hadFile) {
				this.fileChanged({ path: relPath, text: '', missing: true });
			}
			return;
		}
		this.lineEndings.set(relPath, content.lineEnding);
		this.contents.set(relPath, content.text);
		this.wordCounts.set(relPath, countWords(content.text));
		this.add(relPath, content.text);
		if (notify && tracked && previous !== content.text) {
			this.fileChanged({ path: relPath, text: content.text });
		}
	}

	private async refreshPath(relPath: string): Promise<void> {
		const st = await this.bridge.fsStat(joinPath(this.root, relPath));
		if (st.exists && st.isDirectory) {
			const paths = await scanBridgeFiles(this.bridge, this.root, relPath);
			const existing = new Set(paths);
			for (const prior of [...this.files]) {
				if (prior.startsWith(`${relPath}/`) && !existing.has(prior)) {
					await this.updateFile(prior, true);
				}
			}
			for (const file of paths) {
				await this.updateFile(file, true);
			}
		} else if (proseFile(relPath) && (!st.exists || st.isFile)) {
			await this.updateFile(relPath, true);
		} else {
			const known = new Set([...this.files, ...this.opened]);
			for (const file of known) {
				if (file.startsWith(`${relPath}/`)) {
					await this.updateFile(file, true);
				}
			}
		}
	}

	notify(): void {
		if (!this.disposed) {
			this.changedListeners.forEach((listener) => listener(this.book));
		}
	}

	async outlineSource(relPath: string): Promise<{ path: string; content: string } | undefined> {
		try {
			const content = await readBridgeDocument(this.bridge, joinPath(this.root, relPath));
			this.unreadableOutlines.delete(relPath);
			return content && { path: relPath, content: content.text };
		} catch (error) {
			if (error instanceof FileFormatError || isMissingFsError(error) || isUnreadableFsError(error)) {
				if (isMissingFsError(error)) {
					this.unreadableOutlines.delete(relPath);
				} else {
					this.unreadableOutlines.add(relPath);
				}
				return undefined;
			}
			throw error;
		}
	}

	async outline(): Promise<OutlineGraph & { unreadable: string[] }> {
		const { files, book } = this.library.outlines();
		const sources = await Promise.all(
			files.map(async (file) => {
				const source = await this.outlineSource(file.path);
				return source && { ...file, content: source.content };
			}),
		);
		const unreadable = files.filter((file) => this.unreadableOutlines.has(file.path)).map((file) => file.path);
		const key = JSON.stringify([sources, book, unreadable]);
		if (this.graph?.key !== key) {
			this.graph = {
				key,
				value: {
					...buildOutline(
						sources.filter((file) => file !== undefined),
						{ file: book.outline, name: book.name },
					),
					unreadable,
				},
			};
		}
		return this.graph.value;
	}

	async refresh(relPath: string): Promise<void> {
		await this.enqueue(() => this.updateFile(relPath, true));
		this.notify();
	}

	async refreshAll(): Promise<void> {
		await this.enqueue(async () => {
			const marker = await readBridgeAuxiliaryOptional(this.bridge, this.root, MARKER_FILE, this.inICloud).catch(() => undefined);
			this.marker = marker !== undefined ? parseMarker(marker) : undefined;
			const found = new Set((await Promise.all(this.roots.map((r) => scanBridgeFiles(this.bridge, this.root, r)))).flat());
			const prior = new Set([...this.files, ...this.opened]);
			for (const p of prior) {
				if (!found.has(p)) {
					await this.updateFile(p, true);
				}
			}
			for (const p of found) {
				await this.updateFile(p, true);
			}
			this.buoyVersion++;
			this.notify();
		});
	}

	async refreshPaths(paths: readonly string[]): Promise<void> {
		if (!paths.length || this.disposed) {
			return;
		}
		await this.enqueue(async () => {
			for (const relPath of paths) {
				if (this.disposed) {
					return;
				}
				try {
					if (relPath === MARKER_FILE) {
						try {
							const marker = await readBridgeAuxiliaryOptional(this.bridge, this.root, MARKER_FILE, this.inICloud);
							this.marker = marker !== undefined ? parseMarker(marker) : undefined;
						} catch {
							// Ignore unreadable external edits to marker.
						}
					} else if (relPath.startsWith('.novel-helper/buoys/')) {
						this.buoyVersion++;
					} else if (visiblePath(relPath) && !insideSkippedFolder(relPath) && !skipsFolder(relPath)) {
						await this.refreshPath(relPath);
					}
				} catch (error) {
					console.error(`Failed to refresh book path ${relPath}:`, error);
				}
			}
			this.notify();
		});
	}

	create(relPath: string, content: string, options?: { ignoreExisting?: boolean }): Promise<boolean> {
		validateBookPath(relPath);
		return this.enqueue(async () => {
			const st = await this.bridge.fsLstat(joinPath(this.root, relPath));
			if (options?.ignoreExisting && st.exists) {
				return false;
			}
			try {
				await createBridgeFileExclusive(this.bridge, this.root, relPath, content);
			} catch (error) {
				if (options?.ignoreExisting && (error as IosBridgeError).code === 'EEXIST') {
					return false;
				}
				throw error;
			}
			await this.updateFile(relPath, true);
			this.notify();
			return true;
		});
	}

	mutate(relPath: string, change: (raw: string | undefined) => string | undefined): Promise<void> {
		validateBookPath(relPath);
		return this.enqueue(async () => {
			const full = await safeBridgePath(this.bridge, this.root, relPath);
			const before = await readBridgeOptional(this.bridge, full);
			const after = change(before);
			if (after === undefined) {
				return;
			}
			await this.bridge.fsMkdir(dirnamePath(full), true);
			await this.bridge.fsWriteFileAtomic(full, { utf8: after });
			await this.updateFile(relPath, true);
			this.notify();
		});
	}

	async reconfigure(settings: Settings): Promise<void> {
		await this.exclusive(async () => {
			this.settings = settings;
		});
	}

	exclusive<T>(operation: () => Promise<T>): Promise<T> {
		return this.enqueue(async () => {
			try {
				return await operation();
			} finally {
				this.library = new Library(this.settings['files.bookNames']);
				this.files.clear();
				this.conflicts.clear();
				this.contents.clear();
				this.wordCounts.clear();
				this.lineEndings.clear();
				this.referenceContents.clear();
				this.referenceVersion++;
				this.buoyVersion++;
				this.graph = undefined;
				await this.load();
				this.notify();
			}
		});
	}

	dispose(): void {
		this.disposed = true;
		this.changedListeners.clear();
		this.fileListeners.clear();
	}
}

const folderKeys = { chapter: 'chapters', outline: 'outlines', summary: 'summaries' } as const;

export function mobileBookFolder(index: MobileBookIndex, kind: FileKind): string {
	const key = folderKeys[kind];
	return index.library.roots(kind)[0] ?? index.marker?.folders?.[key] ?? index.configuration[`files.${key}`].flatMap(globFolders)[0];
}

export function mobileBookNames(index: MobileBookIndex): StoryNames {
	const chapters = mobileBookFolder(index, 'chapter');
	const outlines = mobileBookFolder(index, 'outline');
	const knownLore = index.configuration['files.lore'].flatMap(globFolders);
	const usedLore = knownLore.filter((folder) => index.library.entries().some((entry) => entry.id.startsWith(`${folder}/`)));
	const lore = usedLore.length ? usedLore : index.marker?.folders?.lore?.length ? index.marker.folders.lore : knownLore.slice(0, 1);
	return {
		language: index.marker?.language ?? namesLanguageOf([chapters, outlines, ...lore].join('')),
		chapters,
		outlines,
		summaries: mobileBookFolder(index, 'summary'),
		lore,
		book: index.book.tree.name,
	};
}

export async function mobileInitialization(bridge: IosNativeBridge, root: string, language: NamesLanguage, settings: Settings) {
	const names = storyNames(
		{
			chapters: settings['files.chapters'].flatMap(globFolders),
			outlines: settings['files.outlines'].flatMap(globFolders),
			summaries: settings['files.summaries'].flatMap(globFolders),
			lore: settings['files.lore'].flatMap(globFolders),
		},
		settings['files.bookNames'],
		language,
	);
	const items = scaffold(names, translateReport);
	const present = await Promise.all(
		items.map(async (item) => (await bridge.fsLstat(await safeBridgePath(bridge, root, item.path))).exists),
	);
	return { names, items: items.filter((_, i) => !present[i]) };
}

export async function mobileInitialize(
	bridge: IosNativeBridge,
	root: string,
	language: NamesLanguage,
	selected: string[],
	settings: Settings,
): Promise<void> {
	const normRoot = normalizePosixPath(root);
	const { names, items } = await mobileInitialization(bridge, normRoot, language, settings);
	for (const item of items.filter((entry) => selected.includes(entry.path))) {
		if (item.content === undefined) {
			await bridge.fsMkdir(await safeBridgePath(bridge, normRoot, item.path), true);
		} else {
			await createBridgeFileExclusive(bridge, normRoot, item.path, item.content);
		}
	}
	const markerFull = joinPath(normRoot, MARKER_FILE);
	if (!(await bridge.fsLstat(markerFull)).exists) {
		await createBridgeFileExclusive(bridge, normRoot, MARKER_FILE, serializeMarker(markerOf(names)));
	}
}

export async function mobilePrepareOpen(
	bridge: IosNativeBridge,
	root: string,
	settings: Settings,
	icloudContainerPath: string,
	selected = false,
): Promise<{ root: string; index?: MobileBookIndex; roots?: string[]; initialize?: boolean }> {
	const normRoot = normalizePosixPath(root);
	const index = new MobileBookIndex(bridge, normRoot, settings, icloudContainerPath);
	await index.load();
	if (index.marker) {
		return { root: normRoot, index };
	}
	if ((await bridge.fsLstat(joinPath(normRoot, MARKER_FILE))).exists) {
		index.dispose();
		throw new Error(zh.invalidMarker);
	}
	const roots = await findMobileStories(bridge, normRoot, icloudContainerPath);
	if (roots.length && !selected) {
		const choices = index.library.empty ? roots : [normRoot, ...roots];
		index.dispose();
		return { root: normRoot, roots: choices };
	}
	if (!index.library.empty) {
		const marker = markerOf(mobileBookNames(index));
		await createBridgeFileExclusive(bridge, normRoot, MARKER_FILE, serializeMarker(marker));
		index.marker = marker;
		return { root: normRoot, index };
	}
	index.dispose();
	return roots.length ? { root: normRoot, roots } : { root: normRoot, initialize: true };
}

export function findNode(tree: BookNode, nodePath: string): BookNode | undefined {
	return tree.path === nodePath ? tree : tree.children.map((child) => findNode(child, nodePath)).find(Boolean);
}

function parentOf(tree: BookNode, nodePath: string): BookNode | undefined {
	return tree.children.some((child) => child.path === nodePath)
		? tree
		: tree.children.map((child) => parentOf(child, nodePath)).find(Boolean);
}

function lastLevel(node: BookNode): BookNode {
	const last = node.children.at(-1);
	return last && last.kind !== 'chapter' ? lastLevel(last) : node;
}

function targetLevel(tree: BookNode, nodePath?: string): BookNode {
	const node = nodePath === undefined ? undefined : findNode(tree, nodePath);
	return node?.kind === 'chapter' ? parentOf(tree, node.path)! : (node ?? lastLevel(tree));
}

export async function mobileStructureSuggestion(index: MobileBookIndex, action: StructureAction, nodePath?: string) {
	const tree = index.book.tree;
	const first = firstNames(mobileBookNames(index).language);
	if (action === 'rename') {
		const node = findNode(tree, nodePath!);
		if (node) {
			return { name: node.name, chapter: '' };
		}
		if (nodePath && index.library.entry(nodePath)) {
			return { name: stem(nodePath), chapter: '' };
		}
		throw new Error(zh.fileMissing);
	}
	const target = targetLevel(tree, nodePath);
	return {
		name: action === 'chapter' ? suggestChapterName(tree, target, `${first.chapter} `) : suggestLevelName(tree, target, `${first.volume} `),
		chapter: suggestChapterName(tree, { ...target, children: [] }, `${first.chapter} `),
	};
}

export async function mobileCreateStructure(index: MobileBookIndex, input: StructureInput): Promise<string> {
	const target = targetLevel(index.book.tree, input.path);
	if (
		nameProblem(
			input.name,
			target.children.filter((child) => child.kind === (input.action === 'chapter' ? 'chapter' : 'level')).map((child) => child.name),
		) ||
		(input.action === 'level' && nameProblem(input.chapter ?? '', []))
	) {
		throw new Error(zh.invalidName);
	}
	const folder = target.kind === 'book' ? mobileBookFolder(index, 'chapter') : target.path;
	const name = input.name.trim();
	if (input.action === 'chapter') {
		const rel = `${folder}/${name}.md`;
		await createBridgeFileExclusive(index.bridge, index.root, rel, '');
		await index.refresh(rel);
		return rel;
	}
	const full = await safeBridgePath(index.bridge, index.root, `${folder}/${name}`);
	await index.bridge.fsMkdir(dirnamePath(full), true);
	await index.bridge.fsMkdir(full, false);
	const rel = `${folder}/${name}/${input.chapter!.trim()}.md`;
	await createBridgeFileExclusive(index.bridge, index.root, rel, '');
	await index.refresh(rel);
	return rel;
}

async function mobileJsonFiles(bridge: IosNativeBridge, root: string, relDir: string, inICloud: boolean): Promise<string[]> {
	const full = joinPath(root, relDir);
	const st = await bridge.fsLstat(full);
	if (!st.exists) {
		return [];
	}
	await safeBridgePath(bridge, root, relDir);
	const entries = await bridge.fsReaddir(full);
	const siblings = new Set(entries.filter((entry) => entry.isFile).map((entry) => `${relDir}/${entry.name}`));
	const out: string[] = [];
	for (const entry of entries) {
		const file = `${relDir}/${entry.name}`;
		await safeBridgePath(bridge, root, file);
		if (entry.isDirectory) {
			out.push(...(await mobileJsonFiles(bridge, root, file, inICloud)));
		} else if (entry.isFile && entry.name.endsWith('.json') && !conflictOriginal(file, siblings, inICloud, ['.json'])) {
			out.push(file);
		}
	}
	return out;
}

export async function mobileRenamePlan(index: MobileBookIndex, relPath: string, name: string): Promise<Rename[]> {
	const node = findNode(index.book.tree, relPath);
	if (!node) {
		const loreEntry = index.library.entry(relPath);
		if (!loreEntry || nameProblem(name, [])) {
			throw new Error(zh.invalidName);
		}
		const clean = name.trim();
		const oldStem = stem(relPath);
		if (clean === oldStem) {
			return [];
		}
		if (clean.toLowerCase() === oldStem.toLowerCase()) {
			throw new Error(zh.renameCase);
		}
		const slash = relPath.lastIndexOf('/') + 1;
		const to = relPath.slice(0, slash) + clean + relPath.slice(slash + oldStem.length);
		const srcFull = await safeBridgePath(index.bridge, index.root, relPath);
		const dstFull = await safeBridgePath(index.bridge, index.root, to);
		if (!(await index.bridge.fsLstat(srcFull)).exists) {
			throw new Error(`${zh.fileMissing}: ${relPath}`);
		}
		if ((await index.bridge.fsLstat(dstFull)).exists) {
			throw new Error(`${zh.fileExists}: ${to}`);
		}
		return [{ from: relPath, to }];
	}
	if (node.kind === 'book' || nameProblem(name, [])) {
		throw new Error(zh.invalidName);
	}
	const clean = name.trim();
	if (clean === node.name) {
		return [];
	}
	if (clean.toLowerCase() === node.name.toLowerCase()) {
		throw new Error(zh.renameCase);
	}
	const plan = index.library.renames(node, clean);
	if (plan.blocked) {
		throw new Error(`${zh.renameShared}: ${plan.blocked.path}`);
	}
	const renames = [...plan.renames];
	const buoyFrom = `${BUOY_FOLDER}/${node.path}${node.kind === 'chapter' ? '.json' : ''}`;
	if ((await index.bridge.fsLstat(joinPath(index.root, buoyFrom))).exists) {
		renames.push({ from: buoyFrom, to: `${BUOY_FOLDER}/${movedPath(node.path, renames)}${node.kind === 'chapter' ? '.json' : ''}` });
	}
	const files: Rename[] = [];
	const directories: Rename[] = [];
	for (const move of renames) {
		const srcFull = await safeBridgePath(index.bridge, index.root, move.from);
		const dstFull = await safeBridgePath(index.bridge, index.root, move.to);
		const srcInfo = await index.bridge.fsLstat(srcFull);
		if (!srcInfo.exists) {
			throw new Error(`${zh.fileMissing}: ${move.from}`);
		}
		if ((await index.bridge.fsLstat(dstFull)).exists) {
			throw new Error(`${zh.fileExists}: ${move.to}`);
		}
		(srcInfo.isDirectory ? directories : files).push(move);
	}
	return [...files, ...directories];
}

export async function mobileRenameBook(index: MobileBookIndex, plan: Rename[]): Promise<RenameResult> {
	const records: { path: string; file: BuoyFile }[] = [];
	if (plan.length) {
		for (const p of await mobileJsonFiles(index.bridge, index.root, BUOY_FOLDER, index.inICloud)) {
			const raw = (await readBridgeOptional(index.bridge, joinPath(index.root, p)))!;
			const chapter = p.slice(BUOY_FOLDER.length + 1, -'.json'.length);
			const text = hasOpenMarks(raw) ? await index.readText(chapter) : '';
			const file = parseBuoyFile(raw, (state) => markAt(text, text.length - frontmatterLength(text), state, 'assistant', new Date()));
			if (!file) {
				throw new Error(`${zh.renameBuoy}: ${p}`);
			}
			records.push({ path: p, file });
		}
	}
	const completed: Rename[] = [];
	const written: string[] = [];
	const failures: string[] = [];
	try {
		for (const move of plan) {
			const from = joinPath(index.root, move.from);
			const to = joinPath(index.root, move.to);
			await index.bridge.fsMkdir(dirnamePath(to), true);
			await index.bridge.fsRenameExclusive(from, to);
			completed.push(move);
		}
	} catch (error) {
		failures.push(errorMessage(error));
	}
	index.followRenames(completed);
	const writes = completed.length
		? records.flatMap(({ path: buoyFilePath, file }) => {
				const target = movedPath(buoyFilePath, completed);
				const after = {
					...file,
					chapter: movedPath(file.chapter, completed),
					marks: file.marks.map((mark) => ({ ...mark, state: renameState(mark.state, completed) })),
				};
				return serializeBuoyFile(after) === serializeBuoyFile(file) ? [] : [{ path: target, text: serializeBuoyFile(after) }];
			})
		: [];
	try {
		for (const write of writes) {
			const full = joinPath(index.root, write.path);
			await index.bridge.fsMkdir(dirnamePath(full), true);
			await index.bridge.fsWriteFileAtomic(full, { utf8: write.text });
			written.push(write.path);
		}
	} catch (error) {
		failures.push(errorMessage(error));
	}
	return {
		renames: completed,
		...(failures.length
			? {
					error: zh.renamePartial(
						completed,
						plan.slice(completed.length),
						written,
						writes.slice(written.length).map((w) => w.path),
						undefined,
						failures.join('\n'),
					),
				}
			: {}),
	};
}

function sublevelUnitOf(node: BookNode): string {
	const childLevels = node.children.filter((child) => child.kind === 'level');
	const units = [
		...new Set(
			childLevels
				.map((child) => /^第?[零一二三四五六七八九十百千万\d]+\s*([部卷幕篇辑集])/u.exec(child.name)?.[1])
				.filter((unit): unit is string => Boolean(unit)),
		),
	];
	return units.length === 1 ? units[0] : '幕';
}

function descendants(node: BookNode): { levels: BookNode[]; chapters: BookNode[] } {
	const levels: BookNode[] = [];
	const chapters: BookNode[] = [];
	const visit = (item: BookNode) => {
		for (const child of item.children) {
			if (child.kind === 'level') {
				levels.push(child);
				visit(child);
			} else if (child.kind === 'chapter') {
				chapters.push(child);
			}
		}
	};
	if (node.kind === 'chapter') {
		chapters.push(node);
	} else {
		visit(node);
	}
	return { levels, chapters };
}

async function listBridgeTree(bridge: IosNativeBridge, root: string, rel: string): Promise<string[]> {
	await safeBridgePath(bridge, root, rel);
	const full = joinPath(root, rel);
	const st = await bridge.fsLstat(full);
	if (!st.exists) {
		return [];
	}
	if (!st.isDirectory) {
		return [rel];
	}
	const entries = (await bridge.fsReaddir(full)).map((e) => e.name).sort(comparePaths);
	const nested = await Promise.all(entries.map((name) => listBridgeTree(bridge, root, `${rel}/${name}`)));
	return [rel, ...nested.flat()];
}

async function countBridgeWords(bridge: IosNativeBridge, root: string, rel: string): Promise<number> {
	try {
		const text = await readBridgeOptional(bridge, joinPath(root, rel));
		return text ? Array.from(text.replace(/\s/gu, '')).length : 0;
	} catch (error) {
		if (error instanceof FileFormatError) {
			return 0;
		}
		throw error;
	}
}

function samePathSet(a: readonly string[], b: readonly string[]): boolean {
	const setA = new Set(a);
	const setB = new Set(b);
	return setA.size === setB.size && [...setA].every((item) => setB.has(item));
}

async function resolveTrashFrom(index: MobileBookIndex, target: TrashTarget): Promise<TrashPreview> {
	const rel = validateBookPath(target.path);
	if (target.kind === 'lore') {
		const entry = index.library.entry(rel);
		if (!entry) {
			throw new Error(zh.fileMissing);
		}
		const targets = [rel];
		const scope = await listBridgeTree(index.bridge, index.root, rel);
		if (!scope.length) {
			throw new Error(zh.fileMissing);
		}
		const words = await countBridgeWords(index.bridge, index.root, rel);
		return {
			kind: 'lore',
			name: entry.name,
			path: rel,
			targets,
			scope,
			sublevels: 0,
			sublevelUnit: '幕',
			chapters: 0,
			words,
			outlines: 0,
			summaries: 0,
			hasBuoys: false,
		};
	}
	const node = findNode(index.book.tree, rel);
	if (!node || node.kind === 'book') {
		throw new Error(zh.fileMissing);
	}
	const { targets: libTargets, outlines, summaries } = index.library.trashTargets(node);
	const buoyTarget = `${BUOY_FOLDER}/${node.path}${node.kind === 'chapter' ? '.json' : ''}`;
	let buoyExists = (await index.bridge.fsLstat(joinPath(index.root, buoyTarget))).exists;
	let hasBuoys = false;
	if (buoyExists) {
		if (node.kind === 'chapter') {
			if (await isBridgeConflictCopy(index.bridge, index.root, buoyTarget, index.inICloud)) {
				buoyExists = false;
			} else {
				hasBuoys = true;
			}
		} else {
			hasBuoys = (await mobileJsonFiles(index.bridge, index.root, buoyTarget, index.inICloud)).length > 0;
		}
	}
	const targets = buoyExists ? [...libTargets, buoyTarget] : [...libTargets];
	const scope = (await Promise.all(targets.map((item) => listBridgeTree(index.bridge, index.root, item)))).flat();
	const { levels, chapters } = descendants(node);
	const words = (await Promise.all(chapters.map((ch) => countBridgeWords(index.bridge, index.root, ch.path)))).reduce(
		(sum, n) => sum + n,
		0,
	);
	return {
		kind: node.kind,
		name: node.name,
		path: node.path,
		targets,
		scope,
		sublevels: levels.length,
		sublevelUnit: sublevelUnitOf(node),
		chapters: chapters.length,
		words,
		outlines: outlines.length,
		summaries: summaries.length,
		hasBuoys,
	};
}

async function freshSnapshotIndex(index: MobileBookIndex): Promise<MobileBookIndex> {
	const fresh = new MobileBookIndex(index.bridge, index.root, index.configuration, index.icloudContainerPath);
	await fresh.load();
	return fresh;
}

export async function mobileTrashPlan(index: MobileBookIndex, target: TrashTarget): Promise<TrashPreview> {
	return resolveTrashFrom(await freshSnapshotIndex(index), target);
}

export async function mobileExecuteTrash(index: MobileBookIndex, plan: TrashPreview): Promise<TrashResult> {
	const fresh = await freshSnapshotIndex(index);
	if (fresh.book.conflicts.length) {
		throw new Error(zh.assistantSaveFailed);
	}
	const target: TrashTarget = { kind: plan.kind === 'lore' ? 'lore' : 'structure', path: plan.path };
	let current: TrashPreview;
	try {
		current = await resolveTrashFrom(fresh, target);
	} catch (error) {
		if (error instanceof Error && error.message === zh.fileMissing) {
			throw new Error(zh.trashChanged);
		}
		throw error;
	}
	if (!samePathSet(current.targets, plan.targets) || !samePathSet(current.scope, plan.scope)) {
		throw new Error(zh.trashChanged);
	}
	const trashed: string[] = [];
	let failure: string | undefined;
	for (const item of plan.targets) {
		try {
			await index.bridge.fsTrash(joinPath(index.root, item));
			trashed.push(item);
		} catch (error) {
			failure = errorMessage(error);
			break;
		}
	}
	index.untrackRemoved(trashed);
	if (failure !== undefined) {
		return {
			trashed,
			error: zh.trashPartial(trashed, plan.targets.slice(trashed.length), failure),
		};
	}
	return { trashed };
}

export async function mobileReferenceData(index: MobileBookIndex): Promise<ReferenceData> {
	const graph = await index.outline();
	return {
		entries: index.library.entries(),
		outlines: index.library.outlines().files.map((file) => file.path),
		nodes: [...graph.nodes.values()].map((node) => ({
			id: node.id,
			title: node.title,
			kind: node.kind,
			file: node.file,
			line: node.line,
			text: node.text,
			children: node.children.map((child) => child.id),
			links: node.links.map((link) => ({ raw: link.raw, target: link.target?.id, problem: link.problem })),
			next: waysFrom(graph, firstLeaf(node)).next?.id,
		})),
	};
}

export async function mobileSetLoreField(
	index: MobileBookIndex,
	relPath: string,
	field: 'always' | 'aliases' | 'type',
	value: FieldValue,
): Promise<void> {
	validateBookPath(relPath);
	if (!index.library.entry(relPath)) {
		throw new Error(zh.fileMissing);
	}
	await index.mutate(relPath, (raw) => {
		if (raw === undefined) {
			throw new Error(zh.fileMissing);
		}
		if (documentText(raw).lineEnding === '\r') {
			throw new Error(zh.invalidLore);
		}
		try {
			return setField(raw, field, value);
		} catch (error) {
			if (error instanceof FrontmatterError) {
				throw new Error(zh.invalidLore);
			}
			throw error;
		}
	});
}

export async function mobileCreateLore(index: MobileBookIndex, name: string, type: string): Promise<string> {
	const plan = planNewLore(name, type, index.library.entries(), index.configuration['files.lore']);
	if (!plan.valid) {
		throw new Error(zh.invalidName);
	}
	const cleanName = name.trim();
	const cleanType = type.trim();
	const rel = validateBookPath(plan.path);
	let content = builtinTemplate(cleanType, translateReport);
	for (const template of templateNames(cleanType)) {
		const raw = await readBridgeOptional(index.bridge, joinPath(index.root, '.novel-helper/templates', `${template}.md`));
		if (raw !== undefined) {
			try {
				content = fillTemplate(raw, rel, cleanName, cleanType);
			} catch {
				throw new Error(zh.invalidTemplate);
			}
			break;
		}
	}
	try {
		await index.create(rel, content);
	} catch (error) {
		if ((error as IosBridgeError).code === 'EEXIST') {
			throw new Error(zh.fileExists);
		}
		throw error;
	}
	return rel;
}

export async function mobileOpenCompanion(index: MobileBookIndex, nodePath: string, kind: 'outline' | 'summary'): Promise<string> {
	validateBookPath(nodePath);
	const node = findNode(index.book.tree, nodePath)!;
	const root = mobileBookFolder(index, kind);
	const rel = validateBookPath(node[kind] ?? [root, ...node.dirs, `${node.name}.md`].join('/'));
	await index.create(rel, '', { ignoreExisting: true });
	return rel;
}

export async function mobileQuickItems(index: MobileBookIndex): Promise<QuickItem[]> {
	const data = await mobileReferenceData(index);
	const chapters: QuickItem[] = index.library
		.chapterList()
		.map((p) => ({ id: `chapter:${p}`, path: p, title: stem(p), aliases: [], kind: 'chapter' }));
	const lore: QuickItem[] = data.entries.map((entry) => ({
		id: `lore:${entry.id}`,
		path: entry.id,
		title: entry.name,
		aliases: entry.aliases,
		kind: 'lore',
	}));
	const outline: QuickItem[] = data.nodes
		.filter((node) => node.file)
		.map((node) => ({ id: `outline:${node.id}`, path: node.file!, title: node.title, aliases: [], kind: 'outline', line: node.line }));
	const known = new Set([...chapters, ...lore, ...outline].map((item) => item.path));
	const others: QuickItem[] = (await index.proseFiles())
		.filter((p) => !known.has(p))
		.map((p) => ({ id: `file:${p}`, path: p, title: stem(p), aliases: [], kind: 'file' }));
	return [...chapters, ...lore, ...outline, ...others];
}

function foldLower(text: string) {
	let folded = '';
	const starts: number[] = [];
	const ends: number[] = [];
	let offset = 0;
	for (const character of text) {
		const part = character.toLowerCase();
		folded += part;
		for (let i = 0; i < part.length; i++) {
			starts.push(offset);
			ends.push(offset + character.length);
		}
		offset += character.length;
	}
	return { folded, starts, ends };
}

export async function mobileSearchBook(index: MobileBookIndex, query: string): Promise<SearchResult> {
	const result: SearchResult = { total: 0, groups: [], skipped: [] };
	if (!query) {
		return result;
	}
	const needle = foldLower(query).folded;
	const paths = (await index.proseFiles()).sort(comparePaths);
	let shown = 0;
	for (const relPath of paths) {
		let doc;
		try {
			doc = await readBridgeDocument(index.bridge, joinPath(index.root, relPath));
		} catch (error) {
			result.skipped.push({ path: relPath, reason: errorMessage(error) });
			continue;
		}
		if (!doc) {
			continue;
		}
		const matches = [];
		let offset = 0;
		for (const [line, text] of doc.text.split('\n').entries()) {
			const { folded, starts, ends } = foldLower(text);
			for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + needle.length)) {
				const column = starts[at];
				result.total++;
				if (shown < 200) {
					matches.push({ line, column, offset: offset + column, length: ends[at + needle.length - 1] - column, text });
					shown++;
				}
			}
			offset += text.length + 1;
		}
		if (matches.length) {
			result.groups.push({ path: relPath, matches });
		}
	}
	return result;
}

export async function mobileReadConflictDiff(book: MobileBookIndex, rawPath: string): Promise<ConflictDiff> {
	const copy = validateBookPath(rawPath);
	const original = book.conflictOriginalOf(copy);
	if (!original) {
		throw new Error(zh.fileMissing);
	}
	const [origFull, copyFull] = await Promise.all([
		safeBridgePath(book.bridge, book.root, original),
		safeBridgePath(book.bridge, book.root, copy),
	]);
	const [before, after] = await Promise.all([
		readBridgeVersionedDocument(book.bridge, origFull),
		readBridgeVersionedDocument(book.bridge, copyFull),
	]);
	if (!before || !after) {
		throw new Error(zh.fileMissing);
	}
	return {
		path: copy,
		original,
		before: before.text,
		after: after.text,
		beforeHash: before.hash,
		afterHash: after.hash,
	};
}

export async function mobileResolveConflictCopy(
	book: MobileBookIndex,
	snapshots: MobileBookSnapshots,
	input: ConflictResolveInput,
): Promise<ConflictResolveResult> {
	const copy = validateBookPath(input.path);
	const original = book.conflictOriginalOf(copy);
	if (!original) {
		throw new Error(zh.fileMissing);
	}
	return snapshots.beforeWrite(book.root, async () => {
		if (input.action === 'trash') {
			const copyFull = await safeBridgePath(book.bridge, book.root, copy);
			const after = await readBridgeVersionedDocument(book.bridge, copyFull);
			if (!after) {
				throw new Error(zh.fileMissing);
			}
			if (after.hash !== input.afterHash) {
				return { ok: false, reason: 'changed', message: zh.conflictChanged };
			}
			try {
				await book.bridge.fsTrash(copyFull, { expectedSha256: input.afterHash });
			} catch (error) {
				if ((error as IosBridgeError).code === 'ECONFLICT') {
					return { ok: false, reason: 'changed', message: zh.conflictChanged };
				}
				throw error;
			}
			await book.refresh(copy);
			return { ok: true };
		}
		const [origFull, copyFull] = await Promise.all([
			safeBridgePath(book.bridge, book.root, original),
			safeBridgePath(book.bridge, book.root, copy),
		]);
		const [before, after] = await Promise.all([
			readBridgeVersionedDocument(book.bridge, origFull),
			readBridgeVersionedDocument(book.bridge, copyFull),
		]);
		if (!before || !after) {
			throw new Error(zh.fileMissing);
		}
		if (before.hash !== input.beforeHash || after.hash !== input.afterHash) {
			return { ok: false, reason: 'changed', message: zh.conflictChanged };
		}
		const store = snapshots.store(book.root);
		const record = await store.begin({ kind: 'conflict', title: original });
		let replaced = false;
		try {
			const [currentBefore, currentAfter] = await Promise.all([
				readBridgeVersionedDocument(book.bridge, origFull),
				readBridgeVersionedDocument(book.bridge, copyFull),
			]);
			if (!currentBefore || !currentAfter) {
				throw new Error(zh.fileMissing);
			}
			if (currentBefore.hash !== input.beforeHash || currentAfter.hash !== input.afterHash) {
				return { ok: false, reason: 'changed', message: zh.conflictChanged };
			}
			if (record.files[original] !== input.beforeHash) {
				return { ok: false, reason: 'unbacked', message: zh.conflictUnbacked };
			}
			try {
				if (book.bridge.fsResolveConflictReplace) {
					await book.bridge.fsResolveConflictReplace({
						originalPath: origFull,
						copyPath: copyFull,
						beforeHash: input.beforeHash,
						afterHash: input.afterHash,
					});
					replaced = true;
				} else {
					await book.bridge.fsWriteFileAtomic(origFull, {
						utf8: currentAfter.text.replaceAll('\n', currentAfter.lineEnding),
						expectedSha256: input.beforeHash,
					});
					replaced = true;
					await book.bridge.fsTrash(copyFull, { expectedSha256: input.afterHash });
				}
			} catch (error) {
				if (!replaced && (error as IosBridgeError).code === 'ECONFLICT') {
					return { ok: false, reason: 'changed', message: zh.conflictChanged };
				}
				throw error;
			}
		} finally {
			if (replaced) {
				await store.finish(record.id);
			} else {
				await store.discard(record.id);
			}
		}
		await book.refresh(copy);
		await book.refresh(original);
		return { ok: true };
	});
}

interface SourceMeta {
	path: string;
	size: number;
	mtimeMs: number;
}

async function scanBridgeSourceTree(bridge: IosNativeBridge, root: string): Promise<{ dirs: string[]; files: SourceMeta[] }> {
	const dirs: string[] = [];
	const files: SourceMeta[] = [];
	const visit = async (relative: string): Promise<void> => {
		const dir = relative ? joinPath(root, relative) : root;
		const entries = await bridge.fsReaddir(dir);
		for (const entry of entries) {
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (skipsFolder(child)) {
				continue;
			}
			if (entry.isSymbolicLink) {
				throw new Error(zh.renameLink);
			}
			const st = await bridge.fsLstat(joinPath(dir, entry.name));
			if (!st.exists) {
				continue;
			}
			if (st.isSymbolicLink) {
				throw new Error(zh.renameLink);
			}
			if (st.isDirectory) {
				dirs.push(child);
				await visit(child);
			} else if (st.isFile) {
				files.push({ path: child, size: st.size, mtimeMs: st.mtimeMs });
			}
		}
	};
	await visit('');
	return { dirs: dirs.sort(comparePaths), files: files.sort((a, b) => comparePaths(a.path, b.path)) };
}

export async function mobileCopyBookToICloud(bridge: IosNativeBridge, sourceRoot: string, icloudContainerPath: string): Promise<string> {
	const normSource = normalizePosixPath(sourceRoot);
	if (isMobileBookInTargetICloud(normSource, icloudContainerPath)) {
		throw new Error(zh.saveToICloudAlready);
	}
	if (!icloudContainerPath) {
		throw new Error(zh.icloudUnavailable);
	}
	const bookName = basenamePath(normSource);
	if (bridge.fsCopyBookToICloud) {
		const res = await bridge.fsCopyBookToICloud(normSource, bookName);
		return normalizePosixPath(res.targetRoot);
	}
	const targetDir = joinPath(icloudContainerPath, bookName);
	if ((await bridge.fsLstat(targetDir)).exists) {
		throw new Error(zh.saveToICloudExists);
	}
	await bridge.fsMkdir(icloudContainerPath, true);
	const partialDir = joinPath(icloudContainerPath, `${bookName}.partial`);
	await bridge.fsMkdir(partialDir, false);
	try {
		const planned = await scanBridgeSourceTree(bridge, normSource);
		for (const dir of planned.dirs) {
			await bridge.fsMkdir(joinPath(partialDir, dir), true);
		}
		for (const file of planned.files) {
			const srcRead = await bridge.fsReadFile(joinPath(normSource, file.path));
			if (!srcRead.exists || srcRead.base64 === undefined) {
				throw new Error(zh.saveToICloudChanged);
			}
			await bridge.fsWriteFileAtomic(joinPath(partialDir, file.path), { base64: srcRead.base64 });
			const copiedRead = await bridge.fsReadFile(joinPath(partialDir, file.path));
			if (!copiedRead.exists || copiedRead.base64 === undefined) {
				throw new Error(zh.saveToICloudVerifyFailed);
			}
			if (sha256Hex(base64ToBytes(srcRead.base64)) !== sha256Hex(base64ToBytes(copiedRead.base64))) {
				throw new Error(zh.saveToICloudVerifyFailed);
			}
		}
		const after = await scanBridgeSourceTree(bridge, normSource);
		const sameDirs = planned.dirs.length === after.dirs.length && planned.dirs.every((d, i) => d === after.dirs[i]);
		const sameFiles =
			planned.files.length === after.files.length &&
			planned.files.every(
				(f, i) => f.path === after.files[i].path && f.size === after.files[i].size && f.mtimeMs === after.files[i].mtimeMs,
			);
		if (!sameDirs || !sameFiles) {
			throw new Error(zh.saveToICloudChanged);
		}
		try {
			await bridge.fsRenameExclusive(partialDir, targetDir);
		} catch (error) {
			if ((error as IosBridgeError).code === 'EEXIST') {
				throw new Error(zh.saveToICloudExists);
			}
			throw error;
		}
		return targetDir;
	} catch (error) {
		try {
			await bridge.fsTrash(partialDir);
		} catch (cleanupError) {
			throw new Error(zh.saveToICloudCleanupFailed(errorMessage(error), partialDir, errorMessage(cleanupError)));
		}
		throw error;
	}
}
