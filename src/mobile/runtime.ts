// Portable mobile runtime implementing the full AppAPI (`window.novel`) and
// MobileHostAPI (`window.novelMobile`) on top of IosNativeBridge, reusing
// src/core/* and src/llm/* identically to the Mac desktop app.

import { ApiAssistant, type BookHostAdapter } from '../core/apiAssistant';
import type { AssistantEvent, AssistantState } from '../shared/assistant';
import type {
	AppAPI,
	Book,
	BookTabItem,
	Bootstrap,
	DiskFile,
	ListedBook,
	MenuCommand,
	OpenResult,
	PlusMenuData,
	SessionState,
	SettingKey,
	Settings,
	TabBarState,
	UsageStatus,
	WordsSnapshot,
	WordsUpdate,
} from '../shared/api';
import { isCompletionSettingKey } from '../shared/defaults';
import { errorMessage } from '../shared/errors';
import { assistantMessages as m, zh } from '../shared/strings';
import {
	MobileBookIndex,
	mobileBookEntries,
	mobileBookNames,
	mobileCopyBookToICloud,
	mobileCreateLore,
	mobileCreateStructure,
	mobileExecuteTrash,
	mobileInitialization,
	mobileInitialize,
	mobileOpenCompanion,
	mobilePrepareOpen,
	mobileQuickItems,
	mobileReadConflictDiff,
	mobileReferenceData,
	mobileRenameBook,
	mobileRenamePlan,
	mobileResolveConflictCopy,
	mobileSearchBook,
	mobileSetLoreField,
	mobileStructureSuggestion,
	mobileTrashPlan,
	readBridgeBytes,
} from './bookIndex';
import type { IosEnvironment, IosNativeBridge } from './bridgeTypes';
import { resolveMobileProviderKey } from './buoys';
import { MobileCompletionService } from './completion';
import {
	MobileBookSnapshots,
	mobileBookId,
	MobileSettingsStore,
	MobileUsageStore,
	MobileWindowStore,
	MobileWordCountStore,
	shouldRecordRevert,
} from './stores';
import { createBridgeHttpTransport, dirnamePath, joinPath, normalizePosixPath, validateBookPath } from './utils';

export interface MobileHostAPI {
	environment(): Promise<IosEnvironment>;
	listLocalBooks(): Promise<ListedBook[]>;
	createBook(input: { name: string; location: 'local' | 'icloud' }): Promise<OpenResult>;
	pickExistingFolder(): Promise<OpenResult>;
	openNewBookSheet(): void;
	onNewBookSheetRequested(listener: () => void): () => void;
	activeRenderKey(): number;
	onActiveTabChanged(listener: (renderKey: number) => void): () => void;
	onSettingsOpenRequested(listener: () => void): () => void;
	onFocusChanged(listener: (focused: boolean) => void): () => void;
	triggerManualContinuation(): void;
	closeSettings(): void;
}

export interface MobileRuntime {
	api: AppAPI;
	mobile: MobileHostAPI;
	dispose(): Promise<void>;
}

interface MobileBookTab {
	id: number;
	renderKey: number;
	kind: 'book' | 'welcome';
	root?: string;
	title: string;
	index?: MobileBookIndex;
	assistant?: ApiAssistant;
	unsubIndex?: () => void;
	unsubFile?: () => void;
	unsubAssistant?: () => void;
	openResult?: OpenResult;
	notice?: string;
}

const EMPTY_ASSISTANT_STATE: AssistantState = { items: [], busy: false, status: '', options: [] };
const FLUSH_TIMEOUT_MS = 2000;

export async function createMobileRuntime(bridge: IosNativeBridge): Promise<MobileRuntime> {
	const env = await bridge.getEnvironment();
	const settingsStore = new MobileSettingsStore(bridge);
	const usageStore = new MobileUsageStore(bridge);
	const wordStore = new MobileWordCountStore(bridge);
	const windowStore = new MobileWindowStore(bridge);
	await Promise.all([settingsStore.load(), usageStore.loadSafe(), windowStore.load()]);

	const tabs: MobileBookTab[] = [];
	let nextId = 1;
	let nextRenderKey = 1;
	let activeId = 0;
	let focusMode = false;
	let closing = false;
	let locked = false;
	const busyBooks = new Set<string>();
	let flushResolver: ((saved: boolean) => void) | undefined;

	// Event listener registries
	const tabListeners = new Set<(state: TabBarState) => void>();
	const activeTabListeners = new Set<(renderKey: number) => void>();
	const settingsOpenListeners = new Set<() => void>();
	const newBookSheetListeners = new Set<() => void>();
	const focusListeners = new Set<(enabled: boolean) => void>();
	const closingListeners = new Set<(value: boolean) => void>();
	const settingsListeners = new Set<(settings: Settings) => void>();
	const usageListeners = new Set<(status: UsageStatus) => void>();
	const reportListeners = new Set<() => void>();
	const buoyListeners = new Set<(root: string) => void>();
	const openResultListeners = new Set<(result: OpenResult) => void>();
	const bookChangedListeners = new Set<(book: Book) => void>();
	const fileChangedListeners = new Set<(file: DiskFile) => void>();
	const wordsChangedListeners = new Set<(update: WordsUpdate) => void>();
	const icloudChangedListeners = new Set<(books: ListedBook[]) => void>();
	const assistantListeners = new Set<(event: AssistantEvent) => void>();
	const commandListeners = new Set<(command: MenuCommand) => void>();
	const noticeListeners = new Set<(message: string) => void>();

	const activeTab = (): MobileBookTab => tabs.find((tab) => tab.id === activeId) ?? tabs[0];

	const tabBarState = (): TabBarState => ({
		tabs: tabs.map((tab): BookTabItem => ({
			id: tab.id,
			kind: tab.kind,
			...(tab.root ? { root: tab.root } : {}),
			title: tab.title,
			active: tab.id === activeId,
		})),
		locked,
		theme: settingsStore.get()['appearance.theme'],
	});

	const emitTabBar = () => {
		const state = tabBarState();
		tabListeners.forEach((listener) => listener(state));
	};

	const emitActiveRender = () => {
		const current = activeTab();
		if (current) {
			activeTabListeners.forEach((listener) => listener(current.renderKey));
		}
	};

	const emitNotice = (message: string) => {
		noticeListeners.forEach((listener) => listener(message));
	};

	const emitCommand = (command: MenuCommand) => {
		commandListeners.forEach((listener) => listener(command));
	};

	const setLocked = (value: boolean) => {
		if (locked !== value) {
			locked = value;
			emitTabBar();
		}
	};

	const setClosing = (value: boolean) => {
		if (closing !== value) {
			closing = value;
			closingListeners.forEach((listener) => listener(value));
		}
	};

	const emitWordsFor = (index: MobileBookIndex) => {
		const update: WordsUpdate = {
			root: index.root,
			todayWords: wordStore.today(index.root, settingsStore.get()['editor.dayStartHour']),
			chapterWords: index.chapterWordCounts(),
		};
		wordsChangedListeners.forEach((listener) => listener(update));
	};

	const requestFlush = async (): Promise<boolean> => {
		if (commandListeners.size === 0) {
			return true;
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const done = (saved: boolean) => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					if (flushResolver === done) {
						flushResolver = undefined;
					}
					resolve(saved);
				}
			};
			flushResolver = done;
			const timer = setTimeout(() => done(true), FLUSH_TIMEOUT_MS);
			emitCommand('flush');
		});
	};

	const isAssistantBusy = (root: string): boolean => {
		const norm = normalizePosixPath(root);
		const tab = tabs.find((item) => item.root === norm);
		return tab?.assistant?.isBusy() ?? false;
	};

	const snapshots = new MobileBookSnapshots(
		bridge,
		() => settingsStore.get(),
		(root) => isAssistantBusy(root),
		(root, message) => {
			if (activeTab()?.root === normalizePosixPath(root)) {
				emitNotice(message);
			}
		},
	);

	const completion = new MobileCompletionService(bridge, settingsStore, usageStore);
	completion.beforeWrite = (root, work) => snapshots.beforeWrite(root, work);
	completion.onChanged = (status) => {
		usageListeners.forEach((listener) => listener(status));
	};
	completion.onReportChanged = () => {
		reportListeners.forEach((listener) => listener());
	};
	completion.onPositionChanged = (root) => {
		buoyListeners.forEach((listener) => listener(root));
	};

	const createAssistantForTab = (tab: MobileBookTab, index: MobileBookIndex): ApiAssistant => {
		const root = index.root;
		const sessionRelPath = `assistant/${mobileBookId(root)}.json`;
		const adapter: BookHostAdapter = {
			names: async () => mobileBookNames(index),
			settings: () => settingsStore.get(),
			getKey: async (provider) => (await resolveMobileProviderKey(bridge, provider)).apiKey,
			hasKey: async (provider) => (await resolveMobileProviderKey(bridge, provider)).hasKey,
			transportFor: (provider) => createBridgeHttpTransport(bridge, provider),
			stat: async (relPath) => {
				const full = relPath ? joinPath(root, relPath) : root;
				const st = await bridge.fsLstat(full);
				return {
					exists: st.exists,
					isFile: st.isFile,
					isDirectory: st.isDirectory,
					isSymbolicLink: st.isSymbolicLink,
				};
			},
			readdir: async (relPath) => {
				const full = relPath ? joinPath(root, relPath) : root;
				return bridge.fsReaddir(full);
			},
			readBytes: async (relPath) => readBridgeBytes(bridge, joinPath(root, relPath)),
			writeTextAtomic: async (relPath, text) => {
				const full = joinPath(root, relPath);
				const parent = dirnamePath(full);
				if (parent) {
					await bridge.fsMkdir(parent, true);
				}
				await bridge.fsWriteFileAtomic(full, { utf8: text });
			},
			moveExclusive: async (fromPath, toPath) => {
				const fromFull = joinPath(root, fromPath);
				const toFull = joinPath(root, toPath);
				const parent = dirnamePath(toFull);
				if (parent) {
					await bridge.fsMkdir(parent, true);
				}
				await bridge.fsRenameExclusive(fromFull, toFull);
			},
			trash: async (relPath) => {
				await bridge.fsTrash(joinPath(root, relPath));
			},
			beforeTurn: (work) => snapshots.beforeWrite(root, work),
			beginTurnSnapshot: (title) => snapshots.store(root).begin({ kind: 'turn', title }),
			finishTurnSnapshot: (id) => snapshots.store(root).finish(id),
			isReverting: () => snapshots.isReverting(root),
			loadSession: async () => (await bridge.appDataRead(sessionRelPath)) ?? undefined,
			saveSession: async (json) => bridge.appDataWriteAtomic(sessionRelPath, json),
			recordUsage: async (modelKey, usage, cost) => {
				await usageStore.add(modelKey, usage, cost);
			},
			loadSelectedOptions: () => settingsStore.selectedApiOptions(),
			saveSelectedOptions: (selected) => settingsStore.setSelectedApiOptions(selected),
			onFilesChanged: async (paths) => {
				await index.refreshPaths(paths);
				await wordStore.recordTotal(root, index.totalChapterWords());
				if (activeTab()?.id === tab.id) {
					emitWordsFor(index);
				}
			},
			openLink: async (href) => {
				if (/^https?:\/\//i.test(href)) {
					await bridge.openExternalUrl?.(href);
				}
			},
		};
		return new ApiAssistant(adapter);
	};

	const attachBookToTab = async (tab: MobileBookTab, index: MobileBookIndex, notice?: string): Promise<void> => {
		tab.unsubIndex?.();
		tab.unsubFile?.();
		tab.unsubAssistant?.();
		tab.kind = 'book';
		tab.root = index.root;
		tab.title = index.title;
		tab.index = index;
		tab.openResult = undefined;
		tab.notice = notice;
		tab.renderKey = nextRenderKey++;

		await wordStore.openBook(index.root, index.totalChapterWords());
		await snapshots.open(index.root);
		const assistant = createAssistantForTab(tab, index);
		await assistant.load();
		tab.assistant = assistant;

		tab.unsubIndex = index.onChanged((book) => {
			if (tab.title !== book.name) {
				tab.title = book.name;
				emitTabBar();
			}
			void wordStore.recordTotal(index.root, index.totalChapterWords()).then(() => {
				if (activeTab()?.id === tab.id) {
					emitWordsFor(index);
				}
			});
			if (activeTab()?.id === tab.id) {
				bookChangedListeners.forEach((listener) => listener(book));
			}
		});
		tab.unsubFile = index.onFileChanged((file) => {
			if (activeTab()?.id === tab.id) {
				fileChangedListeners.forEach((listener) => listener(file));
			}
		});
		tab.unsubAssistant = assistant.onChanged((event) => {
			if (activeTab()?.id === tab.id) {
				assistantListeners.forEach((listener) => listener(event));
			}
		});
	};

	const detachTabResources = async (tab: MobileBookTab, recordClosingSnapshot: boolean): Promise<void> => {
		tab.unsubIndex?.();
		tab.unsubFile?.();
		tab.unsubAssistant?.();
		tab.unsubIndex = undefined;
		tab.unsubFile = undefined;
		tab.unsubAssistant = undefined;
		if (tab.assistant) {
			await tab.assistant.dispose();
			tab.assistant = undefined;
		}
		if (tab.root) {
			completion.disposeOwner(String(tab.id));
			await completion.closeBook(tab.root);
			if (recordClosingSnapshot) {
				await snapshots.close(tab.root);
			}
		}
		if (tab.index) {
			tab.index.dispose();
			tab.index = undefined;
		}
	};

	const ensureWelcomeTab = (): MobileBookTab => {
		const tab: MobileBookTab = {
			id: nextId++,
			renderKey: nextRenderKey++,
			kind: 'welcome',
			title: zh.welcome,
		};
		tabs.push(tab);
		activeId = tab.id;
		return tab;
	};

	// Reopen previously open books on startup.
	for (const savedRoot of [...windowStore.value.open]) {
		try {
			const st = await bridge.fsStat(savedRoot);
			if (!st.exists || !st.isDirectory) {
				await windowStore.closed(savedRoot);
				continue;
			}
			const prepared = await mobilePrepareOpen(bridge, savedRoot, settingsStore.get(), env.icloudContainerPath, true);
			if (!prepared.index) {
				await windowStore.closed(savedRoot);
				continue;
			}
			const tab: MobileBookTab = {
				id: nextId++,
				renderKey: nextRenderKey++,
				kind: 'book',
				root: prepared.index.root,
				title: prepared.index.title,
			};
			tabs.push(tab);
			await attachBookToTab(tab, prepared.index);
		} catch {
			await windowStore.closed(savedRoot);
		}
	}

	if (!tabs.length) {
		ensureWelcomeTab();
	} else {
		const activeMatch = windowStore.value.active ? tabs.find((item) => item.root === windowStore.value.active) : undefined;
		activeId = activeMatch?.id ?? tabs[0].id;
	}

	const currentBookTab = (): MobileBookTab & { root: string; index: MobileBookIndex } => {
		const tab = activeTab();
		if (!tab || tab.kind !== 'book' || !tab.root || !tab.index) {
			throw new Error(zh.missingBook);
		}
		return tab as MobileBookTab & { root: string; index: MobileBookIndex };
	};

	const runExclusiveBookOp = async <T>(root: string, work: () => Promise<T>): Promise<T> => {
		const norm = normalizePosixPath(root);
		if (busyBooks.has(norm)) {
			throw new Error(zh.bookOperationBusy);
		}
		busyBooks.add(norm);
		setLocked(true);
		try {
			return await work();
		} finally {
			busyBooks.delete(norm);
			setLocked(busyBooks.size > 0);
		}
	};

	const openRootInMode = async (
		rawRoot: string | undefined,
		selected = false,
		openInNewTab = false,
	): Promise<OpenResult> => {
		let target = rawRoot;
		if (!target) {
			const picked = await bridge.pickFolder();
			if (!picked) {
				return { kind: 'cancelled' };
			}
			target = picked;
		}
		const norm = normalizePosixPath(target);
		const existing = tabs.find((tab) => tab.root === norm);
		if (existing) {
			if (existing.id !== activeId) {
				await selectTab(existing.id);
			}
			return { kind: 'opened' };
		}

		let prepared;
		try {
			prepared = await mobilePrepareOpen(bridge, norm, settingsStore.get(), env.icloudContainerPath, selected);
		} catch (error) {
			return { kind: 'error', message: errorMessage(error) };
		}

		if (prepared.roots) {
			const res: OpenResult = { kind: 'choices', roots: prepared.roots };
			const current = activeTab();
			if (current) {
				current.openResult = res;
			}
			openResultListeners.forEach((listener) => listener(res));
			return res;
		}
		if (prepared.initialize) {
			const res: OpenResult = { kind: 'empty', root: prepared.root };
			const current = activeTab();
			if (current) {
				current.openResult = res;
			}
			openResultListeners.forEach((listener) => listener(res));
			return res;
		}
		const index = prepared.index!;
		const current = activeTab();
		if (current && current.kind === 'book') {
			await requestFlush();
		}
		let targetTab: MobileBookTab;
		if (!openInNewTab && current && current.kind === 'welcome') {
			targetTab = current;
		} else {
			targetTab = {
				id: nextId++,
				renderKey: nextRenderKey++,
				kind: 'book',
				root: index.root,
				title: index.title,
			};
			tabs.push(targetTab);
		}
		await attachBookToTab(targetTab, index);
		activeId = targetTab.id;
		await windowStore.opened(index.root);
		emitTabBar();
		emitActiveRender();
		return { kind: 'opened' };
	};

	const selectTab = async (id: number): Promise<void> => {
		if (locked || id === activeId) {
			return;
		}
		const target = tabs.find((tab) => tab.id === id);
		if (!target) {
			return;
		}
		await requestFlush();
		activeId = target.id;
		await windowStore.setActive(target.root);
		emitTabBar();
		emitActiveRender();
	};

	const closeTab = async (id?: number): Promise<void> => {
		if (locked) {
			return;
		}
		const targetId = id ?? activeId;
		const idx = tabs.findIndex((tab) => tab.id === targetId);
		if (idx < 0) {
			return;
		}
		const target = tabs[idx];
		if (target.kind === 'welcome') {
			return;
		}
		if (target.id === activeId) {
			setClosing(true);
			const saved = await requestFlush();
			setClosing(false);
			if (!saved) {
				emitNotice(zh.assistantSaveFailed);
				return;
			}
		}
		if (target.assistant?.isBusy()) {
			await target.assistant.stop();
		}
		await detachTabResources(target, true);
		tabs.splice(idx, 1);
		if (target.root) {
			await windowStore.closed(target.root);
		}
		if (!tabs.length) {
			ensureWelcomeTab();
		} else if (activeId === target.id) {
			const nextTab = tabs[Math.min(idx, tabs.length - 1)];
			activeId = nextTab.id;
			await windowStore.setActive(nextTab.root);
		}
		emitTabBar();
		emitActiveRender();
	};

	const listICloudEntries = async (): Promise<ListedBook[]> => {
		if (!env.icloudAvailable) {
			return [];
		}
		const roots = await bridge.listICloudBooks();
		return mobileBookEntries(bridge, roots, env.icloudContainerPath);
	};

	const listLocalEntries = async (): Promise<ListedBook[]> => {
		const [localRoots, externalRoots] = await Promise.all([bridge.listLocalBooks(), bridge.listExternalBookBookmarks()]);
		const seen = new Set<string>();
		const combined: string[] = [];
		for (const r of [...localRoots, ...externalRoots]) {
			const norm = normalizePosixPath(r);
			if (!seen.has(norm)) {
				seen.add(norm);
				combined.push(norm);
			}
		}
		return mobileBookEntries(bridge, combined, env.icloudContainerPath);
	};

	const listRecentEntries = async (): Promise<ListedBook[]> => {
		return mobileBookEntries(bridge, windowStore.value.recent, env.icloudContainerPath);
	};

	// Subscribe to native push events (FS changes, iCloud sync updates, app backgrounding).
	const offNativeEvents = bridge.onEvent((event) => {
		if (event.type === 'bookFilesChanged') {
			const normRoot = normalizePosixPath(event.root);
			const tab = tabs.find((item) => item.root === normRoot);
			if (tab?.index) {
				const task = event.paths?.length ? tab.index.refreshPaths(event.paths) : tab.index.refreshAll();
				void task.catch((err) => console.error('Failed to refresh native book change:', err));
			}
		} else if (event.type === 'icloudBooksChanged') {
			void mobileBookEntries(bridge, event.roots, env.icloudContainerPath)
				.then((entries) => {
					icloudChangedListeners.forEach((listener) => listener(entries));
				})
				.catch(() => {});
		} else if (event.type === 'appLifecycle') {
			if (event.state === 'willResignActive' || event.state === 'didEnterBackground') {
				emitCommand('blur');
				void requestFlush().then(() => snapshots.drain());
			}
		}
	});

	const api: AppAPI = {
		structure: {
			plan: async (root, language) => (await mobileInitialization(bridge, root, language, settingsStore.get())).items,
			initialize: async (root, language, selected) => {
				try {
					await mobileInitialize(bridge, root, language, selected, settingsStore.get());
					return await openRootInMode(root, true, false);
				} catch (error) {
					return { kind: 'error', message: errorMessage(error) };
				}
			},
			suggest: async (action, nodePath) => mobileStructureSuggestion(currentBookTab().index, action, nodePath),
			create: async (input) => {
				const tab = currentBookTab();
				if (input.action === 'rename') {
					return runExclusiveBookOp(tab.root, async () => {
						if (tab.assistant?.isBusy()) {
							throw new Error(zh.renameBusy);
						}
						await completion.closeBook(tab.root);
						return snapshots.write(tab.root, async () => {
							const plan = await mobileRenamePlan(tab.index, input.path!, input.name);
							if (!plan.length) {
								return { renames: [] };
							}
							return tab.index.exclusive(() => mobileRenameBook(tab.index, plan));
						});
					});
				}
				return snapshots.write(tab.root, async () => ({
					path: await mobileCreateStructure(tab.index, input),
				}));
			},
			trashPlan: async (target) => mobileTrashPlan(currentBookTab().index, target),
			trash: async (plan) => {
				const tab = currentBookTab();
				return runExclusiveBookOp(tab.root, async () => {
					if (tab.assistant?.isBusy()) {
						throw new Error(zh.trashBusy);
					}
					await completion.closeBook(tab.root);
					return snapshots.write(tab.root, () => tab.index.exclusive(() => mobileExecuteTrash(tab.index, plan)));
				});
			},
		},
		search: {
			find: async (query) => mobileSearchBook(currentBookTab().index, query),
		},
		assistant: {
			state: async () => {
				const tab = activeTab();
				return tab?.assistant ? tab.assistant.state() : EMPTY_ASSISTANT_STATE;
			},
			probe: async () => {
				const tab = activeTab();
				return tab?.assistant ? tab.assistant.probe() : false;
			},
			send: async (text, context) => {
				const tab = currentBookTab();
				return tab.assistant!.send(text, context);
			},
			setOption: async (id, value) => {
				const tab = activeTab();
				return tab?.assistant ? tab.assistant.setOption(id, value) : false;
			},
			stop: async () => {
				const tab = activeTab();
				await tab?.assistant?.stop();
			},
			newSession: async () => {
				const tab = activeTab();
				await tab?.assistant?.newSession();
			},
			answer: async (id, allow) => {
				const tab = activeTab();
				await tab?.assistant?.answer(id, allow);
			},
			openLink: async (href) => {
				const tab = activeTab();
				await tab?.assistant?.openLink(href);
			},
			onChanged: (listener) => {
				assistantListeners.add(listener);
				return () => {
					assistantListeners.delete(listener);
				};
			},
		},
		snapshots: {
			history: async () => snapshots.history(currentBookTab().root),
			diff: async (record, filePath) => snapshots.diff(currentBookTab().root, record, filePath),
			revert: async (record) => {
				const tab = currentBookTab();
				const outcome = await snapshots.revert(tab.root, record, async (reverted) => {
					if (reverted.record?.changes?.length && tab.assistant) {
						const store = snapshots.store(tab.root);
						if (await shouldRecordRevert(tab.assistant.hasConversation(), reverted.target, (id) => store.get(id))) {
							await tab.assistant.recordRevert(reverted.target, reverted.record);
						}
					}
				});
				if (!outcome.blocked.length && outcome.record?.changes?.length) {
					await tab.index.refreshPaths(outcome.record.changes.map((c) => c.path));
					await wordStore.recordTotal(tab.root, tab.index.totalChapterWords());
					emitWordsFor(tab.index);
				}
				return {
					blocked: outcome.blocked,
					...(outcome.noop && {
						noop: true,
						message: outcome.target.kind === 'turn' ? m.noRevert : m.noSnapshotRevert,
					}),
				};
			},
		},
		book: {
			reveal: async (relPath) => {
				const tab = currentBookTab();
				const clean = relPath ? validateBookPath(relPath) : '';
				await bridge.revealPath(clean ? joinPath(tab.root, clean) : tab.root);
			},
			renameTitle: async (title) => {
				const tab = currentBookTab();
				await snapshots.write(tab.root, () => tab.index.setTitle(title));
			},
			open: (root, selected) => openRootInMode(root, selected, false),
			saveToICloud: async () => {
				const tab = currentBookTab();
				const oldRoot = tab.root;
				await runExclusiveBookOp(oldRoot, async () => {
					if (tab.assistant?.isBusy()) {
						throw new Error(zh.saveToICloudBusy);
					}
					if (tab.index.book.conflicts.length) {
						throw new Error(zh.assistantSaveFailed);
					}
					const targetRoot = await mobileCopyBookToICloud(bridge, oldRoot, env.icloudContainerPath);
					const prepared = await mobilePrepareOpen(bridge, targetRoot, settingsStore.get(), env.icloudContainerPath, true);
					if (!prepared.index) {
						throw new Error(zh.missingBook);
					}
					await detachTabResources(tab, false);
					await windowStore.replaceBook(oldRoot, targetRoot);
					await attachBookToTab(tab, prepared.index, zh.savedToICloud(oldRoot));
					emitTabBar();
					emitActiveRender();
				});
			},
			watchICloud: () => listICloudEntries(),
			unwatchICloud: () => {},
			onICloudChanged: (listener) => {
				icloudChangedListeners.add(listener);
				return () => {
					icloudChangedListeners.delete(listener);
				};
			},
			read: async (relPath) => currentBookTab().index.read(relPath),
			save: async (relPath, text, base, force) => {
				const tab = currentBookTab();
				const result = await snapshots.write(
					tab.root,
					() => tab.index.save(relPath, text, base, force),
					(res) => res.saved,
				);
				if (result.saved) {
					await wordStore.recordTotal(tab.root, tab.index.totalChapterWords());
					emitWordsFor(tab.index);
				}
				return result;
			},
			conflictDiff: async (relPath) => mobileReadConflictDiff(currentBookTab().index, relPath),
			resolveConflict: async (input) => {
				const tab = currentBookTab();
				const res = await mobileResolveConflictCopy(tab.index, snapshots, input);
				if (res.ok) {
					await wordStore.recordTotal(tab.root, tab.index.totalChapterWords());
					emitWordsFor(tab.index);
				}
				return res;
			},
			onOpenResult: (listener) => {
				openResultListeners.add(listener);
				return () => {
					openResultListeners.delete(listener);
				};
			},
			onChanged: (listener) => {
				bookChangedListeners.add(listener);
				return () => {
					bookChangedListeners.delete(listener);
				};
			},
			onFileChanged: (listener) => {
				fileChangedListeners.add(listener);
				return () => {
					fileChangedListeners.delete(listener);
				};
			},
			onWordsChanged: (listener) => {
				wordsChangedListeners.add(listener);
				return () => {
					wordsChangedListeners.delete(listener);
				};
			},
		},
		completion: {
			request: async (input) => {
				const tab = currentBookTab();
				return completion.request(String(tab.id), tab.index, input);
			},
			cancel: (id) => {
				const tab = activeTab();
				if (tab) {
					completion.cancel(String(tab.id), id);
				}
			},
		},
		settings: {
			get: async () => settingsStore.get(),
			set: async <K extends SettingKey>(key: K, value: Settings[K]) => {
				await settingsStore.set(key, value);
				const updated = settingsStore.get();
				if (key === 'appearance.theme') {
					emitTabBar();
				}
				if (key === 'editor.dayStartHour') {
					const tab = activeTab();
					if (tab?.index) {
						emitWordsFor(tab.index);
					}
				}
				if (key.startsWith('files.')) {
					for (const tab of tabs) {
						if (tab.index) {
							await tab.index.reconfigure(updated);
						}
					}
				}
				if (key === 'snapshots.intervalMinutes') {
					await snapshots.reconfigure();
				}
				if (key.startsWith('assistant.') || key === 'provider' || key.endsWith('.model') || key === 'openaiCompatible.baseUrl') {
					for (const tab of tabs) {
						await tab.assistant?.refreshOptions();
					}
				}
				if (isCompletionSettingKey(key)) {
					completion.settingsChanged();
				}
				settingsListeners.forEach((listener) => listener(updated));
			},
			open: async () => {
				settingsOpenListeners.forEach((listener) => listener());
			},
			info: async () => ({
				appName: env.appName,
				version: env.version,
				icloudAvailable: env.icloudAvailable,
				icloudFolderName: env.icloudContainerPath ? 'hebi8L' : '',
				icloudBooksPath: env.icloudContainerPath,
			}),
			revealICloud: async () => {
				if (env.icloudAvailable && env.icloudContainerPath) {
					await bridge.revealPath(env.icloudContainerPath);
				}
			},
			onChanged: (listener) => {
				settingsListeners.add(listener);
				return () => {
					settingsListeners.delete(listener);
				};
			},
		},
		secrets: {
			has: (provider) => bridge.secretsHas(provider),
			set: async (provider, key) => {
				await bridge.secretsSet(provider, key);
				completion.settingsChanged();
				for (const tab of tabs) {
					await tab.assistant?.refreshOptions();
				}
			},
			clear: async (provider) => {
				await bridge.secretsClear(provider);
				completion.settingsChanged();
				for (const tab of tabs) {
					await tab.assistant?.refreshOptions();
				}
			},
		},
		usage: {
			onChanged: (listener) => {
				usageListeners.add(listener);
				return () => {
					usageListeners.delete(listener);
				};
			},
		},
		window: {
			focus: async (enabled) => {
				focusMode = enabled;
				focusListeners.forEach((listener) => listener(enabled));
			},
			onFocusChanged: (listener) => {
				focusListeners.add(listener);
				return () => {
					focusListeners.delete(listener);
				};
			},
			onClosingChanged: (listener) => {
				closingListeners.add(listener);
				return () => {
					closingListeners.delete(listener);
				};
			},
			bootstrap: async (): Promise<Bootstrap> => {
				const tab = activeTab();
				const [icloudBooks, recent] = await Promise.all([listICloudEntries(), listRecentEntries()]);
				const notice = tab?.notice;
				if (tab) {
					tab.notice = undefined;
				}
				const openResult = tab?.openResult;
				const words: WordsSnapshot =
					tab?.index && tab.root
						? {
								todayWords: wordStore.today(tab.root, settingsStore.get()['editor.dayStartHour']),
								chapterWords: tab.index.chapterWordCounts(),
							}
						: { todayWords: 0, chapterWords: {} };
				return {
					...(openResult ? { openResult } : {}),
					...(notice ? { notice } : {}),
					...(tab?.index ? { book: tab.index.book } : {}),
					focus: focusMode,
					closing,
					icloudAvailable: env.icloudAvailable,
					icloudBooks,
					recent,
					session: tab?.root ? windowStore.sessionOf(tab.root) : { tabs: [] },
					settings: settingsStore.get(),
					usage: completion.status(),
					words,
				};
			},
			saveSession: async (session: SessionState) => {
				const tab = activeTab();
				if (tab?.root) {
					await windowStore.saveSession(tab.root, session);
				}
			},
			flushed: (saved = true) => {
				flushResolver?.(saved);
			},
			close: () => {
				void closeTab();
			},
			onCommand: (listener) => {
				commandListeners.add(listener);
				return () => {
					commandListeners.delete(listener);
				};
			},
			onNotice: (listener) => {
				noticeListeners.add(listener);
				return () => {
					noticeListeners.delete(listener);
				};
			},
		},
		tabs: {
			state: async () => tabBarState(),
			select: (id) => selectTab(id),
			selectIndex: async (index) => {
				const target = tabs[index];
				if (target) {
					await selectTab(target.id);
				}
			},
			cycle: async (step) => {
				if (tabs.length <= 1) {
					return;
				}
				const idx = tabs.findIndex((tab) => tab.id === activeId);
				const next = tabs[(idx + step + tabs.length) % tabs.length];
				if (next) {
					await selectTab(next.id);
				}
			},
			close: (id) => closeTab(id),
			openMenu: async (): Promise<PlusMenuData> => ({
				icloudBooks: await listICloudEntries(),
				recent: await listRecentEntries(),
			}),
			closeMenu: async () => {},
			openBook: async (root) => {
				await openRootInMode(root, false, true);
			},
			onChanged: (listener) => {
				tabListeners.add(listener);
				return () => {
					tabListeners.delete(listener);
				};
			},
		},
		reference: {
			get: async () => mobileReferenceData(currentBookTab().index),
			set: async (relPath, field, value) => {
				const tab = currentBookTab();
				await snapshots.write(tab.root, () => mobileSetLoreField(tab.index, relPath, field, value));
			},
			create: async (name, type) => {
				const tab = currentBookTab();
				return snapshots.write(tab.root, () => mobileCreateLore(tab.index, name, type));
			},
			companion: async (nodePath, kind) => {
				const tab = currentBookTab();
				return snapshots.write(tab.root, () => mobileOpenCompanion(tab.index, nodePath, kind));
			},
			quick: async () => mobileQuickItems(currentBookTab().index),
		},
		buoys: {
			get: async (chapter, text) => {
				const tab = currentBookTab();
				return completion.buoys(tab.index).status(chapter, text);
			},
			act: async (chapter, action, node) => {
				const tab = currentBookTab();
				await completion.buoys(tab.index).act(chapter, action, node);
			},
			onChanged: (listener) => {
				buoyListeners.add(listener);
				return () => {
					buoyListeners.delete(listener);
				};
			},
		},
		reports: {
			get: async (kind) => completion.report(String(activeTab()?.id ?? 0), kind),
			onChanged: (listener) => {
				reportListeners.add(listener);
				return () => {
					reportListeners.delete(listener);
				};
			},
		},
	};

	const mobile: MobileHostAPI = {
		environment: async () => ({ ...env }),
		listLocalBooks: () => listLocalEntries(),
		createBook: async (input) => {
			const { root } = await bridge.createBookFolder(input);
			return openRootInMode(root, false, false);
		},
		pickExistingFolder: () => openRootInMode(undefined, false, false),
		openNewBookSheet: () => {
			newBookSheetListeners.forEach((listener) => listener());
		},
		onNewBookSheetRequested: (listener) => {
			newBookSheetListeners.add(listener);
			return () => {
				newBookSheetListeners.delete(listener);
			};
		},
		activeRenderKey: () => activeTab()?.renderKey ?? 0,
		onActiveTabChanged: (listener) => {
			activeTabListeners.add(listener);
			return () => {
				activeTabListeners.delete(listener);
			};
		},
		onSettingsOpenRequested: (listener) => {
			settingsOpenListeners.add(listener);
			return () => {
				settingsOpenListeners.delete(listener);
			};
		},
		onFocusChanged: (listener) => {
			focusListeners.add(listener);
			return () => {
				focusListeners.delete(listener);
			};
		},
		triggerManualContinuation: () => {
			emitCommand('manual');
		},
		closeSettings: () => {},
	};

	const dispose = async () => {
		offNativeEvents();
		await completion.drain();
		for (const tab of [...tabs]) {
			await detachTabResources(tab, false);
		}
		await snapshots.drain();
	};

	return { api, mobile, dispose };
}

export async function createMobileAppAPI(bridge: IosNativeBridge): Promise<AppAPI> {
	return (await createMobileRuntime(bridge)).api;
}
