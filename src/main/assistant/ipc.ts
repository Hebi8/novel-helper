import { app, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MainContext } from '../context';
import type { BookIndex } from '../book/indexer';
import { channels as c } from '../../shared/api';
import type { EditorContext } from '../../core/assistantBrief';
import type { SnapshotRecord } from '../../core/snapshot';
import { AssistantService, defaultSnapshotLookup, recordRevertToDisk, shouldRecordRevert, type SnapshotRecordLookup } from './service';
import { bookNames } from '../book/names';
import { prepareAgentEnvironment } from './environment';
import { assistantTurnEnded } from './events';
import { AssistantRegistry } from './registry';

const services = new AssistantRegistry();
export function isAssistantBusy(root: string): boolean {
	return services.busy(root);
}
export function notifyAssistantSettingsChanged(): void {
	void services.each((service) => service.refreshOptions());
}
export function runAssistantRevert<T>(root: string, work: () => Promise<T>): Promise<T> {
	return services.runRevert(root, work);
}
export async function notifyAssistantRevert(
	userData: string,
	book: BookIndex,
	target: SnapshotRecord,
	record: SnapshotRecord,
	lookup: SnapshotRecordLookup = defaultSnapshotLookup(userData, book.root),
): Promise<void> {
	const existing = services.existing(book.root);
	if (existing) {
		const assistant = await existing.catch(() => undefined);
		if (assistant) {
			if (await shouldRecordRevert(assistant.hasConversation(), target, lookup)) {
				await assistant.recordRevert(target, record);
			}
			return;
		}
	}
	await recordRevertToDisk(userData, book.root, target, record, bookNames(book).language, lookup);
}
export function registerAssistant(ctx: MainContext): void {
	const userData = app.getPath('userData');
	const closingBooks = new Set<Promise<void>>();
	void prepareAgentEnvironment().catch((error: Error) =>
		appendFileSync(join(app.getPath('logs'), 'assistant-startup.log'), `${error.message}\n`),
	);
	const service = (event: IpcMainInvokeEvent): Promise<AssistantService> => {
		const book = ctx.bookFor(event)!;
		return services.get(book.root, async () => {
			const assistant = new AssistantService({
				root: book.root,
				userData,
				settings: () => ctx.settings.get(),
				store: ctx.snapshots.store(book.root),
				usage: ctx.completion.usage,
				beforeTurn: (work) => ctx.snapshots.beforeWrite(book.root, work),
				isReverting: () => ctx.snapshots.isReverting(book.root),
				assistantOptions: (agent) => ctx.settings.assistantOptions(agent),
				selectAssistantOption: (agent, id, value, options) => ctx.settings.setAssistantSelection(agent, id, value, options),
				syncAssistantOptions: (agent, options) => ctx.settings.syncAssistantOptions(agent, options),
				names: async () => bookNames(book),
			});
			await assistant.load();
			assistant.onChanged((state) => {
				if (!event.sender.isDestroyed()) {
					event.sender.send(c.assistantChanged, state);
				}
			});
			assistant.onTurnEnded((changes) => assistantTurnEnded({ root: book.root, changes }));
			return assistant;
		});
	};
	ctx.onBookClosed((root) => {
		const settled = (async () => {
			const busy = services.busy(root);
			await services.close(root);
			return busy;
		})();
		const task = ctx.snapshots
			.close(root, undefined, settled)
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => {
				closingBooks.delete(task);
			});
		closingBooks.add(task);
		return task;
	});
	let drained = false;
	app.on('will-quit', (event) => {
		if (drained) {
			return;
		}
		event.preventDefault();
		void (async () => {
			await Promise.all([...closingBooks, services.closeAll()]);
			await ctx.snapshots.drain();
		})().finally(() => {
			drained = true;
			// With nothing left to close this settles while the first quit is still unwinding, and a quit requested then is dropped.
			setImmediate(() => app.quit());
		});
	});
	ipcMain.handle(c.assistantState, async (event) => (await service(event)).state());
	ipcMain.handle(c.assistantProbe, async (event) => {
		const probed = await (await service(event)).probe();
		if (probed) {
			notifyAssistantSettingsChanged();
		}
		return probed;
	});
	ipcMain.handle(c.assistantSend, async (event, text: string, context?: Partial<EditorContext>) =>
		(await service(event)).send(text, context),
	);
	ipcMain.handle(c.assistantSetOption, async (event, id: string, value: string) => {
		const changed = await (await service(event)).setOption(id, value);
		if (changed) {
			notifyAssistantSettingsChanged();
		}
		return changed;
	});
	ipcMain.handle(c.assistantStop, async (event) => (await service(event)).stop());
	ipcMain.handle(c.assistantNewSession, async (event) => (await service(event)).newSession());
	ipcMain.handle(c.assistantAnswer, async (event, id: string, allow: boolean) => (await service(event)).answer(id, allow));
	ipcMain.handle(c.assistantLink, async (_event, href: string) => {
		if (/^(https?:\/\/|mailto:)/i.test(href)) {
			await shell.openExternal(href);
		}
	});
}
