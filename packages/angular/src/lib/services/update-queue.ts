/**
 * A queued write: the next array, or an updater that receives the result of the
 * items queued before it. Ported from React Flow
 * (`packages/react/src/components/BatchProvider/types.ts`).
 *
 * @internal
 */
export type QueueItem<T> = T[] | ((items: T[]) => T[]);

/**
 * @internal React BatchProvider's queue, flushed on a microtask (Angular has no pre-paint layout effect).
 *
 * Ported from React Flow (`packages/react/src/components/BatchProvider/useQueue.ts:14-62`).
 * Every synchronous `push` in one tick is coalesced into a single `run`.
 */
export class UpdateQueue<T> {
  private items: QueueItem<T>[] = [];
  private scheduled = false;

  constructor(private readonly run: (items: QueueItem<T>[]) => void) {}

  push(item: QueueItem<T>): void {
    this.items.push(item);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  /** Runs synchronously. The array is swapped before `run`, so a push from inside `run` is queued, not dropped (React drops it). */
  flush(): void {
    this.scheduled = false;
    const items = this.items;
    this.items = [];
    if (items.length) this.run(items);
  }

  /** Drops pending items (store destroy / reset). */
  clear(): void {
    this.items = [];
  }
}
