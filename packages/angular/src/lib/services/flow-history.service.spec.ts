import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { Component, inject, provideZonelessChangeDetection, signal } from '@angular/core';
import type { EdgeChangeset, NodeChange, NodeChangeset } from '@angflow/system';
import { NgFlowComponent } from '../container/ng-flow/ng-flow.component';
import { FlowStore } from './flow-store.service';
import { NgFlowService } from './ng-flow.service';
import { FlowHistoryService } from './flow-history.service';
import type { Edge, Node } from '../types';
import { seedUncontrolled, flushed } from '../testing/flow-test-helpers';

function node(id: string, x = 0): Node {
  return { id, position: { x, y: 0 }, data: {} };
}

describe('FlowHistoryService', () => {
  let store: FlowStore;
  let service: NgFlowService;
  let history: FlowHistoryService;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService, FlowHistoryService],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    service = TestBed.inject(NgFlowService);
    history = TestBed.inject(FlowHistoryService);
  });

  it('canUndo and canRedo flip before the queued restore flushes', async () => {
    service.setNodes([node('a')]);
    await flushed();
    history.transaction(() => service.setNodes([node('a'), node('b')]));
    await flushed();

    expect(history.undo()).toBe(true);
    // Synchronously after undo(): flags already flipped, the store has not changed yet.
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
    expect(store.nodes().map((n) => n.id)).toEqual(['a', 'b']);
    await flushed();
    expect(store.nodes().map((n) => n.id)).toEqual(['a']);
  });

  it('starts with nothing to undo or redo', () => {
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });

  it('undoes and redoes a transactional change', async () => {
    service.setNodes([node('a')]);
    await flushed();

    history.transaction(() => service.setNodes([node('a'), node('b')]));
    await flushed();
    expect(store.nodes().map((n) => n.id)).toEqual(['a', 'b']);
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);

    expect(history.undo()).toBe(true);
    await flushed();
    expect(store.nodes().map((n) => n.id)).toEqual(['a']);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);

    expect(history.redo()).toBe(true);
    await flushed();
    expect(store.nodes().map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('a new commit clears the redo stack', async () => {
    service.setNodes([node('a')]);
    await flushed();
    history.transaction(() => service.setNodes([node('a'), node('b')]));
    await flushed();
    history.undo();
    await flushed();
    expect(history.canRedo()).toBe(true);

    history.transaction(() => service.setNodes([node('a'), node('c')]));
    await flushed();
    expect(history.canRedo()).toBe(false);
    expect(store.nodes().map((n) => n.id)).toEqual(['a', 'c']);
  });

  it('undo/redo are no-ops at the ends of the stack', async () => {
    expect(history.undo()).toBe(false);
    await flushed();
    expect(history.redo()).toBe(false);
    await flushed();
  });

  it('clear() drops both stacks', async () => {
    service.setNodes([node('a')]);
    await flushed();
    history.transaction(() => service.setNodes([node('a'), node('b')]));
    await flushed();
    history.clear();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });

  it('respects maxDepth', async () => {
    history.maxDepth = 2;
    service.setNodes([node('a')]);
    await flushed();
    history.transaction(() => service.setNodes([node('a', 1)]));
    await flushed();
    history.transaction(() => service.setNodes([node('a', 2)]));
    await flushed();
    history.transaction(() => service.setNodes([node('a', 3)]));
    await flushed();
    // Only 2 undo steps retained.
    expect(history.undo()).toBe(true);
    await flushed();
    expect(history.undo()).toBe(true);
    await flushed();
    expect(history.undo()).toBe(false);
    await flushed();
  });
});

// ── Controlled hosts (E2a-1 §1.8) ───────────────────────────────────────

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const threeNodes = (): Node[] => [node('a'), node('b', 100), node('c', 200)];

@Component({
  selector: 'test-history-controlled-host',
  standalone: true,
  imports: [NgFlowComponent],
  providers: [FlowStore, NgFlowService, FlowHistoryService],
  template: `<ng-flow
    [nodes]="nodes()"
    [edges]="edges()"
    (nodesChange)="onNodesChange($event)"
    (edgesChange)="onEdgesChange($event)"
  />`,
})
class ControlledHistoryHost {
  readonly history = inject(FlowHistoryService);
  readonly service = inject(NgFlowService);
  readonly store = inject(FlowStore);
  readonly nodes = signal<Node[]>(threeNodes());
  readonly edges = signal<Edge[]>([]);
  apply = true;
  readonly nodeChangesets: NodeChange<Node>[][] = [];

  onNodesChange(changes: NodeChangeset<Node>): void {
    this.nodeChangesets.push(changes.toArray());
    if (this.apply) this.nodes.set(changes.applyTo(this.nodes()));
  }
  onEdgesChange(changes: EdgeChangeset<Edge>): void {
    if (this.apply) this.edges.set(changes.applyTo(this.edges()));
  }
}

@Component({
  selector: 'test-history-uncontrolled-host',
  standalone: true,
  imports: [NgFlowComponent],
  providers: [FlowStore, NgFlowService, FlowHistoryService],
  template: `<ng-flow [defaultNodes]="initial" />`,
})
class UncontrolledHistoryHost {
  readonly history = inject(FlowHistoryService);
  readonly service = inject(NgFlowService);
  readonly store = inject(FlowStore);
  readonly initial = threeNodes();
}

async function mount<T>(host: new () => T): Promise<ComponentFixture<T>> {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [host], providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(host);
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return fixture;
}

const moveB = (n: Node): Node => (n.id === 'b' ? { ...n, position: { x: 500, y: 50 } } : n);

describe('FlowHistoryService in a controlled host', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', FakeResizeObserver));
  afterEach(() => vi.unstubAllGlobals());

  it('undo in a host that applies restores the host array (it was silently reverted before)', async () => {
    const fixture = await mount(ControlledHistoryHost);
    const host = fixture.componentInstance;

    host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
    await host.service.whenSettled();
    expect(host.nodes().find((n) => n.id === 'b')!.position).toEqual({ x: 500, y: 50 });

    expect(host.history.undo()).toBe(true);
    await host.service.whenSettled();
    expect(host.nodes().find((n) => n.id === 'b')!.position).toEqual({ x: 100, y: 0 });
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);

    expect(host.history.redo()).toBe(true);
    await host.service.whenSettled();
    expect(host.nodes().find((n) => n.id === 'b')!.position).toEqual({ x: 500, y: 50 });
  });

  it('undoing a one-node move of three emits exactly one replace change', async () => {
    const fixture = await mount(ControlledHistoryHost);
    const host = fixture.componentInstance;

    host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
    await host.service.whenSettled();
    host.nodeChangesets.length = 0;

    host.history.undo();
    await host.service.whenSettled();
    expect(host.nodeChangesets).toHaveLength(1);
    expect(host.nodeChangesets[0]).toHaveLength(1);
    expect(host.nodeChangesets[0][0]).toMatchObject({ type: 'replace', id: 'b' });
  });

  it('undoing a one-node move of three emits exactly one replace change in an uncontrolled flow too', async () => {
    const fixture = await mount(UncontrolledHistoryHost);
    const host = fixture.componentInstance;
    const store = host.store;
    const changes: NodeChange<Node>[][] = [];
    store.nodesChangeMiddleware.set('spy', (cs) => {
      changes.push(cs);
      return cs;
    });

    host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
    await host.service.whenSettled();
    changes.length = 0;

    host.history.undo();
    await host.service.whenSettled();
    expect(store.nodes().find((n) => n.id === 'b')!.position).toEqual({ x: 100, y: 0 });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toHaveLength(1);
    expect(changes[0][0]).toMatchObject({ type: 'replace', id: 'b' });
  });

  describe('several undos before the host re-binds (documented limitation)', () => {
    const moveC = (n: Node): Node => (n.id === 'c' ? { ...n, position: { x: 700, y: 70 } } : n);
    const positions = (nodes: Node[]) => Object.fromEntries(nodes.map((n) => [n.id, n.position]));
    const s0 = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, c: { x: 200, y: 0 } };
    const s1 = { ...s0, b: { x: 500, y: 50 } };
    const s2 = { ...s1, c: { x: 700, y: 70 } };

    async function twoSteps() {
      const fixture = await mount(ControlledHistoryHost);
      const host = fixture.componentInstance;
      host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
      await host.service.whenSettled();
      host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveC)));
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s2);
      return { host };
    }

    it('two undos in one tick reach the start, but the redo stack records the pre-undo state twice', async () => {
      const { host } = await twoSteps();
      expect(host.history.undo()).toBe(true);
      expect(host.history.undo()).toBe(true);
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s0);

      // The second undo read the store before the first restore had re-bound, so both redo
      // entries are the state before the first undo: redo skips s1.
      expect(host.history.redo()).toBe(true);
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s2);
      expect(host.history.redo()).toBe(true);
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s2);
      expect(host.history.canRedo()).toBe(false);
    });

    it('a transaction before the previous change has re-bound records a stale restore point: one undo reverts both', async () => {
      const fixture = await mount(ControlledHistoryHost);
      const host = fixture.componentInstance;
      host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
      await flushed(); // flushed and applied by the host, not re-bound yet
      host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveC)));
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s2);
      host.history.undo();
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s0);
    });

    it('waiting for a render between undos (the documented workaround) steps back and forth one change at a time', async () => {
      const { host } = await twoSteps();
      host.history.undo();
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s1);
      host.history.undo();
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s0);
      host.history.redo();
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s1);
      host.history.redo();
      await host.service.whenSettled();
      expect(positions(host.nodes())).toEqual(s2);
    });
  });

  it('undo in a frozen host (changes not applied) emits and changes nothing visible', async () => {
    const fixture = await mount(ControlledHistoryHost);
    const host = fixture.componentInstance;

    host.history.transaction(() => host.service.setNodes((ns) => ns.map(moveB)));
    await host.service.whenSettled();
    const before = host.nodes();
    host.apply = false;
    host.nodeChangesets.length = 0;

    expect(host.history.undo()).toBe(true);
    await host.service.whenSettled();
    expect(host.nodeChangesets).toHaveLength(1);
    expect(host.nodeChangesets[0]).toHaveLength(1);
    expect(host.nodes()).toBe(before);
    expect(host.store.nodes().find((n) => n.id === 'b')!.position).toEqual({ x: 500, y: 50 });
  });
});
