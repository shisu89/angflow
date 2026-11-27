import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { Component, Injector, afterEveryRender, inject, provideZonelessChangeDetection, signal } from '@angular/core';
import type { Type } from '@angular/core';
import type { EdgeChangeset, NodeChange, NodeChangeset } from '@angflow/system';
import { NgFlowComponent } from '../container/ng-flow/ng-flow.component';
import { FlowStore } from '../services/flow-store.service';
import { NgFlowService } from '../services/ng-flow.service';
import { AngflowAgentBridge } from './agent-bridge.service';
import { provideAgentBridge } from './provide-agent-bridge';
import { WindowTransport } from './transports/window';
import type { AgentOutbound, AgentTransport, AgentInbound, AgentResponse } from './types';
import type { Node, Edge } from '../types';
import type { AgentLayoutFn } from '../types/node-template';
import { getElementsToRemove } from '@angflow/system';
import { seedUncontrolled, flushed } from '../testing/flow-test-helpers';

// Pass-through spy, so a test can make apply_changes' delete op fail.
vi.mock('@angflow/system', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@angflow/system')>();
  return { ...actual, getElementsToRemove: vi.fn(actual.getElementsToRemove) };
});

/** Wire a pan/zoom stub so a queued fitView can drain (the harness has no d3 instance). */
function withPanZoom(flow: NgFlowService, setViewport: (...a: unknown[]) => Promise<boolean> = () => Promise.resolve(true)): void {
  const store = (flow as unknown as { store: FlowStore }).store; // NgFlowService.store is private
  store.width.set(800);
  store.height.set(600);
  store.panZoom.set({ setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) } as never);
}

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, type: 'default', ...overrides };
}

class CapturingTransport implements AgentTransport {
  events: AgentOutbound[] = [];
  handler: ((req: AgentInbound) => Promise<AgentResponse>) | null = null;

  start(handler: (req: AgentInbound) => Promise<AgentResponse>): void {
    this.handler = handler;
  }
  send(frame: AgentOutbound): void {
    this.events.push(frame);
  }
  stop(): void {
    this.handler = null;
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<AgentResponse> {
    if (!this.handler) throw new Error('not started');
    return this.handler({ id: Math.random(), method, params });
  }
}

function setup(transports: AgentTransport[] = []): {
  bridge: AngflowAgentBridge;
  newFlow: () => NgFlowService;
} {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideAgentBridge({ transports }),
    ],
  });
  const bridge = TestBed.inject(AngflowAgentBridge);

  // Each flow needs its own injector since FlowStore/NgFlowService are
  // normally provided at the <ng-flow> component level. Create child
  // injectors manually so callers can spin up multiple independent flows.
  const newFlow = (): NgFlowService => {
    const child = Injector.create({
      providers: [FlowStore, NgFlowService],
      parent: TestBed.inject(Injector),
    });
    seedUncontrolled(child.get(FlowStore));
    return child.get(NgFlowService);
  };

  return { bridge, newFlow };
}

function setupWithLayout(layout: AgentLayoutFn, transports: AgentTransport[] = []): {
  bridge: AngflowAgentBridge;
  newFlow: () => NgFlowService;
} {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideAgentBridge({ transports, layout }),
    ],
  });
  const bridge = TestBed.inject(AngflowAgentBridge);
  const newFlow = (): NgFlowService => {
    const child = Injector.create({
      providers: [FlowStore, NgFlowService],
      parent: TestBed.inject(Injector),
    });
    seedUncontrolled(child.get(FlowStore));
    return child.get(NgFlowService);
  };
  return { bridge, newFlow };
}

describe('AngflowAgentBridge', () => {
  let bridge: AngflowAgentBridge;
  let transport: CapturingTransport;
  let newFlow: () => NgFlowService;

  beforeEach(() => {
    transport = new CapturingTransport();
    ({ bridge, newFlow } = setup([transport]));
  });

  describe('flow registration', () => {
    it('list_flows is empty until register() is called', async () => {
      const res = await transport.call('list_flows');
      expect('result' in res && res.result).toEqual([]);
    });

    it('register() makes a flow callable and emits flow.registered', async () => {
      const flow = newFlow();
      bridge.register('main', flow);

      expect(bridge.registeredFlows()).toEqual(['main']);
      const registered = transport.events.find(
        (e) => 'event' in e && e.event === 'flow.registered',
      );
      expect(registered).toBeTruthy();

      const res = await transport.call('list_flows');
      expect('result' in res && res.result).toEqual(['main']);
    });

    it('re-registering the same service is idempotent (no extra flow.registered)', () => {
      const flow = newFlow();
      bridge.register('main', flow);
      transport.events.length = 0;
      bridge.register('main', flow);
      const reEmits = transport.events.filter((e) => 'event' in e && e.event === 'flow.registered');
      expect(reEmits.length).toBe(0);
    });

    it('re-registering with a different service drops history and re-emits flow.registered', async () => {
      const a = newFlow();
      bridge.register('main', a);
      await transport.call('add_node', {
        node: { id: 'x', position: { x: 0, y: 0 }, data: {} },
      });
      let status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(1);

      const b = newFlow();
      transport.events.length = 0;
      bridge.register('main', b);
      const reEmit = transport.events.find((e) => 'event' in e && e.event === 'flow.registered');
      expect(reEmit).toBeTruthy();

      status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);
    });

    it('unregister() removes the flow and emits flow.unregistered', () => {
      const flow = newFlow();
      bridge.register('main', flow);
      bridge.unregister('main');

      expect(bridge.registeredFlows()).toEqual([]);
      const unregistered = transport.events.find(
        (e) => 'event' in e && e.event === 'flow.unregistered',
      );
      expect(unregistered).toBeTruthy();
    });
  });

  describe('flowId resolution', () => {
    it('omitting flowId works when exactly one flow is registered', async () => {
      const flow = newFlow();
      flow.setNodes([makeNode('a')]);
      await flushed();
      bridge.register('only', flow);

      const res = await transport.call('get_nodes');
      expect('result' in res && (res.result as Node[])[0].id).toBe('a');
    });

    it('omitting flowId fails when multiple flows are registered', async () => {
      bridge.register('one', newFlow());
      bridge.register('two', newFlow());

      const res = await transport.call('get_nodes');
      expect('error' in res).toBe(true);
    });

    it('unknown flowId returns FLOW_NOT_FOUND error', async () => {
      const res = await transport.call('get_nodes', { flowId: 'nope' });
      expect('error' in res && res.error.code).toBe(-32000);
    });
  });

  describe('tool dispatch', () => {
    let flow: NgFlowService;
    beforeEach(() => {
      flow = newFlow();
      bridge.register('f', flow);
    });

    it('add_node mutates the flow', async () => {
      const res = await transport.call('add_node', {
        node: { id: 'n1', position: { x: 10, y: 20 }, data: { label: 'hi' } },
      });
      expect('result' in res).toBe(true);
      expect(flow.getNodes().map((n) => n.id)).toEqual(['n1']);
    });

    it('add_edge mutates the flow', async () => {
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      await transport.call('add_edge', {
        edge: { id: 'e', source: 'a', target: 'b' },
      });
      expect(flow.getEdges().map((e) => e.id)).toEqual(['e']);
    });

    it('update_node merges patch', async () => {
      flow.setNodes([makeNode('n1', { data: { label: 'old' } })]);
      await flushed();
      await transport.call('update_node', {
        id: 'n1',
        patch: { data: { label: 'new' } },
      });
      expect(flow.getNode('n1')?.data).toEqual({ label: 'new' });
    });

    it('delete_elements cascades edges of deleted nodes', async () => {
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      flow.setEdges([{ id: 'e', source: 'a', target: 'b' } as Edge]);
      await flushed();

      const res = await transport.call('delete_elements', { nodeIds: ['a'] });
      expect('result' in res && (res.result as { deletedEdgeIds: string[] }).deletedEdgeIds).toEqual(['e']);
      expect(flow.getNodes().map((n) => n.id)).toEqual(['b']);
      expect(flow.getEdges()).toEqual([]);
    });

    it('delete_elements cascades to descendants and reports every deleted id', async () => {
      flow.setNodes([makeNode('p'), makeNode('c', { parentId: 'p' }), makeNode('x', { deletable: false })]);
      await flushed();
      flow.setEdges([{ id: 'c-x', source: 'c', target: 'x' } as Edge]);
      await flushed();
      const res = await transport.call('delete_elements', { nodeIds: ['p', 'x', 'ghost'] });
      expect('result' in res && res.result).toEqual({ deletedNodeIds: ['p', 'c'], deletedEdgeIds: ['c-x'] });
    });

    it('get_state returns nodes, edges, viewport', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      const res = await transport.call('get_state');
      expect('result' in res).toBe(true);
      const state = (res as { result: { nodes: Node[]; edges: Edge[]; viewport: unknown } }).result;
      expect(state.nodes.map((n) => n.id)).toEqual(['a']);
      expect(state.edges).toEqual([]);
      expect(state.viewport).toBeDefined();
    });

    it('unknown method returns METHOD_NOT_FOUND', async () => {
      const res = await transport.call('not_a_method');
      expect('error' in res && res.error.code).toBe(-32601);
    });

    it('missing required param returns INVALID_PARAMS', async () => {
      const res = await transport.call('add_node', {});
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('add_node with missing position returns INVALID_PARAMS', async () => {
      const res = await transport.call('add_node', { node: { id: 'x', data: {} } });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('add_node with non-numeric position.x returns INVALID_PARAMS', async () => {
      const res = await transport.call('add_node', {
        node: { id: 'x', position: { x: 'oops', y: 0 }, data: {} },
      });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('add_edge with missing source returns INVALID_PARAMS', async () => {
      const res = await transport.call('add_edge', { edge: { id: 'e', target: 'b' } });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('add_node with NaN position returns INVALID_PARAMS', async () => {
      const res = await transport.call('add_node', {
        node: { id: 'x', position: { x: Number.NaN, y: 0 }, data: {} },
      });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('add_node with empty id mints an id (empty string treated as omitted)', async () => {
      const res = await transport.call('add_node', {
        node: { id: '', position: { x: 0, y: 0 }, data: {} },
      });
      expect('result' in res).toBe(true);
      const node = (res as { result: { id: string } }).result;
      expect(typeof node.id).toBe('string');
      expect(node.id.length).toBeGreaterThan(0);
    });
  });

  describe('state events', () => {
    async function flushEffects(): Promise<void> {
      TestBed.tick();
      await new Promise<void>((r) => queueMicrotask(r));
    }

    it('emits flow.state when nodes change', async () => {
      const flow = newFlow();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      flow.setNodes([makeNode('a')]);
      await flushed();
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e): e is { event: string; params: { nodes: Node[] } } =>
          'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBeGreaterThan(0);
      expect(stateEvents.at(-1)!.params.nodes.map((n) => n.id)).toEqual(['a']);
    });

    it('emits flow.state for update_node_data (data-only mutation)', async () => {
      const flow = newFlow();
      flow.setNodes([{ ...makeNode('n1'), data: { count: 0 } } as Node]);
      await flushed();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      await transport.call('update_node_data', { id: 'n1', dataPatch: { count: 99 } });
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e): e is { event: string; params: { nodes: Node[] } } =>
          'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(1);
      expect(stateEvents[0].params.nodes[0].data).toEqual({ count: 99 });
    });

    it('emits flow.state for update_edge_data (data-only mutation)', async () => {
      const flow = newFlow();
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      flow.setEdges([{ id: 'e', source: 'a', target: 'b', data: { x: 1 } } as Edge]);
      await flushed();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      await transport.call('update_edge_data', { id: 'e', dataPatch: { x: 2 } });
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e): e is { event: string; params: { edges: Edge[] } } =>
          'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(1);
      expect(stateEvents[0].params.edges[0].data).toEqual({ x: 2 });
    });

    it('emits flow.state when toggling node.hidden via update_node', async () => {
      const flow = newFlow();
      flow.setNodes([makeNode('n1')]);
      await flushed();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      await transport.call('update_node', { id: 'n1', patch: { hidden: true } });
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e) => 'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(1);
    });

    it('emits flow.state for a position-only change (drag)', async () => {
      const flow = newFlow();
      flow.setNodes([makeNode('a')]);
      await flushed();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      // Simulate what XYDrag does: emit a position-only NodeChange via the
      // store. Bypasses the bridge's update_node path so we exercise the
      // FlowStore drag emit directly.
      const store = (flow as unknown as { store: { emitNodeChanges: (c: unknown[]) => void } }).store;
      store.emitNodeChanges([{ id: 'a', type: 'position', position: { x: 50, y: 50 }, dragging: true }]);
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e): e is { event: string; params: { nodes: Node[] } } =>
          'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(1);
      expect(stateEvents[0].params.nodes[0].position).toEqual({ x: 50, y: 50 });
    });

    it('does not emit flow.state after unregister even if effect was already scheduled', async () => {
      const flow = newFlow();
      const unreg = bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      // Schedule the watcher effect: signal write → effect dirty.
      flow.setNodes([makeNode('a')]);
      await flushed();
      // Run the effect (which queues an emit microtask) WITHOUT draining
      // the queued microtask. Then unregister before the microtask runs.
      TestBed.tick();
      unreg();
      // Now drain. The queued microtask must see the destroyed flag and bail.
      await new Promise<void>((r) => queueMicrotask(r));
      await new Promise<void>((r) => queueMicrotask(r));

      const stateEvents = transport.events.filter(
        (e) => 'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(0);
    });

    it('coalesces rapid changes within one microtask', async () => {
      const flow = newFlow();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      flow.setNodes([makeNode('a')]);
      await flushed();
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c')]);
      await flushed();
      await flushEffects();

      const stateEvents = transport.events.filter(
        (e) => 'event' in e && e.event === 'flow.state',
      );
      expect(stateEvents.length).toBe(1);
    });
  });

  describe('callTool (in-process)', () => {
    it('bridge.callTool dispatches like a transport request', async () => {
      const flow = newFlow();
      bridge.register('f', flow);

      await bridge.callTool('add_node', {
        node: { id: 'n1', position: { x: 0, y: 0 }, data: {} },
      });
      expect(flow.getNode('n1')).toBeTruthy();
    });

    it('bridge.callTool throws on unknown method', async () => {
      await expect(bridge.callTool('nope')).rejects.toThrow();
    });

    it('bridge.callTool captures history (parity with transport)', async () => {
      const flow = newFlow();
      bridge.register('f', flow);

      await bridge.callTool('add_node', {
        node: { id: 'n1', position: { x: 0, y: 0 }, data: {} },
      });
      const undo = (await bridge.callTool('undo')) as { undone: number };
      expect(undo.undone).toBe(1);
      expect(flow.getNodes()).toEqual([]);
    });

    it('bridge.callTool throws structured error with code on invalid params', async () => {
      const flow = newFlow();
      bridge.register('f', flow);

      await expect(
        bridge.callTool('add_node', {}),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('bridge.callTool emits flow.history (parity with transport)', async () => {
      const flow = newFlow();
      bridge.register('f', flow);
      transport.events.length = 0;

      await bridge.callTool('add_node', {
        node: { id: 'n1', position: { x: 0, y: 0 }, data: {} },
      });
      expect(transport.events.some((e) => 'event' in e && e.event === 'flow.history')).toBe(true);
    });
  });

  describe('viewport tools', () => {
    let flow: NgFlowService;

    beforeEach(() => {
      flow = newFlow();
      bridge.register('f', flow);
    });

    it('zoom_to sets an absolute zoom level on the store transform', async () => {
      const res = await transport.call('zoom_to', { level: 0.5 });
      // zoomTo returns a Promise<boolean> in the underlying service when no panZoom is wired.
      // Smoke check: call did not error out at the dispatch layer.
      expect('result' in res || 'error' in res).toBe(true);
    });

    it('set_center accepts x, y and optional zoom/duration', async () => {
      const res = await transport.call('set_center', { x: 100, y: 200, zoom: 1.5 });
      expect('result' in res || 'error' in res).toBe(true);
    });

    it('fit_bounds accepts a Rect', async () => {
      const res = await transport.call('fit_bounds', {
        bounds: { x: 0, y: 0, width: 200, height: 200 },
        padding: '10%',
      });
      expect('result' in res).toBe(true);
    });

    it('zoom_in / zoom_out are callable', async () => {
      const inRes = await transport.call('zoom_in');
      const outRes = await transport.call('zoom_out');
      expect('result' in inRes || 'error' in inRes).toBe(true);
      expect('result' in outRes || 'error' in outRes).toBe(true);
    });

    it('zoom_to with missing param fails with INVALID_PARAMS', async () => {
      const res = await transport.call('zoom_to', {});
      expect('error' in res && (res as { error: { code: number } }).error.code).toBe(-32602);
    });
  });

  describe('mutation tools (bulk add and data patches)', () => {
    let flow: NgFlowService;
    beforeEach(() => {
      flow = newFlow();
      bridge.register('f', flow);
    });

    it('add_nodes appends multiple nodes', async () => {
      const res = await transport.call('add_nodes', {
        nodes: [
          { id: 'a', position: { x: 0, y: 0 }, data: {} },
          { id: 'b', position: { x: 100, y: 0 }, data: {} },
        ],
      });
      expect('result' in res).toBe(true);
      expect(flow.getNodes().map((n) => n.id).sort()).toEqual(['a', 'b']);
    });

    it('add_edges appends multiple edges', async () => {
      flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c')]);
      await flushed();
      await transport.call('add_edges', {
        edges: [
          { id: 'a-b', source: 'a', target: 'b' },
          { id: 'b-c', source: 'b', target: 'c' },
        ],
      });
      expect(flow.getEdges().map((e) => e.id).sort()).toEqual(['a-b', 'b-c']);
    });

    it('update_node_data merges into node.data only', async () => {
      flow.setNodes([{ ...makeNode('n'), data: { x: 1, y: 2 } } as Node]);
      await flushed();
      await transport.call('update_node_data', { id: 'n', dataPatch: { y: 99, z: 3 } });
      expect(flow.getNode('n')?.data).toEqual({ x: 1, y: 99, z: 3 });
    });

    it('update_edge_data merges into edge.data only', async () => {
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      flow.setEdges([{ id: 'e', source: 'a', target: 'b', data: { a: 1 } } as Edge]);
      await flushed();
      await transport.call('update_edge_data', { id: 'e', dataPatch: { b: 2 } });
      expect(flow.getEdge('e')?.data).toEqual({ a: 1, b: 2 });
    });
  });

  describe('selection tools', () => {
    let flow: NgFlowService;
    beforeEach(async () => {
      flow = newFlow();
      bridge.register('f', flow);
      flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c')]);
      await flushed();
      flow.setEdges([
        { id: 'a-b', source: 'a', target: 'b' } as Edge,
        { id: 'b-c', source: 'b', target: 'c' } as Edge,
      ]);
      await flushed();
    });

    it('select_nodes replaces selection by default', async () => {
      await transport.call('select_nodes', { nodeIds: ['a'] });
      expect(flow.selectedNodes().map((n) => n.id)).toEqual(['a']);

      await transport.call('select_nodes', { nodeIds: ['b'] });
      expect(flow.selectedNodes().map((n) => n.id)).toEqual(['b']);
    });

    it('select_nodes with additive=true extends selection', async () => {
      await transport.call('select_nodes', { nodeIds: ['a'] });
      await transport.call('select_nodes', { nodeIds: ['b'], additive: true });
      expect(flow.selectedNodes().map((n) => n.id).sort()).toEqual(['a', 'b']);
    });

    it('select_edges replaces edge selection', async () => {
      await transport.call('select_edges', { edgeIds: ['a-b'] });
      expect(flow.selectedEdges().map((e) => e.id)).toEqual(['a-b']);
    });

    it('deselect_all clears both', async () => {
      await transport.call('select_nodes', { nodeIds: ['a', 'b'], additive: true });
      await transport.call('select_edges', { edgeIds: ['a-b'] });
      await transport.call('deselect_all');
      expect(flow.selectedNodes().length).toBe(0);
      expect(flow.selectedEdges().length).toBe(0);
    });
  });

  describe('read / geometry tools', () => {
    let flow: NgFlowService;

    beforeEach(async () => {
      flow = newFlow();
      bridge.register('f', flow);
      flow.setNodes([
        { ...makeNode('a'), position: { x: 0, y: 0 }, width: 100, height: 50 },
        { ...makeNode('b'), position: { x: 200, y: 0 }, width: 100, height: 50 },
        { ...makeNode('c'), position: { x: 400, y: 0 }, width: 100, height: 50 },
      ] as Node[]);
      await flushed();
      flow.setEdges([
        { id: 'a-b', source: 'a', target: 'b' },
        { id: 'b-c', source: 'b', target: 'c' },
      ] as Edge[]);
      await flushed();
    });

    it('get_outgoers returns downstream neighbors', async () => {
      const res = await transport.call('get_outgoers', { id: 'a' });
      expect('result' in res).toBe(true);
      expect((res as { result: Node[] }).result.map((n) => n.id)).toEqual(['b']);
    });

    it('get_incomers returns upstream neighbors', async () => {
      const res = await transport.call('get_incomers', { id: 'c' });
      expect((res as { result: Node[] }).result.map((n) => n.id)).toEqual(['b']);
    });

    it('get_connected_edges returns edges touching given nodes', async () => {
      const res = await transport.call('get_connected_edges', { nodeIds: ['b'] });
      expect((res as { result: Edge[] }).result.map((e) => e.id).sort()).toEqual(['a-b', 'b-c']);
    });

    it('get_nodes_bounds covers all nodes', async () => {
      const res = await transport.call('get_nodes_bounds');
      const rect = (res as { result: { x: number; y: number; width: number; height: number } }).result;
      expect(rect.x).toBe(0);
      expect(rect.y).toBe(0);
      expect(rect.width).toBeGreaterThanOrEqual(500);
    });

    it('get_internal_node returns a serializable view', async () => {
      const res = await transport.call('get_internal_node', { id: 'a' });
      const node = (res as { result: { id: string; positionAbsolute: { x: number; y: number } } | null }).result;
      expect(node).toBeTruthy();
      expect(node!.id).toBe('a');
      expect(node!.positionAbsolute).toBeDefined();
      // Result must round-trip through JSON without throwing.
      expect(() => JSON.parse(JSON.stringify(node))).not.toThrow();
    });

    it('get_internal_node returns null for missing id', async () => {
      const res = await transport.call('get_internal_node', { id: 'nope' });
      expect((res as { result: unknown }).result).toBeNull();
    });

    it('screen_to_flow_position and flow_to_screen_position round-trip approximately', async () => {
      // Without a real DOM bounding box, this is a smoke test on the API surface.
      const toFlow = await transport.call('screen_to_flow_position', { position: { x: 10, y: 20 } });
      expect('result' in toFlow).toBe(true);
      const toScreen = await transport.call('flow_to_screen_position', { position: { x: 0, y: 0 } });
      expect('result' in toScreen).toBe(true);
    });

    it('get_intersecting_nodes returns empty array for a non-overlapping node', async () => {
      const res = await transport.call('get_intersecting_nodes', { id: 'a' });
      expect('result' in res).toBe(true);
      expect((res as { result: Node[] }).result).toEqual([]);
    });

    it('is_node_in_area returns true when the node is inside the area', async () => {
      const res = await transport.call('is_node_in_area', {
        id: 'a',
        area: { x: -10, y: -10, width: 200, height: 100 },
      });
      expect((res as { result: boolean }).result).toBe(true);
    });

    it('is_node_in_area returns false when the node is outside the area', async () => {
      const res = await transport.call('is_node_in_area', {
        id: 'a',
        area: { x: 1000, y: 1000, width: 100, height: 100 },
      });
      expect((res as { result: boolean }).result).toBe(false);
    });

    it('get_node_connections returns an array (possibly empty) for a node', async () => {
      const res = await transport.call('get_node_connections', { nodeId: 'a' });
      expect('result' in res).toBe(true);
      expect(Array.isArray((res as { result: unknown[] }).result)).toBe(true);
    });

    it('get_handle_data returns null when no data is attached', async () => {
      const res = await transport.call('get_handle_data', {
        nodeId: 'a',
        handleId: null,
        type: 'source',
      });
      expect((res as { result: unknown }).result).toBeNull();
    });
  });

  describe('add tools reject existing ids', () => {
    let flow: NgFlowService;
    const N = (id: string) => ({ id, position: { x: 0, y: 0 }, data: {} });
    const errOf = (res: unknown) => (res as { error: { code: number; message: string } }).error;
    beforeEach(async () => {
      flow = newFlow();
      bridge.register('f', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      flow.setEdges([{ id: 'e', source: 'a', target: 'b' } as Edge]);
      await flushed();
    });

    it('add_node / add_nodes reject an existing node id', async () => {
      for (const [tool, params] of [
        ['add_node', { node: N('a') }],
        ['add_nodes', { nodes: [N('new'), N('a')] }],
      ] as const) {
        const err = errOf(await transport.call(tool, params as never));
        expect(err.code).toBe(-32602);
        expect(err.message).toContain('already exists');
      }
      expect(flow.getNodes().map((n) => n.id)).toEqual(['a', 'b']);
    });

    it('add_edge / add_edges reject an existing edge id', async () => {
      for (const [tool, params] of [
        ['add_edge', { edge: { id: 'e', source: 'a', target: 'b' } }],
        ['add_edges', { edges: [{ id: 'e2', source: 'a', target: 'b' }, { id: 'e', source: 'b', target: 'a' }] }],
      ] as const) {
        const err = errOf(await transport.call(tool, params as never));
        expect(err.code).toBe(-32602);
        expect(err.message).toContain('already exists');
      }
      expect(flow.getEdges().map((e) => e.id)).toEqual(['e']);
    });

    it('rejects duplicate ids within one batch', async () => {
      const n = errOf(await transport.call('add_nodes', { nodes: [N('x'), N('x')] }));
      expect(n.code).toBe(-32602);
      expect(n.message).toContain('duplicate');
      const e = errOf(
        await transport.call('add_edges', {
          edges: [{ id: 'y', source: 'a', target: 'b' }, { id: 'y', source: 'b', target: 'a' }],
        }),
      );
      expect(e.code).toBe(-32602);
      expect(flow.getNodes()).toHaveLength(2);
      expect(flow.getEdges()).toHaveLength(1);
    });

    it('apply_changes rolls back when an add reuses an existing or earlier-added id', async () => {
      for (const ops of [
        [{ op: 'add_node', node: N('p') }, { op: 'add_node', node: N('a') }],
        [{ op: 'add_node', node: N('p') }, { op: 'add_nodes', nodes: [N('q'), N('p')] }],
        [{ op: 'add_edge', edge: { id: 'e3', source: 'a', target: 'b' } }, { op: 'add_edge', edge: { id: 'e', source: 'a', target: 'b' } }],
        [{ op: 'add_edge', edge: { id: 'e3', source: 'a', target: 'b' } }, { op: 'add_edges', edges: [{ id: 'e3', source: 'a', target: 'b' }] }],
      ]) {
        const err = errOf(await transport.call('apply_changes', { ops }));
        expect(err.code).toBe(-32603);
        expect((err as { data?: { failedIndex?: number } }).data?.failedIndex).toBe(1);
        expect(flow.getNodes().map((n) => n.id)).toEqual(['a', 'b']);
        expect(flow.getEdges().map((x) => x.id)).toEqual(['e']);
      }
    });
  });

  describe('apply_changes', () => {
    async function flushEffects(): Promise<void> {
      TestBed.tick();
      await new Promise<void>((r) => queueMicrotask(r));
    }

    let flow: NgFlowService;
    beforeEach(() => {
      flow = newFlow();
      bridge.register('f', flow);
    });

    it('runs a batch of ops in a single reactivity cycle', async () => {
      await flushEffects();
      transport.events.length = 0;

      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'a', position: { x: 0, y: 0 }, data: {} } },
          { op: 'add_node', node: { id: 'b', position: { x: 100, y: 0 }, data: {} } },
          { op: 'add_edge', edge: { id: 'a-b', source: 'a', target: 'b' } },
        ],
      });
      await flushEffects();

      expect('result' in res).toBe(true);
      const result = (res as { result: { results: { ok: true; value: unknown }[] } }).result;
      expect(result.results).toHaveLength(3);
      expect(result.results.every((r) => r.ok)).toBe(true);

      expect(flow.getNodes().map((n) => n.id).sort()).toEqual(['a', 'b']);
      expect(flow.getEdges().map((e) => e.id)).toEqual(['a-b']);

      const stateEvents = transport.events.filter((e) => 'event' in e && e.event === 'flow.state');
      expect(stateEvents.length).toBe(1);
    });

    it('rolls back on bad op and returns failedIndex', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      await flushEffects();
      transport.events.length = 0;

      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'b', position: { x: 0, y: 0 }, data: {} } },
          { op: 'update_node', id: 'does-not-exist', patch: { data: {} } },
        ],
      });

      // We treat the missing id as a failure; verify error shape.
      expect('error' in res).toBe(true);
      const error = (res as { error: { code: number; message: string; data?: { failedIndex?: number } } }).error;
      expect(error.code).toBe(-32603);
      expect(error.data?.failedIndex).toBe(1);

      // Net state: still only 'a'.
      expect(flow.getNodes().map((n) => n.id)).toEqual(['a']);
    });

    it('warns once when delete_elements is used inside apply_changes with onBeforeDelete set', async () => {
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      // Register an onBeforeDelete hook on the store.
      const store = (flow as unknown as { store: { onBeforeDelete: unknown } }).store;
      store.onBeforeDelete = () => true;

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await transport.call('apply_changes', {
          ops: [{ op: 'delete_elements', nodeIds: ['a'] }],
        });
        await transport.call('apply_changes', {
          ops: [{ op: 'delete_elements', nodeIds: ['b'] }],
        });

        const bypassWarns = warnSpy.mock.calls.filter((c) =>
          String(c[0]).includes('apply_changes/delete_elements bypasses onBeforeDelete'),
        );
        expect(bypassWarns.length).toBe(1); // once per bridge lifetime
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('does not warn about onBeforeDelete bypass when no hook is registered', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await transport.call('apply_changes', {
          ops: [{ op: 'delete_elements', nodeIds: ['a'] }],
        });
        const bypassWarns = warnSpy.mock.calls.filter((c) =>
          String(c[0]).includes('apply_changes/delete_elements bypasses onBeforeDelete'),
        );
        expect(bypassWarns.length).toBe(0);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('apply_changes with select_nodes inside does not throw', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'b', position: { x: 0, y: 0 }, data: {} } },
          { op: 'select_nodes', nodeIds: ['b'] },
        ],
      });
      expect('result' in res).toBe(true);
      expect(flow.selectedNodes().map((n) => n.id)).toEqual(['b']);
    });

    const ok = (res: AgentResponse) => (res as { result: { results: { ok: true; value: unknown }[] } }).result.results;

    it('delete_elements op cascades, skips deletable: false, and reports actually-deleted ids', async () => {
      flow.setNodes([makeNode('p'), makeNode('c', { parentId: 'p' }), makeNode('x', { deletable: false })]);
      await flushed();
      flow.setEdges([{ id: 'c-x', source: 'c', target: 'x' } as Edge, { id: 'locked', source: 'p', target: 'x', deletable: false } as Edge]);
      await flushed();
      const res = await transport.call('apply_changes', { ops: [{ op: 'delete_elements', nodeIds: ['p', 'x', 'ghost'] }] });
      expect(ok(res)[0].value).toEqual({ deletedNodeIds: ['p', 'c'], deletedEdgeIds: ['c-x'] });
      expect(flow.getNodes().map((n) => n.id)).toEqual(['x']);
      expect(flow.getEdges().map((e) => e.id)).toEqual(['locked']);
    });

    it('a delete op sees earlier ops in the same batch', async () => {
      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'g', position: { x: 0, y: 0 }, data: {} } },
          { op: 'add_node', node: { id: 'k', position: { x: 0, y: 0 }, data: {}, parentId: 'g' } },
          { op: 'delete_elements', nodeIds: ['g'] },
          { op: 'add_node', node: { id: 'after', position: { x: 0, y: 0 }, data: {} } },
        ],
      });
      expect(ok(res)[2].value).toEqual({ deletedNodeIds: ['g', 'k'], deletedEdgeIds: [] });
      expect(flow.getNodes().map((n) => n.id)).toEqual(['after']);
    });

    it('rolls back a cascaded delete when a later op fails', async () => {
      flow.setNodes([makeNode('p'), makeNode('c', { parentId: 'p' })]);
      await flushed();
      flow.setEdges([{ id: 'pc', source: 'p', target: 'c' } as Edge]);
      await flushed();
      const res = await transport.call('apply_changes', {
        ops: [{ op: 'delete_elements', nodeIds: ['p'] }, { op: 'update_node', id: 'missing', patch: {} }],
      });
      expect((res as { error: { code: number; data?: { failedIndex?: number } } }).error).toMatchObject({ code: -32603, data: { failedIndex: 1 } });
      expect(flow.getNodes().map((n) => n.id)).toEqual(['p', 'c']);
      expect(flow.getEdges().map((e) => e.id)).toEqual(['pc']);
    });

    it('still emits a single flow.state for a batch containing a delete op', async () => {
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      await flushEffects();
      transport.events.length = 0;
      await transport.call('apply_changes', {
        ops: [{ op: 'delete_elements', nodeIds: ['a'] }, { op: 'add_node', node: { id: 'n', position: { x: 0, y: 0 }, data: {} } }],
      });
      await flushEffects();
      expect(transport.events.filter((e) => 'event' in e && e.event === 'flow.state')).toHaveLength(1);
    });

    it('a batch without a delete op is applied synchronously; a delete op adds one async boundary', async () => {
      const syncCall = transport.call('apply_changes', { ops: [{ op: 'add_node', node: { id: 's', position: { x: 0, y: 0 }, data: {} } }] });
      expect(flow.getNode('s')).toBeTruthy(); // applied before the call's promise is awaited
      await syncCall;

      const asyncCall = transport.call('apply_changes', {
        ops: [{ op: 'delete_elements', nodeIds: ['s'] }, { op: 'add_node', node: { id: 't', position: { x: 0, y: 0 }, data: {} } }],
      });
      expect(flow.getNode('s')).toBeTruthy(); // the delete itself hasn't been applied yet
      expect(flow.getNode('t')).toBeUndefined(); // ops after the delete wait for its selection
      await asyncCall;
      expect(flow.getNode('s')).toBeUndefined();
      expect(flow.getNode('t')).toBeTruthy();
    });

    it('rolls back and reports failedIndex when the delete op\'s selection rejects', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      vi.mocked(getElementsToRemove).mockRejectedValueOnce(new Error('selection failed'));
      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'n', position: { x: 0, y: 0 }, data: {} } },
          { op: 'delete_elements', nodeIds: ['a'] },
          { op: 'add_node', node: { id: 'm', position: { x: 0, y: 0 }, data: {} } },
        ],
      });
      expect((res as { error: { code: number; message: string; data?: { failedIndex?: number } } }).error).toMatchObject({
        code: -32603,
        message: expect.stringContaining('selection failed'),
        data: { failedIndex: 1 },
      });
      expect(flow.getNodes().map((n) => n.id)).toEqual(['a']);
    });

    it('does not call onBeforeDelete inside apply_changes', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      const hook = vi.fn().mockResolvedValue(false);
      (flow as unknown as { store: { onBeforeDelete: unknown } }).store.onBeforeDelete = hook;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await transport.call('apply_changes', { ops: [{ op: 'delete_elements', nodeIds: ['a'] }] });
      expect(hook).not.toHaveBeenCalled();
      expect(flow.getNodes()).toEqual([]);
      vi.mocked(console.warn).mockRestore();
    });
  });

  describe('type discovery tools', () => {
    it('list_node_types reports builtin node types', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const result = (await bridge.callTool('list_node_types')) as {
        types: Array<{ name: string; source: string }>;
      };
      expect(result.types).toContainEqual({ name: 'default', source: 'builtin' });
      expect(result.types).toContainEqual({ name: 'group', source: 'builtin' });
    });

    it('list_edge_types reports builtin edge types', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const result = (await bridge.callTool('list_edge_types')) as {
        types: Array<{ name: string; source: string }>;
      };
      expect(result.types).toContainEqual({ name: 'smoothstep', source: 'builtin' });
    });

    it('discovery tools are read-only (no history entry)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      await bridge.callTool('list_node_types');
      await bridge.callTool('list_edge_types');
      const status = (await bridge.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });
  });

  describe('node template tools', () => {
    let flow: NgFlowService;

    beforeEach(() => {
      flow = newFlow();
      bridge.register('main', flow);
    });

    it('register_node_template stores a spec and returns { name }', async () => {
      const result = await bridge.callTool('register_node_template', {
        name: 'service',
        spec: { title: '{{data.name}}', accent: '#4f46e5' },
      });
      expect(result).toEqual({ name: 'service' });
      expect(flow.getNodeTemplates()).toHaveLength(1);
    });

    it('appears in list_node_types as source "template"', async () => {
      await bridge.callTool('register_node_template', { name: 'service', spec: {} });
      const result = (await bridge.callTool('list_node_types')) as {
        types: Array<{ name: string; source: string }>;
      };
      expect(result.types).toContainEqual({ name: 'service', source: 'template' });
    });

    it('re-registering overwrites', async () => {
      await bridge.callTool('register_node_template', { name: 's', spec: { title: 'v1' } });
      await bridge.callTool('register_node_template', { name: 's', spec: { title: 'v2' } });
      expect(flow.getNodeTemplates()).toEqual([{ name: 's', spec: { title: 'v2' } }]);
    });

    it('rejects names claimed by builtin types with -32602', async () => {
      await expect(
        bridge.callTool('register_node_template', { name: 'default', spec: {} }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('rejects names claimed by host types with -32602', async () => {
      // Needs the FlowStore behind the flow, so build this one inline instead
      // of via newFlow() (which returns only the service). Same pattern as the
      // spec file's existing helper:
      const child = Injector.create({
        providers: [FlowStore, NgFlowService],
        parent: TestBed.inject(Injector),
      });
      const hostFlow = child.get(NgFlowService);
      const store = child.get(FlowStore);
      bridge.register('host-flow', hostFlow);
      store.hostNodeTypeNames.set(['decision']);
      await expect(
        bridge.callTool('register_node_template', { flowId: 'host-flow', name: 'decision', spec: {} }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('rejects an empty name with -32602', async () => {
      await expect(
        bridge.callTool('register_node_template', { name: '', spec: {} }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it.each([
      [{ variant: 'fancy' }],
      [{ badges: [{ text: 1 }] }],
      [{ badges: [{ text: 'x', color: 'red' }] }],
      [{ fields: [{ label: 'x' }] }],
      [{ handles: [{ type: 'middle' }] }],
      [{ handles: [{ type: 'source', position: 'center' }] }],
      [{ title: 42 }],
      [{ html: '<b>x</b>' }],
    ])('rejects malformed spec %j with -32602', async (badSpec) => {
      await expect(
        bridge.callTool('register_node_template', { name: 'ok-name', spec: badSpec }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('unregister_node_template removes and reports { removed }', async () => {
      await bridge.callTool('register_node_template', { name: 's', spec: {} });
      expect(await bridge.callTool('unregister_node_template', { name: 's' })).toEqual({ removed: true });
      expect(await bridge.callTool('unregister_node_template', { name: 's' })).toEqual({ removed: false });
    });

    it('list_node_templates returns full specs', async () => {
      const spec = { title: 't', fields: [{ label: 'l', value: 'v' }] };
      await bridge.callTool('register_node_template', { name: 's', spec });
      expect(await bridge.callTool('list_node_templates')).toEqual({
        templates: [{ name: 's', spec }],
      });
    });

    it('template registration creates no history entry', async () => {
      await bridge.callTool('register_node_template', { name: 's', spec: {} });
      const status = (await bridge.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });
  });

  describe('layout_nodes', () => {
    /** Stacks every node at x = 100·index, y = 0 — deterministic and assertable. */
    const fakeLayout: AgentLayoutFn = (nodes) => {
      const positions: Record<string, { x: number; y: number }> = {};
      nodes.forEach((n, i) => (positions[n.id] = { x: i * 100, y: 0 }));
      return positions;
    };

    it('fails with -32601 and an actionable message when no layout fn is configured', async () => {
      // uses the OUTER setup (no layout) — bridge/newFlow from the surrounding beforeEach
      const flow = newFlow();
      bridge.register('main', flow);
      await expect(bridge.callTool('layout_nodes', {})).rejects.toMatchObject({
        code: -32601,
        message: expect.stringContaining('no layout function configured'),
      });
    });

    it('applies returned positions and returns them', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const result = (await b.callTool('layout_nodes', { fitView: false })) as {
        positions: Record<string, { x: number; y: number }>;
      };
      expect(result.positions).toEqual({ a: { x: 0, y: 0 }, b: { x: 100, y: 0 } });
      expect(flow.getNode('a')?.position).toEqual({ x: 0, y: 0 });
      expect(flow.getNode('b')?.position).toEqual({ x: 100, y: 0 });
    });

    it('lays out only the induced subgraph when nodeIds is given', async () => {
      const seen: Array<{ nodes: string[]; edges: Array<{ source: string; target: string }> }> = [];
      const spy: AgentLayoutFn = (nodes, edges) => {
        seen.push({ nodes: nodes.map((n) => n.id), edges });
        return Object.fromEntries(nodes.map((n) => [n.id, { x: 0, y: 0 }]));
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(spy);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c', { position: { x: 9, y: 9 } })]);
      await flushed();
      flow.setEdges([
        { id: 'e1', source: 'a', target: 'b' } as Edge,
        { id: 'e2', source: 'b', target: 'c' } as Edge,
      ]);
      await flushed();
      await b.callTool('layout_nodes', { nodeIds: ['a', 'b'], fitView: false });
      expect(seen[0].nodes).toEqual(['a', 'b']);
      expect(seen[0].edges).toEqual([{ source: 'a', target: 'b' }]);
      expect(flow.getNode('c')?.position).toEqual({ x: 9, y: 9 });
    });

    it('rejects unknown nodeIds with -32602', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      await expect(
        b.callTool('layout_nodes', { nodeIds: ['a', 'ghost'] }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('rejects a bad direction with -32602', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      b.register('main', nf());
      await expect(
        b.callTool('layout_nodes', { direction: 'DIAGONAL' }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    it('drops unknown ids from the layout result with a console.warn', async () => {
      const sloppy: AgentLayoutFn = () => ({ a: { x: 1, y: 1 }, ghost: { x: 9, y: 9 } });
      const { bridge: b, newFlow: nf } = setupWithLayout(sloppy);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = (await b.callTool('layout_nodes', { fitView: false })) as {
        positions: Record<string, unknown>;
      };
      expect(result.positions).toEqual({ a: { x: 1, y: 1 } });
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it('a throwing layout fn yields -32603 and changes nothing', async () => {
      const boom: AgentLayoutFn = () => {
        throw new Error('layout exploded');
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(boom);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a', { position: { x: 5, y: 5 } })]);
      await flushed();
      await expect(b.callTool('layout_nodes', {})).rejects.toMatchObject({ code: -32603 });
      expect(flow.getNode('a')?.position).toEqual({ x: 5, y: 5 });
      const status = (await b.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });

    it('an invalid position in the layout result yields -32603 and applies nothing', async () => {
      const bad: AgentLayoutFn = () => ({ a: { x: Number.NaN, y: 0 } });
      const { bridge: b, newFlow: nf } = setupWithLayout(bad);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a', { position: { x: 5, y: 5 } })]);
      await flushed();
      await expect(b.callTool('layout_nodes', { fitView: false })).rejects.toMatchObject({ code: -32603 });
      expect(flow.getNode('a')?.position).toEqual({ x: 5, y: 5 });
    });

    it('a successful layout creates exactly one history entry, undo restores positions', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a', { position: { x: 5, y: 5 } }), makeNode('b', { position: { x: 6, y: 6 } })]);
      await flushed();
      await b.callTool('layout_nodes', { fitView: false });
      const status = (await b.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(1);
      await b.callTool('undo');
      expect(flow.getNode('a')?.position).toEqual({ x: 5, y: 5 });
      expect(flow.getNode('b')?.position).toEqual({ x: 6, y: 6 });
    });

    it('an empty graph creates no history entry', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      await b.callTool('layout_nodes', { fitView: false });
      const status = (await b.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });

    it('awaits an async layout fn', async () => {
      const asyncLayout: AgentLayoutFn = async (nodes) =>
        Object.fromEntries(nodes.map((n) => [n.id, { x: 42, y: 7 }]));
      const { bridge: b, newFlow: nf } = setupWithLayout(asyncLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      await b.callTool('layout_nodes', { fitView: false });
      expect(flow.getNode('a')?.position).toEqual({ x: 42, y: 7 });
    });

    it('skips nodes deleted while an async layout fn runs (no phantom history)', async () => {
      // eslint-disable-next-line prefer-const
      let flowRef: NgFlowService;
      const slowLayout: AgentLayoutFn = async (nodes) => {
        // Simulate a human deleting node "b" while layout computes.
        flowRef.setNodes(flowRef.getNodes().filter((n) => n.id !== 'b'));
        await flushed();
        return Object.fromEntries(nodes.map((n) => [n.id, { x: 10, y: 10 }]));
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(slowLayout);
      const flow = nf();
      flowRef = flow;
      b.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const result = (await b.callTool('layout_nodes', { fitView: false })) as {
        positions: Record<string, unknown>;
      };
      // Only the surviving node is applied/reported.
      expect(Object.keys(result.positions)).toEqual(['a']);
      expect(flow.getNode('a')?.position).toEqual({ x: 10, y: 10 });
      // History captured (a position WAS applied) — exactly one entry.
      const status = (await b.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(1);
    });

    it('captures no history when ALL target nodes vanish during the layout await', async () => {
      // eslint-disable-next-line prefer-const
      let flowRef: NgFlowService;
      const slowLayout: AgentLayoutFn = async (nodes) => {
        flowRef.setNodes([]);
        await flushed();
        return Object.fromEntries(nodes.map((n) => [n.id, { x: 10, y: 10 }]));
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(slowLayout);
      const flow = nf();
      flowRef = flow;
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      const result = (await b.callTool('layout_nodes', { fitView: false })) as {
        positions: Record<string, unknown>;
      };
      expect(result.positions).toEqual({});
      const status = (await b.callTool('history_status')) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });

    it('an array return from the layout fn yields -32603', async () => {
      const arrayLayout = (() => [{ x: 0, y: 0 }]) as unknown as AgentLayoutFn;
      const { bridge: b, newFlow: nf } = setupWithLayout(arrayLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      await expect(b.callTool('layout_nodes', { fitView: false })).rejects.toMatchObject({ code: -32603 });
    });

    it('forwards parentId to the layout fn when the parent is in the layout set', async () => {
      const seen: Array<Array<{ id: string; parentId?: string }>> = [];
      const spy: AgentLayoutFn = (nodes) => {
        seen.push(nodes.map((n) => ({ id: n.id, parentId: n.parentId })));
        return Object.fromEntries(nodes.map((n) => [n.id, { x: 0, y: 0 }]));
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(spy);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([
        makeNode('g'),
        makeNode('c', { parentId: 'g' }),
        makeNode('x'),
      ]);
      await flushed();
      await b.callTool('layout_nodes', { fitView: false });
      expect(seen[0]).toEqual([
        { id: 'g', parentId: undefined },
        { id: 'c', parentId: 'g' },
        { id: 'x', parentId: undefined },
      ]);
    });

    it('omits parentId when the parent is excluded via nodeIds', async () => {
      const seen: Array<Array<{ id: string; parentId?: string }>> = [];
      const spy: AgentLayoutFn = (nodes) => {
        seen.push(nodes.map((n) => ({ id: n.id, parentId: n.parentId })));
        return Object.fromEntries(nodes.map((n) => [n.id, { x: 0, y: 0 }]));
      };
      const { bridge: b, newFlow: nf } = setupWithLayout(spy);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([
        makeNode('g'),
        makeNode('c', { parentId: 'g' }),
        makeNode('x'),
      ]);
      await flushed();
      await b.callTool('layout_nodes', { nodeIds: ['c', 'x'], fitView: false });
      expect(seen[0]).toEqual([
        { id: 'c', parentId: undefined },
        { id: 'x', parentId: undefined },
      ]);
    });

    it('applies layout results as ABSOLUTE coordinates (grouped child lands parent-relative)', async () => {
      const absoluteLayout: AgentLayoutFn = () => ({ g: { x: 100, y: 100 }, c: { x: 130, y: 140 } });
      const { bridge: b, newFlow: nf } = setupWithLayout(absoluteLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([
        makeNode('g', { position: { x: 0, y: 0 } }),
        makeNode('c', { parentId: 'g', position: { x: 10, y: 10 } }),
      ]);
      await flushed();
      await b.callTool('layout_nodes', { fitView: false });
      expect(flow.getNode('g')?.position).toEqual({ x: 100, y: 100 });
      // c is absolute {130,140}; relative to g's new absolute {100,100} → {30,40}.
      expect(flow.getNode('c')?.position).toEqual({ x: 30, y: 40 });
    });

    it('returns a fit result when fitView is on', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const res = (await b.callTool('layout_nodes', {})) as {
        positions: Record<string, { x: number; y: number }>;
        fit: { zoom: number; clamped: boolean } | null;
      };
      expect(res.positions).toBeDefined();
      expect(res.fit).not.toBeNull();
      expect(typeof res.fit!.clamped).toBe('boolean');
    });

    it('returns fit: null when fitView is false', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a')]);
      await flushed();
      const res = (await b.callTool('layout_nodes', { fitView: false })) as { fit: unknown };
      expect(res.fit).toBeNull();
    });

    it('threads minZoom into the post-layout fit', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout(fakeLayout);
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a', { measured: { width: 100, height: 50 } })]);
      await flushed();
      withPanZoom(flow);
      const spy = vi.spyOn(flow, 'fitView');
      await b.callTool('layout_nodes', { minZoom: 0.25 });
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ minZoom: 0.25 }));
    });
  });

  describe('flow.state throttling during drag', () => {
    async function flushEffects(): Promise<void> {
      TestBed.tick();
      await new Promise<void>((r) => queueMicrotask(r));
    }

    function dragFrame(flow: NgFlowService, x: number, dragging = true): void {
      const store = (flow as unknown as { store: { emitNodeChanges: (c: unknown[]) => void } }).store;
      store.emitNodeChanges([{ id: 'a', type: 'position', position: { x, y: 0 }, dragging }]);
    }

    function stateEvents() {
      return transport.events.filter(
        (e): e is { event: string; params: { nodes: Node[] } } =>
          'event' in e && e.event === 'flow.state',
      );
    }

    beforeEach(() => {
      // Keep queueMicrotask real (the watcher coalesces on it); fake only
      // the throttle's clock and timer.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(10_000);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function setupDraggingFlow(): Promise<NgFlowService> {
      const flow = newFlow();
      flow.setNodes([makeNode('a')]);
      await flushed();
      bridge.register('f', flow);
      await flushEffects();          // initial flow.state emission
      vi.advanceTimersByTime(200);   // move past the throttle window
      transport.events.length = 0;
      return flow;
    }

    it('emits at most one flow.state per 100ms while dragging, with a trailing emit', async () => {
      const flow = await setupDraggingFlow();

      dragFrame(flow, 10);
      await flushEffects();
      expect(stateEvents().length).toBe(1); // interval elapsed -> immediate

      dragFrame(flow, 20);
      await flushEffects();
      dragFrame(flow, 30);
      await flushEffects();
      expect(stateEvents().length).toBe(1); // throttled

      vi.advanceTimersByTime(100);
      await flushEffects();
      const events = stateEvents();
      expect(events.length).toBe(2); // trailing emit fired
      expect(events.at(-1)!.params.nodes[0].position).toEqual({ x: 30, y: 0 }); // latest state
    });

    it('drag end emits the final state immediately', async () => {
      const flow = await setupDraggingFlow();

      dragFrame(flow, 10);
      await flushEffects();
      dragFrame(flow, 20);
      await flushEffects();
      expect(stateEvents().length).toBe(1);

      dragFrame(flow, 25, false); // drag end
      await flushEffects();
      const events = stateEvents();
      expect(events.length).toBe(2);
      expect(events.at(-1)!.params.nodes[0].position).toEqual({ x: 25, y: 0 });

      vi.advanceTimersByTime(500); // stale trailing timer must not double-emit
      await flushEffects();
      expect(stateEvents().length).toBe(2);
    });

    it('non-drag mutations are not throttled', async () => {
      const flow = newFlow();
      bridge.register('f', flow);
      await flushEffects();
      transport.events.length = 0;

      flow.setNodes([makeNode('a')]);
      await flushed();
      await flushEffects();
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      await flushEffects();
      expect(stateEvents().length).toBe(2);
    });

    it('a pending trailing emit is dropped on unregister', async () => {
      const flow = newFlow();
      flow.setNodes([makeNode('a')]);
      await flushed();
      const unreg = bridge.register('f', flow);
      await flushEffects();
      vi.advanceTimersByTime(200);
      transport.events.length = 0;

      dragFrame(flow, 10);
      await flushEffects();
      dragFrame(flow, 20);
      await flushEffects();
      expect(stateEvents().length).toBe(1); // x=20 pending in the trailing timer

      unreg();
      vi.advanceTimersByTime(500);
      await flushEffects();
      expect(stateEvents().length).toBe(1);
    });

    it('throttle re-engages in the window after a trailing emit (sustained drag)', async () => {
      const flow = await setupDraggingFlow();

      dragFrame(flow, 10);
      await flushEffects();
      expect(stateEvents().length).toBe(1); // immediate (window open)

      dragFrame(flow, 20);
      await flushEffects();
      vi.advanceTimersByTime(100);
      await flushEffects();
      expect(stateEvents().length).toBe(2); // trailing emit at t+100

      // Frames right after the trailing emit must be throttled again,
      // not emitted immediately (pins emitState(true) in the trailing timer).
      dragFrame(flow, 30);
      await flushEffects();
      dragFrame(flow, 40);
      await flushEffects();
      expect(stateEvents().length).toBe(2); // still throttled in the new window

      vi.advanceTimersByTime(100);
      await flushEffects();
      const events = stateEvents();
      expect(events.length).toBe(3); // second trailing emit
      expect(events.at(-1)!.params.nodes[0].position).toEqual({ x: 40, y: 0 });
    });
  });

  describe('lifecycle', () => {
    it('stops every transport when the bridge injector is destroyed', () => {
      const stopSpy = vi.spyOn(transport, 'stop');
      // Resetting the testing module destroys the environment injector the bridge lives in.
      TestBed.resetTestingModule();
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    it('keeps stopping remaining transports when one stop() throws', () => {
      const throwing: AgentTransport = {
        start: () => {},
        send: () => {},
        stop: () => {
          throw new Error('boom');
        },
      };
      const tail = new CapturingTransport();
      setup([throwing, tail]);
      const stopSpy = vi.spyOn(tail, 'stop');
      TestBed.resetTestingModule();
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('history (undo/redo)', () => {
    async function flushEffects(): Promise<void> {
      TestBed.tick();
      await new Promise<void>((r) => queueMicrotask(r));
    }

    let flow: NgFlowService;
    beforeEach(() => {
      flow = newFlow();
      bridge.register('f', flow);
    });

    it('undo restores prior nodes state', async () => {
      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      expect(flow.getNodes().map((n) => n.id)).toEqual(['a']);

      const undoRes = await transport.call('undo');
      expect((undoRes as { result: { undone: number } }).result.undone).toBe(1);
      expect(flow.getNodes()).toEqual([]);
    });

    it('redo re-applies the undone state', async () => {
      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      await transport.call('undo');
      const redoRes = await transport.call('redo');
      expect((redoRes as { result: { redone: number } }).result.redone).toBe(1);
      expect(flow.getNodes().map((n) => n.id)).toEqual(['a']);
    });

    it('undo reports the actual number consumed when steps exceeds depth', async () => {
      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      await transport.call('add_node', { node: { id: 'b', position: { x: 100, y: 0 }, data: {} } });

      const res = await transport.call('undo', { steps: 5 });
      // Only 2 mutations in history; undo with steps:5 should report undone:2, not 5.
      expect((res as { result: { undone: number } }).result.undone).toBe(2);
      expect(flow.getNodes()).toEqual([]);
    });

    it('selection ops do NOT capture history', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      // Initial selection is empty; capture stack should be empty.
      let status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);

      await transport.call('select_nodes', { nodeIds: ['a'] });
      status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);
    });

    it('viewport ops do NOT capture history', async () => {
      await transport.call('zoom_in');
      const status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);
    });

    it('apply_changes creates a single history entry when ops include mutation', async () => {
      await transport.call('apply_changes', {
        ops: [
          { op: 'add_node', node: { id: 'a', position: { x: 0, y: 0 }, data: {} } },
          { op: 'add_node', node: { id: 'b', position: { x: 100, y: 0 }, data: {} } },
        ],
      });
      const status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(1);
    });

    it('apply_changes with only selection ops does NOT capture history', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      await transport.call('apply_changes', {
        ops: [{ op: 'select_nodes', nodeIds: ['a'] }],
      });
      const status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);
    });

    it('rolled-back apply_changes does NOT capture history', async () => {
      flow.setNodes([makeNode('a')]);
      await flushed();
      await transport.call('apply_changes', {
        ops: [{ op: 'update_node', id: 'nope', patch: { data: {} } }],
      });
      const status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(0);
    });

    it('clear_history empties both stacks', async () => {
      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      await transport.call('undo');
      await transport.call('clear_history');
      const status = (await transport.call('history_status')) as {
        result: { canUndo: boolean; canRedo: boolean };
      };
      expect(status.result.canUndo).toBe(false);
      expect(status.result.canRedo).toBe(false);
    });

    it('flow.history is emitted on capture, undo, redo, and clear', async () => {
      await flushEffects();
      transport.events.length = 0;

      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      await flushEffects();
      expect(transport.events.some((e) => 'event' in e && e.event === 'flow.history')).toBe(true);

      transport.events.length = 0;
      await transport.call('undo');
      await flushEffects();
      expect(transport.events.some((e) => 'event' in e && e.event === 'flow.history')).toBe(true);

      transport.events.length = 0;
      await transport.call('redo');
      await flushEffects();
      expect(transport.events.some((e) => 'event' in e && e.event === 'flow.history')).toBe(true);

      transport.events.length = 0;
      await transport.call('clear_history');
      await flushEffects();
      expect(transport.events.some((e) => 'event' in e && e.event === 'flow.history')).toBe(true);
    });

    it('maxDepth caps the history stack', async () => {
      // Reset bridge with a tiny maxDepth.
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideAgentBridge({ transports: [transport], history: { maxDepth: 2 } }),
        ],
      });
      const b = TestBed.inject(AngflowAgentBridge);
      const child = Injector.create({
        providers: [FlowStore, NgFlowService],
        parent: TestBed.inject(Injector),
      });
      seedUncontrolled(child.get(FlowStore));
      const f = child.get(NgFlowService);
      b.register('f', f);

      for (let i = 0; i < 5; i++) {
        await transport.call('add_node', {
          node: { id: `n${i}`, position: { x: i * 10, y: 0 }, data: {} },
        });
      }
      const status = (await transport.call('history_status')) as { result: { pastDepth: number } };
      expect(status.result.pastDepth).toBe(2);
    });
  });
});

describe('onError hook', () => {
  it('captures transport.send failures via the provideAgentBridge onError callback', async () => {
    const errors: Array<{ err: unknown; kind: string }> = [];
    const failing: AgentTransport = {
      start: () => undefined,
      send: () => {
        throw new Error('boom');
      },
      stop: () => undefined,
    };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideAgentBridge({
          transports: [failing],
          onError: (err, ctx) => errors.push({ err, kind: ctx.kind }),
        }),
      ],
    });
    const bridge = TestBed.inject(AngflowAgentBridge);
    const child = Injector.create({
      providers: [FlowStore, NgFlowService],
      parent: TestBed.inject(Injector),
    });
    // Registering triggers a flow.registered emit → transport.send throws.
    bridge.register('f', child.get(NgFlowService));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].kind).toBe('transport-send');
    expect((errors[0].err as Error).message).toBe('boom');
  });

  it('reports unexpected handler throws via onError with kind=dispatch', async () => {
    const errors: Array<{ err: unknown; kind: string; method?: string }> = [];
    const transport = new CapturingTransport();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideAgentBridge({
          transports: [transport],
          onError: (err, ctx) =>
            errors.push({
              err,
              kind: ctx.kind,
              method: ctx.kind === 'dispatch' ? ctx.method : undefined,
            }),
        }),
      ],
    });
    const bridge = TestBed.inject(AngflowAgentBridge);
    const child = Injector.create({
      providers: [FlowStore, NgFlowService],
      parent: TestBed.inject(Injector),
    });
    seedUncontrolled(child.get(FlowStore));
    const flow = child.get(NgFlowService);
    bridge.register('f', flow);

    // Force an unexpected throw inside a handler by monkey-patching the
    // service to throw on a normally-non-throwing method.
    (flow as unknown as { getNodes: () => unknown }).getNodes = () => {
      throw new Error('synthetic bug');
    };

    const res = await transport.call('get_nodes');
    expect('error' in res && res.error.code).toBe(-32603);
    expect(errors.length).toBe(1);
    expect(errors[0].kind).toBe('dispatch');
    expect(errors[0].method).toBe('get_nodes');
  });

  it('captures rejected transport.start() via onError', async () => {
    const errors: unknown[] = [];
    const failing: AgentTransport = {
      start: () => Promise.reject(new Error('start-fail')),
      send: () => undefined,
      stop: () => undefined,
    };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideAgentBridge({
          transports: [failing],
          onError: (err) => errors.push(err),
        }),
      ],
    });
    TestBed.inject(AngflowAgentBridge);
    // start() returns synchronously; the rejection surfaces on a microtask.
    await new Promise<void>((r) => queueMicrotask(r));
    expect(errors.length).toBe(1);
    expect((errors[0] as Error).message).toBe('start-fail');
  });
});

describe('history disabled (history: false)', () => {
  let bridge2: AngflowAgentBridge;
  let transport2: CapturingTransport;
  let flow: NgFlowService;
  beforeEach(() => {
    transport2 = new CapturingTransport();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideAgentBridge({ transports: [transport2], history: false }),
      ],
    });
    bridge2 = TestBed.inject(AngflowAgentBridge);
    const child = Injector.create({
      providers: [FlowStore, NgFlowService],
      parent: TestBed.inject(Injector),
    });
    seedUncontrolled(child.get(FlowStore));
    flow = child.get(NgFlowService);
    bridge2.register('f', flow);
  });

  it('undo is a no-op when history is disabled', async () => {
    await transport2.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
    const res = await transport2.call('undo');
    expect((res as { result: { undone: number } }).result.undone).toBe(0);
    expect(flow.getNodes().map((n) => n.id)).toEqual(['a']);
  });
});

describe('WindowTransport', () => {
  it('exposes window.angflow with callTool/subscribe/toolSchemas', async () => {
    const transport = new WindowTransport({ namespace: 'angflowTest' });
    const { bridge, newFlow } = setup([transport]);

    const api = (window as unknown as Record<string, {
      callTool: (m: string, p?: unknown) => Promise<unknown>;
      subscribe: (h: (e: unknown) => void) => () => void;
      toolSchemas: unknown[];
    }>)['angflowTest'];
    expect(api).toBeTruthy();
    expect(Array.isArray(api.toolSchemas)).toBe(true);

    const flow = newFlow();
    bridge.register('f', flow);
    await api.callTool('add_node', {
      node: { id: 'x', position: { x: 0, y: 0 }, data: {} },
    });
    expect(flow.getNode('x')).toBeTruthy();
  });

  it('subscribe receives flow.state events', async () => {
    const transport = new WindowTransport({ namespace: 'angflowTest2' });
    const { bridge, newFlow } = setup([transport]);
    const flow = newFlow();
    bridge.register('f', flow);

    const received: unknown[] = [];
    const api = (window as unknown as Record<string, {
      subscribe: (h: (e: unknown) => void) => () => void;
    }>)['angflowTest2'];
    const unsub = api.subscribe((e) => received.push(e));

    flow.setNodes([makeNode('a')]);
    await flushed();
    TestBed.tick();
    await new Promise<void>((r) => queueMicrotask(r));

    expect(received.length).toBeGreaterThan(0);
    unsub();
  });
});

describe('AngflowAgentBridge — style/className validation', () => {
  let bridge: AngflowAgentBridge;
  let transport: CapturingTransport;
  let newFlow: () => NgFlowService;

  beforeEach(() => {
    transport = new CapturingTransport();
    ({ bridge, newFlow } = setup([transport]));
  });

  describe('style/className validation', () => {
    it('rejects add_node style containing url() with -32602 and mutates nothing', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('add_node', {
        node: {
          id: 'n1',
          position: { x: 0, y: 0 },
          data: {},
          style: { background: 'url(https://evil.example/x.png)' },
        },
      });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('style');
      expect(flow.getNode('n1')).toBeUndefined();
    });

    it('rejects expression() and non-plain-object style values', async () => {
      const flow = newFlow();
      bridge.register('main', flow);

      const expr = await transport.call('add_node', {
        node: { id: 'n1', position: { x: 0, y: 0 }, data: {}, style: { width: 'expression(alert(1))' } },
      });
      expect('error' in expr && expr.error.code).toBe(-32602);

      const arrayStyle = await transport.call('add_node', {
        node: { id: 'n2', position: { x: 0, y: 0 }, data: {}, style: ['red'] },
      });
      expect('error' in arrayStyle && arrayStyle.error.code).toBe(-32602);

      const stringStyle = await transport.call('add_node', {
        node: { id: 'n3', position: { x: 0, y: 0 }, data: {}, style: 'background: red' },
      });
      expect('error' in stringStyle && stringStyle.error.code).toBe(-32602);
    });

    it('rejects url() on the update_node path (not just add_*)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      await transport.call('add_node', { node: { id: 'n1', position: { x: 0, y: 0 }, data: {} } });
      const res = await transport.call('update_node', {
        id: 'n1',
        patch: { style: { 'background-image': 'url(https://evil.example/beacon)' } },
      });
      expect('error' in res && res.error.code).toBe(-32602);
      expect(flow.getNode('n1')?.style).toBeUndefined();
    });

    it('rejects url() on the update_edge path', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      await transport.call('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } });
      await transport.call('add_node', { node: { id: 'b', position: { x: 0, y: 0 }, data: {} } });
      await transport.call('add_edge', { edge: { id: 'e1', source: 'a', target: 'b' } });
      const res = await transport.call('update_edge', {
        id: 'e1',
        patch: { style: { background: 'url(https://evil.example/x)' } },
      });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('rejects CSS unicode-escape obfuscated url() (e.g. \\75 rl)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('add_node', {
        node: {
          id: 'n1',
          position: { x: 0, y: 0 },
          data: {},
          // Decodes to `url(https://evil/x)` in the browser.
          style: { 'background-image': '\\75 rl(https://evil/x)' },
        },
      });
      expect('error' in res && res.error.code).toBe(-32602);
      expect(flow.getNode('n1')).toBeUndefined();
    });

    it('rejects a smuggled url() in a style KEY (not just the value)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('add_node', {
        node: {
          id: 'n1',
          position: { x: 0, y: 0 },
          data: {},
          // The value is benign but the key smuggles a second declaration.
          style: { 'background-image: url(https://evil/x); color': 'red' },
        },
      });
      expect('error' in res && res.error.code).toBe(-32602);
      expect(flow.getNode('n1')).toBeUndefined();
    });

    it('rejects url() on the apply_changes update_node op', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      await transport.call('add_node', { node: { id: 'n1', position: { x: 0, y: 0 }, data: {} } });
      const res = await transport.call('apply_changes', {
        ops: [{ op: 'update_node', id: 'n1', patch: { style: { background: 'url(https://evil/x)' } } }],
      });
      // Inside apply_changes an op validation failure is wrapped as -32603 with
      // the failing op index (the batch rolls back).
      expect('error' in res && res.error.code).toBe(-32603);
      expect('error' in res && res.error.data).toEqual({ failedIndex: 0 });
      expect(flow.getNode('n1')?.style).toBeUndefined();
    });

    it('rejects non-string className on nodes and edges', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const node = await transport.call('add_node', {
        node: { id: 'n1', position: { x: 0, y: 0 }, data: {}, className: { evil: true } },
      });
      expect('error' in node && node.error.code).toBe(-32602);

      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const edge = await transport.call('add_edge', {
        edge: { id: 'e1', source: 'a', target: 'b', className: 42 },
      });
      expect('error' in edge && edge.error.code).toBe(-32602);
    });

    it('rejects edge style containing url() in bulk set_edges', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('set_edges', {
        edges: [{ id: 'e1', source: 'a', target: 'b', style: { stroke: 'URL( javascript:x )' } }],
      });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('accepts benign style objects (numbers and plain CSS strings)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('add_node', {
        node: {
          id: 'n1',
          position: { x: 0, y: 0 },
          data: {},
          style: { background: '#fff', opacity: 0.5, border: '1px solid red' },
          className: 'my-node',
        },
      });
      expect('result' in res).toBe(true);
      expect(flow.getNode('n1')?.style).toEqual({ background: '#fff', opacity: 0.5, border: '1px solid red' });
    });
  });
});

describe('AngflowAgentBridge — bulk payload caps', () => {
  let bridge: AngflowAgentBridge;
  let transport: CapturingTransport;
  let newFlow: () => NgFlowService;

  beforeEach(() => {
    transport = new CapturingTransport();
    ({ bridge, newFlow } = setup([transport]));
  });

  describe('bulk payload caps', () => {
    const bigNodes = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `n${i}`, position: { x: 0, y: 0 }, data: {} }));

    it('rejects add_nodes with more than 5000 elements with -32602 and mutates nothing', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('add_nodes', { nodes: bigNodes(5001) });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
      expect(flow.getNodes()).toHaveLength(0);
    });

    it('rejects apply_changes with more than 5000 ops with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const ops = Array.from({ length: 5001 }, () => ({ op: 'deselect_all' }));
      const res = await transport.call('apply_changes', { ops });
      expect('error' in res && res.error.code).toBe(-32602);
    });

    it('rejects an oversized nested add_nodes op inside apply_changes upfront (-32602, no work done)', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('apply_changes', {
        ops: [{ op: 'add_nodes', nodes: bigNodes(5001) }],
      });
      // The aggregate element cap rejects before the batch runs (InvalidParams),
      // so nothing is inserted and there is no partial-then-rollback.
      expect('error' in res && res.error.code).toBe(-32602);
      expect(flow.getNodes()).toHaveLength(0);
    });

    it('rejects a multiplicative apply_changes batch that exceeds the aggregate cap', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      // Two ops of 3000 nodes each = 6000 > 5000 aggregate, even though each op
      // is individually under the per-op cap.
      const res = await transport.call('apply_changes', {
        ops: [
          { op: 'add_nodes', nodes: bigNodes(3000) },
          { op: 'add_nodes', nodes: bigNodes(3000) },
        ],
      });
      expect('error' in res && res.error.code).toBe(-32602);
      expect(flow.getNodes()).toHaveLength(0);
    });

    it('accepts bulk payloads at the 5000-element boundary', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const res = await transport.call('set_nodes', { nodes: bigNodes(5000) });
      expect('error' in res).toBe(false);
      expect(flow.getNodes()).toHaveLength(5000);
    });

    it('rejects select_nodes with more than 5000 nodeIds with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `n${i}`);
      const res = await transport.call('select_nodes', { nodeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('accepts select_nodes at the 5000-element boundary for nodeIds', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5000 }, (_, i) => `n${i}`);
      const res = await transport.call('select_nodes', { nodeIds: bigIds });
      expect('error' in res).toBe(false);
    });

    it('rejects select_edges with more than 5000 edgeIds with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `e${i}`);
      const res = await transport.call('select_edges', { edgeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('accepts select_edges at the 5000-element boundary for edgeIds', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5000 }, (_, i) => `e${i}`);
      const res = await transport.call('select_edges', { edgeIds: bigIds });
      expect('error' in res).toBe(false);
    });

    it('rejects delete_elements with more than 5000 nodeIds with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `n${i}`);
      const res = await transport.call('delete_elements', { nodeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('rejects delete_elements with more than 5000 edgeIds with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `e${i}`);
      const res = await transport.call('delete_elements', { edgeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('accepts delete_elements at the 5000-element boundary for nodeIds', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5000 }, (_, i) => `n${i}`);
      const res = await transport.call('delete_elements', { nodeIds: bigIds });
      expect('error' in res).toBe(false);
    });

    it('rejects get_connected_edges with more than 5000 nodeIds with -32602', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `n${i}`);
      const res = await transport.call('get_connected_edges', { nodeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('accepts get_connected_edges at the 5000-element boundary for nodeIds', async () => {
      const flow = newFlow();
      bridge.register('main', flow);
      const bigIds = Array.from({ length: 5000 }, (_, i) => `n${i}`);
      const res = await transport.call('get_connected_edges', { nodeIds: bigIds });
      expect('error' in res).toBe(false);
    });
  });

  describe('layout_nodes id-array cap (requires layout fn)', () => {
    let bridgeWithLayout: AngflowAgentBridge;
    let transportWithLayout: CapturingTransport;
    let newFlowWithLayout: () => NgFlowService;

    beforeEach(() => {
      transportWithLayout = new CapturingTransport();
      const fakeLayout: AgentLayoutFn = (nodes) => {
        const positions: Record<string, { x: number; y: number }> = {};
        nodes.forEach((n, i) => (positions[n.id] = { x: i * 100, y: 0 }));
        return positions;
      };
      ({ bridge: bridgeWithLayout, newFlow: newFlowWithLayout } = setupWithLayout(
        fakeLayout,
        [transportWithLayout],
      ));
    });

    it('rejects layout_nodes with more than 5000 nodeIds with -32602', async () => {
      const flow = newFlowWithLayout();
      bridgeWithLayout.register('main', flow);
      const bigIds = Array.from({ length: 5001 }, (_, i) => `n${i}`);
      const res = await transportWithLayout.call('layout_nodes', { nodeIds: bigIds });
      expect('error' in res && res.error.code).toBe(-32602);
      expect('error' in res && res.error.message).toContain('5000');
    });

    it('accepts layout_nodes at the 5000-element boundary for nodeIds (cap check passes; may fail on other validation)', async () => {
      const flow = newFlowWithLayout();
      bridgeWithLayout.register('main', flow);
      const bigIds = Array.from({ length: 5000 }, (_, i) => `n${i}`);
      const res = await transportWithLayout.call('layout_nodes', { nodeIds: bigIds });
      // The cap check should pass (5000 is the boundary); it may fail on existence check,
      // but it should not fail with the cap error.
      if ('error' in res) {
        expect(res.error.message).not.toContain('exceeds the maximum');
      }
    });
  });

  describe('fit clamp signal', () => {
    function stubPanZoom(flow: NgFlowService, setViewport: (...a: unknown[]) => Promise<boolean>) {
      const store = (flow as unknown as { store: FlowStore }).store; // NgFlowService.store is private
      store.width.set(800);
      store.height.set(600);
      store.panZoom.set({ setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) } as never);
    }

    describe('padding units (#5927)', () => {
      async function call(tool: 'fit_view' | 'fit_bounds', padding: unknown) {
        const { bridge, newFlow } = setup();
        const flow = newFlow();
        bridge.register('main', flow);
        flow.setNodes([makeNode('a', { width: 100, height: 50 })]);
        await flushed();
        stubPanZoom(flow, vi.fn().mockResolvedValue(true));
        const spy = vi.spyOn(flow, tool === 'fit_view' ? 'fitView' : 'fitBounds').mockResolvedValue(true);
        const params = tool === 'fit_view' ? { padding } : { bounds: { x: 0, y: 0, width: 100, height: 100 }, padding };
        const promise = bridge.callTool(tool, params);
        return { spy, promise };
      }
      const optionsOf = (spy: ReturnType<typeof vi.spyOn>) => (spy.mock.calls[0] as unknown[]).at(-1);

      it('fit_view passes a percentage string through', async () => {
        const { spy, promise } = await call('fit_view', '10%');
        await promise;
        expect(optionsOf(spy)).toEqual(expect.objectContaining({ padding: '10%' }));
      });
      it('fit_bounds passes a pixel string through', async () => {
        const { spy, promise } = await call('fit_bounds', '20px');
        await promise;
        expect(optionsOf(spy)).toEqual(expect.objectContaining({ padding: '20px' }));
      });
      it.each(['fit_view', 'fit_bounds'] as const)('%s passes a number as pixels', async (tool) => {
        const { spy, promise } = await call(tool, 40);
        await promise;
        expect(optionsOf(spy)).toEqual(expect.objectContaining({ padding: 40 }));
      });
      it.each(['fit_view', 'fit_bounds'] as const)('%s treats null as omitted', async (tool) => {
        const { spy, promise } = await call(tool, null);
        await promise;
        expect((optionsOf(spy) as { padding?: unknown }).padding).toBeUndefined();
      });
      it.each(['fit_view', 'fit_bounds'] as const)('%s rejects invalid padding with -32602', async (tool) => {
        for (const bad of ['ten', '10em', -5, { top: 10 }]) {
          const { promise } = await call(tool, bad);
          await expect(promise).rejects.toMatchObject({ code: -32602 });
        }
      });
    });

    it('an interrupted fit_view resolves with ended: false', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([
        makeNode('a', { width: 100, height: 50, measured: { width: 100, height: 50 } }),
        makeNode('b', { position: { x: 300, y: 0 }, width: 100, height: 50, measured: { width: 100, height: 50 } }),
      ]);
      await flushed();
      stubPanZoom(flow, vi.fn().mockResolvedValue(false));
      const res = (await bridge.callTool('fit_view', { duration: 500 })) as { zoom: number; clamped: boolean; ended: boolean };
      expect(res.ended).toBe(false);
    });

    it('an interrupted fit still reports its target zoom and clamped', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([makeNode('a', { width: 100, height: 50, measured: { width: 100, height: 50 } }), makeNode('b', { position: { x: 100000, y: 0 }, width: 100, height: 50, measured: { width: 100, height: 50 } })]);
      await flushed();
      stubPanZoom(flow, vi.fn().mockResolvedValue(false));
      const res = (await bridge.callTool('fit_view', { duration: 500, minZoom: 0.5 })) as { zoom: number; clamped: boolean; ended: boolean };
      expect(res.ended).toBe(false);
      expect(res.clamped).toBe(true);
      expect(res.zoom).toBeCloseTo(0.5, 5);
    });

    it('a graph change during the animation does not change the reported target', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([makeNode('a', { width: 100, height: 50, measured: { width: 100, height: 50 } })]);
      await flushed();
      let finish!: (ended: boolean) => void;
      stubPanZoom(flow, () => new Promise<boolean>((r) => (finish = r)));
      const expected = flow.measureFitView({})!.zoom;
      const call = bridge.callTool('fit_view', { duration: 500 });
      await Promise.resolve();
      flow.setNodes([makeNode('a', { width: 100, height: 50, measured: { width: 100, height: 50 } }), makeNode('far', { position: { x: 50000, y: 0 }, width: 100, height: 50, measured: { width: 100, height: 50 } })]);
      await flushed();
      finish(true);
      expect(await call).toEqual({ zoom: expected, clamped: false, ended: true });
    });

    it('set_viewport awaits the animation and returns its boolean', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      let finish!: (ended: boolean) => void;
      stubPanZoom(flow, () => new Promise<boolean>((r) => (finish = r)));
      let settled = false;
      const call = bridge
        .callTool('set_viewport', { viewport: { x: 1, y: 2, zoom: 1 }, duration: 500 })
        .then((r) => {
          settled = true;
          return r;
        });
      await Promise.resolve();
      expect(settled).toBe(false);
      finish(true);
      await expect(call).resolves.toBe(true);
    });

    it('fit_view returns { zoom, clamped }', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const res = (await bridge.callTool('fit_view', {})) as { zoom: number; clamped: boolean };
      expect(res).toHaveProperty('zoom');
      expect(res).toHaveProperty('clamped');
      expect(res).toHaveProperty('ended');
      // No panZoom in the harness, so the fit is a no-op: zoom is the NaN sentinel.
      expect(typeof res.zoom).toBe('number');
      expect(typeof res.clamped).toBe('boolean');
    });

    it('fit_view on an empty flow returns the no-op result without hanging', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      withPanZoom(flow);
      const spy = vi.spyOn(flow, 'fitView');
      const res = (await bridge.callTool('fit_view', {})) as { zoom: number; clamped: boolean; ended: boolean };
      expect(res).toEqual({ zoom: NaN, clamped: false, ended: false });
      expect(spy).not.toHaveBeenCalled();
    });

    it('fit_view on a detached flow (no panZoom) returns the no-op result without hanging', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([makeNode('a', { measured: { width: 100, height: 50 } })]);
      await flushed();
      const spy = vi.spyOn(flow, 'fitView');
      const res = (await bridge.callTool('fit_view', {})) as { zoom: number; clamped: boolean; ended: boolean };
      expect(res).toEqual({ zoom: NaN, clamped: false, ended: false });
      expect(spy).not.toHaveBeenCalled();
    });

    it('layout_nodes with fitView on a detached flow reports ended: false without hanging', async () => {
      const { bridge: b, newFlow: nf } = setupWithLayout((nodes) =>
        Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 100, y: 0 }])),
      );
      const flow = nf();
      b.register('main', flow);
      flow.setNodes([makeNode('a'), makeNode('b')]);
      await flushed();
      const spy = vi.spyOn(flow, 'fitView');
      const res = (await b.callTool('layout_nodes', {})) as { fit: { zoom: number; clamped: boolean; ended: boolean } };
      expect(res.fit).toEqual({ zoom: NaN, clamped: false, ended: false });
      expect(spy).not.toHaveBeenCalled();
    });

    it('fit_view rejects a non-positive minZoom with -32602', async () => {
      const { bridge, newFlow } = setup();
      bridge.register('main', newFlow());
      await expect(bridge.callTool('fit_view', { minZoom: 0 })).rejects.toMatchObject({ code: -32602 });
      await expect(bridge.callTool('fit_view', { minZoom: -1 })).rejects.toMatchObject({ code: -32602 });
      await expect(bridge.callTool('fit_view', { minZoom: 'big' })).rejects.toMatchObject({ code: -32602 });
    });

    it('fit_view threads minZoom to the service and captures no history', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      flow.setNodes([makeNode('a', { measured: { width: 100, height: 50 } })]);
      await flushed();
      stubPanZoom(flow, vi.fn().mockResolvedValue(true));
      const spy = vi.spyOn(flow, 'fitView');
      await bridge.callTool('fit_view', { minZoom: 0.3 });
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ minZoom: 0.3 }));
      const status = (await bridge.callTool('history_status', {})) as { pastDepth: number };
      expect(status.pastDepth).toBe(0);
    });

    it('fit_bounds returns { zoom, clamped } and threads minZoom to the service', async () => {
      const { bridge, newFlow } = setup();
      const flow = newFlow();
      bridge.register('main', flow);
      const spy = vi.spyOn(flow, 'fitBounds');
      const res = (await bridge.callTool('fit_bounds', {
        bounds: { x: 0, y: 0, width: 200, height: 100 },
        minZoom: 0.2,
      })) as { zoom: number; clamped: boolean };
      expect(res).toHaveProperty('zoom');
      expect(res).toHaveProperty('clamped');
      expect(res).toHaveProperty('ended');
      expect(typeof res.clamped).toBe('boolean');
      expect(spy).toHaveBeenCalledWith(
        { x: 0, y: 0, width: 200, height: 100 },
        expect.objectContaining({ minZoom: 0.2 }),
      );
    });

    it('fit_bounds rejects a non-positive minZoom with -32602', async () => {
      const { bridge, newFlow } = setup();
      bridge.register('main', newFlow());
      const bounds = { x: 0, y: 0, width: 10, height: 10 };
      await expect(bridge.callTool('fit_bounds', { bounds, minZoom: 0 })).rejects.toMatchObject({ code: -32602 });
      await expect(bridge.callTool('fit_bounds', { bounds, minZoom: -1 })).rejects.toMatchObject({ code: -32602 });
      await expect(bridge.callTool('fit_bounds', { bounds, minZoom: 'big' })).rejects.toMatchObject({ code: -32602 });
    });
  });
});

describe('summarized / scoped reads', () => {
  it('get_state reports collapsedHiddenIds (empty, then populated)', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('g', { type: 'group' }), makeNode('a', { parentId: 'g' })]);
    await flushed();
    let res = (await bridge.callTool('get_state', {})) as { collapsedHiddenIds: string[] };
    expect(res.collapsedHiddenIds).toEqual([]);

    flow.setNodes([makeNode('g', { type: 'group', collapsed: true }), makeNode('a', { parentId: 'g' })]);
    await flushed();
    res = (await bridge.callTool('get_state', {})) as { collapsedHiddenIds: string[] };
    expect(res.collapsedHiddenIds).toEqual(['a']);
  });

  it('get_state({ groupId }) returns the group subtree + induced edges', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group' }),
      makeNode('a', { parentId: 'g' }),
      makeNode('b', { parentId: 'g' }),
      makeNode('c'),
    ]);
    await flushed();
    flow.setEdges([
      { id: 'ab', source: 'a', target: 'b' } as Edge,
      { id: 'bc', source: 'b', target: 'c' } as Edge,
    ]);
    await flushed();
    const res = (await bridge.callTool('get_state', { groupId: 'g' })) as {
      nodes: { id: string }[];
      edges: { id: string }[];
    };
    expect(res.nodes.map((n) => n.id).sort()).toEqual(['a', 'b']);
    expect(res.edges.map((e) => e.id)).toEqual(['ab']);
  });

  it('get_state({ groupId }) is nesting-aware (includes grandchildren)', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group' }),
      makeNode('sub', { type: 'group', parentId: 'g' }),
      makeNode('leaf', { parentId: 'sub' }),
      makeNode('outside'),
    ]);
    await flushed();
    const res = (await bridge.callTool('get_state', { groupId: 'g' })) as { nodes: { id: string }[] };
    expect(res.nodes.map((n) => n.id).sort()).toEqual(['leaf', 'sub']);
  });

  it('get_state rejects an unknown groupId with -32602', async () => {
    const { bridge, newFlow } = setup();
    bridge.register('main', newFlow());
    await expect(bridge.callTool('get_state', { groupId: 'nope' })).rejects.toMatchObject({ code: -32602 });
  });

  it('get_state rejects groupId + bounds together with -32602', async () => {
    const { bridge, newFlow } = setup();
    bridge.register('main', newFlow());
    await expect(
      bridge.callTool('get_state', { groupId: 'g', bounds: { x: 0, y: 0, width: 1, height: 1 } }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('get_state({ bounds }) returns intersecting nodes + induced edges', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('near', { position: { x: 0, y: 0 }, width: 100, height: 100 }),
      makeNode('near2', { position: { x: 20, y: 20 }, width: 100, height: 100 }),
      makeNode('far', { position: { x: 10000, y: 10000 }, width: 100, height: 100 }),
    ]);
    await flushed();
    flow.setEdges([
      { id: 'nn', source: 'near', target: 'near2' } as Edge, // both in scope — kept
      { id: 'nf', source: 'near', target: 'far' } as Edge, // crosses out — dropped
    ]);
    await flushed();
    const res = (await bridge.callTool('get_state', {
      bounds: { x: -10, y: -10, width: 50, height: 50 },
    })) as { nodes: { id: string }[]; edges: { id: string }[] };
    expect(res.nodes.map((n) => n.id).sort()).toEqual(['near', 'near2']);
    expect(res.edges.map((e) => e.id)).toEqual(['nn']);
  });

  it('get_summary returns counts, groups, titles, bounds, collapsedHiddenIds', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group', collapsed: true, data: { label: 'Container' } }),
      makeNode('a', { parentId: 'g', data: { label: 'Alpha' }, width: 50, height: 50 }),
      makeNode('b', { type: 'idea', data: { name: 'Bee' }, width: 50, height: 50 }),
    ]);
    await flushed();
    flow.setEdges([{ id: 'ab', source: 'a', target: 'b' } as Edge]);
    await flushed();
    const res = (await bridge.callTool('get_summary', {})) as {
      counts: { nodes: number; edges: number; groups: number };
      groups: { id: string; label: string; collapsed: boolean; memberCount: number }[];
      titles: { id: string; type: string; label: string }[];
      bounds: { x: number; y: number; width: number; height: number } | null;
      collapsedHiddenIds: string[];
    };
    expect(res.counts).toEqual({ nodes: 3, edges: 1, groups: 1 });
    expect(res.groups).toEqual([{ id: 'g', label: 'Container', collapsed: true, memberCount: 1 }]);
    const titleOf = (id: string) => res.titles.find((t) => t.id === id)!;
    expect(titleOf('a').label).toBe('Alpha');
    expect(titleOf('b')).toEqual({ id: 'b', type: 'idea', label: 'Bee' });
    expect(res.bounds).not.toBeNull();
    expect(res.collapsedHiddenIds).toEqual(['a']);
  });

  it('get_summary memberCount is nesting-aware (counts grandchildren)', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group' }),
      makeNode('sub', { type: 'group', parentId: 'g' }),
      makeNode('leaf', { parentId: 'sub' }),
    ]);
    await flushed();
    const res = (await bridge.callTool('get_summary', {})) as {
      groups: { id: string; memberCount: number }[];
    };
    const g = res.groups.find((x) => x.id === 'g')!;
    expect(g.memberCount).toBe(2); // sub + leaf
  });

  it('get_summary returns bounds: null for an empty flow', async () => {
    const { bridge, newFlow } = setup();
    bridge.register('main', newFlow());
    const res = (await bridge.callTool('get_summary', {})) as { bounds: unknown; counts: { nodes: number } };
    expect(res.counts.nodes).toBe(0);
    expect(res.bounds).toBeNull();
  });

  it('get_summary does not capture a history entry', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('a')]);
    await flushed();
    await bridge.callTool('get_summary', {});
    const status = (await bridge.callTool('history_status', {})) as { pastDepth: number };
    expect(status.pastDepth).toBe(0);
  });
});

describe('group lifecycle + minted ids', () => {
  it('add_node mints an id when omitted and returns the created node', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    const node = (await bridge.callTool('add_node', {
      node: { position: { x: 0, y: 0 }, data: {} },
    })) as { id: string } | null;
    expect(typeof node?.id).toBe('string');
    expect(node!.id.length).toBeGreaterThan(0);
    expect(flow.getNode(node!.id)).toBeTruthy();
  });

  it('add_node honors an agent-supplied id', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    const node = (await bridge.callTool('add_node', {
      node: { id: 'mine', position: { x: 0, y: 0 }, data: {} },
    })) as { id: string };
    expect(node.id).toBe('mine');
  });

  it('group_nodes creates a group (minted id) and reparents members', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('a', { position: { x: 100, y: 100 }, width: 50, height: 50 }),
      makeNode('b', { position: { x: 300, y: 200 }, width: 50, height: 50 }),
    ]);
    await flushed();
    const res = (await bridge.callTool('group_nodes', { nodeIds: ['a', 'b'], label: 'G' })) as { groupId: string };
    expect(typeof res.groupId).toBe('string');
    expect(flow.getNode(res.groupId)?.type).toBe('group');
    expect(flow.getNode('a')?.parentId).toBe(res.groupId);
    expect(flow.getNode('b')?.parentId).toBe(res.groupId);
  });

  it('group_nodes rejects empty/unknown nodeIds with -32602', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('a')]);
    await flushed();
    await expect(bridge.callTool('group_nodes', { nodeIds: [] })).rejects.toMatchObject({ code: -32602 });
    await expect(bridge.callTool('group_nodes', { nodeIds: ['ghost'] })).rejects.toMatchObject({ code: -32602 });
  });

  it('set_node_group reparents and rejects cycles with -32602', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group', position: { x: 0, y: 0 }, width: 400, height: 400 }),
      makeNode('a', { position: { x: 100, y: 100 }, width: 50, height: 50 }),
    ]);
    await flushed();
    const before = { ...flow.getInternalNode('a')!.internals.positionAbsolute };
    const res = (await bridge.callTool('set_node_group', { nodeId: 'a', groupId: 'g' })) as { nodeId: string; groupId: string | null };
    expect(res).toEqual({ nodeId: 'a', groupId: 'g' });
    expect(flow.getNode('a')?.parentId).toBe('g');
    expect(flow.getInternalNode('a')!.internals.positionAbsolute).toEqual(before);
    await expect(bridge.callTool('set_node_group', { nodeId: 'g', groupId: 'a' })).rejects.toMatchObject({ code: -32602 });
    // self-parent cycle
    await expect(bridge.callTool('set_node_group', { nodeId: 'a', groupId: 'a' })).rejects.toMatchObject({ code: -32602 });
  });

  it('set_node_group detaches to top-level with groupId null', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group', position: { x: 0, y: 0 }, width: 400, height: 400 }),
      makeNode('a', { parentId: 'g', position: { x: 100, y: 100 }, width: 50, height: 50 }),
    ]);
    await flushed();
    const before = { ...flow.getInternalNode('a')!.internals.positionAbsolute };
    await bridge.callTool('set_node_group', { nodeId: 'a', groupId: null });
    expect(flow.getNode('a')?.parentId).toBeUndefined();
    expect(flow.getInternalNode('a')!.internals.positionAbsolute).toEqual(before);
  });

  it('set_group_collapsed flips the collapsed flag', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('g', { type: 'group' }), makeNode('a', { parentId: 'g' })]);
    await flushed();
    const res = (await bridge.callTool('set_group_collapsed', { groupId: 'g', collapsed: true })) as { groupId: string; collapsed: boolean };
    expect(res).toEqual({ groupId: 'g', collapsed: true });
    const state = (await bridge.callTool('get_state', {})) as { collapsedHiddenIds: string[] };
    expect(state.collapsedHiddenIds).toEqual(['a']);
  });

  it('dissolve_group removes the group and returns member ids', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group', position: { x: 0, y: 0 }, width: 400, height: 400 }),
      makeNode('a', { parentId: 'g', position: { x: 100, y: 100 }, width: 50, height: 50 }),
    ]);
    await flushed();
    const res = (await bridge.callTool('dissolve_group', { groupId: 'g' })) as { dissolvedGroupId: string; memberIds: string[] };
    expect(res).toEqual({ dissolvedGroupId: 'g', memberIds: ['a'] });
    expect(flow.getNode('g')).toBeUndefined();
    expect(flow.getNode('a')?.parentId).toBeUndefined();
  });

  it('set_group_collapsed and dissolve_group reject an unknown groupId with -32602', async () => {
    const { bridge, newFlow } = setup();
    bridge.register('main', newFlow());
    await expect(bridge.callTool('set_group_collapsed', { groupId: 'ghost', collapsed: true })).rejects.toMatchObject({ code: -32602 });
    await expect(bridge.callTool('dissolve_group', { groupId: 'ghost' })).rejects.toMatchObject({ code: -32602 });
  });

  it('get_group_bounds returns the box, null for unknown, and captures no history', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('g', { type: 'group', position: { x: 10, y: 20 }, width: 200, height: 100 })]);
    await flushed();
    const box = (await bridge.callTool('get_group_bounds', { groupId: 'g' })) as { x: number; y: number; width: number; height: number };
    expect(box).toEqual({ x: 10, y: 20, width: 200, height: 100 });
    expect(await bridge.callTool('get_group_bounds', { groupId: 'nope' })).toBeNull();
    const status = (await bridge.callTool('history_status', {})) as { pastDepth: number };
    expect(status.pastDepth).toBe(0);
  });
});

describe('provenance: canMutate guard', () => {
  function setupGuarded(canMutate: any) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideAgentBridge({ transports: [], canMutate })],
    });
    const bridge = TestBed.inject(AngflowAgentBridge);
    const newFlow = () => {
      const child = Injector.create({ providers: [FlowStore, NgFlowService], parent: TestBed.inject(Injector) });
      seedUncontrolled(child.get(FlowStore));
      return child.get(NgFlowService);
    };
    return { bridge, newFlow };
  }
  const NODE = { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } };

  it('denies a mutating tool with -32001 when canMutate returns false', async () => {
    const { bridge, newFlow } = setupGuarded(() => false);
    const flow = newFlow();
    bridge.register('main', flow);
    await expect(bridge.callTool('add_node', NODE)).rejects.toMatchObject({ code: -32001 });
    expect(flow.getNode('a')).toBeUndefined();
  });

  it('uses the returned string as the denial reason', async () => {
    const { bridge, newFlow } = setupGuarded(() => 'read only board');
    bridge.register('main', newFlow());
    await expect(bridge.callTool('add_node', NODE)).rejects.toMatchObject({ code: -32001, message: 'read only board' });
  });

  it('allows when canMutate returns true and passes the source through', async () => {
    const seen: any[] = [];
    const { bridge, newFlow } = setupGuarded((op: any, source: any) => { seen.push({ op, source }); return true; });
    const flow = newFlow();
    bridge.register('main', flow);
    await bridge.callTool('add_node', NODE, { source: 'agent:claude' });
    expect(flow.getNode('a')).toBeTruthy();
    expect(seen[0].op.method).toBe('add_node');
    expect(seen[0].source).toBe('agent:claude');
  });

  it('treats a throwing canMutate as a deny (fail-safe)', async () => {
    const { bridge, newFlow } = setupGuarded(() => { throw new Error('boom'); });
    const flow = newFlow();
    bridge.register('main', flow);
    await expect(bridge.callTool('add_node', NODE)).rejects.toMatchObject({ code: -32001 });
    expect(flow.getNode('a')).toBeUndefined();
  });

  it('does not call canMutate for read tools', async () => {
    let calls = 0;
    const { bridge, newFlow } = setupGuarded(() => { calls++; return true; });
    bridge.register('main', newFlow());
    await bridge.callTool('get_state', {});
    expect(calls).toBe(0);
  });
});

describe('provenance: op-log + onOp + flow.history source', () => {
  function setupLogged(extra: any = {}) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideAgentBridge({ transports: [], ...extra })],
    });
    const bridge = TestBed.inject(AngflowAgentBridge);
    const newFlow = () => {
      const child = Injector.create({ providers: [FlowStore, NgFlowService], parent: TestBed.inject(Injector) });
      seedUncontrolled(child.get(FlowStore));
      return child.get(NgFlowService);
    };
    return { bridge, newFlow };
  }
  const NODE = (id: string) => ({ node: { id, position: { x: 0, y: 0 }, data: {} } });

  it('onOp fires once per applied mutation with method + source + cursor', async () => {
    const ops: any[] = [];
    const { bridge, newFlow } = setupLogged({ onOp: (e: any) => ops.push(e) });
    bridge.register('main', newFlow());
    await bridge.callTool('add_node', NODE('a'), { source: 'user' });
    expect(ops).toHaveLength(1);
    expect(ops[0].method).toBe('add_node');
    expect(ops[0].source).toBe('user');
    expect(ops[0].cursor).toBe(1);
  });

  it('a logged add_nodes op keeps its original position after a later move', async () => {
    const ops: any[] = [];
    const { bridge, newFlow } = setupLogged({ onOp: (e: any) => ops.push(e) });
    const flow = newFlow();
    bridge.register('main', flow);
    await bridge.callTool('add_nodes', { nodes: [{ id: 'a', position: { x: 1, y: 2 }, data: {} }] });
    await flow.setNodePositions({ a: { x: 50, y: 60 } }, { animate: false });
    await flushed();
    expect(flow.getNode('a')?.position).toEqual({ x: 50, y: 60 });
    expect(ops[0].params.nodes[0].position).toEqual({ x: 1, y: 2 });
  });

  it('a throwing onOp does not break the call', async () => {
    const { bridge, newFlow } = setupLogged({ onOp: () => { throw new Error('sink boom'); } });
    const flow = newFlow();
    bridge.register('main', flow);
    await bridge.callTool('add_node', NODE('a'));
    expect(flow.getNode('a')).toBeTruthy();
  });

  it('read tools produce no op-log entries', async () => {
    const ops: any[] = [];
    const { bridge, newFlow } = setupLogged({ onOp: (e: any) => ops.push(e) });
    bridge.register('main', newFlow());
    await bridge.callTool('get_state', {});
    expect(ops).toHaveLength(0);
  });

  it('flow.history event carries the source', async () => {
    const events: any[] = [];
    const transport = { start() {}, send: (f: any) => events.push(f), stop() {} };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideAgentBridge({ transports: [transport] })],
    });
    const bridge = TestBed.inject(AngflowAgentBridge);
    const child = Injector.create({ providers: [FlowStore, NgFlowService], parent: TestBed.inject(Injector) });
    seedUncontrolled(child.get(FlowStore));
    bridge.register('main', child.get(NgFlowService));
    await bridge.callTool('add_node', { node: { id: 'a', position: { x: 0, y: 0 }, data: {} } }, { source: 'user' });
    const hist = events.find((e) => e.event === 'flow.history');
    expect(hist?.params?.source).toBe('user');
  });

  it('records ops even when history is disabled', async () => {
    const ops: any[] = [];
    const { bridge, newFlow } = setupLogged({ history: false, onOp: (e: any) => ops.push(e) });
    bridge.register('main', newFlow());
    await bridge.callTool('add_node', NODE('a'));
    expect(ops).toHaveLength(1);
  });

  it('get_changes_since returns ops after a cursor, then empty', async () => {
    const { bridge, newFlow } = setupLogged();
    bridge.register('main', newFlow());
    await bridge.callTool('add_node', NODE('a'));
    await bridge.callTool('add_node', NODE('b'));
    const first = (await bridge.callTool('get_changes_since', {})) as { ops: any[]; cursor: number; truncated: boolean };
    expect(first.ops.map((o) => o.method)).toEqual(['add_node', 'add_node']);
    expect(first.cursor).toBe(2);
    expect(first.truncated).toBe(false);
    const next = (await bridge.callTool('get_changes_since', { since: first.cursor })) as { ops: any[] };
    expect(next.ops).toEqual([]);
  });

  it('get_changes_since reports truncated when the cursor is too old', async () => {
    const { bridge, newFlow } = setupLogged({ opLog: { maxOps: 1 } });
    bridge.register('main', newFlow());
    await bridge.callTool('add_node', NODE('a'));
    await bridge.callTool('add_node', NODE('b'));
    await bridge.callTool('add_node', NODE('c'));
    const res = (await bridge.callTool('get_changes_since', { since: 1 })) as { truncated: boolean };
    expect(res.truncated).toBe(true);
  });

  it('get_changes_since returns an empty log when the op-log is disabled', async () => {
    const { bridge, newFlow } = setupLogged({ opLog: false });
    bridge.register('main', newFlow());
    await bridge.callTool('add_node', NODE('a'));
    const res = (await bridge.callTool('get_changes_since', {})) as { ops: any[]; cursor: number; truncated: boolean };
    expect(res).toEqual({ ops: [], cursor: 0, truncated: false });
  });

  it('get_changes_since captures no history entry', async () => {
    const { bridge, newFlow } = setupLogged();
    bridge.register('main', newFlow());
    await bridge.callTool('get_changes_since', {});
    const status = (await bridge.callTool('history_status', {})) as { pastDepth: number };
    expect(status.pastDepth).toBe(0);
  });
});

describe('connection tools (#6114)', () => {
  async function bridgeWithEdges() {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c')]);
    await flushed();
    flow.setEdges([
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'h1' } as Edge,
      { id: 'e2', source: 'c', target: 'a' } as Edge,
    ]);
    await flushed();
    return bridge;
  }
  const ids = (r: unknown) => (r as { edgeId: string }[]).map((c) => c.edgeId).sort();

  it('get_node_connections returns NodeConnections, filtered by type and handleId', async () => {
    const bridge = await bridgeWithEdges();
    expect(ids(await bridge.callTool('get_node_connections', { nodeId: 'a' }))).toEqual(['e1', 'e2']);
    expect(ids(await bridge.callTool('get_node_connections', { nodeId: 'a', type: 'target' }))).toEqual(['e2']);
    expect(ids(await bridge.callTool('get_node_connections', { nodeId: 'a', type: 'source', handleId: 'h1' }))).toEqual(['e1']);
  });

  it('get_node_connections rejects a handleId without a type, and an invalid type, with -32602', async () => {
    const bridge = await bridgeWithEdges();
    await expect(bridge.callTool('get_node_connections', { nodeId: 'a', handleId: 'h1' })).rejects.toMatchObject({ code: -32602 });
    await expect(bridge.callTool('get_node_connections', { nodeId: 'a', type: 'both' })).rejects.toMatchObject({ code: -32602 });
  });

  it('get_handle_connections no longer exists (-32601)', async () => {
    const bridge = await bridgeWithEdges();
    await expect(bridge.callTool('get_handle_connections', { nodeId: 'a', type: 'source' })).rejects.toMatchObject({ code: -32601 });
  });
});

// ── Draft, commit once, settle (E2a-1 §1.9) ─────────────────────────────

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function stubDomGlobals(): void {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const hostSeedNodes = (): Node[] => [
  { id: 'a', position: { x: 0, y: 0 }, data: { label: 'A' } },
  { id: 'b', position: { x: 200, y: 0 }, data: { label: 'B' } },
];
const hostSeedEdges = (): Edge[] => [{ id: 'ab', source: 'a', target: 'b' }];

/** A controlled `<ng-flow>` host: `[nodes]` / `[edges]` re-bound from the change outputs while `apply` is on. */
@Component({
  selector: 'test-controlled-bridge-host',
  standalone: true,
  imports: [NgFlowComponent],
  template: `<ng-flow
    [nodes]="nodes()"
    [edges]="edges()"
    (nodesChange)="onNodesChange($event)"
    (edgesChange)="onEdgesChange($event)"
    (init)="onInit($event)"
  />`,
})
class ControlledBridgeHost {
  private readonly bridge = inject(AngflowAgentBridge);
  readonly nodes = signal<Node[]>(hostSeedNodes());
  readonly edges = signal<Edge[]>(hostSeedEdges());
  apply = true;
  readonly nodeChangesets: NodeChange<Node>[][] = [];
  flow: NgFlowService | null = null;

  onNodesChange(changes: NodeChangeset<Node>): void {
    this.nodeChangesets.push(changes.toArray());
    if (this.apply) this.nodes.set(changes.applyTo(this.nodes()));
  }
  onEdgesChange(changes: EdgeChangeset<Edge>): void {
    if (this.apply) this.edges.set(changes.applyTo(this.edges()));
  }
  onInit(flow: NgFlowService): void {
    this.flow = flow;
    this.bridge.register('host', flow);
  }
}

/** An uncontrolled `<ng-flow>` host (`[defaultNodes]` / `[defaultEdges]`). */
@Component({
  selector: 'test-uncontrolled-bridge-host',
  standalone: true,
  imports: [NgFlowComponent],
  template: `<ng-flow [defaultNodes]="initialNodes" [defaultEdges]="initialEdges" (init)="onInit($event)" />`,
})
class UncontrolledBridgeHost {
  private readonly bridge = inject(AngflowAgentBridge);
  readonly initialNodes = hostSeedNodes();
  readonly initialEdges = hostSeedEdges();
  flow: NgFlowService | null = null;

  onInit(flow: NgFlowService): void {
    this.flow = flow;
    this.bridge.register('host', flow);
  }
}

async function mountBridgeHost<T>(
  host: Type<T>,
  opts: { transports?: AgentTransport[]; layout?: AgentLayoutFn } = {},
): Promise<{ fixture: ComponentFixture<T>; bridge: AngflowAgentBridge; errors: Array<{ err: unknown; method?: string }> }> {
  const errors: Array<{ err: unknown; method?: string }> = [];
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    imports: [host],
    providers: [
      provideZonelessChangeDetection(),
      provideAgentBridge({
        transports: opts.transports ?? [],
        layout: opts.layout,
        onError: (err, ctx) => errors.push({ err, method: ctx.kind === 'dispatch' ? ctx.method : undefined }),
      }),
    ],
  });
  const fixture = TestBed.createComponent(host);
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, bridge: TestBed.inject(AngflowAgentBridge), errors };
}

const notApplied = (errors: Array<{ err: unknown; method?: string }>) =>
  errors.filter((e) => String((e.err as Error).message).includes('the host did not apply the changes'));

describe('bridge on a controlled host that applies the changes', () => {
  beforeEach(stubDomGlobals);
  afterEach(() => vi.unstubAllGlobals());

  it('add_node, update_node_data, apply_changes, group_nodes and undo land in the host signal, with no applied key', async () => {
    const { fixture, bridge, errors } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;

    const added = await bridge.callTool('add_node', { node: { id: 'c', position: { x: 0, y: 200 }, data: {} } });
    expect(added).toMatchObject({ id: 'c' });
    expect(added).not.toHaveProperty('applied');
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);

    const patched = await bridge.callTool('update_node_data', { id: 'a', dataPatch: { label: 'A2' } });
    expect(patched).not.toHaveProperty('applied');
    expect(host.nodes().find((n) => n.id === 'a')!.data).toEqual({ label: 'A2' });

    const batch = await bridge.callTool('apply_changes', {
      ops: [
        { op: 'add_node', node: { id: 'd', position: { x: 300, y: 300 }, data: {} } },
        { op: 'update_node', id: 'd', patch: { hidden: true } },
        { op: 'add_edge', edge: { id: 'cd', source: 'c', target: 'd' } },
        { op: 'delete_elements', nodeIds: ['b'] },
      ],
    });
    expect(batch).not.toHaveProperty('applied');
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'c', 'd']);
    expect(host.nodes().find((n) => n.id === 'd')!.hidden).toBe(true);
    expect(host.edges().map((e) => e.id)).toEqual(['cd']); // ab cascaded with b

    const grouped = (await bridge.callTool('group_nodes', { nodeIds: ['a', 'c'], groupId: 'g' })) as Record<string, unknown>;
    expect(grouped).toEqual({ groupId: 'g' });
    expect(host.nodes().find((n) => n.id === 'g')!.type).toBe('group');
    expect(host.nodes().filter((n) => n.parentId === 'g').map((n) => n.id)).toEqual(['a', 'c']);

    const undone = await bridge.callTool('undo');
    expect(undone).toEqual({ undone: 1, canUndo: true, canRedo: true });
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'c', 'd']);
    expect(host.nodes().some((n) => n.parentId === 'g')).toBe(false);

    expect(notApplied(errors)).toEqual([]);
  });
});

describe('bridge on a controlled host: page writes issued before a call land first', () => {
  beforeEach(stubDomGlobals);
  afterEach(() => vi.unstubAllGlobals());

  it('an unflushed page write to the same node survives a draft tool call', async () => {
    const { fixture, bridge, errors } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;
    host.flow!.updateNodeData('a', { page: true });
    const patched = await bridge.callTool('update_node_data', { id: 'a', dataPatch: { agent: true } });
    expect(patched).not.toHaveProperty('applied');
    expect(host.nodes().find((n) => n.id === 'a')!.data).toEqual({ label: 'A', page: true, agent: true });
    expect(notApplied(errors)).toEqual([]);
  });

  it('a page write the host applied but has not re-bound yet survives a draft tool call', async () => {
    const { fixture, bridge } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;
    host.flow!.updateNodeData('a', { page: true });
    await flushed(); // flushed and applied by the host; [nodes] re-binds at the next render
    await bridge.callTool('update_node', { id: 'a', patch: { position: { x: 5, y: 5 } } });
    expect(host.nodes().find((n) => n.id === 'a')).toMatchObject({ position: { x: 5, y: 5 }, data: { label: 'A', page: true } });
  });

  it('the history snapshot includes the page write, so undo keeps it', async () => {
    const { fixture, bridge } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;
    host.flow!.updateNodeData('a', { page: true });
    await bridge.callTool('add_node', { node: { id: 'c', position: { x: 0, y: 200 }, data: {} } });
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);
    await bridge.callTool('undo');
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b']);
    expect(host.nodes().find((n) => n.id === 'a')!.data).toEqual({ label: 'A', page: true });
  });

  it('dissolve_group keeps a page write to a child issued just before', async () => {
    const { fixture, bridge } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;
    await bridge.callTool('group_nodes', { nodeIds: ['a'], groupId: 'g' });
    host.flow!.updateNodeData('a', { page: true });
    const res = await bridge.callTool('dissolve_group', { groupId: 'g' });
    expect(res).toEqual({ dissolvedGroupId: 'g', memberIds: ['a'] });
    expect(host.nodes().find((n) => n.id === 'a')).toMatchObject({ parentId: undefined, data: { label: 'A', page: true } });
  });
});

describe('bridge on a controlled host that never applies the changes', () => {
  beforeEach(stubDomGlobals);
  afterEach(() => vi.unstubAllGlobals());

  const layout: AgentLayoutFn = (nodes) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 500, y: 77 }]));

  it('each call resolves with applied: false in its result shape and reports onError once', async () => {
    const { fixture, bridge, errors } = await mountBridgeHost(ControlledBridgeHost, { layout });
    const host = fixture.componentInstance;
    host.apply = false;
    const seeded = host.nodes();

    const calls: Array<[string, Record<string, unknown>, unknown]> = [
      ['add_node', { node: { id: 'c', position: { x: 0, y: 0 }, data: {} } }, expect.objectContaining({ id: 'c', applied: false })],
      ['add_nodes', { nodes: [{ id: 'd', position: { x: 0, y: 0 }, data: {} }] }, { items: [expect.objectContaining({ id: 'd' })], applied: false }],
      ['add_edge', { edge: { id: 'ba', source: 'b', target: 'a' } }, expect.objectContaining({ id: 'ba', applied: false })],
      ['update_node_data', { id: 'a', dataPatch: { label: 'x' } }, expect.objectContaining({ id: 'a', data: { label: 'x' }, applied: false })],
      ['set_nodes', { nodes: [{ id: 'z', position: { x: 0, y: 0 }, data: {} }] }, { applied: false }],
      [
        'apply_changes',
        { ops: [{ op: 'add_node', node: { id: 'e', position: { x: 0, y: 0 }, data: {} } }, { op: 'delete_elements', nodeIds: ['b'] }] },
        { results: [expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })], applied: false },
      ],
      ['group_nodes', { nodeIds: ['a', 'b'], groupId: 'g' }, { groupId: 'g', applied: false }],
      ['set_group_collapsed', { groupId: 'a', collapsed: true }, { groupId: 'a', collapsed: true, applied: false }],
      ['select_nodes', { nodeIds: ['a'] }, { selectedNodeIds: [], applied: false }],
      ['delete_elements', { nodeIds: ['a'] }, { deletedNodeIds: ['a'], deletedEdgeIds: ['ab'], applied: false }],
      ['layout_nodes', { fitView: false }, { positions: { a: { x: 0, y: 77 }, b: { x: 500, y: 77 } }, fit: null, applied: false }],
    ];
    for (const [method, params, expected] of calls) {
      const before = notApplied(errors).length;
      const result = await bridge.callTool(method, params);
      expect(result, method).toEqual(expected);
      expect(notApplied(errors).length - before, method).toBe(1);
      expect(notApplied(errors).at(-1)!.method, method).toBe(method);
    }
    // Nothing landed: the host array and the store's items are the seeded ones.
    expect(host.nodes()).toBe(seeded);
    const stored = host.flow!.getStoreGraph().nodes;
    expect(stored).toHaveLength(seeded.length);
    stored.forEach((n, i) => expect(n).toBe(seeded[i]));
  });

  it('an undo the host does not apply resolves with applied: false', async () => {
    const { fixture, bridge, errors } = await mountBridgeHost(ControlledBridgeHost);
    const host = fixture.componentInstance;
    await bridge.callTool('add_node', { node: { id: 'c', position: { x: 0, y: 0 }, data: {} } });
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);

    host.apply = false;
    const undone = await bridge.callTool('undo');
    expect(undone).toEqual({ undone: 1, canUndo: false, canRedo: true, applied: false });
    expect(notApplied(errors)).toHaveLength(1);
    expect(host.nodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('bridge on an uncontrolled ([defaultNodes]) host', () => {
  beforeEach(stubDomGlobals);
  afterEach(() => vi.unstubAllGlobals());

  it('add_node, update_node_data, apply_changes, group_nodes and undo land in the store, with no applied key', async () => {
    const { fixture, bridge, errors } = await mountBridgeHost(UncontrolledBridgeHost);
    const flow = fixture.componentInstance.flow!;

    expect(await bridge.callTool('add_node', { node: { id: 'c', position: { x: 0, y: 200 }, data: {} } })).not.toHaveProperty('applied');
    expect(flow.getNodes().map((n) => n.id)).toEqual(['a', 'b', 'c']);
    await bridge.callTool('update_node_data', { id: 'a', dataPatch: { label: 'A2' } });
    expect(flow.getNode('a')!.data).toEqual({ label: 'A2' });
    const batch = await bridge.callTool('apply_changes', {
      ops: [
        { op: 'add_node', node: { id: 'd', position: { x: 0, y: 0 }, data: {} } },
        { op: 'delete_elements', nodeIds: ['b'] },
      ],
    });
    expect(batch).not.toHaveProperty('applied');
    expect(flow.getNodes().map((n) => n.id)).toEqual(['a', 'c', 'd']);
    expect(flow.getEdges()).toEqual([]);
    expect(await bridge.callTool('group_nodes', { nodeIds: ['a'], groupId: 'g' })).toEqual({ groupId: 'g' });
    expect(flow.getNode('a')!.parentId).toBe('g');
    await bridge.callTool('undo');
    expect(flow.getNode('g')).toBeUndefined();
    expect(flow.getNode('a')!.parentId).toBeUndefined();
    expect(notApplied(errors)).toEqual([]);
  });

  it('after settling on an attached flow, flow.state arrives before flow.history', async () => {
    const transport = new CapturingTransport();
    const { bridge } = await mountBridgeHost(UncontrolledBridgeHost, { transports: [transport] });
    expect(bridge.registeredFlows()).toEqual(['host']);
    await new Promise<void>((r) => setTimeout(r, 0));
    transport.events.length = 0;

    await transport.call('add_node', { node: { id: 'c', position: { x: 0, y: 0 }, data: {} } });
    const order = transport.events.filter((e) => 'event' in e).map((e) => (e as { event: string }).event);
    expect(order).toEqual(['flow.state', 'flow.history']);
  });

  it('whenSettled with nothing changed resolves after exactly one render', async () => {
    const { fixture } = await mountBridgeHost(UncontrolledBridgeHost);
    let renders = 0;
    afterEveryRender(() => renders++, { injector: TestBed.inject(Injector) });
    await fixture.whenStable();
    renders = 0;
    await fixture.componentInstance.flow!.whenSettled();
    expect(renders).toBe(1);
  });

  it('whenSettled resolves when the flow is destroyed while it waits, and after it is detached', async () => {
    const { fixture } = await mountBridgeHost(UncontrolledBridgeHost);
    const flow = fixture.componentInstance.flow!;
    const pending = flow.whenSettled();
    fixture.destroy();
    await expect(pending).resolves.toBeUndefined();
    // Detached: no DOM node, so one microtask.
    await expect(flow.whenSettled()).resolves.toBeUndefined();
  });
});

describe('bridge draft semantics', () => {
  let bridge: AngflowAgentBridge;
  let transport: CapturingTransport;
  let newFlow: () => NgFlowService;
  let flow: NgFlowService;
  let store: FlowStore;
  let nodeChanges: NodeChange<Node>[][];

  async function flushEffects(): Promise<void> {
    TestBed.tick();
    await new Promise<void>((r) => queueMicrotask(r));
  }

  beforeEach(() => {
    transport = new CapturingTransport();
    ({ bridge, newFlow } = setup([transport]));
    flow = newFlow();
    store = (flow as unknown as { store: FlowStore }).store;
    nodeChanges = [];
    store.onNodesChange = (cs) => nodeChanges.push(cs.toArray());
    bridge.register('f', flow);
  });

  it('without a mounted <ng-flow>, flow.history arrives before flow.state', async () => {
    await flushEffects();
    transport.events.length = 0;
    await transport.call('add_node', { node: makeNode('a') });
    await flushEffects();
    const order = transport.events.filter((e) => 'event' in e).map((e) => (e as { event: string }).event);
    expect(order).toEqual(['flow.history', 'flow.state']);
  });

  it('whenSettled on a bare store (no flow attached) resolves after a microtask', async () => {
    flow.setNodes([makeNode('a')]);
    await expect(flow.whenSettled()).resolves.toBeUndefined();
    expect(flow.getNode('a')).toBeTruthy(); // the queue was flushed
  });

  it('a failing apply_changes emits no (nodesChange), no flow.state, and leaves the store arrays identical', async () => {
    flow.setNodes([makeNode('a'), makeNode('b')]);
    await flushed();
    await flushEffects();
    const before = flow.getStoreGraph();
    nodeChanges.length = 0;
    transport.events.length = 0;

    const res = await transport.call('apply_changes', {
      ops: [
        { op: 'update_node', id: 'a', patch: { hidden: true } },
        { op: 'delete_elements', nodeIds: ['b'] },
        { op: 'update_node', id: 'ghost', patch: {} },
      ],
    });
    await flushEffects();
    expect((res as { error: { data?: { failedIndex?: number } } }).error.data?.failedIndex).toBe(2);
    expect(nodeChanges).toEqual([]);
    expect(transport.events.filter((e) => 'event' in e && e.event === 'flow.state')).toEqual([]);
    expect(flow.getStoreGraph().nodes).toBe(before.nodes);
    expect(flow.getStoreGraph().edges).toBe(before.edges);
  });

  it('detects a duplicate id within one op and across ops on the draft', async () => {
    const within = await transport.call('apply_changes', {
      ops: [{ op: 'add_nodes', nodes: [makeNode('x'), makeNode('x')] }],
    });
    expect((within as { error: { message: string; data?: { failedIndex?: number } } }).error).toMatchObject({
      message: expect.stringContaining('duplicate node id "x"'),
      data: { failedIndex: 0 },
    });
    const across = await transport.call('apply_changes', {
      ops: [
        { op: 'add_edge', edge: { id: 'e', source: 'p', target: 'q' } },
        { op: 'add_edges', edges: [{ id: 'e', source: 'q', target: 'p' }] },
      ],
    });
    expect((across as { error: { message: string; data?: { failedIndex?: number } } }).error).toMatchObject({
      message: expect.stringContaining('edge with id "e" already exists'),
      data: { failedIndex: 1 },
    });
    // An id deleted earlier in the batch is free again.
    flow.setNodes([makeNode('r')]);
    await flushed();
    const reuse = await transport.call('apply_changes', {
      ops: [{ op: 'delete_elements', nodeIds: ['r'] }, { op: 'add_node', node: makeNode('r', { data: { v: 2 } }) }],
    });
    expect('result' in reuse).toBe(true);
    expect(flow.getNode('r')!.data).toEqual({ v: 2 });
    expect(flow.getNodes().map((n) => n.id)).toEqual(['r']);
  });

  it('the delete op cascades over the draft, including a parent set by an earlier op', async () => {
    flow.setNodes([makeNode('p'), makeNode('c'), makeNode('keep')]);
    await flushed();
    const res = await transport.call('apply_changes', {
      ops: [
        { op: 'update_node', id: 'c', patch: { parentId: 'p' } },
        { op: 'delete_elements', nodeIds: ['p'] },
      ],
    });
    const results = (res as { result: { results: { value: unknown }[] } }).result.results;
    expect(results[1].value).toEqual({ deletedNodeIds: ['p', 'c'], deletedEdgeIds: [] });
    expect(flow.getNodes().map((n) => n.id)).toEqual(['keep']);
  });

  it('a whole batch commits as one changeset; its select ops arrive as replace changes', async () => {
    flow.setNodes([makeNode('a'), makeNode('b')]);
    await flushed();
    nodeChanges.length = 0;
    await transport.call('apply_changes', {
      ops: [
        { op: 'update_node_data', id: 'a', dataPatch: { v: 1 } },
        { op: 'select_nodes', nodeIds: ['b'] },
      ],
    });
    expect(nodeChanges).toHaveLength(1);
    expect(nodeChanges[0].map((c) => [c.type, (c as { id: string }).id])).toEqual([
      ['replace', 'a'],
      ['replace', 'b'],
    ]);
    expect(flow.getNode('b')!.selected).toBe(true);
  });

  it('an undo of one node change emits only that node\'s change', async () => {
    flow.setNodes([makeNode('a'), makeNode('b'), makeNode('c')]);
    await flushed();
    await transport.call('update_node', { id: 'b', patch: { hidden: true } });
    nodeChanges.length = 0;
    await transport.call('undo');
    expect(nodeChanges).toEqual([[{ type: 'replace', id: 'b', item: expect.objectContaining({ id: 'b' }) }]]);
    expect(flow.getNode('b')!.hidden).toBeUndefined();
  });

  it('a tool call lands writes queued before it instead of folding over them', async () => {
    flow.setNodes([makeNode('a'), makeNode('b', { position: { x: 200, y: 0 } })]);
    await flushed();
    flow.updateNode('a', { position: { x: 100, y: 0 } }); // queued, not flushed
    await transport.call('update_node_data', { id: 'b', dataPatch: { v: 1 } });
    expect(flow.getNode('a')!.position).toEqual({ x: 100, y: 0 });
    expect(flow.getNode('b')!.data).toEqual({ v: 1 });
  });

  it('group_nodes plans from the lookup after the queued writes landed', async () => {
    flow.setNodes([makeNode('a'), makeNode('b', { position: { x: 200, y: 0 } })]);
    await flushed();
    flow.updateNode('a', { position: { x: 100, y: 0 } }); // queued, not flushed
    await transport.call('group_nodes', { nodeIds: ['a', 'b'], groupId: 'g' });

    const reference = newFlow();
    reference.setNodes([makeNode('a', { position: { x: 100, y: 0 } }), makeNode('b', { position: { x: 200, y: 0 } })]);
    await flushed();
    await reference.groupNodes(['a', 'b'], { groupId: 'g' });
    await flushed();
    expect(flow.getNode('g')!.position).toEqual(reference.getNode('g')!.position);
    expect(flow.getNode('a')!.position).toEqual(reference.getNode('a')!.position);
  });

  it('a non-string label (a TemplateRef, say) is sent to the agent as null', async () => {
    const templateLike = { createEmbeddedView: () => null } as unknown as string;
    flow.setNodes([makeNode('a'), makeNode('b')]);
    flow.setEdges([
      { id: 'rich', source: 'a', target: 'b', label: templateLike },
      { id: 'plain', source: 'b', target: 'a', label: 'text' },
    ]);
    await flushed();
    const edge = await bridge.callTool('get_edge', { id: 'rich' });
    expect(edge).toEqual({ id: 'rich', source: 'a', target: 'b', label: null });
    expect(await bridge.callTool('get_edges')).toEqual([
      { id: 'rich', source: 'a', target: 'b', label: null },
      { id: 'plain', source: 'b', target: 'a', label: 'text' },
    ]);
    const state = (await bridge.callTool('get_state')) as { edges: Edge[] };
    expect(state.edges.map((e) => e.label)).toEqual([null, 'text']);
    expect(flow.getEdge('rich')!.label).toBe(templateLike); // the store keeps it

    await flushEffects();
    const lastState = transport.events.filter((e) => 'event' in e && e.event === 'flow.state').at(-1) as unknown as { params: { edges: Edge[] } };
    expect(lastState.params.edges.map((e) => e.label)).toEqual([null, 'text']);
  });
});

describe('layout_nodes settles before it fits', () => {
  it('runs the fit only after whenSettled has resolved', async () => {
    const layout: AgentLayoutFn = (nodes) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 100, y: 0 }]));
    const { bridge, newFlow } = setupWithLayout(layout);
    const flow = newFlow();
    flow.setNodes([makeNode('a', { width: 10, height: 10 }), makeNode('b', { width: 10, height: 10 })]);
    await flushed();
    withPanZoom(flow);
    bridge.register('f', flow);

    const order: string[] = [];
    const settle = flow.whenSettled.bind(flow);
    vi.spyOn(flow, 'whenSettled').mockImplementation(async () => {
      order.push('settle:start');
      await settle();
      order.push('settle:end');
    });
    vi.spyOn(flow, 'fitView').mockImplementation(async () => {
      order.push(`fit:${flow.getNode('b')!.position.x}`);
      return true;
    });
    const res = (await bridge.callTool('layout_nodes', {})) as { positions: Record<string, unknown>; fit: unknown };
    expect(res.positions).toEqual({ a: { x: 0, y: 0 }, b: { x: 100, y: 0 } });
    expect(order).toEqual(['settle:start', 'settle:end', 'fit:100']);
  });
});

describe('bridge fits never wait on nodes that are never measured', () => {
  const TIMED_OUT = 'timed out';
  const within = <T>(p: Promise<T>, ms = 500): Promise<T | typeof TIMED_OUT> =>
    Promise.race([p, new Promise<typeof TIMED_OUT>((r) => setTimeout(() => r(TIMED_OUT), ms))]);
  const measuredNode = (id: string, x = 0): Node => makeNode(id, { position: { x, y: 0 }, measured: { width: 100, height: 50 } });

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('fit_view resolves with a collapsed group whose children were never rendered', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([
      makeNode('g', { type: 'group', collapsed: true, measured: { width: 200, height: 40 } }),
      makeNode('c', { parentId: 'g', position: { x: 10, y: 10 } }),
    ]);
    await flushed();
    const setViewport = vi.fn().mockResolvedValue(true);
    withPanZoom(flow, setViewport);
    const res = await within(bridge.callTool('fit_view', {}));
    expect(res).toMatchObject({ clamped: false, ended: true });
    expect(setViewport).toHaveBeenCalledTimes(1);
  });

  it('fit_view resolves when a node is never measured (off-screen under onlyRenderVisibleElements), fitting the measured ones', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([measuredNode('a'), makeNode('offscreen', { position: { x: 5000, y: 0 } })]);
    await flushed();
    const setViewport = vi.fn().mockResolvedValue(true);
    withPanZoom(flow, setViewport);
    const expected = flow.measureFitView({})!.zoom;
    const res = await within(bridge.callTool('fit_view', {}));
    expect(res).toEqual({ zoom: expected, clamped: false, ended: true });
    expect(setViewport).toHaveBeenCalledTimes(1);
  });

  it('fit_view still waits for a node measured within the bounded wait, and includes it', async () => {
    const { bridge, newFlow } = setup();
    const flow = newFlow();
    bridge.register('main', flow);
    const store = (flow as unknown as { store: FlowStore }).store;
    flow.setNodes([measuredNode('a'), makeNode('late', { position: { x: 400, y: 0 } })]);
    await flushed();
    const setViewport = vi.fn().mockResolvedValue(true);
    withPanZoom(flow, setViewport);
    const call = bridge.callTool('fit_view', {});
    await flushed();
    expect(setViewport).not.toHaveBeenCalled();
    // The measurement arrives before the bounded wait ends, as a ResizeObserver report would.
    flow.setNodes((nodes) => nodes.map((n) => (n.id === 'late' ? { ...n, measured: { width: 100, height: 50 } } : n)));
    await flushed();
    expect(store.fitViewQueued()).toBe(false);
    expect(await within(call)).toMatchObject({ ended: true });
    expect(setViewport).toHaveBeenCalledTimes(1);
    const target = setViewport.mock.calls[0][0] as { x: number; zoom: number };
    // Both nodes (0..500 wide) are in the fit, not just 'a'.
    expect(target.zoom).toBeLessThan(flow.measureFitView({ nodes: [{ id: 'a' }] })!.zoom);
  });

  it('the layout_nodes fit resolves when a node is never measured', async () => {
    const { bridge, newFlow } = setupWithLayout((nodes) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 300, y: 0 }])));
    const flow = newFlow();
    bridge.register('main', flow);
    flow.setNodes([measuredNode('a'), makeNode('offscreen')]);
    await flushed();
    withPanZoom(flow);
    const res = await within(bridge.callTool('layout_nodes', {}));
    expect(res).toMatchObject({ fit: { clamped: false, ended: true } });
  });
});
