import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NodeChangeset, EdgeChangeset, type NodeChange, type EdgeChange } from '@angflow/system';
import { FlowStore } from './flow-store.service';
import type { Node, Edge } from '../types';

// React reference cases: upstream-gaps.md G1/G2 (d), against a bare FlowStore.
// The queues port React's BatchProvider (components/BatchProvider/index.tsx:28-92).

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, ...overrides };
}

function makeEdge(id: string, source: string, target: string, overrides: Partial<Edge> = {}): Edge {
  return { id, source, target, ...overrides };
}

describe('FlowStore batch queues', () => {
  let store: FlowStore;
  let nodeSets: NodeChangeset<Node>[];
  let edgeSets: EdgeChangeset<Edge>[];

  beforeEach(() => {
    store = new FlowStore();
    nodeSets = [];
    edgeSets = [];
    store.onNodesChange = (cs) => nodeSets.push(cs);
    store.onEdgesChange = (cs) => edgeSets.push(cs);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('nodeQueue', () => {
    it('controlled: emits the diff once on the microtask and leaves nodes() unchanged', async () => {
      const a = makeNode('a');
      const b = makeNode('b');
      store.setNodes([a, b]);
      const before = store.nodes();

      const a2 = { ...a, data: { label: 'a2' } };
      const c = makeNode('c');
      store.nodeQueue.push([a2, c]);

      expect(nodeSets).toHaveLength(0);
      expect(store.nodes()).toBe(before);

      await Promise.resolve();

      expect(nodeSets).toHaveLength(1);
      // A changeset lists its add changes first.
      expect(nodeSets[0].toArray()).toEqual([
        { id: 'c', type: 'add', item: c },
        { id: 'a', type: 'replace', item: a2 },
        { id: 'b', type: 'remove' },
      ]);
      expect(store.nodes()).toBe(before);
    });

    it('uncontrolled: after the flush nodes() is the queued array itself', async () => {
      const a = makeNode('a');
      store.setDefaultNodesAndEdges([a], []);

      const next = [a, makeNode('b')];
      store.nodeQueue.push(next);
      await Promise.resolve();

      expect(store.nodes()).toBe(next);
      expect(nodeSets).toHaveLength(1);
      expect(nodeSets[0].toArray()).toEqual([{ id: 'b', type: 'add', item: next[1] }]);
    });

    it('two pushes in one tick give one changeset against the pre-tick state; an updater receives the previous queued result', async () => {
      const a = makeNode('a');
      store.setDefaultNodesAndEdges([a], []);

      const b = makeNode('b');
      const x = makeNode('x');
      const first = [a, b];
      let received: Node[] | undefined;
      store.nodeQueue.push(first);
      store.nodeQueue.push((prev) => {
        received = prev;
        return [...prev, x];
      });
      await Promise.resolve();

      expect(received).toBe(first);
      expect(nodeSets).toHaveLength(1);
      expect(nodeSets[0].toArray()).toEqual([
        { id: 'b', type: 'add', item: b },
        { id: 'x', type: 'add', item: x },
      ]);
      expect(store.nodes().map((n) => n.id)).toEqual(['a', 'b', 'x']);
    });

    it('a reorder-only push emits nothing', async () => {
      const a = makeNode('a');
      const b = makeNode('b');
      store.setNodes([a, b]);

      store.nodeQueue.push([b, a]);
      await Promise.resolve();

      expect(nodeSets).toHaveLength(0);
    });

    it('node middleware sees and can filter the diff, while the uncontrolled store still equals next', async () => {
      const a = makeNode('a');
      store.setDefaultNodesAndEdges([a], []);
      const seen: NodeChange<Node>[][] = [];
      store.nodesChangeMiddleware.set('drop-adds', (changes) => {
        seen.push(changes);
        return changes.filter((c) => c.type !== 'add');
      });

      const a2 = { ...a, data: { label: 'a2' } };
      const b = makeNode('b');
      const next = [a2, b];
      store.nodeQueue.push(next);
      await Promise.resolve();

      expect(seen).toHaveLength(1);
      expect(seen[0]).toEqual([
        { id: 'a', type: 'replace', item: a2 },
        { id: 'b', type: 'add', item: b },
      ]);
      expect(nodeSets).toHaveLength(1);
      expect(nodeSets[0].toArray()).toEqual([{ id: 'a', type: 'replace', item: a2 }]);
      // React applies `next`, not the middleware output.
      expect(store.nodes()).toBe(next);
    });

    it('a middleware that filters everything suppresses the emit', async () => {
      const a = makeNode('a');
      store.setNodes([a]);
      store.nodesChangeMiddleware.set('drop-all', () => []);

      store.nodeQueue.push([a, makeNode('b')]);
      await Promise.resolve();

      expect(nodeSets).toHaveLength(0);
    });

    it('with no changes and a queued fitView, schedules one rAF setNodes(nodes())', async () => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frames.push(cb);
        return frames.length;
      });
      const a = makeNode('a');
      store.setNodes([a]);
      store.fitViewQueued.set(true);
      const setNodes = vi.spyOn(store, 'setNodes');

      store.nodeQueue.push([a]);
      await Promise.resolve();

      expect(nodeSets).toHaveLength(0);
      expect(frames).toHaveLength(1);
      expect(setNodes).not.toHaveBeenCalled();

      frames[0](0);

      expect(setNodes).toHaveBeenCalledTimes(1);
      expect(setNodes).toHaveBeenCalledWith(store.nodes());
    });

    it('the rAF fallback skips setNodes when the fit was drained meanwhile', async () => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frames.push(cb);
        return frames.length;
      });
      const a = makeNode('a');
      store.setNodes([a]);
      store.fitViewQueued.set(true);
      const setNodes = vi.spyOn(store, 'setNodes');

      store.nodeQueue.push([a]);
      await Promise.resolve();
      store.fitViewQueued.set(false);
      frames[0](0);

      expect(setNodes).not.toHaveBeenCalled();
    });

    it('the rAF fallback does nothing after the store is destroyed', async () => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frames.push(cb);
        return frames.length;
      });
      const a = makeNode('a');
      store.setNodes([a]);
      store.fitViewQueued.set(true);
      const setNodes = vi.spyOn(store, 'setNodes');

      store.nodeQueue.push([a]);
      await Promise.resolve();
      store.ngOnDestroy();
      frames[0](0);

      expect(setNodes).not.toHaveBeenCalled();
    });

    it('schedules no rAF when there are changes or no fit is queued', async () => {
      const raf = vi.fn();
      vi.stubGlobal('requestAnimationFrame', raf);
      const a = makeNode('a');
      store.setNodes([a]);

      store.nodeQueue.push([a]);
      await Promise.resolve();
      store.fitViewQueued.set(true);
      store.nodeQueue.push([a, makeNode('b')]);
      await Promise.resolve();

      expect(raf).not.toHaveBeenCalled();
      expect(nodeSets).toHaveLength(1);
    });
  });

  describe('edgeQueue', () => {
    it('controlled with an unchanged array emits an empty EdgeChangeset (React quirk)', async () => {
      const e1 = makeEdge('e1', 'a', 'b');
      store.setEdges([e1]);
      const before = store.edges();

      store.edgeQueue.push([e1]);
      await Promise.resolve();

      expect(edgeSets).toHaveLength(1);
      expect(edgeSets[0]).toBeInstanceOf(EdgeChangeset);
      expect(edgeSets[0].toArray()).toEqual([]);
      expect(store.edges()).toBe(before);
    });

    it('controlled emits the diff and leaves edges() unchanged', async () => {
      const e1 = makeEdge('e1', 'a', 'b');
      store.setEdges([e1]);
      const before = store.edges();

      const e2 = makeEdge('e2', 'b', 'c');
      store.edgeQueue.push((prev) => [...prev, e2]);

      expect(edgeSets).toHaveLength(0);
      await Promise.resolve();

      expect(edgeSets).toHaveLength(1);
      expect(edgeSets[0].toArray()).toEqual([{ id: 'e2', type: 'add', item: e2 }]);
      expect(store.edges()).toBe(before);
    });

    it('controlled with no onEdgesChange emits nothing and keeps edges()', async () => {
      store.onEdgesChange = null;
      const e1 = makeEdge('e1', 'a', 'b');
      store.setEdges([e1]);
      const before = store.edges();
      const middleware = vi.fn((c: EdgeChange<Edge>[]) => c);
      store.edgesChangeMiddleware.set('spy', middleware);

      store.edgeQueue.push([]);
      await Promise.resolve();

      expect(middleware).not.toHaveBeenCalled();
      expect(store.edges()).toBe(before);
    });

    it('uncontrolled applies next, emits nothing, and does not call the edge middleware', async () => {
      store.setDefaultNodesAndEdges([], [makeEdge('e1', 'a', 'b')]);
      const middleware = vi.fn((c: EdgeChange<Edge>[]) => c);
      store.edgesChangeMiddleware.set('spy', middleware);

      const next = [makeEdge('e2', 'b', 'c')];
      store.edgeQueue.push(next);
      await Promise.resolve();

      expect(store.edges()).toBe(next);
      expect(edgeSets).toHaveLength(0);
      expect(middleware).not.toHaveBeenCalled();
    });

    it('edge middleware filters the controlled edge diff (deviation: React never calls it)', async () => {
      const e1 = makeEdge('e1', 'a', 'b');
      store.setEdges([e1]);
      const seen: EdgeChange<Edge>[][] = [];
      store.edgesChangeMiddleware.set('drop-removes', (changes) => {
        seen.push(changes);
        return changes.filter((c) => c.type !== 'remove');
      });

      const e2 = makeEdge('e2', 'b', 'c');
      store.edgeQueue.push([e2]);
      await Promise.resolve();

      expect(seen).toEqual([
        [
          { id: 'e2', type: 'add', item: e2 },
          { id: 'e1', type: 'remove' },
        ],
      ]);
      expect(edgeSets).toHaveLength(1);
      expect(edgeSets[0].toArray()).toEqual([{ id: 'e2', type: 'add', item: e2 }]);
    });
  });

  describe('flushQueues / clear', () => {
    it('flushQueues() drains both queues synchronously, nodes first', () => {
      const order: string[] = [];
      store.onNodesChange = () => order.push('nodes');
      store.onEdgesChange = () => order.push('edges');

      store.edgeQueue.push([makeEdge('e1', 'a', 'b')]);
      store.nodeQueue.push([makeNode('a')]);
      store.flushQueues();

      expect(order).toEqual(['nodes', 'edges']);
    });

    it('the microtask after flushQueues() is a no-op', async () => {
      store.nodeQueue.push([makeNode('a')]);
      store.flushQueues();
      expect(nodeSets).toHaveLength(1);

      await Promise.resolve();
      expect(nodeSets).toHaveLength(1);
    });

    it('reset() drops pending queue items', async () => {
      store.nodeQueue.push([makeNode('a')]);
      store.edgeQueue.push([makeEdge('e1', 'a', 'b')]);
      const onNodesChange = vi.fn();
      const onEdgesChange = vi.fn();

      store.reset();
      // reset() clears the callbacks too; re-wire them to observe the (absent) flush.
      store.onNodesChange = onNodesChange;
      store.onEdgesChange = onEdgesChange;
      await Promise.resolve();

      expect(onNodesChange).not.toHaveBeenCalled();
      expect(onEdgesChange).not.toHaveBeenCalled();
    });

    it('ngOnDestroy() drops pending queue items', async () => {
      store.nodeQueue.push([makeNode('a')]);
      store.edgeQueue.push([makeEdge('e1', 'a', 'b')]);

      store.ngOnDestroy();
      await Promise.resolve();

      expect(nodeSets).toHaveLength(0);
      expect(edgeSets).toHaveLength(0);
    });
  });
});
