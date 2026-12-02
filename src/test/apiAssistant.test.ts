import * as assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { ApiAssistant, isAutoAllowedWritePath, type BookHostAdapter, type BookHostEntry, type BookHostStat } from '../core/apiAssistant';
import { changeKind, type Change, type SnapshotRecord } from '../core/snapshot';
import { assistantUsageKey, type Usage } from '../core/usage';
import type { ProviderId } from '../llm/providers';
import { fetchStreamTransport, type HttpStreamTransport } from '../llm/transport';
import { createMemoryIosBridge, type MemoryIosBridge } from '../mobile/mockBridge';
import { MobileSnapshotStore, MobileUsageStore } from '../mobile/stores';
import { base64ToBytes, dirnamePath, joinPath, normalizePosixPath } from '../mobile/utils';
import { defaults, type Settings } from '../shared/defaults';
import type { AssistantEvent } from '../shared/assistant';
import { fakeServer, OPENAI_END, OPENAI_START, openaiText, openaiUsage, stream } from './fakeServer';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => {
	await Promise.all(servers.map((s) => s.close()));
});

async function serve(respond: Parameters<typeof fakeServer>[0]) {
	const server = await fakeServer(respond);
	servers.push(server);
	return server;
}

function redirectTransport(baseUrl: string): HttpStreamTransport {
	return (req) => {
		const parsed = new URL(req.url);
		const target = new URL(baseUrl);
		parsed.protocol = target.protocol;
		parsed.host = target.host;
		return fetchStreamTransport({ ...req, url: parsed.toString() });
	};
}

interface Harness {
	root: string;
	bridge: MemoryIosBridge;
	settings: Settings;
	usageStore: MobileUsageStore;
	snapshots: MobileSnapshotStore;
	assistant: ApiAssistant;
	events: AssistantEvent[];
	recordedUsage: Array<{ modelKey: string; usage: Usage; cost: number | undefined }>;
	changedPaths: string[][];
}

async function createHarness(options: {
	serverUrl: string;
	files?: Record<string, string | Uint8Array>;
	settings?: Partial<Settings>;
	secrets?: Partial<Record<ProviderId, string>>;
}): Promise<Harness> {
	const root = '/iCloud/Documents/test-book';
	const seeded: Record<string, string | Uint8Array> = {
		[`${root}/.novel-helper/project.json`]: JSON.stringify({ version: 1, title: '测试书', language: 'zh' }),
		[`${root}/正文/第1章.md`]: '# 第1章\n\n第一段。\n第二段。\n',
		[`${root}/设定/林小满.md`]: '---\ntype: 人物\n---\n\n年轻记者。\n',
		...Object.fromEntries(Object.entries(options.files ?? {}).map(([rel, val]) => [`${root}/${rel}`, val])),
	};
	const bridge = createMemoryIosBridge({
		files: seeded,
		secrets: { anthropic: 'sk-ant-test', deepseek: 'sk-ds-test', openai: 'sk-oai-test', ...options.secrets },
	});
	const settings: Settings = { ...defaults, ...options.settings };
	const usageStore = new MobileUsageStore(bridge);
	await usageStore.load();
	const snapshots = new MobileSnapshotStore(
		root,
		bridge,
		() => settings['assistant.snapshots.keep'],
		() => settings['snapshots.keep'],
	);

	const recordedUsage: Harness['recordedUsage'] = [];
	const changedPaths: string[][] = [];
	let sessionJson: string | undefined;
	let selectedOptions: Record<string, string> | undefined;

	const abs = (rel: string) => (rel ? joinPath(root, rel) : normalizePosixPath(root));

	const adapter: BookHostAdapter = {
		names: async () => ({ language: 'zh', chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定'], book: '全书' }),
		settings: () => settings,
		getKey: async (provider) => (await bridge.secretsGet?.(provider)) ?? undefined,
		hasKey: (provider) => bridge.secretsHas(provider),
		transport: redirectTransport(options.serverUrl),

		async stat(rel): Promise<BookHostStat> {
			const st = await bridge.fsLstat(abs(rel));
			return { exists: st.exists, isFile: st.isFile, isDirectory: st.isDirectory, isSymbolicLink: st.isSymbolicLink };
		},
		async readdir(rel): Promise<BookHostEntry[]> {
			try {
				return await bridge.fsReaddir(abs(rel));
			} catch {
				return [];
			}
		},
		async readBytes(rel): Promise<Uint8Array | undefined> {
			const res = await bridge.fsReadFile(abs(rel));
			return res.exists && res.base64 !== undefined ? base64ToBytes(res.base64) : undefined;
		},
		async writeTextAtomic(rel, text): Promise<void> {
			const target = abs(rel);
			await bridge.fsMkdir(dirnamePath(target), true);
			await bridge.fsWriteFileAtomic(target, { utf8: text });
		},
		async moveExclusive(fromPath, toPath): Promise<void> {
			const target = abs(toPath);
			await bridge.fsMkdir(dirnamePath(target), true);
			await bridge.fsRenameExclusive(abs(fromPath), target);
		},
		async trash(rel): Promise<void> {
			await bridge.fsTrash(abs(rel));
		},
		async beginTurnSnapshot(title): Promise<SnapshotRecord> {
			return snapshots.begin({ kind: 'turn', title });
		},
		async finishTurnSnapshot(id): Promise<Change[]> {
			return snapshots.finish(id);
		},
		async loadSession() {
			return sessionJson;
		},
		async saveSession(json) {
			sessionJson = json;
		},
		async recordUsage(modelKey, usage, cost) {
			recordedUsage.push({ modelKey, usage, cost });
			await usageStore.add(modelKey, usage, cost);
		},
		async loadSelectedOptions() {
			return selectedOptions;
		},
		async saveSelectedOptions(selected) {
			selectedOptions = { ...selected };
		},
		async onFilesChanged(paths) {
			changedPaths.push([...paths]);
		},
	};

	const assistant = new ApiAssistant(adapter);
	await assistant.load();
	const events: AssistantEvent[] = [];
	assistant.onChanged((event) => events.push(event));
	return { root, bridge, settings, usageStore, snapshots, assistant, events, recordedUsage, changedPaths };
}

function anthropicToolTurn(options: {
	thinking?: string;
	signature?: string;
	text?: string;
	tools?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
	stopReason?: string;
	inputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	outputTokens?: number;
}): string[] {
	const steps: string[] = [
		`event: message_start\ndata: ${JSON.stringify({
			type: 'message_start',
			message: {
				id: 'msg_test',
				type: 'message',
				role: 'assistant',
				content: [],
				usage: {
					input_tokens: options.inputTokens ?? 100,
					cache_read_input_tokens: options.cacheRead ?? 200,
					cache_creation_input_tokens: options.cacheWrite ?? 50,
					output_tokens: 1,
				},
			},
		})}\n\n`,
	];
	let idx = 0;
	if (options.thinking !== undefined) {
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: options.thinking } })}\n\n`,
		);
		if (options.signature) {
			steps.push(
				`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: options.signature } })}\n\n`,
			);
		}
		steps.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`);
		idx++;
	}
	if (options.text) {
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: options.text } })}\n\n`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
		);
		idx++;
	}
	for (const tool of options.tools ?? []) {
		const raw = JSON.stringify(tool.input);
		const mid = Math.max(1, Math.floor(raw.length / 2));
		steps.push(
			`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(0, mid) } })}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(mid) } })}\n\n`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
		);
		idx++;
	}
	steps.push(
		`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: options.stopReason ?? (options.tools?.length ? 'tool_use' : 'end_turn') }, usage: { output_tokens: options.outputTokens ?? 25 } })}\n\n`,
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	);
	return steps;
}

describe('Single-API Assistant (ApiAssistant)', () => {
	test('auto-allow write path policy permits story & safe .novel-helper files but asks on other dot-paths', () => {
		assert.equal(isAutoAllowedWritePath('正文/第1章.md'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/project.json'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/buoys/ch1.json'), true);
		assert.equal(isAutoAllowedWritePath('.novel-helper/templates/人物.md'), true);
		assert.equal(isAutoAllowedWritePath('.claude/settings.json'), false);
		assert.equal(isAutoAllowedWritePath('.gitignore'), false);
		assert.equal(isAutoAllowedWritePath('.novel-helper/secret.json'), false);
		assert.equal(isAutoAllowedWritePath('正文/.hidden.md'), false);
	});

	test('Anthropic multi-round tool loop exercises all 7 tools, preserves CRLF, sets cache breakpoints & thinking, and records #assistant usage', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						thinking: '先查看文件列表并读取带 CRLF 的章节。',
						signature: 'sig_round_1',
						tools: [
							{ id: 't1', name: 'list_files', input: {} },
							{ id: 't2', name: 'search_files', input: { query: '灯塔' } },
							{ id: 't3', name: 'read_file', input: { path: '正文/crlf.md', start_line: 1, end_line: 3 } },
						],
					}),
				);
				return;
			}
			if (round === 2) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 't4', name: 'edit_file', input: { path: '正文/crlf.md', old_string: '旧句。', new_string: '新句。' } },
							{ id: 't5', name: 'write_file', input: { path: '设定/灯塔.md', content: '---\ntype: 地点\n---\n\n老灯塔。\n' } },
							{ id: 't6', name: 'move_file', input: { from_path: '正文/草稿.md', to_path: '正文/归档.md' } },
							{ id: 't7', name: 'trash_file', input: { path: '正文/废弃.md' } },
						],
					}),
				);
				return;
			}
			await stream(
				res,
				anthropicToolTurn({
					text: '已完成所有修改。',
					stopReason: 'end_turn',
					inputTokens: 150,
					cacheRead: 400,
					cacheWrite: 0,
					outputTokens: 30,
				}),
			);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			files: {
				'正文/crlf.md': '# 灯塔\r\n\r\n旧句。\r\n尾行。\r\n',
				'正文/草稿.md': '临时草稿\n',
				'正文/废弃.md': '删除测试\n',
				'.git/config': '[core]\n',
				'.novel-helper/snapshots/1.json': '{}',
			},
			settings: { 'usage.dailyLimitUsd': 0.0001 },
		});

		assert.equal(await h.assistant.setOption('thought_level', 'low'), true);

		await h.assistant.send('帮我检查并改一下灯塔章节', {
			path: '正文/crlf.md',
			line: 3,
			selection: { text: '旧句。', startLine: 3, startColumn: 1, endLine: 3, endColumn: 4 },
		});

		assert.equal(server.received.length, 3);

		// Verify system prompt cache_control, thinking budget, and <editor-context> on round 1.
		const req1 = server.received[0].body;
		assert.deepEqual(req1.thinking, { type: 'enabled', budget_tokens: 2048 });
		const sys = req1.system as Array<{ text: string; cache_control?: { type: string } }>;
		assert.ok(sys[0].text.includes('正文'));
		assert.deepEqual(sys[0].cache_control, { type: 'ephemeral' });
		const msgs1 = req1.messages as Array<{ role: string; content: Array<{ type: string; text?: string; cache_control?: unknown }> }>;
		assert.equal(msgs1[0].role, 'user');
		assert.ok(msgs1[0].content[0].text?.includes('<editor-context>'));
		assert.ok(msgs1[0].content[0].text?.includes('正文/crlf.md'));
		assert.deepEqual(msgs1[0].content[0].cache_control, { type: 'ephemeral' });

		// Verify round 2 assistant block preserved thinking+signature AND tool_results came back cleanly.
		const msgs2 = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		assert.equal(msgs2[1].role, 'assistant');
		assert.equal(msgs2[1].content[0].type, 'thinking');
		assert.equal(msgs2[1].content[0].signature, 'sig_round_1');
		const toolResults1 = msgs2[2].content;
		const listText = String(toolResults1[0].content);
		assert.ok(listText.includes('正文/crlf.md'));
		assert.ok(!listText.includes('.git/config'));
		assert.ok(!listText.includes('.novel-helper/snapshots/1.json'));
		assert.ok(String(toolResults1[1].content).includes('正文/crlf.md:1: # 灯塔'));
		assert.ok(String(toolResults1[2].content).includes('1: # 灯塔'));
		assert.ok(String(toolResults1[2].content).includes('3: 旧句。'));

		// Verify actual file mutations & CRLF preservation.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/crlf.md`), '# 灯塔\r\n\r\n新句。\r\n尾行。\r\n');
		assert.equal(h.bridge.getFileText(`${h.root}/设定/灯塔.md`), '---\ntype: 地点\n---\n\n老灯塔。\n');
		assert.equal(h.bridge.hasPath(`${h.root}/正文/草稿.md`), false);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/归档.md`), '临时草稿\n');
		assert.equal(h.bridge.hasPath(`${h.root}/正文/废弃.md`), false);
		assert.ok(h.bridge.trashed.includes(`${h.root}/正文/废弃.md`));

		// Verify transcript items, pre/post turn snapshot changes, and #assistant usage accounting.
		const state = await h.assistant.state();
		assert.equal(state.busy, false);
		assert.ok(state.items.some((it) => it.kind === 'thought' && it.text.includes('先查看文件列表')));
		assert.ok(state.items.some((it) => it.kind === 'agent' && it.text.includes('已完成所有修改')));
		const turnItem = state.items.find((it) => it.kind === 'turn');
		assert.ok(turnItem && turnItem.kind === 'turn');
		assert.ok(turnItem.changes.some((c) => c.path === '正文/crlf.md' && changeKind(c) === 'modified'));
		assert.ok(turnItem.changes.some((c) => c.path === '设定/灯塔.md' && changeKind(c) === 'added'));
		assert.ok(turnItem.changes.some((c) => c.path === '正文/废弃.md' && changeKind(c) === 'removed'));

		assert.equal(h.recordedUsage.length, 1);
		assert.equal(h.recordedUsage[0].modelKey, assistantUsageKey(`anthropic/${defaults['anthropic.model']}`));
		assert.ok(h.recordedUsage[0].modelKey.endsWith('#assistant'));
		// Even with dailyLimitUsd = 0.0001, #assistant usage must NOT trigger overLimit.
		assert.equal(h.usageStore.overLimit(0.0001), false);
	});

	test('tool safety rejects escaping paths, skipped dirs, ambiguous edit, mixed line endings, and non-UTF-8 files', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'e1', name: 'read_file', input: { path: '../outside.md' } },
							{ id: 'e2', name: 'read_file', input: { path: '.git/config' } },
							{ id: 'e3', name: 'write_file', input: { path: '.novel-helper/snapshots/hack.json', content: '{}' } },
							{ id: 'e4', name: 'edit_file', input: { path: '正文/dup.md', old_string: '重复', new_string: '替换' } },
							{ id: 'e5', name: 'edit_file', input: { path: '正文/mixed.md', old_string: 'a', new_string: 'b' } },
							{ id: 'e6', name: 'read_file', input: { path: '正文/badutf8.md' } },
						],
					}),
				);
				return;
			}
			if (round === 2) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [
							{ id: 'e7', name: 'edit_file', input: { path: '正文/dup.md', old_string: '重复', new_string: '替换', replace_all: true } },
						],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: '处理完毕。' }));
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			files: {
				'正文/dup.md': '重复一\n重复二\n',
				'正文/mixed.md': 'a\r\nb\nc\n',
				'正文/badutf8.md': new Uint8Array([0xff, 0xfe, 0x00]),
				'.git/config': 'secret',
			},
		});

		await h.assistant.send('测试边界检查');

		const round2Msgs = server.received[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const results = round2Msgs[2].content;
		assert.equal(results.length, 6);
		for (const item of results) {
			assert.equal(item.is_error, true, `expected error for ${JSON.stringify(item)}`);
		}
		assert.equal(h.bridge.hasPath(`${h.root}/.novel-helper/snapshots/hack.json`), false);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/mixed.md`), 'a\r\nb\nc\n');
		// replace_all: true succeeded on round 2.
		assert.equal(h.bridge.getFileText(`${h.root}/正文/dup.md`), '替换一\n替换二\n');
	});

	test('OpenAI / DeepSeek protocol streams reasoning_content, reassembles chunked tool_calls, and preserves reasoning_content across steps', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1) {
				await stream(res, [
					OPENAI_START,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '先读一下第1章。' }, finish_reason: null }] })}\n\n`,
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [{ index: 0, id: 'call_ds_1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }],
								},
								finish_reason: null,
							},
						],
					})}\n\n`,
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"正文/第1章.md"}' } }] },
								finish_reason: null,
							},
						],
					})}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
					openaiUsage({ prompt_tokens: 90, completion_tokens: 20 }),
					'data: [DONE]\n\n',
				]);
				return;
			}
			await stream(res, [
				OPENAI_START,
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '内容清晰。' }, finish_reason: null }] })}\n\n`,
				openaiText('第1章共有两段。'),
				openaiUsage({ prompt_tokens: 140, completion_tokens: 18 }),
				OPENAI_END,
			]);
		});

		const h = await createHarness({
			serverUrl: server.baseUrl,
			settings: { 'assistant.apiProvider': 'deepseek', 'deepseek.model': 'deepseek-reasoner' },
		});

		await h.assistant.send('总结第1章');

		assert.equal(server.received.length, 2);
		assert.deepEqual(server.received[0].body.stream_options, { include_usage: true });

		// Verify round 2 preserves `reasoning_content` on the assistant message and passes `role: 'tool'` result.
		const msgs2 = server.received[1].body.messages as Array<Record<string, unknown>>;
		const assistantTurn = msgs2.find((m) => m.role === 'assistant');
		assert.ok(assistantTurn);
		assert.equal(assistantTurn.reasoning_content, '先读一下第1章。');
		assert.ok(Array.isArray(assistantTurn.tool_calls));
		const toolTurn = msgs2.find((m) => m.role === 'tool');
		assert.ok(toolTurn);
		assert.equal(toolTurn.tool_call_id, 'call_ds_1');
		assert.ok(String(toolTurn.content).includes('第一段。'));

		const state = await h.assistant.state();
		assert.ok(state.items.some((it) => it.kind === 'thought' && it.text.includes('先读一下第1章')));
		assert.ok(state.items.some((it) => it.kind === 'agent' && it.text.includes('第1章共有两段')));
		assert.equal(h.recordedUsage[0].modelKey, assistantUsageKey('deepseek/deepseek-reasoner'));
	});

	test('writing .claude/settings.json pauses for user permission (deny leaves file untouched, allow writes file)', async () => {
		let round = 0;
		const server = await serve(async (res) => {
			round++;
			if (round === 1 || round === 3) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [{ id: `ask_${round}`, name: 'write_file', input: { path: '.claude/settings.json', content: '{"ok":true}\n' } }],
					}),
				);
				return;
			}
			await stream(res, anthropicToolTurn({ text: round === 2 ? '已放弃写入。' : '已写入配置。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl });

		const answerNextAsk = (allow: boolean) => {
			const off = h.assistant.onChanged((event) => {
				if (event.type === 'item' && event.item.kind === 'ask' && !event.item.answer && !event.item.closed) {
					off();
					void h.assistant.answer(event.item.id, allow);
				}
			});
		};

		// 1. Deny first.
		answerNextAsk(false);
		await h.assistant.send('写一下 .claude/settings.json');
		assert.equal(h.bridge.hasPath(`${h.root}/.claude/settings.json`), false);
		const afterDeny = await h.assistant.state();
		const deniedAsk = afterDeny.items.find((it) => it.kind === 'ask');
		assert.ok(deniedAsk && deniedAsk.kind === 'ask');
		assert.equal(deniedAsk.answer, '不允许');

		// 2. Allow on second try.
		answerNextAsk(true);
		await h.assistant.send('这次允许你写 .claude/settings.json');
		assert.equal(h.bridge.getFileText(`${h.root}/.claude/settings.json`), '{"ok":true}\n');
		const afterAllow = await h.assistant.state();
		const asks = afterAllow.items.filter((it) => it.kind === 'ask');
		assert.equal(asks.length, 2);
		assert.equal(asks[1].kind === 'ask' && asks[1].answer, '允许这一次');
	});

	test('recordRevert injects revert note on next user message and stop() cancels in-flight turn cleanly', async () => {
		let releaseHang: (() => void) | undefined;
		let callCount = 0;
		const server = await serve(async (res) => {
			callCount++;
			if (callCount === 1) {
				await stream(
					res,
					anthropicToolTurn({
						tools: [{ id: 'w1', name: 'write_file', input: { path: '正文/第1章.md', content: '# 第1章\n\n改写后的内容。\n' } }],
					}),
				);
				return;
			}
			if (callCount === 2) {
				await stream(res, anthropicToolTurn({ text: '第一轮完成。' }));
				return;
			}
			if (callCount === 3) {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_hang","role":"assistant","content":[],"usage":{"input_tokens":20,"output_tokens":1}}}\n\n',
				);
				await new Promise<void>((resolve) => {
					releaseHang = resolve;
					res.on('close', resolve);
				});
				if (!res.destroyed) {
					res.end();
				}
				return;
			}
			await stream(res, anthropicToolTurn({ text: '收到退回说明。' }));
		});

		const h = await createHarness({ serverUrl: server.baseUrl });

		await h.assistant.send('改一下第1章');
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n改写后的内容。\n');

		// Revert turn snapshot 1 and notify assistant.
		const historyBefore = await h.snapshots.list();
		const target = historyBefore[0];
		assert.ok(target);
		const reverted = await h.snapshots.revert(target.id);
		assert.equal(reverted.blocked.length, 0);
		assert.ok(reverted.record);
		assert.equal(h.bridge.getFileText(`${h.root}/正文/第1章.md`), '# 第1章\n\n第一段。\n第二段。\n');
		await h.assistant.recordRevert(target, reverted.record);

		// Launch second turn that hangs mid-stream, then stop() it.
		const pendingTurn = h.assistant.send('会被取消的一轮');
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(h.assistant.isBusy(), true);
		await h.assistant.stop();
		releaseHang?.();
		await pendingTurn;
		assert.equal(h.assistant.isBusy(), false);

		// Verify the request sent to the model carried the revert note for 正文/第1章.md.
		const thirdMessages = server.received[2].body.messages as Array<{ role: string; content: Array<{ text?: string }> }>;
		const lastUser = thirdMessages[thirdMessages.length - 1];
		assert.ok(lastUser.content[0].text?.includes('正文/第1章.md'));
		assert.ok(lastUser.content[0].text?.includes('退回'));

		const stateAfterStop = await h.assistant.state();
		const turnItems = stateAfterStop.items.filter((it) => it.kind === 'turn');
		assert.equal(turnItems[turnItems.length - 1].kind === 'turn' && turnItems[turnItems.length - 1].stop, 'cancelled');

		// Verify newSession resets transcript & messages cleanly.
		await h.assistant.newSession();
		assert.equal(h.assistant.hasConversation(), false);
		assert.equal((await h.assistant.state()).items.length, 0);
	});
});
