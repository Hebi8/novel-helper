import type { ConflictCopy } from '../core/conflict';
import type { BookNode } from '../core/library';
import type { Totals } from '../core/usage';
import type { ProviderId } from '../llm/providers';
import type { Settings, SettingKey } from './defaults';
import type { AssistantAPI } from './assistant';
export type { ConflictCopy, Settings, SettingKey };
export interface ListedBook {
	root: string;
	name: string;
}
export interface BookTabItem {
	id: number;
	kind: 'book' | 'welcome';
	root?: string;
	title: string;
	active: boolean;
}
export interface TabBarState {
	tabs: BookTabItem[];
	locked: boolean;
	theme: Settings['appearance.theme'];
}
export interface PlusMenuData {
	icloudBooks: ListedBook[];
	localBooks?: ListedBook[];
	recent: ListedBook[];
}
export interface Book {
	referenceVersion?: number;
	buoyVersion?: number;
	root: string;
	name: string;
	inICloud: boolean;
	inTargetICloud?: boolean;
	tree: BookNode;
	conflicts: ConflictCopy[];
}
export interface ConflictDiff {
	path: string;
	original: string;
	before: string;
	after: string;
	beforeHash: string;
	afterHash: string;
}
export type ConflictResolution = 'replace' | 'trash';
export type ConflictResolveInput =
	{ path: string; action: 'replace'; beforeHash: string; afterHash: string } | { path: string; action: 'trash'; afterHash: string };
export type ConflictResolveResult = { ok: true } | { ok: false; reason: 'changed' | 'unbacked'; message: string };
export interface TabState {
	path: string;
	anchor: number;
	head: number;
}
export interface SessionState {
	tabs: TabState[];
	active?: string;
}
export interface DiskFile {
	error?: string;
	missing?: boolean;
	path: string;
	text: string;
}
export interface WordsSnapshot {
	todayWords: number;
	chapterWords: Record<string, number>;
}
export type SaveResult = { saved: true } | { saved: false; disk: string; missing?: boolean };
export interface AppInfo {
	appName: string;
	version: string;
	icloudAvailable: boolean;
	icloudFolderName: string;
	icloudBooksPath: string;
}
export interface WordsUpdate extends WordsSnapshot {
	root: string;
}
export interface CompletionInput {
	id: number;
	path: string;
	text: string;
	offset: number;
	manual: boolean;
}
export type CompletionResult = { status: 'ok'; text: string } | { status: 'skipped' | 'cancelled' | 'error'; error?: string };
export interface UsageStatus {
	state: 'off' | 'on' | 'requesting' | 'problem' | 'limit';
	missingKey: boolean;
	priced: boolean;
	problem?: string;
	today: Totals;
}
export type OpenResult =
	| { kind: 'error'; message: string }
	| { kind: 'opened' }
	| { kind: 'choices'; roots: string[] }
	| { kind: 'empty'; root?: string }
	| { kind: 'cancelled' };
export type MenuCommand =
	| 'renameBook'
	| 'saveToICloud'
	| 'newChapter'
	| 'searchBook'
	| 'focus'
	| 'assistant:focus'
	| 'assistant:stop'
	| 'assistant:history'
	| 'closeTab'
	| 'previousTab'
	| 'nextTab'
	| 'find'
	| 'manual'
	| 'left:toggle'
	| 'right:toggle'
	| 'left:0'
	| 'left:1'
	| 'left:2'
	| 'right:0'
	| 'right:1'
	| 'right:2'
	| 'split'
	| 'quickOpen'
	| 'report'
	| 'usageReport'
	| 'blur'
	| 'flush';
export interface Bootstrap {
	openResult?: OpenResult;
	notice?: string;
	book?: Book;
	focus: boolean;
	closing: boolean;
	icloudAvailable: boolean;
	icloudBooks: ListedBook[];
	recent: ListedBook[];
	session: SessionState;
	settings: Settings;
	usage: UsageStatus;
	words: WordsSnapshot;
}
export interface SnapshotDiff {
	path: string;
	before: string;
	after: string;
	canOpen: boolean;
	timed?: boolean;
}
export interface SnapshotRevertResult {
	blocked: import('../storage/snapshotStore').Blocked[];
	noop?: boolean;
	message?: string;
}
export interface SnapshotsAPI {
	history(): Promise<import('../core/snapshot').SnapshotRecord[]>;
	diff(record: number, path: string): Promise<SnapshotDiff>;
	revert(record: number): Promise<SnapshotRevertResult>;
}
export interface AppAPI {
	structure: import('./structure').StructureAPI;
	search: { find(query: string): Promise<import('./search').SearchResult> };
	assistant: AssistantAPI;
	snapshots: SnapshotsAPI;
	book: {
		reveal(path: string): Promise<void>;
		renameTitle(title: string): Promise<void>;
		open(root?: string, selected?: boolean): Promise<OpenResult>;
		saveToICloud(): Promise<void>;
		watchICloud(): Promise<ListedBook[]>;
		unwatchICloud(): void;
		onICloudChanged(listener: (books: ListedBook[]) => void): () => void;
		read(path: string): Promise<DiskFile>;
		save(path: string, text: string, base: string, force?: boolean): Promise<SaveResult>;
		conflictDiff(path: string): Promise<ConflictDiff>;
		resolveConflict(input: ConflictResolveInput): Promise<ConflictResolveResult>;
		onOpenResult(listener: (result: OpenResult) => void): () => void;
		onChanged(listener: (book: Book) => void): () => void;
		onFileChanged(listener: (file: DiskFile) => void): () => void;
		onWordsChanged(listener: (update: WordsUpdate) => void): () => void;
	};
	completion: {
		request(input: CompletionInput): Promise<CompletionResult>;
		cancel(id: number): void;
	};
	settings: {
		get(): Promise<Settings>;
		set<K extends SettingKey>(key: K, value: Settings[K]): Promise<void>;
		open(): Promise<void>;
		info(): Promise<AppInfo>;
		revealICloud(): Promise<void>;
		onChanged(listener: (settings: Settings) => void): () => void;
	};
	secrets: {
		has(provider: ProviderId): Promise<boolean>;
		set(provider: ProviderId, key: string): Promise<void>;
		clear(provider: ProviderId): Promise<void>;
	};
	usage: { onChanged(listener: (status: UsageStatus) => void): () => void };
	window: {
		focus(enabled: boolean): Promise<void>;
		onFocusChanged(listener: (enabled: boolean) => void): () => void;
		onClosingChanged(listener: (closing: boolean) => void): () => void;
		bootstrap(): Promise<Bootstrap>;
		saveSession(session: SessionState): Promise<void>;
		flushed(saved?: boolean, flushId?: number): void;
		close(): void;
		onCommand(listener: (command: MenuCommand, flushId?: number) => void): () => void;
		onNotice(listener: (message: string) => void): () => void;
	};
	tabs: {
		state(): Promise<TabBarState>;
		select(id: number): Promise<void>;
		selectIndex(index: number): Promise<void>;
		cycle(step: number): Promise<void>;
		close(id?: number): Promise<void>;
		openMenu(): Promise<PlusMenuData>;
		closeMenu(): Promise<void>;
		openBook(root?: string): Promise<void>;
		onChanged(listener: (state: TabBarState) => void): () => void;
	};
	reference: {
		get(): Promise<ReferenceData>;
		set(path: string, field: 'always' | 'aliases' | 'type', value: import('../core/frontmatter').FieldValue): Promise<void>;
		create(name: string, type: string): Promise<string>;
		companion(path: string, kind: 'outline' | 'summary'): Promise<string>;
		quick(): Promise<QuickItem[]>;
	};
	buoys: {
		get(chapter: string, text?: string): Promise<BuoyStatus>;
		act(chapter: string, action: BuoyAction, node?: string): Promise<void>;
		onChanged(listener: (root: string) => void): () => void;
	};
	reports: {
		get(kind: ReportKind): Promise<string>;
		onChanged(listener: () => void): () => void;
	};
}
export const channels = {
	tabsState: 'tabs:state',
	tabsSelect: 'tabs:select',
	tabsSelectIndex: 'tabs:selectIndex',
	tabsCycle: 'tabs:cycle',
	tabsClose: 'tabs:close',
	tabsOpenMenu: 'tabs:openMenu',
	tabsCloseMenu: 'tabs:closeMenu',
	tabsOpenBook: 'tabs:openBook',
	tabsChanged: 'tabs:changed',
	structurePlan: 'structure:plan',
	structureInitialize: 'structure:initialize',
	structureSuggest: 'structure:suggest',
	structureCreate: 'structure:create',
	structureTrashPlan: 'structure:trashPlan',
	structureTrash: 'structure:trash',
	bookReveal: 'book:reveal',
	bookRenameTitle: 'book:renameTitle',
	bookSearch: 'book:search',
	focusSet: 'window:focus',
	focusChanged: 'window:focusChanged',
	closingChanged: 'window:closingChanged',
	assistantState: 'assistant:state',
	assistantProbe: 'assistant:probe',
	assistantSend: 'assistant:send',
	assistantSetOption: 'assistant:setOption',
	assistantStop: 'assistant:stop',
	assistantNewSession: 'assistant:newSession',
	assistantAnswer: 'assistant:answer',
	assistantLink: 'assistant:link',
	assistantChanged: 'assistant:changed',
	snapshotHistory: 'snapshots:history',
	snapshotDiff: 'snapshots:diff',
	snapshotRevert: 'snapshots:revert',
	referenceGet: 'reference:get',
	loreSet: 'reference:set',
	loreCreate: 'reference:create',
	companionOpen: 'reference:companion',
	quickOpen: 'reference:quickOpen',
	buoyGet: 'buoy:get',
	buoyAction: 'buoy:action',
	buoyChanged: 'buoy:changed',
	reportGet: 'report:get',
	reportChanged: 'report:changed',
	bookOpen: 'book:open',
	bookSaveToICloud: 'book:saveToICloud',
	icloudWatch: 'book:icloudWatch',
	icloudUnwatch: 'book:icloudUnwatch',
	icloudChanged: 'book:icloudChanged',
	openResult: 'book:openResult',
	bookRead: 'book:read',
	bookSave: 'book:save',
	bookConflictDiff: 'book:conflictDiff',
	bookConflictResolve: 'book:conflictResolve',
	bookChanged: 'book:changed',
	fileChanged: 'book:fileChanged',
	wordsChanged: 'book:wordsChanged',
	completionRequest: 'completion:request',
	completionCancel: 'completion:cancel',
	settingsGet: 'settings:get',
	settingsSet: 'settings:set',
	settingsOpen: 'settings:open',
	settingsInfo: 'settings:info',
	settingsRevealICloud: 'settings:revealICloud',
	settingsChanged: 'settings:changed',
	secretsHas: 'secrets:has',
	secretsSet: 'secrets:set',
	secretsClear: 'secrets:clear',
	usageChanged: 'usage:changed',
	bootstrap: 'window:bootstrap',
	session: 'window:session',
	command: 'window:command',
	notice: 'window:notice',
	flushed: 'window:flushed',
	close: 'window:close',
} as const;

export interface OutlineItem {
	id: string;
	title: string;
	kind: 'book' | 'folder' | 'file' | 'heading';
	file?: string;
	line: number;
	text: string;
	children: string[];
	links: { raw: string; target?: string; problem?: 'missing' | 'ambiguous' }[];
	next?: string;
}
export interface ReferenceData {
	entries: import('../core/library').LoreEntry[];
	outlines: string[];
	nodes: OutlineItem[];
}
export interface BuoyStatus {
	unreadable?: string[];
	chapter: string;
	state?: import('../core/buoy').BuoyState;
	lost: boolean;
}
export type BuoyAction = 'in' | 'bridge' | 'parallel' | 'dropSecond' | 'forward' | 'back' | 'relocate';
export type ReportKind = 'report' | 'usageReport';
export interface QuickItem {
	id: string;
	path: string;
	title: string;
	aliases: string[];
	kind: 'chapter' | 'lore' | 'outline' | 'file';
	line?: number;
}
export interface OpenOptions {
	offset?: number;
	line?: number;
	beside?: boolean;
}
