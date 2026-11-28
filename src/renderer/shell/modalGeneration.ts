/** Tracks async modal open/diff requests so switching or closing a modal invalidates late replies. */
export class ModalGeneration {
	private current = 0;
	private pendingId?: number;

	get generation(): number {
		return this.current;
	}

	get pending(): boolean {
		return this.pendingId !== undefined;
	}

	invalidate(): number {
		this.pendingId = undefined;
		return ++this.current;
	}

	begin(): number | undefined {
		if (this.pendingId !== undefined) {
			return undefined;
		}
		const token = ++this.current;
		this.pendingId = token;
		return token;
	}

	isCurrent(token: number): boolean {
		return this.current === token;
	}

	finish(token: number): boolean {
		const active = this.current === token;
		if (this.pendingId === token) {
			this.pendingId = undefined;
		}
		return active;
	}
}
