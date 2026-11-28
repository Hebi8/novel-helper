import { app, BrowserWindow, dialog, Menu, shell } from 'electron';
import { zh } from '../../shared/strings';
import type { MainContext } from '../context';
import { buildMenuTemplate } from './menuTemplate';

export function installMenu(ctx: MainContext): void {
	const openRoot = async (root: string) => {
		if (ctx.isMainWindowLocked()) {
			return;
		}
		const target = ctx.activeSender();
		const result = await ctx.open(root, target);
		if (result.kind !== 'opened' && result.kind !== 'cancelled') {
			ctx.sendOpenResult(result, target);
		}
	};
	const open = async () => {
		if (ctx.isMainWindowLocked()) {
			return;
		}
		const parent = ctx.mainWindow();
		const { filePaths } = parent
			? await dialog.showOpenDialog(parent, { properties: ['openDirectory', 'createDirectory'] })
			: await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
		if (filePaths[0] && !ctx.isMainWindowLocked()) {
			await openRoot(filePaths[0]);
		}
	};
	const template = buildMenuTemplate(ctx, {
		open,
		openRoot,
		quit: () => app.quit(),
		openLogs: () => {
			const logs = app.getPath('logs');
			shell.showItemInFolder(logs);
		},
		showHelp: () => {
			const parent = BrowserWindow.getFocusedWindow() ?? ctx.mainWindow();
			if (parent) {
				void dialog.showMessageBox(parent, { title: zh.app, message: zh.app, detail: zh.helpText });
			} else {
				void dialog.showMessageBox({ title: zh.app, message: zh.app, detail: zh.helpText });
			}
		},
	});
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
