import { BookOpenings } from '../main/window/opening';
import { renamePlan, renameBook } from '../main/scaffold/rename';
import { movedPath } from '../shared/paths';
import type { OpenResult, DiskFile } from '../shared/api';
import nativeFs = require('node:fs');
import type { TestContext } from 'node:test';
import fs = require('node:fs/promises');
import { bookPath } from '../main/book/paths';
import { WindowStore } from '../main/window/state';
import { resolveBookRoot, restoreBooks } from '../main/window/reopen';
import { CloseGate } from '../main/window/closeGate';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { BookIndex, findStories } from '../main/book/indexer';
import { runExclusiveBookOperation, type BookLockKind } from '../main/book/exclusive';
import { copyBookToICloud } from '../main/book/icloud';
import { BookSnapshots } from '../main/assistant/snapshots';
import { BookWordsService } from '../main/book/words';
import { atomicWrite } from '../main/book/files';
import { SettingsStore } from '../main/settings/store';
import { CompletionService } from '../main/completion/service';
import { BookWindow } from '../main/window/bookWindow';
import { buoyPath } from '../core/buoy';
import { buildTabItems, TabBarTracker } from '../main/window/tabBarState';
import { buildMenuTemplate, formatRecentBookLabels, type MenuContext } from '../main/window/menuTemplate';
import { refreshBookAfterAssistant } from '../main/reference/service';
import { UsageStore } from '../storage/usageStore';
import { WordCountStore } from '../storage/wordCountStore';
import { assistantSettingsKey, completionSettingsKey, defaults, isCompletionSettingKey } from '../shared/defaults';
import type { MainContext } from '../main/context';
import { fakeServer, stream, openaiText, OPENAI_END, openaiUsage, sleep } from './fakeServer';
const chapter = '正文/第一卷 雾港/第一幕 来信/第2章 灯塔.md';
async function fixture(t: { after(fn: () => Promise<void> | void): void }) {
	const root = await mkdtemp(join(tmpdir(), 'novel-main-'));
	const book = join(root, 'book');
	await cp(resolve('examples'), book, { recursive: true });
	const index = new BookIndex(book);
	await index.load();
	t.after(async () => {
		index.dispose();
		await rm(root, { recursive: true, force: true });
	});
	return { root, book, index };
}
test('examples book uses the extension hierarchy, companions, and lore', async (t) => {
	const { index } = await fixture(t);
	const tree = index.library.tree();
	assert.equal(tree.name, '全书');
	assert.equal(tree.outline, '大纲/全书.md');
	const volume = tree.children[0];
	assert.equal(volume.name, '第一卷 雾港');
	assert.equal(volume.outline, '大纲/第一卷 雾港.md');
	const arc = volume.children[0];
	assert.equal(arc.name, '第一幕 来信');
	assert.equal(arc.children.length, 2);
	assert.equal(arc.children[1].path, chapter);
	assert.equal(arc.children[1].outline, '大纲/第一卷 雾港/第一幕 来信/第2章 灯塔.md');
	assert.equal(arc.children[0].summary, '摘要/第1章 雾里来信.md');
	assert.equal(index.library.entries().length, 8);
});
test('writes replace a real temporary file and leave no temporary sibling', async (t) => {
	const { book } = await fixture(t);
	const file = join(book, chapter);
	await atomicWrite(file, '正文');
	assert.equal(await readFile(file, 'utf8'), '正文');
	const { readdir } = await import('node:fs/promises');
	const { dirname } = await import('node:path');
	assert.equal(
		(await readdir(dirname(file))).some((name) => name.endsWith('.tmp')),
		false,
	);
});
test('external edits notify, own writes do not, stale saves report a conflict', async (t) => {
	const { book, index } = await fixture(t);
	const changes: string[] = [];
	index.onFileChanged((file) => {
		changes.push(file.text);
	});
	index.start();
	const original = (await index.read(chapter)).text;
	assert.deepEqual(await index.save(chapter, original + '自己写的。', original), { saved: true });
	await sleep(180);
	assert.equal(changes.length, 0);
	const notified = new Promise<void>((resolve) => {
		index.onFileChanged(() => {
			resolve();
		});
	});
	await writeFile(join(book, chapter), '外部写的。');
	await notified;
	assert.deepEqual(changes, ['外部写的。']);
	assert.deepEqual(await index.save(chapter, '不应覆盖', original), { saved: false, disk: '外部写的。' });
	assert.equal(await readFile(join(book, chapter), 'utf8'), '外部写的。');
});
test('completion includes outlines and summaries, reuses requests, and honors daily limits and missing keys', async (t) => {
	const { root, index } = await fixture(t);
	const server = await fakeServer((res) =>
		stream(res, [
			openaiText('门后传来熟悉的脚步声，灯光照亮了台阶。'),
			openaiUsage({ prompt_tokens: 40, completion_tokens: 10 }),
			OPENAI_END,
		]),
	);
	t.after(() => server.close());
	const settings = new SettingsStore(join(root, 'data'));
	settings.set('provider', 'openaiCompatible');
	settings.set('openaiCompatible.baseUrl', server.baseUrl);
	settings.set('openaiCompatible.model', 'test');
	const usage = new UsageStore(join(root, 'usage'));
	await usage.load();
	const service = new CompletionService(settings, usage, () => undefined);
	const text = (await index.read(chapter)).text;
	const input = { id: 1, path: chapter, text, offset: text.length, manual: false };
	const result = await service.request('one', index, input);
	assert.equal(result.status, 'ok');
	const request = JSON.stringify(server.received[0].body);
	for (const label of ['全书', '第一卷 雾港', '第一幕 来信', '第2章 灯塔', '第1章 雾里来信']) {
		assert.ok(request.includes(label), label);
	}
	assert.ok(request.includes('林小满'));
	assert.ok(request.includes('周伯'));
	assert.deepEqual(await service.request('one', index, { ...input, id: 2 }), result);
	assert.equal(server.received.length, 1);
	await usage.add('test', { input: 1, output: 1 }, 2);
	settings.set('usage.dailyLimitUsd', 1);
	assert.equal((await service.request('one', index, { ...input, id: 3 })).status, 'skipped');
	assert.equal(service.status().state, 'limit');
	assert.equal((await service.request('one', index, { ...input, id: 4, manual: true })).status, 'ok');
	assert.equal(server.received.length, 2);
	settings.set('usage.dailyLimitUsd', 0);
	settings.set('provider', 'anthropic');
	assert.equal((await service.request('one', index, { ...input, id: 5 })).status, 'error');
	assert.equal(service.status().missingKey, true);
	assert.equal(server.received.length, 2);
	await service.drain();
});
test('cancelled requests still record usage and close before shutdown', async (t) => {
	const { root, index } = await fixture(t);
	let started!: () => void;
	const sawRequest = new Promise<void>((resolve) => {
		started = resolve;
	});
	const server = await fakeServer(async (res) => {
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		res.write(openaiText('门'));
		started();
		await new Promise<void>((resolve) => res.on('close', resolve));
	});
	const settings = new SettingsStore(join(root, 'data'));
	settings.set('provider', 'openaiCompatible');
	settings.set('openaiCompatible.baseUrl', server.baseUrl);
	settings.set('openaiCompatible.model', 'test');
	const usage = new UsageStore(join(root, 'usage'));
	await usage.load();
	const service = new CompletionService(settings, usage, () => undefined);
	const text = (await index.read(chapter)).text;
	const response = service.request('cancel', index, { id: 1, path: chapter, text, offset: text.length, manual: false });
	await sawRequest;
	service.cancel('cancel', 1);
	assert.equal((await response).status, 'cancelled');
	await service.drain();
	assert.equal(usage.today().requests, 1);
	assert.equal(usage.today().unknown, 1);
	assert.equal(await server.received[0].closed, true);
	await server.close();
});
test('IPC book paths reject traversal before any file is read or written', async (t) => {
	const { book, index } = await fixture(t);

	const outside = join(book, '..', 'outside.txt');
	await writeFile(outside, '外面的文件');
	assert.throws(() => bookPath('../outside.txt'), /不能超出/);
	assert.throws(() => bookPath('正文/../../outside.txt'), /不能超出/);
	assert.throws(() => bookPath('/tmp/outside.txt'), /不能超出/);
	assert.equal((await index.read(bookPath(chapter))).path, chapter);
	assert.equal(await readFile(outside, 'utf8'), '外面的文件');
});
test('unreadable chapter paths remain indexed while opening and saving reject their bytes', async (t) => {
	const { book, index } = await fixture(t);
	const bad = '正文/bad.txt';
	const mixed = '正文/mixed.txt';
	const bytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
	await writeFile(join(book, bad), bytes);
	await writeFile(join(book, '设定/bad.txt'), bytes);
	await writeFile(join(book, '大纲/bad.txt'), bytes);
	await writeFile(join(book, '摘要/bad.txt'), bytes);
	await writeFile(join(book, mixed), '一\r\n二\n');
	await assert.rejects(index.read(bad), /不是 UTF-8/);
	await assert.rejects(index.save(bad, '不能写', '', true), /不是 UTF-8/);
	await assert.rejects(index.read(mixed), /混用了两种换行符/);
	await assert.rejects(index.save(mixed, '不能写', '', true), /混用了两种换行符/);
	const scanned = new BookIndex(book);
	await scanned.load();
	assert.equal(scanned.library.isChapter(bad), true);
	assert.equal(scanned.library.isChapter(mixed), true);
	assert.equal(scanned.library.isChapter(chapter), true);
	assert.equal(scanned.library.entry('设定/bad.txt'), undefined);
	assert.equal(scanned.library.companionOf('outline', bad), '大纲/bad.txt');
	assert.equal(scanned.library.companionOf('summary', bad), '摘要/bad.txt');
	assert.deepEqual(await readFile(join(book, bad)), bytes);
	assert.equal(await readFile(join(book, mixed), 'utf8'), '一\r\n二\n');
	scanned.dispose();
});
test('editing CRLF and LF files preserves their original newline convention', async (t) => {
	const { book, index } = await fixture(t);
	for (const ending of ['\r\n', '\n', '\r']) {
		await writeFile(join(book, chapter), ['第一段', '第二段', ''].join(ending));
		const file = await index.read(chapter);
		assert.equal(file.text, '第一段\n第二段\n');
		await index.save(chapter, file.text + '第三段\n', file.text);
		assert.equal(await readFile(join(book, chapter), 'utf8'), ['第一段', '第二段', '第三段', ''].join(ending));
	}
});
test('deleting and restoring an opened file emits both changes and restores the chapter index', async (t) => {
	const { book, index } = await fixture(t);
	const original = (await index.read(chapter)).text;
	index.start();
	await sleep(300);
	const removed = new Promise<void>((resolve) => {
		index.onFileChanged((file) => {
			if (file.path === chapter && file.text === '' && file.missing === true) {
				resolve();
			}
		});
	});
	await rm(join(book, chapter));
	await removed;
	assert.equal(index.library.isChapter(chapter), false);
	const restored = new Promise<void>((resolve) => {
		index.onFileChanged((file) => {
			if (file.path === chapter && file.text === original) {
				resolve();
			}
		});
	});
	await writeFile(join(book, chapter), original);
	await restored;
	assert.equal(index.library.isChapter(chapter), true);
});
test('saving a chapter and its watcher event never reread the other chapters', async (t) => {
	const { book, index } = await fixture(t);
	const original = (await index.read(chapter)).text;

	// The watcher also reports the copy that made this fixture; let those events pass first.
	index.start();
	await sleep(300);
	const read = fs.readFile;
	const readPaths: string[] = [];
	const spy = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
		readPaths.push(String(args[0]));
		return read(...args);
	});
	await index.save(chapter, original + '自己写的。', original);
	await sleep(250);
	spy.mock.restore();
	assert.ok(readPaths.length > 0);
	assert.ok(
		readPaths.every((path) => path === join(book, chapter)),
		readPaths.join('\n'),
	);
});
test('missing remembered books retain recent entries and tabs while leaving the open list', async (t) => {
	const { root } = await fixture(t);
	const store = new WindowStore(root),
		missing = join(root, 'missing');
	store.opened(missing);
	const session = { tabs: [{ path: chapter, anchor: 12, head: 12 }], active: chapter };
	store.setSession(missing, session);
	const opened = await restoreBooks(store, async (path) => {
		await assert.rejects(resolveBookRoot(path), /找不到这本书/);
		return { kind: 'error', message: '找不到这本书' };
	});
	assert.equal(opened, 0);
	assert.deepEqual(store.value.open, []);
	assert.deepEqual(store.value.recent, [missing]);
	assert.deepEqual(new WindowStore(root).session(missing), session);
});
test('choices and initialization results retain remembered books and tabs', async (t) => {
	const { root, book } = await fixture(t);
	for (const kind of ['choices', 'empty'] as const) {
		const store = new WindowStore(root);
		store.opened(book);
		store.setSession(book, { tabs: [{ path: chapter, anchor: 3, head: 3 }], active: chapter });
		await restoreBooks(store, async () => (kind === 'choices' ? { kind, roots: [book] } : { kind, root: book }));
		assert.deepEqual(store.value.open, []);
		assert.ok(store.value.recent.includes(book));
		assert.equal(store.session(book).tabs[0].anchor, 3);
	}
});
test('story discovery does not read unrelated documents and skips inaccessible descendants', async (t) => {
	const { root, book } = await fixture(t);

	await mkdir(join(root, 'unrelated'), { recursive: true });
	await writeFile(join(root, 'unrelated', 'bad.txt'), Buffer.from([255, 255]));
	const denied = join(root, 'denied');
	await mkdir(denied);
	await fs.chmod(denied, 0);
	const read = fs.readFile;
	const paths: string[] = [];
	const spy = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
		paths.push(String(args[0]));
		return read(...args);
	});
	try {
		assert.deepEqual(await findStories(root), [book]);
		assert.equal(
			paths.some((path) => path.endsWith('bad.txt')),
			false,
		);
		assert.equal(
			paths.some((path) => path.startsWith(book + '/') && !path.endsWith('project.json')),
			false,
		);
	} finally {
		spy.mock.restore();
		await fs.chmod(denied, 0o700);
	}
});
test('a dead renderer never blocks window close waiting for a save acknowledgement', async () => {
	const gate = new CloseGate();
	assert.equal(gate.needsFlush(), true);
	gate.rendererGone();
	assert.equal(gate.needsFlush(), false);
	const saved = new CloseGate();
	saved.acknowledge();
	assert.equal(saved.needsFlush(), false);
});
/** Exercise the watcher callback without asking the OS for a filesystem watcher. */
function simulatedWatcher(t: TestContext, index: BookIndex) {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let callback!: (event: string, path: string) => void;
	t.mock.method(nativeFs, 'watch', (...args: Parameters<typeof nativeFs.watch>) => {
		callback = args[args.length - 1] as typeof callback;
		return { close() {} } as nativeFs.FSWatcher;
	});
	index.start();
	return async (paths: string[]) => {
		const changed = new Promise<void>((resolve) => {
			const off = index.onChanged(() => {
				off();
				resolve();
			});
		});
		for (const path of paths) {
			callback('change', path);
		}
		t.mock.timers.tick(60);
		await changed;
	};
}
test('unchanged writes to opened auxiliary files do not notify', async (t) => {
	const { book, index } = await fixture(t);
	const path = 'notes.md';
	await writeFile(join(book, path), '笔记');
	assert.equal((await index.read(path)).text, '笔记');
	const emit = simulatedWatcher(t, index);
	const changed: string[] = [];
	index.onFileChanged((file) => changed.push(file.text));
	await atomicWrite(join(book, path), '笔记');
	await emit([path]);
	assert.equal(changed.length, 0);
	await atomicWrite(join(book, path), '新笔记');
	await emit([path]);
	assert.deepEqual(changed, ['新笔记']);
});
test('watcher events and startup scans ignore hidden and non-prose files', async (t) => {
	const { book, index } = await fixture(t);
	const ignored = ['正文/.DS_Store', '正文/copy.bak', '正文/.hidden.md', '正文/.hidden/chapter.md'];
	await mkdir(join(book, '正文/.hidden'), { recursive: true });
	for (const path of ignored) {
		await writeFile(join(book, path), Buffer.from([255]));
	}
	const read = fs.readFile;
	const paths: string[] = [];
	t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
		paths.push(String(args[0]));
		return read(...args);
	});
	const scanned = new BookIndex(book);
	await scanned.load();
	scanned.dispose();
	const emit = simulatedWatcher(t, index);
	await emit([...ignored, chapter]);
	assert.equal(
		paths.some((path) => ignored.some((file) => path.endsWith(file))),
		false,
	);
	assert.equal(index.library.isChapter('正文/.hidden.md'), false);
});
test('book and file notifications support independent listeners and unsubscribe', async (t) => {
	const { book, index } = await fixture(t);
	const emit = simulatedWatcher(t, index);
	let bookA = 0,
		bookB = 0,
		fileA = 0,
		fileB = 0;
	const offBook = index.onChanged(() => {
		bookA++;
	});
	index.onChanged(() => {
		bookB++;
	});
	const offFile = index.onFileChanged(() => {
		fileA++;
	});
	index.onFileChanged(() => {
		fileB++;
	});
	await writeFile(join(book, chapter), '第一版');
	await emit([chapter]);
	offBook();
	offFile();
	await writeFile(join(book, chapter), '第二版');
	await emit([chapter]);
	assert.deepEqual([bookA, bookB, fileA, fileB], [1, 2, 1, 2]);
});

test('concurrent opens of one canonical root share preparation and create one window', async (t) => {
	const { book } = await fixture(t);
	const openings = new BookOpenings();
	let release!: () => void;
	const prepared = new Promise<void>((resolve) => {
		release = resolve;
	});
	let windows = 0,
		loads = 0,
		focused = 0;
	const open = async (): Promise<OpenResult> => {
		if (windows) {
			focused++;
			return { kind: 'opened' };
		}
		loads++;
		await prepared;
		windows++;
		return { kind: 'opened' };
	};
	const first = openings.run(book, open),
		second = openings.run(book, open);
	assert.equal(first, second);
	assert.equal(loads, 1);
	release();
	assert.deepEqual(await Promise.all([first, second]), [{ kind: 'opened' }, { kind: 'opened' }]);
	assert.equal(windows, 1);
	await openings.run(book, open);
	assert.equal(windows, 1);
	assert.equal(loads, 1);
	assert.equal(focused, 1);
});

test('a restarted watcher ignores the renamed open path and reports changes at the new path', async (t) => {
	const { index, book } = await fixture(t);
	const emit = simulatedWatcher(t, index);
	await index.read(chapter);
	const events: DiskFile[] = [];
	index.onFileChanged((file) => events.push(file));
	const prepared = await renamePlan(index, chapter, 'Chapter 2 New');
	const result = await index.exclusive(() => renameBook(index, prepared));
	const next = movedPath(chapter, result.renames);
	await emit([chapter]);
	assert.deepEqual(events, []);
	await writeFile(join(book, next), 'Changed at new path');
	await emit([next]);
	assert.deepEqual(events, [{ path: next, text: 'Changed at new path' }]);
});

test('WindowStore tracks active book tab, replaces open books in place, and updates active on close', async (t) => {
	const { root } = await fixture(t);
	const store = new WindowStore(root);
	store.opened('/books/a');
	store.opened('/books/b');
	store.opened('/books/c');
	assert.deepEqual(store.value.open, ['/books/a', '/books/b', '/books/c']);
	assert.equal(store.value.active, '/books/c');

	store.setActive('/books/b');
	assert.equal(new WindowStore(root).value.active, '/books/b');

	store.replaceOpen('/books/b', '/icloud/b');
	const afterReplace = new WindowStore(root);
	assert.deepEqual(afterReplace.value.open, ['/books/a', '/icloud/b', '/books/c']);
	assert.equal(afterReplace.value.active, '/icloud/b');

	store.closed('/icloud/b', '/books/c');
	const afterClose = new WindowStore(root);
	assert.deepEqual(afterClose.value.open, ['/books/a', '/books/c']);
	assert.equal(afterClose.value.active, '/books/c');
});

test('BookWordsService registers one onBookClosed callback across repeated book open/close cycles', async (t) => {
	const { root, book } = await fixture(t);
	const settings = new SettingsStore(join(root, 'data'));
	const closedCallbacks: Array<(root: string) => void | Promise<void>> = [];
	const ctx = {
		settings,
		onBookClosed: (cb: (root: string) => void | Promise<void>) => {
			closedCallbacks.push(cb);
		},
		broadcast: () => {},
	} as unknown as MainContext;

	const words = new BookWordsService(new WordCountStore(join(root, 'words')));
	t.after(() => words.dispose());
	words.register(ctx);
	words.register(ctx);
	assert.equal(closedCallbacks.length, 1);

	for (let i = 0; i < 3; i++) {
		const idx = new BookIndex(book);
		await idx.load();
		words.ensure(idx, ctx);
		assert.equal(words.hasActive(book), true);
		idx.dispose();
		for (const cb of closedCallbacks) {
			await cb(book);
		}
		assert.equal(words.hasActive(book), false);
	}
	assert.equal(closedCallbacks.length, 1);
});

test('CompletionService.disposeOwner cancels in-flight requests and clears runs and lastShown caches', async (t) => {
	const { root, index } = await fixture(t);
	let requestCount = 0;
	let startedPending!: () => void;
	const sawPending = new Promise<void>((resolve) => {
		startedPending = resolve;
	});
	const server = await fakeServer(async (res) => {
		requestCount++;
		if (requestCount === 2) {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write(openaiText('未完'));
			startedPending();
			await new Promise<void>((resolve) => res.on('close', resolve));
			return;
		}
		stream(res, [openaiText('门后传来脚步声。'), openaiUsage({ prompt_tokens: 20, completion_tokens: 5 }), OPENAI_END]);
	});
	t.after(() => server.close());
	const settings = new SettingsStore(join(root, 'data'));
	settings.set('provider', 'openaiCompatible');
	settings.set('openaiCompatible.baseUrl', server.baseUrl);
	settings.set('openaiCompatible.model', 'test');
	const usage = new UsageStore(join(root, 'usage'));
	await usage.load();
	const service = new CompletionService(settings, usage, () => undefined);
	const text = (await index.read(chapter)).text;
	const input = { id: 1, path: chapter, text, offset: text.length, manual: false };

	assert.equal((await service.request('tab-1', index, input)).status, 'ok');
	assert.match(await service.report('tab-1', 'report'), /门后传来脚步声/);
	// Second identical request hits lastShown cache without hitting server.
	assert.equal((await service.request('tab-1', index, { ...input, id: 2 })).status, 'ok');
	assert.equal(requestCount, 1);

	// Start a hanging manual request, then disposeOwner('tab-1').
	const inflight = service.request('tab-1', index, { ...input, id: 3, manual: true });
	await sawPending;
	service.disposeOwner('tab-1');
	assert.equal((await inflight).status, 'cancelled');
	await service.drain('tab-1');

	// Run record cleared (empty Chinese report) and lastShown cleared (identical auto request hits server again).
	assert.doesNotMatch(await service.report('tab-1', 'report'), /门后传来脚步声/);
	assert.equal((await service.request('tab-1', index, { ...input, id: 4 })).status, 'ok');
	assert.equal(requestCount, 3);
	await service.drain();
});

test('lightweight book title and TabBarTracker skip tree rebuilds and menu refreshes when title is unchanged', async (t) => {
	const { root, index } = await fixture(t);
	const secondRoot = join(root, 'book-two');
	await cp(resolve('examples'), secondRoot, { recursive: true });
	const second = new BookIndex(secondRoot);
	await second.load();
	t.after(() => second.dispose());

	const treeOne = t.mock.method(index.library, 'tree');
	const treeTwo = t.mock.method(second.library, 'tree');
	const tabs = [
		{ id: 1, index },
		{ id: 2, index: second },
	];
	const state = () => ({ tabs: buildTabItems(tabs, 1, '欢迎'), locked: false, theme: 'system' as const });
	const tracker = new TabBarTracker();
	tracker.record(state());
	assert.equal(treeOne.mock.callCount(), 0);
	assert.equal(treeTwo.mock.callCount(), 0);

	let menuRefreshes = 0;
	index.onChanged(() => {
		if (tracker.changed(state())) {
			menuRefreshes++;
		}
	});

	// Saving a chapter notifies bookChanged for book 1 only: book 2's tree is never built and menu does not rebuild.
	const original = (await index.read(chapter)).text;
	await index.save(chapter, original + '新的一句。', original);
	assert.equal(treeTwo.mock.callCount(), 0);
	assert.equal(menuRefreshes, 0);

	// Renaming book 1 changes its title: menu refreshes once while book 2's tree is still untouched.
	await index.setTitle('雾港新标题');
	assert.equal(index.title, '雾港新标题');
	assert.equal(treeTwo.mock.callCount(), 0);
	assert.equal(menuRefreshes, 1);
});

test('setting change classification separates completion, appearance/editor/snapshot and assistant domains', () => {
	assert.equal(isCompletionSettingKey('appearance.theme'), false);
	assert.equal(isCompletionSettingKey('editor.fontSize'), false);
	assert.equal(isCompletionSettingKey('editor.dayStartHour'), false);
	assert.equal(isCompletionSettingKey('snapshots.intervalMinutes'), false);
	assert.equal(defaults['assistant.agent'], 'agy');
	assert.equal(defaults['assistant.agyCustomizations'], false);
	assert.equal(defaults['assistant.apiProvider'], 'gemini');
	assert.equal(isCompletionSettingKey('assistant.agent'), false);
	assert.equal(isCompletionSettingKey('assistant.agyCustomizations'), false);

	assert.equal(isCompletionSettingKey('enabled'), true);
	assert.equal(isCompletionSettingKey('provider'), true);
	assert.equal(isCompletionSettingKey('context.beforeChars'), true);
	assert.equal(isCompletionSettingKey('files.chapters'), true);
	assert.equal(isCompletionSettingKey('position.updateChars'), true);
	assert.equal(isCompletionSettingKey('usage.dailyLimitUsd'), true);

	const base = structuredClone(defaults);
	assert.equal(
		completionSettingsKey({
			...base,
			'appearance.theme': 'dark',
			'editor.fontSize': 20,
			'snapshots.intervalMinutes': 30,
			'assistant.agent': 'custom',
			'assistant.agyCustomizations': true,
		}),
		completionSettingsKey(base),
	);
	assert.notEqual(completionSettingsKey({ ...base, maxSuggestionChars: 150 }), completionSettingsKey(base));
	assert.equal(assistantSettingsKey({ ...base, 'appearance.theme': 'dark' }), assistantSettingsKey(base));
	assert.notEqual(assistantSettingsKey({ ...base, 'assistant.agent': 'custom' }), assistantSettingsKey(base));
	assert.notEqual(assistantSettingsKey({ ...base, 'assistant.agyCustomizations': true }), assistantSettingsKey(base));
	assert.notEqual(assistantSettingsKey({ ...base, 'gemini.model': 'gemini-3.5-pro' }), assistantSettingsKey(base));
	assert.notEqual(assistantSettingsKey({ ...base, 'openaiCompatible.baseUrl': 'http://localhost:8000/v1' }), assistantSettingsKey(base));
});

test('BookIndex.refreshPaths updates outlines immediately before waiting for watcher debounce', async (t) => {
	const { book, index } = await fixture(t);
	const outlinePath = '大纲/第一卷 雾港/第一幕 来信/第2章 灯塔.md';
	const before = await index.outline();
	assert.equal(
		[...before.nodes.values()].some((node) => node.title === '助手新增节点'),
		false,
	);

	await writeFile(join(book, outlinePath), (await readFile(join(book, outlinePath), 'utf8')) + '\n## 助手新增节点\n\n新情节。\n');
	await index.refreshPaths([outlinePath]);
	const after = await index.outline();
	assert.equal(
		[...after.nodes.values()].some((node) => node.title === '助手新增节点'),
		true,
	);
});

test('BookIndex.refreshPaths handles ENOTDIR when a directory becomes a file and still indexes new outlines without unhandled rejections', async (t) => {
	const { book, index } = await fixture(t);
	await mkdir(join(book, 'aux'), { recursive: true });
	await writeFile(join(book, 'aux', 'old.md'), 'old text');
	await index.read('aux/old.md');
	const removed: DiskFile[] = [];
	index.onFileChanged((file) => removed.push(file));

	await rm(join(book, 'aux'), { recursive: true });
	await writeFile(join(book, 'aux'), 'consolidated');
	await writeFile(join(book, '大纲', 'new.md'), '# 新大纲\n\n## New leaf\n');

	const unhandled: unknown[] = [];
	const onUnhandled = (error: unknown) => {
		unhandled.push(error);
	};
	process.on('unhandledRejection', onUnhandled);
	try {
		let broadcasts = 0;
		await refreshBookAfterAssistant(index, ['aux', 'aux/old.md', '大纲/new.md'], () => {
			broadcasts++;
		});
		assert.equal(broadcasts, 1);
		assert.deepEqual(removed, [{ path: 'aux/old.md', text: '', missing: true }]);
		const graph = await index.outline();
		assert.equal(graph.nodes.has('大纲/new.md'), true);
		assert.equal(
			[...graph.nodes.values()].some((node) => node.title === 'New leaf'),
			true,
		);

		// Even if refreshPaths itself throws, refreshBookAfterAssistant catches it and still broadcasts.
		let fallbackBroadcasts = 0;
		const errors: unknown[] = [];
		const errorSpy = t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args));
		try {
			await refreshBookAfterAssistant(
				{
					refreshPaths: async () => {
						throw new Error('simulated refresh error');
					},
				},
				['大纲/new.md'],
				() => {
					fallbackBroadcasts++;
				},
			);
		} finally {
			errorSpy.mock.restore();
		}
		assert.equal(fallbackBroadcasts, 1);
		assert.equal(errors.length, 1);
		await sleep(20);
		assert.deepEqual(unhandled, []);
	} finally {
		process.removeListener('unhandledRejection', onUnhandled);
	}
});

test('buildMenuTemplate enables global usageReport without a focused book, disables book commands, and disambiguates duplicate recent names', () => {
	const sent: string[] = [];
	const ctx: MenuContext = {
		isMainWindowLocked: () => false,
		hasFocusedBook: () => false,
		bookTabs: () => [],
		recentBooks: () => [
			{ root: '/tmp/local/book', name: 'book' },
			{ root: '/tmp/cloud/book', name: 'book' },
			{ root: '/tmp/other/独一本', name: '独一本' },
		],
		canSaveFocusedBookToICloud: () => false,
		sendCommand: (command) => sent.push(command),
		openSettings: () => {},
		closeTab: async () => {},
		cycleTab: () => {},
		selectTab: () => {},
		settings: {} as MenuContext['settings'],
		completion: {} as MenuContext['completion'],
		broadcast: () => {},
	};
	const template = buildMenuTemplate(ctx, {
		open: () => {},
		openRoot: () => {},
		quit: () => {},
		openLogs: () => {},
		showHelp: () => {},
	});
	const items = template.flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []));
	const usageItem = items.find((item) => item.label === '用量和估算花费')!;
	assert.equal(usageItem.enabled, true);
	usageItem.click?.(undefined as never, undefined as never, undefined as never);
	assert.deepEqual(sent, ['usageReport']);

	for (const label of ['新建章', '快速打开', '全书搜索', '上次发给模型的内容', '重命名书…', '并排', '光标进助手输入框']) {
		assert.equal(items.find((item) => item.label === label)?.enabled, false, label);
	}

	const recentSub = items.find((item) => item.label === '最近打开')!.submenu;
	assert.ok(Array.isArray(recentSub));
	assert.deepEqual(
		recentSub.map((item) => item.label),
		['book — local', 'book — cloud', '独一本'],
	);

	assert.deepEqual(
		formatRecentBookLabels([
			{ root: '/a/books/book', name: 'book' },
			{ root: '/b/books/book', name: 'book' },
		]),
		['book — a/books', 'book — b/books'],
	);
	assert.deepEqual(
		formatRecentBookLabels([
			{ root: '/books/draft1', name: '长夜' },
			{ root: '/books/draft2', name: '长夜' },
		]),
		['长夜 — draft1', '长夜 — draft2'],
	);
	assert.deepEqual(
		formatRecentBookLabels([
			{ root: '/a/雾港', name: '雾港' },
			{ root: '/b/北境', name: '北境' },
		]),
		['雾港', '北境'],
	);
});

test('BookIndex distinguishes missing files from empty files and recreates missing parents only on forced save', async (t) => {
	const { root, book, index } = await fixture(t);
	const emptyChapter = '正文/空章.md';
	await writeFile(join(book, emptyChapter), '');
	const emptyFile = await index.read(emptyChapter);
	assert.deepEqual(emptyFile, { path: emptyChapter, text: '' });
	assert.equal(emptyFile.missing, undefined);

	const missingAux = 'notes-never-created.md';
	const missingFile = await index.read(missingAux);
	assert.deepEqual(missingFile, { path: missingAux, text: '', missing: true });

	// Reading a missing auxiliary file must not track it as opened.
	const emit = simulatedWatcher(t, index);
	const events: DiskFile[] = [];
	index.onFileChanged((file) => events.push(file));
	await writeFile(join(book, missingAux), 'later');
	await emit([missingAux, chapter]);
	assert.deepEqual(events, []);

	// Non-forced save on a deleted empty file must report missing instead of recreating or matching base "".
	await rm(join(book, emptyChapter));
	assert.deepEqual(await index.save(emptyChapter, '新内容', '', false), { saved: false, disk: '', missing: true });
	assert.equal(nativeFs.existsSync(join(book, emptyChapter)), false);

	// Forced save recreates deleted parent directories safely and re-indexes the chapter.
	const nested = '正文/被删卷/第1章 重建.md';
	await mkdir(join(book, '正文/被删卷'), { recursive: true });
	await writeFile(join(book, nested), '旧内容');
	await index.read(nested);
	await rm(join(book, '正文/被删卷'), { recursive: true });
	assert.deepEqual(await index.save(nested, '留下的正文', '旧内容', false), { saved: false, disk: '', missing: true });
	assert.deepEqual(await index.save(nested, '留下的正文', '旧内容', true), { saved: true });
	assert.equal(await readFile(join(book, nested), 'utf8'), '留下的正文');
	assert.equal(index.library.isChapter(nested), true);

	// Forced save rejects symlinks outside the book root for both missing and existing symlink targets.
	const outsideDir = join(root, 'outside');
	await mkdir(outsideDir, { recursive: true });
	await fs.symlink(outsideDir, join(book, '正文/外链卷'));
	await assert.rejects(index.save('正文/外链卷/逃逸.md', '内容', '', true), /符号链接/);
	assert.equal(nativeFs.existsSync(join(outsideDir, '逃逸.md')), false);

	const outsideFile = join(outsideDir, 'target.md');
	await writeFile(outsideFile, '外部原文');
	await fs.symlink(outsideFile, join(book, '正文/外链章.md'));
	await assert.rejects(index.save('正文/外链章.md', '试图覆盖', '外部原文', true), /符号链接/);
	assert.equal(await readFile(outsideFile, 'utf8'), '外部原文');
});

test('runExclusiveBookOperation runs afterSnapshot outside snapshots.write so old-root buoy writes do not deadlock replaceBook', async (t) => {
	const { root, book, index } = await fixture(t);
	const userData = join(root, 'userData');
	const fakeCloud = join(root, 'fakeCloud');
	await mkdir(userData, { recursive: true });
	await mkdir(join(fakeCloud, 'com~apple~CloudDocs'), { recursive: true });

	const settings = new SettingsStore(userData);
	settings.set('snapshots.intervalMinutes', 0);
	const usage = new UsageStore(join(userData, 'usage'));
	const completion = new CompletionService(settings, usage, () => undefined);
	const snapshots = new BookSnapshots(userData, () => settings.get());
	await snapshots.open(book);

	let buoyWriteQueued!: () => void;
	const reachedBuoyWrite = new Promise<void>((resolve) => {
		buoyWriteQueued = resolve;
	});
	completion.beforeWrite = (bookRoot, work) => {
		const queued = snapshots.beforeWrite(bookRoot, work);
		buoyWriteQueued();
		return queued;
	};

	const locks = new Map<number, BookLockKind>();
	let lockDuringAfterSnapshot: BookLockKind | undefined;
	const deps = {
		locks,
		bookForSender: (id: number) => (id === 1 ? index : undefined),
		isBookBusy: () => false,
		isClosing: () => false,
		cancelCompletion: (owner: string) => completion.cancel(owner),
		closeBookCompletion: (bookRoot: string) => completion.closeBook(bookRoot),
		drainCompletion: (owner: string) => completion.drain(owner),
		writeSnapshot: <T>(bookRoot: string, work: () => Promise<T>, shouldSchedule?: (result: T) => boolean) =>
			snapshots.write(bookRoot, work, shouldSchedule),
		onLockChanged: () => {},
	};

	const oldTab = { id: 1, index, view: { setVisible() {} } };
	let tornDownId: number | undefined;
	const shell = Object.assign(Object.create(BookWindow.prototype) as object, {
		tabs: [oldTab],
		activeId: 1,
		createTabEntry: (newIndex: BookIndex) => ({ id: 2, index: newIndex }),
		layout() {},
		publishTabBar() {},
		teardownTabEntry(entry: { id: number }) {
			tornDownId = entry.id;
		},
		window: { setTitle() {} },
		options: {
			windows: { replaceOpen() {} },
			onStateChanged() {},
			completion,
		},
	}) as unknown as BookWindow;

	let replacementIndex: BookIndex | undefined;
	t.after(() => replacementIndex?.dispose());

	const op = runExclusiveBookOperation(
		deps,
		1,
		'savingToICloud',
		(liveBook) => copyBookToICloud(liveBook.root, { icloudRoot: fakeCloud, trashItem: async () => {} }),
		{
			shouldSchedule: () => false,
			afterSnapshot: async (targetDir, liveBook) => {
				lockDuringAfterSnapshot = locks.get(1);
				// Simulate an old-root buoy write arriving after copy verification while opening the iCloud target.
				const buoyFile = join(liveBook.root, buoyPath(chapter));
				await mkdir(join(buoyFile, '..'), { recursive: true });
				await writeFile(
					buoyFile,
					JSON.stringify({
						version: 1,
						chapter,
						marks: [{ by: 'assistant', state: { kind: 'in', nodes: [{ id: '大纲/全书.md', title: '全书' }] } }],
					}),
				);
				void completion.buoys(liveBook).status(chapter, '正文');
				await reachedBuoyWrite;
				replacementIndex = new BookIndex(targetDir, settings.get(), fakeCloud);
				await shell.replaceBook(1, replacementIndex);
			},
		},
	);

	const outcome = await Promise.race([op.then(() => 'done'), sleep(1000).then(() => 'deadlocked')]);
	assert.equal(outcome, 'done');
	assert.equal(lockDuringAfterSnapshot, 'savingToICloud');
	assert.equal(locks.size, 0);
	assert.equal(tornDownId, 1);
	assert.equal((shell as unknown as { tabs: Array<{ id: number }> }).tabs[0].id, 2);
});

test('BookWindow defers focusing a background tab whose close failed while another book holds an exclusive lock and switches once unlocked', async () => {
	const locks = new Map<number, BookLockKind>();
	let resolveSave!: (saved: boolean) => void;
	const saving = new Promise<boolean>((resolve) => {
		resolveSave = resolve;
	});
	let flushEntered!: () => void;
	const enteredFlush = new Promise<void>((resolve) => {
		flushEntered = resolve;
	});
	let resolveRename!: () => void;
	const renameGate = new Promise<void>((resolve) => {
		resolveRename = resolve;
	});

	const tabA = {
		id: 1,
		index: { root: 'A' } as BookIndex,
		closing: false,
		ready: true,
		closeGate: { needsFlush: () => true },
		view: { webContents: { isDestroyed: () => true } },
	};
	const tabB = {
		id: 2,
		index: { root: 'B' } as BookIndex,
		closing: false,
		ready: true,
		closeGate: { needsFlush: () => false },
		view: { webContents: { isDestroyed: () => true } },
	};

	let tabBarPublishes = 0;
	const shell = Object.assign(Object.create(BookWindow.prototype) as object, {
		tabs: [tabA, tabB],
		activeId: 2,
		closeChain: Promise.resolve(),
		activeCloseTasks: 0,
		closingWindow: false,
		windowClosingApproved: false,
		window: { isDestroyed: () => false },
		options: { bookLocks: locks },
		sendClosingState() {},
		publishTabBar() {
			tabBarPublishes++;
		},
		flushTab() {
			flushEntered();
			return saving;
		},
		activateEntry(tab: { id: number }) {
			(shell as unknown as { activeId: number }).activeId = tab.id;
			tabBarPublishes++;
		},
	}) as unknown as BookWindow;

	const closingA = shell.closeTab(1);
	await enteredFlush;

	const renamingB = runExclusiveBookOperation(
		{
			locks,
			bookForSender: (id) => (id === 2 ? tabB.index : undefined),
			isBookBusy: () => false,
			isClosing: (id) => shell.isViewClosing(id),
			onLockChanged: () => shell.onBookLockChanged(),
			cancelCompletion: () => {},
			closeBookCompletion: async () => {},
			drainCompletion: async () => {},
			writeSnapshot: (_root, work) => work(),
		},
		2,
		'renaming',
		() => renameGate,
	);

	// Background tab A fails to save while B holds the exclusive lock: cannot switch yet, so B stays active.
	resolveSave(false);
	assert.equal(await closingA, false);
	assert.equal(shell.activeSenderId(), 2);

	// Once B releases its lock, BookWindow switches to A so the user sees the failed close conflict.
	resolveRename();
	await renamingB;
	assert.equal(shell.activeSenderId(), 1);
	assert.ok(tabBarPublishes >= 2);
});

test('runExclusiveBookOperation holds a single lock, awaits closeBook buoy disposal, generates renamePlan inside snapshots.write, and checks assistant busy', async (t) => {
	const { root, book, index } = await fixture(t);
	const userData = join(root, 'userData');
	await mkdir(userData, { recursive: true });
	const settings = new SettingsStore(userData);
	settings.set('snapshots.intervalMinutes', 0);
	const usage = new UsageStore(join(userData, 'usage'));
	const completion = new CompletionService(settings, usage, () => undefined);
	const snapshots = new BookSnapshots(userData, () => settings.get());
	await snapshots.open(book);

	// Make CompletionService.closeBook wait on an in-flight buoy dispose cleanly, including concurrent closeBook callers.
	let releaseBuoy!: () => void;
	const buoyBlocked = new Promise<void>((resolve) => {
		releaseBuoy = resolve;
	});
	const buoys = completion.buoys(index);
	let disposeStarted = false;
	let disposeFinished = false;
	t.mock.method(buoys, 'dispose', async () => {
		disposeStarted = true;
		await buoyBlocked;
		disposeFinished = true;
	});

	const locks = new Map<number, BookLockKind>();
	let lockNotifications = 0;
	let assistantBusy = false;
	let closing = false;
	const deps = {
		locks,
		bookForSender: (id: number) => (id === 1 ? index : undefined),
		isBookBusy: () => assistantBusy,
		isClosing: () => closing,
		cancelCompletion: (owner: string) => completion.cancel(owner),
		closeBookCompletion: (bookRoot: string) => completion.closeBook(bookRoot),
		drainCompletion: (owner: string) => completion.drain(owner),
		writeSnapshot: <T>(bookRoot: string, work: () => Promise<T>, shouldSchedule?: (result: T) => boolean) =>
			snapshots.write(bookRoot, work, shouldSchedule),
		onLockChanged: () => {
			lockNotifications++;
		},
	};

	// Queue an earlier snapshots.write that creates a companion summary before renamePlan runs.
	let releasePriorWrite!: () => void;
	const priorGate = new Promise<void>((resolve) => {
		releasePriorWrite = resolve;
	});
	const newSummary = chapter.replace('正文/', '摘要/');
	const priorWrite = snapshots.write(book, async () => {
		await priorGate;
		await mkdir(join(book, '摘要/第一卷 雾港/第一幕 来信'), { recursive: true });
		await writeFile(join(book, newSummary), '队列内新写的摘要');
		await index.refresh(newSummary);
	});

	let planSeen = 0;
	const renameOp = runExclusiveBookOperation(
		deps,
		1,
		'renaming',
		async (liveBook) => {
			const plan = await renamePlan(liveBook, chapter, '第2章 新灯塔');
			planSeen = plan.length;
			return liveBook.exclusive(() => renameBook(liveBook, plan));
		},
		{ shouldSchedule: (result) => result.renames.length > 0 },
	);

	// Lock is held synchronously before any await, blocking concurrent exclusive operations.
	assert.equal(locks.get(1), 'renaming');
	assert.equal(lockNotifications, 1);
	await assert.rejects(
		runExclusiveBookOperation(deps, 1, 'trashing', async () => 'nope'),
		/另一项操作正在进行/,
	);

	// Concurrent closeBook waits until the first buoy disposal finishes.
	const secondClose = completion.closeBook(book);
	await sleep(20);
	assert.equal(disposeStarted, true);
	assert.equal(disposeFinished, false);
	assert.equal(planSeen, 0);

	releaseBuoy();
	await secondClose;
	assert.equal(disposeFinished, true);

	// renamePlan still waits behind the earlier snapshots.write before running.
	await sleep(20);
	assert.equal(planSeen, 0);
	releasePriorWrite();
	await priorWrite;

	const renamed = await renameOp;
	assert.equal(renamed.error, undefined);
	assert.equal(locks.size, 0);
	assert.equal(lockNotifications, 2);
	// renamePlan saw the companion summary created by priorWrite inside the queue.
	const renamedSummary = movedPath(newSummary, renamed.renames);
	assert.equal(await readFile(join(book, renamedSummary), 'utf8'), '队列内新写的摘要');

	// Assistant becoming busy while queued rejects before work runs and releases the lock.
	let releaseBlocker!: () => void;
	const blockerGate = new Promise<void>((resolve) => {
		releaseBlocker = resolve;
	});
	const blocker = snapshots.write(book, () => blockerGate);
	let ranWhileBusy = false;
	const queuedOp = runExclusiveBookOperation(deps, 1, 'renaming', async () => {
		ranWhileBusy = true;
		return { renames: [] };
	});
	assert.equal(locks.get(1), 'renaming');
	assistantBusy = true;
	releaseBlocker();
	await blocker;
	await assert.rejects(queuedOp, /助手正在处理这本书，请等它结束后再重命名/);
	assert.equal(ranWhileBusy, false);
	assert.equal(locks.size, 0);

	// Closing views reject new exclusive book operations without acquiring the lock.
	assistantBusy = false;
	closing = true;
	await assert.rejects(
		runExclusiveBookOperation(deps, 1, 'savingToICloud', async () => undefined),
		/另一项操作正在进行/,
	);
	assert.equal(locks.size, 0);
});
