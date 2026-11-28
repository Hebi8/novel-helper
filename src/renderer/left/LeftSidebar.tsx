import type { Book } from '../../shared/api';
import { ChaptersPanel } from './ChaptersPanel';
import { OutlinePanel } from './OutlinePanel';
import { LorePanel } from './LorePanel';
import { zh } from '../../shared/strings';
export function LeftSidebar({
	book,
	renameBookRequest,
	selected,
	section,
	select,
	open,
	hidden,
}: {
	book: Book;
	renameBookRequest: number;
	selected?: string;
	section: number;
	select(i: number): void;
	open(path: string): void;
	hidden: boolean;
}) {
	return (
		<aside className="sidebar left" style={{ display: hidden ? 'none' : undefined }}>
			<nav className="segments" aria-label={zh.left}>
				{[zh.chapters, zh.outline, zh.lore].map((label, i) => (
					<button key={label} aria-pressed={section === i} onClick={() => select(i)}>
						{label}
					</button>
				))}
			</nav>
			<div className="sidebar-panel" hidden={section !== 0}>
				<ChaptersPanel tree={book.tree} bookName={book.name} renameBookRequest={renameBookRequest} selected={selected} open={open} />
			</div>
			<div className="sidebar-panel" hidden={section !== 1}>
				<OutlinePanel />
			</div>
			<div className="sidebar-panel" hidden={section !== 2}>
				<LorePanel />
			</div>
		</aside>
	);
}
