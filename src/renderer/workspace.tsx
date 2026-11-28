import { createContext, useContext } from 'react';
import type { Book, SessionState, OpenOptions, ReferenceData, BuoyStatus, ReportKind, Settings } from '../shared/api';
import type { DiffView } from './assistant/DiffOverlay';
import type { RevertMode } from './snapshots/SnapshotOverlays';
import type { LoreFieldEdit } from './left/LorePanel';
export interface EditorSnapshot {
	path: string;
	text: string;
	anchor: number;
	head: number;
}
/** Panels share the writing workspace without owning or duplicating its editor. */
export interface Workspace {
	structure(action: import('../shared/structure').StructureAction, path?: string): void;
	renameBook(): void;
	trash(target: import('../shared/structure').TrashTarget): void;
	searchBook(): void;
	book?: Book;
	settings: Settings;
	session: SessionState;
	current(): EditorSnapshot | undefined;
	subscribeCursor(listener: () => void): () => void;
	subscribeDocs(listener: () => void): () => void;
	open(path: string, options?: OpenOptions): Promise<void>;
	openConflict(path: string): void;
	openSnapshots(): void;
	openDiff(diff: DiffView): void;
	openSnapshotDiff(record: number, path: string): void;
	askRevert(record: number, mode: RevertMode): void;
	openLoreCreate(initialType: string): void;
	openLoreEdit(edit: LoreFieldEdit): void;
	reverting: boolean;
	reference: ReferenceData;
	buoy?: BuoyStatus;
	chapter?: string;
	split(): void;
	focusEditor(): void;
	find(): void;
	quickOpen(): void;
	report(kind: ReportKind): Promise<void>;
	showOutline(): void;
	saveAll(): Promise<boolean>;
	fail(message: string): void;
}
export const WorkspaceContext = createContext<Workspace | undefined>(undefined);
export function useWorkspace(): Workspace {
	return useContext(WorkspaceContext)!;
}
