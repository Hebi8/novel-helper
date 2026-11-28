import { channels } from '../../shared/api';
import { ipcMain, shell } from 'electron';
import type { MainContext } from '../context';
import type { NamesLanguage } from '../../core/story';
import type { StructureAction, StructureInput, TrashPreview, TrashTarget } from '../../shared/structure';
import { initialization, initialize } from './initialize';
import { structureSuggestion, createStructure } from './structure';
import { renamePlan, renameBook } from './rename';
import { executeTrash, trashPlan } from './trash';
export function registerScaffold(ctx: MainContext): void {
	ipcMain.handle(
		channels.structurePlan,
		async (_event, root: string, language: NamesLanguage) => (await initialization(root, language, ctx.settings.get())).items,
	);
	ipcMain.handle(channels.structureInitialize, async (event, root: string, language: NamesLanguage, selected: string[]) => {
		if (ctx.isMainWindowLocked()) {
			return { kind: 'cancelled' };
		}
		await initialize(root, language, selected, ctx.settings.get());
		return ctx.open(root, event.sender);
	});
	ipcMain.handle(channels.structureSuggest, (event, action: StructureAction, path?: string) =>
		structureSuggestion(ctx.bookFor(event)!, action, path),
	);
	ipcMain.handle(channels.structureCreate, async (event, input: StructureInput) => {
		if (input.action !== 'rename') {
			const book = ctx.bookFor(event)!;
			return ctx.snapshots.write(book.root, async () => ({ path: await createStructure(book, input) }));
		}
		return ctx.runExclusiveBookOp(
			event.sender.id,
			'renaming',
			async (book) => {
				const plan = await renamePlan(book, input.path!, input.name);
				if (!plan.length) {
					return { renames: [] };
				}
				return book.exclusive(() => renameBook(book, plan));
			},
			{ shouldSchedule: (result) => result.renames.length > 0 },
		);
	});
	ipcMain.handle(channels.structureTrashPlan, (event, target: TrashTarget) => trashPlan(ctx.bookFor(event)!, target));
	ipcMain.handle(channels.structureTrash, (event, plan: TrashPreview) =>
		ctx.runExclusiveBookOp(
			event.sender.id,
			'trashing',
			(book) => book.exclusive(() => executeTrash(book, plan, (fullPath) => shell.trashItem(fullPath))),
			{ shouldSchedule: (result) => result.trashed.length > 0 },
		),
	);
}
