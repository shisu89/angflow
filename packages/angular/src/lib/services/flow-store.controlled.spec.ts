import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import type { InternalNodeUpdate, NodeChange, NodeChangeset } from '@angflow/system';
import { FlowStore } from './flow-store.service';
import { NgFlowService } from './ng-flow.service';
import type { Node, Edge } from '../types';
import { seedUncontrolled, flushed } from '../testing/flow-test-helpers';

// Controlled vs uncontrolled flows, ported from React 13 (`store/index.ts:184-309`):
// changes are applied internally only when `hasDefaultNodes` / `hasDefaultEdges`
// is set; otherwise the store only emits.

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, type: 'default', ...overrides };
}

function makeDom(): HTMLDivElement {
  const domNode = document.createElement('div');
  const viewport = document.createElement('div');
  viewport.classList.add('xyflow__viewport');
  domNode.appendChild(viewport);
  document.body.appendChild(domNode);
  return domNode as HTMLDivElement;
}

function makeNodeEl(width: number, height: number): HTMLDivElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'offsetWidth', { value: width, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: height, configurable: true });
  el.getBoundingClientRect = () =>
    ({
      x: 0, y: 0, width, height,
      top: 0, left: 0, right: width, bottom: height,
      toJSON: () => ({}),
    }) as DOMRect;
  // One source handle, 10x10 at the node's right edge.
  const handle = document.createElement('div');
  handle.classList.add('source');
  handle.setAttribute('data-handleid', 'out');
  handle.setAttribute('data-handlepos', 'right');
  Object.defineProperty(handle, 'offsetWidth', { value: 10, configurable: true });
  Object.defineProperty(handle, 'offsetHeight', { value: 10, configurable: true });
  handle.getBoundingClientRect = () =>
    ({
      x: width - 5, y: 0, width: 10, height: 10,
      top: 0, left: width - 5, right: width + 5, bottom: 10,
      toJSON: () => ({}),
    }) as DOMRect;
  el.appendChild(handle);
  return el as HTMLDivElement;
}

function measure(store: FlowStore, id: string, width: number, height: number): void {
  store.updateNodeInternals(
    new Map<string, InternalNodeUpdate>([[id, { id, nodeElement: makeNodeEl(width, height) }]]),
  );
}

function dragItems(entries: Array<[string, { x: number; y: number }]>) {
  return new Map(
    entries.map(([id, position]) => [id, { position, internals: { positionAbsolute: position }, measured: {} }]),
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22 = 1;
      constructor(_transform?: string) {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('a frozen controlled flow (no host apply)', () => {
  it('emits position, select and remove changes but applies none; measurement still updates the lookup', () => {
    const store = new FlowStore();
    const emitted: NodeChange<Node>[][] = [];
    store.onNodesChange = (changes) => emitted.push(changes.toArray());
    store.domNode.set(makeDom());
    store.setNodes([makeNode('a'), makeNode('b')]);
    const nodesBefore = store.nodes();
    const lookupA = store.nodeLookup.get('a');

    expect(store.hasDefaultNodes()).toBe(false);

    store.updateNodePositions(dragItems([['a', { x: 40, y: 30 }]]), true);
    store.addSelectedNodes(['b']);
    store.emitNodeChanges([{ id: 'a', type: 'remove' }]);

    expect(emitted).toEqual([
      [{ id: 'a', type: 'position', position: { x: 40, y: 30 }, dragging: true }],
      [{ id: 'b', type: 'select', selected: true }],
      [{ id: 'a', type: 'remove' }],
    ]);
    expect(store.nodes()).toBe(nodesBefore);
    expect(store.nodeLookup.get('a')).toBe(lookupA);
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 0, y: 0 });
    expect(store.nodeLookup.get('b')!.selected).toBeFalsy();

    measure(store, 'a', 120, 60);
    const measured = store.nodeLookup.get('a')!;
    expect(measured.measured).toEqual({ width: 120, height: 60 });
    expect(measured.internals.handleBounds).toEqual({
      source: [expect.objectContaining({ id: 'out', nodeId: 'a', type: 'source', x: 115, y: 0, width: 10, height: 10 })],
      target: null,
    });
    expect(emitted.at(-1)).toEqual([
      expect.objectContaining({ id: 'a', type: 'dimensions', dimensions: { width: 120, height: 60 } }),
    ]);
    // updateNodeInternals notifies without swapping the public array (React `setState({})`).
    expect(store.nodes()).toBe(nodesBefore);
    expect(store.nodes()[0].measured).toBeUndefined();
  });

  it('keeps measured when a controlled host re-binds nodes without it (adoptUserNodes fallback)', () => {
    const store = new FlowStore();
    store.domNode.set(makeDom());
    store.setNodes([makeNode('a')]);
    measure(store, 'a', 120, 60);

    // The host never applied the dimensions change and re-binds a fresh object.
    store.setNodes([makeNode('a', { data: { label: 'edited' } })]);

    expect(store.nodeLookup.get('a')!.measured).toEqual({ width: 120, height: 60 });
    expect(store.nodeLookup.get('a')!.data).toEqual({ label: 'edited' });
  });
});

describe('an uncontrolled flow ([defaultNodes])', () => {
  it('applies before emitting; clearing the changeset in the handler changes nothing', () => {
    const store = new FlowStore();
    seedUncontrolled(store, [makeNode('a'), makeNode('b')], []);
    let seenInHandler: boolean | undefined;
    store.onNodesChange = (changes: NodeChangeset<Node>) => {
      seenInHandler = store.nodeLookup.get('b')!.selected;
      changes.clear();
    };

    store.addSelectedNodes(['b']);

    expect(seenInHandler).toBe(true);
    expect(store.nodes().find((n) => n.id === 'b')!.selected).toBe(true);
    expect(store.nodeLookup.get('b')!.selected).toBe(true);
  });

  it('never mutates the seeded node objects', () => {
    const seed = [Object.freeze(makeNode('a')), Object.freeze(makeNode('b'))] as Node[];
    const store = new FlowStore();
    seedUncontrolled(store, seed, []);

    store.updateNodePositions(dragItems([['a', { x: 40, y: 30 }]]), true);
    store.addSelectedNodes(['b']);

    expect(seed[0].position).toEqual({ x: 0, y: 0 });
    expect(seed[1].selected).toBeUndefined();
    expect(store.nodeLookup.get('a')!.position).toEqual({ x: 40, y: 30 });
    expect(store.nodes()[0]).not.toBe(seed[0]);
  });
});

describe('reset()', () => {
  it('clears hasDefaultNodes and hasDefaultEdges; detachFlow() keeps them', () => {
    const store = new FlowStore();
    seedUncontrolled(store, [makeNode('a')], []);

    store.detachFlow();
    expect(store.hasDefaultNodes()).toBe(true);
    expect(store.hasDefaultEdges()).toBe(true);

    store.reset();
    expect(store.hasDefaultNodes()).toBe(false);
    expect(store.hasDefaultEdges()).toBe(false);
  });
});

describe('middleware scope (React: drag positions and the node queue only)', () => {
  let store: FlowStore;
  let service: NgFlowService;
  let mw: ReturnType<typeof vi.fn<(changes: NodeChange<Node>[]) => NodeChange<Node>[]>>;
  let frames: FrameRequestCallback[];

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    service = TestBed.inject(NgFlowService);
    seedUncontrolled(store, [makeNode('a'), makeNode('b'), makeNode('c')], [
      { id: 'ab', source: 'a', target: 'b' } as Edge,
    ]);
    store.domNode.set(makeDom());
    mw = vi.fn<(changes: NodeChange<Node>[]) => NodeChange<Node>[]>((changes) => changes);
    store.nodesChangeMiddleware.set('spy', mw);
  });

  it('is not called for selection, measurement, deleteElements, the tween or setNodePositions', async () => {
    store.addSelectedNodes(['a']);
    measure(store, 'a', 100, 40);
    await service.deleteElements({ nodes: [{ id: 'c' }] });
    await service.setNodePositions({ a: { x: 5, y: 5 } }, { animate: false });
    const tween = store.tweenNodePositions({ b: { x: 50, y: 50 } }, 100);
    vi.spyOn(performance, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
    while (frames.length) frames.shift()!(0);
    await tween;

    expect(mw).not.toHaveBeenCalled();
    // ...and every one of those writes did land.
    expect(store.nodeLookup.get('a')).toMatchObject({ selected: true, measured: { width: 100, height: 40 }, position: { x: 5, y: 5 } });
    expect(store.nodeLookup.has('c')).toBe(false);
    expect(store.nodeLookup.get('b')!.position).toEqual({ x: 50, y: 50 });
  });

  it('is called for updateNodePositions and the node queue', async () => {
    store.updateNodePositions(dragItems([['a', { x: 1, y: 2 }]]), true);
    expect(mw).toHaveBeenCalledTimes(1);
    expect(mw.mock.calls[0][0]).toEqual([{ id: 'a', type: 'position', position: { x: 1, y: 2 }, dragging: true }]);

    store.nodeQueue.push((nodes) => [...nodes, makeNode('d')]);
    await flushed();
    expect(mw).toHaveBeenCalledTimes(2);
    expect(mw.mock.calls[1][0]).toEqual([{ id: 'd', type: 'add', item: makeNode('d') }]);
  });
});
