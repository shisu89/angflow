import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import type { InternalNodeUpdate, NodeChange } from '@angflow/system';
import { FlowStore } from './flow-store.service';
import type { Node } from '../types';
import { seedUncontrolled } from '../testing/flow-test-helpers';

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
  return el as HTMLDivElement;
}

const node = (id: string): Node => ({
  id,
  position: { x: 0, y: 0 },
  data: {},
  type: 'default',
  width: 200,
  height: 200,
});

describe('initial dimensions flag reaches Angular consumers', () => {
  let store: FlowStore;
  let captured: NodeChange[];

  beforeEach(() => {
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m22 = 1;
        constructor(_transform?: string) {}
      },
    );

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), FlowStore],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);

    captured = [];
    // The same batch a consumer receives on (nodesChange).
    store.onNodesChange = (changes) => {
      captured.push(...changes.toArray());
    };

    store.domNode.set(makeDom());
    store.setNodes([node('a')]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('marks the first measurement initial and a later resize not', () => {
    const measure = (w: number, h: number) =>
      store.updateNodeInternals(
        new Map<string, InternalNodeUpdate>([['a', { id: 'a', nodeElement: makeNodeEl(w, h) }]]),
      );

    measure(200, 200);
    const first = captured.filter((c) => c.type === 'dimensions');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ initial: true });

    // Emptying in place, NOT reassigning: the onNodesChange closure registered in
    // beforeEach pushes into whatever `captured` refers to, so a fresh array
    // would still be written to — but clearing in place keeps that obvious and
    // needs no re-registration.
    captured.length = 0;

    measure(300, 200);
    const second = captured.filter((c) => c.type === 'dimensions');
    expect(second).toHaveLength(1);
    expect(second[0]).not.toMatchObject({ initial: true });
  });
});

describe('updateNodeInternals notifies edge consumers', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m22 = 1;
        constructor(_transform?: string) {}
      },
    );
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), FlowStore] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  // A forced re-measure that only moves handles (same size: no dimension change, so
  // no nodesChange round-trip) must still bump `version`, which displayEdges reads.
  // Otherwise edges keep the old handle bounds until some unrelated update.
  it('bumps version when a forced re-measure updates handle bounds without a size change', () => {
    const store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    store.domNode.set(makeDom());
    store.setNodes([node('a')]);
    const nodeEl = makeNodeEl(200, 200);
    store.updateNodeInternals(new Map<string, InternalNodeUpdate>([['a', { id: 'a', nodeElement: nodeEl }]]));
    const firstBounds = store.nodeLookup.get('a')?.internals.handleBounds;
    const edgesBefore = store.displayEdges();
    const versionBefore = store.version();

    store.updateNodeInternals(
      new Map<string, InternalNodeUpdate>([['a', { id: 'a', nodeElement: nodeEl, force: true }]]),
    );

    expect(store.nodeLookup.get('a')?.internals.handleBounds).not.toBe(firstBounds);
    expect(store.version()).toBeGreaterThan(versionBefore);
    expect(store.displayEdges()).not.toBe(edgesBefore);
  });
});


describe('updateNodeInternals keeps absolute positions correct', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m22 = 1;
        constructor(_transform?: string) {}
      },
    );
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), FlowStore] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it("re-measuring a parent with nodeOrigin [0.5, 0.5] keeps its children's positionAbsolute correct", () => {
    const store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    store.nodeOrigin.set([0.5, 0.5]);
    store.domNode.set(makeDom());
    store.setNodes([
      { id: 'p', position: { x: 100, y: 100 }, data: {} },
      { id: 'c', parentId: 'p', position: { x: 10, y: 10 }, data: {}, width: 20, height: 20 },
    ]);
    const measure = (w: number, h: number) =>
      store.updateNodeInternals(
        new Map<string, InternalNodeUpdate>([['p', { id: 'p', nodeElement: makeNodeEl(w, h) }]]),
      );

    // parent absolute = position − dims·origin; child absolute = parent absolute +
    // (child position − child dims·origin) = parent absolute + (0, 0).
    measure(200, 100);
    expect(store.nodeLookup.get('p')!.internals.positionAbsolute).toEqual({ x: 0, y: 50 });
    expect(store.nodeLookup.get('c')!.internals.positionAbsolute).toEqual({ x: 0, y: 50 });

    measure(300, 100);
    expect(store.nodeLookup.get('p')!.internals.positionAbsolute).toEqual({ x: -50, y: 50 });
    expect(store.nodeLookup.get('c')!.internals.positionAbsolute).toEqual({ x: -50, y: 50 });
  });
});
