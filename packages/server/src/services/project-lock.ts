import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Lightweight per-project re-entrant async mutex that serializes concurrent
 * read-modify-write operations on the same projectId while permitting full
 * parallelism across different projects and safe re-entry within the same
 * async execution context.
 */
export class ProjectLockManager {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly heldLocks = new AsyncLocalStorage<Set<string>>();

  public async runExclusive<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
    const currentHeld = this.heldLocks.getStore();
    if (currentHeld?.has(projectId)) {
      return await fn();
    }

    const previous = this.queues.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.queues.set(projectId, tail);

    await previous;
    const nextHeld = new Set(currentHeld ?? []);
    nextHeld.add(projectId);
    try {
      return await this.heldLocks.run(nextHeld, () => fn());
    } finally {
      release();
      if (this.queues.get(projectId) === tail) {
        this.queues.delete(projectId);
      }
    }
  }
}
