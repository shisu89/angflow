import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { FlowStore } from './flow-store.service';
import { NgFlowService } from './ng-flow.service';
import type { Node } from '../types';
import { seedUncontrolled, flushed } from '../testing/flow-test-helpers';

// Queued fitView (spec 1.5, upstream-gaps G12) and deferred updateNodeInternals (1.6, G11).
// Ported from packages/react/src/hooks/useReactFlow.ts:295-305 and useUpdateNodeInternals.ts:52-67.

const measured = (id: string, x = 0): Node => ({
  id,
  position: { x, y: 0 },
  data: {},
  measured: { width: 100, height: 50 },
});
const unmeasured = (id: string): Node => ({ id, position: { x: 0, y: 0 }, data: {} });

const PENDING = Symbol('pending');
/** Settle state of a promise after the current microtasks: its value, or PENDING. */
async function peek<T>(p: Promise<T>): Promise<T | typeof PENDING> {
  return Promise.race([p, Promise.resolve(PENDING as typeof PENDING)]);
}

describe('NgFlowService fitView / updateNodeInternals (queued)', () => {
  let store: FlowStore;
  let service: NgFlowService;
  let frames: FrameRequestCallback[];
  let setViewport: ReturnType<typeof vi.fn>;

  const runFrames = () => {
    const pending = frames.splice(0);
    pending.forEach((cb) => cb(0));
  };

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    service = TestBed.inject(NgFlowService);
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    store.width.set(800);
    store.height.set(600);
    setViewport = vi.fn().mockResolvedValue(true);
    store.panZoom.set({ setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) } as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fitView', () => {
    it('addNodes(n); fitView() waits until n is measured, then resolves true', async () => {
      seedUncontrolled(store);
      service.addNodes(unmeasured('a'));
      const fit = service.fitView();
      await flushed();
      runFrames();
      await flushed();
      expect(await peek(fit)).toBe(PENDING);
      expect(setViewport).not.toHaveBeenCalled();

      // The nodes are measured (what updateNodeInternals' dimension changes end in).
      store.setNodes([measured('a')]);
      expect(await fit).toBe(true);
      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    it('a controlled flow with everything measured resolves after one frame', async () => {
      store.setNodes([measured('a')]);
      const fit = service.fitView();
      await flushed();
      expect(await peek(fit)).toBe(PENDING);
      expect(frames).toHaveLength(1);
      runFrames();
      expect(await fit).toBe(true);
      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    it('an uncontrolled flow with everything measured resolves on the flush, with no frame', async () => {
      seedUncontrolled(store, [measured('a')]);
      const fit = service.fitView();
      expect(await peek(fit)).toBe(PENDING);
      await flushed();
      expect(await fit).toBe(true);
      expect(frames).toHaveLength(0);
    });

    it('three fitView() calls in one tick share one promise and fit once, with the last options', async () => {
      seedUncontrolled(store, [measured('a'), measured('b', 400)]);
      const reference = service.fitView({ padding: 0 });
      await flushed();
      await reference;
      const expected = setViewport.mock.calls[0][0];
      setViewport.mockClear();

      const p1 = service.fitView({ padding: '40%' });
      const p2 = service.fitView({ padding: '30%' });
      const p3 = service.fitView({ padding: 0 });
      expect(p2).toBe(p1);
      expect(p3).toBe(p1);
      await flushed();
      expect(await p1).toBe(true);
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport.mock.calls[0][0]).toEqual(expected);
    });

    it('before panZoom exists it resolves once setPanZoom runs (deliberate deviation)', async () => {
      store.panZoom.set(null);
      seedUncontrolled(store, [measured('a')]);
      const fit = service.fitView();
      await flushed();
      expect(await peek(fit)).toBe(PENDING);

      store.setPanZoom({ setViewport, getViewport: () => ({ x: 0, y: 0, zoom: 1 }) } as never);
      expect(await fit).toBe(true);
    });

    it('with zero nodes it stays pending (React parity)', async () => {
      seedUncontrolled(store, []);
      const fit = service.fitView();
      await flushed();
      runFrames();
      await flushed();
      expect(await peek(fit)).toBe(PENDING);
      expect(setViewport).not.toHaveBeenCalled();
    });

    describe('collapsed groups (angflow-only)', () => {
      // A collapsed group's descendants are never rendered, so never measured. They are not
      // `hidden` either, so nodesInitialized stays false; the drain must not wait for them.
      const collapsedGroup = (): Node[] => [
        { id: 'g', type: 'group', collapsed: true, position: { x: 0, y: 0 }, data: {}, measured: { width: 200, height: 40 } },
        { id: 'c', parentId: 'g', position: { x: 10, y: 10 }, data: {} },
      ];
      const drain = async () => {
        for (let i = 0; i < 3; i++) {
          await flushed();
          runFrames();
          await flushed();
        }
      };

      it('children of a collapsed group that were never measured do not keep it pending', async () => {
        seedUncontrolled(store, collapsedGroup(), []);
        expect(store.nodesInitialized()).toBe(false);
        const fit = service.fitView();
        await drain();
        expect(await peek(fit)).toBe(true);
        expect(setViewport).toHaveBeenCalledTimes(1);
      });

      it('in a controlled flow it resolves after the no-change frame', async () => {
        store.setNodes(collapsedGroup());
        const fit = service.fitView();
        await flushed();
        expect(await peek(fit)).toBe(PENDING);
        expect(frames).toHaveLength(1);
        runFrames();
        expect(await fit).toBe(true);
      });

      it('before panZoom exists it resolves once setPanZoom runs', async () => {
        const pz = store.panZoom();
        store.panZoom.set(null);
        seedUncontrolled(store, collapsedGroup(), []);
        const fit = service.fitView();
        await drain();
        expect(await peek(fit)).toBe(PENDING);
        store.setPanZoom(pz);
        await drain();
        expect(await peek(fit)).toBe(true);
      });

      it('an unmeasured node outside the collapsed group still keeps it pending (React parity)', async () => {
        seedUncontrolled(store, [...collapsedGroup(), unmeasured('x')], []);
        const fit = service.fitView();
        await drain();
        expect(await peek(fit)).toBe(PENDING);
        expect(setViewport).not.toHaveBeenCalled();
      });

      it('the children of an expanded group still keep it pending until measured (React parity)', async () => {
        seedUncontrolled(store, collapsedGroup().map((n) => (n.id === 'g' ? { ...n, collapsed: false } : n)), []);
        const fit = service.fitView();
        await drain();
        expect(await peek(fit)).toBe(PENDING);
      });
    });

    it('is queued, not immediate: nothing is fitted synchronously', () => {
      seedUncontrolled(store, [measured('a')]);
      const immediate = vi.spyOn(store, 'fitView');
      service.fitView();
      expect(setViewport).not.toHaveBeenCalled();
      expect(immediate).not.toHaveBeenCalled();
      expect(store.fitViewQueued()).toBe(true);
    });
  });

  describe('updateNodeInternals', () => {
    let domNode: HTMLDivElement;
    let spy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      domNode = document.createElement('div');
      document.body.appendChild(domNode);
      store.domNode.set(domNode);
      spy = vi.spyOn(store, 'updateNodeInternals').mockImplementation(() => undefined);
    });

    afterEach(() => {
      domNode.remove();
    });

    it('collects the element now and measures in the next frame', () => {
      domNode.innerHTML = '<div class="xy-flow__node" data-id="a"></div>';
      service.updateNodeInternals('a');
      expect(spy).not.toHaveBeenCalled();
      expect(frames).toHaveLength(1);

      runFrames();
      expect(spy).toHaveBeenCalledTimes(1);
      const updates = spy.mock.calls[0][0] as Map<string, { id: string; nodeElement: Element; force: boolean }>;
      expect([...updates.keys()]).toEqual(['a']);
      expect(updates.get('a')!.nodeElement).toBe(domNode.querySelector('.xy-flow__node'));
      expect(updates.get('a')!.force).toBe(true);
    });

    it('collects the elements synchronously: removal before the frame does not drop the update', () => {
      domNode.innerHTML = '<div class="xy-flow__node" data-id="a"></div>';
      service.updateNodeInternals(['a']);
      domNode.innerHTML = '';
      runFrames();
      expect(spy).toHaveBeenCalledTimes(1);
      expect((spy.mock.calls[0][0] as Map<string, unknown>).has('a')).toBe(true);
    });

    it('a node id equal to an edge id resolves the node element', () => {
      domNode.innerHTML =
        '<svg><g class="xy-flow__edge" data-id="x"></g></svg><div class="xy-flow__node" data-id="x"></div>';
      service.updateNodeInternals('x');
      runFrames();
      const el = (spy.mock.calls[0][0] as Map<string, { nodeElement: Element }>).get('x')!.nodeElement;
      expect(el.classList.contains('xy-flow__node')).toBe(true);
    });

    it('a missing element is a no-op: no frame is scheduled', () => {
      service.updateNodeInternals('ghost');
      expect(frames).toHaveLength(0);
      expect(spy).not.toHaveBeenCalled();
    });

    it('handles added in the same tick are measured by the deferred call', () => {
      spy.mockRestore();
      store.setNodes([measured('a')]);
      const nodeEl = document.createElement('div');
      nodeEl.className = 'xy-flow__node';
      nodeEl.dataset['id'] = 'a';
      // jsdom has no layout: give the element a size, and the store a viewport and a matrix.
      Object.defineProperty(nodeEl, 'offsetWidth', { value: 100 });
      Object.defineProperty(nodeEl, 'offsetHeight', { value: 50 });
      domNode.innerHTML = '<div class="xyflow__viewport"></div>';
      domNode.appendChild(nodeEl);
      vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; });

      service.updateNodeInternals('a');
      nodeEl.innerHTML = '<div class="xy-flow__handle source" data-handleid="h1" data-handlepos="right"></div>';
      expect(store.nodeLookup.get('a')?.internals.handleBounds?.source ?? []).toHaveLength(0);

      runFrames();
      expect(store.nodeLookup.get('a')?.internals.handleBounds?.source).toHaveLength(1);
    });

    it('a frame that runs after the service is destroyed measures nothing', () => {
      domNode.innerHTML = '<div class="xy-flow__node" data-id="a"></div>';
      service.updateNodeInternals('a');
      expect(frames).toHaveLength(1);
      TestBed.resetTestingModule();
      runFrames();
      expect(spy).not.toHaveBeenCalled();
    });

    it('runs synchronously when requestAnimationFrame is unavailable', () => {
      vi.stubGlobal('requestAnimationFrame', undefined);
      domNode.innerHTML = '<div class="xy-flow__node" data-id="a"></div>';
      service.updateNodeInternals('a');
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});
