import { Initialize } from './scaffold/Initialize';
import { Popover } from './scaffold/Popover';
import { StructureInput } from './scaffold/StructureInput';
import { TrashDialog } from './scaffold/TrashDialog';
import { Search } from './scaffold/Search';
import type { StructureAction, TrashPreview, TrashTarget } from '../shared/structure';
import { QuickOpen } from './reference/QuickOpen';
import { useReferences } from './reference/useReferences';
import { errorMessage } from '../shared/errors';
import { useEffect, useRef, useState } from 'react';
import type { SnapshotRecord } from '../core/snapshot';
import { groupLore, parseAliases } from '../core/loreGroups';
import type { Blocked } from '../storage/snapshotStore';
import type { Bootstrap, Book, ConflictDiff, OpenResult } from '../shared/api';
import { defaults } from '../shared/defaults';
import { ConflictCopyOverlay } from './editor/ConflictCopyOverlay';
import { DiffOverlay, type DiffView } from './assistant/DiffOverlay';
import {
	SnapshotBlockedOverlay,
	SnapshotHistoryOverlay,
	SnapshotRevertConfirmOverlay,
	type RevertMode,
} from './snapshots/SnapshotOverlays';
import { LeftSidebar } from './left/LeftSidebar';
import { LoreFieldDialog, NewLoreDialog, type LoreFieldEdit } from './left/LorePanel';
import { RightSidebar } from './right/RightSidebar';
import { Tabs } from './tabs/Tabs';
import { StatusBar } from './statusbar/StatusBar';
import { Editor } from './editor/Editor';
import { ReportView } from './editor/ReportView';
import { reportKind, useDocuments } from './editor/useDocuments';
import { BlockingOverlay } from './shell/BlockingOverlay';
import { ModalGeneration } from './shell/modalGeneration';
import { TopBar } from './shell/TopBar';
import { Welcome } from './shell/Welcome';
import { commands } from './shell/commands';
import { handleBookTabShortcut } from './shell/tabShortcuts';
import { applyTheme } from './theme';
import { zh } from '../shared/strings';
import { WorkspaceContext } from './workspace';

type WorkspaceModal =
	| { kind: 'structure'; action: StructureAction; path?: string }
	| { kind: 'trashConfirm'; preview: TrashPreview }
	| { kind: 'icloudConfirm' }
	| { kind: 'search' }
	| { kind: 'quickOpen' }
	| { kind: 'conflictCopyDiff'; diff: ConflictDiff }
	| { kind: 'snapshotHistory'; records: SnapshotRecord[] }
	| { kind: 'snapshotRevertConfirm'; record: number; mode: RevertMode; returnHistory?: SnapshotRecord[] }
	| { kind: 'snapshotRevertBlocked'; files: Blocked[] }
	| { kind: 'diff'; diff: DiffView; returnHistory?: SnapshotRecord[] }
	| { kind: 'loreCreate'; initialType: string }
	| { kind: 'loreEdit'; edit: LoreFieldEdit };

export function App() {
	const [initial, setInitial] = useState<Bootstrap>();
	const [book, setBook] = useState<Book>();
	const [viewportWidth, setViewportWidth] = useState(() =>
		typeof window === 'undefined' || window.innerWidth === 0 ? 1440 : window.innerWidth,
	);
	const isNarrow = viewportWidth > 0 && viewportWidth < 960;
	const isCompact = viewportWidth > 0 && viewportWidth < 760;
	const prevNarrowRef = useRef(isNarrow);
	const [left, setLeft] = useState(0);
	const [right, setRight] = useState(0);
	const [leftOpen, setLeftOpen] = useState(() => !isNarrow);
	const [rightOpen, setRightOpen] = useState(() => !isNarrow);
	useEffect(() => {
		const onResize = () => {
			if (window.innerWidth > 0) {
				setViewportWidth(window.innerWidth);
			}
		};
		window.addEventListener('resize', onResize);
		return () => window.removeEventListener('resize', onResize);
	}, []);
	useEffect(() => {
		if (!prevNarrowRef.current && isNarrow) {
			setLeftOpen(false);
			setRightOpen(false);
		}
		prevNarrowRef.current = isNarrow;
	}, [isNarrow]);
	useEffect(() => {
		if (isCompact && leftOpen && rightOpen) {
			setRightOpen(false);
		}
	}, [isCompact, leftOpen, rightOpen]);
	const [assistantMounted, setAssistantMounted] = useState(false);
	const assistantMountedRef = useRef(false);
	const [assistantFocusRequest, setAssistantFocusRequest] = useState(0);
	const [assistantStopRequest, setAssistantStopRequest] = useState(0);
	const [openResult, setOpenResultState] = useState<OpenResult>();
	const [error, setError] = useState('');
	const docs = useDocuments();
	const [focus, setFocus] = useState(false);
	const [renameBookRequest, setRenameBookRequest] = useState(0);
	const [modal, setModal] = useState<WorkspaceModal>();
	const modalGateRef = useRef<ModalGeneration | undefined>(undefined);
	if (!modalGateRef.current) {
		modalGateRef.current = new ModalGeneration();
	}
	const modalGate = modalGateRef.current;
	const [reverting, setReverting] = useState(false);
	const [trashing, setTrashingState] = useState(false);
	const trashingRef = useRef(false);
	const setTrashing = (value: boolean) => {
		trashingRef.current = value;
		setTrashingState(value);
	};
	const [savingICloud, setSavingICloudState] = useState(false);
	const savingICloudRef = useRef(false);
	const setSavingICloud = (value: boolean) => {
		savingICloudRef.current = value;
		setSavingICloudState(value);
	};
	const [closing, setClosingState] = useState(false);
	const closingRef = useRef(false);
	const setClosing = (value: boolean) => {
		closingRef.current = value;
		if (value) {
			docs.endComposition();
		}
		setClosingState(value);
	};
	const isTransferLocked = () => savingICloudRef.current || trashingRef.current;
	const isWindowLocked = () => isTransferLocked() || closingRef.current;
	const isRunningOverlay = savingICloud || trashing || closing;
	const hasInitialize = Boolean(openResult?.kind === 'empty' && openResult.root);
	const hasModal = isRunningOverlay || hasInitialize || modal !== undefined;
	const modalOpenRef = useRef(false);
	modalOpenRef.current = hasModal || modalGate.pending;
	const replaceModal = (next?: WorkspaceModal) => {
		modalGate.invalidate();
		modalOpenRef.current = isRunningOverlay || hasInitialize || next !== undefined;
		setModal(next);
	};
	const setOpenResult = (next?: OpenResult) => {
		if (next?.kind === 'empty' && next.root) {
			replaceModal(undefined);
		}
		setOpenResultState(next);
	};
	const canSaveToICloud = Boolean(book && !(book.inTargetICloud ?? book.inICloud) && initial?.icloudAvailable);
	useEffect(() => {
		document.title = book ? book.name : zh.app;
	}, [book]);
	const selectRight = (section: number) => {
		setRight(section);
		if (section === 2) {
			assistantMountedRef.current = true;
			setAssistantMounted(true);
		}
	};
	const openLeftPanel = (section?: number) => {
		if (section !== undefined) {
			setLeft(section);
		}
		setLeftOpen(true);
		if (isCompact) {
			setRightOpen(false);
		}
	};
	const openRightPanel = (section?: number) => {
		if (section !== undefined) {
			selectRight(section);
		}
		setRightOpen(true);
		if (isCompact) {
			setLeftOpen(false);
		}
	};
	const toggleLeftPanel = () => {
		setLeftOpen((open) => {
			const next = !open;
			if (next && isCompact) {
				setRightOpen(false);
			}
			return next;
		});
	};
	const toggleRightPanel = () => {
		setRightOpen((open) => {
			const next = !open;
			if (next && isCompact) {
				setLeftOpen(false);
			}
			return next;
		});
	};
	const focusAssistant = () => {
		if (!book || modalOpenRef.current) {
			return;
		}
		openRightPanel(2);
		setAssistantFocusRequest((count) => count + 1);
	};
	const stopAssistant = () => {
		if (!book || !assistantMountedRef.current) {
			return;
		}
		setAssistantStopRequest((count) => count + 1);
	};
	const requestRenameBook = () => {
		if (!book || modalOpenRef.current) {
			return;
		}
		if (focus) {
			void window.novel.window.focus(false).then(() => setFocus(false));
		}
		openLeftPanel(0);
		setRenameBookRequest((count) => count + 1);
	};
	const requestTrash = (target: TrashTarget) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		const token = modalGate.begin();
		if (token === undefined) {
			return;
		}
		modalOpenRef.current = true;
		void (async () => {
			try {
				await Promise.all([...docs.documents.current.values()].map((model) => model.save()));
				const preview = await window.novel.structure.trashPlan(target);
				if (!modalGate.finish(token) || isWindowLocked()) {
					return;
				}
				setError('');
				setModal({ kind: 'trashConfirm', preview });
			} catch (err) {
				if (!modalGate.finish(token)) {
					return;
				}
				modalOpenRef.current = false;
				setError(errorMessage(err));
			}
		})();
	};
	const confirmTrash = async () => {
		if (modal?.kind !== 'trashConfirm' || isWindowLocked()) {
			return;
		}
		const plan = modal.preview;
		replaceModal(undefined);
		docs.endComposition();
		setTrashing(true);
		try {
			if (!(await docs.saveAll())) {
				setTrashing(false);
				setError(zh.assistantSaveFailed);
				requestAnimationFrame(() => docs.focus());
				return;
			}
			const result = await window.novel.structure.trash(plan);
			for (const tab of [...docs.sessionRef.current.tabs]) {
				if (result.trashed.some((removed) => tab.path === removed || tab.path.startsWith(`${removed}/`))) {
					docs.closeRemoved(tab.path);
				}
			}
			setTrashing(false);
			setError(result.error ?? '');
			requestAnimationFrame(() => docs.focus());
		} catch (err) {
			setTrashing(false);
			setError(errorMessage(err));
			requestAnimationFrame(() => docs.focus());
		}
	};
	const requestSaveToICloud = () => {
		if (canSaveToICloud && !modalOpenRef.current) {
			replaceModal({ kind: 'icloudConfirm' });
		}
	};
	const confirmSaveToICloud = async () => {
		if (!book || isWindowLocked()) {
			return;
		}
		replaceModal(undefined);
		docs.endComposition();
		setSavingICloud(true);
		try {
			if (!(await docs.saveAll())) {
				setSavingICloud(false);
				setError(zh.assistantSaveFailed);
				requestAnimationFrame(() => docs.focus());
				return;
			}
			await window.novel.book.saveToICloud();
		} catch (err) {
			setSavingICloud(false);
			setError(errorMessage(err));
			requestAnimationFrame(() => docs.focus());
		}
	};
	const openConflict = (path: string) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		if (isCompact) {
			setLeftOpen(false);
		}
		const token = modalGate.begin();
		if (token === undefined) {
			return;
		}
		modalOpenRef.current = true;
		void window.novel.book
			.conflictDiff(path)
			.then((diff) => {
				if (!modalGate.finish(token) || isWindowLocked()) {
					return;
				}
				setError('');
				setModal({ kind: 'conflictCopyDiff', diff });
			})
			.catch((err) => {
				if (!modalGate.finish(token)) {
					return;
				}
				modalOpenRef.current = false;
				setError(errorMessage(err));
			});
	};
	const refreshConflict = async (path: string) => {
		const generation = modalGate.generation;
		try {
			const diff = await window.novel.book.conflictDiff(path);
			if (!modalGate.isCurrent(generation)) {
				return;
			}
			setModal((current) => (current?.kind === 'conflictCopyDiff' ? { kind: 'conflictCopyDiff', diff } : current));
		} catch (err) {
			if (!modalGate.isCurrent(generation)) {
				return;
			}
			replaceModal(undefined);
			setError(errorMessage(err));
		}
	};
	const openSnapshots = () => {
		if (!book || modalOpenRef.current) {
			return;
		}
		const token = modalGate.begin();
		if (token === undefined) {
			return;
		}
		modalOpenRef.current = true;
		void window.novel.snapshots
			.history()
			.then((records) => {
				if (!modalGate.finish(token) || isWindowLocked()) {
					return;
				}
				setError('');
				setModal({ kind: 'snapshotHistory', records: [...records].reverse() });
			})
			.catch((err) => {
				if (!modalGate.finish(token)) {
					return;
				}
				modalOpenRef.current = false;
				setError(errorMessage(err));
			});
	};
	const loadSnapshotDiff = (record: number, path: string, returnHistory?: SnapshotRecord[]) => {
		const token = modalGate.begin();
		if (token === undefined) {
			return;
		}
		modalOpenRef.current = true;
		void window.novel.snapshots
			.diff(record, path)
			.then((value) => {
				if (!modalGate.finish(token) || isWindowLocked()) {
					return;
				}
				const diff: DiffView = value.timed ? { ...value, beforeLabel: zh.snapshotBefore, afterLabel: zh.snapshotAfter } : value;
				setModal({ kind: 'diff', diff, returnHistory });
			})
			.catch((err) => {
				if (!modalGate.finish(token)) {
					return;
				}
				if (!returnHistory) {
					modalOpenRef.current = false;
				}
				setError(errorMessage(err));
			});
	};
	const openDiff = (diff: DiffView) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		replaceModal({ kind: 'diff', diff });
	};
	const openSnapshotDiff = (record: number, path: string) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		loadSnapshotDiff(record, path);
	};
	const askRevert = (record: number, mode: RevertMode) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		replaceModal({ kind: 'snapshotRevertConfirm', record, mode });
	};
	const confirmRevert = async (record: number) => {
		if (reverting || isWindowLocked()) {
			return;
		}
		setReverting(true);
		setError('');
		try {
			if (!(await docs.saveAll())) {
				setError(zh.assistantSaveFailed);
				replaceModal(undefined);
				return;
			}
			const result = await window.novel.snapshots.revert(record);
			if (result.blocked.length) {
				replaceModal({ kind: 'snapshotRevertBlocked', files: result.blocked });
			} else {
				replaceModal(undefined);
				if (result.noop && result.message) {
					setError(result.message);
				}
			}
		} catch (err) {
			setError(errorMessage(err));
			replaceModal(undefined);
		} finally {
			setReverting(false);
		}
	};
	const openLoreCreate = (initialType: string) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		replaceModal({ kind: 'loreCreate', initialType });
	};
	const openLoreEdit = (edit: LoreFieldEdit) => {
		if (!book || modalOpenRef.current) {
			return;
		}
		replaceModal({ kind: 'loreEdit', edit });
	};
	const showStructure = (action: StructureAction, path?: string) => {
		if (book && !modalOpenRef.current) {
			replaceModal({ kind: 'structure', action, path: path ?? docs.sessionRef.current.active });
		}
	};
	const openSearch = () => {
		if (book && !modalOpenRef.current) {
			replaceModal({ kind: 'search' });
		}
	};
	const openQuick = () => {
		if (book && !modalOpenRef.current) {
			replaceModal({ kind: 'quickOpen' });
		}
	};
	const toggleFocus = () => {
		if (!book || modalOpenRef.current) {
			return;
		}
		void window.novel.window
			.focus(!focus)
			.then(() => {
				setFocus(!focus);
				if (!isWindowLocked()) {
					docs.focus();
				}
			})
			.catch((error) => setError(errorMessage(error)));
	};
	const chapter = useRef<string | undefined>(undefined);
	if (book && docs.session.active && isChapter(book.tree, docs.session.active)) {
		chapter.current = docs.session.active;
	}
	if (book && chapter.current && !isChapter(book.tree, chapter.current)) {
		chapter.current = undefined;
	}
	const { reference, buoy } = useReferences(
		book,
		chapter.current,
		() => (chapter.current ? docs.documents.current.get(chapter.current)?.text : undefined),
		setError,
	);
	const loreTypes = groupLore(reference.entries)
		.map((group) => group.type)
		.filter(Boolean);
	const { session, documents } = docs;
	const actions = commands({
		documents: docs,
		renameBook: requestRenameBook,
		saveToICloud: requestSaveToICloud,
		newChapter: () => showStructure('chapter'),
		searchBook: openSearch,
		focus: toggleFocus,
		focusAssistant,
		stopAssistant,
		openSnapshots,
		quickOpen: openQuick,
		toggleLeft: toggleLeftPanel,
		toggleRight: toggleRightPanel,
		left: openLeftPanel,
		right: openRightPanel,
	});
	const openDocument: typeof docs.open = async (path, options) => {
		if (isCompact) {
			setLeftOpen(false);
		}
		await docs.open(path, options);
	};
	const actionRef = useRef(actions);
	actionRef.current = actions;
	const bookRootRef = useRef<string | undefined>(undefined);
	bookRootRef.current = book?.root;
	useEffect(() => {
		if (initial) {
			applyTheme(initial.settings['appearance.theme']);
		}
	}, [initial?.settings['appearance.theme']]);
	useEffect(() => {
		let alive = true;
		let focusUpdated = false;
		let closingUpdated = false;
		void window.novel.window
			.bootstrap()
			.then(async (data) => {
				if (alive) {
					if (!focusUpdated) {
						setFocus(data.focus);
					}
					if (!closingUpdated) {
						setClosing(data.closing);
					}
				}
				await docs.restore(data.session);
				if (alive) {
					docs.setWordsSnapshot(data.words);
					setInitial(data);
					setBook(data.book);
					if (data.openResult) {
						setOpenResult(data.openResult);
					}
					if (data.notice) {
						setError(data.notice);
					}
				}
			})
			.catch((error) => setError(errorMessage(error)));
		const unsubscribes = [
			window.novel.book.onOpenResult(setOpenResult),
			window.novel.window.onFocusChanged((enabled) => {
				focusUpdated = true;
				setFocus(enabled);
			}),
			window.novel.window.onClosingChanged((value) => {
				closingUpdated = true;
				setClosing(value);
			}),
			window.novel.reports.onChanged(() => {
				void docs.refreshReports().catch((error) => setError(errorMessage(error)));
			}),
			window.novel.book.onChanged(setBook),
			window.novel.book.onFileChanged(docs.external),
			window.novel.book.onWordsChanged((update) => {
				if (update.root === bookRootRef.current) {
					docs.setWordsSnapshot({ todayWords: update.todayWords, chapterWords: update.chapterWords });
				}
			}),
			window.novel.settings.onChanged((settings) => setInitial((value) => (value ? { ...value, settings } : value))),
			window.novel.usage.onChanged((usage) => setInitial((value) => (value ? { ...value, usage } : value))),
			window.novel.window.onCommand((command, flushId) => {
				if (isTransferLocked()) {
					if (command === 'flush') {
						window.novel.window.flushed(false, flushId);
					}
					return;
				}
				if (closingRef.current) {
					if (command === 'flush') {
						actionRef.current.flush(flushId);
					} else if (command === 'blur') {
						actionRef.current.blur();
					}
					return;
				}
				if (
					command !== 'flush' &&
					command !== 'blur' &&
					(modalOpenRef.current ||
						(!bookRootRef.current && command !== 'usageReport' && !(command === 'closeTab' && docs.sessionRef.current.tabs.length > 0)))
				) {
					return;
				}
				if (command === 'flush') {
					actionRef.current.flush(flushId);
				} else {
					actionRef.current[command]();
				}
			}),
			window.novel.window.onNotice(setError),
		];
		const blockLockedInput = (event: Event) => {
			if (!isWindowLocked()) {
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const blockedEvents = ['keydown', 'keypress', 'beforeinput', 'paste', 'drop'] as const;
		blockedEvents.forEach((name) => window.addEventListener(name, blockLockedInput, true));
		const onKeyDown = (event: KeyboardEvent) => {
			if (isWindowLocked() || event.isComposing) {
				return;
			}
			if (window.novelPlatform === 'ios') {
				if (document.querySelector('[aria-modal="true"]') || modalOpenRef.current) {
					return;
				}
				if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
					if (event.code === 'Comma' || event.key === ',') {
						event.preventDefault();
						void window.novel.settings.open();
						return;
					}
					if (event.key.toLowerCase() === 'p' && bookRootRef.current) {
						event.preventDefault();
						actionRef.current.quickOpen();
						return;
					}
				}
			}
			handleBookTabShortcut(event);
		};
		const onBlur = () => {
			if (!isWindowLocked()) {
				docs.blur();
			}
		};
		window.addEventListener('keydown', onKeyDown, true);
		window.addEventListener('blur', onBlur);
		return () => {
			alive = false;
			unsubscribes.forEach((unsubscribe) => unsubscribe());
			blockedEvents.forEach((name) => window.removeEventListener(name, blockLockedInput, true));
			window.removeEventListener('keydown', onKeyDown, true);
			window.removeEventListener('blur', onBlur);
			docs.dispose();
		};
	}, []);
	const openBook = (root?: string, selected = false) => {
		if (isWindowLocked()) {
			return;
		}
		void window.novel.book
			.open(root, selected)
			.then(setOpenResult)
			.catch((error) => setError(errorMessage(error)));
	};
	const active = session.active ? documents.current.get(session.active) : undefined;

	return (
		<WorkspaceContext
			value={{
				book,
				settings: initial?.settings ?? defaults,
				structure: showStructure,
				renameBook: requestRenameBook,
				trash: requestTrash,
				searchBook: openSearch,
				session,
				current: docs.current,
				subscribeCursor: docs.subscribeCursor,
				subscribeDocs: docs.subscribeDocs,
				reference,
				buoy: buoy?.chapter === chapter.current ? buoy : undefined,
				chapter: chapter.current,
				split: docs.toggleSplit,
				focusEditor: docs.focus,
				find: actions.find,
				quickOpen: openQuick,
				report: docs.openReport,
				showOutline: actions['right:0'],
				open: openDocument,
				openConflict,
				openSnapshots,
				openDiff,
				openSnapshotDiff,
				askRevert,
				openLoreCreate,
				openLoreEdit,
				reverting,
				saveAll: docs.saveAll,
				fail: setError,
			}}
		>
			<div className={`app ${focus ? 'focus-mode' : ''}`}>
				<TopBar
					name={book?.name}
					canSaveToICloud={canSaveToICloud}
					savingToICloud={modal?.kind === 'icloudConfirm' || modal?.kind === 'trashConfirm' || savingICloud || trashing}
					saveToICloud={requestSaveToICloud}
					manualContinue={actions.manual}
					quickOpen={openQuick}
					searchBook={openSearch}
					toggleFocus={toggleFocus}
					openSnapshots={openSnapshots}
					left={actions['left:toggle']}
					right={actions['right:toggle']}
				/>
				{focus ? (
					<div className="focus-bar">
						<button type="button" className="focus-exit-pill" aria-label={zh.exitFocus} title={zh.exitFocus} onClick={toggleFocus}>
							{zh.exitFocus}
						</button>
					</div>
				) : null}
				{openResult?.kind === 'error' && book ? (
					<div role="alert" className="notice">
						{errorMessage(openResult.message)}
						<button onClick={() => setOpenResult(undefined)}>{zh.dismiss}</button>
					</div>
				) : null}
				{error || docs.error ? (
					<div className="notice" role="alert">
						{error || docs.error}
						<button
							onClick={() => {
								setError('');
								docs.clearError();
							}}
						>
							{zh.dismiss}
						</button>
					</div>
				) : null}
				{book && openResult?.kind === 'choices' ? (
					<div className="notice">
						{openResult.roots.map((root) => (
							<button key={root} onClick={() => openBook(root, true)}>
								{root}
							</button>
						))}
					</div>
				) : book && openResult?.kind === 'empty' ? (
					<div className="notice">{zh.empty}</div>
				) : null}
				{initial && (book || session.tabs.length) ? (
					<div className="workspace">
						{book ? (
							<LeftSidebar
								hidden={focus || !leftOpen}
								book={book}
								renameBookRequest={renameBookRequest}
								selected={session.active}
								section={left}
								select={setLeft}
								open={(path) => {
									void openDocument(path);
								}}
							/>
						) : null}
						{isNarrow && !focus && book && (leftOpen || rightOpen) ? (
							<div
								className="drawer-backdrop"
								aria-label={zh.closeDrawer}
								onClick={() => {
									setLeftOpen(false);
									setRightOpen(false);
								}}
							/>
						) : null}
						<main className="writing">
							<Tabs
								tabs={session.tabs}
								active={session.active}
								select={docs.select}
								close={(path) => {
									void docs.close(path);
								}}
							/>

							<div className={`editor-panes ${docs.panes && !focus ? 'split' : ''}`}>
								{session.tabs.map((tab) => {
									const kind = reportKind(tab.path);
									const visible = focus
										? tab.path === session.active
										: docs.panes
											? tab.path === docs.panes.left || tab.path === docs.panes.right
											: tab.path === session.active;
									const side = docs.panes?.right === tab.path ? 'right' : 'left';
									const focused = () => {
										if (session.active !== tab.path) {
											docs.select(tab.path);
										}
									};
									return kind ? (
										<ReportView
											key={tab.path}
											kind={kind}
											document={documents.current.get(tab.path)!}
											active={tab.path === session.active}
											visible={visible}
											side={side}
											focused={focused}
										/>
									) : (
										<Editor
											key={tab.path}
											document={documents.current.get(tab.path)!}
											tab={tab}
											active={tab.path === session.active}
											visible={visible}
											side={side}
											focused={focused}
											chapter={book ? isChapter(book.tree, tab.path) : false}
											settings={initial.settings}
											limited={initial.usage.state === 'limit'}
											nextRequestId={docs.nextRequestId}
											ready={(handle) => docs.registerHandle(tab.path, handle)}
											cursor={(anchor, head, isFocused, counts) => docs.cursor(tab.path, anchor, head, isFocused, counts)}
											close={() => docs.closeRemoved(tab.path)}
										/>
									);
								})}
							</div>
						</main>
						{book ? (
							<RightSidebar
								hidden={focus || !rightOpen}
								section={right}
								select={selectRight}
								assistantMounted={assistantMounted}
								assistantFocusRequest={assistantFocusRequest}
								assistantStopRequest={assistantStopRequest}
							/>
						) : null}
					</div>
				) : (
					<Welcome
						ready={Boolean(initial)}
						recent={initial?.recent ?? []}
						initialICloudBooks={initial?.icloudBooks ?? []}
						result={openResult}
						open={openBook}
						dismiss={() => setOpenResult(undefined)}
					/>
				)}
				{hasInitialize && openResult?.kind === 'empty' && openResult.root ? (
					<Initialize root={openResult.root} close={() => setOpenResult(undefined)} opened={setOpenResult} />
				) : modal && book ? (
					modal.kind === 'structure' ? (
						<StructureInput
							action={modal.action}
							path={modal.path}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							submit={async (input) => {
								if (!(await docs.saveAll())) {
									throw new Error(zh.assistantSaveFailed);
								}
								const result = await window.novel.structure.create(input);
								if (result.renames) {
									docs.remap(result.renames);
								}
								if (result.error) {
									setError(result.error);
								}
								if (result.path) {
									await docs.open(result.path);
								}
								return true;
							}}
						/>
					) : modal.kind === 'trashConfirm' ? (
						<TrashDialog
							preview={modal.preview}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							submit={() => {
								void confirmTrash();
							}}
						/>
					) : modal.kind === 'icloudConfirm' ? (
						<Popover
							title={zh.saveToICloud}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							submit={() => {
								void confirmSaveToICloud();
							}}
						>
							<p>{zh.saveToICloudConfirm(book.root.split('/').pop() ?? book.name)}</p>
						</Popover>
					) : modal.kind === 'search' ? (
						<Search close={() => replaceModal(undefined)} />
					) : modal.kind === 'quickOpen' ? (
						<QuickOpen close={() => replaceModal(undefined)} />
					) : modal.kind === 'conflictCopyDiff' ? (
						<ConflictCopyOverlay
							diff={modal.diff}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							blockReason={docs.conflictBlockReason}
							onRefresh={refreshConflict}
							onResolved={docs.closeRemoved}
							onError={setError}
						/>
					) : modal.kind === 'snapshotHistory' ? (
						<SnapshotHistoryOverlay
							records={modal.records}
							busy={reverting}
							close={() => replaceModal(undefined)}
							onDiff={(record, path) => loadSnapshotDiff(record, path, modal.records)}
							onRevert={(record, mode) => replaceModal({ kind: 'snapshotRevertConfirm', record, mode, returnHistory: modal.records })}
						/>
					) : modal.kind === 'snapshotRevertConfirm' ? (
						<SnapshotRevertConfirmOverlay
							mode={modal.mode}
							busy={reverting}
							close={() => replaceModal(modal.returnHistory ? { kind: 'snapshotHistory', records: modal.returnHistory } : undefined)}
							confirm={() => {
								void confirmRevert(modal.record);
							}}
						/>
					) : modal.kind === 'snapshotRevertBlocked' ? (
						<SnapshotBlockedOverlay files={modal.files} close={() => replaceModal(undefined)} />
					) : modal.kind === 'diff' ? (
						<DiffOverlay
							diff={modal.diff}
							close={() => replaceModal(modal.returnHistory ? { kind: 'snapshotHistory', records: modal.returnHistory } : undefined)}
							open={(path) => {
								replaceModal(undefined);
								void docs.open(path).catch((err) => setError(errorMessage(err)));
							}}
						/>
					) : modal.kind === 'loreCreate' ? (
						<NewLoreDialog
							initialType={modal.initialType}
							types={loreTypes}
							entries={reference.entries}
							loreGlobs={(initial?.settings ?? defaults)['files.lore']}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							submit={async (name, type) => {
								if (!(await docs.saveAll())) {
									return false;
								}
								await docs.open(await window.novel.reference.create(name, type));
								setError('');
								return true;
							}}
							fail={setError}
						/>
					) : (
						<LoreFieldDialog
							edit={modal.edit}
							types={loreTypes}
							close={() => {
								replaceModal(undefined);
								docs.focus();
							}}
							submit={async (value) => {
								const edit = modal.edit;
								if (edit.kind === 'type' && !value.trim()) {
									return false;
								}
								if (!(await docs.saveAll())) {
									return false;
								}
								await window.novel.reference.set(edit.entry.id, edit.kind, edit.kind === 'aliases' ? parseAliases(value) : value.trim());
								return true;
							}}
						/>
					)
				) : null}
				{initial ? (
					<StatusBar
						status={initial.usage}
						document={active}
						subscribeCursor={docs.subscribeCursor}
						getCursor={docs.getCursor}
						subscribeDocs={docs.subscribeDocs}
						getDocVersion={docs.getDocVersion}
						getWordsSnapshot={docs.getWordsSnapshot}
						toggle={() => {
							if (initial.usage.missingKey) {
								void window.novel.settings.open();
							} else {
								void window.novel.settings.set('enabled', !initial.settings.enabled);
							}
						}}
					/>
				) : null}
				{savingICloud ? (
					<BlockingOverlay text={zh.savingToICloud} />
				) : trashing ? (
					<BlockingOverlay text={zh.movingToTrash} />
				) : closing ? (
					<BlockingOverlay text={zh.closingWindow} />
				) : null}
			</div>
		</WorkspaceContext>
	);
}
function isChapter(node: Book['tree'], path: string): boolean {
	return (node.kind === 'chapter' && node.path === path) || node.children.some((child) => isChapter(child, path));
}
