import type { BookTabItem, TabBarState } from '../../shared/api';
import type { BookIndex } from '../book/indexer';

export interface TabBarEntry {
	id: number;
	index?: Pick<BookIndex, 'root' | 'title'>;
}

export function buildTabItems(tabs: readonly TabBarEntry[], activeId: number | undefined, welcomeTitle: string): BookTabItem[] {
	return tabs.map((tab) => ({
		id: tab.id,
		kind: tab.index ? 'book' : 'welcome',
		root: tab.index?.root,
		title: tab.index ? tab.index.title : welcomeTitle,
		active: tab.id === activeId,
	}));
}

export class TabBarTracker {
	private lastSignature = '';

	record(state: TabBarState): void {
		this.lastSignature = JSON.stringify(state);
	}

	changed(state: TabBarState): boolean {
		const next = JSON.stringify(state);
		if (next === this.lastSignature) {
			return false;
		}
		this.lastSignature = next;
		return true;
	}
}
