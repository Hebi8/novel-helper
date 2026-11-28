import type { SnapshotRecord } from '../../core/snapshot';
import type { Blocked } from '../../storage/snapshotStore';
import { zh } from '../../shared/strings';
import { Changes } from '../assistant/Changes';
import { Overlay } from '../assistant/Overlay';

export type RevertMode = 'turn' | 'undo' | 'timed';

export function SnapshotHistoryOverlay({
	records,
	busy,
	close,
	onDiff,
	onRevert,
}: {
	records: SnapshotRecord[];
	busy: boolean;
	close(): void;
	onDiff(record: number, path: string): void;
	onRevert(record: number, mode: RevertMode): void;
}) {
	return (
		<Overlay title={zh.assistantSnapshots} close={close}>
			<div className="assistant-history">
				{records.length ? (
					records.map((record) => {
						const mode: RevertMode =
							record.kind === 'revert' ? 'undo' : record.kind === 'timed' || record.kind === 'conflict' ? 'timed' : 'turn';
						return (
							<article className="assistant-turn" key={record.id}>
								<strong>
									{record.kind === 'timed'
										? `${zh.snapshotTimed} · ${(record.changes ?? []).length} ${zh.assistantFiles}`
										: record.kind === 'conflict'
											? `${zh.snapshotConflict} · ${record.title}`
											: `#${record.id} · ${record.kind === 'revert' ? zh.assistantUndoRevert : record.title}`}
								</strong>
								<time>{new Date(record.time).toLocaleString('zh-CN')}</time>
								<Changes changes={record.changes ?? []} record={record.id} diff={onDiff} />
								<button disabled={busy} onClick={() => onRevert(record.id, mode)}>
									{mode === 'undo' ? zh.assistantUndoRevert : mode === 'timed' ? zh.snapshotRevert : zh.assistantRevert}
								</button>
							</article>
						);
					})
				) : (
					<p>{zh.assistantNoSnapshots}</p>
				)}
			</div>
		</Overlay>
	);
}

export function SnapshotRevertConfirmOverlay({
	mode,
	busy,
	close,
	confirm,
}: {
	mode: RevertMode;
	busy: boolean;
	close(): void;
	confirm(): void;
}) {
	return (
		<Overlay
			title={mode === 'undo' ? zh.assistantUndoRevert : mode === 'timed' ? zh.snapshotRevert : zh.assistantRevert}
			close={() => {
				if (!busy) {
					close();
				}
			}}
		>
			<div className="assistant-confirm">
				<p>{mode === 'timed' ? zh.snapshotRevertConfirm : zh.assistantRevertConfirm}</p>
				<div className="assistant-actions">
					<button disabled={busy} onClick={close}>
						{zh.cancel}
					</button>
					<button disabled={busy} onClick={confirm}>
						{zh.assistantConfirmRevert}
					</button>
				</div>
			</div>
		</Overlay>
	);
}

export function SnapshotBlockedOverlay({ files, close }: { files: Blocked[]; close(): void }) {
	return (
		<Overlay title={zh.assistantBlocked} close={close}>
			<div className="assistant-confirm">
				<p>{zh.assistantBlockedDetail}</p>
				<ul>
					{files.map((file) => (
						<li key={file.path}>
							{file.path}：{zh.assistantBlockReasons[file.why]}
						</li>
					))}
				</ul>
			</div>
		</Overlay>
	);
}
