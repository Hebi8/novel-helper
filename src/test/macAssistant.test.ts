import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import fsp = require('node:fs/promises');
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, symlink, readdir, rename, lstat, readlink, chmod } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { AgentClient, CLAUDE_ADAPTER, DEFAULT_AGY_MODEL } from '../acp/client';
import { assistantMessages as m } from '../shared/strings';
import { AssistantService, assistantTranscriptPath, recordRevertToDisk, shouldRecordRevert } from '../main/assistant/service';
import { AssistantRegistry } from '../main/assistant/registry';
import { BookSnapshots } from '../main/assistant/snapshots';
import { refreshBookAfterAssistant } from '../main/reference/service';
import { cachedLoginPath } from '../main/assistant/environment';
import { bookNames } from '../main/book/names';
import { BookIndex } from '../main/book/indexer';
import { SettingsStore } from '../main/settings/store';
import { UsageStore } from '../storage/usageStore';
import { assistantUsageKey, dayKey, totalsFor } from '../core/usage';
import { changeKind, MAX_FILE_BYTES, type Change } from '../core/snapshot';
import type { Item } from '../core/transcript';
import type { StoryNames } from '../core/scaffold';
import { filesIn } from './files';
import type { AssistantEvent } from '../shared/assistant';
import { applyAssistantEvent } from '../renderer/assistant/state';

const chapter = '正文/第一卷 雾港/第一幕 来信/第2章 灯塔.md';
const removed = '摘要/第1章 雾里来信.md';
const added = '摘要/助手新增.md';
const fakeAgent = join(__dirname, 'fakeAgent.js');
const command = (...parts: string[]) => JSON.stringify(parts);
type Of<K extends Item['kind']> = Extract<Item, { kind: K }>;
const itemsOf = <K extends Item['kind']>(service: AssistantService, kind: K): Of<K>[] =>
	service.state().items.filter((item): item is Of<K> => item.kind === kind);
const said = (service: AssistantService) => {
	const items = service.state().items;
	const last = items.map((item) => item.kind).lastIndexOf('user');
	return items
		.slice(last)
		.flatMap((item) => (item.kind === 'agent' ? [item.text] : []))
		.join('');
};
async function until<T>(get: () => T | undefined | false, description: string): Promise<T> {
	for (let i = 0; i < 400; i++) {
		const result = get();
		if (result) {
			return result;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for ${description}`);
}
async function fixture(
	t: TestContext,
	flags: string[] = [],
	extraOptions: { environment?: () => Promise<void>; resolveAgy?: () => string | undefined } = {},
) {
	const root = await mkdtemp(join(tmpdir(), 'novel-assistant-'));
	const book = join(root, 'book');
	const userData = join(root, 'data');
	await cp(resolve('examples'), book, { recursive: true });
	const settings = new SettingsStore(userData);
	settings.set('assistant.agent', 'custom');
	settings.set('assistant.command', process.execPath);
	settings.set('assistant.args', [fakeAgent, ...flags]);
	const index = new BookIndex(book);
	await index.load();
	const usage = new UsageStore(userData);
	const services: AssistantService[] = [];
	const snapshots = new BookSnapshots(
		userData,
		() => settings.get(),
		(targetRoot) => services.some((s) => s.state().busy && targetRoot === book),
	);
	const open = async (
		targetRoot = book,
		names: () => Promise<StoryNames> = async () => bookNames(index),
		store: SettingsStore = settings,
		overrides: { environment?: () => Promise<void>; resolveAgy?: () => string | undefined } = extraOptions,
	) => {
		const service = new AssistantService({
			root: targetRoot,
			userData,
			settings: () => store.get(),
			store: snapshots.store(targetRoot),
			usage,
			beforeTurn: (work) => snapshots.beforeWrite(targetRoot, work),
			isReverting: () => snapshots.isReverting(targetRoot),
			assistantOptions: (agent) => store.assistantOptions(agent),
			selectAssistantOption: (agent, id, value, options) => store.setAssistantSelection(agent, id, value, options),
			syncAssistantOptions: (agent, options) => store.syncAssistantOptions(agent, options),
			names,
			environment: overrides.environment ?? (async () => {}),
			...(overrides.resolveAgy ? { resolveAgy: overrides.resolveAgy } : {}),
		});
		services.push(service);
		await service.load();
		return service;
	};
	t.after(async () => {
		for (const service of services) {
			await service.dispose();
		}
		index.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const service = await open();
	const revert = async (record: number) => {
		const outcome = await snapshots.revert(book, record);
		if (!outcome.noop && !outcome.blocked.length && outcome.record?.changes?.length) {
			await service.recordRevert(outcome.target, outcome.record);
		}
		return outcome;
	};
	return { root, book, userData, service, settings, index, open, usage, snapshots, revert };
}
async function manuscript(book: string): Promise<Record<string, Buffer>> {
	const entries = await Promise.all(
		filesIn(book)
			.filter((path) => !path.startsWith('.novel-helper/snapshots/'))
			.map(async (path) => [path, await readFile(join(book, path))] as const),
	);
	return Object.fromEntries(entries);
}
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test('assistant streams replies and tools, and snapshots list added, modified and removed files', async (t) => {
	const { service, book, snapshots } = await fixture(t);
	const changed: Change[][] = [];
	service.onTurnEnded((files) => changed.push(files));
	await service.send(
		[
			'think 先看看',
			command('write', chapter, '灯塔的新正文。\r\n'),
			command('write', added, '新增摘要'),
			command('delete', removed),
			'say 改好了',
		].join('\n'),
	);
	assert.equal(said(service), '改好了');
	assert.equal(itemsOf(service, 'thought')[0].text, '先看看');
	assert.deepEqual(
		itemsOf(service, 'tool').map((item) => item.status),
		['completed', 'completed', 'completed'],
	);
	const turn = itemsOf(service, 'turn')[0];
	assert.equal(turn.stop, 'end_turn');
	assert.deepEqual(Object.fromEntries(turn.changes.map((change) => [change.path, changeKind(change)])), {
		[chapter]: 'modified',
		[added]: 'added',
		[removed]: 'removed',
	});
	assert.equal((await snapshots.history(book)).length, 1);
	assert.deepEqual(changed, [turn.changes]);
	assert.deepEqual(await readFile(join(book, chapter)), Buffer.from('灯塔的新正文。\r\n'));
	assert.equal(service.state().busy, false);
});

test('a turn without file changes leaves no snapshot', async (t) => {
	const { service, book, snapshots } = await fixture(t);
	await service.send('say 这一章节奏不错');
	assert.deepEqual(await snapshots.history(book), []);
	assert.deepEqual(itemsOf(service, 'turn'), [{ kind: 'turn', stop: 'end_turn', changes: [] }]);
});

test('restore and undo restore preserve every byte, including later manual edits and files', async (t) => {
	const { service, book, revert } = await fixture(t);
	const before = await manuscript(book);
	await service.send([command('write', chapter, '第一轮\r\n'), command('write', added, '摘要\n'), command('delete', removed)].join('\n'));
	await writeFile(join(book, chapter), '\ufeff后来手改\r\n第二行\r\n');
	await writeFile(join(book, '手写笔记.txt'), '后来的新文件\r');
	const after = await manuscript(book);
	const record = itemsOf(service, 'turn')[0].record!;
	const revertedOutcome = await revert(record);
	assert.deepEqual(revertedOutcome.blocked, []);
	assert.deepEqual(await manuscript(book), before);
	const undo = itemsOf(service, 'turn').at(-1)!;
	assert.equal(undo.stop, 'reverted');
	assert.equal(undo.target, record);
	assert.deepEqual(revertedOutcome.record?.changes, undo.changes);
	await service.send('echo');
	assert.match(said(service), /作者刚把故事目录退回/);
	await revert(undo.record!);
	assert.deepEqual(await manuscript(book), after);
});

test('restore blockers leave every other file untouched and identify all blocked paths', async (t) => {
	const { service, book, root, revert } = await fixture(t);
	const paths = ['正文/binary.md', '正文/large.md', '正文/link.md', '正文/taken.md'];
	for (const path of paths) {
		await writeFile(join(book, path), '之前');
	}
	await service.send([...paths.map((path) => command('write', path, '之后')), command('write', chapter, '不能部分退回')].join('\n'));
	await writeFile(join(book, paths[0]), Buffer.from([80, 75, 0, 1]));
	await writeFile(join(book, paths[1]), Buffer.alloc(MAX_FILE_BYTES + 1, 97));
	await rm(join(book, paths[2]));
	await writeFile(join(root, 'outside.md'), '外面的原文');
	await symlink(join(root, 'outside.md'), join(book, paths[2]));
	await rm(join(book, paths[3]));
	await mkdir(join(book, paths[3]));
	const before = await manuscript(book);
	const result = await revert(itemsOf(service, 'turn')[0].record!);
	assert.deepEqual(Object.fromEntries(result.blocked.map(({ path, why }) => [path, why])), {
		[paths[0]]: 'binary',
		[paths[1]]: 'large',
		[paths[2]]: 'link',
		[paths[3]]: 'taken',
	});
	assert.deepEqual(await manuscript(book), before);
	assert.equal(await readFile(join(root, 'outside.md'), 'utf8'), '外面的原文');
	assert.equal(itemsOf(service, 'turn').length, 1);
});

test('story permissions allow prose and non-snapshot metadata without a question', async (t) => {
	const { service, book, revert } = await fixture(t);
	await service.send('ask edit 正文/新章.md\nask read 正文/新章.md\nask edit .novel-helper/templates/人物.md');
	assert.equal(said(service), 'answer: yesanswer: yesanswer: yes');
	assert.deepEqual(itemsOf(service, 'ask'), []);
	assert.equal(await readFile(join(book, '.novel-helper/templates/人物.md'), 'utf8'), 'asked');
	await revert(itemsOf(service, 'turn')[0].record!);
	assert.equal(existsSync(join(book, '.novel-helper/templates/人物.md')), false);
});

test('outside paths, commands, hidden folders and snapshots ask only once or reject; stopping settles unanswered permission', async (t) => {
	const { service, root, book } = await fixture(t);
	for (const text of [
		'ask edit ../outside.txt',
		'run echo hello',
		'ask edit .git/config',
		'ask edit .novel-helper/snapshots/do-not-write.txt',
	]) {
		const count = itemsOf(service, 'ask').length;
		const running = service.send(text);
		const ask = await until(() => itemsOf(service, 'ask')[count], 'permission');
		assert.deepEqual(
			ask.options.map((option) => option.kind),
			['allow_once', 'reject_once'],
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(service.state().busy, true);
		assert.equal(existsSync(join(root, 'outside.txt')), false);
		service.stop();
		await running;
		assert.equal(itemsOf(service, 'ask')[count].closed, true);
	}
	assert.equal(existsSync(join(book, '.git/config')), false);
	assert.equal(existsSync(join(book, '.novel-helper/snapshots/do-not-write.txt')), false);
	const running = service.send('ask edit ../outside.txt');
	const ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'next permission');
	service.answer(ask.id, false);
	await running;
	assert.equal(existsSync(join(root, 'outside.txt')), false);
	assert.equal(said(service), 'answer: no');
});

test('permissions resolve symbolic links and ask for binary files and directories', async (t) => {
	const { service, root, book } = await fixture(t);
	await writeFile(join(root, 'outside.txt'), 'outside');
	await symlink(join(root, 'outside.txt'), join(book, 'linked.txt'));
	await writeFile(join(book, 'binary.txt'), Buffer.from([0, 1]));
	await mkdir(join(book, 'directory'));
	for (const path of ['linked.txt', 'binary.txt', 'directory']) {
		const running = service.send(`ask edit ${path}`);
		const ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), path);
		service.answer(ask.id, false);
		await running;
	}
	assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), 'outside');
	assert.equal(itemsOf(service, 'ask').length, 3);
});

test('client filesystem operations read and atomically write inside, while outside access requires an answer', async (t) => {
	const { service, root, book } = await fixture(t);
	await service.send(command('fswrite', chapter, '客户端改的\n') + '\n' + command('fsread', chapter));
	assert.match(said(service), /客户端改的/);
	assert.equal(await readFile(join(book, chapter), 'utf8'), '客户端改的\n');
	await writeFile(join(root, 'outside.txt'), '外面');
	const pending = () => until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'filesystem permission');
	const reading = service.send('fsread ../outside.txt\nfsread 不存在.md');
	service.answer((await pending()).id, false);
	await reading;
	assert.match(said(service), /could not read \.\.\/outside\.txt: .*未获允许/);
	assert.match(said(service), /could not read 不存在\.md: .*文件已不存在/);
	// An existing file the agent has not read is refused before anyone is asked.
	const asked = itemsOf(service, 'ask').length;
	await service.send('fswrite ../outside.txt 不该写');
	assert.equal(itemsOf(service, 'ask').length, asked);
	assert.match(said(service), /could not write \.\.\/outside\.txt: .*重新读取/);
	const refused = service.send('fsread ../outside.txt\nfswrite ../outside.txt 不该写');
	service.answer((await pending()).id, true);
	service.answer((await pending()).id, false);
	await refused;
	assert.match(said(service), /could not write \.\.\/outside\.txt: .*未获允许/);
	assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), '外面');
	const running = service.send('fsread ../outside.txt\nfswrite ../outside.txt 允许这一次');
	for (let request = 0; request < 2; request++) {
		const ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'allowed filesystem permission');
		service.answer(ask.id, true);
	}
	await running;
	assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), '允许这一次');
});

test('diff uses the recorded before and after; opening is offered only while the disk still matches', async (t) => {
	const { service, book, snapshots } = await fixture(t);
	const original = await readFile(join(book, chapter), 'utf8');
	const deleted = await readFile(join(book, removed), 'utf8');
	await service.send([command('write', chapter, '新稿'), command('write', added, '新摘要'), command('delete', removed)].join('\n'));
	const id = itemsOf(service, 'turn')[0].record!;
	assert.deepEqual(await snapshots.diff(book, id, chapter), { path: chapter, before: original, after: '新稿', canOpen: true });
	assert.deepEqual(await snapshots.diff(book, id, added), { path: added, before: '', after: '新摘要', canOpen: true });
	assert.deepEqual(await snapshots.diff(book, id, removed), { path: removed, before: deleted, after: '', canOpen: false });
	await writeFile(join(book, chapter), '手改');
	assert.deepEqual(await snapshots.diff(book, id, chapter), { path: chapter, before: original, after: '新稿', canOpen: false });
	await assert.rejects(snapshots.diff(book, id, '../outside.txt'));
	await assert.rejects(snapshots.diff(book, id, join(book, chapter)));
});

test('history survives a new conversation and retention uses application settings', async (t) => {
	const { service, book, settings, snapshots } = await fixture(t);
	settings.set('assistant.snapshots.keep', 2);
	for (const text of ['一', '二', '三']) {
		await service.send(command('write', chapter, text));
	}
	await service.newSession();
	assert.deepEqual(service.state().items, []);
	assert.deepEqual((await snapshots.history(book)).map((record) => record.id).sort(), [2, 3]);
	await assert.rejects(snapshots.diff(book, 1, chapter));
});

test('current file, cursor line and selected text accompany every message; the actual folder names brief the session once', async (t) => {
	const { service: initial, book, index, open } = await fixture(t);
	await initial.dispose();
	await rename(join(book, '正文'), join(book, 'chapters'));
	const renamed = new BookIndex(book);
	await renamed.load();
	t.after(() => renamed.dispose());
	assert.equal(bookNames(renamed).chapters, 'chapters');
	assert.equal(bookNames(index).outlines, '大纲');
	const service = await open(book, async () => bookNames(renamed));
	const current = chapter.replace('正文/', 'chapters/');
	await service.send('echo', {
		path: current,
		line: 2,
		selection: { text: '林小满', startLine: 2, startColumn: 1, endLine: 2, endColumn: 4 },
	});
	assert.match(said(service), /你在帮一位作者写小说/);
	assert.ok(said(service).includes('`chapters/`'));
	assert.ok(said(service).includes(`当前打开的文件：${current}`));
	assert.match(said(service), /第 2 行第 1 列到第 2 行第 4 列/);
	assert.ok(said(service).includes('<selection>\n林小满\n</selection>'));
	await service.send('echo', { path: current, line: 7 });
	assert.doesNotMatch(said(service), /你在帮一位作者写小说/);
	assert.match(said(service), /光标在第 7 行/);
	await assert.rejects(service.send('echo', { path: '../outside.txt', line: 1 }));
});

test('system-prompt capable agents receive the brief there and no repeated brief in messages', async (t) => {
	const { service } = await fixture(t, ['--system-prompt']);
	await service.send('system');
	assert.match(said(service), /你在帮一位作者写小说/);
	assert.match(said(service), /`正文\//);
	await service.send('echo');
	assert.equal(said(service), '');
});

test('stop cancels the turn; new conversation first cancels, closes the old session and clears the panel', async (t) => {
	const { service } = await fixture(t, ['--close']);
	await service.send('session');
	const previous = said(service).split(' ')[0];
	let running = service.send('say 开始\nwait');
	await until(() => said(service) === '开始', 'stream');
	service.stop();
	await running;
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'cancelled');
	running = service.send('say 再开始\nwait');
	await until(() => said(service) === '再开始', 'second stream');
	await service.newSession();
	await running;
	assert.deepEqual(service.state().items, []);
	await service.send('session');
	assert.notEqual(said(service).split(' ')[0], previous);
	assert.ok(said(service).includes(`closed=${previous}`));
});

test('agent exit records its partial changes and stderr, and the next message resumes the session', async (t) => {
	const { service, userData } = await fixture(t, ['--resume']);
	await service.send('session');
	const previous = said(service).split(' ')[0];
	await service.send(command('write', chapter, '半稿') + '\nstderr partial failure\nexit 7');
	const turn = itemsOf(service, 'turn').at(-1)!;
	assert.equal(turn.stop, 'failed');
	assert.deepEqual(
		turn.changes.map((change) => change.path),
		[chapter],
	);
	const notices = itemsOf(service, 'notice');
	assert.ok(notices.some((notice) => notice.level === 'error' && /退出|结束/.test(notice.text)));
	assert.ok(notices.some((notice) => notice.detail?.includes('partial failure')));
	const logs = filesIn(userData).filter((file) => file.endsWith('.log'));
	assert.ok(logs.length);
	assert.ok(
		(await Promise.all(logs.map((file) => readFile(join(userData, file), 'utf8')))).some((text) => text.includes('partial failure')),
	);
	await service.send('session');
	assert.equal(said(service).split(' ')[0], previous);
});

test('missing commands, unauthenticated agents and immediate exit have distinct explanations', async (t) => {
	const missing = await fixture(t);
	missing.settings.set('assistant.command', join(missing.root, 'no-such-command'));
	await missing.service.send('say 不会发送');
	assert.match(itemsOf(missing.service, 'notice').at(-1)!.text, /找不到|未找到/);
	assert.deepEqual(itemsOf(missing.service, 'user'), []);
	const auth = await fixture(t, ['--auth']);
	await auth.service.send('say 不会发送');
	assert.match(itemsOf(auth.service, 'notice').at(-1)!.text, /登录/);
	const exited = await fixture(t, ['--exit-on-start']);
	await exited.service.send('say 不会发送');
	assert.match(itemsOf(exited.service, 'notice').at(-1)!.text, /启动/);
	assert.equal(itemsOf(exited.service, 'notice').at(-1)!.detail, 'fake agent could not start');
	const unset = await fixture(t);
	unset.settings.set('assistant.command', ' ');
	await unset.service.send('say 不会发送');
	assert.match(itemsOf(unset.service, 'notice').at(-1)!.text, /命令/);
});

test('disposing the window service stops a running agent and one still initializing', async (t) => {
	for (const flags of [[], ['--init-hangs']]) {
		const fixtureValue = await fixture(t, flags);
		const { root, settings, service } = fixtureValue;
		const pidFile = join(root, 'pid');
		settings.set('assistant.args', [fakeAgent, ...flags, `--pid=${pidFile}`]);
		const running = service.send('say 开始\nwait');
		const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'), 'agent pid'));
		assert.equal(alive(pid), true);
		await service.dispose();
		await running;
		await until(() => !alive(pid), 'agent exit');
	}
});

test('transcripts and session ids live under userData per book, survive reopening, and never enter manuscripts', async (t) => {
	const { service, book, userData, open, root } = await fixture(t, ['--resume']);
	const before = filesIn(book);
	await service.send('session\nsay 保留下来的对话');
	const previous = said(service).split(' ')[0];
	const savedItems = service.state().items;
	await service.dispose();
	const file = join(userData, 'assistant', createHash('sha256').update(book).digest('hex') + '.json');
	assert.ok((await readFile(file, 'utf8')).includes(previous));
	assert.deepEqual(
		filesIn(book).filter((file) => !file.startsWith('.novel-helper/snapshots/')),
		before,
	);
	const reopened = await open();
	assert.deepEqual(reopened.state().items, JSON.parse(JSON.stringify(savedItems)));
	await reopened.send('session');
	assert.equal(said(reopened).split(' ')[0], previous);
	const otherBook = join(root, 'other-book');
	await cp(resolve('examples'), otherBook, { recursive: true });
	const other = await open(otherBook);
	assert.deepEqual(other.state().items, []);
	await other.send('say 另一本书');
	assert.equal((await readdir(join(userData, 'assistant'))).filter((name) => name.endsWith('.json')).length, 2);
});

test('reopening with an agent without resume explains that the conversation is new', async (t) => {
	const { service, open } = await fixture(t);
	await service.send('session');
	const previous = said(service).split(' ')[0];
	await service.dispose();
	const reopened = await open();
	await reopened.send('session');
	assert.notEqual(said(reopened).split(' ')[0], previous);
	assert.ok(itemsOf(reopened, 'notice').some((notice) => /新.*会话|新.*对话/.test(notice.text)));
});

test('restore and sending share mutual exclusion in both directions', async (t) => {
	const { service, book, snapshots, revert } = await fixture(t);
	await service.send(command('write', chapter, '新稿'));
	const record = itemsOf(service, 'turn')[0].record!;
	const before = itemsOf(service, 'user').length;
	const restoring = revert(record);
	assert.equal(await service.send('write 正文/unwanted.md 不应同时写'), false);
	await restoring;
	assert.equal(itemsOf(service, 'user').length, before);
	assert.equal(existsSync(join(book, '正文/unwanted.md')), false);

	// Reverse direction: an in-flight assistant turn rejects snapshot revert with a busy error.
	const running = service.send('say 正在运行\nwait');
	await until(() => said(service) === '正在运行' && service.state().busy, 'busy turn');
	await assert.rejects(snapshots.revert(book, record), /助手正在处理这本书/);
	service.stop();
	await running;
});

test('a short launch PATH uses the injected login shell path once and finds the custom command', async (t) => {
	const { service, settings } = await fixture(t);
	let calls = 0;
	const login = cachedLoginPath(async () => {
		calls++;
		return dirname(process.execPath) + ':/usr/bin:/bin';
	});
	const previous = process.env.PATH;
	try {
		process.env.PATH = '/no-commands-here';
		const [one, two] = await Promise.all([login(), login()]);
		assert.equal(one, two);
		assert.equal(calls, 1);
		process.env.PATH = one;
		settings.set('assistant.command', basename(process.execPath));
		await service.send('say 找到了');
		assert.equal(said(service), '找到了');
	} finally {
		process.env.PATH = previous;
	}
});

test('the Claude preset pins its adapter and enters the asking mode using the fake agent', async (t) => {
	const { service, settings } = await fixture(t);
	settings.set('assistant.agent', 'claude');
	const start = AgentClient.start;
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof start>[0],
			cwd: Parameters<typeof start>[1],
			handlers: Parameters<typeof start>[2],
			signal: Parameters<typeof start>[3],
		) => {
			assert.deepEqual(chosen, { command: 'npx', args: ['-y', CLAUDE_ADAPTER], mode: 'default' });
			return start({ command: process.execPath, args: [fakeAgent, '--modes'], mode: chosen.mode }, cwd, handlers, signal);
		},
	);
	await service.send('session');
	assert.match(said(service), /mode=default/);
});

test('a missing npx is explained without starting or downloading an adapter', async (t) => {
	const { service, settings, root } = await fixture(t);
	settings.set('assistant.agent', 'claude');
	const previous = process.env.PATH;
	try {
		process.env.PATH = join(root, 'empty-path');
		await service.send('say 不会启动适配器');
		assert.match(itemsOf(service, 'notice').at(-1)!.text, /找不到 npx/);
		assert.deepEqual(itemsOf(service, 'user'), []);
	} finally {
		process.env.PATH = previous;
	}
});

test('client writes through an inside symlink preserve the link and snapshot the target for restore', async (t) => {
	const { service, book, revert } = await fixture(t);
	const original = await readFile(join(book, chapter));
	const alias = 'linked-chapter.md';
	await symlink(chapter, join(book, alias));
	await service.send(command('fswrite', alias, '通过链接改的正文\r\n'));
	assert.deepEqual(itemsOf(service, 'ask'), []);
	assert.equal((await lstat(join(book, alias))).isSymbolicLink(), true);
	assert.equal(await readlink(join(book, alias)), chapter);
	assert.deepEqual(await readFile(join(book, chapter)), Buffer.from('通过链接改的正文\r\n'));
	const turn = itemsOf(service, 'turn').at(-1)!;
	assert.deepEqual(
		turn.changes.map((change) => change.path),
		[chapter],
	);
	await revert(turn.record!);
	assert.deepEqual(await readFile(join(book, chapter)), original);
	assert.equal((await lstat(join(book, alias))).isSymbolicLink(), true);
	assert.equal(await readlink(join(book, alias)), chapter);
});

test('existing and dangling external symlinks require permission; denied writes change nothing and approved writes preserve links', async (t) => {
	const { service, book, root } = await fixture(t);
	for (const exists of [true, false]) {
		const name = exists ? 'external' : 'dangling';
		const target = join(root, `${name}.md`);
		const alias = `${name}-link.md`;
		if (exists) {
			await writeFile(target, '外面的原文');
		}
		await symlink(target, join(book, alias));
		// An existing target has to be read first: a write to a file the agent has not seen is refused without asking.
		let running = service.send([...(exists ? [command('fsread', alias)] : []), command('fswrite', alias, '未允许的内容')].join('\n'));
		let ask;
		if (exists) {
			ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'read before the denied write');
			service.answer(ask.id, true);
		}
		ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'linked write permission');
		service.answer(ask.id, false);
		await running;
		assert.equal(existsSync(target), exists);
		if (exists) {
			assert.equal(await readFile(target, 'utf8'), '外面的原文');
		}
		assert.equal((await lstat(join(book, alias))).isSymbolicLink(), true);
		running = service.send([...(exists ? [command('fsread', alias)] : []), command('fswrite', alias, '明确允许的内容')].join('\n'));
		if (exists) {
			ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'read current external content');
			service.answer(ask.id, true);
		}
		ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'approved linked write');
		service.answer(ask.id, true);
		await running;
		assert.equal(await readFile(target, 'utf8'), '明确允许的内容');
		assert.equal((await lstat(join(book, alias))).isSymbolicLink(), true);
		assert.equal(await readlink(join(book, alias)), target);
	}
});

test('registry reopening waits for the old window final transcript while another book opens independently', async (t) => {
	const { service, book, root, open } = await fixture(t, ['--resume']);
	const otherBook = join(root, 'other-book');
	await cp(resolve('examples'), otherBook, { recursive: true });
	const registry = new AssistantRegistry();
	assert.equal(await registry.get(book, async () => service), service);
	const turn = service.send('say 关窗前最后的回复\nwait');
	await until(() => said(service) === '关窗前最后的回复', 'last reply before close');
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const dispose = service.dispose.bind(service);
	t.mock.method(service, 'dispose', async () => {
		await gate;
		await dispose();
	});
	let reloaded = false;
	try {
		assert.equal(registry.busy(book), true);
		const closing = registry.close(book);
		const opening = registry.get(book, async () => {
			reloaded = true;
			return open();
		});
		assert.equal(registry.busy(book), false);
		const other = await registry.get(otherBook, () => open(otherBook));
		await other.send('say 另一本书不必等待');
		assert.equal(said(other), '另一本书不必等待');
		assert.equal(reloaded, false);
		release();
		await closing;
		await turn;
		const reopened = await opening;
		assert.equal(reloaded, true);
		assert.deepEqual(reopened.state().items, JSON.parse(JSON.stringify(service.state().items)));
		assert.equal(itemsOf(reopened, 'turn').length, 1);
		assert.ok(itemsOf(reopened, 'agent').some((item) => item.text === '关窗前最后的回复'));
		const one = reopened.send('say 这一册在等\nwait');
		const two = other.send('say 另一册在等\nwait');
		await until(() => said(reopened) === '这一册在等' && said(other) === '另一册在等', 'both agents waiting');
		await registry.closeAll();
		await Promise.all([one, two]);
		assert.equal(await reopened.send('say 不应重新启动'), false);
		assert.equal(await other.send('say 不应重新启动'), false);
	} finally {
		release();
		await registry.closeAll();
	}
});

test('an older registry close cannot erase a newer close that a third window must wait for', async (t) => {
	const { service, book, open } = await fixture(t);
	const registry = new AssistantRegistry();
	await registry.get(book, async () => service);
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const secondGate = new Promise<void>((resolve) => {
		releaseSecond = resolve;
	});
	const disposeFirst = service.dispose.bind(service);
	t.mock.method(service, 'dispose', async () => {
		await firstGate;
		await disposeFirst();
	});
	let secondClosing = false;
	let thirdCreated = false;
	try {
		const firstClose = registry.close(book);
		void registry.get(book, async () => {
			const second = await open();
			const disposeSecond = second.dispose.bind(second);
			t.mock.method(second, 'dispose', async () => {
				secondClosing = true;
				await secondGate;
				await disposeSecond();
			});
			return second;
		});
		const secondClose = registry.close(book);
		releaseFirst();
		await firstClose;
		await until(() => secondClosing, 'second window close');
		const third = registry.get(book, async () => {
			thirdCreated = true;
			return open();
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(thirdCreated, false);
		releaseSecond();
		await secondClose;
		await third;
		assert.equal(thirdCreated, true);
	} finally {
		releaseFirst();
		releaseSecond();
		await registry.closeAll();
	}
});

test('client writes reject mid-turn user saves against the snapshot, last read, or last write and the turn continues', async (t) => {
	for (const basis of ['snapshot', 'read', 'write']) {
		const { service, book, index } = await fixture(t);
		const prefix =
			basis === 'read' ? [command('fsread', chapter)] : basis === 'write' ? [command('fswrite', chapter, '助手先写的。\r\n')] : [];
		const running = service.send(
			[...prefix, 'run checkpoint', command('fswrite', chapter, '覆盖整篇的旧稿'), 'say 这一轮继续完成'].join('\n'),
		);
		const ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'paused before writing');
		const before = await index.read(chapter);
		const mine = before.text + '用户在这一轮中途加的一句。\n';
		assert.deepEqual(await index.save(chapter, mine, before.text), { saved: true });
		const saved = await readFile(join(book, chapter));
		service.answer(ask.id, false);
		assert.equal(await running, true);
		assert.deepEqual(await readFile(join(book, chapter)), saved, basis);
		assert.match(said(service), /文件已被改动.*重新读取/s);
		assert.match(said(service), /这一轮继续完成/);
		assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'end_turn');
		assert.equal(itemsOf(service, 'ask').length, 1);
	}
});

test('a fresh client read permits editing the current file and each successful write becomes the next baseline', async (t) => {
	const { service, book } = await fixture(t);
	const running = service.send(
		[
			command('fsread', chapter),
			'run checkpoint',
			command('fsread', chapter),
			command('fswrite', chapter, '基于新读到的正文修改。\r\n'),
			command('fswrite', chapter, '接着修改上一稿。\r\n'),
		].join('\n'),
	);
	const ask = await until(() => itemsOf(service, 'ask').find((item) => !item.answer && !item.closed), 'paused before re-reading');
	await writeFile(join(book, chapter), '\ufeff用户已改。\r\n');
	service.answer(ask.id, false);
	await running;
	assert.match(said(service), /用户已改/);
	assert.doesNotMatch(said(service), /could not write/);
	assert.deepEqual(await readFile(join(book, chapter)), Buffer.from('接着修改上一稿。\r\n'));
	await service.send(command('fswrite', chapter, '下一轮以新快照为准。'));
	assert.equal(await readFile(join(book, chapter), 'utf8'), '下一轮以新快照为准。');
});

test('client reads reject non-UTF-8 manuscripts without returning replacement characters or changing bytes', async (t) => {
	const { service, book } = await fixture(t);
	const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a]);
	await writeFile(join(book, chapter), gbk);
	await service.send([command('fsread', chapter), command('fswrite', chapter, '不能用乱码覆盖旧稿'), 'say 继续处理别的内容'].join('\n'));
	assert.match(said(service), /could not read.*不是 UTF-8/s);
	assert.doesNotMatch(said(service), /\ufffd/);
	assert.match(said(service), /继续处理别的内容/);
	assert.deepEqual(await readFile(join(book, chapter)), gbk);
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'end_turn');
});

test('streamed events carry only the changed item and preserve every unchanged renderer item reference', async (t) => {
	const { service } = await fixture(t);
	await service.send('say 之前的对话');
	let rendered = service.state();
	const events: AssistantEvent[] = [];
	const off = service.onChanged((event) => {
		events.push(event);
		const previous = rendered;
		rendered = applyAssistantEvent(rendered, event);
		if (event.type === 'item') {
			assert.deepEqual(Object.keys(event).sort(), ['index', 'item', 'type']);
			previous.items.forEach((item, index) => {
				if (index !== event.index) {
					assert.equal(rendered.items[index], item);
				}
			});
		}
	});
	const state = t.mock.method(service, 'state');
	await service.send('say 第一段\nthink 想法\nsay 第二段');
	assert.equal(state.mock.callCount(), 0);
	state.mock.restore();
	assert.equal(
		events.some((event) => event.type === 'state'),
		false,
	);
	const replies = events.filter((event) => event.type === 'item' && event.item.kind === 'agent');
	assert.equal(replies.length, 4);
	assert.deepEqual(rendered, service.state());
	await service.newSession();
	assert.deepEqual(rendered.items, []);
	assert.equal(events.at(-1)?.type, 'state');
	off();
});

test('application shutdown persists a stopped turn without a process-exit error when the book reopens', async (t) => {
	const { service, open } = await fixture(t, ['--resume']);
	const running = service.send(command('fswrite', chapter, '已完成的半稿') + '\nsay 等待关窗\nwait');
	await until(() => said(service).includes('等待关窗'), 'running turn');
	await service.dispose();
	await running;
	const reopened = await open();
	assert.equal(itemsOf(reopened, 'turn').at(-1)?.stop, 'cancelled');
	assert.equal(reopened.state().items.at(-1)?.kind, 'turn');
	assert.equal(
		itemsOf(reopened, 'notice').some((item) => item.level === 'error'),
		false,
	);
	assert.equal(itemsOf(reopened, 'turn').at(-1)?.changes[0].path, chapter);
});

test('agent model and thought-level options reach state, update via set_config_option and notifications, and block changes while busy', async (t) => {
	const withoutOptions = await fixture(t);
	assert.deepEqual(withoutOptions.service.state().options, []);
	await withoutOptions.service.send('say 无选项');
	assert.deepEqual(withoutOptions.service.state().options, []);
	assert.equal(await withoutOptions.service.setOption('model', 'opus'), false);

	const { service } = await fixture(t, ['--options', '--modes']);
	let rendered = service.state();
	const off = service.onChanged((event) => {
		rendered = applyAssistantEvent(rendered, event);
	});
	await service.send('config');
	assert.equal(said(service), 'model=sonnet effort=medium');
	assert.deepEqual(service.state().options, [
		{
			id: 'model',
			name: 'Model',
			category: 'model',
			value: 'sonnet',
			values: [
				{ value: 'sonnet', name: 'Sonnet' },
				{ value: 'opus', name: 'Opus' },
			],
		},
		{
			id: 'effort',
			name: 'Effort',
			category: 'thought_level',
			value: 'medium',
			values: [
				{ value: 'low', name: 'Low' },
				{ value: 'medium', name: 'Medium' },
				{ value: 'high', name: 'High' },
			],
		},
	]);
	assert.deepEqual(rendered, service.state());

	assert.equal(await service.setOption('model', 'opus'), true);
	assert.equal(await service.setOption('effort', 'high'), true);
	assert.equal(rendered.options[0].value, 'opus');
	assert.equal(rendered.options[1].value, 'high');
	await service.send('config');
	assert.equal(said(service), 'model=opus effort=high');

	// Agent-pushed config_option_update updates the state immediately.
	await service.send('setconfig effort low\nconfig');
	assert.equal(said(service), 'model=opus effort=low');
	assert.equal(service.state().options[1].value, 'low');
	assert.equal(rendered.options[1].value, 'low');

	// Changing options while a turn is running is rejected.
	const running = service.send('say 进行中\nwait');
	await until(() => said(service) === '进行中' && service.state().busy, 'busy turn');
	assert.equal(await service.setOption('model', 'sonnet'), false);
	assert.equal(service.state().options[0].value, 'opus');
	service.stop();
	await running;
	await service.send('config');
	assert.equal(said(service), 'model=opus effort=low');
	off();
});

test('remembered selections apply before new or resumed messages, fall back to agent defaults when absent, and stay separate per agent', async (t) => {
	const { service, userData, book, index, open, root } = await fixture(t, ['--options', '--close', '--resume']);
	await service.send('config');
	assert.equal(await service.setOption('model', 'opus'), true);
	assert.equal(await service.setOption('effort', 'high'), true);

	// New session applies remembered options before sending the first message.
	await service.newSession();
	assert.equal(service.state().options[0].value, 'opus');
	await service.send('config');
	assert.equal(said(service), 'model=opus effort=high');

	// Agent crash and restart resumes with the real current value.
	await service.send('stderr crash\nexit 2');
	await service.send('config');
	assert.equal(said(service), 'model=opus effort=high');
	assert.equal(service.state().options[0].value, 'opus');
	await service.dispose();

	// Reloading settings from disk exposes cached options before starting the agent.
	const pidFile = join(root, 'lazy.pid');
	const reloadedSettings = new SettingsStore(userData);
	assert.equal(reloadedSettings.get()['assistant.agent'], 'custom');
	const reopened = await open(book, async () => bookNames(index), reloadedSettings);
	assert.equal(reopened.state().options[0].value, 'opus');
	assert.equal(reopened.state().options[1].value, 'high');
	assert.equal(await reopened.setOption('effort', 'low'), true);
	assert.equal(reopened.state().options[1].value, 'low');

	// Separate per-agent storage: preset Claude vs custom commands do not overwrite one another.
	reloadedSettings.set('assistant.args', [fakeAgent, '--options', `--pid=${pidFile}`, '--models=haiku:Haiku,sonnet:Sonnet']);
	reopened.refreshOptions();
	assert.deepEqual(reopened.state().options, []);
	assert.equal(existsSync(pidFile), false);
	await reopened.send('config');
	assert.equal(existsSync(pidFile), true);
	assert.equal(said(reopened), 'model=haiku effort=medium');
	assert.equal(await reopened.setOption('model', 'sonnet'), true);

	// Switching to preset Claude uses its own separate stored options, and falls back to the agent default if a remembered model disappears.
	reloadedSettings.set('assistant.agent', 'claude');
	reopened.refreshOptions();
	assert.deepEqual(reopened.state().options, []);
	let claudeModels = '--models=sonnet:Sonnet,opus:Opus';
	const start = AgentClient.start;
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof start>[0],
			cwd: Parameters<typeof start>[1],
			handlers: Parameters<typeof start>[2],
			signal: Parameters<typeof start>[3],
		) =>
			start(
				{ command: process.execPath, args: [fakeAgent, '--options', '--close', claudeModels], mode: chosen.mode },
				cwd,
				handlers,
				signal,
			),
	);
	await reopened.send('config');
	assert.equal(said(reopened), 'model=sonnet effort=medium');
	assert.equal(await reopened.setOption('model', 'opus'), true);
	await reopened.dispose();

	claudeModels = '--models=sonnet:Sonnet,haiku:Haiku';
	const afterUpgrade = await open(book, async () => bookNames(index), reloadedSettings);
	assert.equal(afterUpgrade.state().options[0].value, 'opus');
	await afterUpgrade.send('config');
	assert.equal(said(afterUpgrade), 'model=sonnet effort=medium');
	assert.equal(afterUpgrade.state().options[0].value, 'sonnet');
	assert.deepEqual(
		afterUpgrade.state().options[0].values.map((entry) => entry.value),
		['sonnet', 'haiku'],
	);

	// Switching back to the first custom command still remembers its own choice.
	t.mock.restoreAll();
	reloadedSettings.set('assistant.agent', 'custom');
	reloadedSettings.set('assistant.args', [fakeAgent, '--options', '--close', '--resume']);
	afterUpgrade.refreshOptions();
	assert.equal(afterUpgrade.state().options[0].value, 'opus');
	assert.equal(afterUpgrade.state().options[1].value, 'low');
});

test('changing an option in one window while ACP replies does not overwrite another window selection', async (t) => {
	const { service: windowA, root, open } = await fixture(t, ['--options', '--slow-set-model']);
	const otherBook = join(root, 'other-book');
	const thirdBook = join(root, 'third-book');
	await cp(resolve('examples'), otherBook, { recursive: true });
	await cp(resolve('examples'), thirdBook, { recursive: true });
	const windowB = await open(otherBook);

	await windowA.send('config');
	await windowB.send('config');

	const changingModel = windowA.setOption('model', 'opus');
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.equal(await windowB.setOption('effort', 'high'), true);
	assert.equal(await changingModel, true);

	const windowC = await open(thirdBook);
	assert.equal(windowC.state().options[0].value, 'opus');
	assert.equal(windowC.state().options[1].value, 'high');
	await windowC.send('config');
	assert.equal(said(windowC), 'model=opus effort=high');
});

test('applyStoredOptions restores model before thought level when only the chosen model offers that level', async (t) => {
	const { service, settings } = await fixture(t, ['--options', '--opus-high', '--close']);
	await service.send('config');
	assert.equal(said(service), 'model=sonnet effort=medium');
	assert.deepEqual(
		service.state().options[1].values.map((entry) => entry.value),
		['low', 'medium'],
	);

	const cached = service.state().options;
	const agent = JSON.stringify({
		command: process.execPath,
		args: [fakeAgent, '--options', '--opus-high', '--close'],
	});
	// Write `effort` before `model` in insertion order so object iteration visits `effort` first.
	settings.setAssistantSelection(agent, 'effort', 'high', cached);
	settings.setAssistantSelection(agent, 'model', 'opus', cached);
	assert.deepEqual(Object.keys(settings.assistantOptions(agent)!.selected), ['effort', 'model']);

	await service.newSession();
	await service.send('config');
	assert.equal(said(service), 'model=opus effort=high');
	assert.equal(service.state().options[0].value, 'opus');
	assert.equal(service.state().options[1].value, 'high');
});

test('applyStoredOptions leaves concurrent selections untouched and preserves remembered values absent from the current list', async (t) => {
	const flags = ['--options', '--opus-high', '--close', '--models=sonnet:Sonnet,haiku:Haiku,opus:Opus'];
	const { service: windowA, settings, root, open } = await fixture(t, flags);
	const otherBook = join(root, 'other-book');
	const thirdBook = join(root, 'third-book');
	await cp(resolve('examples'), otherBook, { recursive: true });
	await cp(resolve('examples'), thirdBook, { recursive: true });
	const windowB = await open(otherBook);
	const agent = JSON.stringify({ command: process.execPath, args: [fakeAgent, ...flags] });

	await windowB.send('config');
	assert.equal(await windowB.setOption('model', 'haiku'), true);

	const realSetConfig = AgentClient.prototype.setConfigOption;
	let enteredRestore!: () => void;
	let releaseRestore!: () => void;
	const reachedRestore = new Promise<void>((resolve) => (enteredRestore = resolve));
	const restoreGate = new Promise<void>((resolve) => (releaseRestore = resolve));
	const holdRestore = t.mock.method(
		AgentClient.prototype,
		'setConfigOption',
		async function (this: AgentClient, id: string, value: string) {
			if (id === 'model' && value === 'haiku') {
				holdRestore.mock.restore();
				enteredRestore();
				await restoreGate;
			}
			return realSetConfig.call(this, id, value);
		},
	);

	// Window A begins restoring `haiku`; meanwhile Window B switches to `opus` and its exclusive `high` effort.
	const sendingA = windowA.send('config');
	await reachedRestore;
	assert.equal(await windowB.setOption('model', 'opus'), true);
	assert.equal(await windowB.setOption('effort', 'high'), true);
	releaseRestore();
	await sendingA;

	assert.equal(said(windowA), 'model=haiku effort=medium');
	assert.deepEqual(settings.assistantOptions(agent)?.selected, { model: 'opus', effort: 'high' });

	const windowC = await open(thirdBook);
	await windowC.send('config');
	assert.equal(said(windowC), 'model=opus effort=high');

	// When an agent session omits remembered values, UI shows the agent's current values while remembered selections stay intact.
	settings.set('assistant.agent', 'claude');
	const claudeAgent = JSON.stringify({ command: 'npx', args: ['-y', CLAUDE_ADAPTER], mode: 'default' });
	let claudeModels = '--models=sonnet:Sonnet,opus:Opus';
	const start = AgentClient.start;
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof start>[0],
			cwd: Parameters<typeof start>[1],
			handlers: Parameters<typeof start>[2],
			signal: Parameters<typeof start>[3],
		) =>
			start(
				{ command: process.execPath, args: [fakeAgent, '--options', '--opus-high', '--close', claudeModels], mode: chosen.mode },
				cwd,
				handlers,
				signal,
			),
	);
	await windowC.newSession();
	await windowC.send('config');
	assert.equal(await windowC.setOption('model', 'opus'), true);
	assert.equal(await windowC.setOption('effort', 'high'), true);
	assert.deepEqual(settings.assistantOptions(claudeAgent)?.selected, { model: 'opus', effort: 'high' });

	await windowC.dispose();
	claudeModels = '--models=sonnet:Sonnet,haiku:Haiku';
	const upgraded = await open(thirdBook);
	await upgraded.newSession();
	await upgraded.send('config');
	assert.equal(said(upgraded), 'model=sonnet effort=medium');
	assert.equal(upgraded.state().options[0].value, 'sonnet');
	assert.equal(upgraded.state().options[1].value, 'medium');
	assert.deepEqual(settings.assistantOptions(claudeAgent)?.selected, { model: 'opus', effort: 'high' });

	// Once the agent reports `opus` again, the preserved selection applies automatically.
	await upgraded.dispose();
	claudeModels = '--models=sonnet:Sonnet,opus:Opus';
	const restored = await open(thirdBook);
	await restored.newSession();
	await restored.send('config');
	assert.equal(said(restored), 'model=opus effort=high');
});

test('probe fetches uncached options with descriptions without sending messages, and skips starting when cached', async (t) => {
	const pidFile = join(tmpdir(), `novel-probe-${process.pid}-${Date.now()}.pid`);
	t.after(() => rm(pidFile, { force: true }));
	const flags = [
		'--options',
		'--slow-open',
		`--pid=${pidFile}`,
		'--models=fable[1m]:Fable 5.2:Balanced model,opus:Opus 5.5',
		'--efforts=default:Default,medium:Medium,max:Max',
	];
	const { service, userData, book, index, open } = await fixture(t, flags);
	let rendered = service.state();
	const events: AssistantEvent[] = [];
	const off = service.onChanged((event) => {
		events.push(event);
		rendered = applyAssistantEvent(rendered, event);
	});

	assert.equal(existsSync(pidFile), false);
	const probing = service.probe();
	await until(() => rendered.probing === true, 'probing flag');
	assert.equal(service.state().probing, true);
	assert.equal(service.state().busy, false);
	assert.equal(await probing, true);
	assert.equal(existsSync(pidFile), true);
	assert.equal(rendered.probing, undefined);
	assert.deepEqual(rendered, service.state());
	assert.deepEqual(service.state().items, []);
	assert.deepEqual(service.state().options, [
		{
			id: 'model',
			name: 'Model',
			category: 'model',
			value: 'fable[1m]',
			values: [
				{ value: 'fable[1m]', name: 'Fable 5.2', description: 'Balanced model' },
				{ value: 'opus', name: 'Opus 5.5' },
			],
		},
		{
			id: 'effort',
			name: 'Effort',
			category: 'thought_level',
			value: 'medium',
			values: [
				{ value: 'default', name: 'Default' },
				{ value: 'medium', name: 'Medium' },
				{ value: 'max', name: 'Max' },
			],
		},
	]);

	assert.equal(await service.setOption('model', 'opus'), true);
	assert.equal(await service.setOption('effort', 'max'), true);
	off();
	await service.dispose();
	await rm(pidFile, { force: true });

	// Reopening with cached options does not start the agent during probe().
	const reloadedSettings = new SettingsStore(userData);
	const reopened = await open(book, async () => bookNames(index), reloadedSettings);
	assert.equal(reopened.state().options[0].value, 'opus');
	assert.equal(reopened.state().options[0].values[0].description, 'Balanced model');
	assert.equal(await reopened.probe(), false);
	assert.equal(existsSync(pidFile), false);
	await reopened.send('config');
	assert.equal(existsSync(pidFile), true);
	assert.equal(said(reopened), 'model=opus effort=max');
});

test('switching from agent A to agent B while A is opening its session stops A and binds B to its own client and session', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'novel-switch-probe-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const pidFileA = join(dir, 'a.pid');
	const openingA = join(dir, 'a.opening');
	const pidFileB = join(dir, 'b.pid');

	const { service, settings } = await fixture(t, [
		'--options',
		'--close',
		`--pid=${pidFileA}`,
		`--opening=${openingA}`,
		'--open-delay=250',
		'--models=sonnet:AgentA',
	]);

	const probingA = service.probe();
	await until(() => existsSync(openingA) && readFileSync(openingA, 'utf8').trim().length > 0, 'agent A inside session/new');
	const pidA = Number(readFileSync(openingA, 'utf8').trim());
	assert.equal(Number.isInteger(pidA) && pidA > 0, true);

	settings.set('assistant.args', [fakeAgent, '--options', '--close', `--pid=${pidFileB}`, '--models=opus:AgentB']);
	service.refreshOptions();
	const probingB = service.probe();

	assert.equal(await probingB, true);
	assert.equal(await probingA, false);
	await new Promise((resolve) => setTimeout(resolve, 300));

	const pidB = Number(readFileSync(pidFileB, 'utf8').trim());
	assert.notEqual(pidB, pidA);
	assert.throws(() => process.kill(pidA, 0));
	process.kill(pidB, 0);

	assert.equal(service.state().probing, undefined);
	assert.equal(service.state().options[0].value, 'opus');
	assert.equal(service.state().options[0].values[0].name, 'AgentB');

	await service.send('session');
	assert.match(said(service), new RegExp(`^fake-${pidB}-1\\b`));
});

test('assistant turns record selected model, four token counts, cumulative cost delta, session reset, and token-only turns', async (t) => {
	const { service, usage } = await fixture(t, ['--options', '--close', '--models=fable:Fable 5.2,opus:Opus 4.6']);
	await service.probe();
	assert.equal(await service.setOption('model', 'opus'), true);

	await service.send('cost 0.12\nusage 100 40 500 80\nsay 第一轮');
	await service.send('cost 0.30\nusage 150 60 700 20\nsay 第二轮');

	// Switch to Fable 5.2 and send a turn without cost (token-only).
	assert.equal(await service.setOption('model', 'fable'), true);
	await service.send('usage 80 30 200 10\nsay 无金额轮');

	// Reopening session resets cumulative session cost baseline to 0.
	await service.newSession();
	await service.send('cost 0.05\nusage 50 20 100 0\nsay 新会话轮');

	const byModel = totalsFor(await usage.load(), dayKey(new Date()));
	const opus = byModel[assistantUsageKey('Opus 4.6')];
	assert.equal(opus.requests, 2);
	assert.equal(opus.input, 250);
	assert.equal(opus.output, 100);
	assert.equal(opus.cacheRead, 1200);
	assert.equal(opus.cacheWrite, 100);
	assert.ok(Math.abs(opus.cost - 0.3) < 1e-9);

	const fable = byModel[assistantUsageKey('Fable 5.2')];
	assert.equal(fable.requests, 2);
	assert.equal(fable.input, 130);
	assert.equal(fable.output, 50);
	assert.equal(fable.cacheRead, 300);
	assert.equal(fable.cacheWrite, 10);
	assert.equal(fable.unpriced, 1);
	assert.ok(Math.abs(fable.cost - 0.05) < 1e-9);
});

test('usage write failure happens after snapshot finish, diff recording and turn-end notification and only adds an error notice', async (t) => {
	const { service, book, userData, snapshots } = await fixture(t, ['--options', '--models=opus:Opus 4.6']);
	const original = await readFile(join(book, chapter), 'utf8');
	// Occupy usage.json with a directory so UsageStore.add fails on disk write.
	await mkdir(join(userData, 'usage.json'));

	const ended: Change[][] = [];
	service.onTurnEnded((changes) => ended.push(changes));

	assert.equal(
		await service.send([command('write', chapter, '助手修改后的正文'), 'cost 0.15', 'usage 120 50 0 0', 'say 修改完毕'].join('\n')),
		true,
	);

	assert.equal(ended.length, 1);
	assert.deepEqual(
		ended[0].map((change) => change.path),
		[chapter],
	);
	const turns = itemsOf(service, 'turn');
	assert.equal(turns.length, 1);
	assert.equal(turns[0].stop, 'end_turn');
	assert.ok(turns[0].record !== undefined);
	assert.equal((await snapshots.history(book)).length, 1);
	assert.deepEqual(await snapshots.diff(book, turns[0].record, chapter), {
		path: chapter,
		before: original,
		after: '助手修改后的正文',
		canOpen: true,
	});
	const notices = itemsOf(service, 'notice');
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, 'error');
});

test('resumed sessions restore settled cumulative cost baseline while non-resumed or new sessions start from zero', async (t) => {
	const { service, book, userData, usage, open } = await fixture(t, ['--options', '--resume', '--close', '--models=opus:Opus 4.6']);
	await service.send('session\ncost 0.30\nusage 100 40 0 0\nsay 第一轮');
	const sessionId = said(service).split(' ')[0];
	await service.dispose();

	// Reopen and resume the existing session: cumulative $0.35 adds only the $0.05 delta.
	const reopened = await open();
	await reopened.send('session\ncost 0.35\nusage 80 20 0 0\nsay 恢复后第二轮');
	assert.ok(said(reopened).startsWith(`${sessionId} `));

	const key = assistantUsageKey('Opus 4.6');
	let entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 2);
	assert.ok(Math.abs(entry.cost - 0.35) < 1e-9);

	// New session resets baseline to 0: $0.10 adds $0.10.
	await reopened.newSession();
	await reopened.send('cost 0.10\nusage 50 10 0 0\nsay 新会话从零起算');
	entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 3);
	assert.ok(Math.abs(entry.cost - 0.45) < 1e-9);
	await reopened.dispose();

	// If a saved session id can no longer be resumed ("gone-*"), fallback session/new also starts from 0 instead of saved cost.
	const stateFile = join(userData, 'assistant', createHash('sha256').update(book).digest('hex') + '.json');
	const saved = JSON.parse(await readFile(stateFile, 'utf8')) as { session: { agent: string; id: string; cost?: number } };
	saved.session.id = 'gone-session';
	saved.session.cost = 0.99;
	await writeFile(stateFile, JSON.stringify(saved));

	const fallback = await open();
	await fallback.send('cost 0.12\nusage 40 10 0 0\nsay 旧会话失效自动新开');
	entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 4);
	assert.ok(Math.abs(entry.cost - 0.57) < 1e-9);
});

test('cancelled and failed turns settle partial usage and cost already received and skip recording when nothing arrived', async (t) => {
	const { service, usage } = await fixture(t, ['--options', '--models=opus:Opus 4.6']);
	const key = assistantUsageKey('Opus 4.6');

	// Cancelled turn with nothing received -> records nothing.
	let running = service.send('say 尚未产生用量\nwait');
	await until(() => said(service) === '尚未产生用量', 'cancel without usage');
	service.stop();
	await running;
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'cancelled');
	assert.equal(totalsFor(await usage.load(), dayKey(new Date()))[key], undefined);

	// Cancelled turn after receiving cost + usage -> records both.
	running = service.send('cost 0.08\nusage 90 25 300 40\nsay 半截取消\nwait');
	await until(() => said(service) === '半截取消', 'cancel with usage');
	service.stop();
	await running;
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'cancelled');
	let entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 1);
	assert.equal(entry.input, 90);
	assert.equal(entry.output, 25);
	assert.equal(entry.cacheRead, 300);
	assert.equal(entry.cacheWrite, 40);
	assert.ok(Math.abs(entry.cost - 0.08) < 1e-9);

	// Failed turn with nothing received -> records nothing.
	await service.send('fail immediate error');
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'failed');
	entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 1);
	assert.ok(Math.abs(entry.cost - 0.08) < 1e-9);

	// Failed turn after receiving cumulative session cost $0.20 -> settles the $0.12 delta.
	await service.send('cost 0.20\nsay 半途出错\nfail mid-turn error');
	assert.equal(itemsOf(service, 'turn').at(-1)?.stop, 'failed');
	entry = totalsFor(await usage.load(), dayKey(new Date()))[key];
	assert.equal(entry.requests, 2);
	assert.ok(Math.abs(entry.cost - 0.2) < 1e-9);
});

test('transcript save failure releases busy and recovers the save queue for subsequent turns', async (t) => {
	const { service, book, userData } = await fixture(t);
	await service.send('say 先建立连接');
	const stateFile = join(userData, 'assistant', createHash('sha256').update(book).digest('hex') + '.json');
	const realWriteFile = fsp.writeFile;
	let failWrites = true;
	const spy = t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof fsp.writeFile>) => {
		if (failWrites && String(args[0]).startsWith(`${stateFile}.`)) {
			throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
		}
		return realWriteFile(...args);
	});
	try {
		await assert.rejects(service.send('say 第一轮写盘失败'), /ENOSPC|no space left/);
		assert.equal(service.state().busy, false);
		assert.equal(service.state().status, '');

		failWrites = false;
		assert.equal(await service.send('say 恢复后的第二轮'), true);
		assert.equal(said(service), '恢复后的第二轮');
		assert.equal(service.state().busy, false);
		assert.match(await readFile(stateFile, 'utf8'), /恢复后的第二轮/);
	} finally {
		failWrites = false;
		spy.mock.restore();
	}
});

test('AssistantRegistry serializes first-mount hydration behind an in-flight snapshot revert write so transcript items and notes are preserved', async (t) => {
	const { service: initial, book, userData, index, open, snapshots } = await fixture(t);
	await initial.dispose();

	const store = snapshots.store(book);
	const seed = await store.seed();
	await writeFile(join(book, chapter), 'v1');
	const first = (await store.timed(seed))!;
	await writeFile(join(book, chapter), 'v2');
	await index.load();

	const transcript = assistantTranscriptPath(userData, book);
	await mkdir(dirname(transcript), { recursive: true });
	await writeFile(transcript, JSON.stringify({ items: [{ kind: 'user', text: '旧对话' }], notes: [] }));

	const registry = new AssistantRegistry();
	const realRename = fsp.rename;
	let renameEntered!: () => void;
	const entered = new Promise<void>((resolve) => {
		renameEntered = resolve;
	});
	let releaseRename!: () => void;
	const release = new Promise<void>((resolve) => {
		releaseRename = resolve;
	});
	const renameSpy = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
		if (String(args[1]) === transcript) {
			renameEntered();
			await release;
		}
		return realRename(...args);
	});
	try {
		const reverting = registry.runRevert(book, () =>
			snapshots.revert(book, first.id, async (reverted) => {
				if (reverted.record?.changes?.length) {
					await refreshBookAfterAssistant(
						index,
						reverted.record.changes.map((c) => c.path),
						() => {},
					);
					await recordRevertToDisk(userData, book, reverted.target, reverted.record, bookNames(index).language, (id) => store.get(id));
				}
			}),
		);
		await entered;

		// Opening the assistant panel while revert is mid-write must wait until the revert transcript write completes.
		let hydrated = false;
		const mounting = registry.get(book, async () => {
			const loaded = await open();
			hydrated = true;
			return loaded;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(hydrated, false);

		releaseRename();
		await reverting;
		const loaded = await mounting;
		assert.equal(hydrated, true);
		assert.equal(loaded.state().items.length, 2);

		await registry.close(book);
		const persisted = JSON.parse(await readFile(transcript, 'utf8')) as { items: Item[]; notes: string[] };
		assert.equal(persisted.items.length, 2);
		assert.equal(persisted.notes.length, 1);
	} finally {
		releaseRename();
		renameSpy.mock.restore();
		await registry.closeAll();
	}
});

test('book close and shutdown drain wait for in-flight revert refresh and transcript recording while keeping isReverting active', async (t) => {
	const { service: initial, book, userData, index, open, snapshots } = await fixture(t);
	await initial.dispose();

	const store = snapshots.store(book);
	const seed = await store.seed();
	await writeFile(join(book, chapter), 'v1');
	const first = (await store.timed(seed))!;
	await writeFile(join(book, chapter), 'v2');
	await index.load();

	const transcript = assistantTranscriptPath(userData, book);
	await mkdir(dirname(transcript), { recursive: true });
	await writeFile(transcript, JSON.stringify({ items: [{ kind: 'user', text: '旧对话' }], notes: [] }));

	const registry = new AssistantRegistry();
	const mounted = await registry.get(book, () => open());

	const realRefresh = index.refreshPaths.bind(index);
	let refreshEntered!: () => void;
	const entered = new Promise<void>((resolve) => {
		refreshEntered = resolve;
	});
	let releaseRefresh!: () => void;
	const release = new Promise<void>((resolve) => {
		releaseRefresh = resolve;
	});
	index.refreshPaths = async (paths) => {
		refreshEntered();
		await release;
		return realRefresh(paths);
	};

	try {
		const reverting = registry.runRevert(book, () =>
			snapshots.revert(book, first.id, async (reverted) => {
				if (reverted.record?.changes?.length) {
					await refreshBookAfterAssistant(
						index,
						reverted.record.changes.map((c) => c.path),
						() => {},
					);
					const existing = registry.existing(book);
					if (existing) {
						const assistant = await existing;
						if (await shouldRecordRevert(assistant.hasConversation(), reverted.target, (id) => store.get(id))) {
							await assistant.recordRevert(reverted.target, reverted.record);
						}
					}
				}
			}),
		);
		await entered;

		// While refreshPaths is in flight, isReverting must remain active and block concurrent sends.
		assert.equal(snapshots.isReverting(book), true);
		assert.equal(await mounted.send('say 回退刷新中不该发消息'), false);

		// Simulate book close + will-quit drain: neither may finish before refresh and transcript recording complete.
		const settled = (async () => {
			const busy = registry.busy(book);
			await registry.close(book);
			return busy;
		})();
		const closeTask = snapshots.close(book, undefined, settled);
		let quitApproved = false;
		const quitDrain = (async () => {
			await Promise.all([closeTask, registry.closeAll()]);
			await snapshots.drain();
			quitApproved = true;
		})();

		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(quitApproved, false);
		assert.equal(snapshots.isReverting(book), true);

		releaseRefresh();
		await Promise.all([reverting, quitDrain]);
		assert.equal(quitApproved, true);
		assert.equal(snapshots.isReverting(book), false);
		assert.equal(await readFile(join(book, chapter), 'utf8'), 'v1');
		const persisted = JSON.parse(await readFile(transcript, 'utf8')) as { items: Item[]; notes: string[] };
		assert.equal(persisted.items.length, 2);
		assert.equal(persisted.notes.length, 1);
	} finally {
		releaseRefresh();
		index.refreshPaths = realRefresh;
		await registry.closeAll();
	}
});

test('the agy preset defaults to pure isolated mode and gemini-4-hydrogen, preserves manual model picks, and restarts when toggling customizations', async (t) => {
	const { service, settings, userData, book, index, open } = await fixture(t, [], { resolveAgy: () => '/fake/bin/agy' });
	settings.set('assistant.agent', 'agy');
	settings.set('assistant.agyCustomizations', false);

	const startedCommands: Array<{ command: string; args: string[]; mode?: string }> = [];
	const statuses: string[] = [];
	const offStatus = service.onChanged((event) => {
		if (event.type === 'status' && event.status) {
			statuses.push(event.status);
		}
	});
	const realStart = AgentClient.start;
	const agyModels = '--models=gemini-4-neon:Gemini 4 Neon,gemini-4-carbon:Gemini 4 Carbon,gemini-4-hydrogen:Gemini 4 Hydrogen';
	const agyEfforts = '--efforts=low:Low,medium:Medium,high:High,xhigh:Extra';
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => {
			startedCommands.push({ command: chosen.command, args: [...chosen.args], mode: chosen.mode });
			return realStart(
				{ command: process.execPath, args: [fakeAgent, '--options', '--modes', '--close', agyModels, agyEfforts], mode: chosen.mode },
				cwd,
				handlers,
				signal,
			);
		},
	);

	// 1. Pure mode probe creates <userData>/agy-gemini, passes isolated flags, and switches default model to gemini-4-hydrogen.
	const expectedGeminiDir = join(userData, 'agy-gemini');
	assert.equal(existsSync(expectedGeminiDir), false);
	assert.equal(await service.probe(), true);
	assert.equal(existsSync(expectedGeminiDir), true);
	assert.equal(startedCommands.length, 1);
	assert.equal(startedCommands[0].command, '/fake/bin/agy');
	assert.deepEqual(startedCommands[0].args, ['acp', '--gemini-dir', expectedGeminiDir, '--include-default-customizations=false']);
	assert.equal(startedCommands[0].mode, 'default');
	assert.equal(service.state().options[0].value, DEFAULT_AGY_MODEL);

	await service.send('config');
	assert.equal(said(service), `model=${DEFAULT_AGY_MODEL} effort=medium`);
	assert.equal(statuses.includes(m.firstStart), false);
	await service.dispose();

	// 2. Reloading from disk lazily shows cached gemini-4-hydrogen and restores it on new process start.
	const reloadedSettings = new SettingsStore(userData);
	const reopened = await open(book, async () => bookNames(index), reloadedSettings);
	assert.equal(reopened.state().options[0].value, DEFAULT_AGY_MODEL);
	const statusesReopen: string[] = [];
	reopened.onChanged((event) => {
		if (event.type === 'status' && event.status) {
			statusesReopen.push(event.status);
		}
	});
	await reopened.send('config');
	assert.equal(said(reopened), `model=${DEFAULT_AGY_MODEL} effort=medium`);
	assert.equal(statusesReopen[0], m.starting);

	// 3. Once the user explicitly selects another model (Gemini 4 Neon), it takes precedence on subsequent sessions & reloads.
	assert.equal(await reopened.setOption('model', 'gemini-4-neon'), true);
	await reopened.newSession();
	await reopened.send('config');
	assert.equal(said(reopened), 'model=gemini-4-neon effort=medium');
	await reopened.dispose();

	const afterManualPick = await open(book, async () => bookNames(index), new SettingsStore(userData));
	assert.equal(afterManualPick.state().options[0].value, 'gemini-4-neon');
	await afterManualPick.send('config');
	assert.equal(said(afterManualPick), 'model=gemini-4-neon effort=medium');

	// 4. Enabling assistant.agyCustomizations restarts agy with bare ['acp'] while preserving manual model choice and transcript.
	const liveSettings = new SettingsStore(userData);
	const withCustomizations = await open(book, async () => bookNames(index), liveSettings);
	const itemsBeforeToggle = withCustomizations.state().items.length;
	assert.ok(itemsBeforeToggle > 0);
	liveSettings.set('assistant.agyCustomizations', true);
	withCustomizations.refreshOptions();
	await withCustomizations.send('config');
	assert.deepEqual(startedCommands.at(-1)?.args, ['acp']);
	assert.equal(startedCommands.at(-1)?.mode, 'default');
	assert.equal(said(withCustomizations), 'model=gemini-4-neon effort=medium');
	assert.ok(withCustomizations.state().items.length > itemsBeforeToggle);
	offStatus();
});

test('agy preserves saved transcript and notes across Dock login PATH loading and agyCustomizations toggles', async (t) => {
	const { service, settings, userData, book, index, open, revert } = await fixture(t, [], { resolveAgy: () => '/opt/homebrew/bin/agy' });
	settings.set('assistant.agent', 'agy');
	settings.set('assistant.agyCustomizations', false);

	const startedCommands: Array<{ command: string; args: string[] }> = [];
	const realStart = AgentClient.start;
	let resumeEnabled = true;
	const agyModels = '--models=gemini-4-neon:Gemini 4 Neon,gemini-4-hydrogen:Gemini 4 Hydrogen';
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => {
			startedCommands.push({ command: chosen.command, args: [...chosen.args] });
			const extraFlags = resumeEnabled ? ['--resume'] : [];
			return realStart(
				{ command: process.execPath, args: [fakeAgent, '--options', '--modes', '--close', ...extraFlags, agyModels], mode: chosen.mode },
				cwd,
				handlers,
				signal,
			);
		},
	);

	// 1. Seed a saved agy conversation with a turn change and a revert note, then close the window.
	await service.send(`${command('write', chapter, '第一版改动')}\nsession\nsay 已写第一版`);
	const originalSessionId = said(service).split(' ')[0];
	const recordId = itemsOf(service, 'turn')[0].record!;
	await revert(recordId);
	const savedItemCount = service.state().items.length;
	await service.dispose();

	// 2. Reopen under simulated Dock launch where PATH lacks agy until prepareAgentEnvironment() runs.
	let envLoaded = false;
	let resolvedBeforeEnv = false;
	const dockReopened = await open(book, async () => bookNames(index), new SettingsStore(userData), {
		environment: async () => {
			envLoaded = true;
		},
		resolveAgy: () => {
			if (!envLoaded) {
				resolvedBeforeEnv = true;
				return undefined;
			}
			return '/opt/homebrew/bin/agy';
		},
	});
	// Cached options and transcript are visible immediately before login PATH loads.
	assert.equal(dockReopened.state().items.length, savedItemCount);
	assert.equal(dockReopened.state().options[0]?.value, DEFAULT_AGY_MODEL);
	await dockReopened.send('session\necho');
	assert.equal(resolvedBeforeEnv, false);
	assert.equal(envLoaded, true);
	assert.ok(said(dockReopened).startsWith(originalSessionId), 'Dock reopen should resume the saved agy session');
	assert.match(said(dockReopened), /作者刚把故事目录退回/, 'Dock reopen must preserve pending revert notes');
	assert.ok(dockReopened.state().items.length > savedItemCount, 'Dock reopen must preserve prior transcript items');
	await dockReopened.dispose();

	// 3. Toggling agyCustomizations + background probe (with uncached options) must not wipe transcript, overwrite session id, or emit newConversation.
	const freshUserSettings = new SettingsStore(join(userData, 'uncached-settings'));
	freshUserSettings.set('assistant.agent', 'agy');
	freshUserSettings.set('assistant.agyCustomizations', true);
	resumeEnabled = false; // Simulate ~/.gemini store not having the pure-mode session id.
	const toggled = await open(book, async () => bookNames(index), freshUserSettings, {
		resolveAgy: () => '/opt/homebrew/bin/agy',
	});
	const beforeProbeItems = toggled.state().items.length;
	const beforeProbeNotices = itemsOf(toggled, 'notice').length;
	assert.equal(await toggled.probe(), true);
	assert.deepEqual(startedCommands.at(-1)?.args, ['acp']);
	assert.equal(toggled.state().items.length, beforeProbeItems);
	assert.equal(itemsOf(toggled, 'notice').length, beforeProbeNotices);

	// 4. Toggling back to pure mode before sending still resumes the original pure-mode session id without newConversation.
	resumeEnabled = true;
	freshUserSettings.set('assistant.agyCustomizations', false);
	toggled.refreshOptions();
	await toggled.send('session');
	assert.ok(said(toggled).startsWith(originalSessionId), 'toggling back before sending should still resume the original session');
	assert.equal(
		itemsOf(toggled, 'notice').some((n) => n.text === m.newConversation),
		false,
	);

	// 5. Toggling to customizations=true on a live process and sending stops the old process, preserves transcript, and emits newConversation once.
	resumeEnabled = false;
	const countBeforeCustomSend = toggled.state().items.length;
	freshUserSettings.set('assistant.agyCustomizations', true);
	toggled.refreshOptions();
	await toggled.send('session');
	assert.deepEqual(startedCommands.at(-1)?.args, ['acp']);
	assert.notEqual(said(toggled).split(' ')[0], originalSessionId);
	assert.ok(toggled.state().items.length > countBeforeCustomSend);
	assert.equal(itemsOf(toggled, 'notice').filter((n) => n.text === m.newConversation).length, 1);
});

test('agy preset explains missing CLI, IDE-only launcher symlink, unauthenticated login, immediate start exit, and fallback usage model name accurately', async (t) => {
	// 1. Missing agy binary explains agyMissing (not npxMissing) without calling AgentClient.start or creating agy-gemini.
	const missing = await fixture(t);
	missing.settings.set('assistant.agent', 'agy');
	const startSpyMissing = t.mock.method(AgentClient, 'start');
	const prevPath = process.env.PATH;
	const prevHome = process.env.HOME;
	try {
		const emptyDir = join(missing.root, 'empty-env');
		await mkdir(emptyDir, { recursive: true });
		process.env.PATH = emptyDir;
		process.env.HOME = emptyDir;
		await missing.service.send('say 不会启动');
		assert.equal(startSpyMissing.mock.callCount(), 0);
		assert.equal(existsSync(join(missing.userData, 'agy-gemini')), false);
		assert.equal(itemsOf(missing.service, 'notice').at(-1)?.text, m.agyMissing);
	} finally {
		process.env.PATH = prevPath;
		process.env.HOME = prevHome;
		startSpyMissing.mock.restore();
	}

	// 1b. When ONLY an Antigravity.app IDE launcher symlink exists on PATH, agy never spawns it and explains agyMissing.
	const ideOnly = await fixture(t);
	ideOnly.settings.set('assistant.agent', 'agy');
	const startSpyIde = t.mock.method(AgentClient, 'start');
	const prevPathIde = process.env.PATH;
	const prevHomeIde = process.env.HOME;
	try {
		const fakeAppBin = join(ideOnly.root, 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin');
		const fakePathBin = join(ideOnly.root, 'ide-path-bin');
		const emptyHome = join(ideOnly.root, 'empty-home');
		await mkdir(fakeAppBin, { recursive: true });
		await mkdir(fakePathBin, { recursive: true });
		await mkdir(emptyHome, { recursive: true });
		const ideTarget = join(fakeAppBin, 'antigravity');
		await writeFile(ideTarget, '#!/bin/sh\nexit 0\n');
		await chmod(ideTarget, 0o755);
		await symlink(ideTarget, join(fakePathBin, 'agy'));
		process.env.PATH = fakePathBin;
		process.env.HOME = emptyHome;
		await ideOnly.service.send('say 不应打开 IDE');
		assert.equal(startSpyIde.mock.callCount(), 0);
		assert.equal(existsSync(join(ideOnly.userData, 'agy-gemini')), false);
		assert.equal(itemsOf(ideOnly.service, 'notice').at(-1)?.text, m.agyMissing);
	} finally {
		process.env.PATH = prevPathIde;
		process.env.HOME = prevHomeIde;
		startSpyIde.mock.restore();
	}

	// 2. Unauthenticated agy explains authAgy (with `agy acp --login`).
	const auth = await fixture(t, [], { resolveAgy: () => '/fake/bin/agy' });
	auth.settings.set('assistant.agent', 'agy');
	const realStart = AgentClient.start;
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => realStart({ command: process.execPath, args: [fakeAgent, '--auth'], mode: chosen.mode }, cwd, handlers, signal),
	);
	await auth.service.send('say 未登录');
	assert.equal(itemsOf(auth.service, 'notice').at(-1)?.text, m.authAgy);

	// 3. Immediate exit on agy start uses agy-specific message and never blames Claude adapter or Node.js 22.
	t.mock.restoreAll();
	const exited = await fixture(t, [], { resolveAgy: () => '/fake/bin/agy' });
	exited.settings.set('assistant.agent', 'agy');
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => realStart({ command: process.execPath, args: [fakeAgent, '--exit-on-start'], mode: chosen.mode }, cwd, handlers, signal),
	);
	await exited.service.send('say 立即退出');
	const exitText = itemsOf(exited.service, 'notice').at(-1)!.text;
	assert.match(exitText, /Antigravity/);
	assert.doesNotMatch(exitText, /Claude|Node\.js/);

	// 4. Custom immediate exit also avoids blaming Claude adapter or Node.js 22.
	t.mock.restoreAll();
	const customExited = await fixture(t, ['--exit-on-start']);
	await customExited.service.send('say 自定义退出');
	const customExitText = itemsOf(customExited.service, 'notice').at(-1)!.text;
	assert.match(customExitText, /启动/);
	assert.doesNotMatch(customExitText, /Claude|Node\.js/);

	// 5. Fallback usage model name when agy reports no model configOption is Google Antigravity.
	const noOptions = await fixture(t, [], { resolveAgy: () => '/fake/bin/agy' });
	noOptions.settings.set('assistant.agent', 'agy');
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => realStart({ command: process.execPath, args: [fakeAgent], mode: chosen.mode }, cwd, handlers, signal),
	);
	await noOptions.service.send('usage 120 30 0 0\nsay 无模型选项');
	const byModel = totalsFor(await noOptions.usage.load(), dayKey(new Date()));
	assert.equal(byModel[assistantUsageKey('Google Antigravity')]?.requests, 1);
});

test('mid-probe agent switch does not falsely mark the newly selected agent as already probed', async (t) => {
	const { service, settings } = await fixture(t, ['--options', '--models=sonnet:AgentA']);
	const realSync = settings.syncAssistantOptions.bind(settings);
	let switched = false;
	t.mock.method(settings, 'syncAssistantOptions', (agent: string, options: Parameters<typeof realSync>[1]) => {
		realSync(agent, options);
		if (!switched) {
			switched = true;
			// Switch to Agent B right before Agent A's probe() completion callback runs.
			settings.set('assistant.args', [fakeAgent, '--options', '--models=opus:AgentB']);
		}
	});

	assert.equal(await service.probe(), true);
	assert.equal(switched, true);
	// Agent B must NOT have been added to probedAgents by Agent A's completion handler.
	assert.equal(await service.probe(), true);
	assert.equal(service.state().options[0]?.value, 'opus');
	assert.equal(service.state().options[0]?.values[0]?.name, 'AgentB');
});

test('custom agent --gemini-dir argument does not mkdir in the main process working directory', async (t) => {
	// package.json is an existing regular file in process.cwd(); attempting mkdir on it throws EEXIST.
	const { service } = await fixture(t, ['--gemini-dir', 'package.json']);
	await service.send('say 自定义参数不受干扰');
	assert.equal(said(service), '自定义参数不受干扰');
});

test('a failed agy plugin-mode probe does not block probing after toggling back to pure mode', async (t) => {
	const { service, settings } = await fixture(t, [], { resolveAgy: () => '/fake/bin/agy' });
	settings.set('assistant.agent', 'agy');
	settings.set('assistant.agyCustomizations', true);

	const realStart = AgentClient.start;
	const agyModels = '--models=gemini-4-neon:Gemini 4 Neon,gemini-4-hydrogen:Gemini 4 Hydrogen';
	t.mock.method(
		AgentClient,
		'start',
		(
			chosen: Parameters<typeof realStart>[0],
			cwd: Parameters<typeof realStart>[1],
			handlers: Parameters<typeof realStart>[2],
			signal: Parameters<typeof realStart>[3],
		) => {
			const pluginMode = chosen.args.length === 1 && chosen.args[0] === 'acp';
			return realStart(
				{
					command: process.execPath,
					args: pluginMode ? [fakeAgent, '--exit-on-start'] : [fakeAgent, '--options', '--modes', agyModels],
					mode: chosen.mode,
				},
				cwd,
				handlers,
				signal,
			);
		},
	);

	// Plugin-mode probe fails and marks only the plugin launchKey as probed.
	assert.equal(await service.probe(), false);
	assert.deepEqual(service.state().options, []);

	// Toggling back to pure mode has a distinct launchKey and probes cleanly.
	settings.set('assistant.agyCustomizations', false);
	service.refreshOptions();
	assert.equal(await service.probe(), true);
	assert.equal(service.state().options[0]?.value, DEFAULT_AGY_MODEL);
});

test('switching to another agent for probe or a failed send preserves the existing saved conversation until a turn actually starts', async (t) => {
	const { service, settings, book, userData, root, revert } = await fixture(t, ['--resume']);
	const transcriptFile = assistantTranscriptPath(userData, book);

	// 1. Establish a saved conversation with a revert note on Agent A.
	await service.send(`${command('write', chapter, '代理A改稿')}\nsession\nsay 代理A回复`);
	const sessionIdA = said(service).split(' ')[0];
	const recordId = itemsOf(service, 'turn')[0].record!;
	await revert(recordId);
	const savedItemsBefore = structuredClone(service.state().items);

	// 2. Switching Settings to Agent B and running probe() must NOT wipe Agent A's transcript or disk session.
	settings.set('assistant.args', [fakeAgent, '--options', '--models=opus:AgentB']);
	service.refreshOptions();
	assert.equal(await service.probe(), true);
	assert.equal(service.state().options[0]?.value, 'opus');
	assert.deepEqual(service.state().items, savedItemsBefore);
	const onDiskAfterProbe = JSON.parse(await readFile(transcriptFile, 'utf8')) as {
		session?: { id?: string };
		items: Item[];
		notes?: string[];
	};
	assert.equal(onDiskAfterProbe.session?.id, sessionIdA);
	assert.equal(onDiskAfterProbe.items.length, savedItemsBefore.length);
	assert.equal(onDiskAfterProbe.notes?.length, 1);

	// 3. Attempting send() against a broken custom command fails on start without wiping Agent A's saved conversation.
	settings.set('assistant.command', join(root, 'no-such-agent'));
	settings.set('assistant.args', []);
	service.refreshOptions();
	assert.equal(await service.send('say 不应清空旧对话'), false);
	assert.ok(itemsOf(service, 'agent').some((item) => item.text.includes('代理A回复')));
	assert.ok(itemsOf(service, 'notice').some((notice) => notice.level === 'error'));

	// 4. Switching back to Agent A still resumes its original session and delivers the preserved revert note.
	settings.set('assistant.command', process.execPath);
	settings.set('assistant.args', [fakeAgent, '--resume']);
	service.refreshOptions();
	await service.send('session\necho');
	assert.ok(said(service).startsWith(sessionIdA));
	assert.match(said(service), /作者刚把故事目录退回/);

	// 5. Actually starting a turn on Agent B replaces the transcript cleanly without emitting a stale newConversation notice.
	settings.set('assistant.args', [fakeAgent, '--options', '--models=opus:AgentB']);
	service.refreshOptions();
	assert.equal(await service.send('say 真正切换到B'), true);
	assert.equal(said(service), '真正切换到B');
	assert.equal(
		itemsOf(service, 'agent').some((item) => item.text.includes('代理A回复')),
		false,
	);
	assert.equal(
		itemsOf(service, 'notice').some((notice) => notice.text === m.newConversation),
		false,
	);
});
