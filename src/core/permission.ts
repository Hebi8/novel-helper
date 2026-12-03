// Which of the agent's requests go through without asking the writer.
// The writer allowed changes anywhere in the story, every turn being kept as
// a snapshot that can be gone back to; so reading, searching and changing
// files inside the story folder is let through, and everything else (running
// commands, the network, paths outside) is asked about.

import { SNAPSHOT_DIR } from './snapshot';

/** The extension's folder in a story folder. */
const OWN_FOLDER = '.novel-helper';
/** Root-level workspace instruction files that local coding agents auto-load. */
const AGENT_INSTRUCTION_FILES = new Set(['gemini.md', 'agents.md', 'claude.md']);

export function isAgentInstructionFile(relParts: readonly string[]): boolean {
	return relParts.length === 1 && AGENT_INSTRUCTION_FILES.has(relParts[0].toLowerCase());
}

function splitAbsolute(input: string): { root: string; parts: string[] } | undefined {
	const isWindows = /^[A-Za-z]:[\\/]/.test(input) || /^\\\\/.test(input);
	const normalized = isWindows ? input.replace(/\\/g, '/') : input;
	const drive = isWindows ? /^[A-Za-z]:\//.exec(normalized) : null;
	const unc = isWindows && !drive ? /^\/\/[^/]+\/[^/]+(?:\/|$)/.exec(normalized) : null;
	let root: string;
	let rest: string;
	if (drive) {
		root = drive[0].toLowerCase();
		rest = normalized.slice(drive[0].length);
	} else if (unc) {
		root = unc[0].replace(/\/?$/, '/').toLowerCase();
		rest = normalized.slice(unc[0].length);
	} else if (!isWindows && normalized.startsWith('/')) {
		root = '/';
		rest = normalized.slice(1);
	} else {
		return undefined;
	}
	const parts: string[] = [];
	for (const segment of rest.split('/')) {
		if (!segment || segment === '.') {
			continue;
		}
		if (segment === '..') {
			parts.pop();
		} else {
			parts.push(segment);
		}
	}
	return { root, parts };
}

/**
 * Where a file is, seen from the story folder:
 * - `inside`: in it, and in no folder whose name starts with a dot. The extension's own folder counts as well, the
 *   snapshots aside: where the chapters are on the outline, the templates and the story's marker are part of the
 *   story, and snapshots hold them like the rest.
 * - `hidden`: in it, but below a dot folder (`.git`, `.vscode`, an agent's own settings), or among the snapshots.
 *   Those hold what tools run or go by, and what going back relies on, so changing them is asked about.
 * - `unkept`: in it, but nothing a snapshot holds (a folder, a file that is not text or is very large): a change
 *   there could not be gone back from, so it is asked about too. `locate` does not tell; see acp/places.ts.
 * - `outside`: not in the story folder.
 */
export type Where = 'inside' | 'hidden' | 'unkept' | 'outside';

/** Both paths absolute, with links already resolved by the caller. */
export function locate(story: string, file: string): Exclude<Where, 'unkept'> {
	const base = splitAbsolute(story);
	const target = splitAbsolute(file);
	if (!base || !target || base.root !== target.root || target.parts.length <= base.parts.length) {
		return 'outside';
	}
	for (let i = 0; i < base.parts.length; i++) {
		if (base.parts[i] !== target.parts[i]) {
			return 'outside';
		}
	}
	const relParts = target.parts.slice(base.parts.length);
	if (isAgentInstructionFile(relParts)) {
		return 'hidden';
	}
	const folders = relParts.slice(0, -1);
	const own = folders[0] === OWN_FOLDER && folders.slice(0, 2).join('/') !== SNAPSHOT_DIR;
	return folders.slice(own ? 1 : 0).some((folder) => folder.startsWith('.')) ? 'hidden' : 'inside';
}

/** What a tool call is to be judged by; a subset of ACP's tool call. */
export interface ToolCallLike {
	kind?: string | null;
	locations?: Array<{ path: string }> | null;
	content?: Array<{ type: string; path?: string }> | null;
}

/** The files a tool call is about: its locations, and the files of the diffs it shows. */
export function pathsOf(toolCall: ToolCallLike): string[] {
	const paths = [
		...(toolCall.locations ?? []).map((location) => location.path),
		...(toolCall.content ?? []).flatMap((content) => (content.type === 'diff' && content.path ? [content.path] : [])),
	];
	return [...new Set(paths)];
}

/**
 * Whether a tool call of this kind on files in these places goes through
 * (`allow`) or the writer is asked (`ask`). A call that names no file is
 * asked about: there is nothing to tell where it reaches.
 */
export function decide(kind: string | null | undefined, places: readonly Where[]): 'allow' | 'ask' {
	if (places.length === 0) {
		return 'ask';
	}
	if (kind === 'read' || kind === 'search') {
		return places.every((place) => place !== 'outside') ? 'allow' : 'ask';
	}
	if (kind === 'edit' || kind === 'delete' || kind === 'move') {
		return places.every((place) => place === 'inside') ? 'allow' : 'ask';
	}
	return 'ask';
}

/** The option that lets a request through this once: the agent keeps asking, and each request is judged by its own files. */
export function allowOnce(options: ReadonlyArray<{ optionId: string; kind: string }>): string | undefined {
	return options.find((option) => option.kind === 'allow_once')?.optionId;
}
