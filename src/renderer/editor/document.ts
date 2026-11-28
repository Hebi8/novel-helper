import { countWords } from '../../core/text';
import { errorMessage } from '../../shared/errors';
import type { AppAPI, DiskFile } from '../../shared/api';
/** One open document owns its save queue, including writes completed after switching tabs. */
export class DocumentModel {
	text: string;
	base: string;
	conflict?: string;
	conflictMissing = false;
	error?: string;
	private cachedWords?: number;
	private cachedBaseWords?: number;
	private timer?: ReturnType<typeof setTimeout>;
	private diskRevision = 0;
	private composing = false;
	private compositionDone?: Promise<void>;
	private endComposition?: () => void;
	private readonly listeners = new Set<() => void>();
	version = 0;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};
	private publish(): void {
		this.version++;
		this.onChanged();
		this.listeners.forEach((listener) => listener());
	}
	compositionStart(): void {
		this.composing = true;
		clearTimeout(this.timer);
		this.compositionDone ??= new Promise((resolve) => {
			this.endComposition = resolve;
		});
	}
	compositionEnd(text: string): void {
		this.composing = false;
		this.edit(text);
		this.endComposition?.();
		this.compositionDone = undefined;
	}
	private saving: Promise<void> = Promise.resolve();
	onChanged: () => void = () => {};
	constructor(
		public path: string,
		text: string,
		private readonly api: AppAPI,
		readonly readOnly = false,
	) {
		this.text = this.base = text;
	}
	get words(): number {
		return (this.cachedWords ??= countWords(this.text));
	}
	get baseWords(): number {
		return (this.cachedBaseWords ??= countWords(this.base));
	}
	get dirty(): boolean {
		return this.text !== this.base;
	}
	get blocksClose(): boolean {
		return this.dirty || this.conflict !== undefined;
	}
	edit(text: string, words?: number): void {
		if (this.readOnly) {
			return;
		}
		this.text = text;
		this.cachedWords = words;
		clearTimeout(this.timer);
		if (!this.composing) {
			this.timer = setTimeout(() => {
				void this.save();
			}, 1000);
		}
		this.publish();
	}
	external(file: DiskFile): 'reload' | 'conflict' | 'close' {
		clearTimeout(this.timer);
		this.diskRevision++;
		if (file.error) {
			this.error = errorMessage(file.error);
			this.publish();
			return 'conflict';
		}
		this.error = undefined;
		if (file.missing) {
			if (this.dirty || this.composing || this.conflict !== undefined) {
				this.conflict = '';
				this.conflictMissing = true;
				this.publish();
				return 'conflict';
			}
			return 'close';
		}
		if (this.dirty || this.conflict !== undefined) {
			this.conflict = file.text;
			this.conflictMissing = false;
			this.publish();
			return 'conflict';
		}
		this.text = this.base = file.text;
		this.cachedWords = this.cachedBaseWords = undefined;
		this.publish();
		return 'reload';
	}
	save(force = false): Promise<void> {
		if (this.readOnly) {
			return Promise.resolve();
		}
		if (this.composing) {
			return this.compositionDone!.then(() => this.save(force));
		}
		clearTimeout(this.timer);
		this.saving = this.saving.then(async () => {
			if (this.composing) {
				await this.compositionDone;
			}
			if ((!this.dirty && !(force && this.conflict !== undefined)) || (this.conflict !== undefined && !force)) {
				return;
			}
			const text = this.text;
			const savedWords = this.cachedWords;
			const revision = this.diskRevision;
			try {
				const result = await this.api.book.save(this.path, text, this.base, force);
				if (result.saved) {
					this.base = text;
					this.cachedBaseWords = text === this.text && this.cachedWords !== undefined ? this.cachedWords : savedWords;
					if (revision === this.diskRevision) {
						this.conflict = undefined;
						this.conflictMissing = false;
					}
					this.error = undefined;
				} else {
					this.conflict = result.disk;
					this.conflictMissing = Boolean(result.missing);
				}
			} catch (error) {
				this.error = errorMessage(error);
			}
			this.publish();
		});
		return this.saving;
	}
	useDisk(): void {
		if (this.conflictMissing || this.conflict === undefined) {
			return;
		}
		this.text = this.base = this.conflict;
		this.cachedWords = this.cachedBaseWords = undefined;
		this.conflict = undefined;
		this.conflictMissing = false;
		this.publish();
	}
	dispose(): void {
		clearTimeout(this.timer);
	}
}
