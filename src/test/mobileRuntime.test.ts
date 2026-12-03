import * as assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { buoyPath } from '../core/buoy';
import { createWebKitBridge, type IosBridgeError } from '../mobile/bridgeTypes';
import { createDemoIosBridge, createMemoryIosBridge } from '../mobile/mockBridge';
import { createMobileRuntime } from '../mobile/runtime';
import { mobileBookId, MobileSnapshotStore } from '../mobile/stores';
import { bytesToBase64, fromPortableBookRef, toPortableBookRef, utf8ToBytes } from '../mobile/utils';
import {
	ANTHROPIC_END,
	ANTHROPIC_START,
	anthropicText,
	fakeServer,
	OPENAI_END,
	OPENAI_START,
	openaiText,
	openaiUsage,
	stream,
} from './fakeServer';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => {
	await Promise.all(servers.map((s) => s.close()));
});

async function serve(respond: Parameters<typeof fakeServer>[0]) {
	const server = await fakeServer(respond);
	servers.push(server);
	return server;
}

test('WebKit reply errors retain filesystem codes and unprefixed messages', async () => {
	const errors = [new Error('ENOENT: Path does not exist'), new Error('EEXIST: Already exists'), '[EINVAL]: Invalid name'];
	const postMessage = async () => {
		throw errors.shift();
	};
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: { webkit: { messageHandlers: { hebi8l: { postMessage } } } },
	});
	try {
		const bridge = createWebKitBridge();
		await assert.rejects(bridge.fsReaddir('/missing'), { code: 'ENOENT', message: 'Path does not exist' });
		await assert.rejects(bridge.fsRenameExclusive('/a', '/b'), { code: 'EEXIST', message: 'Already exists' });
		await assert.rejects(bridge.createBookFolder({ name: '..', location: 'local' }), { code: 'EINVAL', message: 'Invalid name' });
	} finally {
		Reflect.deleteProperty(globalThis, 'window');
	}
});

describe('Mobile Runtime (createMobileRuntime / AppAPI)', () => {
	test('multi-book tabs, iCloud & local discovery, createBook -> initialize, and saveToICloud', async () => {
		const bridge = createDemoIosBridge();
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api, mobile } = runtime;
			// Initial state starts on Welcome tab.
			const initialTabs = await api.tabs.state();
			assert.equal(initialTabs.tabs.length, 1);
			assert.equal(initialTabs.tabs[0].kind, 'welcome');

			const icloudBooks = await api.book.watchICloud();
			const localBooks = await mobile.listLocalBooks();
			assert.deepEqual(
				icloudBooks.map((b) => b.name),
				['雾港'],
			);
			assert.deepEqual(
				localBooks.map((b) => b.name),
				['海风手记'],
			);
			const plusMenu = await api.tabs.openMenu();
			assert.deepEqual(
				plusMenu.localBooks?.map((b) => b.name),
				['海风手记'],
			);

			// Create a brand new local book -> returns empty -> initialize it.
			const created = await mobile.createBook({ name: '星海漫记', location: 'local' });
			assert.equal(created.kind, 'empty');
			assert.equal(created.root, '/Local/Books/星海漫记');

			const planItems = await api.structure.plan(created.root, 'zh');
			assert.ok(planItems.length > 0);
			const opened = await api.structure.initialize(
				created.root,
				'zh',
				planItems.map((item) => item.path),
			);
			assert.equal(opened.kind, 'opened');
			assert.ok(bridge.hasPath('/Local/Books/星海漫记/.novel-helper/project.json'));
			assert.ok(bridge.hasPath('/Local/Books/星海漫记/正文/第一卷/第1章.md'));

			// Open two more books in tabs, cycle and select tabs.
			await api.tabs.openBook('/iCloud/Documents/雾港');
			await api.tabs.openBook('/Local/Books/海风手记');
			let tabState = await api.tabs.state();
			assert.equal(tabState.tabs.length, 3);
			assert.equal(tabState.tabs.find((t) => t.active)?.title, '海风手记');

			// Save active local book (`海风手记`) to iCloud: copies & verifies, switches tab to iCloud copy, leaves original untouched.
			await api.book.saveToICloud();
			const bootAfterSave = await api.window.bootstrap();
			assert.equal(bootAfterSave.book?.root, '/iCloud/Documents/海风手记');
			assert.equal(bootAfterSave.book?.inICloud, true);
			assert.equal(
				bridge.getFileText('/iCloud/Documents/海风手记/正文/第1章 港口晨雾.md'),
				bridge.getFileText('/Local/Books/海风手记/正文/第1章 港口晨雾.md'),
			);
			assert.ok(bridge.hasPath('/Local/Books/海风手记/正文/第1章 港口晨雾.md'));

			// Cycle tabs and close all book tabs -> Welcome tab restored cleanly.
			await api.tabs.cycle(-1);
			tabState = await api.tabs.state();
			assert.equal(tabState.tabs.find((t) => t.active)?.title, '雾港');

			// Creating an empty book while a live `onOpenResult` listener is attached must NOT leave stale `openResult` on `雾港`.
			const liveResults: string[] = [];
			const unsubOpenResult = api.book.onOpenResult((res) => liveResults.push(res.kind));
			try {
				const extra = await mobile.createBook({ name: '风灯记', location: 'local' });
				assert.equal(extra.kind, 'empty');
				assert.deepEqual(liveResults, ['empty']);
			} finally {
				unsubOpenResult();
			}
			const fogBoot = await api.window.bootstrap();
			assert.equal(fogBoot.openResult, undefined);

			for (const tab of [...tabState.tabs]) {
				await api.tabs.close(tab.id);
			}
			const finalTabs = await api.tabs.state();
			assert.equal(finalTabs.tabs.length, 1);
			assert.equal(finalTabs.tabs[0].kind, 'welcome');
		} finally {
			runtime.dispose();
		}
	});

	test('lossless read/save, external conflict detection, and iCloud conflict copy diff & resolve', async () => {
		const bridge = createDemoIosBridge();
		const bookRoot = '/iCloud/Documents/雾港';
		const chPath = '正文/第一卷 雾港/第一幕 来信/第1章 来信.md';
		// Rewrite chapter with CRLF to verify CRLF preservation across edits.
		bridge.setFile(`${bookRoot}/${chPath}`, '# 第1章 来信\r\n\r\n原始内容。\r\n');

		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.tabs.openBook(bookRoot);

			// Read & lossless save preserving CRLF.
			const loaded = await api.book.read(chPath);
			assert.equal(loaded.text, '# 第1章 来信\n\n原始内容。\n');
			const okSave = await api.book.save(chPath, '# 第1章 来信\n\n改写后的内容。\n', loaded.text);
			assert.equal(okSave.saved, true);
			assert.equal(bridge.getFileText(`${bookRoot}/${chPath}`), '# 第1章 来信\r\n\r\n改写后的内容。\r\n');

			// Stale base save is rejected with current disk text (conflict).
			const staleSave = await api.book.save(chPath, '覆盖尝试\n', loaded.text);
			assert.equal(staleSave.saved, false);
			if (!staleSave.saved) {
				assert.equal(staleSave.disk, '# 第1章 来信\n\n改写后的内容。\n');
			}

			// External iCloud conflict copy arrives (`第1章 来信 2.md`).
			const conflictRel = '正文/第一卷 雾港/第一幕 来信/第1章 来信 2.md';
			bridge.setFile(`${bookRoot}/${conflictRel}`, '# 第1章 来信\n\n来自 Mac 的版本。\n');
			bridge.emitEvent({ type: 'bookFilesChanged', root: bookRoot, paths: [conflictRel] });
			await new Promise((r) => setTimeout(r, 30));

			const boot = await api.window.bootstrap();
			assert.ok(boot.book?.conflicts.some((c) => c.path === conflictRel && c.original === chPath));

			const diff = await api.book.conflictDiff(conflictRel);
			assert.equal(diff.path, conflictRel);
			assert.equal(diff.original, chPath);
			assert.ok(diff.after.includes('来自 Mac 的版本'));

			// Resolve with 'replace': creates pre-snapshot, overwrites original, trashes conflict copy.
			const resolved = await api.book.resolveConflict({
				path: conflictRel,
				action: 'replace',
				beforeHash: diff.beforeHash,
				afterHash: diff.afterHash,
			});
			assert.equal(resolved.ok, true);
			assert.equal(bridge.getFileText(`${bookRoot}/${chPath}`), '# 第1章 来信\n\n来自 Mac 的版本。\n');
			assert.equal(bridge.hasPath(`${bookRoot}/${conflictRel}`), false);
			assert.ok(bridge.trashed.includes(`${bookRoot}/${conflictRel}`));

			// Pre-snapshot allows reverting back to the pre-conflict version!
			const history = await api.snapshots.history();
			const conflictSnap = history.find((r) => r.kind === 'conflict');
			assert.ok(conflictSnap);
			const reverted = await api.snapshots.revert(conflictSnap.id);
			assert.equal(reverted.blocked.length, 0);
			assert.equal(bridge.getFileText(`${bookRoot}/${chPath}`), '# 第1章 来信\r\n\r\n改写后的内容。\r\n');
		} finally {
			runtime.dispose();
		}
	});

	test('structure rename updates companions and buoy JSON, lore edits stay lossless, and trash removes companions', async () => {
		const bridge = createDemoIosBridge();
		const bookRoot = '/iCloud/Documents/雾港';
		const ch1 = '正文/第一卷 雾港/第一幕 来信/第1章 来信.md';
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.tabs.openBook(bookRoot);

			// Create companion outline for ch1 and place a manual buoy on it.
			const compOutline = await api.reference.companion(ch1, 'outline');
			assert.equal(compOutline, '大纲/第一卷 雾港/第一幕 来信/第1章 来信.md');
			const refData = await api.reference.get();
			const firstNode = refData.nodes.find((n) => n.file === compOutline) ?? refData.nodes[0];
			assert.ok(firstNode);
			await api.buoys.get(ch1, '# 第1章 来信\n\n正文。');
			await api.buoys.act(ch1, 'in', firstNode.id);
			assert.ok(bridge.hasPath(`${bookRoot}/${buoyPath(ch1)}`));

			// Rename chapter -> renames chapter, companion outline, companion summary, AND buoy file + internal chapter field.
			const renameResult = await api.structure.create({
				action: 'rename',
				path: ch1,
				name: '第1章 咸味信封',
			});
			const renamedCh1 = '正文/第一卷 雾港/第一幕 来信/第1章 咸味信封.md';
			assert.ok(renameResult.renames?.some((r) => r.from === ch1 && r.to === renamedCh1));
			assert.ok(bridge.hasPath(`${bookRoot}/${renamedCh1}`));
			assert.ok(bridge.hasPath(`${bookRoot}/大纲/第一卷 雾港/第一幕 来信/第1章 咸味信封.md`));
			assert.ok(bridge.hasPath(`${bookRoot}/摘要/第一卷 雾港/第一幕 来信/第1章 咸味信封.md`));
			const renamedBuoy = bridge.getFileText(`${bookRoot}/${buoyPath(renamedCh1)}`);
			assert.ok(renamedBuoy);
			assert.equal(JSON.parse(renamedBuoy).chapter, renamedCh1);

			// Lore creation, lossless field edit, quickOpen, and search.
			const newLorePath = await api.reference.create('旧码头', '地点');
			assert.ok(bridge.hasPath(`${bookRoot}/${newLorePath}`));
			await api.reference.set(newLorePath, 'aliases', ['东码头', '老码头']);
			await api.reference.set(newLorePath, 'always', true);
			const loreText = bridge.getFileText(`${bookRoot}/${newLorePath}`) ?? '';
			assert.ok(loreText.includes('东码头'));
			assert.ok(loreText.includes('always: true'));

			const quickItems = await api.reference.quick();
			assert.ok(quickItems.some((item) => item.path === newLorePath));

			const searchRes = await api.search.find('盐花印');
			assert.ok(searchRes.groups.some((g) => g.path === renamedCh1));

			// Rename book title updates .novel-helper/project.json.
			await api.book.renameTitle('雾港长夜');
			const bootRenamed = await api.window.bootstrap();
			assert.equal(bootRenamed.book?.name, '雾港长夜');

			// Trash renamed chapter -> preview lists companions + buoy, execution removes all cleanly.
			const plan = await api.structure.trashPlan({ kind: 'structure', path: renamedCh1 });
			assert.ok(plan.outlines >= 1);
			assert.ok(plan.summaries >= 1);
			assert.equal(plan.hasBuoys, true);
			const trashed = await api.structure.trash(plan);
			assert.equal(trashed.error, undefined);
			assert.equal(bridge.hasPath(`${bookRoot}/${renamedCh1}`), false);
			assert.equal(bridge.hasPath(`${bookRoot}/${buoyPath(renamedCh1)}`), false);
		} finally {
			runtime.dispose();
		}
	});

	test('strict Keychain isolation (no secretsGet) supports completion, buoy relocation, and Single-API Assistant via provider header injection', async () => {
		let receivedAuthHeader: string | undefined;
		let callCount = 0;
		const server = await serve(async (res, req) => {
			callCount++;
			receivedAuthHeader = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '');
			if (req.url.includes('/v1/messages')) {
				const hasTools = Array.isArray(req.body.tools) && req.body.tools.length > 0;
				if (hasTools) {
					await stream(res, [ANTHROPIC_START, anthropicText('助手收到并已通过原生钥匙串认证。'), ANTHROPIC_END]);
				} else {
					await stream(res, [ANTHROPIC_START, anthropicText('潮水漫过台阶。'), ANTHROPIC_END]);
				}
				return;
			}
			await stream(res, [OPENAI_START, openaiText('1'), openaiUsage({ prompt_tokens: 40, completion_tokens: 4 }), OPENAI_END]);
		});

		const bookRoot = '/iCloud/Documents/雾港';
		const ch2 = '正文/第一卷 雾港/第一幕 来信/第2章 灯塔.md';
		const secretKey = 'sk-keychain-never-exposed-to-js';

		// Create a bridge with exposeSecretsGet: false and URL redirection to our fakeServer.
		const bridge = createMemoryIosBridge({
			exposeSecretsGet: false,
			secrets: { anthropic: secretKey },
			files: {
				[`${bookRoot}/.novel-helper/project.json`]: JSON.stringify({
					version: 1,
					title: '雾港',
					language: 'zh',
					folders: { chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'] },
					book: '全书',
				}),
				[`${bookRoot}/${ch2}`]: '# 第2章 灯塔\n\n林小满站在灯塔门前。',
				[`${bookRoot}/大纲/第一卷 雾港.md`]: '# 第一卷 雾港\n\n## 来信\n\n收到来信。\n\n## 灯塔\n\n在灯塔门前遇到陆青。\n',
			},
			appData: {
				'settings.json': JSON.stringify({ enabled: true, trigger: 'manual', provider: 'anthropic', 'assistant.apiProvider': 'follow' }),
			},
			onHttpStream: async (input, emit, signal) => {
				// Simulate native Swift URLSession injecting x-api-key from Keychain when provider === 'anthropic'.
				assert.equal(input.provider, 'anthropic');
				assert.equal(input.headers['x-api-key'], undefined, 'JS must not send raw secret when secretsGet is omitted');
				const parsed = new URL(input.url);
				const target = new URL(server.baseUrl);
				parsed.protocol = target.protocol;
				parsed.host = target.host;
				const response = await fetch(parsed.toString(), {
					method: input.method ?? 'POST',
					headers: { ...input.headers, 'x-api-key': secretKey },
					body: input.body,
					signal,
				});
				void (async () => {
					if (response.body) {
						const reader = response.body.getReader();
						for (;;) {
							const { done, value } = await reader.read();
							if (done) {
								break;
							}
							if (value?.byteLength) {
								emit({ type: 'httpChunk', streamId: input.streamId, base64: bytesToBase64(value) });
							}
						}
					}
					emit({ type: 'httpEnd', streamId: input.streamId });
				})();
				return { status: response.status };
			},
		});

		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.tabs.openBook(bookRoot);

			// 1. Ghost completion works without secretsGet.
			const text = '# 第2章 灯塔\n\n林小满站在灯塔门前。';
			const comp = await api.completion.request({ id: 1, path: ch2, text, offset: text.length, manual: true });
			assert.equal(comp.status, 'ok');
			assert.equal(comp.text, '潮水漫过台阶。');
			assert.equal(receivedAuthHeader, secretKey);

			// Verify last-request report & usage report work.
			const lastReq = await api.reports.get('report');
			assert.ok(lastReq.includes('潮水漫过台阶'));
			const usageReport = await api.reports.get('usageReport');
			assert.ok(usageReport.length > 0);

			// 2. Single-API Assistant works without secretsGet.
			await api.assistant.send('你好，测试钥匙串认证');
			const state = await api.assistant.state();
			assert.ok(state.items.some((it) => it.kind === 'agent' && it.text.includes('原生钥匙串认证')));
			assert.equal(callCount, 2);

			// 3. Verify bridge UTF-8 / binary round-trip smoke check.
			assert.ok(utf8ToBytes('ok').byteLength === 2);
		} finally {
			runtime.dispose();
		}
	});

	test('turn snapshots diff, revert, undo-revert, and appLifecycle background flush', async () => {
		let round = 0;
		const bookRoot = '/iCloud/Documents/雾港';
		const ch1 = '正文/第一卷 雾港/第一幕 来信/第1章 来信.md';
		const initialText = '# 第1章 来信\n\n信封没有邮戳。\n';
		const bridge = createMemoryIosBridge({
			secrets: { anthropic: 'sk-snap-test' },
			appData: {
				'settings.json': JSON.stringify({ 'assistant.apiProvider': 'anthropic' }),
			},
			files: {
				[`${bookRoot}/.novel-helper/project.json`]: JSON.stringify({
					version: 1,
					title: '雾港',
					language: 'zh',
					folders: { chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'] },
					book: '全书',
				}),
				[`${bookRoot}/${ch1}`]: initialText,
			},
			onHttpStream: async (input, emit) => {
				round++;
				const events =
					round === 1
						? [
								'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","role":"assistant","content":[],"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
								'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"edit_file","input":{}}}\n\n',
								`event: content_block_delta\ndata: ${JSON.stringify({
									type: 'content_block_delta',
									index: 0,
									delta: {
										type: 'input_json_delta',
										partial_json: JSON.stringify({ path: ch1, old_string: '信封没有邮戳。', new_string: '信封没有邮戳，带着咸湿海风。' }),
									},
								})}\n\n`,
								'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
								'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n',
								'event: message_stop\ndata: {"type":"message_stop"}\n\n',
							]
						: [ANTHROPIC_START, anthropicText('已润色首句。'), ANTHROPIC_END];
				setTimeout(() => {
					for (const chunk of events) {
						emit({ type: 'httpChunk', streamId: input.streamId, base64: bytesToBase64(utf8ToBytes(chunk)) });
					}
					emit({ type: 'httpEnd', streamId: input.streamId });
				}, 10);
				return { status: 200 };
			},
		});
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.tabs.openBook(bookRoot);

			// Verify appLifecycle willResignActive triggers a flush command to renderer.
			let sawFlush = false;
			const offCmd = api.window.onCommand((cmd) => {
				if (cmd === 'flush') {
					sawFlush = true;
					api.window.flushed(true);
				}
			});
			bridge.emitEvent({ type: 'appLifecycle', state: 'willResignActive' });
			await new Promise((r) => setTimeout(r, 30));
			offCmd();
			assert.equal(sawFlush, true);

			// Assistant turn edits ch1 and records a turn snapshot.
			await api.assistant.send('润色第一句');
			const editedByAssistant = '# 第1章 来信\n\n信封没有邮戳，带着咸湿海风。\n';
			assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), editedByAssistant);

			const history = await api.snapshots.history();
			assert.equal(history.length, 1);
			const turnSnap = history[0];
			const turnDiff = await api.snapshots.diff(turnSnap.id, ch1);
			assert.equal(turnDiff.before, initialText);
			assert.equal(turnDiff.after, editedByAssistant);

			// Revert to before the assistant turn.
			const revertRes = await api.snapshots.revert(turnSnap.id);
			assert.equal(revertRes.blocked.length, 0);
			assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), initialText);

			// Undo revert using the newly created revert snapshot.
			const historyAfterRevert = await api.snapshots.history();
			const revertRecord = historyAfterRevert.find((r) => r.kind === 'revert');
			assert.ok(revertRecord);
			const revertDiff = await api.snapshots.diff(revertRecord.id, ch1);
			assert.equal(revertDiff.before, editedByAssistant);
			assert.equal(revertDiff.after, initialText);
			const undoRes = await api.snapshots.revert(revertRecord.id);
			assert.equal(undoRes.blocked.length, 0);
			assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), editedByAssistant);
		} finally {
			runtime.dispose();
		}
	});

	test('requestFlush() === false blocks tab switch/open/close, correlates flushId, freezes input before flush, and echoes lifecycle generation', async () => {
		const bridge = createDemoIosBridge();
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.book.open('/iCloud/Documents/雾港');
			await api.tabs.openBook('/Local/Books/海风手记');
			let state = await api.tabs.state();
			const tabFog = state.tabs.find((t) => t.title === '雾港')!;
			const tabSea = state.tabs.find((t) => t.title === '海风手记')!;
			assert.equal(tabSea.active, true);

			// Mount listeners to verify freeze ordering (`closing:true` before `flush`), stale `flushId` rejection, and unfreeze on abort.
			let flushCount = 0;
			let allowFlush = false;
			let sendStaleFirst = false;
			const flushIds: number[] = [];
			const trace: string[] = [];
			const notices: string[] = [];
			const offClosing = api.window.onClosingChanged((value) => trace.push(`closing:${value}`));
			const offNotice = api.window.onNotice((msg) => notices.push(msg));
			const offCmd = api.window.onCommand((cmd, flushId) => {
				if (cmd === 'flush') {
					flushCount++;
					assert.equal(typeof flushId, 'number');
					flushIds.push(flushId!);
					trace.push(`flush:${flushId}`);
					if (sendStaleFirst && flushId! > 1) {
						// Stale flushId from an earlier flush must be ignored and never resolve the active flush.
						api.window.flushed(true, flushId! - 1);
					}
					setTimeout(() => api.window.flushed(allowFlush, flushId), 10);
				}
			});

			// 1. selectTab freezes before flush, aborts when flush fails, and unfreezes cleanly.
			trace.length = 0;
			await api.tabs.select(tabFog.id);
			state = await api.tabs.state();
			assert.equal(state.tabs.find((t) => t.active)?.id, tabSea.id);
			assert.ok(notices.length >= 1);
			assert.equal(trace[0], 'closing:true');
			assert.ok(trace[1].startsWith('flush:'));
			assert.equal(trace[2], 'closing:false');

			// 2. closeTab aborted when flush fails (and unfreezes cleanly).
			trace.length = 0;
			sendStaleFirst = true;
			await api.tabs.close(tabSea.id);
			state = await api.tabs.state();
			assert.equal(state.tabs.length, 2);
			assert.equal(state.tabs.find((t) => t.active)?.id, tabSea.id);
			assert.equal(trace[0], 'closing:true');
			assert.equal(trace[trace.length - 1], 'closing:false');

			// 3. openBook (new book) aborted when flush fails (and unfreezes cleanly).
			bridge.setFile('/Local/Books/新书/.novel-helper/project.json', JSON.stringify({ version: 1, title: '新书', language: 'zh' }));
			trace.length = 0;
			const openRes = await api.book.open('/Local/Books/新书');
			assert.equal(openRes.kind, 'cancelled');
			state = await api.tabs.state();
			assert.equal(state.tabs.length, 2);
			assert.equal(state.tabs.find((t) => t.active)?.id, tabSea.id);
			assert.equal(trace[0], 'closing:true');
			assert.equal(trace[trace.length - 1], 'closing:false');

			// 4. Successful selectTab keeps old view frozen through swap while new tab boots with closing: false.
			allowFlush = true;
			sendStaleFirst = false;
			trace.length = 0;
			await api.tabs.select(tabFog.id);
			state = await api.tabs.state();
			assert.equal(state.tabs.find((t) => t.active)?.id, tabFog.id);
			assert.equal(trace[0], 'closing:true');
			assert.ok(trace[1].startsWith('flush:'));
			assert.equal((await api.window.bootstrap()).closing, false);

			// 5. Monotonic flushIds across requests.
			for (let i = 1; i < flushIds.length; i++) {
				assert.ok(flushIds[i] > flushIds[i - 1], 'flushId must strictly increase');
			}

			// 6. Coalescing + background lifecycle generation echoed back to lifecycleFlushComplete({ generation }).
			const beforeFlush = flushCount;
			bridge.emitEvent({ type: 'appLifecycle', state: 'willResignActive' });
			bridge.emitEvent({ type: 'appLifecycle', state: 'didEnterBackground', generation: 7 });
			await new Promise((r) => setTimeout(r, 60));
			assert.equal(flushCount - beforeFlush, 1, 'concurrent flushes for active tab should coalesce');
			assert.equal(bridge.lifecycleFlushCount, 1);
			assert.deepEqual(bridge.lifecycleFlushGenerations, [7]);

			offClosing();
			offCmd();
			offNotice();
		} finally {
			await runtime.dispose();
		}
	});

	test('concurrent closeTab(id) and concurrent openBook(root) deduplicate safely without splicing the wrong tab', async () => {
		const bridge = createDemoIosBridge();
		bridge.setFile('/Local/Books/第三本/.novel-helper/project.json', JSON.stringify({ version: 1, title: '第三本', language: 'zh' }));
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			// Concurrent opens for the exact same root must create only one tab.
			await Promise.all([api.book.open('/iCloud/Documents/雾港'), api.book.open('/iCloud/Documents/雾港')]);
			await Promise.all([api.tabs.openBook('/Local/Books/海风手记'), api.tabs.openBook('/Local/Books/海风手记')]);
			await api.tabs.openBook('/Local/Books/第三本');
			let state = await api.tabs.state();
			assert.equal(state.tabs.length, 3);
			const [tab1, tab2, tab3] = state.tabs;

			// Duplicate closeTab on tab1 AND simultaneous closeTab on tab2 must remove only tab1 and tab2, keeping tab3 intact.
			await Promise.all([api.tabs.close(tab1.id), api.tabs.close(tab1.id), api.tabs.close(tab2.id)]);
			state = await api.tabs.state();
			assert.equal(state.tabs.length, 1);
			assert.equal(state.tabs[0].id, tab3.id);
			assert.equal(state.tabs[0].title, '第三本');
		} finally {
			await runtime.dispose();
		}
	});

	test('EACCES directory scan aborts snapshot capture and revert instead of trashing chapters, and read errors are not treated as missing', async () => {
		const bookRoot = '/Local/Books/护稿测试';
		const ch1 = '正文/第1章.md';
		const bridge = createMemoryIosBridge({
			files: {
				[`${bookRoot}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '护稿测试', language: 'zh' }),
				[`${bookRoot}/${ch1}`]: '# 第1章\n\n原文。\n',
			},
		});

		const store = new MobileSnapshotStore(
			bookRoot,
			bridge,
			() => 20,
			() => 20,
		);
		const snap1 = await store.begin({ kind: 'turn', title: '初始' });
		bridge.setFile(`${bookRoot}/${ch1}`, '# 第1章\n\n改后。\n');
		await store.finish(snap1.id);

		// Inject EACCES on reading `正文` directory during snapshot/revert.
		const origReaddir = bridge.fsReaddir.bind(bridge);
		let blockReaddir = true;
		bridge.fsReaddir = async (dir) => {
			if (blockReaddir && dir.endsWith('/正文')) {
				const err = new Error('Permission denied') as IosBridgeError;
				err.code = 'EACCES';
				throw err;
			}
			return origReaddir(dir);
		};

		await assert.rejects(store.begin({ kind: 'turn', title: '受阻' }), { code: 'EACCES' });
		await assert.rejects(store.revert(snap1.id), { code: 'EACCES' });
		// Existing chapter must NEVER have been trashed or touched.
		assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), '# 第1章\n\n改后。\n');
		assert.equal(bridge.trashed.length, 0);

		// Inject ETIMEDOUT on fsReadFile -> MobileBookIndex.read must propagate error instead of returning missing: true.
		blockReaddir = false;
		const origRead = bridge.fsReadFile.bind(bridge);
		const runtime = await createMobileRuntime(bridge);
		try {
			await runtime.api.tabs.openBook(bookRoot);
			bridge.fsReadFile = async (p) => {
				if (p.endsWith('/第1章.md')) {
					const err = new Error('iCloud download timed out') as IosBridgeError;
					err.code = 'ETIMEDOUT';
					throw err;
				}
				return origRead(p);
			};
			await assert.rejects(runtime.api.book.read(ch1), { code: 'ETIMEDOUT' });
			await assert.rejects(runtime.api.book.save(ch1, '覆写', '# 第1章\n\n改后。\n', false), { code: 'ETIMEDOUT' });
		} finally {
			bridge.fsReadFile = origRead;
			await runtime.dispose();
		}
	});

	test('coordinated CAS save and fsResolveConflictReplace reject mid-flight modifications and exclusive create rejects existing files', async () => {
		const bridge = createDemoIosBridge();
		const bookRoot = '/iCloud/Documents/雾港';
		const ch1 = '正文/第一卷 雾港/第一幕 来信/第1章 来信.md';
		const conflictRel = '正文/第一卷 雾港/第一幕 来信/第1章 来信 2.md';
		bridge.setFile(`${bookRoot}/${conflictRel}`, '# 第1章 来信\n\n冲突版本。\n');

		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			await api.tabs.openBook(bookRoot);
			const loaded = await api.book.read(ch1);

			// 1. Mid-flight race between read and fsWriteFileAtomic(expectedSha256): simulate disk changing right before write.
			const origWrite = bridge.fsWriteFileAtomic.bind(bridge);
			let racedSave = false;
			bridge.fsWriteFileAtomic = async (p, data) => {
				if (!racedSave && p.endsWith('第1章 来信.md') && data.expectedSha256) {
					racedSave = true;
					bridge.setFile(p, '# 第1章 来信\n\n同步进来的新内容。\n');
				}
				return origWrite(p, data);
			};
			const saveRes = await api.book.save(ch1, '# 第1章 来信\n\n我的编辑。\n', loaded.text);
			bridge.fsWriteFileAtomic = origWrite;
			assert.equal(racedSave, true);
			assert.equal(saveRes.saved, false);
			if (!saveRes.saved) {
				assert.equal(saveRes.disk, '# 第1章 来信\n\n同步进来的新内容。\n');
			}
			assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), '# 第1章 来信\n\n同步进来的新内容。\n');

			// 2. Coordinated conflict replace rejects if either file changed mid-flight, touching neither file.
			const diff = await api.book.conflictDiff(conflictRel);
			const origResolve = bridge.fsResolveConflictReplace!.bind(bridge);
			bridge.fsResolveConflictReplace = async (input) => {
				bridge.setFile(input.copyPath, '# 第1章 来信\n\n刚更新的冲突版本。\n');
				return origResolve(input);
			};
			const resolveRes = await api.book.resolveConflict({
				path: conflictRel,
				action: 'replace',
				beforeHash: diff.beforeHash,
				afterHash: diff.afterHash,
			});
			bridge.fsResolveConflictReplace = origResolve;
			assert.equal(resolveRes.ok, false);
			if (!resolveRes.ok) {
				assert.equal(resolveRes.reason, 'changed');
			}
			assert.equal(bridge.getFileText(`${bookRoot}/${ch1}`), '# 第1章 来信\n\n同步进来的新内容。\n');
			assert.equal(bridge.getFileText(`${bookRoot}/${conflictRel}`), '# 第1章 来信\n\n刚更新的冲突版本。\n');

			// 2b. Coordinated conflict trash rejects via expectedSha256 if conflict copy changes mid-flight, keeping copy intact.
			const diff2 = await api.book.conflictDiff(conflictRel);
			const origTrash = bridge.fsTrash.bind(bridge);
			let racedTrash = false;
			bridge.fsTrash = async (p, opts) => {
				if (!racedTrash && p.endsWith('第1章 来信 2.md') && opts?.expectedSha256) {
					racedTrash = true;
					bridge.setFile(p, '# 第1章 来信\n\n删除前刚被外部更新的冲突副本。\n');
				}
				return origTrash(p, opts);
			};
			const trashConflictRes = await api.book.resolveConflict({
				path: conflictRel,
				action: 'trash',
				afterHash: diff2.afterHash,
			});
			bridge.fsTrash = origTrash;
			assert.equal(racedTrash, true);
			assert.equal(trashConflictRes.ok, false);
			if (!trashConflictRes.ok) {
				assert.equal(trashConflictRes.reason, 'changed');
			}
			assert.equal(bridge.getFileText(`${bookRoot}/${conflictRel}`), '# 第1章 来信\n\n删除前刚被外部更新的冲突副本。\n');

			// 3. Exclusive write rejects overwriting an existing file.
			await assert.rejects(bridge.fsWriteFileAtomic(`${bookRoot}/${ch1}`, { utf8: 'clash', exclusive: true }), { code: 'EEXIST' });
		} finally {
			await runtime.dispose();
		}
	});

	test('portable local:/icloud: book keys survive iOS container UUID changes without colliding with external app containers', async () => {
		const envOld = {
			localBooksPath: '/var/mobile/Containers/Data/Application/UUID-OLD/Documents/Books',
			icloudContainerPath: '/var/mobile/Library/Mobile Documents/iCloud~io~github~hebi8~novelhelper/Documents',
		};
		const envNew = {
			localBooksPath: '/var/mobile/Containers/Data/Application/UUID-NEW/Documents/Books',
			icloudContainerPath: envOld.icloudContainerPath,
		};
		const otherAppBook = '/var/mobile/Containers/Data/Application/OTHER-APP/Documents/Books/雾港';

		// Pure ref round-trip + external container isolation + legacy raw UUID path decoding when not an active bookmark.
		assert.equal(toPortableBookRef(`${envOld.localBooksPath}/雾港`, envOld), 'local:雾港');
		assert.equal(fromPortableBookRef('local:雾港', envNew), `${envNew.localBooksPath}/雾港`);
		assert.equal(fromPortableBookRef(`${envOld.localBooksPath}/旧书`, envNew), `${envNew.localBooksPath}/旧书`);
		assert.equal(toPortableBookRef(`${envOld.icloudContainerPath}/雾港`, envOld), 'icloud:雾港');

		// Another app's Documents/Books/雾港 must NOT collide with local:雾港 in portable refs, book IDs, or active-bookmark decoding!
		assert.equal(toPortableBookRef(otherAppBook, envOld), otherAppBook);
		assert.notEqual(mobileBookId(otherAppBook, envOld), mobileBookId(`${envOld.localBooksPath}/雾港`, envOld));
		assert.equal(mobileBookId(`${envOld.localBooksPath}/雾港`, envOld), mobileBookId(`${envNew.localBooksPath}/雾港`, envNew));
		assert.equal(fromPortableBookRef(otherAppBook, envNew, [otherAppBook]), otherAppBook);

		// 1. Run session under UUID-OLD: open local `雾港` and external OTHER-APP `雾港`, save sessions, edit local chapter.
		const bookOld = `${envOld.localBooksPath}/雾港`;
		const ch1 = '正文/第1章.md';
		const sharedAppData: Record<string, string> = {};
		const bridgeOld = createMemoryIosBridge({
			environment: envOld,
			externalBookmarks: [otherAppBook],
			files: {
				[`${bookOld}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '雾港', language: 'zh' }),
				[`${bookOld}/${ch1}`]: '# 第1章\n\n初稿。\n',
				[`${otherAppBook}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '外部雾港', language: 'zh' }),
				[`${otherAppBook}/${ch1}`]: '# 第1章\n\n外部应用里的同名书。\n',
			},
			appData: {
				'settings.json': JSON.stringify({ 'snapshots.intervalMinutes': 1 }),
			},
		});
		const runtimeOld = await createMobileRuntime(bridgeOld);
		try {
			const { api } = runtimeOld;
			await api.tabs.openBook(bookOld);
			await api.window.saveSession({ tabs: [{ path: ch1, anchor: 3, head: 3 }], active: ch1 });
			const loaded = await api.book.read(ch1);
			await api.book.save(ch1, '# 第1章\n\n初稿加上十个新增汉字。\n', loaded.text);
			// Open the external OTHER-APP book in a second tab and switch back to local `雾港`.
			await api.tabs.openBook(otherAppBook);
			await api.tabs.openBook(bookOld);
		} finally {
			await runtimeOld.dispose();
		}

		// Copy persisted appData into a brand-new bridge simulating an iOS app update with UUID-NEW!
		const windowsRaw = bridgeOld.getAppData('windows.json')!;
		assert.ok(windowsRaw.includes('local:雾港'), `expected portable local:雾港 ref in windows.json, got ${windowsRaw}`);
		assert.ok(windowsRaw.includes(otherAppBook), `expected external OTHER-APP path preserved in windows.json, got ${windowsRaw}`);
		sharedAppData['windows.json'] = windowsRaw;
		for (const dir of ['', 'word-counts', 'assistant']) {
			for (const name of await bridgeOld.appDataList(dir)) {
				const rel = dir ? `${dir}/${name}` : name;
				const content = bridgeOld.getAppData(rel);
				if (content !== undefined) {
					sharedAppData[rel] = content;
				}
			}
		}

		const bookNew = `${envNew.localBooksPath}/雾港`;
		const externalParent = '/External/Shelf';
		const externalChild = `${externalParent}/外置书`;
		const bridgeNew = createMemoryIosBridge({
			environment: envNew,
			externalBookmarks: [otherAppBook],
			files: {
				[`${bookNew}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '雾港', language: 'zh' }),
				[`${bookNew}/${ch1}`]: '# 第1章\n\n初稿加上十个新增汉字。\n',
				[`${otherAppBook}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '外部雾港', language: 'zh' }),
				[`${otherAppBook}/${ch1}`]: '# 第1章\n\n外部应用里的同名书。\n',
				[`${externalChild}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '外置书', language: 'zh' }),
				[`${externalChild}/正文/第1章.md`]: '# 第1章\n\n外置原文。\n',
			},
			appData: sharedAppData,
		});
		const runtimeNew = await createMobileRuntime(bridgeNew);
		try {
			const { api } = runtimeNew;
			// Both local `雾港` (resolved to UUID-NEW) and external OTHER-APP `雾港` reopened as distinct tabs!
			const tabState = await api.tabs.state();
			assert.deepEqual(
				tabState.tabs.map((t) => t.root),
				[bookNew, otherAppBook],
			);
			const boot = await api.window.bootstrap();
			assert.equal(boot.book?.root, bookNew);
			assert.deepEqual(boot.session.active, ch1);
			assert.ok(boot.words.todayWords > 0);
			assert.ok(boot.recent.some((r) => r.root === bookNew));
			assert.ok(boot.recent.some((r) => r.root === otherAppBook));

			// External bookmark parent folder `bookFilesChanged` refreshes open child book tab with relative path mapping!
			await api.tabs.openBook(externalChild);
			await api.book.read('正文/第1章.md');
			const externalUpdates: string[] = [];
			api.book.onFileChanged((f) => externalUpdates.push(`${f.path}:${f.text}`));
			bridgeNew.setFile(`${externalChild}/正文/第1章.md`, '# 第1章\n\n外置同步更新。\n');
			bridgeNew.emitEvent({
				type: 'bookFilesChanged',
				root: externalParent,
				paths: ['外置书/正文/第1章.md', '另一本书/正文/第1章.md'],
			});
			await new Promise((r) => setTimeout(r, 40));
			assert.ok(externalUpdates.some((u) => u.includes('正文/第1章.md') && u.includes('外置同步更新')));
		} finally {
			await runtimeNew.dispose();
		}
	});

	test('defaults mobile assistant to Gemini independently of continuation provider and refreshes options on secrets.set and secrets.clear', async () => {
		const bookRoot = '/iCloud/Documents/雾港';
		const ch1 = '正文/第1章.md';
		const bridge = createMemoryIosBridge({
			secrets: { anthropic: 'sk-ant-only' },
			files: {
				[`${bookRoot}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '雾港', language: 'zh' }),
				[`${bookRoot}/${ch1}`]: '# 第1章\n\n雾起。\n',
			},
		});
		const runtime = await createMobileRuntime(bridge);
		try {
			const { api } = runtime;
			const settings = await api.settings.get();
			assert.equal(settings.provider, 'anthropic');
			assert.equal(settings['assistant.apiProvider'], 'gemini');

			await api.tabs.openBook(bookRoot);
			const optionEvents: string[][] = [];
			const off = api.assistant.onChanged((event) => {
				if (event.type === 'options') {
					const modelOpt = event.options.find((opt) => opt.category === 'model');
					if (modelOpt) {
						optionEvents.push(modelOpt.values.map((v) => v.value));
					}
				}
			});

			const before = await api.assistant.state();
			const beforeModels = before.options.find((opt) => opt.category === 'model')!;
			assert.equal(beforeModels.value, 'gemini:gemini-3.5-flash-lite');
			assert.deepEqual(
				beforeModels.values.map((v) => v.value),
				['gemini:gemini-3.5-flash-lite', 'anthropic:claude-haiku-5-5'],
			);

			// Setting a new provider key (deepseek) immediately refreshes open tab assistant options.
			await api.secrets.set('deepseek', 'sk-ds-new');
			assert.ok(optionEvents.some((vals) => vals.includes('deepseek:deepseek-flash')));
			let afterSet = await api.assistant.state();
			assert.ok(afterSet.options.find((opt) => opt.category === 'model')?.values.some((v) => v.value === 'deepseek:deepseek-flash'));

			// Clearing the key immediately removes it from open tab assistant options.
			await api.secrets.clear('deepseek');
			afterSet = await api.assistant.state();
			assert.equal(
				afterSet.options.find((opt) => opt.category === 'model')?.values.some((v) => v.value === 'deepseek:deepseek-flash'),
				false,
			);
			off();
		} finally {
			await runtime.dispose();
		}
	});
});
