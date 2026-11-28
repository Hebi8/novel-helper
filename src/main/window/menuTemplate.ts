import { dirname } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { channels, type ListedBook, type MenuCommand } from '../../shared/api';
import { zh } from '../../shared/strings';
import type { MainContext } from '../context';

export type MenuContext = Pick<
	MainContext,
	| 'isMainWindowLocked'
	| 'isFocusedBookSavingToICloud'
	| 'isFocusedBookTrashing'
	| 'hasFocusedBook'
	| 'bookTabs'
	| 'recentBooks'
	| 'canSaveFocusedBookToICloud'
	| 'sendCommand'
	| 'openSettings'
	| 'closeTab'
	| 'cycleTab'
	| 'selectTab'
	| 'settings'
	| 'completion'
	| 'broadcast'
>;

export interface MenuHandlers {
	open(): void | Promise<void>;
	openRoot(root: string): void | Promise<void>;
	quit(): void;
	openLogs(): void;
	showHelp(): void;
}

function tailSegments(pathText: string, depth: number): string {
	const parts = pathText.split(/[\\/]+/).filter(Boolean);
	return parts.slice(-depth).join('/') || pathText;
}

export function formatRecentBookLabels(items: readonly ListedBook[]): string[] {
	const groups = new Map<string, number[]>();
	items.forEach((item, index) => {
		const list = groups.get(item.name) ?? [];
		list.push(index);
		groups.set(item.name, list);
	});
	const labels = items.map((item) => item.name);
	for (const [name, indices] of groups) {
		if (indices.length < 2) {
			continue;
		}
		const parents = indices.map((index) => dirname(items[index].root));
		const distinctParents = new Set(parents).size === indices.length;
		const source = distinctParents ? parents : indices.map((index) => items[index].root);
		const maxDepth = Math.max(...source.map((pathText) => pathText.split(/[\\/]+/).filter(Boolean).length), 1);
		let depth = 1;
		while (depth < maxDepth && new Set(source.map((pathText) => tailSegments(pathText, depth))).size < indices.length) {
			depth++;
		}
		indices.forEach((index, pos) => {
			labels[index] = `${name} — ${tailSegments(source[pos], depth)}`;
		});
	}
	return labels;
}

export function buildMenuTemplate(ctx: MenuContext, handlers: MenuHandlers): MenuItemConstructorOptions[] {
	const saving = ctx.isMainWindowLocked() || ctx.isFocusedBookSavingToICloud() || ctx.isFocusedBookTrashing();
	const hasBook = ctx.hasFocusedBook();
	const bookTabs = ctx.bookTabs();
	const recent = ctx.recentBooks();
	const recentLabels = formatRecentBookLabels(recent);
	const action = (label: string, command: MenuCommand, accelerator?: string): MenuItemConstructorOptions => ({
		label,
		accelerator,
		enabled: hasBook && !saving,
		click: () => ctx.sendCommand(command),
	});

	return [
		{
			label: zh.app,
			submenu: [
				{ label: zh.about, role: 'about' },
				{ type: 'separator' },
				{ label: zh.settings, accelerator: 'Cmd+,', click: () => ctx.openSettings() },
				{ type: 'separator' },
				{ label: zh.quit, click: () => handlers.quit(), accelerator: 'Cmd+Q' },
			],
		},
		{
			label: zh.file,
			submenu: [
				{ label: zh.open, accelerator: 'Cmd+O', enabled: !saving, click: () => void handlers.open() },
				{
					label: zh.recent,
					enabled: !saving,
					submenu: recent.map((item, index) => ({
						label: recentLabels[index],
						enabled: !saving,
						click: () => {
							void handlers.openRoot(item.root);
						},
					})),
				},
				...(ctx.canSaveFocusedBookToICloud() ? [action(zh.saveToICloud, 'saveToICloud')] : []),
				action(zh.renameBook, 'renameBook'),
				{ type: 'separator' },
				action(zh.newChapter, 'newChapter', 'Cmd+N'),
				action(zh.quickOpen, 'quickOpen', 'Cmd+P'),
				{
					label: zh.closeBookTab,
					accelerator: 'Cmd+W',
					enabled: !saving,
					click: () => {
						void ctx.closeTab();
					},
				},
				action(zh.closeEditorTab, 'closeTab'),
				action(zh.previousTab, 'previousTab', 'Cmd+Shift+['),
				action(zh.nextTab, 'nextTab', 'Cmd+Shift+]'),
			],
		},
		{
			label: zh.edit,
			submenu: [
				{ label: zh.undo, role: 'undo', enabled: !saving },
				{ label: zh.redo, role: 'redo', enabled: !saving },
				{ type: 'separator' },
				{ label: zh.cut, role: 'cut', enabled: !saving },
				{ label: zh.copy, role: 'copy' },
				{ label: zh.paste, role: 'paste', enabled: !saving },
				{ label: zh.selectAll, role: 'selectAll' },
				action(zh.find, 'find', 'Cmd+F'),
				action(zh.searchBook, 'searchBook', 'Cmd+Shift+F'),
			],
		},
		{
			label: zh.view,
			submenu: [
				action(zh.split, 'split', 'Cmd+\\'),
				action(zh.focus, 'focus', 'Ctrl+Cmd+F'),
				action(zh.left, 'left:toggle', 'Cmd+0'),
				action(zh.right, 'right:toggle', 'Alt+Cmd+0'),
				action(zh.chapters, 'left:0'),
				action(zh.outline, 'left:1'),
				action(zh.lore, 'left:2'),
				action(zh.readOutline, 'right:0', 'Alt+Cmd+1'),
				action(zh.readLore, 'right:1', 'Alt+Cmd+2'),
				action(zh.assistant, 'right:2', 'Alt+Cmd+3'),
			],
		},
		{
			label: zh.continuation,
			submenu: [
				{
					label: zh.toggle,
					click: () => {
						ctx.settings.set('enabled', !ctx.settings.get().enabled);
						ctx.completion.settingsChanged();
						ctx.broadcast(channels.settingsChanged, ctx.settings.get());
					},
				},
				action(zh.ask, 'manual', 'Alt+\\'),
				action(zh.report, 'report'),
				{
					label: zh.usageReport,
					enabled: !saving,
					click: () => ctx.sendCommand('usageReport'),
				},
			],
		},
		{
			label: zh.window,
			submenu: [
				{ label: zh.minimize, role: 'minimize' },
				{ label: zh.zoom, role: 'zoom' },
				...(bookTabs.length
					? ([
							{ type: 'separator' },
							{
								label: zh.previousBookTab,
								accelerator: 'Ctrl+Shift+Tab',
								enabled: !saving && bookTabs.length > 1,
								click: () => ctx.cycleTab(-1),
							},
							{
								label: zh.nextBookTab,
								accelerator: 'Ctrl+Tab',
								enabled: !saving && bookTabs.length > 1,
								click: () => ctx.cycleTab(1),
							},
							{ type: 'separator' },
							...bookTabs.map((tab, index) => ({
								label: tab.title,
								type: 'checkbox' as const,
								checked: tab.active,
								enabled: !saving,
								accelerator: index < 9 ? `Cmd+${index + 1}` : undefined,
								click: () => ctx.selectTab(tab.id),
							})),
						] satisfies MenuItemConstructorOptions[])
					: []),
			],
		},
		{
			label: zh.assistant,
			submenu: [
				action(zh.assistantFocus, 'assistant:focus', 'Cmd+L'),
				action(zh.assistantStop, 'assistant:stop', 'Cmd+.'),
				action(zh.assistantHistory, 'assistant:history'),
			],
		},
		{
			label: zh.help,
			submenu: [
				{
					label: zh.openLogs,
					click: () => handlers.openLogs(),
				},
				{
					label: zh.helpTitle,
					click: () => handlers.showHelp(),
				},
			],
		},
	];
}
