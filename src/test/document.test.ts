import { errorMessage } from '../shared/errors';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { AppAPI, SaveResult, SessionState } from '../shared/api';
import { DocumentModel } from '../renderer/editor/document';
import { DocumentSession, endActiveComposition, type useDocuments } from '../renderer/editor/useDocuments';
import type { EditorHandle } from '../renderer/editor/Editor';
import { commands } from '../renderer/shell/commands';
import { ModalGeneration } from '../renderer/shell/modalGeneration';
function document(save: AppAPI['book']['save']) {
	return new DocumentModel('chapter.md', '原文', { book: { save } } as AppAPI);
}
test('a dirty document holds external changes and does not autosave over them', async () => {
	let calls = 0;
	const model = document(async () => {
		calls++;
		return { saved: true };
	});
	model.edit('我的文字');
	assert.equal(model.external({ path: model.path, text: '磁盘文字' }), 'conflict');
	await model.save();
	assert.equal(model.text, '我的文字');
	assert.equal(model.conflict, '磁盘文字');
	assert.equal(calls, 0);
	model.useDisk();
	assert.equal(model.text, '磁盘文字');
	assert.equal(model.dirty, false);
	model.dispose();
});
test('a clean document reloads the disk version', () => {
	const model = document(async () => ({ saved: true }));
	assert.equal(model.external({ path: model.path, text: '新版本' }), 'reload');
	assert.equal(model.text, '新版本');
	assert.equal(model.dirty, false);
});
test('save responses do not mark newer edits as saved; tab-switch save queues behind a running write', async () => {
	let finish!: (result: SaveResult) => void;
	const calls: string[] = [];
	const model = document(async (_path, text) => {
		calls.push(text);
		return calls.length === 1
			? new Promise((resolve) => {
					finish = resolve;
				})
			: { saved: true };
	});
	model.edit('第一笔');
	const first = model.save();
	await Promise.resolve();
	model.edit('第二笔');
	const second = model.save();
	finish({ saved: true });
	await first;
	await second;
	assert.deepEqual(calls, ['第一笔', '第二笔']);
	assert.equal(model.base, '第二笔');
	assert.equal(model.dirty, false);
	model.dispose();
});
test('an external notification during an in-flight save remains a conflict when the acknowledgement arrives', async () => {
	let finish!: (result: SaveResult) => void;
	const model = document(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	model.edit('我的文字');
	const saving = model.save();
	await Promise.resolve();
	model.external({ path: model.path, text: '外部文字' });
	finish({ saved: true });
	await saving;
	assert.equal(model.conflict, '外部文字');
	assert.equal(model.text, '我的文字');
	model.dispose();
});
test('keep mine explicitly replaces the conflicting version; a stale disk check creates a conflict', async () => {
	const calls: Array<boolean | undefined> = [];
	const model = document(async (_path, _text, _base, force) => {
		calls.push(force);
		return force ? { saved: true } : { saved: false, disk: '磁盘文字' };
	});
	model.edit('我的文字');
	await model.save();
	assert.equal(model.conflict, '磁盘文字');
	await model.save(true);
	assert.deepEqual(calls, [false, true]);
	assert.equal(model.conflict, undefined);
	assert.equal(model.base, '我的文字');
	model.dispose();
});
test('keep mine resolves an external conflict even after the old save acknowledged identical local text', async () => {
	let finish!: (result: SaveResult) => void;
	let calls = 0;
	const model = document(async () =>
		++calls === 1
			? new Promise((resolve) => {
					finish = resolve;
				})
			: { saved: true },
	);
	model.edit('我的文字');
	const saving = model.save();
	await Promise.resolve();
	model.external({ path: model.path, text: '外部文字' });
	finish({ saved: true });
	await saving;
	assert.equal(model.dirty, false);
	await model.save(true);
	assert.equal(calls, 2);
	assert.equal(model.conflict, undefined);
	model.dispose();
});
test('a second external change preserves local text while the previous conflict is unresolved', async () => {
	let finish!: (result: SaveResult) => void;
	const model = document(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	model.edit('我的文字');
	const saving = model.save();
	await Promise.resolve();
	model.external({ path: model.path, text: '磁盘一' });
	finish({ saved: true });
	await saving;
	assert.equal(model.dirty, false);
	assert.equal(model.external({ path: model.path, text: '磁盘二' }), 'conflict');
	assert.equal(model.text, '我的文字');
	assert.equal(model.conflict, '磁盘二');
	model.dispose();
});
test('composition suspends the autosave timer and defers blur saves until committed text arrives', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const written: string[] = [];
	const model = document(async (_path, text) => {
		written.push(text);
		return { saved: true };
	});
	model.edit('原文。');
	model.compositionStart();
	model.edit('原文。ni');
	t.mock.timers.tick(1200);
	await Promise.resolve();
	assert.equal(written.length, 0);
	const blur = model.save();
	await Promise.resolve();
	assert.equal(written.length, 0);
	model.compositionEnd('原文。你');
	await blur;
	assert.deepEqual(written, ['原文。你']);
	model.dispose();
});
test('composition ending restarts the one second autosave pause', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let calls = 0;
	const model = document(async () => {
		calls++;
		return { saved: true };
	});
	model.compositionStart();
	model.edit('ni');
	model.compositionEnd('你');
	t.mock.timers.tick(999);
	await Promise.resolve();
	assert.equal(calls, 0);
	t.mock.timers.tick(1);
	await model.save();
	assert.equal(calls, 1);
	model.dispose();
});
test('consecutive compositions keep waiting saves alive and the save queue continues', async () => {
	const written: string[] = [];
	const model = document(async (_path, text) => {
		written.push(text);
		return { saved: true };
	});
	model.compositionStart();
	model.edit('ni');
	const waiting = model.save();
	model.compositionStart();
	model.edit('hao');
	model.compositionEnd('你好');
	await waiting;
	model.edit('你好。');
	await model.save();
	assert.deepEqual(written, ['你好', '你好。']);
	model.dispose();
});
test('stale errors do not block closing clean documents, but edits and conflicts do', async () => {
	const model = document(async () => ({ saved: true }));
	model.error = '读取失败';
	assert.equal(model.blocksClose, false);
	model.edit('未保存');
	assert.equal(model.blocksClose, true);
	await model.save();
	model.error = '之前的错误';
	assert.equal(model.blocksClose, false);
	model.conflict = '磁盘的版本';
	assert.equal(model.blocksClose, true);
	model.useDisk();
	assert.equal(model.blocksClose, false);
	model.dispose();
});

test('file error messages omit transport prefixes', () => {
	assert.equal(
		errorMessage(new Error("Error invoking remote method 'book:read': Error: 这个文件不是 UTF-8 编码")),
		'这个文件不是 UTF-8 编码',
	);
	assert.equal(errorMessage('Error: 这个文件混用了两种换行符'), '这个文件混用了两种换行符');
});

function createSessionHarness(files: Record<string, string>, saveImpl?: AppAPI['book']['save'], flushedImpl?: (saved?: boolean) => void) {
	let sessionState: SessionState = { tabs: [] };
	let panesState: { left?: string; right?: string } | undefined;
	let lastError = '';
	const api = {
		book: {
			read: async (path: string) =>
				Object.prototype.hasOwnProperty.call(files, path) ? { path, text: files[path] } : { path, text: '', missing: true },
			save:
				saveImpl ??
				(async (path: string, text: string) => {
					files[path] = text;
					return { saved: true };
				}),
		},
		reports: {
			get: async () => '',
		},
		window: {
			saveSession: async () => {},
			flushed: (saved?: boolean) => flushedImpl?.(saved),
			close: () => {},
		},
	} as unknown as AppAPI;
	const session = new DocumentSession(api, {
		onSession: (next) => {
			sessionState = next;
		},
		onPanes: (next) => {
			panesState = next;
		},
		onError: (err) => {
			lastError = err;
		},
	});
	return { session, api, getState: () => sessionState, getPanes: () => panesState, getError: () => lastError };
}

test('DocumentSession.open merges from latest session across await save and honors last open intent', async () => {
	let releaseA!: () => void;
	const aSaving = new Promise<void>((resolve) => {
		releaseA = resolve;
	});
	let aSaveStarted!: () => void;
	const reachedASave = new Promise<void>((resolve) => {
		aSaveStarted = resolve;
	});
	const files: Record<string, string> = { 'a.md': 'A', 'b.md': 'B', 'c.md': 'C' };
	const { session } = createSessionHarness(files, async (path, text) => {
		if (path === 'a.md') {
			aSaveStarted();
			await aSaving;
		}
		files[path] = text;
		return { saved: true };
	});
	try {
		await session.open('a.md');
		session.documents.current.get('a.md')!.edit('A已改');

		// 1. While A's save is paused, concurrently open B then C: both must remain open with models and C must stay active.
		const openingB = session.open('b.md');
		await reachedASave;
		const openingC = session.open('c.md');
		await Promise.resolve();
		releaseA();
		await Promise.all([openingB, openingC]);

		assert.deepEqual(session.sessionRef.current.tabs.map((tab) => tab.path).sort(), ['a.md', 'b.md', 'c.md']);
		assert.equal(session.sessionRef.current.active, 'c.md');
		for (const tab of session.sessionRef.current.tabs) {
			assert.ok(session.documents.current.get(tab.path), `missing model for ${tab.path}`);
		}
	} finally {
		session.dispose();
	}
});

test('DocumentSession.open does not resurrect a tab closed while awaiting save, and close is idempotent under concurrency', async () => {
	let releaseA!: () => void;
	const aSaving = new Promise<void>((resolve) => {
		releaseA = resolve;
	});
	let aSaveStarted!: () => void;
	const reachedASave = new Promise<void>((resolve) => {
		aSaveStarted = resolve;
	});
	let releaseC!: () => void;
	const cSaving = new Promise<void>((resolve) => {
		releaseC = resolve;
	});
	const files: Record<string, string> = { 'a.md': 'A', 'b.md': 'B', 'c.md': 'C' };
	const { session } = createSessionHarness(files, async (path, text) => {
		if (path === 'a.md') {
			aSaveStarted();
			await aSaving;
		}
		if (path === 'c.md') {
			await cSaving;
		}
		files[path] = text;
		return { saved: true };
	});
	try {
		await session.open('a.md');
		await session.open('c.md');
		session.select('a.md');
		session.documents.current.get('a.md')!.edit('A已改');

		// Start opening B (waits on A's save); close C meanwhile.
		const openingB = session.open('b.md');
		await reachedASave;
		await session.close('c.md');
		assert.equal(session.documents.current.has('c.md'), false);

		releaseA();
		await openingB;
		assert.deepEqual(
			session.sessionRef.current.tabs.map((tab) => tab.path),
			['a.md', 'b.md'],
		);
		for (const tab of session.sessionRef.current.tabs) {
			assert.ok(session.documents.current.get(tab.path), `ghost tab without model: ${tab.path}`);
		}

		// Reopen C, edit it, and fire two concurrent close('c.md') calls + one post-close call: no throw and single dispose.
		await session.open('c.md');
		const modelC = session.documents.current.get('c.md')!;
		let disposes = 0;
		const origDispose = modelC.dispose.bind(modelC);
		modelC.dispose = () => {
			disposes++;
			origDispose();
		};
		modelC.edit('C已改');
		const closing1 = session.close('c.md');
		const closing2 = session.close('c.md');
		releaseC();
		await Promise.all([closing1, closing2]);
		await session.close('c.md');
		assert.equal(disposes, 1);
		assert.equal(session.documents.current.has('c.md'), false);
	} finally {
		session.dispose();
	}
});

test('flush and closeTab blur active LoreForm input and split editors so IME composition finishes before saving', async () => {
	const files: Record<string, string> = { '人物/林小满.md': '旧设定', '正文/第1章.md': '旧正文' };
	let flushedResult: boolean | undefined;
	let resolveFlushed!: () => void;
	const flushedDone = new Promise<void>((resolve) => {
		resolveFlushed = resolve;
	});
	const { session, api } = createSessionHarness(files, undefined, (saved) => {
		flushedResult = saved;
		resolveFlushed();
	});
	const prevWindow = (globalThis as { window?: unknown }).window;
	const prevDocument = (globalThis as { document?: unknown }).document;
	try {
		await session.open('正文/第1章.md');
		await session.open('人物/林小满.md');
		const loreModel = session.documents.current.get('人物/林小满.md')!;
		const chapterModel = session.documents.current.get('正文/第1章.md')!;

		// Focus is in LoreForm input (activeElement) while split pane chapter editor is also composing.
		loreModel.compositionStart();
		chapterModel.compositionStart();
		(globalThis as { window?: unknown }).window = { novel: api };
		(globalThis as { document?: unknown }).document = {
			activeElement: {
				blur: () => loreModel.compositionEnd('已提交设定'),
			},
		};
		session.registerHandle('正文/第1章.md', {
			view: { contentDOM: { blur: () => chapterModel.compositionEnd('已提交正文') } },
		} as unknown as EditorHandle);
		session.registerHandle('人物/林小满.md', {
			view: { contentDOM: { blur: () => {} } },
		} as unknown as EditorHandle);

		const noop = () => {};
		const cmds = commands({
			renameBook: noop,
			saveToICloud: noop,
			newChapter: noop,
			searchBook: noop,
			focus: noop,
			focusAssistant: noop,
			stopAssistant: noop,
			openSnapshots: noop,
			toggleLeft: noop,
			toggleRight: noop,
			left: noop,
			right: noop,
			quickOpen: noop,
			documents: session as unknown as ReturnType<typeof useDocuments>,
		});

		cmds.flush();
		const flushOutcome = await Promise.race([
			flushedDone.then(() => 'flushed'),
			new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 80)),
		]);
		assert.equal(flushOutcome, 'flushed');
		assert.equal(flushedResult, true);
		assert.equal(files['人物/林小满.md'], '已提交设定');
		assert.equal(files['正文/第1章.md'], '已提交正文');

		// Closing the active LoreForm tab while composing must also end composition and save instead of hanging.
		loreModel.compositionStart();
		(globalThis as { document?: unknown }).document = {
			activeElement: {
				blur: () => loreModel.compositionEnd('关标签前提交'),
			},
		};
		cmds.closeTab();
		const closed = await Promise.race([
			(async () => {
				for (let i = 0; i < 40; i++) {
					if (!session.documents.current.has('人物/林小满.md')) {
						return 'closed';
					}
					await new Promise((resolve) => setTimeout(resolve, 2));
				}
				return 'timeout';
			})(),
		]);
		assert.equal(closed, 'closed');
		assert.equal(files['人物/林小满.md'], '关标签前提交');

		// Non-editable elements such as BlockingOverlay must keep focus when flush runs.
		let overlayBlurred = false;
		endActiveComposition([{ view: { contentDOM: { blur: () => {} } } }], {
			tagName: 'DIV',
			isContentEditable: false,
			blur: () => {
				overlayBlurred = true;
			},
		});
		assert.equal(overlayBlurred, false);
	} finally {
		(globalThis as { window?: unknown }).window = prevWindow;
		(globalThis as { document?: unknown }).document = prevDocument;
		session.dispose();
	}
});

test('DocumentSession.restore skips missing files while keeping genuine empty files and clearing stale split panes', async () => {
	const files: Record<string, string> = { '正文/empty.md': '', '正文/a.md': 'A' };
	const { session, getState, getPanes, getError } = createSessionHarness(files);
	try {
		session.panesRef.current = { left: '正文/deleted.md', right: '正文/a.md' };
		await session.restore({
			tabs: [
				{ path: '正文/deleted.md', anchor: 0, head: 0 },
				{ path: '正文/empty.md', anchor: 0, head: 0 },
				{ path: '正文/a.md', anchor: 1, head: 1 },
			],
			active: '正文/deleted.md',
		});
		assert.deepEqual(
			getState().tabs.map((tab) => tab.path),
			['正文/empty.md', '正文/a.md'],
		);
		assert.equal(getState().active, '正文/empty.md');
		assert.equal(session.documents.current.has('正文/deleted.md'), false);
		assert.equal(session.documents.current.get('正文/empty.md')?.text, '');
		assert.equal(getPanes(), undefined);
		assert.equal(getError(), '');

		await session.open('正文/deleted.md');
		assert.equal(session.documents.current.has('正文/deleted.md'), false);
		assert.equal(getError(), '文件已不存在');
	} finally {
		session.dispose();
	}
});

test('external deletes auto-close clean tabs, preserve dirty edits in missing conflict, and handle keep-mine vs discard', async () => {
	const files: Record<string, string> = { 'clean.md': '干净', 'dirty.md': '原文', 'empty.md': '' };
	const saves: Array<{ path: string; text: string; force?: boolean }> = [];
	let missingOnSave = false;
	const { session, getState } = createSessionHarness(files, async (path, text, _base, force) => {
		saves.push({ path, text, force });
		if (missingOnSave && !force) {
			return { saved: false, disk: '', missing: true };
		}
		files[path] = text;
		return { saved: true };
	});
	try {
		await session.open('clean.md');
		await session.open('dirty.md');
		await session.open('empty.md');
		session.toggleSplit();
		assert.ok(session.panesRef.current);

		// Deleting a clean tab closes it automatically without conflict.
		session.external({ path: 'clean.md', text: '', missing: true });
		assert.equal(session.documents.current.has('clean.md'), false);
		assert.deepEqual(
			getState().tabs.map((tab) => tab.path),
			['dirty.md', 'empty.md'],
		);

		// Deleting a dirty tab keeps the user's text in missing-conflict mode.
		const dirty = session.documents.current.get('dirty.md')!;
		dirty.edit('未保存的正文');
		session.external({ path: 'dirty.md', text: '', missing: true });
		assert.equal(session.documents.current.has('dirty.md'), true);
		assert.equal(dirty.text, '未保存的正文');
		assert.equal(dirty.conflict, '');
		assert.equal(dirty.conflictMissing, true);
		assert.equal(dirty.blocksClose, true);

		// Non-forced save and useDisk must not overwrite or wipe local text.
		await dirty.save();
		assert.equal(saves.length, 0);
		dirty.useDisk();
		assert.equal(dirty.text, '未保存的正文');
		assert.equal(dirty.conflictMissing, true);

		// Keep mine writes with force=true and clears missing conflict.
		await dirty.save(true);
		assert.deepEqual(saves, [{ path: 'dirty.md', text: '未保存的正文', force: true }]);
		assert.equal(dirty.conflict, undefined);
		assert.equal(dirty.conflictMissing, false);
		assert.equal(dirty.dirty, false);

		// If a deleted file returns missing on non-forced save, then reappears externally, conflict updates cleanly.
		const empty = session.documents.current.get('empty.md')!;
		empty.edit('补写一点');
		missingOnSave = true;
		await empty.save();
		assert.equal(empty.conflictMissing, true);
		session.external({ path: 'empty.md', text: '外部恢复' });
		assert.equal(empty.conflictMissing, false);
		assert.equal(empty.conflict, '外部恢复');

		// Discarding a deleted dirty tab closes it without writing.
		empty.external({ path: 'empty.md', text: '', missing: true });
		assert.equal(empty.conflictMissing, true);
		const saveCountBefore = saves.length;
		session.closeRemoved('empty.md');
		assert.equal(session.documents.current.has('empty.md'), false);
		assert.equal(saves.length, saveCountBefore);
	} finally {
		session.dispose();
	}
});

test('missing-file conflict makes keep-mine and discard-and-close mutually exclusive and recovers if forced save fails', async () => {
	const files: Record<string, string> = { 'ch.md': 'old' };
	let enterSave!: () => void;
	const entered = new Promise<void>((resolve) => {
		enterSave = resolve;
	});
	let releaseSave!: () => void;
	const release = new Promise<void>((resolve) => {
		releaseSave = resolve;
	});
	let failNext = false;
	let saveCalls = 0;
	const { session } = createSessionHarness(files, async (path, text) => {
		saveCalls++;
		if (saveCalls === 1) {
			enterSave();
			await release;
		}
		if (failNext) {
			throw new Error('disk full');
		}
		files[path] = text;
		return { saved: true };
	});
	try {
		await session.open('ch.md');
		const doc = session.documents.current.get('ch.md')!;
		doc.edit('keep');
		delete files['ch.md'];
		session.external({ path: 'ch.md', text: '', missing: true });

		// Start keep-mine forced save: discard-and-close must be rejected while forced save is in flight.
		const saving = doc.save(true);
		await entered;
		assert.equal(doc.resolvingConflict, true);
		session.closeRemoved('ch.md');
		assert.equal(session.sessionRef.current.tabs.length, 1);
		assert.equal(session.documents.current.has('ch.md'), true);

		releaseSave();
		await saving;
		assert.equal(doc.resolvingConflict, false);
		assert.equal(session.sessionRef.current.tabs.length, 1);
		assert.equal(files['ch.md'], 'keep');

		// If forced save fails, resolvingConflict resets and discard-and-close becomes usable again; disposed doc never writes.
		doc.edit('retry');
		delete files['ch.md'];
		session.external({ path: 'ch.md', text: '', missing: true });
		failNext = true;
		await doc.save(true);
		assert.equal(doc.resolvingConflict, false);
		assert.equal(doc.conflictMissing, true);
		assert.equal(doc.error, 'disk full');

		failNext = false;
		session.closeRemoved('ch.md');
		assert.equal(session.sessionRef.current.tabs.length, 0);
		const callsAfterDiscard = saveCalls;
		await doc.save(true);
		assert.equal(saveCalls, callsAfterDiscard);
		assert.equal(files['ch.md'], undefined);
	} finally {
		session.dispose();
	}
});

test('DocumentSession.restore preserves transiently unreadable tabs and cursors while removing confirmed missing tabs', async () => {
	const writes: SessionState[] = [];
	const errors: string[] = [];
	let unreadable = true;
	const files: Record<string, string> = { '正文/ok.md': '正常章节' };
	const api = {
		book: {
			read: async (path: string) => {
				if (path === '正文/temp-err.md') {
					if (unreadable) {
						throw new Error('temporarily unreadable');
					}
					return { path, text: '恢复可读' };
				}
				return Object.prototype.hasOwnProperty.call(files, path) ? { path, text: files[path] } : { path, text: '', missing: true };
			},
			save: async () => ({ saved: true }),
		},
		reports: { get: async () => '' },
		window: {
			saveSession: async (next: SessionState) => {
				writes.push(next);
			},
			flushed: () => {},
			close: () => {},
		},
	} as unknown as AppAPI;

	// 1. All tabs transiently unreadable: no session write should wipe windows.json.
	const onlyErrored = new DocumentSession(api, {
		onSession: () => {},
		onPanes: () => {},
		onError: (err) => errors.push(err),
	});
	try {
		await onlyErrored.restore({ tabs: [{ path: '正文/temp-err.md', anchor: 2, head: 2 }], active: '正文/temp-err.md' });
		await new Promise((resolve) => setTimeout(resolve, 550));
		assert.equal(writes.length, 0);
		assert.equal(onlyErrored.sessionRef.current.tabs.length, 0);
		assert.equal(errors.at(-1), 'temporarily unreadable');

		// Even when blur/saveAll flushes the session, the preserved tab and cursor stay intact.
		onlyErrored.blur();
		assert.deepEqual(writes, [{ tabs: [{ path: '正文/temp-err.md', anchor: 2, head: 2 }], active: '正文/temp-err.md' }]);
	} finally {
		onlyErrored.dispose();
	}

	// 2. Mixed session: missing tab is cleaned up while transiently unreadable tab and cursor remain preserved across edits.
	writes.splice(0);
	const mixed = new DocumentSession(api, {
		onSession: () => {},
		onPanes: () => {},
		onError: () => {},
	});
	try {
		await mixed.restore({
			tabs: [
				{ path: '正文/temp-err.md', anchor: 2, head: 2 },
				{ path: '正文/ok.md', anchor: 1, head: 1 },
				{ path: '正文/deleted.md', anchor: 3, head: 3 },
			],
			active: '正文/temp-err.md',
		});
		assert.deepEqual(
			mixed.sessionRef.current.tabs.map((tab) => tab.path),
			['正文/ok.md'],
		);
		mixed.cursor('正文/ok.md', 4, 4);
		mixed.blur();
		assert.deepEqual(writes.at(-1), {
			tabs: [
				{ path: '正文/temp-err.md', anchor: 2, head: 2 },
				{ path: '正文/ok.md', anchor: 4, head: 4 },
			],
			active: '正文/temp-err.md',
		});

		// Once the file becomes readable again and the user opens it, it joins live tabs without duplication.
		unreadable = false;
		await mixed.open('正文/temp-err.md');
		mixed.blur();
		const lastWrite: SessionState | undefined = writes[writes.length - 1];
		assert.deepEqual(
			lastWrite?.tabs.map((tab) => tab.path),
			['正文/ok.md', '正文/temp-err.md'],
		);
		assert.equal(lastWrite?.active, '正文/temp-err.md');
	} finally {
		mixed.dispose();
	}
});

test('ModalGeneration invalidates late async diff callbacks when the user switches or closes the modal', () => {
	const gate = new ModalGeneration();
	const firstDiff = gate.begin();
	assert.notEqual(firstDiff, undefined);
	assert.equal(gate.pending, true);
	// Duplicate concurrent diff request is ignored while one is pending.
	assert.equal(gate.begin(), undefined);

	// User switches from SnapshotHistory to RevertConfirm: invalidates the in-flight diff request.
	gate.invalidate();
	assert.equal(gate.pending, false);
	assert.equal(gate.finish(firstDiff!), false);

	// User closes RevertConfirm, returns to SnapshotHistory, and starts a second diff request while first was late.
	const secondDiff = gate.begin();
	assert.notEqual(secondDiff, undefined);
	assert.equal(gate.finish(firstDiff!), false);
	assert.equal(gate.pending, true);
	assert.equal(gate.finish(secondDiff!), true);
	assert.equal(gate.pending, false);
});
