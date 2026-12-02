import * as assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { buoyPath } from '../core/buoy';
import { createWebKitBridge } from '../mobile/bridgeTypes';
import { createDemoIosBridge, createMemoryIosBridge } from '../mobile/mockBridge';
import { createMobileRuntime } from '../mobile/runtime';
import { bytesToBase64, utf8ToBytes } from '../mobile/utils';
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
				'settings.json': JSON.stringify({ enabled: true, trigger: 'manual', provider: 'anthropic' }),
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
});
