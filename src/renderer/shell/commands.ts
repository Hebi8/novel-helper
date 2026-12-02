import type { MenuCommand } from '../../shared/api';
import type { useDocuments } from '../editor/useDocuments';
interface CommandTarget {
	renameBook(): void;
	saveToICloud(): void;
	newChapter(): void;
	searchBook(): void;
	focus(): void;
	focusAssistant(): void;
	stopAssistant(): void;
	openSnapshots(): void;
	documents: ReturnType<typeof useDocuments>;
	toggleLeft(): void;
	toggleRight(): void;
	left(section: number): void;
	right(section: number): void;
	quickOpen(): void;
}
export type CommandHandlers = Omit<Record<MenuCommand, () => void>, 'flush'> & {
	flush(flushId?: number): void;
};
export function commands(target: CommandTarget): CommandHandlers {
	const docs = target.documents;
	const active = () => docs.sessionRef.current.active;
	const editor = () => (active() ? docs.handles.current.get(active()!) : undefined);
	return {
		renameBook: target.renameBook,
		saveToICloud: target.saveToICloud,
		newChapter: target.newChapter,
		searchBook: target.searchBook,
		focus: target.focus,
		'assistant:focus': target.focusAssistant,
		'assistant:stop': target.stopAssistant,
		'assistant:history': target.openSnapshots,
		split: () => docs.toggleSplit(),
		quickOpen: target.quickOpen,
		report: () => {
			void docs.openReport('report');
		},
		usageReport: () => {
			void docs.openReport('usageReport');
		},
		closeTab: () => {
			if (active()) {
				docs.endComposition();
				void docs.close(active()!);
			} else {
				window.novel.window.close();
			}
		},
		previousTab: () => docs.moveTab(-1),
		nextTab: () => docs.moveTab(1),
		find: () => editor()?.find(),
		manual: () => {
			const current = editor();
			if (!current) {
				return;
			}
			if (!current.view.hasFocus) {
				current.view.focus();
			}
			current.ghost.send({ type: 'focus' });
			current.ghost.send({ type: 'manual' });
		},
		'left:toggle': target.toggleLeft,
		'right:toggle': target.toggleRight,
		'left:0': () => target.left(0),
		'left:1': () => target.left(1),
		'left:2': () => target.left(2),
		'right:0': () => target.right(0),
		'right:1': () => target.right(1),
		'right:2': () => target.right(2),
		blur: () => docs.blur(),
		flush: (flushId?: number) => {
			docs.endComposition();
			void docs.saveAll().then((saved) => {
				window.novel.window.flushed(saved, flushId);
			});
		},
	};
}
