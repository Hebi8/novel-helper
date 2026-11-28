import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { link, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { bookPath } from '../book/paths';
import { zh } from '../../shared/strings';
export async function info(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}
export async function safePath(root: string, path: string): Promise<string> {
	bookPath(path);
	let current = root;
	for (const part of path.split('/').filter(Boolean)) {
		current = join(current, part);
		if ((await info(current))?.isSymbolicLink()) {
			throw new Error(zh.renameLink);
		}
	}
	return current;
}
export async function createFile(root: string, path: string, content: string): Promise<void> {
	const full = await safePath(root, path);
	await mkdir(dirname(full), { recursive: true });
	const temporary = `${full}.${randomUUID()}.tmp`;
	let fallback = false;
	try {
		await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
		try {
			await link(temporary, full);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOTSUP' || code === 'EPERM') {
				fallback = true;
			} else {
				throw error;
			}
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
	if (fallback) {
		try {
			await writeFile(full, content, { encoding: 'utf8', flag: 'wx' });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				await rm(full, { force: true }).catch(() => {});
			}
			throw error;
		}
	}
}
