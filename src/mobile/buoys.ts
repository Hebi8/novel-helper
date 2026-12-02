// Portable buoy service backed by MobileBookIndex, IosNativeBridge, and pluggable HttpStreamTransport.

import {
	ANSWER_TOKENS,
	bridgeTo,
	BUOY_VERSION,
	buoyPath,
	choices,
	choose,
	initialPosition,
	inNode,
	inspectBuoyFile,
	JUDGE_LEAD_CHARS,
	JUDGE_TEXT_CHARS,
	judgePrompt,
	locate,
	markAt,
	parallelWith,
	parseBuoyFile,
	readJudgement,
	readRelocation,
	RELOCATE_TEXT_CHARS,
	relocatePrompt,
	resolve,
	serializeBuoyFile,
	stateOf,
	step,
	type BuoyFile,
	type MarkSource,
	type Position,
	type PromptText,
} from '../core/buoy';
import type { OutlineGraph } from '../core/outline';
import { frontmatterLength, stem } from '../core/text';
import { costOf, ratesFor, usageKey } from '../core/usage';
import { ask } from '../llm/client';
import type { ProviderId } from '../llm/providers';
import type { BuoyAction, BuoyStatus } from '../shared/api';
import { zh } from '../shared/strings';
import { readBridgeAuxiliaryOptional, type MobileBookIndex } from './bookIndex';
import type { IosNativeBridge } from './bridgeTypes';
import type { MobileSettingsStore, MobileUsageStore } from './stores';
import { createBridgeHttpTransport, dirnamePath, joinPath, validateBookPath } from './utils';

const bodyLength = (text: string) => text.length - frontmatterLength(text);

export type BuoyFileStatus = 'missing' | 'ok' | 'corrupt';

export interface MobileChapterPosition {
	chapter: string;
	graph: OutlineGraph;
	file?: BuoyFile;
	buoyStatus?: BuoyFileStatus;
	position?: Position;
	lost: boolean;
	unreadable: string[];
}

type LoadedBuoy = { status: 'missing' } | { status: 'ok'; file: BuoyFile } | { status: 'corrupt'; file?: BuoyFile };

export async function resolveMobileProviderKey(
	bridge: IosNativeBridge,
	provider: ProviderId,
): Promise<{ hasKey: boolean; apiKey?: string }> {
	if (bridge.secretsGet) {
		const raw = await bridge.secretsGet(provider);
		const trimmed = raw?.trim();
		return trimmed ? { hasKey: true, apiKey: trimmed } : { hasKey: false };
	}
	const hasKey = await bridge.secretsHas(provider);
	return { hasKey };
}

export class MobileBuoys {
	private last: Promise<unknown> = Promise.resolve();
	private running = new Map<string, Promise<unknown>>();
	private manual = new Set<Promise<unknown>>();
	private controllers = new Set<AbortController>();
	private searchAgainAt = new Map<string, number>();
	private disposed = false;
	onChanged: () => void = () => {};
	onError: (error: unknown) => void = () => {};
	beforeWrite: <T>(work: () => Promise<T>) => Promise<T> = (work) => work();

	constructor(
		readonly index: MobileBookIndex,
		private readonly bridge: IosNativeBridge,
		private readonly settings: MobileSettingsStore,
		private readonly usage: MobileUsageStore,
		private readonly request: typeof ask = ask,
	) {}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const done = this.last.then(work);
		this.last = done.catch(() => undefined);
		return done;
	}

	private async write(chapter: string, file: BuoyFile): Promise<void> {
		await this.beforeWrite(async () => {
			const full = joinPath(this.index.root, buoyPath(validateBookPath(chapter)));
			await this.bridge.fsMkdir(dirnamePath(full), true);
			await this.bridge.fsWriteFileAtomic(full, { utf8: serializeBuoyFile({ ...file, chapter }) });
		});
	}

	private async load(chapter: string, currentText?: string): Promise<LoadedBuoy> {
		const raw = await readBridgeAuxiliaryOptional(this.bridge, this.index.root, buoyPath(validateBookPath(chapter)), this.index.inICloud);
		if (raw === undefined) {
			return { status: 'missing' };
		}
		const inspection = inspectBuoyFile(raw);
		if (inspection.status === 'invalid') {
			return { status: 'corrupt' };
		}
		if (!inspection.complete) {
			if (!inspection.hasOpen) {
				return { status: 'corrupt', file: parseBuoyFile(raw) };
			}
			const text = currentText ?? (await this.index.readText(chapter));
			return {
				status: 'corrupt',
				file: parseBuoyFile(raw, (state) => markAt(text, bodyLength(text), state, 'assistant', new Date())),
			};
		}
		if (!inspection.hasOpen) {
			return { status: 'ok', file: parseBuoyFile(raw)! };
		}
		const text = currentText ?? (await this.index.readText(chapter));
		const file = parseBuoyFile(raw, (state) => markAt(text, bodyLength(text), state, 'assistant', new Date()))!;
		await this.write(chapter, file);
		return { status: 'ok', file };
	}

	async read(chapter: string, text?: string): Promise<MobileChapterPosition> {
		const [graph, loaded] = await Promise.all([this.index.outline(), this.serial(() => this.load(chapter, text))]);
		const file = loaded.status === 'missing' ? undefined : loaded.file;
		const last = file?.marks.at(-1);
		const position = last && resolve(graph, last.state);
		const unreadable = graph.unreadable.filter((p) => last?.state.nodes.some((node) => node.id === p || node.id.startsWith(`${p}#`)));
		return { chapter, graph, file, buoyStatus: loaded.status, position, lost: last !== undefined && position === undefined, unreadable };
	}

	async status(chapter: string, text?: string): Promise<BuoyStatus> {
		const at = await this.read(chapter, text);
		return { chapter, state: at.position ? stateOf(at.position) : at.file?.marks.at(-1)?.state, lost: at.lost, unreadable: at.unreadable };
	}

	async prepare(chapter: string, text: string): Promise<MobileChapterPosition> {
		const at = await this.read(chapter, text);
		if (at.buoyStatus === 'corrupt' || at.file?.marks.length || !at.graph.leaves.length || bodyLength(text) >= 200) {
			return at;
		}
		const before = this.index.library.previousChapters(chapter, 1)[0];
		const previousLoaded = before === undefined ? undefined : await this.serial(() => this.load(before));
		const previous = previousLoaded && previousLoaded.status !== 'missing' ? previousLoaded.file?.marks.at(-1)?.state : undefined;
		const position = initialPosition(at.graph, previous, this.index.library.companionOf('outline', chapter));
		return position ? this.place(at, position, 'init', text) : at;
	}

	private async place(at: MobileChapterPosition, position: Position, by: MarkSource, text: string): Promise<MobileChapterPosition> {
		const file = await this.serial(async () => {
			const loaded = await this.load(at.chapter);
			if (loaded.status === 'corrupt') {
				if (by === 'manual') {
					throw new Error(zh.buoyCorrupt(buoyPath(validateBookPath(at.chapter))));
				}
				return undefined;
			}
			if (by === 'init' && loaded.status === 'ok' && loaded.file.marks.length > 0) {
				return loaded.file;
			}
			const now = loaded.status === 'ok' ? loaded.file : { version: BUOY_VERSION, chapter: at.chapter, marks: [] };
			now.marks.push(markAt(text, bodyLength(text), stateOf(position), by, new Date()));
			await this.write(at.chapter, now);
			return now;
		});
		if (!file) {
			return at;
		}
		this.onChanged();
		const current = resolve(at.graph, file.marks.at(-1)!.state);
		return { ...at, file, buoyStatus: 'ok', position: current, lost: current === undefined };
	}

	update(at: MobileChapterPosition, text: string): void {
		const every = this.settings.get()['position.updateChars'];
		const chars = bodyLength(text);
		if (this.disposed || every <= 0 || this.running.has(at.chapter) || !at.graph.leaves.length || at.buoyStatus === 'corrupt') {
			return;
		}
		let job: Promise<unknown>;
		if (!at.position) {
			if (at.unreadable.length || chars < 200 || chars < (this.searchAgainAt.get(at.chapter) ?? 0)) {
				return;
			}
			job = this.search(at, text).then((found) => {
				if (found === false) {
					this.searchAgainAt.set(at.chapter, chars + every);
				}
			});
		} else if (chars - at.file!.marks.at(-1)!.chars >= every) {
			job = this.judge(at, text);
		} else {
			return;
		}
		this.running.set(at.chapter, job);
		void job.catch(this.onError).finally(() => this.running.delete(at.chapter));
	}

	private async askModel(prompt: PromptText, manual = false): Promise<string | undefined> {
		await this.usage.load();
		const settings = this.settings.get();
		const model = this.settings.model();
		const key = await resolveMobileProviderKey(this.bridge, model.provider);
		if (
			this.disposed ||
			(model.keyRequired && !key.hasKey) ||
			(!manual && (!settings.enabled || this.usage.overLimit(settings['usage.dailyLimitUsd'])))
		) {
			return;
		}
		const controller = new AbortController();
		this.controllers.add(controller);
		const answer = await this.request(
			{
				...model,
				apiKey: key.apiKey,
				system: prompt.system,
				user: [{ text: prompt.user, cache: false }],
				maxTokens: ANSWER_TOKENS,
				transport: createBridgeHttpTransport(this.bridge, model.provider),
			},
			controller.signal,
		);
		if (answer.usage) {
			const rates = ratesFor(model.model, new Date(), model.pricing, this.settings.prices());
			await this.usage.add(
				usageKey(model.provider, model.model, 'position'),
				answer.usage,
				rates ? costOf(answer.usage, rates) : undefined,
			);
		}
		this.controllers.delete(controller);
		if (controller.signal.aborted) {
			return;
		}
		if (answer.error !== undefined) {
			this.onError(answer.error);
			return;
		}
		return answer.text;
	}

	private async commitAnswer(
		at: MobileChapterPosition,
		position: Position,
		by: MarkSource,
		text: string,
		manual = false,
	): Promise<boolean> {
		const changed = await this.serial(async () => {
			const loaded = await this.load(at.chapter);
			if (loaded.status === 'corrupt') {
				if (manual) {
					throw new Error(zh.buoyCorrupt(buoyPath(validateBookPath(at.chapter))));
				}
				return false;
			}
			const now = loaded.status === 'ok' ? loaded.file : undefined;
			if (
				this.disposed ||
				(await this.index.outline()) !== at.graph ||
				(now && serializeBuoyFile(now)) !== (at.file && serializeBuoyFile(at.file))
			) {
				return false;
			}
			const file = now ?? { version: BUOY_VERSION, chapter: at.chapter, marks: [] };
			file.marks.push(markAt(text, bodyLength(text), stateOf(position), by, new Date()));
			await this.write(at.chapter, file);
			return true;
		});
		if (changed) {
			this.onChanged();
		}
		return changed;
	}

	private async judge(at: MobileChapterPosition, text: string): Promise<void> {
		const position = at.position!;
		const lists = choices(at.graph, position);
		const start = frontmatterLength(text);
		const from = Math.max(start, locate(text, at.file!.marks.at(-1)!) - JUDGE_LEAD_CHARS, text.length - JUDGE_TEXT_CHARS);
		const answer = await this.askModel(judgePrompt(position, lists, text.slice(from), from > start));
		if (answer !== undefined) {
			await this.commitAnswer(at, choose(position, readJudgement(answer, lists)), 'auto', text);
		}
	}

	private async search(at: MobileChapterPosition, text: string, manual = false): Promise<boolean | undefined> {
		const start = frontmatterLength(text);
		const from = Math.max(start, text.length - RELOCATE_TEXT_CHARS);
		const answer = await this.askModel(relocatePrompt(at.graph, stem(at.chapter), text.slice(from), from > start), manual);
		if (answer === undefined) {
			return;
		}
		const leaf = readRelocation(answer, at.graph);
		return leaf ? this.commitAnswer(at, inNode(leaf), 'relocate', text, manual) : false;
	}

	async act(chapter: string, action: BuoyAction, nodeId?: string): Promise<void> {
		const normalized = validateBookPath(chapter);
		if (!this.index.library.isChapter(chapter)) {
			throw new Error(zh.buoyNoChapter);
		}
		const at = await this.read(chapter);
		if (at.buoyStatus === 'corrupt') {
			throw new Error(zh.buoyCorrupt(buoyPath(normalized)));
		}
		const text = await this.index.readText(chapter);
		if (at.unreadable.length && ['forward', 'back', 'relocate'].includes(action)) {
			throw new Error(zh.buoyUnreadable(at.unreadable));
		}
		if (!at.graph.leaves.length) {
			throw new Error(zh.buoyEmpty);
		}
		if (action === 'relocate') {
			if (!text.slice(frontmatterLength(text)).trim()) {
				throw new Error(zh.buoyNoText);
			}
			const job = this.search(at, text, true);
			this.manual.add(job);
			let found: boolean | undefined;
			try {
				found = await job;
			} finally {
				this.manual.delete(job);
			}
			if (!found) {
				throw new Error(zh.buoyNotLocated);
			}
			return;
		}
		let position: Position | undefined;
		if (action === 'forward' || action === 'back') {
			if (!at.position) {
				throw new Error(zh.buoyUnset);
			}
			position = step(at.graph, at.position, action);
			if (!position) {
				throw new Error(action === 'forward' ? zh.buoyLast : zh.buoyFirst);
			}
		} else if (action === 'dropSecond') {
			if (at.position && at.position.kind !== 'in') {
				position = inNode(at.position.nodes[0]);
			}
		} else {
			const node = at.graph.nodes.get(nodeId!);
			if (!node) {
				throw new Error(zh.buoyMissing);
			}
			position = action === 'in' ? inNode(node) : action === 'bridge' ? bridgeTo(at.position, node) : parallelWith(at.position, node);
		}
		if (position) {
			await this.place(at, position, 'manual', text);
		}
	}

	cancel(): void {
		this.controllers.forEach((controller) => controller.abort());
	}

	async drain(): Promise<void> {
		await Promise.all([...this.running.values(), ...this.manual]);
		await this.last;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.cancel();
		await Promise.allSettled([...this.running.values(), ...this.manual]);
		await this.last;
	}
}
