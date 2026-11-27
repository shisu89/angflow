import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Component, provideZonelessChangeDetection, signal, ɵSIGNAL } from '@angular/core';
import { By } from '@angular/platform-browser';
import { NodeChangeset, EdgeChangeset, type Viewport } from '@angflow/system';
import { NgFlowComponent } from './ng-flow.component';
import { NgFlowService } from '../../services/ng-flow.service';
import type { Node, Edge } from '../../types';
import { PaneComponent } from '../pane/pane.component';
import { flushed } from '../../testing/flow-test-helpers';

/** Set an input() signal's value directly without going through the template. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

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

function getPane(fixture: ReturnType<typeof TestBed.createComponent>): PaneComponent {
  return fixture.debugElement.query(By.directive(PaneComponent)).componentInstance as PaneComponent;
}

describe('NgFlowComponent fitView startup', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does not move the viewport from a timer before nodes are measured', () => {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'fitView', true);
    setSignalInput(inst, 'nodesModel', [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 400, y: 300 }, data: {} },
    ]);
    fixture.detectChanges();

    const before = inst.store.transform();
    vi.advanceTimersByTime(60);

    // Nodes are unmeasured, so the queued fitView must still be pending and
    // no timer fallback may guess dimensions and jump the viewport.
    expect(inst.store.transform()).toEqual(before);
    expect(inst.store.fitViewQueued()).toBe(true);
  });

  it('seeds store width/height synchronously in ngAfterViewInit (before the ResizeObserver fires)', () => {
    // The ResizeObserver is stubbed to never fire (FakeResizeObserver). React's
    // useResizeHandler reads getDimensions() synchronously on mount before any
    // RO callback; without that, the container dimensions stay 0 and a queued
    // init fitView resolves against a zero-extent viewport — getViewportForBounds
    // returns zoom 0, which clamps to minZoom (0.5) and emits NaN transforms
    // through the animated interpolateZoom. Seed dimensions synchronously instead.
    const sizeSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockReturnValue(800);
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockReturnValue(600);
    try {
      const fixture = TestBed.createComponent(NgFlowComponent);
      const inst = fixture.componentInstance;
      fixture.detectChanges(); // runs ngAfterViewInit

      // FakeResizeObserver never delivers dims, so these are 0 unless seeded
      // synchronously from getBoundingClientRect/offset* in ngAfterViewInit.
      expect(inst.store.width()).toBe(800);
      expect(inst.store.height()).toBe(600);
    } finally {
      sizeSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });
});

describe('NgFlowComponent controlled [viewport]', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('applies the [viewport] input to the store', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'viewportModel', { x: 100, y: 50, zoom: 2 } as Viewport);
    fixture.detectChanges();

    expect(inst.store.viewport()).toEqual({ x: 100, y: 50, zoom: 2 });
  });

  it('applies later [viewport] changes', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'viewportModel', { x: 0, y: 0, zoom: 1 } as Viewport);
    fixture.detectChanges();

    setSignalInput(inst, 'viewportModel', { x: -25, y: 10, zoom: 1.5 } as Viewport);
    fixture.detectChanges();

    expect(inst.store.viewport()).toEqual({ x: -25, y: 10, zoom: 1.5 });
  });

  it('skips re-applying an equal viewport (no controlled-mode feedback loop)', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'viewportModel', { x: 100, y: 50, zoom: 2 } as Viewport);
    fixture.detectChanges();

    const pz = inst.store.panZoom();
    expect(pz).not.toBeNull();
    const syncSpy = vi.spyOn(pz!, 'syncViewport');

    // Same values, new object — exactly what a (viewportChange) → [viewport]
    // round-trip re-binds.
    setSignalInput(inst, 'viewportModel', { x: 100, y: 50, zoom: 2 } as Viewport);
    fixture.detectChanges();

    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('does not bump the store version (transform writes are version-free)', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    fixture.detectChanges();
    const v0 = inst.store.version();

    setSignalInput(inst, 'viewportModel', { x: 70, y: 30, zoom: 1.25 } as Viewport);
    fixture.detectChanges();

    expect(inst.store.viewport()).toEqual({ x: 70, y: 30, zoom: 1.25 });
    expect(inst.store.version()).toBe(v0);
  });
});

describe('NgFlowComponent uncontrolled mode', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('renders [defaultNodes] when [nodes] is unbound (uncontrolled mode)', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    // Bind defaultNodes only; leave [nodes] unbound. Previously the [nodes] input
    // defaulted to [] and the sync effect wiped the defaults on first CD.
    setSignalInput(inst, 'defaultNodes', [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 100, y: 100 }, data: {} },
    ]);
    fixture.detectChanges();

    expect(inst.store.nodes().length).toBe(2);
    expect(inst.store.nodes().map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('an explicit empty [nodes] binding still controls (stays empty)', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'defaultNodes', [{ id: 'a', position: { x: 0, y: 0 }, data: {} }]);
    setSignalInput(inst, 'nodesModel', []); // controlled empty
    fixture.detectChanges();

    expect(inst.store.nodes().length).toBe(0);
  });
});

describe('NgFlowComponent initial fitView landed transform', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('lands the fitted transform in the store and keeps it in sync with d3', async () => {
    const sizeSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    try {
      const fixture = TestBed.createComponent(NgFlowComponent);
      const inst = fixture.componentInstance;
      setSignalInput(inst, 'fitView', true);
      // Pre-measured nodes (as from a restored toObject() serialization) so
      // nodesInitialized is true and the queued fit resolves during setPanZoom().
      setSignalInput(inst, 'nodesModel', [
        { id: 'a', position: { x: 0, y: 0 }, measured: { width: 100, height: 50 }, data: {} },
        { id: 'b', position: { x: 600, y: 400 }, measured: { width: 100, height: 50 }, data: {} },
      ]);
      fixture.detectChanges();
      // resolveFitView writes the transform in a microtask after the async fit.
      await new Promise((r) => setTimeout(r, 0));

      const t = inst.store.transform();
      // The fit must have landed — not the identity transform.
      expect(t).not.toEqual([0, 0, 1]);

      // Store transform must match d3's internal transform (no desync).
      const pz = inst.store.panZoom()!;
      const vp = pz.getViewport();
      expect(t[0]).toBeCloseTo(vp.x, 5);
      expect(t[1]).toBeCloseTo(vp.y, 5);
      expect(t[2]).toBeCloseTo(vp.zoom, 5);
    } finally {
      sizeSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });
});

describe('NgFlowComponent selectionChange output', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('emits (selectionChange) when a node becomes selected', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'nodesModel', [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 100, y: 100 }, data: {} },
    ]);
    fixture.detectChanges();

    const events: { nodes: unknown[]; edges: unknown[] }[] = [];
    inst.selectionChange.subscribe((e) => events.push(e));

    inst.store.setNodes([
      { id: 'a', position: { x: 0, y: 0 }, data: {}, selected: true },
      { id: 'b', position: { x: 100, y: 100 }, data: {} },
    ] as never);
    fixture.detectChanges();

    expect(events.length).toBeGreaterThanOrEqual(1);
    const last = events[events.length - 1];
    expect(last.nodes.length).toBe(1);
    expect((last.nodes[0] as { id: string }).id).toBe('a');
  });
});

describe('NgFlowComponent interaction wiring', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('uses the held pan key for the next pan gesture instead of box selection', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'panOnDrag', false);
    setSignalInput(inst, 'panOnScroll', false);
    setSignalInput(inst, 'selectionOnDrag', true);
    setSignalInput(inst, 'panActivationKeyCode', 'KeyP');
    fixture.detectChanges();
    const update = vi.spyOn(inst.store.panZoom()!, 'update');

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'p', code: 'KeyP', bubbles: true, cancelable: true,
    }));
    fixture.detectChanges();

    const pane = getPane(fixture);
    expect(pane.panOnDrag()).toBe(true);
    expect(pane.selectionOnDrag()).toBe(false);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      panOnDrag: true,
      panOnScroll: true,
      panActivationKeyPressed: true,
    }));
  });

  it('forwards zoom activation and restores configured options on keyup', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'zoomOnScroll', false);
    setSignalInput(inst, 'zoomActivationKeyCode', 'KeyZ');
    fixture.detectChanges();
    const update = vi.spyOn(inst.store.panZoom()!, 'update');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true }));
    fixture.detectChanges();
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      zoomActivationKeyPressed: true,
    }));

    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'z', code: 'KeyZ', bubbles: true }));
    fixture.detectChanges();
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      zoomActivationKeyPressed: false,
    }));
  });

  it('syncs and forwards selection auto-pan configuration', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'autoPanOnSelection', false);
    setSignalInput(inst, 'autoPanSpeed', 9);
    fixture.detectChanges();

    const pane = getPane(fixture);
    expect(inst.store.autoPanOnSelection()).toBe(false);
    expect(pane.autoPanOnSelection()).toBe(false);
    expect(pane.autoPanSpeed()).toBe(9);
  });

  it('does not switch ownership of a box selection already in progress', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'panOnDrag', false);
    setSignalInput(inst, 'selectionOnDrag', true);
    fixture.detectChanges();
    const pane = fixture.debugElement.query(By.directive(PaneComponent));

    pane.nativeElement.dispatchEvent(new MouseEvent('pointerdown', {
      button: 0, clientX: 40, clientY: 40, bubbles: true, cancelable: true,
    }));
    expect(inst.store.userSelectionActive()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', bubbles: true, cancelable: true,
    }));
    fixture.detectChanges();
    expect(inst.store.userSelectionActive()).toBe(true);

    document.dispatchEvent(new MouseEvent('pointerup', {
      button: 0, clientX: 60, clientY: 60, bubbles: true,
    }));
    pane.nativeElement.dispatchEvent(new MouseEvent('pointerdown', {
      button: 0, clientX: 70, clientY: 70, bubbles: true, cancelable: true,
    }));
    expect(inst.store.userSelectionActive()).toBe(false);
  });
});

describe('NgFlowComponent keyboard delete outputs', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('fires (nodesDelete)/(edgesDelete)/(delete) exactly once per keyboard deletion', async () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'defaultNodes', [
      { id: 'a', position: { x: 0, y: 0 }, data: {}, selected: true },
      { id: 'b', position: { x: 100, y: 0 }, data: {} },
    ]);
    setSignalInput(inst, 'defaultEdges', [{ id: 'ab', source: 'a', target: 'b' }]);
    fixture.detectChanges();
    const nodesDelete = vi.fn(), edgesDelete = vi.fn(), del = vi.fn();
    inst.nodesDelete.subscribe(nodesDelete);
    inst.edgesDelete.subscribe(edgesDelete);
    inst.deleteEvent.subscribe(del);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace' }));
    await flush();

    expect(nodesDelete).toHaveBeenCalledTimes(1);
    expect(nodesDelete.mock.calls[0][0].map((n: { id: string }) => n.id)).toEqual(['a']);
    expect(edgesDelete).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(inst.store.nodes().map((n) => n.id)).toEqual(['b']);
    fixture.destroy();
  });
});

describe('NgFlowComponent forceColorMode', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('adds neither dark nor light class when forceColorMode is unset', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.classList.contains('xy-flow')).toBe(true);
    expect(el.classList.contains('dark')).toBe(false);
    expect(el.classList.contains('light')).toBe(false);
  });

  it("adds only the dark class when forceColorMode is 'dark'", () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    setSignalInput(fixture.componentInstance, 'forceColorMode', 'dark');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.classList.contains('dark')).toBe(true);
    expect(el.classList.contains('light')).toBe(false);
  });

  it("follows forceColorMode through 'dark' -> 'light' -> undefined", () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const el = fixture.nativeElement as HTMLElement;
    setSignalInput(fixture.componentInstance, 'forceColorMode', 'dark');
    fixture.detectChanges();
    expect(el.classList.contains('dark')).toBe(true);

    setSignalInput(fixture.componentInstance, 'forceColorMode', 'light');
    fixture.detectChanges();
    expect(el.classList.contains('light')).toBe(true);
    expect(el.classList.contains('dark')).toBe(false);

    setSignalInput(fixture.componentInstance, 'forceColorMode', undefined);
    fixture.detectChanges();
    expect(el.classList.contains('light')).toBe(false);
    expect(el.classList.contains('dark')).toBe(false);
  });
});

@Component({
  standalone: true,
  imports: [NgFlowComponent],
  template: `
    <ng-flow
      [nodes]="nodes()"
      [edges]="edges()"
      (nodesChange)="onNodesChange($event)"
      (edgesChange)="onEdgesChange($event)"
    />
  `,
})
class ControlledChangesetHostComponent {
  readonly nodes = signal<Node[]>([
    { id: 'a', position: { x: 0, y: 0 }, data: { label: 'A' } },
    { id: 'b', position: { x: 100, y: 100 }, data: {} },
  ]);
  readonly edges = signal<Edge[]>([{ id: 'e1', source: 'a', target: 'b' }]);
  readonly nodeChangesets: NodeChangeset<Node>[] = [];
  readonly edgeChangesets: EdgeChangeset<Edge>[] = [];

  onNodesChange(changes: NodeChangeset<Node>): void {
    this.nodeChangesets.push(changes);
    this.nodes.update((ns) => changes.applyTo(ns));
  }

  onEdgesChange(changes: EdgeChangeset<Edge>): void {
    this.edgeChangesets.push(changes);
    this.edges.update((es) => changes.applyTo(es));
  }
}

describe('NgFlowComponent (nodesChange)/(edgesChange) changesets', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ControlledChangesetHostComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const fixture = TestBed.createComponent(ControlledChangesetHostComponent);
    fixture.detectChanges();
    const flowDe = fixture.debugElement.query(By.directive(NgFlowComponent));
    const inst = flowDe.componentInstance as NgFlowComponent;
    const flow = flowDe.injector.get(NgFlowService);
    const host = fixture.componentInstance;
    host.nodeChangesets.length = 0;
    host.edgeChangesets.length = 0;
    return { fixture, inst, flow, host };
  }

  it('a drag emits a NodeChangeset the host can applyTo', () => {
    const { fixture, inst, host } = setup();
    inst.store.updateNodePositions(
      new Map([['a', { position: { x: 40, y: 30 }, internals: { positionAbsolute: { x: 40, y: 30 } }, measured: {} }]]),
      true,
    );
    fixture.detectChanges();

    expect(host.nodeChangesets).toHaveLength(1);
    const changes = host.nodeChangesets[0];
    expect(changes).toBeInstanceOf(NodeChangeset);
    expect(changes.getByType('position')).toEqual([
      expect.objectContaining({ id: 'a', type: 'position', position: { x: 40, y: 30 }, dragging: true }),
    ]);
    expect(host.nodes().find((n) => n.id === 'a')?.position).toEqual({ x: 40, y: 30 });
  });

  it('a select (full path) emits a NodeChangeset the host can applyTo', () => {
    const { fixture, inst, host } = setup();
    inst.store.addSelectedNodes(['b']);
    fixture.detectChanges();

    const changes = host.nodeChangesets[0];
    expect(changes).toBeInstanceOf(NodeChangeset);
    expect(changes.getByType('select')).toEqual([{ id: 'b', type: 'select', selected: true }]);
    expect(host.nodes().find((n) => n.id === 'b')?.selected).toBe(true);
    expect(inst.store.nodes().find((n) => n.id === 'b')?.selected).toBe(true);
  });

  it('(edgesChange) emits an EdgeChangeset the host can applyTo', () => {
    const { fixture, inst, host } = setup();
    inst.store.addSelectedEdges(['e1']);
    fixture.detectChanges();

    const changes = host.edgeChangesets[0];
    expect(changes).toBeInstanceOf(EdgeChangeset);
    expect(changes.getByType('select')).toEqual([{ id: 'e1', type: 'select', selected: true }]);
    expect(host.edges()[0].selected).toBe(true);
  });

  it('updateNode then updateNodeData on the same node in one tick both take effect', async () => {
    const { fixture, inst, flow, host } = setup();
    flow.updateNode('a', { width: 120 });
    flow.updateNodeData('a', { extra: 1 });
    await flushed();
    fixture.detectChanges();

    // The two queued updaters compose into one replace change.
    expect(host.nodeChangesets.map((c) => c.toArray())).toEqual([
      [{ id: 'a', type: 'replace', item: { id: 'a', position: { x: 0, y: 0 }, data: { label: 'A', extra: 1 }, width: 120 } }],
    ]);
    for (const nodes of [host.nodes(), inst.store.nodes()]) {
      const a = nodes.find((n) => n.id === 'a')!;
      expect(a.width).toBe(120);
      expect(a.data).toEqual({ label: 'A', extra: 1 });
    }
  });

  it('updateEdge then updateEdgeData on the same edge in one tick both take effect', async () => {
    const { fixture, inst, flow, host } = setup();
    flow.updateEdge('e1', { label: 'L' });
    flow.updateEdgeData('e1', { weight: 2 });
    await flushed();
    fixture.detectChanges();

    // The two queued updaters compose into one replace change.
    expect(host.edgeChangesets.map((c) => c.toArray())).toEqual([
      [{ id: 'e1', type: 'replace', item: { id: 'e1', source: 'a', target: 'b', label: 'L', data: { weight: 2 } } }],
    ]);
    for (const edges of [host.edges(), inst.store.edges()]) {
      expect(edges[0].label).toBe('L');
      expect(edges[0].data).toEqual({ weight: 2 });
    }
  });
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

@Component({
  standalone: true,
  imports: [NgFlowComponent],
  template: `<ng-flow [nodes]="nodes()" (nodesChange)="nodes.set($event.applyTo(nodes()))" />`,
})
class ApplyingControlledHostComponent {
  readonly seed: Node[] = deepFreeze([
    { id: 'a', position: { x: 0, y: 0 }, data: { label: 'A' } },
    { id: 'b', position: { x: 100, y: 100 }, data: { label: 'B' } },
  ]);
  readonly nodes = signal<Node[]>(this.seed);
}

describe('NgFlowComponent controlled host that applies (React 13)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ApplyingControlledHostComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('a selection reaches the store through the host re-bind, and the host nodes are never mutated', () => {
    const fixture = TestBed.createComponent(ApplyingControlledHostComponent);
    fixture.detectChanges();
    const inst = fixture.debugElement.query(By.directive(NgFlowComponent)).componentInstance as NgFlowComponent;
    const host = fixture.componentInstance;
    const store = inst.store;
    expect(store.hasDefaultNodes()).toBe(false);

    store.addSelectedNodes(['a']);
    // The host applied synchronously in its handler; the store has not yet.
    expect(host.nodes().find((n) => n.id === 'a')!.selected).toBe(true);
    expect(store.nodeLookup.get('a')!.selected).toBeFalsy();

    fixture.detectChanges();
    expect(store.nodes()).toBe(host.nodes());
    expect(store.nodes().find((n) => n.id === 'a')!.selected).toBe(true);
    expect(store.nodeLookup.get('a')!.selected).toBe(true);

    store.updateNodePositions(
      new Map([['b', { position: { x: 40, y: 30 }, internals: { positionAbsolute: { x: 40, y: 30 } }, measured: {} }]]),
      true,
    );
    fixture.detectChanges();
    expect(store.nodeLookup.get('b')!.position).toEqual({ x: 40, y: 30 });

    // Frozen seed objects: any in-place write by the library would have thrown.
    expect(host.seed.every((n) => Object.isFrozen(n) && Object.isFrozen(n.position))).toBe(true);
    expect(host.seed[0].selected).toBeUndefined();
    expect(host.seed[1].position).toEqual({ x: 100, y: 100 });
  });
});

@Component({
  standalone: true,
  imports: [NgFlowComponent],
  template: `<ng-flow
    [nodes]="nodes()"
    [edges]="edges()"
    (nodesChange)="nodes.set($event.applyTo(nodes()))"
    (edgesChange)="edges.set($event.applyTo(edges()))"
  />`,
})
class ApplyingControlledGroupHostComponent {
  readonly nodes = signal<Node[]>(deepFreeze([
    { id: 'g', type: 'group', position: { x: 50, y: 50 }, width: 400, height: 400, data: {} },
    { id: 'a', parentId: 'g', position: { x: 100, y: 100 }, width: 50, height: 50, data: {} },
    { id: 'b', parentId: 'g', extent: 'parent', position: { x: 200, y: 20 }, width: 50, height: 50, data: {} },
    { id: 'x', position: { x: 600, y: 0 }, data: {} },
  ] as Node[]));
  readonly edges = signal<Edge[]>(deepFreeze([
    { id: 'ab', source: 'a', target: 'b' },
    { id: 'gx', source: 'g', target: 'x' },
  ]));
}

describe('NgFlowComponent dissolveGroup in a controlled host that applies (data-loss guard)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ApplyingControlledGroupHostComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('the children survive where they are drawn; the group and its edges go; the child-to-child edge stays', async () => {
    const fixture = TestBed.createComponent(ApplyingControlledGroupHostComponent);
    fixture.detectChanges();
    const flowDe = fixture.debugElement.query(By.directive(NgFlowComponent));
    const store = (flowDe.componentInstance as NgFlowComponent).store;
    const service = flowDe.injector.get(NgFlowService);
    const host = fixture.componentInstance;
    expect(store.hasDefaultNodes()).toBe(false);
    const drawn = {
      a: { ...store.nodeLookup.get('a')!.internals.positionAbsolute },
      b: { ...store.nodeLookup.get('b')!.internals.positionAbsolute },
    };

    expect((await service.dissolveGroup('g')).sort()).toEqual(['a', 'b']);
    await flushed();
    fixture.detectChanges();

    expect(host.nodes().map((n) => [n.id, n.parentId])).toEqual([
      ['a', undefined],
      ['b', undefined],
      ['x', undefined],
    ]);
    expect(host.nodes().find((n) => n.id === 'b')!.extent).toBeUndefined();
    expect(host.edges().map((e) => e.id)).toEqual(['ab']);
    expect(store.nodes()).toBe(host.nodes());
    expect(store.nodeLookup.get('a')!.internals.positionAbsolute).toEqual(drawn.a);
    expect(store.nodeLookup.get('b')!.internals.positionAbsolute).toEqual(drawn.b);
  });
});

describe('NgFlowComponent [defaultNodes] timing', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NgFlowComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('adopts [defaultNodes] (hasDefaultNodes true) before ngAfterViewInit', () => {
    let atViewInit: { ids: string[]; hasDefaultNodes: boolean; hasDefaultEdges: boolean } | undefined;
    const original = NgFlowComponent.prototype.ngAfterViewInit;
    vi.spyOn(NgFlowComponent.prototype, 'ngAfterViewInit').mockImplementation(function (this: NgFlowComponent) {
      atViewInit = {
        ids: this.store.nodes().map((n) => n.id),
        hasDefaultNodes: this.store.hasDefaultNodes(),
        hasDefaultEdges: this.store.hasDefaultEdges(),
      };
      return original.call(this);
    });
    const fixture = TestBed.createComponent(NgFlowComponent);
    setSignalInput(fixture.componentInstance, 'defaultNodes', [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 100, y: 100 }, data: {} },
    ]);
    fixture.detectChanges();

    expect(atViewInit).toEqual({ ids: ['a', 'b'], hasDefaultNodes: true, hasDefaultEdges: false });
  });

  it('with [defaultNodes] and [nodes] both bound, [nodes] wins and changes still apply internally', () => {
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    const bound: Node[] = [{ id: 'n', position: { x: 0, y: 0 }, data: {} }];
    setSignalInput(inst, 'defaultNodes', [{ id: 'd', position: { x: 0, y: 0 }, data: {} }]);
    setSignalInput(inst, 'nodesModel', bound);
    fixture.detectChanges();

    expect(inst.store.nodes().map((n) => n.id)).toEqual(['n']);
    expect(inst.store.nodeLookup.has('d')).toBe(false);
    expect(inst.store.hasDefaultNodes()).toBe(true);

    inst.store.addSelectedNodes(['n']);
    expect(inst.store.nodeLookup.get('n')!.selected).toBe(true);
  });

  it('the initial [fitView] still drains for explicit-dimension defaults', async () => {
    // Pre-measured defaults (as from a restored toObject()), so nodesInitialized
    // is true on adoption and the queued fit resolves during setPanZoom().
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    const fixture = TestBed.createComponent(NgFlowComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'fitView', true);
    setSignalInput(inst, 'defaultNodes', [
      { id: 'a', position: { x: 0, y: 0 }, measured: { width: 100, height: 50 }, data: {} },
      { id: 'b', position: { x: 600, y: 400 }, measured: { width: 100, height: 50 }, data: {} },
    ]);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));

    expect(inst.store.nodesInitialized()).toBe(true);
    expect(inst.store.fitViewQueued()).toBe(false);
    expect(inst.store.transform()).not.toEqual([0, 0, 1]);
  });
});
