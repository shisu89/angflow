import { describe, it, expect, vi } from 'vitest';
import { UpdateQueue, type QueueItem } from './update-queue';

describe('UpdateQueue', () => {
  it('flushes N synchronous pushes in one microtask run', async () => {
    const run = vi.fn();
    const queue = new UpdateQueue<number>(run);
    const updater = (items: number[]) => [...items, 3];

    queue.push([1]);
    queue.push([1, 2]);
    queue.push(updater);

    expect(run).not.toHaveBeenCalled();
    await Promise.resolve();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([[1], [1, 2], updater]);
  });

  it('flush() runs synchronously and the later microtask is a no-op', async () => {
    const run = vi.fn();
    const queue = new UpdateQueue<number>(run);

    queue.push([1]);
    queue.flush();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([[1]]);

    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('flush() on an empty queue does not call run', () => {
    const run = vi.fn();
    const queue = new UpdateQueue<number>(run);

    queue.flush();

    expect(run).not.toHaveBeenCalled();
  });

  it('a push from inside run is flushed in the next microtask and is not lost (deviation: React drops it)', async () => {
    const batches: QueueItem<number>[][] = [];
    const queue: UpdateQueue<number> = new UpdateQueue<number>((items) => {
      batches.push(items);
      if (batches.length === 1) queue.push([99]);
    });

    queue.push([1]);
    await Promise.resolve();

    expect(batches).toEqual([[[1]]]);

    await Promise.resolve();
    expect(batches).toEqual([[[1]], [[99]]]);
  });

  it('clear() drops pending items', async () => {
    const run = vi.fn();
    const queue = new UpdateQueue<number>(run);

    queue.push([1]);
    queue.push([2]);
    queue.clear();
    await Promise.resolve();

    expect(run).not.toHaveBeenCalled();

    queue.push([3]);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([[3]]);
  });
});
