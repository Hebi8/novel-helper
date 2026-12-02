import type { LoreEntry } from '../../core/library';
import { groupOf } from '../../core/loreGroups';
import { headChars } from '../../core/text';
import { zh } from '../../shared/strings';
export function LoreCard({
	entry,
	full = false,
	open,
	openBeside,
}: {
	entry: LoreEntry;
	full?: boolean;
	open(): void;
	openBeside?(): void;
}) {
	const cut = headChars(entry.summary ?? entry.body, 300);
	return (
		<article className="lore-card">
			<h3>{entry.name}</h3>
			<div className="lore-meta">
				{groupOf(entry)} · {entry.always ? zh.always : zh.notAlways}
			</div>
			{entry.aliases.length ? (
				<p>
					{zh.aliases}：{entry.aliases.join('、')}
				</p>
			) : null}
			{entry.error ? <p role="alert">{entry.error}</p> : null}
			{full ? (
				<>
					{entry.summary ? <p>{entry.summary}</p> : null}
					<div className="reference-text">{entry.body}</div>
				</>
			) : (
				<p className="reference-text">
					{cut.text}
					{cut.truncated ? '…' : ''}
				</p>
			)}
			{openBeside && !full ? (
				<div className="lore-card-actions">
					<button type="button" onClick={open}>
						{zh.openEntry}
					</button>
					<button type="button" onClick={openBeside}>
						{zh.openBeside}
					</button>
				</div>
			) : (
				<button type="button" onClick={open}>
					{full ? zh.openMiddle : zh.openEntry}
				</button>
			)}
		</article>
	);
}
