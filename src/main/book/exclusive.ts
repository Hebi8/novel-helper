import { zh } from '../../shared/strings';
import type { BookIndex } from './indexer';

export type BookLockKind = 'savingToICloud' | 'trashing' | 'renaming';

export interface BookOperationDeps {
	locks: Map<number, BookLockKind>;
	bookForSender(senderId: number): BookIndex | undefined;
	isBookBusy(root: string): boolean;
	isClosing(senderId: number): boolean;
	cancelCompletion(owner: string): void;
	closeBookCompletion(root: string): Promise<void>;
	drainCompletion(owner: string): Promise<void>;
	writeSnapshot<T>(root: string, work: () => Promise<T>, shouldSchedule?: (result: T) => boolean): Promise<T>;
	onLockChanged(): void;
}

export interface ExclusiveBookOpOptions<T, R = T> {
	shouldSchedule?: (result: T) => boolean;
	afterSnapshot?: (result: T, book: BookIndex) => Promise<R>;
}

function busyMessage(kind: BookLockKind): string {
	switch (kind) {
		case 'savingToICloud':
			return zh.saveToICloudBusy;
		case 'trashing':
			return zh.trashBusy;
		case 'renaming':
			return zh.renameBusy;
	}
}

export async function runExclusiveBookOperation<T, R = T>(
	deps: BookOperationDeps,
	senderId: number,
	kind: BookLockKind,
	work: (book: BookIndex) => Promise<T>,
	options?: ExclusiveBookOpOptions<T, R>,
): Promise<R> {
	const book = deps.bookForSender(senderId);
	if (!book) {
		throw new Error(zh.missingBook);
	}
	if (deps.locks.size > 0 || deps.isClosing(senderId)) {
		throw new Error(zh.bookOperationBusy);
	}
	deps.locks.set(senderId, kind);
	deps.onLockChanged();
	const busyError = busyMessage(kind);
	try {
		if (deps.isBookBusy(book.root)) {
			throw new Error(busyError);
		}
		deps.cancelCompletion(String(senderId));
		await deps.closeBookCompletion(book.root);
		await deps.drainCompletion(String(senderId));
		const result = await deps.writeSnapshot(
			book.root,
			async () => {
				if (deps.isBookBusy(book.root)) {
					throw new Error(busyError);
				}
				return work(book);
			},
			options?.shouldSchedule,
		);
		return options?.afterSnapshot ? await options.afterSnapshot(result, book) : (result as unknown as R);
	} finally {
		deps.locks.delete(senderId);
		deps.onLockChanged();
	}
}
