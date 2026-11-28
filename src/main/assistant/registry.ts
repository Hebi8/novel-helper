import { realpathSync } from 'node:fs';
import type { AssistantService } from './service';

function keyOf(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return root;
	}
}

/** Coordinates per-book assistant hydration, reverts, and close/reopen handoffs. */
export class AssistantRegistry {
	private readonly live = new Map<string, Promise<AssistantService>>();
	private readonly closing = new Map<string, Promise<void>>();
	private readonly started = new Map<string, AssistantService>();
	private readonly opening = new Map<string, { promise: Promise<AssistantService>; cancelled: boolean }>();
	private readonly reverting = new Map<string, Promise<void>>();

	private bindLive(key: string, opening: Promise<AssistantService>): Promise<AssistantService> {
		this.live.set(key, opening);
		void opening.then(
			(service) => {
				if (this.live.get(key) === opening) {
					this.started.set(key, service);
				}
			},
			() => {
				if (this.live.get(key) === opening) {
					this.live.delete(key);
				}
			},
		);
		return opening;
	}

	get(root: string, create: () => Promise<AssistantService>): Promise<AssistantService> {
		const key = keyOf(root);
		const live = this.live.get(key);
		if (live && !this.closing.has(key)) {
			return live;
		}
		const queued = this.opening.get(key);
		if (queued) {
			return queued.promise;
		}
		if (!this.reverting.has(key) && !live) {
			const opening = (this.closing.get(key) ?? Promise.resolve()).then(create);
			return this.bindLive(key, opening);
		}
		const entry = { cancelled: false, promise: undefined as unknown as Promise<AssistantService> };
		const promise = (async () => {
			while (this.reverting.has(key) || this.closing.has(key)) {
				await Promise.all([this.reverting.get(key), this.closing.get(key)]);
				if (entry.cancelled) {
					break;
				}
			}
			if (this.opening.get(key) === entry) {
				this.opening.delete(key);
			}
			if (entry.cancelled) {
				throw new Error('Assistant closed');
			}
			const existing = this.live.get(key);
			if (existing) {
				return existing;
			}
			return this.bindLive(key, create());
		})();
		entry.promise = promise;
		this.opening.set(key, entry);
		return promise;
	}

	runRevert<T>(root: string, work: () => Promise<T>): Promise<T> {
		const key = keyOf(root);
		const priorRevert = this.reverting.get(key);
		const priorClose = this.closing.get(key);
		const run = (async () => {
			await priorRevert;
			await priorClose;
			return work();
		})();
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		this.reverting.set(key, settled);
		void settled.finally(() => {
			if (this.reverting.get(key) === settled) {
				this.reverting.delete(key);
			}
		});
		return run;
	}

	close(root: string): Promise<void> {
		const key = keyOf(root);
		const queued = this.opening.get(key);
		if (queued) {
			queued.cancelled = true;
			this.opening.delete(key);
		}
		const activeRevert = this.reverting.get(key);
		if (activeRevert) {
			const priorClose = this.closing.get(key);
			const pending = (async () => {
				await priorClose;
				await activeRevert;
				const service = this.live.get(key);
				this.live.delete(key);
				this.started.delete(key);
				if (service) {
					const instance = await service.catch(() => undefined);
					await instance?.dispose();
				}
			})().finally(() => {
				if (this.closing.get(key) === pending) {
					this.closing.delete(key);
				}
			});
			this.closing.set(key, pending);
			return pending;
		}
		const service = this.live.get(key);
		this.live.delete(key);
		this.started.delete(key);
		if (!service) {
			return this.closing.get(key) ?? Promise.resolve();
		}
		const pending = service
			.then(
				(instance) => instance.dispose(),
				() => undefined,
			)
			.finally(() => {
				if (this.closing.get(key) === pending) {
					this.closing.delete(key);
				}
			});
		this.closing.set(key, pending);
		return pending;
	}

	existing(root: string): Promise<AssistantService> | undefined {
		return this.live.get(keyOf(root));
	}

	/** Answers at once: a snapshot queued by the old window must not wait for the reopened one, which itself waits for the old window to close. */
	busy(root: string): boolean {
		return this.started.get(keyOf(root))?.state().busy ?? false;
	}

	async each(visit: (service: AssistantService) => void): Promise<void> {
		for (const pending of this.live.values()) {
			const service = await pending.catch(() => undefined);
			if (service) {
				visit(service);
			}
		}
	}

	async closeAll(): Promise<void> {
		for (const entry of this.opening.values()) {
			entry.cancelled = true;
		}
		this.opening.clear();
		await Promise.all([...[...this.live.keys()].map((key) => this.close(key)), ...this.closing.values(), ...this.reverting.values()]);
	}
}
