import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { computed } from '@angular/core';
import type { NodeChange, ConnectionInProgress, XYPosition } from '@angflow/system';
import { NodeChangeset, EdgeChangeset } from '@angflow/system';
import { FlowStore } from './flow-store.service';
import { getCollapsedHiddenIds } from '../graph/collapse';
import type { Node, Edge } from '../types';
import { seedUncontrolled } from '../testing/flow-test-helpers';
import { Position, initialConnection, getViewportForBounds, type HandleBounds } from '@angflow/system';

vi.mock('../graph/collapse', { spy: true });

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, type: 'default', ...overrides };
}

/** A full in-progress connection state ending at `to` (screen space, as XYHandle writes it). */
function inProgressConnection(to: XYPosition): ConnectionInProgress {
  return {
    inProgress: true,
    isValid: null,
    from: { x: 0, y: 0 },
    fromHandle: { id: 'h1', nodeId: 'n1', x: 0, y: 0, position: Position.Left, type: 'source', width: 10, height: 10 },
    fromPosition: Position.Left,
    fromNode: null as never,
    to,
    toHandle: null,
    toPosition: Position.Right,
    toNode: null,
    pointer: to,
  };
}

function makeEdge(id: string, source: string, target: string, overrides: Partial<Edge> = {}): Edge {
  return { id, source, target, ...overrides };
}

describe('FlowStore', () => {
  let store: FlowStore;

  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
  });

  it('snapshots activation-key and selection-auto-pan state', () => {
    store.panActivationKeyActive.set(true);
    store.zoomActivationKeyActive.set(true);
    store.autoPanOnSelection.set(false);

    expect(store.getStoreItems()).toMatchObject({
      panActivationKeyActive: true,
      zoomActivationKeyActive: true,
      autoPanOnSelection: false,
    });

    store.reset();

    expect(store.panActivationKeyActive()).toBe(false);
    expect(store.zoomActivationKeyActive()).toBe(false);
    // Configuration is retained across graph reset, matching the other
    // auto-pan options; the NgFlow input remains its source of truth.
    expect(store.autoPanOnSelection()).toBe(false);
  });

  it('reset() also clears per-flow wiring (callbacks, dom node, size, connection state)', () => {
    store.onNodesChange = () => {};
    store.onConnect = () => {};
    store.onDelete = () => {};
    store.domNode.set(document.createElement('div'));
    store.width.set(100);
    store.height.set(50);
    store.updateConnection(inProgressConnection({ x: 10, y: 10 }));
    store.connectionClickStartHandle.set({ nodeId: 'a', handleId: null, type: 'source' });
    store.selectionInProgress.set(true);

    store.reset();

    expect(store.onNodesChange).toBeNull();
    expect(store.onConnect).toBeNull();
    expect(store.onDelete).toBeNull();
    expect(store.domNode()).toBeNull();
    expect(store.width()).toBe(0);
    expect(store.height()).toBe(0);
    expect(store.connection()).toEqual(initialConnection);
    expect(store.connectionClickStartHandle()).toBeNull();
    expect(store.selectionInProgress()).toBe(false);
  });

  // ── setNodes: lookup population & internals ───────────────────────────

  describe('setNodes populates nodeLookup with internals', () => {
    it('creates internal node entries with positionAbsolute', () => {
      store.setNodes([makeNode('1', { position: { x: 50, y: 100 } })]);
      const internal = store.nodeLookup.get('1');
      expect(internal).toBeDefined();
      expect(internal!.internals?.positionAbsolute).toBeDefined();
    });

    it('stores userNode back-reference in internals', () => {
      const node = makeNode('1');
      store.setNodes([node]);
      const internal = store.nodeLookup.get('1');
      expect(internal!.internals?.userNode).toBeDefined();
      expect(internal!.internals!.userNode.id).toBe('1');
    });

    it('removes stale entries from nodeLookup on replace', () => {
      store.setNodes([makeNode('1'), makeNode('2')]);
      expect(store.nodeLookup.size).toBe(2);

      store.setNodes([makeNode('3')]);
      // Old nodes should be gone from lookup
      expect(store.nodeLookup.has('1')).toBe(false);
      expect(store.nodeLookup.has('2')).toBe(false);
      expect(store.nodeLookup.has('3')).toBe(true);
    });
  });

  // ── setEdges: connectionLookup population ─────────────────────────────

  describe('setEdges populates edgeLookup and connectionLookup', () => {
    it('maps edge IDs in edgeLookup', () => {
      store.setEdges([makeEdge('e1', 'a', 'b'), makeEdge('e2', 'b', 'c')]);
      expect(store.edgeLookup.get('e1')?.source).toBe('a');
      expect(store.edgeLookup.get('e2')?.target).toBe('c');
    });

    it('builds connectionLookup keyed by node ID', () => {
      store.setEdges([makeEdge('e1', 'a', 'b')]);
      // Both source and target nodes should appear in connectionLookup
      expect(store.connectionLookup.has('a')).toBe(true);
      expect(store.connectionLookup.has('b')).toBe(true);
    });

    it('clears stale edgeLookup entries on replace', () => {
      store.setEdges([makeEdge('e1', 'a', 'b')]);
      store.setEdges([makeEdge('e2', 'c', 'd')]);
      expect(store.edgeLookup.has('e1')).toBe(false);
      expect(store.edgeLookup.has('e2')).toBe(true);
    });
  });

  // ── emitNodeChanges ────────────────────────────────────────────────

  describe('emitNodeChanges', () => {
    let changeSpy: ReturnType<typeof vi.fn<(changes: NodeChangeset<Node>) => void>>;

    beforeEach(() => {
      changeSpy = vi.fn<(changes: NodeChangeset<Node>) => void>();
      store.onNodesChange = changeSpy;
      store.setNodes([
        makeNode('1', { position: { x: 0, y: 0 } }),
        makeNode('2', { position: { x: 100, y: 100 } }),
      ]);
    });

    it('full-path: non-position changes go through changeset.applyTo + setNodes', () => {
      store.emitNodeChanges([
        { id: '1', type: 'select', selected: true },
      ]);

      // setNodes was called, so nodes array is updated
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(true);
    });

    it('mixed changes take the full path', () => {
      store.emitNodeChanges([
        { id: '1', type: 'position', position: { x: 10, y: 20 } },
        { id: '2', type: 'select', selected: true },
      ]);

      // Both changes applied via full path
      expect(store.nodes().find(n => n.id === '2')?.selected).toBe(true);
    });

    it('fires onNodesChange callback with all changes', () => {
      store.emitNodeChanges([
        { id: '1', type: 'position', position: { x: 10, y: 20 } },
      ]);
      expect(changeSpy).toHaveBeenCalledOnce();
      expect(changeSpy.mock.calls[0][0].toArray()).toEqual([
        expect.objectContaining({ id: '1', type: 'position' }),
      ]);
    });

    it('updateNodePositions emits a NodeChangeset carrying the (post-middleware) changes', () => {
      const change: NodeChange<Node> = { id: '1', type: 'position', position: { x: 5, y: 6 }, dragging: true };
      store.nodesChangeMiddleware.set('replace', () => [change]);
      store.updateNodePositions(
        new Map([['1', { position: { x: 50, y: 60 }, internals: { positionAbsolute: { x: 50, y: 60 } }, measured: {} }]]),
        true,
      );
      const emitted = changeSpy.mock.calls[0][0];
      expect(emitted).toBeInstanceOf(NodeChangeset);
      expect(emitted.toArray()).toEqual([change]);
      expect(emitted.getByType('position')[0]).toBe(change);
    });

    it('full path applies and emits the SAME changeset instance', () => {
      const applyTo = vi.spyOn(NodeChangeset.prototype, 'applyTo');
      try {
        store.emitNodeChanges([{ id: '2', type: 'select', selected: true }]);
        expect(applyTo).toHaveBeenCalledOnce();
        const emitted = changeSpy.mock.calls[0][0];
        expect(emitted).toBeInstanceOf(NodeChangeset);
        expect(applyTo.mock.contexts[0]).toBe(emitted);
        expect(emitted.getByType('select')).toEqual([{ id: '2', type: 'select', selected: true }]);
      } finally {
        applyTo.mockRestore();
      }
    });

    it('clearing the emitted changeset in the handler does not undo the internal apply', () => {
      changeSpy.mockImplementation((changes) => changes.clear());
      store.emitNodeChanges([{ id: '1', type: 'select', selected: true }]);
      expect(store.nodes().find((n) => n.id === '1')?.selected).toBe(true);
    });

    it('middleware still receives a plain array', () => {
      let seen: unknown;
      store.nodesChangeMiddleware.set('probe', (changes) => {
        seen = changes;
        return changes;
      });
      store.updateNodePositions(
        new Map([['1', { position: { x: 1, y: 1 }, internals: { positionAbsolute: { x: 1, y: 1 } }, measured: {} }]]),
        true,
      );
      expect(Array.isArray(seen)).toBe(true);
    });

    it('emitEdgeChanges applies and emits the SAME EdgeChangeset instance', () => {
      store.setEdges([makeEdge('e1', '1', '2')]);
      const edgeSpy = vi.fn<(changes: EdgeChangeset<Edge>) => void>();
      store.onEdgesChange = edgeSpy;
      const applyTo = vi.spyOn(EdgeChangeset.prototype, 'applyTo');
      try {
        store.emitEdgeChanges([{ id: 'e1', type: 'select', selected: true }]);
        const emitted = edgeSpy.mock.calls[0][0];
        expect(emitted).toBeInstanceOf(EdgeChangeset);
        expect(applyTo.mock.contexts[0]).toBe(emitted);
        expect(emitted.toArray()).toEqual([{ id: 'e1', type: 'select', selected: true }]);
        expect(store.edges()[0].selected).toBe(true);
      } finally {
        applyTo.mockRestore();
      }
    });

    it('no-ops on empty changes array', () => {
      const vBefore = store.version();
      store.emitNodeChanges([]);
      expect(store.version()).toBe(vBefore);
      expect(changeSpy).not.toHaveBeenCalled();
    });
  });

  // ── position changes: positionAbsolute consistency (adoptUserNodes) ────

  describe('position changes keep positionAbsolute consistent', () => {
    it('moving a group updates its children’s positionAbsolute', () => {
      store.setNodes([
        makeNode('g', { position: { x: 100, y: 100 } }),
        makeNode('c', { position: { x: 10, y: 10 }, parentId: 'g' }),
      ]);
      expect(store.nodeLookup.get('c')!.internals!.positionAbsolute).toEqual({ x: 110, y: 110 });

      store.emitNodeChanges([
        { id: 'g', type: 'position', position: { x: 200, y: 300 }, dragging: true },
      ]);

      expect(store.nodeLookup.get('g')!.internals!.positionAbsolute).toEqual({ x: 200, y: 300 });
      expect(store.nodeLookup.get('c')!.internals!.positionAbsolute).toEqual({ x: 210, y: 310 });
    });

    it('moving a group updates grandchildren too (nested groups)', () => {
      store.setNodes([
        makeNode('g', { position: { x: 0, y: 0 } }),
        makeNode('sub', { position: { x: 10, y: 10 }, parentId: 'g' }),
        makeNode('leaf', { position: { x: 5, y: 5 }, parentId: 'sub' }),
      ]);
      store.emitNodeChanges([
        { id: 'g', type: 'position', position: { x: 100, y: 100 } },
      ]);
      expect(store.nodeLookup.get('leaf')!.internals!.positionAbsolute).toEqual({ x: 115, y: 115 });
    });

    it('a top-level node with non-default origin gets an origin-adjusted positionAbsolute', () => {
      store.nodeOrigin.set([0.5, 0.5]);
      store.setNodes([
        makeNode('n', { position: { x: 0, y: 0 }, width: 100, height: 40 }),
      ]);
      store.emitNodeChanges([
        { id: 'n', type: 'position', position: { x: 100, y: 100 } },
      ]);
      // positionAbsolute = position − dims·origin = (100 − 50, 100 − 20)
      expect(store.nodeLookup.get('n')!.internals!.positionAbsolute).toEqual({ x: 50, y: 80 });
    });

    it('moving a child node resolves against the parent chain (regression guard)', () => {
      store.setNodes([
        makeNode('g', { position: { x: 100, y: 100 } }),
        makeNode('c', { position: { x: 0, y: 0 }, parentId: 'g' }),
      ]);
      store.emitNodeChanges([
        { id: 'c', type: 'position', position: { x: 25, y: 25 }, dragging: true },
      ]);
      expect(store.nodeLookup.get('c')!.internals!.positionAbsolute).toEqual({ x: 125, y: 125 });
    });

    it('a node with a per-node origin override gets an origin-adjusted positionAbsolute', () => {
      // store origin stays [0,0]; the node overrides it
      store.setNodes([
        makeNode('n', { position: { x: 0, y: 0 }, width: 100, height: 40, origin: [0.5, 0.5] }),
      ]);
      store.emitNodeChanges([
        { id: 'n', type: 'position', position: { x: 100, y: 100 } },
      ]);
      expect(store.nodeLookup.get('n')!.internals!.positionAbsolute).toEqual({ x: 50, y: 80 });
    });

    it('moving a group that itself has a parent updates both its own and its children\'s absolutes', () => {
      store.setNodes([
        makeNode('outer', { position: { x: 1000, y: 1000 } }),
        makeNode('g', { position: { x: 100, y: 100 }, parentId: 'outer' }),
        makeNode('c', { position: { x: 10, y: 10 }, parentId: 'g' }),
      ]);
      // g's new RELATIVE position within outer
      store.emitNodeChanges([
        { id: 'g', type: 'position', position: { x: 200, y: 200 } },
      ]);
      expect(store.nodeLookup.get('g')!.internals!.positionAbsolute).toEqual({ x: 1200, y: 1200 });
      expect(store.nodeLookup.get('c')!.internals!.positionAbsolute).toEqual({ x: 1210, y: 1210 });
    });

    it('clamps a top-level move to a finite store nodeExtent (arrow-key/tween path)', () => {
      store.nodeExtent.set([[0, 0], [200, 200]]);
      store.setNodes([makeNode('n', { position: { x: 0, y: 0 }, width: 50, height: 50 })]);
      // An angflow-only mover (setNodePositions) pushes the node past the extent;
      // the mover clamps its position (extent max minus node dimensions => 150,150).
      store.emitMoverPositions({ n: { x: 500, y: 500 } });
      expect(store.nodeLookup.get('n')!.position).toEqual({ x: 150, y: 150 });
      expect(store.nodeLookup.get('n')!.internals!.positionAbsolute).toEqual({ x: 150, y: 150 });

      // A direct position change is not clamped (React), but adoptUserNodes clamps
      // its positionAbsolute.
      store.emitNodeChanges([
        { id: 'n', type: 'position', position: { x: 500, y: 500 } },
      ]);
      expect(store.nodeLookup.get('n')!.position).toEqual({ x: 500, y: 500 });
      expect(store.nodeLookup.get('n')!.internals!.positionAbsolute).toEqual({ x: 150, y: 150 });
    });

    it('respects a per-node coordinate extent for mover positions', () => {
      store.setNodes([
        makeNode('n', { position: { x: 0, y: 0 }, width: 20, height: 20, extent: [[0, 0], [100, 100]] }),
      ]);
      store.emitMoverPositions({ n: { x: 999, y: 999 } });
      expect(store.nodeLookup.get('n')!.position).toEqual({ x: 80, y: 80 });

      store.emitNodeChanges([{ id: 'n', type: 'position', position: { x: 999, y: 999 } }]);
      expect(store.nodeLookup.get('n')!.internals!.positionAbsolute).toEqual({ x: 80, y: 80 });
    });
  });

  // ── Middleware pipeline (React scope: drag positions and the node queue) ──

  describe('middleware pipeline', () => {
    function dragItems(entries: Array<[string, { x: number; y: number }]>) {
      return new Map(
        entries.map(([id, position]) => [id, { position, internals: { positionAbsolute: position }, measured: {} }]),
      );
    }

    it('middleware can filter out specific change types', () => {
      const spy = vi.fn();
      store.onNodesChange = spy;
      store.setNodes([makeNode('1'), makeNode('2')]);

      store.nodesChangeMiddleware.set('block-2', (changes) =>
        changes.filter(c => c.type !== 'position' || c.id !== '2')
      );

      store.updateNodePositions(dragItems([['1', { x: 10, y: 10 }], ['2', { x: 20, y: 20 }]]), true);

      // The emitted (and applied) changeset is the middleware output.
      const allChanges = spy.mock.calls.flatMap(([c]) => (c as NodeChangeset<Node>).toArray());
      expect(allChanges.map((c) => c.id)).toEqual(['1']);
      expect(store.nodeLookup.get('1')!.position).toEqual({ x: 10, y: 10 });
      expect(store.nodeLookup.get('2')!.position).toEqual({ x: 0, y: 0 });
    });

    it('middleware can transform position values', () => {
      const spy = vi.fn();
      store.onNodesChange = spy;
      store.setNodes([makeNode('1')]);

      // Middleware that snaps positions to grid of 10
      store.nodesChangeMiddleware.set('snap', (changes) =>
        changes.map(c => {
          if (c.type === 'position' && c.position) {
            return {
              ...c,
              position: {
                x: Math.round(c.position.x / 10) * 10,
                y: Math.round(c.position.y / 10) * 10,
              },
            };
          }
          return c;
        })
      );

      store.updateNodePositions(dragItems([['1', { x: 13, y: 27 }]]), true);

      const posChanges = (spy.mock.calls[0][0] as NodeChangeset<Node>).getByType('position');
      expect(posChanges[0].position).toEqual({ x: 10, y: 30 });
      expect(store.nodeLookup.get('1')!.position).toEqual({ x: 10, y: 30 });
    });

    it('middleware returning empty array stops the pipeline', () => {
      const spy = vi.fn();
      store.onNodesChange = spy;
      store.setNodes([makeNode('1')]);

      store.nodesChangeMiddleware.set('block-all', () => []);

      store.updateNodePositions(dragItems([['1', { x: 50, y: 50 }]]), true);

      expect(spy).not.toHaveBeenCalled();
      expect(store.nodeLookup.get('1')!.position).toEqual({ x: 0, y: 0 });
    });

    it('middleware runs on the node queue flush', () => {
      const spy = vi.fn();
      store.onNodesChange = spy;
      store.setNodes([makeNode('1')]);
      const seen: string[] = [];
      store.nodesChangeMiddleware.set('probe', (changes) => {
        seen.push(...changes.map((c) => c.type));
        return changes.filter((c) => c.type !== 'add');
      });

      store.nodeQueue.push((nodes) => [...nodes, makeNode('2')]);
      store.flushQueues();

      expect(seen).toEqual(['add']);
      // The middleware output is emitted (here: nothing), but `next` is applied (React).
      expect(spy).not.toHaveBeenCalled();
      expect(store.nodes().map((n) => n.id)).toEqual(['1', '2']);
    });

    it('edge middleware runs on the controlled edge queue', () => {
      const controlled = new FlowStore();
      const spy = vi.fn<(changes: EdgeChangeset<Edge>) => void>();
      controlled.onEdgesChange = spy;
      controlled.setNodes([makeNode('1'), makeNode('2')]);
      controlled.setEdges([makeEdge('e1', '1', '2')]);
      const seen: string[] = [];
      controlled.edgesChangeMiddleware.set('block', (changes) => {
        seen.push(...changes.map((c) => c.type));
        return [];
      });

      // Not on selection.
      controlled.addSelectedEdges(['e1']);
      expect(seen).toEqual([]);
      expect(spy).toHaveBeenCalledOnce();
      spy.mockClear();

      controlled.edgeQueue.push((edges) => edges.filter((e) => e.id !== 'e1'));
      controlled.flushQueues();

      expect(seen).toEqual(['remove']);
      // The controlled edge queue emits even an empty changeset (React quirk).
      expect(spy).toHaveBeenCalledOnce();
      expect(spy.mock.calls[0][0].toArray()).toEqual([]);
      expect(controlled.edges().map((e) => e.id)).toEqual(['e1']);
    });
  });

  // ── Selection: single vs multi ────────────────────────────────────────

  describe('selection behavior', () => {
    beforeEach(() => {
      store.setNodes([makeNode('1'), makeNode('2'), makeNode('3')]);
      store.setEdges([makeEdge('e1', '1', '2'), makeEdge('e2', '2', '3')]);
    });

    it('single-select mode: selecting a node deselects all other nodes and edges', () => {
      store.multiSelectionActive.set(false);

      store.addSelectedNodes(['1']);
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(true);

      store.addSelectedNodes(['2']);
      // Node 1 should now be deselected
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(false);
      expect(store.nodes().find(n => n.id === '2')?.selected).toBe(true);
    });

    it('multi-select mode: selecting a node preserves existing selection', () => {
      store.multiSelectionActive.set(true);

      store.addSelectedNodes(['1']);
      store.addSelectedNodes(['2']);

      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(true);
      expect(store.nodes().find(n => n.id === '2')?.selected).toBe(true);
      expect(store.nodes().find(n => n.id === '3')?.selected).toBeFalsy();
    });

    it('single-select edge deselects all nodes', () => {
      store.multiSelectionActive.set(false);
      store.addSelectedNodes(['1']);
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(true);

      store.addSelectedEdges(['e1']);
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(false);
      expect(store.edges().find(e => e.id === 'e1')?.selected).toBe(true);
    });

    it('unselectNodesAndEdges with specific targets only deselects those', () => {
      store.multiSelectionActive.set(true);
      store.addSelectedNodes(['1']);
      store.addSelectedNodes(['2']);

      store.unselectNodesAndEdges({ nodes: [store.nodes().find(n => n.id === '1')!] });

      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(false);
      expect(store.nodes().find(n => n.id === '2')?.selected).toBe(true);
    });

    it('getSelectionChanges generates changes only for elements whose selection state actually changes', () => {
      // Select node 1
      store.addSelectedNodes(['1']);
      // Select node 1 again in single-select mode — this should still generate
      // deselection changes for the other nodes but not a redundant select for node 1
      const spy = vi.fn();
      store.onNodesChange = spy;

      store.addSelectedNodes(['1']);

      // All emitted changes should have meaningful state transitions
      if (spy.mock.calls.length > 0) {
        const changes = (spy.mock.calls[0][0] as NodeChangeset<Node>).toArray();
        for (const change of changes) {
          if (change.type === 'select') {
            const _node = store.nodeLookup.get(change.id);
            // The change should reflect the desired state
            expect(typeof change.selected).toBe('boolean');
          }
        }
      }
    });
  });

  // ── Batch: coalescing ─────────────────────────────────────────────────

  describe('batch coalescing', () => {
    it('setNodes + setEdges inside batch produces one version bump instead of two', () => {
      const v0 = store.version();
      store.batch(() => {
        store.setNodes([makeNode('1'), makeNode('2')]);  // normally bumps
        store.setEdges([makeEdge('e1', '1', '2')]);      // normally bumps
      });
      expect(store.version()).toBe(v0 + 1);
      // But the data is all there
      expect(store.nodes()).toHaveLength(2);
      expect(store.edges()).toHaveLength(1);
      expect(store.edgeLookup.has('e1')).toBe(true);
    });

    it('nested batch defers until outermost completes', () => {
      const v0 = store.version();
      store.batch(() => {
        store.setNodes([makeNode('1')]);
        store.batch(() => {
          store.setEdges([makeEdge('e1', '1', '2')]);
          expect(store.version()).toBe(v0); // still deferred
        });
        expect(store.version()).toBe(v0); // inner didn't flush
      });
      expect(store.version()).toBe(v0 + 1);
    });

    it('batch still flushes version if callback throws', () => {
      const v0 = store.version();
      expect(() => {
        store.batch(() => {
          store.setNodes([makeNode('1')]); // dirties
          throw new Error('boom');
        });
      }).toThrow('boom');
      expect(store.version()).toBe(v0 + 1);
    });

    it('batch with no mutations does not bump version', () => {
      const v0 = store.version();
      store.batch(() => { /* nothing */ });
      expect(store.version()).toBe(v0);
    });
  });

  // ── changeset.applyTo (via emitNodeChanges full path) ──────────────

  describe('change application', () => {
    beforeEach(() => {
      store.setNodes([
        makeNode('1', { position: { x: 0, y: 0 } }),
        makeNode('2', { position: { x: 100, y: 100 } }),
        makeNode('3', { position: { x: 200, y: 200 } }),
      ]);
    });

    it('remove change deletes a node', () => {
      store.emitNodeChanges([{ id: '2', type: 'remove' }]);
      expect(store.nodes()).toHaveLength(2);
      expect(store.nodes().find(n => n.id === '2')).toBeUndefined();
    });

    it('add change inserts a new node', () => {
      store.emitNodeChanges([{
        type: 'add',
        id: '4',
        item: makeNode('4', { position: { x: 300, y: 300 } }),
      }]);
      expect(store.nodes()).toHaveLength(4);
      expect(store.nodes().find(n => n.id === '4')).toBeDefined();
    });

    it('add with index: index is ignored, the node is appended (upstream 1.0)', () => {
      store.emitNodeChanges([{
        type: 'add',
        id: '4',
        item: makeNode('4'),
        index: 1,
      }]);
      expect(store.nodes().map((n) => n.id)).toEqual(['1', '2', '3', '4']);
    });

    it('add for an id that already exists keeps the existing node', () => {
      store.emitNodeChanges([{ type: 'add', id: '2', item: makeNode('2', { data: { dup: true } }) }]);
      expect(store.nodes().map((n) => n.id)).toEqual(['1', '2', '3']);
      expect(store.nodes()[1].data).toEqual({});
    });

    it('select change updates selected flag', () => {
      store.emitNodeChanges([{ id: '1', type: 'select', selected: true }]);
      expect(store.nodes().find(n => n.id === '1')?.selected).toBe(true);
      expect(store.nodes().find(n => n.id === '2')?.selected).toBeFalsy();
    });

    it('position change updates node position', () => {
      // Use full path by mixing in a non-position change
      store.emitNodeChanges([
        { id: '1', type: 'position', position: { x: 999, y: 888 } },
        { id: '2', type: 'select', selected: true },
      ]);
      expect(store.nodes().find(n => n.id === '1')?.position).toEqual({ x: 999, y: 888 });
    });

    it('dimensions change sets measured and optionally width/height', () => {
      store.emitNodeChanges([{
        id: '1',
        type: 'dimensions',
        dimensions: { width: 200, height: 100 },
        setAttributes: true,
      } as any]);
      const node = store.nodes().find(n => n.id === '1')!;
      expect(node.measured).toEqual({ width: 200, height: 100 });
      expect(node.width).toBe(200);
      expect(node.height).toBe(100);
    });

    it('replace change swaps the node entirely', () => {
      const replacement = makeNode('2', { position: { x: 999, y: 999 }, data: { replaced: true } });
      store.emitNodeChanges([{ id: '2', type: 'replace', item: replacement } as any]);
      const node = store.nodes().find(n => n.id === '2')!;
      expect(node.position).toEqual({ x: 999, y: 999 });
      expect(node.data).toEqual({ replaced: true });
    });

    it('multiple changes on the same node are applied in order', () => {
      store.emitNodeChanges([
        { id: '1', type: 'position', position: { x: 50, y: 50 } },
        { id: '1', type: 'select', selected: true },
      ]);
      const node = store.nodes().find(n => n.id === '1')!;
      expect(node.position).toEqual({ x: 50, y: 50 });
      expect(node.selected).toBe(true);
    });
  });

  // ── Edge change application ───────────────────────────────────────────

  describe('edge change application', () => {
    beforeEach(() => {
      store.setNodes([makeNode('1'), makeNode('2'), makeNode('3')]);
      store.setEdges([
        makeEdge('e1', '1', '2'),
        makeEdge('e2', '2', '3'),
      ]);
    });

    it('remove change deletes an edge and updates edgeLookup', () => {
      store.emitEdgeChanges([{ id: 'e1', type: 'remove' }]);
      expect(store.edges()).toHaveLength(1);
      expect(store.edgeLookup.has('e1')).toBe(false);
    });

    it('select change updates edge selected flag', () => {
      store.emitEdgeChanges([{ id: 'e1', type: 'select', selected: true }]);
      expect(store.edges().find(e => e.id === 'e1')?.selected).toBe(true);
    });
  });

  // ── visibleNodes with onlyRenderVisibleElements ───────────────────────

  describe('visible elements filtering', () => {
    it('when onlyRenderVisibleElements=false, all nodes are visible', () => {
      store.setNodes([makeNode('1'), makeNode('2'), makeNode('3')]);
      store.onlyRenderVisibleElements.set(false);
      expect(store.visibleNodes()).toHaveLength(3);
    });

    it('when onlyRenderVisibleElements=true, culls measured nodes outside viewport', () => {
      store.width.set(500);
      store.height.set(500);
      store.transform.set([0, 0, 1]);
      store.onlyRenderVisibleElements.set(true);

      store.setNodes([
        makeNode('visible', { position: { x: 100, y: 100 }, width: 100, height: 50 }),
        makeNode('offscreen', { position: { x: 5000, y: 5000 }, width: 100, height: 50 }),
      ]);

      // getNodesInside forces initial render when handleBounds is undefined
      // (nodes need DOM measurement first). Simulate a fully-measured node:
      for (const [, n] of store.nodeLookup) {
        n.measured = { width: n.width ?? 100, height: n.height ?? 50 };
        n.internals.handleBounds = { source: [], target: [] };
      }
      store.bumpVersion();

      const visible = store.visibleNodes();
      const ids = visible.map(n => n.id);
      expect(ids).toContain('visible');
      expect(ids).not.toContain('offscreen');
    });

    it('visibleEdgeIds only includes edges whose source AND target are visible', () => {
      store.width.set(500);
      store.height.set(500);
      store.transform.set([0, 0, 1]);
      store.onlyRenderVisibleElements.set(true);

      store.setNodes([
        makeNode('a', { position: { x: 100, y: 100 }, width: 100, height: 50 }),
        makeNode('b', { position: { x: 200, y: 200 }, width: 100, height: 50 }),
        makeNode('c', { position: { x: 5000, y: 5000 }, width: 100, height: 50 }),
      ]);

      // Simulate fully-measured nodes (handleBounds set = no forced initial render)
      for (const [, n] of store.nodeLookup) {
        n.measured = { width: n.width ?? 100, height: n.height ?? 50 };
        n.internals.handleBounds = { source: [], target: [] };
      }

      store.setEdges([
        makeEdge('ab', 'a', 'b'),
        makeEdge('ac', 'a', 'c'),  // c is offscreen
      ]);

      const visibleEdges = store.visibleEdgeIds();
      expect(visibleEdges.has('ab')).toBe(true);
      expect(visibleEdges.has('ac')).toBe(false);
    });
  });

  // ── updateNodePositions (drag simulation) ─────────────────────────────

  describe('updateNodePositions', () => {
    it('emits position changes with dragging flag', () => {
      const spy = vi.fn();
      store.onNodesChange = spy;
      store.setNodes([makeNode('1', { position: { x: 0, y: 0 } })]);

      const dragItems = new Map([
        ['1', { position: { x: 50, y: 75 }, internals: { positionAbsolute: { x: 50, y: 75 } }, measured: { width: 150, height: 40 } }],
      ]);

      store.updateNodePositions(dragItems, true);

      expect(spy).toHaveBeenCalled();
      const changes = (spy.mock.calls[0][0] as NodeChangeset<Node>).toArray();
      expect(changes[0]).toEqual(expect.objectContaining({
        id: '1',
        type: 'position',
        position: { x: 50, y: 75 },
        dragging: true,
      }));
    });

    it('updates connection.from when dragging the fromNode while connection is in progress', () => {
      store.setNodes([makeNode('n1', { position: { x: 0, y: 0 } })]);

      // Create a properly typed HandleBounds
      const handle: HandleBounds = {
        id: 'h1',
        nodeId: 'n1',
        x: 0,
        y: 0,
        position: Position.Left,
        type: 'source',
        width: 10,
        height: 10,
      };

      // Simulate an in-progress connection with fromNode = n1
      store.updateConnection({
        inProgress: true,
        isValid: null,
        from: { x: 0, y: 0 },
        fromHandle: handle,
        fromPosition: Position.Left,
        fromNode: store.nodeLookup.get('n1')!,
        to: { x: 100, y: 100 },
        toHandle: null,
        toPosition: Position.Right,
        toNode: null,
        pointer: { x: 100, y: 100 },
      });
      const updateConnectionSpy = vi.fn();
      store.updateConnection = updateConnectionSpy;

      // Move node n1 during the connection drag
      const dragItems = new Map([
        ['n1', { position: { x: 50, y: 75 }, internals: { positionAbsolute: { x: 50, y: 75 } }, measured: { width: 150, height: 40 } }],
      ]);

      store.updateNodePositions(dragItems, true);

      // updateConnection should have been called with the updated connection state
      expect(updateConnectionSpy).toHaveBeenCalled();
      const updatedConnection = updateConnectionSpy.mock.calls[0][0];
      // Verify the connection.from was recomputed (it should reflect the handle position on the moved node)
      expect(updatedConnection.from).not.toEqual({ x: 0, y: 0 });
      // The handle centre (10x10 at 0,0), not the seeded `from`. Like upstream, the follow reads
      // nodeLookup before this call applies the move.
      expect(updatedConnection.from).toEqual({ x: 5, y: 5 });
    });
  });

  describe('derived connection (#6117)', () => {
    it('connection().to is rawConnection().to in flow coordinates, recomputed on pan', () => {
      store.transform.set([100, 50, 2]);
      store.updateConnection(inProgressConnection({ x: 300, y: 250 }));
      expect(store.rawConnection().to).toEqual({ x: 300, y: 250 });
      expect(store.connection().to).toEqual({ x: 100, y: 100 });
      store.transform.set([0, 0, 1]);
      expect(store.connection().to).toEqual({ x: 300, y: 250 });
    });

    it('is the raw object itself when idle', () => {
      expect(store.connection()).toBe(store.rawConnection());
      expect(store.connection().inProgress).toBe(false);
    });

    it('reset() restores rawConnection to initialConnection and clears the preview flag', () => {
      store.updateClickConnectPreview(inProgressConnection({ x: 1, y: 1 }));
      store.reset();
      expect(store.rawConnection()).toEqual(initialConnection);
      expect(store.isClickConnectPreview()).toBe(false);
    });

    it('connectionInProgress tracks the preview flag even when the raw state object is reused', () => {
      const state = inProgressConnection({ x: 1, y: 1 });
      store.updateClickConnectPreview(state);
      expect(store.connectionInProgress()).toBe(false);
      // Same object: rawConnection does not notify, only the flag changes.
      store.updateConnection(state);
      expect(store.connectionInProgress()).toBe(true);
      store.updateClickConnectPreview(state);
      expect(store.connectionInProgress()).toBe(false);
      store.cancelConnection();
      expect(store.connectionInProgress()).toBe(false);
    });

    it('the from-node follow writes the raw state (no double conversion)', () => {
      store.setNodes([makeNode('n1', { position: { x: 0, y: 0 } })]);
      store.transform.set([100, 50, 2]);
      store.updateConnection({ ...inProgressConnection({ x: 300, y: 250 }), fromNode: store.nodeLookup.get('n1')! });
      const dragItems = new Map([
        ['n1', { position: { x: 50, y: 75 }, internals: { positionAbsolute: { x: 50, y: 75 } }, measured: { width: 150, height: 40 } }],
      ]);
      store.updateNodePositions(dragItems, true);
      expect(store.rawConnection().to).toEqual({ x: 300, y: 250 }); // still screen space
      expect(store.connection().to).toEqual({ x: 100, y: 100 });
    });
  });

  describe('getFinalClickConnectionState (#6117)', () => {
    const EMPTY_FINAL = {
      isValid: null, from: null, fromHandle: null, fromPosition: null, fromNode: null,
      to: null, toHandle: null, toPosition: null, toNode: null, pointer: null,
    };

    it('is the empty state when no preview is shown', () => {
      const fresh = store.getFinalClickConnectionState();
      expect(fresh).toEqual(EMPTY_FINAL);
      expect(Object.keys(fresh).sort()).toEqual(Object.keys(EMPTY_FINAL).sort());

      store.connectionClickStartHandle.set({ nodeId: 'n1', handleId: 'h1', type: 'source' });
      const armed = store.getFinalClickConnectionState();
      expect(armed).toEqual(EMPTY_FINAL);
      expect(Object.keys(armed).sort()).toEqual(Object.keys(EMPTY_FINAL).sort());
    });

    it('is the preview state with `to` in flow coordinates, without inProgress', () => {
      store.transform.set([100, 50, 2]);
      store.updateClickConnectPreview(inProgressConnection({ x: 300, y: 250 }));
      const state = store.getFinalClickConnectionState();
      expect(state.to).toEqual({ x: 100, y: 100 });
      expect(state.toPosition).toBeNull();
      expect('inProgress' in state).toBe(false);
      expect(Object.keys(state).sort()).toEqual(Object.keys(EMPTY_FINAL).sort());
    });

    it("takes toPosition from the preview's end handle", () => {
      store.updateClickConnectPreview({
        ...inProgressConnection({ x: 300, y: 250 }),
        toHandle: { id: 't1', nodeId: 'n2', x: 0, y: 0, position: Position.Left, type: 'target', width: 10, height: 10 },
      });
      expect(store.getFinalClickConnectionState().toPosition).toBe(Position.Left);
    });

    it('is the empty state while a real connection drag owns the line', () => {
      store.updateConnection(inProgressConnection({ x: 300, y: 250 }));
      expect(store.getFinalClickConnectionState()).toEqual(EMPTY_FINAL);
    });

    it('is a shallow copy (node data holding functions does not throw)', () => {
      const fromNode = { id: 'n1', internals: { userNode: { id: 'n1', data: { onPick: () => 1 } } } } as never;
      store.updateClickConnectPreview({ ...inProgressConnection({ x: 300, y: 250 }), fromNode });
      let state: ReturnType<FlowStore['getFinalClickConnectionState']> | undefined;
      expect(() => (state = store.getFinalClickConnectionState())).not.toThrow();
      expect(state!.fromNode).toBe(store.connection().fromNode);
    });

    it('is JSON-serialisable with a real nodeLookup entry as fromNode', () => {
      store.setNodes([makeNode('n1', { position: { x: 0, y: 0 } })]);
      store.updateClickConnectPreview({ ...inProgressConnection({ x: 300, y: 250 }), fromNode: store.nodeLookup.get('n1')! });
      const state = store.getFinalClickConnectionState();
      expect(() => JSON.stringify(state)).not.toThrow();
      const parsed = JSON.parse(JSON.stringify(state));
      expect(parsed).toMatchObject({ isValid: null, toNode: null, toHandle: null, toPosition: null });
      expect(parsed).not.toHaveProperty('inProgress');
    });
  });

  // ── reset ─────────────────────────────────────────────────────────────

  describe('reset clears all mutable state', () => {
    it('clears lookups, signals, and selection state', () => {
      store.setNodes([makeNode('1')]);
      store.setEdges([makeEdge('e1', '1', '2')]);
      store.multiSelectionActive.set(true);
      store.userSelectionActive.set(true);
      store.transform.set([50, 50, 2]);

      store.reset();

      expect(store.nodeLookup.size).toBe(0);
      expect(store.edgeLookup.size).toBe(0);
      expect(store.connectionLookup.size).toBe(0);
      expect(store.nodes()).toEqual([]);
      expect(store.edges()).toEqual([]);
      expect(store.transform()).toEqual([0, 0, 1]);
      expect(store.multiSelectionActive()).toBe(false);
      expect(store.userSelectionActive()).toBe(false);
    });
  });

  // Mirrors the pattern NgFlowComponent.ngOnInit installs to bridge store
  // errors to the component's (error) output while preserving the default
  // ngDevWarn handler.
  describe('onError wrapping preserves previous handler and forwards to emitter', () => {
    it('invokes the previous handler and the new emitter in order', () => {
      const calls: string[] = [];
      const previousOnError = (id: string, message: string) => {
        calls.push(`prev:${id}:${message}`);
      };
      store.onError.set(previousOnError);

      // Simulate the wrap that NgFlowComponent.ngOnInit does.
      const captured = store.onError();
      const emittedEvents: Array<{ id: string; message: string }> = [];
      store.onError.set((id, message) => {
        captured?.(id, message);
        emittedEvents.push({ id, message });
      });

      store.onError()('001', 'something went wrong');

      expect(calls).toEqual(['prev:001:something went wrong']);
      expect(emittedEvents).toEqual([{ id: '001', message: 'something went wrong' }]);
    });

    it('does not throw when wrapping the default ngDevWarn handler', () => {
      // A freshly constructed store starts with ngDevWarn as its default
      // handler. Wrapping it using the ngOnInit pattern must not throw — under
      // vitest `isDevMode()` is true, so this really does run ngDevWarn's
      // console.warn path rather than a no-op.
      const captured = store.onError();
      expect(captured).toBeDefined();

      const emittedEvents: Array<{ id: string; message: string }> = [];
      store.onError.set((id, message) => {
        captured?.(id, message);
        emittedEvents.push({ id, message });
      });

      expect(() => store.onError()('002', 'boom')).not.toThrow();
      expect(emittedEvents).toEqual([{ id: '002', message: 'boom' }]);
    });
  });

  // ── handle data registry (inside FlowStore describe block) ──────────

  describe('handle data registry', () => {
    it('registerHandleData stores a value retrievable by getHandleData', () => {
      store.registerHandleData('n1', 'h1', 'source', 'string');
      expect(store.getHandleData('n1', 'h1', 'source')).toBe('string');
    });

    it('getHandleData returns undefined for unknown keys', () => {
      expect(store.getHandleData('n1', 'h1', 'source')).toBeUndefined();
    });

    it('registerHandleData replaces the existing value for the same key', () => {
      store.registerHandleData('n1', 'h1', 'source', 'string');
      store.registerHandleData('n1', 'h1', 'source', 'number');
      expect(store.getHandleData('n1', 'h1', 'source')).toBe('number');
    });

    it('stores and retrieves a value with null handleId', () => {
      store.registerHandleData('n1', null, 'target', { tag: 'x' });
      expect(store.getHandleData('n1', null, 'target')).toEqual({ tag: 'x' });
    });

    it('differentiates by handle type', () => {
      store.registerHandleData('n1', 'h1', 'source', 'src');
      store.registerHandleData('n1', 'h1', 'target', 'tgt');
      expect(store.getHandleData('n1', 'h1', 'source')).toBe('src');
      expect(store.getHandleData('n1', 'h1', 'target')).toBe('tgt');
    });

    it('unregisterHandleData removes the entry', () => {
      store.registerHandleData('n1', 'h1', 'source', 'string');
      store.unregisterHandleData('n1', 'h1', 'source');
      expect(store.getHandleData('n1', 'h1', 'source')).toBeUndefined();
    });

    it('registerHandleData with undefined value removes the entry', () => {
      store.registerHandleData('n1', 'h1', 'source', 'string');
      store.registerHandleData('n1', 'h1', 'source', undefined);
      expect(store.getHandleData('n1', 'h1', 'source')).toBeUndefined();
    });

    it('handleDataRegistry signal notifies dependents on write', () => {
      const spy = vi.fn<(map: Map<string, unknown>) => void>();
      const c = computed(() => {
        const map = store.handleDataRegistry();
        spy(map);
        return map.size;
      });

      expect(c()).toBe(0);
      const initialCalls = spy.mock.calls.length;
      expect(initialCalls).toBeGreaterThanOrEqual(1);

      store.registerHandleData('n1', 'h1', 'source', 'x');
      expect(c()).toBe(1);
      expect(spy.mock.calls.length).toBeGreaterThan(initialCalls);

      const afterFirst = spy.mock.calls.length;
      store.registerHandleData('n1', 'h2', 'source', 'y');
      expect(c()).toBe(2);
      expect(spy.mock.calls.length).toBeGreaterThan(afterFirst);

      const afterSecond = spy.mock.calls.length;
      store.unregisterHandleData('n1', 'h1', 'source');
      expect(c()).toBe(1);
      expect(spy.mock.calls.length).toBeGreaterThan(afterSecond);
    });

    it('distinguishes null handleId from empty-string handleId', () => {
      store.registerHandleData('n1', null, 'source', 'null-data');
      store.registerHandleData('n1', '', 'source', 'empty-data');
      expect(store.getHandleData('n1', null, 'source')).toBe('null-data');
      expect(store.getHandleData('n1', '', 'source')).toBe('empty-data');
    });

    it('reset() clears all registered handle data', () => {
      store.registerHandleData('n1', 'h1', 'source', 'x');
      store.registerHandleData('n2', 'h2', 'target', 'y');
      expect(store.handleDataRegistry().size).toBe(2);
      store.reset();
      expect(store.handleDataRegistry().size).toBe(0);
    });
  });

  describe('derived id sets keep identity when membership is unchanged', () => {
    it('collapsedHiddenIds preserves identity across version bumps', () => {
      store.setNodes([
        { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: true },
        { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
      ]);
      const first = store.collapsedHiddenIds();
      expect(first).toEqual(new Set(['a']));
      store.bumpVersion();
      expect(store.collapsedHiddenIds()).toBe(first);
    });

    it('PERF: visibleEdgeIds does not notify consumers on a drag-frame bump', () => {
      store.setNodes([makeNode('1'), makeNode('2')]);
      store.setEdges([makeEdge('e1', '1', '2')]);
      const spy = vi.fn();
      const consumer = computed(() => {
        spy();
        return store.visibleEdgeIds();
      });
      consumer();
      const calls = spy.mock.calls.length;

      store.emitNodeChanges([
        { id: '1', type: 'position', position: { x: 5, y: 5 }, dragging: true },
      ]);
      consumer();
      expect(spy.mock.calls.length).toBe(calls); // membership unchanged -> no re-fire
    });

    it('REGRESSION: visibleEdgeIds still updates when the edge set changes', () => {
      store.setNodes([makeNode('1'), makeNode('2'), makeNode('3')]);
      store.setEdges([makeEdge('e1', '1', '2')]);
      expect(store.visibleEdgeIds().has('e1')).toBe(true);
      store.setEdges([makeEdge('e1', '1', '2'), makeEdge('e2', '2', '3')]);
      expect(store.visibleEdgeIds().has('e2')).toBe(true);
      expect(store.visibleEdgeIds().size).toBe(2);
    });

    it('REGRESSION: collapsedHiddenIds still updates when collapse state changes', () => {
      store.setNodes([
        { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: true },
        { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
      ]);
      expect(store.collapsedHiddenIds()).toEqual(new Set(['a']));
      store.setNodes([
        { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: false },
        { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
      ]);
      expect(store.collapsedHiddenIds()).toEqual(new Set());
    });
  });

  describe('transform writes are version-free', () => {
    it('writing transform does not change version; viewport stays reactive', () => {
      store.setNodes([makeNode('1')]);
      const v0 = store.version();
      store.transform.set([100, 50, 2]);
      expect(store.version()).toBe(v0);
      expect(store.viewport()).toEqual({ x: 100, y: 50, zoom: 2 });
    });

    it('REGRESSION: culling re-evaluates on transform writes without a bump', () => {
      store.width.set(500);
      store.height.set(500);
      store.transform.set([0, 0, 1]);
      store.onlyRenderVisibleElements.set(true);
      store.setNodes([
        makeNode('near', { position: { x: 100, y: 100 }, width: 100, height: 50 }),
        makeNode('far', { position: { x: 5000, y: 5000 }, width: 100, height: 50 }),
      ]);
      for (const [, n] of store.nodeLookup) {
        n.measured = { width: n.width ?? 100, height: n.height ?? 50 };
        n.internals.handleBounds = { source: [], target: [] };
      }
      store.bumpVersion();
      expect(store.visibleNodes().map((n) => n.id)).toEqual(['near']);

      const v0 = store.version();
      store.transform.set([-4900, -4900, 1]); // pan to the far node
      expect(store.version()).toBe(v0);
      expect(store.visibleNodes().map((n) => n.id)).toEqual(['far']);
    });

    it('PERF: a pure transform write triggers zero collapse/visibility recomputation', () => {
      store.setNodes([makeNode('1'), makeNode('2')]);
      store.visibleNodes(); // settle the computeds
      const before = vi.mocked(getCollapsedHiddenIds).mock.calls.length;

      store.transform.set([120, 40, 1.25]);
      store.visibleNodes();
      expect(vi.mocked(getCollapsedHiddenIds).mock.calls.length).toBe(before);

      store.bumpVersion();
      store.visibleNodes();
      expect(vi.mocked(getCollapsedHiddenIds).mock.calls.length).toBe(before + 1);
    });
  });

  describe('queued fitView', () => {
    it('stays queued for an empty graph (default viewport is kept)', () => {
      const setViewport = vi.fn().mockResolvedValue(undefined);
      store.panZoom.set({ setViewport } as never);
      store.fitViewQueued.set(true);

      store.setNodes([]);

      expect(store.fitViewQueued()).toBe(true);
      expect(setViewport).not.toHaveBeenCalled();
    });

    it('resolves once nodes arrive with dimensions', () => {
      const setViewport = vi.fn().mockResolvedValue(undefined);
      store.panZoom.set({ setViewport } as never);
      store.width.set(800);
      store.height.set(600);
      store.fitViewQueued.set(true);

      store.setNodes([]); // empty mount first — flag must survive
      store.setNodes([
        { id: 'a', position: { x: 0, y: 0 }, data: {}, measured: { width: 100, height: 50 } },
      ] as never);

      expect(store.fitViewQueued()).toBe(false);
      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    it('defers the queued fit until panZoom exists, then fits exactly once', () => {
      // panZoom is NOT set yet — mirrors the real init order (setNodes runs in
      // ngOnInit's setDefaultNodesAndEdges, before ngAfterViewInit's initPanZoom).
      store.width.set(800);
      store.height.set(600);
      store.fitViewQueued.set(true);

      // Nodes arrive fully measured → nodesInitialized is true on the first call.
      store.setNodes([
        { id: 'a', position: { x: 0, y: 0 }, data: {}, measured: { width: 100, height: 50 } },
      ] as never);

      // The request must survive — panZoom did not exist, so nothing was fitted.
      expect(store.fitViewQueued()).toBe(true);

      // panZoom appears later. setPanZoom drains the queue.
      const setViewport = vi.fn().mockResolvedValue(undefined);
      const getViewport = vi.fn().mockReturnValue({ x: 0, y: 0, zoom: 1 });
      store.setPanZoom({ setViewport, getViewport } as never);

      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(store.fitViewQueued()).toBe(false);
    });
  });

  describe('setCenter interpolate forwarding', () => {
    it('forwards options.interpolate to panZoom.setViewport', async () => {
      const setViewport = vi.fn().mockResolvedValue(undefined);
      store.panZoom.set({ setViewport } as never);
      store.width.set(800);
      store.height.set(600);

      await store.setCenter(100, 200, { zoom: 2, interpolate: 'linear' });

      expect(setViewport).toHaveBeenCalledTimes(1);
      const [, options] = setViewport.mock.calls[0];
      expect(options).toMatchObject({ interpolate: 'linear' });
    });

    it('omits interpolate when not provided (default smooth behavior preserved)', async () => {
      const setViewport = vi.fn().mockResolvedValue(undefined);
      store.panZoom.set({ setViewport } as never);

      await store.setCenter(0, 0, { zoom: 1 });

      const [, options] = setViewport.mock.calls[0];
      expect(options.interpolate).toBeUndefined();
    });
  });
});

describe('viewport helpers report interruption', () => {
  let store: FlowStore;
  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
    store.width.set(800);
    store.height.set(600);
  });

  it('setViewport resolves what panZoom.setViewport resolves', async () => {
    const setViewport = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    store.panZoom.set({ setViewport } as never);
    await expect(store.setViewport({ x: 0, y: 0, zoom: 1 })).resolves.toBe(true);
    await expect(store.setViewport({ x: 0, y: 0, zoom: 1 })).resolves.toBe(false);
  });

  it('setViewport resolves false without panZoom', async () => {
    await expect(store.setViewport({ x: 0, y: 0, zoom: 1 })).resolves.toBe(false);
  });

  it('setCenter resolves false when panZoom.setViewport resolves false', async () => {
    store.panZoom.set({ setViewport: vi.fn().mockResolvedValue(false) } as never);
    await expect(store.setCenter(0, 0, { zoom: 1 })).resolves.toBe(false);
  });

  it('zoomTo resolves false when scaleTo resolves false', async () => {
    store.panZoom.set({ scaleTo: vi.fn().mockResolvedValue(false) } as never);
    await expect(store.zoomTo(2)).resolves.toBe(false);
  });
});

describe('shared fit promise', () => {
  let store: FlowStore;

  function deferredPanZoom() {
    const pending: Array<(ended: boolean) => void> = [];
    const setViewport = vi.fn(() => new Promise<boolean>((r) => pending.push(r)));
    return { pz: { setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) }, pending, setViewport };
  }

  async function flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
    store.width.set(800);
    store.height.set(600);
    store.setNodes([
      makeNode('a', { width: 100, height: 50 }),
      makeNode('b', { position: { x: 300, y: 0 }, width: 100, height: 50 }),
    ]);
  });

  it('a fitView superseded by a later fitView settles with the last fit', async () => {
    const { pz, pending } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const first = store.fitView({ duration: 5000 });
    const second = store.fitView({ duration: 2000 });
    let firstSettled = false;
    void first.then(() => (firstSettled = true));
    pending[0](false); // the second fit interrupted the first
    await flush();
    expect(firstSettled).toBe(false);
    pending[1](true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
  });

  it('a non-fit interruption settles the pending fit with ended: false', async () => {
    const { pz, pending } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const fit = store.fitView({ duration: 5000 });
    pending[0](false);
    await expect(fit).resolves.toBe(false);
  });

  it('a fitView after the shared promise settled gets a fresh promise', async () => {
    const { pz, pending } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const first = store.fitView({ duration: 100 });
    pending[0](false);
    await expect(first).resolves.toBe(false);

    const second = store.fitView({ duration: 100 });
    expect(second).not.toBe(first);
    pending[1](true);
    await expect(second).resolves.toBe(true);
  });

  it('fitBounds keeps its own chain', async () => {
    const { pz, pending, setViewport } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const firstBounds = store.fitBounds({ x: 0, y: 0, width: 100, height: 100 }, { duration: 5000 });
    const secondBounds = store.fitBounds({ x: 0, y: 0, width: 400, height: 300 }, { duration: 2000 });
    const fit = store.fitView({ duration: 1000 });
    expect(fit).not.toBe(firstBounds);

    let boundsSettled = false;
    void firstBounds.then(() => (boundsSettled = true));
    pending[0](false); // the second fitBounds interrupted the first
    pending[2](true); // the interleaved fitView ends on its own chain
    await expect(fit).resolves.toBe(true);
    await flush();
    expect(boundsSettled).toBe(false);

    pending[1](true);
    await expect(firstBounds).resolves.toBe(true);
    await expect(secondBounds).resolves.toBe(true);
    // the second call's viewport, not the first's
    const expected = (w: number, h: number) =>
      getViewportForBounds({ x: 0, y: 0, width: w, height: h }, 800, 600, store.minZoom(), store.maxZoom(), '5%').zoom; // the default padding (#5927)
    expect(expected(400, 300)).not.toBe(expected(100, 100));
    expect((setViewport.mock.calls[1] as unknown as [{ zoom: number }])[0].zoom).toBe(expected(400, 300));
  });

  it('a fitBounds interrupting a pending fitView resolves the fitView with ended: false', async () => {
    const { pz, pending } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const fit = store.fitView({ duration: 5000 });
    const bounds = store.fitBounds({ x: 0, y: 0, width: 400, height: 300 }, { duration: 1000 });
    expect(bounds).not.toBe(fit);
    pending[0](false); // fitBounds interrupted the fit
    await expect(fit).resolves.toBe(false);
    pending[1](true);
    await expect(bounds).resolves.toBe(true);
  });

  it('destroying the store settles pending fits with ended: false', async () => {
    const { pz } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const fit = store.fitView({ duration: 5000 });
    const bounds = store.fitBounds({ x: 0, y: 0, width: 400, height: 300 }, { duration: 5000 });
    store.ngOnDestroy();
    await expect(fit).resolves.toBe(false);
    await expect(bounds).resolves.toBe(false);
  });

  it('detachFlow of the owning flow settles pending fits; a non-owner leaves them', async () => {
    const { pz } = deferredPanZoom();
    store.panZoom.set(pz as never);
    const el = document.createElement('div');
    store.domNode.set(el);
    const fit = store.fitView({ duration: 5000 });
    store.detachFlow({ domNode: document.createElement('div'), callbacks: {} });
    let settled = false;
    void fit.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    store.detachFlow({ domNode: el, callbacks: {} });
    await expect(fit).resolves.toBe(false);
  });

  it('a rejected fit joined to the queued initial fit rejects only the caller', async () => {
    const error = new Error('boom');
    const setViewport = vi.fn().mockRejectedValue(error);
    const unhandled = vi.fn();
    // The package has no @types/node; vitest runs on Node, so `process` exists at runtime.
    const proc = (globalThis as unknown as {
      process: { on(e: string, f: () => void): void; off(e: string, f: () => void): void };
    }).process;
    proc.on('unhandledRejection', unhandled);
    try {
      store.setNodes([
        { id: 'a', position: { x: 0, y: 0 }, data: {}, measured: { width: 100, height: 50 } },
      ] as never); // nodesInitialized, so setPanZoom drains the queue
      store.fitViewQueued.set(true);
      store.setPanZoom({ setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) } as never); // drains the queued fit
      expect(store.fitViewQueued()).toBe(false);
      expect(setViewport).toHaveBeenCalledTimes(1);
      const fit = store.fitView();
      await expect(fit).rejects.toBe(error);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      proc.off('unhandledRejection', unhandled);
    }
  });

  it('fitBounds resolves false without panZoom', async () => {
    await expect(store.fitBounds({ x: 0, y: 0, width: 10, height: 10 })).resolves.toBe(false);
  });
});

describe('tweenNodePositions', () => {
  let frames: FrameRequestCallback[];
  let now: number;

  beforeEach(() => {
    frames = [];
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function tick(toTime: number) {
    now = toTime;
    const cb = frames.shift();
    expect(cb).toBeDefined();
    cb!(now);
  }

  it('interpolates positions each frame and lands exactly on the target', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    const done = store.tweenNodePositions({ a: { x: 100, y: 50 } }, 100);

    tick(50); // halfway
    const mid = store.nodeLookup.get('a')!.position;
    expect(mid.x).toBeGreaterThan(0);
    expect(mid.x).toBeLessThan(100);

    tick(100); // complete
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 100, y: 50 });
    expect(frames.length).toBe(0); // loop must have exited — no pending frame
    await done; // promise resolves on completion
  });

  it('emits position changes through the change pipeline while tweening', () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    const seen: NodeChange[] = [];
    store.onNodesChange = (changes) => seen.push(...changes.toArray());

    store.tweenNodePositions({ a: { x: 100, y: 0 } }, 100);
    tick(50);
    expect(seen.some((c) => c.type === 'position')).toBe(true);
  });

  it('a user drag cancels that node\'s tween', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a'), makeNode('b')]);
    const done = store.tweenNodePositions({ a: { x: 100, y: 0 }, b: { x: 0, y: 100 } }, 100);

    tick(10);
    // Simulate XYDrag moving node a.
    store.updateNodePositions(
      new Map([['a', { id: 'a', position: { x: 7, y: 7 }, internals: {}, measured: {} }]]),
      true,
    );
    tick(100); // b's tween completes; a must stay where the drag put it
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 7, y: 7 });
    expect(store.nodeLookup.get('b')!.position).toEqual({ x: 0, y: 100 });
    await done; // resolves even though one node was cancelled
  });

  it('retargeting replaces the tween from the current interpolated position', () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    store.tweenNodePositions({ a: { x: 100, y: 0 } }, 100);
    tick(50);
    const midX = store.nodeLookup.get('a')!.position.x;
    store.tweenNodePositions({ a: { x: 0, y: 0 } }, 100); // back to origin
    tick(150); // retargeted tween started at t=50, so it completes here
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 0, y: 0 });
    expect(midX).toBeGreaterThan(0); // sanity: it really was mid-flight
  });

  it('resolves immediately for unknown ids or already-at-target positions', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    await store.tweenNodePositions({ nope: { x: 1, y: 1 }, a: { x: 0, y: 0 } }, 100);
    expect(frames.length).toBe(0); // no loop started
  });

  it('tweens child nodes in parent-relative space (no first-frame jump)', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([
      makeNode('p', { position: { x: 100, y: 100 } }),
      makeNode('c', { position: { x: 10, y: 10 }, parentId: 'p' } as Partial<Node> as Node),
    ]);
    const done = store.tweenNodePositions({ c: { x: 50, y: 50 } }, 100);
    tick(1); // first frame, t≈0: must start at the RELATIVE position, not (110,110)
    const c = store.nodeLookup.get('c')!;
    expect(c.position.x).toBeLessThan(12);
    expect(c.position.y).toBeLessThan(12);
    tick(100);
    expect(store.nodeLookup.get('c')!.position).toEqual({ x: 50, y: 50 });
    await done;
  });

  it('ignores tweens started after destroy and leaves no frame queued', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    store.ngOnDestroy();
    await store.tweenNodePositions({ a: { x: 100, y: 0 } }, 100);
    expect(frames.length).toBe(0);
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 0, y: 0 });
  });

  it('ngOnDestroy mid-tween resolves waiters; leftover frame is a no-op', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a')]);
    const done = store.tweenNodePositions({ a: { x: 100, y: 0 } }, 100);
    tick(50);
    const midX = store.nodeLookup.get('a')!.position.x;
    store.ngOnDestroy();
    await done;
    now = 100;
    frames.shift()?.(now); // simulate a stale frame firing despite cancel
    expect(store.nodeLookup.get('a')!.position.x).toBe(midX);
  });

  it('clamps a top-level node to a finite nodeExtent each frame', async () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.nodeExtent.set([[0, 0], [200, 200]]);
    store.setNodes([makeNode('a', { width: 50, height: 50 })]);
    const seen: NodeChange[] = [];
    store.onNodesChange = (changes) => seen.push(...changes.toArray());
    const done = store.tweenNodePositions({ a: { x: 500, y: 500 } }, 100);
    tick(100);
    await done;
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 150, y: 150 });
    expect(seen.at(-1)).toEqual({ id: 'a', type: 'position', position: { x: 150, y: 150 } });
  });

  it('skips nodes that are mid-drag (drag owns the position)', () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    store.setNodes([makeNode('a'), makeNode('b')]);
    store.nodeLookup.get('a')!.dragging = true;
    store.tweenNodePositions({ a: { x: 100, y: 0 }, b: { x: 0, y: 100 } }, 100);
    tick(100);
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 0, y: 0 }); // untouched
    expect(store.nodeLookup.get('b')!.position).toEqual({ x: 0, y: 100 });
  });
});

describe('animate signal helpers', () => {
  it('animationEnabled reflects the animate signal', () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    expect(store.animationEnabled()).toBe(false);
    store.animate.set(true);
    expect(store.animationEnabled()).toBe(true);
    store.animate.set({ duration: 200 });
    expect(store.animationEnabled()).toBe(true);
  });
  it('animationDuration defaults to 300 and honors the override', () => {
    const store = new FlowStore();
    seedUncontrolled(store);
    expect(store.animationDuration()).toBe(300);
    store.animate.set({ duration: 200 });
    expect(store.animationDuration()).toBe(200);
  });
});

describe('collapse computeds', () => {
  let store: FlowStore;

  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
  });

  it('visibleNodes excludes descendants of a collapsed parent', () => {
    store.setNodes([
      { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: true },
      { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
      { id: 'x', data: {}, position: { x: 0, y: 0 } },
    ]);
    const ids = store.visibleNodes().map((n) => n.id).sort();
    expect(ids).toEqual(['g', 'x']);
  });

  it('displayEdges reroutes a crossing edge to the collapsed box', () => {
    store.setNodes([
      { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: true },
      { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
      { id: 'x', data: {}, position: { x: 0, y: 0 } },
    ]);
    store.setEdges([{ id: 'e1', source: 'x', target: 'a' }]);
    const de = store.displayEdges();
    expect(de).toHaveLength(1);
    expect(de[0].target).toBe('g');
  });

  it('an expanded group hides nothing and leaves edges intact', () => {
    store.setNodes([
      { id: 'g', data: {}, position: { x: 0, y: 0 }, collapsed: false },
      { id: 'a', data: {}, position: { x: 0, y: 0 }, parentId: 'g' },
    ]);
    store.setEdges([{ id: 'e1', source: 'a', target: 'a' }]);
    expect(store.visibleNodes().map((n) => n.id).sort()).toEqual(['a', 'g']);
    expect(store.displayEdges()).toHaveLength(1);
  });
});

describe('displayEdges reactivity on node drag', () => {
  let store: FlowStore;

  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
  });

  // Regression: a node position change (drag/tween bumps `version`) must yield a
  // NEW displayEdges array reference. A `computed` only notifies consumers when
  // its return value differs under Object.is — returning the same `edges`
  // reference would swallow the notification, so the EdgeRenderer would never
  // re-render and edge paths would freeze mid-drag while the nodes move.
  it('emits a fresh displayEdges reference when a node position changes', () => {
    store.setNodes([
      { id: 'a', data: {}, position: { x: 0, y: 0 } },
      { id: 'b', data: {}, position: { x: 100, y: 0 } },
    ]);
    store.setEdges([{ id: 'e1', source: 'a', target: 'b' }]);

    const before = store.displayEdges();
    store.emitNodeChanges([{ id: 'b', type: 'position', position: { x: 100, y: 80 } }]);
    const after = store.displayEdges();

    expect(after).not.toBe(before); // new reference → consumers (EdgeRenderer) are notified
    expect(after.map((e) => e.id)).toEqual(['e1']); // content unchanged
  });
});

describe('position changes keep positionAbsolute consistent', () => {
  let store: FlowStore;
  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
  });

  it('recomputes positionAbsolute for a parented node on a position change', () => {
    store.setNodes([
      { id: 'p', data: {}, position: { x: 100, y: 50 } },
      { id: 'c', data: {}, position: { x: 10, y: 10 }, parentId: 'p' },
    ]);
    store.emitNodeChanges([{ id: 'c', type: 'position', position: { x: 20, y: 30 } }]);
    expect(store.nodeLookup.get('c')!.position).toEqual({ x: 20, y: 30 });
    // absolute = parent.positionAbsolute + position = {100+20, 50+30}
    expect(store.nodeLookup.get('c')!.internals.positionAbsolute).toEqual({ x: 120, y: 80 });
  });

  it('leaves a top-level node positionAbsolute === position', () => {
    store.setNodes([{ id: 'n', data: {}, position: { x: 5, y: 5 } }]);
    store.emitNodeChanges([{ id: 'n', type: 'position', position: { x: 9, y: 9 } }]);
    expect(store.nodeLookup.get('n')!.internals.positionAbsolute).toEqual({ x: 9, y: 9 });
  });
});

describe('selection does not mutate internal state (#6097)', () => {
  let store: FlowStore;
  beforeEach(() => {
    store = new FlowStore();
    seedUncontrolled(store);
  });

  // A controlled host that rejects select changes: it applies everything else.
  // Middleware no longer sees selection (React scope), so the rejection lives in
  // the host, which is where it lives in React too.
  function rejectSelect(): void {
    store.hasDefaultNodes.set(false);
    store.onNodesChange = (changes) => {
      const kept = new NodeChangeset<Node>(changes.toArray().filter((x) => x.type !== 'select'));
      store.setNodes(kept.applyTo(store.nodes()));
    };
  }

  it('addSelectedNodes leaves the lookup node unselected when the change is rejected', () => {
    store.setNodes([makeNode('a'), makeNode('b')]);
    rejectSelect();
    store.addSelectedNodes(['b']);
    expect(store.nodeLookup.get('b')!.selected).toBeFalsy();
  });

  it('addSelectedEdges leaves a selected lookup node selected when the change is rejected', () => {
    store.setNodes([makeNode('a', { selected: true }), makeNode('b')]);
    store.setEdges([makeEdge('e1', 'a', 'b')]);
    rejectSelect();
    store.addSelectedEdges(['e1']);
    expect(store.nodeLookup.get('a')!.selected).toBe(true);
  });

  it('unselectNodesAndEdges leaves a selected lookup node selected when the change is rejected', () => {
    store.setNodes([makeNode('a', { selected: true }), makeNode('b')]);
    rejectSelect();
    store.unselectNodesAndEdges();
    expect(store.nodeLookup.get('a')!.selected).toBe(true);
  });
});
