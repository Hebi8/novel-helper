import { useDocument } from './useDocument';
import type { DocumentModel } from './document';
import { zh } from '../../shared/strings';
import { useWorkspace } from '../workspace';
export function ConflictBar({ document, reload, close }: { document?: DocumentModel; reload(): void; close(): void }) {
	useDocument(document);
	const workspace = useWorkspace();
	return (
		<>
			{document?.conflict !== undefined ? (
				<div className="notice" role="alert">
					<span>{document.conflictMissing ? zh.conflictDeleted : zh.conflict}</span>
					{!document.conflictMissing ? (
						<button
							onClick={() =>
								workspace.openDiff({
									path: document.path,
									before: document.text,
									after: document.conflict!,
									canOpen: false,
									beforeLabel: zh.assistantMine,
									afterLabel: zh.assistantDisk,
								})
							}
						>
							{zh.assistantDiff}
						</button>
					) : null}
					<button
						onClick={() => {
							void document.save(true);
						}}
					>
						{zh.keepMine}
					</button>
					{document.conflictMissing ? (
						<button onClick={close}>{zh.discardAndClose}</button>
					) : (
						<button
							onClick={() => {
								document.useDisk();
								reload();
							}}
						>
							{zh.useDisk}
						</button>
					)}
				</div>
			) : null}
			{document?.error ? (
				<div className="notice" role="alert">
					{document.error}
				</div>
			) : null}
		</>
	);
}
