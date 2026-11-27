import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Component, Injector, provideZonelessChangeDetection, ɵSIGNAL } from '@angular/core';
import type { NodeChange, EdgeChange } from '@angflow/system';
import { NgFlowComponent } from './ng-flow.component';
import { FlowStore } from '../../services/flow-store.service';
import { injectOnNodesChangeMiddleware, injectOnEdgesChangeMiddleware } from '../../utils/inject-change-middleware';
import type { Node, Edge } from '../../types';

function setSignalInput<T>(instance: unknown, inputName: string, value: T): void {
  const sig = (instance as Record<string, unknown>)[inputName];
  const node = (sig as Record<symbol, { applyValueToInputSignal(n: unknown, v: unknown): void }>)[ɵSIGNAL as unknown as symbol];
  node.applyValueToInputSignal(node, value);
}

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const nodes = (): Node[] => [
  { id: 'a', position: { x: 0, y: 0 }, data: {} },
  { id: 'b', position: { x: 100, y: 0 }, data: {} },
];

describe('NgFlowComponent frozen-flow dev warning', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ imports: [NgFlowComponent], providers: [provideZonelessChangeDetection()] });
  });

  afterEach(() => vi.unstubAllGlobals());

  function mount(setup: (inst: NgFlowComponent) => void) {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setup(inst);
    const errors: { id: string; message: string }[] = [];
    inst.error.subscribe((e) => errors.push(e));
    fixture.detectChanges();
    return { fixture, inst, errors };
  }

  const frozen = (errors: { id: string; message: string }[]) => errors.filter((e) => e.id === 'ng-controlled-frozen');

  it('a controlled host that does not apply gets one warning after a select, and none for a second', async () => {
    const { fixture, inst, errors } = mount((i) => setSignalInput(i, 'nodesModel', nodes()));
    inst.store.addSelectedNodes(['a']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(1);
    expect(frozen(errors)[0].message).toContain('nodes = changes.applyTo(nodes)');

    inst.store.addSelectedNodes(['b']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(1);
  });

  it('a controlled host that applies the changeset gets no warning', async () => {
    const { fixture, inst, errors } = mount((i) => setSignalInput(i, 'nodesModel', nodes()));
    inst.nodesChange.subscribe((changes) => {
      setSignalInput(inst, 'nodesModel', changes.applyTo(inst.nodesModel() as Node[]));
    });
    inst.store.addSelectedNodes(['a']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(0);
  });

  it('an uncontrolled flow ([defaultNodes]) gets no warning', async () => {
    const { fixture, inst, errors } = mount((i) => {
      setSignalInput(i, 'defaultNodes', nodes());
    });
    inst.store.addSelectedNodes(['a']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(0);
  });

  it('a flow with neither [nodes] nor [defaultNodes] gets no warning', async () => {
    const { fixture, inst, errors } = mount(() => {});
    inst.store.setNodes(nodes());
    inst.store.addSelectedNodes(['a']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(0);
  });

  it('a dimensions-only changeset does not arm the guard', async () => {
    const { fixture, inst, errors } = mount((i) => setSignalInput(i, 'nodesModel', nodes()));
    inst.store.emitNodeChanges([{ id: 'a', type: 'dimensions', dimensions: { width: 10, height: 10 } } as NodeChange<Node>]);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(0);

    // still unarmed: a later select warns
    inst.store.addSelectedNodes(['a']);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(frozen(errors)).toHaveLength(1);
  });
});

describe('NgFlowComponent defaultEdgeOptions sync', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ imports: [NgFlowComponent], providers: [provideZonelessChangeDetection()] });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reaches the store when set, and clears when set back to undefined', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'defaultEdgeOptions', { animated: true });
    fixture.detectChanges();
    expect(inst.store.defaultEdgeOptions()).toEqual({ animated: true });

    setSignalInput(inst, 'defaultEdgeOptions', undefined);
    fixture.detectChanges();
    expect(inst.store.defaultEdgeOptions()).toBeUndefined();
  });
});

describe('inject*ChangeMiddleware', () => {
  const nodeFn = (c: NodeChange<Node>[]) => c;
  const edgeFn = (c: EdgeChange<Edge>[]) => c;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), FlowStore] });
  });

  @Component({ selector: 'ng-mw-a', template: '', standalone: true })
  class MwA {
    constructor() {
      injectOnNodesChangeMiddleware(nodeFn);
      injectOnEdgesChangeMiddleware(edgeFn);
    }
  }

  it('registers on creation, unregisters on destroy; two instances do not collide', () => {
    const store = TestBed.inject(FlowStore);
    const f1 = TestBed.createComponent(MwA);
    const f2 = TestBed.createComponent(MwA);
    expect(store.nodesChangeMiddleware.size).toBe(2);
    expect(store.edgesChangeMiddleware.size).toBe(2);
    f1.destroy();
    expect(store.nodesChangeMiddleware.size).toBe(1);
    expect(store.edgesChangeMiddleware.size).toBe(1);
    f2.destroy();
    expect(store.nodesChangeMiddleware.size).toBe(0);
    expect(store.edgesChangeMiddleware.size).toBe(0);
  });

  it('the { injector } form works outside an injection context, and throws without one', () => {
    const store = TestBed.inject(FlowStore);
    const injector = TestBed.inject(Injector);
    expect(() => injectOnNodesChangeMiddleware(nodeFn)).toThrow();
    injectOnNodesChangeMiddleware(nodeFn, { injector });
    injectOnEdgesChangeMiddleware(edgeFn, { injector });
    expect(store.nodesChangeMiddleware.size).toBe(1);
    expect(store.edgesChangeMiddleware.size).toBe(1);
  });
});
