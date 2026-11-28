import { app, ipcMain } from 'electron';
import { channels as c, type SnapshotRevertResult } from '../../shared/api';
import { assistantMessages as m } from '../../shared/strings';
import type { MainContext } from '../context';
import { refreshBookAfterAssistant } from '../reference/service';
import { notifyAssistantRevert } from './ipc';

export function registerSnapshots(ctx: MainContext): void {
	const userData = app.getPath('userData');
	ipcMain.handle(c.snapshotHistory, (event) => ctx.snapshots.history(ctx.bookFor(event)!.root));
	ipcMain.handle(c.snapshotDiff, (event, id: number, path: string) => ctx.snapshots.diff(ctx.bookFor(event)!.root, id, path));
	ipcMain.handle(c.snapshotRevert, async (event, id: number): Promise<SnapshotRevertResult> => {
		const book = ctx.bookFor(event)!;
		const outcome = await ctx.snapshots.revert(book.root, id);
		if (outcome.noop) {
			return {
				blocked: [],
				noop: true,
				message: outcome.target.kind === 'timed' || outcome.target.kind === 'conflict' ? m.noSnapshotRevert : m.noRevert,
			};
		}
		if (outcome.blocked.length) {
			return { blocked: outcome.blocked };
		}
		if (outcome.record?.changes?.length) {
			const paths = outcome.record.changes.map((change) => change.path);
			await refreshBookAfterAssistant(book, paths, () => ctx.broadcast(c.buoyChanged, book.root));
			await notifyAssistantRevert(userData, book, outcome.target, outcome.record);
		}
		return { blocked: [] };
	});
}
