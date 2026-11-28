import { movedPath } from '../../shared/paths';
import type { Rename } from '../../core/library';
import { errorMessage } from '../../shared/errors';
import { zh } from '../../shared/strings';
import { useRef, useState } from 'react';
import type { AppAPI, DiskFile, SessionState, OpenOptions, ReportKind, TabState, WordsSnapshot } from '../../shared/api';
import type { EditorHandle } from './Editor';
import { DocumentModel } from './document';
import { wordCountsAt, type EditorWordCounts } from './prose';
export interface CursorInfo {
	path?: string;
	anchor: number;
	head: number;
	focused: boolean;
	totalWords: number;
	beforeWords: number;
	selectedWords: number;
}
export const reportPaths: Record<ReportKind, string> = { report: 'report:last-request', usageReport: 'report:usage' };
export const reportKind = (path: string) => (Object.keys(reportPaths) as ReportKind[]).find((key) => reportPaths[key] === path);

export type SplitPanes = { left?: string; right?: string } | undefined;

function isEditableElement(element: unknown): element is { blur: () => void } {
	if (!element || typeof element !== 'object' || typeof (element as { blur?: unknown }).blur !== 'function') {
		return false;
	}
	if (typeof Element !== 'undefined' && element instanceof Element) {
		const tag = element.tagName;
		return tag === 'INPUT' || tag === 'TEXTAREA' || (element as HTMLElement).isContentEditable;
	}
	const tag = (element as { tagName?: unknown }).tagName;
	if (typeof tag === 'string') {
		return tag === 'INPUT' || tag === 'TEXTAREA' || (element as { isContentEditable?: unknown }).isContentEditable === true;
	}
	return true;
}

export function endActiveComposition(
	handles: Iterable<{ view: { contentDOM: { blur(): void } } }>,
	activeElement: { blur?: () => void; tagName?: string; isContentEditable?: boolean } | null = typeof document !== 'undefined'
		? (document.activeElement as HTMLElement | null)
		: null,
): void {
	if (isEditableElement(activeElement)) {
		activeElement.blur();
	}
	for (const handle of handles) {
		handle.view.contentDOM.blur();
	}
}

export interface DocumentSessionCallbacks {
	onSession(session: SessionState): void;
	onPanes(panes: SplitPanes): void;
	onError(error: string): void;
}

export class DocumentSession {
	panesRef: { current: SplitPanes } = { current: undefined };
	sessionRef: { current: SessionState } = { current: { tabs: [] } };
	documents = { current: new Map<string, DocumentModel>() };
	handles = { current: new Map<string, EditorHandle>() };
	private pendingOffsets = new Map<string, number>();
	private opening = new Map<string, Promise<DocumentModel | undefined>>();
	private closing = new Map<string, Promise<void>>();
	private preservedTabs: Array<{ tab: TabState; index: number }> = [];
	private preservedActive?: string;
	private openIntent = 0;
	private sessionTimer?: ReturnType<typeof setTimeout>;
	private serial = 0;
	private cursorRef: CursorInfo = { anchor: 0, head: 0, focused: false, totalWords: 0, beforeWords: 0, selectedWords: 0 };
	private cursorListeners = new Set<() => void>();
	private docVersion = 0;
	private docListeners = new Set<() => void>();
	private wordsSnapshot: WordsSnapshot = { todayWords: 0, chapterWords: {} };

	constructor(
		private readonly api: AppAPI,
		private readonly callbacks: DocumentSessionCallbacks,
	) {}

	private setSplit = (value: SplitPanes) => {
		this.panesRef.current = value;
		this.callbacks.onPanes(value);
	};

	nextRequestId = () => ++this.serial;

	private notifyDocs = () => {
		this.docVersion++;
		this.docListeners.forEach((listener) => listener());
	};

	private notifyCursor = (next: CursorInfo) => {
		const prev = this.cursorRef;
		if (
			prev.path === next.path &&
			prev.anchor === next.anchor &&
			prev.head === next.head &&
			prev.focused === next.focused &&
			prev.totalWords === next.totalWords &&
			prev.beforeWords === next.beforeWords &&
			prev.selectedWords === next.selectedWords
		) {
			return;
		}
		this.cursorRef = next;
		this.cursorListeners.forEach((listener) => listener());
	};

	setWordsSnapshot = (words: WordsSnapshot) => {
		this.wordsSnapshot = words;
		this.notifyDocs();
	};

	private load = (path: string): Promise<DocumentModel | undefined> => {
		const existing = this.documents.current.get(path);
		if (existing) {
			return Promise.resolve(existing);
		}
		let pending = this.opening.get(path);
		if (!pending) {
			const kind = reportKind(path);
			pending = (kind ? this.api.reports.get(kind).then((text): DiskFile => ({ path, text })) : this.api.book.read(path))
				.then((file) => {
					if (file.missing) {
						return undefined;
					}
					const model = new DocumentModel(path, file.text, this.api, kind !== undefined);
					model.onChanged = this.notifyDocs;
					this.documents.current.set(path, model);
					return model;
				})
				.finally(() => this.opening.delete(path));
			this.opening.set(path, pending);
		}
		return pending;
	};

	private dropPreserved = (path: string): boolean => {
		const before = this.preservedTabs.length;
		this.preservedTabs = this.preservedTabs.filter((entry) => entry.tab.path !== path);
		const droppedActive = this.preservedActive === path;
		if (droppedActive) {
			this.preservedActive = undefined;
		}
		return this.preservedTabs.length !== before || droppedActive;
	};

	private persistedSession = (): SessionState => {
		const current = this.sessionRef.current;
		const live = current.tabs.filter((tab) => !reportKind(tab.path));
		const livePaths = new Set(live.map((tab) => tab.path));
		const tabs = [...live];
		for (const entry of this.preservedTabs) {
			if (!livePaths.has(entry.tab.path)) {
				tabs.splice(Math.min(entry.index, tabs.length), 0, entry.tab);
			}
		}
		const liveActive = current.active && !reportKind(current.active) ? current.active : undefined;
		const active = this.preservedActive && tabs.some((tab) => tab.path === this.preservedActive) ? this.preservedActive : liveActive;
		return { tabs, active };
	};

	private flushSession = () => {
		clearTimeout(this.sessionTimer);
		void this.api.window.saveSession(this.persistedSession());
	};

	private scheduleSession = () => {
		clearTimeout(this.sessionTimer);
		this.sessionTimer = setTimeout(this.flushSession, 500);
	};

	private persist = (value: SessionState) => {
		this.sessionRef.current = value;
		this.callbacks.onSession(value);
		this.scheduleSession();
	};

	endComposition = () => {
		endActiveComposition(this.handles.current.values());
	};

	select = (path: string) => {
		this.openIntent++;
		this.preservedActive = undefined;
		const split = this.panesRef.current;
		if (split && split.left !== path && split.right !== path) {
			this.setSplit(this.sessionRef.current.active === split.right ? { ...split, right: path } : { ...split, left: path });
		}
		const old = this.sessionRef.current.active;
		if (old) {
			void this.documents.current.get(old)?.save();
		}
		this.persist({ ...this.sessionRef.current, active: path });
	};

	open = async (path: string, options: OpenOptions = {}) => {
		const intent = ++this.openIntent;
		const closing = this.closing.get(path);
		if (closing) {
			await closing;
		}
		let model: DocumentModel | undefined;
		try {
			model = await this.load(path);
		} catch (error) {
			this.callbacks.onError(errorMessage(error));
			return;
		}
		if (!model) {
			if (this.dropPreserved(path)) {
				this.scheduleSession();
			}
			this.callbacks.onError(zh.fileMissing);
			return;
		}
		this.dropPreserved(path);
		this.callbacks.onError('');
		const previousActive = this.sessionRef.current.active;
		if (previousActive) {
			await this.documents.current.get(previousActive)?.save();
		}
		if (this.documents.current.get(path) !== model) {
			return;
		}
		const latest = this.sessionRef.current;
		const isLatestIntent = intent === this.openIntent;
		if (isLatestIntent) {
			this.preservedActive = undefined;
		}
		const liveTabs = latest.tabs.filter((tab) => this.documents.current.has(tab.path));
		if (isLatestIntent) {
			if (options.beside && latest.active && latest.active !== path && this.documents.current.has(latest.active)) {
				this.setSplit({ left: latest.active, right: path });
			} else if (this.panesRef.current && this.panesRef.current.left !== path && this.panesRef.current.right !== path) {
				this.setSplit(
					latest.active === this.panesRef.current.right
						? { ...this.panesRef.current, right: path }
						: { ...this.panesRef.current, left: path },
				);
			}
		}
		const offset =
			options.offset !== undefined
				? options.offset
				: options.line === undefined
					? undefined
					: model.text
							.split('\n')
							.slice(0, options.line)
							.reduce((sum, line) => sum + line.length + 1, 0);
		if (offset !== undefined) {
			const handle = this.handles.current.get(path);
			if (handle) {
				handle.goTo(offset);
			} else {
				this.pendingOffsets.set(path, offset);
			}
		}
		const tabs = liveTabs.some((tab) => tab.path === path)
			? liveTabs.map((tab) => (tab.path === path && offset !== undefined ? { ...tab, anchor: offset, head: offset } : tab))
			: [...liveTabs, { path, anchor: offset ?? 0, head: offset ?? 0 }];
		const active = isLatestIntent ? path : latest.active && tabs.some((tab) => tab.path === latest.active) ? latest.active : path;
		this.persist({ tabs, active });
	};

	close = async (path: string) => {
		const inFlight = this.closing.get(path);
		if (inFlight) {
			return inFlight;
		}
		const model = this.documents.current.get(path);
		if (!model) {
			return;
		}
		this.endComposition();
		const task = (async () => {
			await model.save();
			if (this.documents.current.get(path) !== model) {
				return;
			}
			if (model.blocksClose) {
				this.select(path);
				return;
			}
			const current = this.sessionRef.current;
			const index = current.tabs.findIndex((tab) => tab.path === path);
			const tabs = current.tabs.filter((tab) => tab.path !== path);
			if (this.panesRef.current?.left === path || this.panesRef.current?.right === path) {
				this.setSplit(undefined);
			}
			this.pendingOffsets.delete(path);
			this.documents.current.delete(path);
			model.dispose();
			this.persist({
				tabs,
				active: current.active === path ? tabs[Math.min(Math.max(index, 0), tabs.length - 1)]?.path : current.active,
			});
		})().finally(() => {
			if (this.closing.get(path) === task) {
				this.closing.delete(path);
			}
		});
		this.closing.set(path, task);
		return task;
	};

	closeRemoved = (path: string) => {
		const model = this.documents.current.get(path);
		if (!model) {
			if (this.dropPreserved(path)) {
				this.scheduleSession();
			}
			return;
		}
		if (model.resolvingConflict) {
			return;
		}
		this.dropPreserved(path);
		const current = this.sessionRef.current;
		const index = current.tabs.findIndex((tab) => tab.path === path);
		const tabs = current.tabs.filter((tab) => tab.path !== path);
		if (this.panesRef.current?.left === path || this.panesRef.current?.right === path) {
			this.setSplit(undefined);
		}
		this.pendingOffsets.delete(path);
		this.documents.current.delete(path);
		model.dispose();
		this.notifyDocs();
		this.persist({
			tabs,
			active: current.active === path ? tabs[Math.min(Math.max(index, 0), tabs.length - 1)]?.path : current.active,
		});
	};

	conflictBlockReason = (paths: readonly string[]): string | undefined => {
		for (const path of paths) {
			const model = this.documents.current.get(path);
			if (!model) {
				continue;
			}
			if (model.conflict !== undefined) {
				this.select(path);
				return zh.conflictBlockedConflict;
			}
			if (model.dirty) {
				this.select(path);
				return zh.conflictBlockedUnsaved;
			}
		}
		return undefined;
	};

	saveAll = async () => {
		this.flushSession();
		await Promise.all([...this.documents.current.values()].map((model) => model.save()));
		const blocked = [...this.documents.current.values()].find((model) => model.blocksClose);
		if (blocked) {
			this.select(blocked.path);
		}
		return !blocked;
	};

	restore = async (value: SessionState) => {
		const results = await Promise.all(
			value.tabs.map(async (tab) => {
				try {
					return (await this.load(tab.path)) ? ({ status: 'loaded', tab } as const) : ({ status: 'missing', tab } as const);
				} catch (error) {
					this.callbacks.onError(errorMessage(error));
					return { status: 'error', tab } as const;
				}
			}),
		);
		const tabs: TabState[] = [];
		const preserved: Array<{ tab: TabState; index: number }> = [];
		let hasMissing = false;
		let keptIndex = 0;
		for (const result of results) {
			if (result.status === 'loaded' && this.documents.current.has(result.tab.path)) {
				tabs.push(result.tab);
				keptIndex++;
			} else if (result.status === 'error') {
				preserved.push({ tab: result.tab, index: keptIndex });
				keptIndex++;
			} else {
				hasMissing = true;
			}
		}
		this.preservedTabs = preserved;
		this.preservedActive = value.active && preserved.some((entry) => entry.tab.path === value.active) ? value.active : undefined;
		const restored = { tabs, active: tabs.some((tab) => tab.path === value.active) ? value.active : tabs[0]?.path };
		if (
			this.panesRef.current &&
			((this.panesRef.current.left && !tabs.some((tab) => tab.path === this.panesRef.current?.left)) ||
				(this.panesRef.current.right && !tabs.some((tab) => tab.path === this.panesRef.current?.right)))
		) {
			this.setSplit(undefined);
		}
		this.sessionRef.current = restored;
		this.callbacks.onSession(restored);
		const persisted = this.persistedSession();
		const previousActive = value.active && !reportKind(value.active) ? value.active : undefined;
		if (hasMissing || persisted.active !== previousActive) {
			this.scheduleSession();
		}
	};

	external = (file: DiskFile) => {
		const model = this.documents.current.get(file.path);
		if (!model) {
			if (file.missing && this.dropPreserved(file.path)) {
				this.scheduleSession();
			}
			return;
		}
		const outcome = model.external(file);
		if (outcome === 'reload') {
			this.handles.current.get(file.path)?.reload();
		} else if (outcome === 'close') {
			this.closeRemoved(file.path);
		}
	};

	cursor = (path: string, anchor: number, head: number, focused?: boolean, counts?: EditorWordCounts) => {
		const current = this.sessionRef.current;
		this.sessionRef.current = { ...current, tabs: current.tabs.map((tab) => (tab.path === path ? { ...tab, anchor, head } : tab)) };
		if (current.active === path) {
			const view = this.handles.current.get(path)?.view;
			const viewFocused = focused ?? (view ? view.root.activeElement === view.contentDOM : false);
			const resolved = counts ?? (view ? wordCountsAt(view.state) : { total: 0, beforeHead: 0, selected: 0 });
			this.notifyCursor({
				path,
				anchor,
				head,
				focused: viewFocused,
				totalWords: resolved.total,
				beforeWords: resolved.beforeHead,
				selectedWords: resolved.selected,
			});
		}
		this.scheduleSession();
	};

	moveTab = (step: number) => {
		const current = this.sessionRef.current;
		const index = current.tabs.findIndex((tab) => tab.path === current.active);
		if (current.tabs.length) {
			this.select(current.tabs[(index + step + current.tabs.length) % current.tabs.length].path);
		}
	};

	blur = () => {
		this.flushSession();
		this.handles.current.forEach((handle) => {
			handle.ghost.send({ type: 'blur' });
		});
		this.documents.current.forEach((model) => {
			void model.save();
		});
	};

	dispose = () => {
		clearTimeout(this.sessionTimer);
		this.documents.current.forEach((model) => model.dispose());
	};

	current = () => {
		const tab = this.sessionRef.current.tabs.find((tab) => tab.path === this.sessionRef.current.active);
		const model = tab ? this.documents.current.get(tab.path) : undefined;
		return model && !model.readOnly && tab ? { path: model.path, text: model.text, anchor: tab.anchor, head: tab.head } : undefined;
	};

	toggleSplit = () => {
		if (this.panesRef.current) {
			this.setSplit(undefined);
		} else if (this.sessionRef.current.active && this.sessionRef.current.tabs.length > 1) {
			this.setSplit({
				left: this.sessionRef.current.tabs.find((tab) => tab.path !== this.sessionRef.current.active)?.path,
				right: this.sessionRef.current.active,
			});
		}
	};

	openReport = async (kind: ReportKind) => {
		const path = reportPaths[kind];
		if (this.documents.current.has(path)) {
			const text = await this.api.reports.get(kind);
			this.external({ path, text });
		}
		await this.open(path);
	};

	refreshReports = async () => {
		for (const kind of Object.keys(reportPaths) as ReportKind[]) {
			const path = reportPaths[kind];
			if (this.documents.current.has(path)) {
				this.external({ path, text: await this.api.reports.get(kind) });
			}
		}
	};

	remap = (renames: Rename[]) => {
		const move = (path: string) => movedPath(path, renames);
		const current = this.sessionRef.current;
		const mapped = new Map<string, DocumentModel>();
		for (const [path, model] of this.documents.current) {
			model.path = move(path);
			mapped.set(model.path, model);
		}
		this.documents.current = mapped;
		const mappedOffsets = new Map<string, number>();
		for (const [path, offset] of this.pendingOffsets) {
			mappedOffsets.set(move(path), offset);
		}
		this.pendingOffsets = mappedOffsets;
		const mappedClosing = new Map<string, Promise<void>>();
		for (const [path, task] of this.closing) {
			mappedClosing.set(move(path), task);
		}
		this.closing = mappedClosing;
		if (this.panesRef.current) {
			this.setSplit({
				left: this.panesRef.current.left && move(this.panesRef.current.left),
				right: this.panesRef.current.right && move(this.panesRef.current.right),
			});
		}
		if (this.cursorRef.path) {
			this.cursorRef = { ...this.cursorRef, path: move(this.cursorRef.path) };
		}
		this.preservedTabs = this.preservedTabs.map((entry) => ({
			...entry,
			tab: { ...entry.tab, path: move(entry.tab.path) },
		}));
		if (this.preservedActive) {
			this.preservedActive = move(this.preservedActive);
		}
		this.persist({ tabs: current.tabs.map((tab) => ({ ...tab, path: move(tab.path) })), active: current.active && move(current.active) });
	};

	registerHandle = (path: string, handle?: EditorHandle) => {
		if (handle) {
			this.handles.current.set(path, handle);
			const offset = this.pendingOffsets.get(path);
			if (offset !== undefined) {
				this.pendingOffsets.delete(path);
				handle.goTo(offset);
			}
		} else {
			this.handles.current.delete(path);
		}
	};

	focus = () => {
		const path = this.sessionRef.current.active;
		if (path) {
			this.handles.current.get(path)?.view.focus();
		}
	};

	subscribeCursor = (listener: () => void) => {
		this.cursorListeners.add(listener);
		return () => {
			this.cursorListeners.delete(listener);
		};
	};

	getCursor = () => this.cursorRef;

	subscribeDocs = (listener: () => void) => {
		this.docListeners.add(listener);
		return () => {
			this.docListeners.delete(listener);
		};
	};

	getDocVersion = () => this.docVersion;

	getWordsSnapshot = () => this.wordsSnapshot;
}

export function useDocuments() {
	const [panes, setPanes] = useState<SplitPanes>();
	const [session, setSession] = useState<SessionState>({ tabs: [] });
	const [error, setError] = useState('');
	const controllerRef = useRef<DocumentSession | undefined>(undefined);
	if (!controllerRef.current) {
		controllerRef.current = new DocumentSession(window.novel, {
			onSession: setSession,
			onPanes: setPanes,
			onError: setError,
		});
	}
	const c = controllerRef.current;
	return {
		remap: c.remap,
		registerHandle: c.registerHandle,
		focus: c.focus,
		endComposition: c.endComposition,
		panes,
		toggleSplit: c.toggleSplit,
		openReport: c.openReport,
		refreshReports: c.refreshReports,
		session,
		sessionRef: c.sessionRef,
		documents: c.documents,
		handles: c.handles,
		nextRequestId: c.nextRequestId,
		select: c.select,
		open: c.open,
		close: c.close,
		closeRemoved: c.closeRemoved,
		conflictBlockReason: c.conflictBlockReason,
		saveAll: c.saveAll,
		restore: c.restore,
		external: c.external,
		cursor: c.cursor,
		subscribeCursor: c.subscribeCursor,
		getCursor: c.getCursor,
		subscribeDocs: c.subscribeDocs,
		getDocVersion: c.getDocVersion,
		getWordsSnapshot: c.getWordsSnapshot,
		setWordsSnapshot: c.setWordsSnapshot,
		moveTab: c.moveTab,
		blur: c.blur,
		current: c.current,
		error,
		clearError: () => setError(''),
		dispose: c.dispose,
	};
}
