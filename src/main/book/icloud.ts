import { realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, stat } from 'node:fs/promises';
import { basename, join, normalize } from 'node:path';
import { isUnderICloudRoot } from '../../core/conflict';
import { comparePaths } from '../../core/naturalSort';
import { skipsFolder } from '../../core/snapshot';
import { errorMessage } from '../../shared/errors';
import { zh } from '../../shared/strings';
import { info } from '../scaffold/disk';
import { currentICloudRoot } from './files';

export const ICLOUD_DRIVE_FOLDER = 'com~apple~CloudDocs';
export const ICLOUD_BOOKS_FOLDER = 'hebi8L';
export const ICLOUD_UBIQUITY_FOLDER = 'iCloud~io~github~hebi8~novelhelper';
export const ICLOUD_UBIQUITY_DOCUMENTS = 'Documents';

function isDirectorySync(dir: string): boolean {
	try {
		return statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

async function isDirectory(dir: string): Promise<boolean> {
	try {
		return (await stat(dir)).isDirectory();
	} catch {
		return false;
	}
}

export function icloudDriveRoot(icloudRoot = currentICloudRoot()): string {
	return join(icloudRoot, ICLOUD_DRIVE_FOLDER);
}

export function icloudUbiquityContainerRoot(icloudRoot = currentICloudRoot()): string {
	return join(icloudRoot, ICLOUD_UBIQUITY_FOLDER);
}

export function icloudUbiquityBooksRoot(icloudRoot = currentICloudRoot()): string {
	return join(icloudUbiquityContainerRoot(icloudRoot), ICLOUD_UBIQUITY_DOCUMENTS);
}

export function icloudBooksRoot(icloudRoot = currentICloudRoot()): string {
	if (isDirectorySync(icloudUbiquityContainerRoot(icloudRoot))) {
		return icloudUbiquityBooksRoot(icloudRoot);
	}
	return join(icloudDriveRoot(icloudRoot), ICLOUD_BOOKS_FOLDER);
}

export function isBookInTargetICloud(bookRoot: string, icloudRoot = currentICloudRoot()): boolean {
	try {
		return isUnderICloudRoot(realpathSync(bookRoot), realpathSync(icloudBooksRoot(icloudRoot)));
	} catch {
		return false;
	}
}

export function isICloudDriveAvailableSync(icloudRoot = currentICloudRoot()): boolean {
	return isDirectorySync(icloudUbiquityContainerRoot(icloudRoot)) || isDirectorySync(icloudDriveRoot(icloudRoot));
}

export async function isICloudDriveAvailable(icloudRoot = currentICloudRoot()): Promise<boolean> {
	return (await isDirectory(icloudUbiquityContainerRoot(icloudRoot))) || (await isDirectory(icloudDriveRoot(icloudRoot)));
}

async function readBookFolders(booksDir: string): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(booksDir, { withFileTypes: true });
	} catch (error) {
		if (['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
			return [];
		}
		throw error;
	}
	return entries
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.endsWith('.partial'))
		.map((entry) => join(booksDir, entry.name));
}

export async function listICloudBooks(icloudRoot = currentICloudRoot()): Promise<string[]> {
	const [hasUbiquity, hasDrive] = await Promise.all([
		isDirectory(icloudUbiquityContainerRoot(icloudRoot)),
		isDirectory(icloudDriveRoot(icloudRoot)),
	]);
	if (!hasUbiquity && !hasDrive) {
		return [];
	}
	const roots: string[] = [];
	if (hasUbiquity) {
		roots.push(icloudUbiquityBooksRoot(icloudRoot));
	}
	if (hasDrive) {
		roots.push(join(icloudDriveRoot(icloudRoot), ICLOUD_BOOKS_FOLDER));
	}
	const candidates = (await Promise.all(roots.map((booksDir) => readBookFolders(booksDir)))).flat();
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const fullPath of candidates) {
		const canonical = await realpath(fullPath).catch(() => normalize(fullPath));
		if (seen.has(canonical)) {
			continue;
		}
		seen.add(canonical);
		unique.push(fullPath);
	}
	return unique.sort((a, b) => comparePaths(basename(a), basename(b)) || comparePaths(a, b));
}

interface WatchTarget {
	parent: string;
	childName: string;
	booksDir: string;
}

export function watchICloudBooks(icloudRoot: string, onChange: (books: string[]) => void): () => void {
	const targets: WatchTarget[] = [
		{
			parent: icloudUbiquityContainerRoot(icloudRoot),
			childName: ICLOUD_UBIQUITY_DOCUMENTS,
			booksDir: icloudUbiquityBooksRoot(icloudRoot),
		},
		{
			parent: icloudDriveRoot(icloudRoot),
			childName: ICLOUD_BOOKS_FOLDER,
			booksDir: join(icloudDriveRoot(icloudRoot), ICLOUD_BOOKS_FOLDER),
		},
	];
	const activeTargets: Array<WatchTarget & { realParent: string }> = [];
	for (const target of targets) {
		try {
			const realParent = realpathSync(target.parent);
			if (statSync(realParent).isDirectory()) {
				activeTargets.push({ ...target, realParent });
			}
		} catch {
			// Skip absent container root.
		}
	}
	if (!activeTargets.length) {
		return () => {};
	}

	const parentWatchers: FSWatcher[] = [];
	const bookWatchers = new Map<string, { watcher: FSWatcher; ino: number }>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let previous: string | undefined;

	const syncBooksWatcher = (booksDir: string) => {
		if (closed) {
			return;
		}
		let ino: number | undefined;
		let realBooks: string | undefined;
		try {
			realBooks = realpathSync(booksDir);
			const stats = statSync(realBooks);
			if (stats.isDirectory()) {
				ino = stats.ino;
			}
		} catch {
			ino = undefined;
		}
		const existing = bookWatchers.get(booksDir);
		if (ino === undefined || !realBooks) {
			existing?.watcher.close();
			bookWatchers.delete(booksDir);
			return;
		}
		if (existing && existing.ino === ino) {
			return;
		}
		existing?.watcher.close();
		const watcher = watch(realBooks, () => schedule());
		watcher.on('error', () => {
			watcher.close();
			if (bookWatchers.get(booksDir)?.watcher === watcher) {
				bookWatchers.delete(booksDir);
			}
		});
		bookWatchers.set(booksDir, { watcher, ino });
	};

	const syncAll = () => {
		for (const target of activeTargets) {
			syncBooksWatcher(target.booksDir);
		}
	};

	const schedule = () => {
		if (closed) {
			return;
		}
		clearTimeout(timer);
		timer = setTimeout(() => {
			syncAll();
			void listICloudBooks(icloudRoot).then(
				(books) => {
					if (closed) {
						return;
					}
					const serialized = JSON.stringify(books);
					if (serialized !== previous) {
						previous = serialized;
						onChange(books);
					}
				},
				() => {},
			);
		}, 50);
	};

	for (const target of activeTargets) {
		const parentWatcher = watch(target.realParent, (_event, filename) => {
			const name = filename?.toString();
			if (!name || name === target.childName) {
				syncBooksWatcher(target.booksDir);
				schedule();
			}
		});
		parentWatcher.on('error', () => {
			parentWatcher.close();
		});
		parentWatchers.push(parentWatcher);
	}
	syncAll();
	const initTimer = setTimeout(() => {
		syncAll();
		schedule();
	}, 100);

	return () => {
		closed = true;
		clearTimeout(timer);
		clearTimeout(initTimer);
		for (const watcher of parentWatchers) {
			watcher.close();
		}
		for (const entry of bookWatchers.values()) {
			entry.watcher.close();
		}
		bookWatchers.clear();
	};
}

interface SourceFileStat {
	path: string;
	size: bigint;
	mtimeNs: bigint;
}

interface SourceTreeScan {
	dirs: string[];
	files: SourceFileStat[];
}

interface CopiedTreeScan {
	dirs: string[];
	files: string[];
}

async function scanSourceTree(root: string): Promise<SourceTreeScan> {
	const dirs: string[] = [];
	const files: SourceFileStat[] = [];
	async function visit(relative: string): Promise<void> {
		const dir = relative ? join(root, relative) : root;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT' && relative) {
				return;
			}
			throw error;
		}
		for (const entry of entries) {
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (skipsFolder(child)) {
				continue;
			}
			if (entry.isSymbolicLink()) {
				throw new Error(zh.renameLink);
			}
			let stats;
			try {
				stats = await lstat(join(dir, entry.name), { bigint: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					continue;
				}
				throw error;
			}
			if (stats.isSymbolicLink()) {
				throw new Error(zh.renameLink);
			}
			if (stats.isDirectory()) {
				dirs.push(child);
				await visit(child);
			} else if (stats.isFile()) {
				files.push({ path: child, size: stats.size, mtimeNs: stats.mtimeNs });
			}
		}
	}
	await visit('');
	return {
		dirs: dirs.sort(comparePaths),
		files: files.sort((a, b) => comparePaths(a.path, b.path)),
	};
}

async function scanCopiedTree(root: string): Promise<CopiedTreeScan> {
	const dirs: string[] = [];
	const files: string[] = [];
	async function visit(relative: string): Promise<void> {
		const dir = relative ? join(root, relative) : root;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) {
				throw new Error(zh.renameLink);
			}
			if (entry.isDirectory()) {
				dirs.push(child);
				await visit(child);
			} else if (entry.isFile()) {
				files.push(child);
			}
		}
	}
	await visit('');
	return {
		dirs: dirs.sort(comparePaths),
		files: files.sort(comparePaths),
	};
}

async function sameBytes(first: string, second: string): Promise<boolean> {
	const [handleA, handleB] = await Promise.all([open(first, 'r'), open(second, 'r')]);
	try {
		const [statA, statB] = await Promise.all([handleA.stat(), handleB.stat()]);
		if (statA.size !== statB.size) {
			return false;
		}
		const bufA = Buffer.allocUnsafe(65536);
		const bufB = Buffer.allocUnsafe(65536);
		let offset = 0;
		while (offset < statA.size) {
			const [readA, readB] = await Promise.all([handleA.read(bufA, 0, bufA.length, offset), handleB.read(bufB, 0, bufB.length, offset)]);
			if (readA.bytesRead !== readB.bytesRead || readA.bytesRead === 0) {
				return false;
			}
			if (!bufA.subarray(0, readA.bytesRead).equals(bufB.subarray(0, readB.bytesRead))) {
				return false;
			}
			offset += readA.bytesRead;
		}
		return true;
	} finally {
		await Promise.all([handleA.close(), handleB.close()]);
	}
}

function sameList(first: readonly string[], second: readonly string[]): boolean {
	return first.length === second.length && first.every((item, index) => item === second[index]);
}

function sameSourceFiles(before: readonly SourceFileStat[], after: readonly SourceFileStat[]): boolean {
	return (
		before.length === after.length &&
		before.every(
			(item, index) => item.path === after[index].path && item.size === after[index].size && item.mtimeNs === after[index].mtimeNs,
		)
	);
}

export async function copyBookToICloud(
	sourceRoot: string,
	options: {
		icloudRoot?: string;
		trashItem(fullPath: string): Promise<void>;
		copyOne?(src: string, dst: string): Promise<void>;
	},
): Promise<string> {
	const icloudRoot = options.icloudRoot ?? currentICloudRoot();
	if (isBookInTargetICloud(sourceRoot, icloudRoot)) {
		throw new Error(zh.saveToICloudAlready);
	}
	if (!(await isICloudDriveAvailable(icloudRoot))) {
		throw new Error(zh.icloudUnavailable);
	}
	const booksDir = icloudBooksRoot(icloudRoot);
	const bookName = basename(sourceRoot);
	const targetDir = join(booksDir, bookName);
	if (await info(targetDir)) {
		throw new Error(zh.saveToICloudExists);
	}
	await mkdir(booksDir, { recursive: true });
	const partialDir = join(booksDir, `${bookName}.partial`);
	await mkdir(partialDir);
	const copyOne = options.copyOne ?? copyFile;
	try {
		const planned = await scanSourceTree(sourceRoot);
		for (const dir of planned.dirs) {
			await mkdir(join(partialDir, dir), { recursive: true });
		}
		for (const file of planned.files) {
			try {
				await copyOne(join(sourceRoot, file.path), join(partialDir, file.path));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					throw new Error(zh.saveToICloudChanged);
				}
				throw error;
			}
		}
		const copiedNow = await scanCopiedTree(partialDir);
		const plannedPaths = planned.files.map((file) => file.path);
		if (!sameList(planned.dirs, copiedNow.dirs) || !sameList(plannedPaths, copiedNow.files)) {
			throw new Error(zh.saveToICloudVerifyFailed);
		}
		for (const file of copiedNow.files) {
			let matched: boolean;
			try {
				matched = await sameBytes(join(sourceRoot, file), join(partialDir, file));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					throw new Error(zh.saveToICloudChanged);
				}
				throw error;
			}
			if (!matched) {
				const current = await scanSourceTree(sourceRoot);
				throw new Error(
					sameList(planned.dirs, current.dirs) && sameSourceFiles(planned.files, current.files)
						? zh.saveToICloudVerifyFailed
						: zh.saveToICloudChanged,
				);
			}
		}
		const sourceAfter = await scanSourceTree(sourceRoot);
		if (!sameList(planned.dirs, sourceAfter.dirs) || !sameSourceFiles(planned.files, sourceAfter.files)) {
			throw new Error(zh.saveToICloudChanged);
		}
		try {
			await mkdir(targetDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
				throw new Error(zh.saveToICloudExists);
			}
			throw error;
		}
		await rename(partialDir, targetDir);
		return targetDir;
	} catch (error) {
		try {
			await options.trashItem(partialDir);
		} catch (cleanupError) {
			throw new Error(zh.saveToICloudCleanupFailed(errorMessage(error), partialDir, errorMessage(cleanupError)));
		}
		throw error;
	}
}
