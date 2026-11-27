/**
 * HandleComponent data registration tests.
 *
 * Angular's JIT compiler (used in Vitest) does not populate ɵcmp.inputs from
 * signal-based input() declarations — that requires the AOT transform.  We
 * therefore bypass template-binding and drive signal inputs directly via the
 * internal ɵSIGNAL node, which is a stable (if private) Angular API exported
 * as an official alias.  All runtime behaviour (effect, ngOnDestroy, store
 * writes) is fully exercised.
 *
 * vi.mock with { spy: true } wraps every @angflow/system export in a spy but
 * keeps real implementations, so the data-registration tests are unaffected.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, ɵSIGNAL } from '@angular/core';
import * as system from '@angflow/system';
import { HandleComponent } from './handle.component';
import { FlowStore } from '../../services/flow-store.service';
import { NODE_ID } from '../../services/tokens';
import type { HandleType } from '@angflow/system';

// Wrap every @angflow/system export in a vi.spy (real implementations kept).
// This lets tests call vi.spyOn(system.XYHandle, 'onPointerDown') to intercept
// the call from HandleComponent.onPointerDown without mocking its logic.
vi.mock('@angflow/system', { spy: true });

/**
 * jsdom does not implement elementFromPoint, which XYHandle.isValid calls. Stub it when missing;
 * the returned function restores the original state (call it in afterEach).
 */
function stubElementFromPoint(): () => void {
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  if (typeof document.elementFromPoint === 'function') return () => {};
  Object.defineProperty(document, 'elementFromPoint', { value: () => null, writable: true, configurable: true });
  return () => {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else delete (document as unknown as Record<string, unknown>)['elementFromPoint'];
  };
}

/** Set an input() signal's value directly without going through the template. */
function setSignalInput<T>(instance: unknown, inputName: string, value: T): void {
  const sig = (instance as Record<string, unknown>)[inputName];
  const node = (sig as Record<symbol, { applyValueToInputSignal(n: unknown, v: unknown): void }>)[ɵSIGNAL as unknown as symbol];
  node.applyValueToInputSignal(node, value);
}

describe('HandleComponent data registration', () => {
  let store: FlowStore;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-A' },
      ],
    });
    store = TestBed.inject(FlowStore);
  });

  it('registers data on mount', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h1');
    setSignalInput(inst, 'data', 'string');
    fixture.detectChanges();
    expect(store.getHandleData('node-A', 'h1', 'source')).toBe('string');
  });

  it('updates the registry when the data input changes', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h1');
    setSignalInput(inst, 'data', 'string');
    fixture.detectChanges();

    setSignalInput(inst, 'data', 'number');
    fixture.detectChanges();
    expect(store.getHandleData('node-A', 'h1', 'source')).toBe('number');
  });

  it('unregisters on destroy', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h1');
    setSignalInput(inst, 'data', 'string');
    fixture.detectChanges();
    expect(store.getHandleData('node-A', 'h1', 'source')).toBe('string');

    fixture.destroy();
    expect(store.getHandleData('node-A', 'h1', 'source')).toBeUndefined();
  });

  it('is a no-op when data input is undefined', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-B' },
      ],
    });
    const s = TestBed.inject(FlowStore);
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h2');
    // data left as undefined (default)
    fixture.detectChanges();
    expect(s.getHandleData('node-B', 'h2', 'source')).toBeUndefined();
  });

  it('registers and unregisters correctly when handleId is null', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'target' as HandleType);
    // handleId defaults to null — do not override
    setSignalInput(inst, 'data', 'null-key-data');
    fixture.detectChanges();
    expect(store.getHandleData('node-A', null, 'target')).toBe('null-key-data');

    fixture.destroy();
    expect(store.getHandleData('node-A', null, 'target')).toBeUndefined();
  });

  it('unregisters the previous key when handleId changes', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h1');
    setSignalInput(inst, 'data', 'payload');
    fixture.detectChanges();
    expect(store.getHandleData('node-A', 'h1', 'source')).toBe('payload');

    setSignalInput(inst, 'handleId', 'h2');
    fixture.detectChanges();

    expect(store.getHandleData('node-A', 'h2', 'source')).toBe('payload');
    expect(store.getHandleData('node-A', 'h1', 'source')).toBeUndefined();
  });

  it('unregisters the previous key when type changes', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    const inst = fixture.componentInstance;
    setSignalInput(inst, 'type', 'source' as HandleType);
    setSignalInput(inst, 'handleId', 'h1');
    setSignalInput(inst, 'data', 'payload');
    fixture.detectChanges();

    setSignalInput(inst, 'type', 'target' as HandleType);
    fixture.detectChanges();

    expect(store.getHandleData('node-A', 'h1', 'target')).toBe('payload');
    expect(store.getHandleData('node-A', 'h1', 'source')).toBeUndefined();
  });

  it('sets the data-floating attribute when the floating input is true', () => {
    // Case 1: floating=true
    const fixture1 = TestBed.createComponent(HandleComponent);
    const inst1 = fixture1.componentInstance;
    setSignalInput(inst1, 'type', 'source' as HandleType);
    setSignalInput(inst1, 'floating', true);
    fixture1.detectChanges();
    expect(fixture1.nativeElement.hasAttribute('data-floating')).toBe(true);

    // Case 2: floating=false (default)
    const fixture2 = TestBed.createComponent(HandleComponent);
    const inst2 = fixture2.componentInstance;
    setSignalInput(inst2, 'type', 'source' as HandleType);
    setSignalInput(inst2, 'floating', false);
    fixture2.detectChanges();
    expect(fixture2.nativeElement.hasAttribute('data-floating')).toBe(false);
  });
});

// ── Integration: isNodeVisible wiring at the XYHandle.onPointerDown call site ──
//
// Strategy: spy on XYHandle.onPointerDown (vi.mock with { spy: true } keeps the
// real implementation but makes every method spyable). Call the component's
// onPointerDown directly — bypassing DOM events so jsdom's missing pointer-event
// infrastructure doesn't interfere — then capture the params object and assert:
//   1. isNodeVisible is a function (the wiring exists).
//   2. The function returns false for a collapse-hidden child id.
//   3. The function returns true for a visible node id.
// This pins the REAL production wiring: deleting the isNodeVisible line in
// handle.component.ts makes these tests fail.

describe('HandleComponent — isNodeVisible wiring to XYHandle.onPointerDown', () => {
  let store: FlowStore;
  let component: HandleComponent;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-source' },
      ],
    });
    store = TestBed.inject(FlowStore);
    const fixture = TestBed.createComponent(HandleComponent);
    component = fixture.componentInstance;
    setSignalInput(component, 'type', 'source' as HandleType);
    setSignalInput(component, 'handleId', 'h1');
    fixture.detectChanges();
  });

  function seedCollapsedGroup(): void {
    store.setNodes([
      { id: 'group', position: { x: 0, y: 0 }, data: {}, collapsed: true },
      { id: 'child', position: { x: 10, y: 10 }, data: {}, parentId: 'group' },
      { id: 'visible', position: { x: 200, y: 200 }, data: {} },
    ] as any[]);
  }

  it('passes isNodeVisible to XYHandle.onPointerDown and it returns false for a collapse-hidden child', () => {
    seedCollapsedGroup();

    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      component.onPointerDown(new MouseEvent('mousedown', { button: 0, bubbles: true }));

      expect(spy).toHaveBeenCalledOnce();
      const params = spy.mock.calls[0][1] as Record<string, unknown>;

      expect(typeof params['isNodeVisible']).toBe('function');
      const isNodeVisible = params['isNodeVisible'] as (n: { id: string }) => boolean;

      // Collapse-hidden child must be excluded.
      expect(isNodeVisible({ id: 'child' })).toBe(false);
      // Visible nodes must be included.
      expect(isNodeVisible({ id: 'group' })).toBe(true);
      expect(isNodeVisible({ id: 'visible' })).toBe(true);
      expect(isNodeVisible({ id: 'unknown' })).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('isNodeVisible predicate reflects signal reactivity: expanding a group makes its child visible', () => {
    // Start with a collapsed group so child is hidden.
    store.setNodes([
      { id: 'group', position: { x: 0, y: 0 }, data: {}, collapsed: true },
      { id: 'child', position: { x: 10, y: 10 }, data: {}, parentId: 'group' },
    ] as any[]);

    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      component.onPointerDown(new MouseEvent('mousedown', { button: 0, bubbles: true }));

      const params = spy.mock.calls[0][1] as Record<string, unknown>;
      const isNodeVisible = params['isNodeVisible'] as (n: { id: string }) => boolean;

      // Child is hidden while group is collapsed.
      expect(isNodeVisible({ id: 'child' })).toBe(false);

      // Expand the group — predicate closure reads the live store signal.
      store.setNodes([
        { id: 'group', position: { x: 0, y: 0 }, data: {}, collapsed: false },
        { id: 'child', position: { x: 10, y: 10 }, data: {}, parentId: 'group' },
      ] as any[]);

      // The same captured predicate now returns true because the signal updated.
      expect(isNodeVisible({ id: 'child' })).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// ── Pointer trigger: connections must start from a touch-capable pointer event ──
//
// Regression for "connecting nodes on mobile doesn't work": the host bound the
// connection trigger to `mousedown`, which never fires during a touch-drag. The
// whole connection pipeline (XYHandle.onPointerDown attaches mouse AND touch
// move/up listeners; getEventPosition is touch-aware) supports touch — only the
// trigger was mouse-only. The host now binds `pointerdown`, which unifies mouse,
// touch and pen.

describe('HandleComponent — connection trigger uses pointerdown', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-A' },
      ],
    });
    // Instantiate FlowStore so the component can inject it during mounting.
    TestBed.inject(FlowStore);
  });

  function mountSourceHandle() {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    setSignalInput(fixture.componentInstance, 'isConnectableStart', true);
    fixture.detectChanges();
    return fixture;
  }

  it('starts a connection on pointerdown (covers touch + pen, not just mouse)', () => {
    const fixture = mountSourceHandle();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.nativeElement.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('no longer triggers on a bare mousedown (the mouse-only trigger is gone)', () => {
    const fixture = mountSourceHandle();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.nativeElement.dispatchEvent(new Event('mousedown', { bubbles: true }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // Regression: grabbing a handle must not drag the whole node (or pan the pane).
  // d3-drag/d3-zoom bind `mousedown`; the handle only stops propagation of its
  // `pointerdown` trigger, so the `mousedown` still reached the node's d3-drag.
  // The `nodrag`/`nopan` classes make d3's filters reject the gesture — the same
  // fix React Flow's Handle uses.
  it('carries the nodrag and nopan classes so a handle grab does not drag the node or pan', () => {
    const fixture = mountSourceHandle();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.classList.contains('nodrag')).toBe(true);
    expect(el.classList.contains('nopan')).toBe(true);
  });
});

// ── Connection-start gating & drag threshold ──────────────────────────────────
//
// Regressions for the "connecting feels off" report:
//  - dragThreshold was hardcoded 0 (should be the configured connectionDragThreshold,
//    default 1) — 0 started a connection synchronously on every click.
//  - isConnectable / nodesConnectable (Controls lock) did not gate starting a
//    connection, so disabled handles could still initiate one.
//  - non-left mouse buttons started a connection.

describe('HandleComponent — connection-start gating', () => {
  let store: FlowStore;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-A' },
      ],
    });
    store = TestBed.inject(FlowStore);
  });

  function mountSource() {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    fixture.detectChanges();
    return fixture;
  }

  it('passes the configured connectionDragThreshold (default 1), not 0', () => {
    const fixture = mountSource();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0 }));
      const params = spy.mock.calls[0][1] as Record<string, unknown>;
      expect(params['dragThreshold']).toBe(1);

      store.connectionDragThreshold.set(8);
      fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0 }));
      const params2 = spy.mock.calls[1][1] as Record<string, unknown>;
      expect(params2['dragThreshold']).toBe(8);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not start a connection when isConnectable is false', () => {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    setSignalInput(fixture.componentInstance, 'isConnectable', false);
    fixture.detectChanges();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0 }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not start a connection when the flow lock sets nodesConnectable=false', () => {
    const fixture = mountSource();
    store.nodesConnectable.set(false);
    fixture.detectChanges();
    expect(fixture.componentInstance.effectiveConnectableStart()).toBe(false);
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0 }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('ignores non-left mouse buttons', () => {
    const fixture = mountSource();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      // Right-click via a pointer event with pointerType 'mouse'.
      const rightClick = { pointerType: 'mouse', button: 2, stopPropagation() {} } as unknown as PointerEvent;
      fixture.componentInstance.onPointerDown(rightClick);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('HandleComponent — click-connect fires only click-connect events', () => {
  let store: FlowStore;
  let restoreElementFromPoint = (): void => {};

  afterEach(() => {
    restoreElementFromPoint();
    restoreElementFromPoint = () => {};
  });

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-A' },
      ],
    });
    store = TestBed.inject(FlowStore);
    store.onConnectStart = vi.fn();
    store.onConnectEnd = vi.fn();
    store.onClickConnectStart = vi.fn();
    store.onClickConnectEnd = vi.fn();
  });

  function mountSource() {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    fixture.detectChanges();
    return fixture;
  }

  function click(fixture: ReturnType<typeof mountSource>): void {
    (fixture.nativeElement as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  it('first click fires onClickConnectStart only', () => {
    const fixture = mountSource();
    click(fixture);
    expect(store.connectionClickStartHandle()).toEqual({ nodeId: 'node-A', handleId: null, type: 'source' });
    expect(store.onClickConnectStart).toHaveBeenCalledTimes(1);
    expect(store.onConnectStart).not.toHaveBeenCalled();
  });

  it('re-click of the armed handle fires onClickConnectEnd only', () => {
    const fixture = mountSource();
    click(fixture);
    click(fixture);
    expect(store.connectionClickStartHandle()).toBeNull();
    expect(store.onClickConnectEnd).toHaveBeenCalledTimes(1);
    expect(store.onConnectEnd).not.toHaveBeenCalled();
  });

  it('second click completing on another handle fires onClickConnectEnd only', () => {
    restoreElementFromPoint = stubElementFromPoint();
    const fixture = mountSource();
    store.connectionClickStartHandle.set({ nodeId: 'other', handleId: null, type: 'source' });
    click(fixture);
    expect(store.connectionClickStartHandle()).toBeNull();
    expect(store.onClickConnectEnd).toHaveBeenCalledTimes(1);
    expect(store.onConnectEnd).not.toHaveBeenCalled();
    expect(store.onConnectStart).not.toHaveBeenCalled();
  });
});

describe('HandleComponent — click-connect end payload (#6117)', () => {
  const EMPTY_FINAL = {
    isValid: null, from: null, fromHandle: null, fromPosition: null, fromNode: null,
    to: null, toHandle: null, toPosition: null, toNode: null, pointer: null,
  };
  let store: FlowStore;
  let restoreElementFromPoint = (): void => {};

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [
        provideZonelessChangeDetection(),
        FlowStore,
        { provide: NODE_ID, useValue: 'node-A' },
      ],
    });
    store = TestBed.inject(FlowStore);
    store.onConnectEnd = vi.fn();
    store.onClickConnectEnd = vi.fn();
    restoreElementFromPoint = stubElementFromPoint();
  });

  afterEach(() => restoreElementFromPoint());

  function mountSource() {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    fixture.detectChanges();
    return fixture;
  }

  function click(fixture: ReturnType<typeof mountSource>): MouseEvent {
    const event = new MouseEvent('click', { bubbles: true });
    (fixture.nativeElement as HTMLElement).dispatchEvent(event);
    return event;
  }

  /** The click-to-connect preview at transform [100, 50, 2], ending at screen (300, 250). */
  function showPreview(): void {
    store.transform.set([100, 50, 2]);
    store.updateClickConnectPreview({
      inProgress: true,
      isValid: null,
      from: { x: 0, y: 0 },
      fromHandle: { id: null, nodeId: 'other', x: 0, y: 0, position: system.Position.Right, type: 'source', width: 10, height: 10 },
      fromPosition: system.Position.Right,
      fromNode: null as never,
      to: { x: 300, y: 250 },
      toHandle: null,
      toPosition: system.Position.Left,
      toNode: null,
      pointer: { x: 300, y: 250 },
    });
  }

  function endCall(): [MouseEvent, Record<string, unknown>] {
    const spy = store.onClickConnectEnd as unknown as ReturnType<typeof vi.fn>;
    expect(spy).toHaveBeenCalledTimes(1);
    return spy.mock.calls[0] as [MouseEvent, Record<string, unknown>];
  }

  it('a completing second click reports the preview state, then the handle is cleared', () => {
    const fixture = mountSource();
    store.connectionClickStartHandle.set({ nodeId: 'other', handleId: null, type: 'source' });
    showPreview();
    const event = click(fixture);
    const [evt, state] = endCall();
    expect(evt).toBe(event);
    expect(state['to']).toEqual({ x: 100, y: 100 });
    expect('inProgress' in state).toBe(false);
    expect(store.connectionClickStartHandle()).toBeNull();
  });

  it('a completing second click without a preview reports the empty state', () => {
    const fixture = mountSource();
    store.connectionClickStartHandle.set({ nodeId: 'other', handleId: null, type: 'source' });
    click(fixture);
    expect(endCall()[1]).toEqual(EMPTY_FINAL);
  });

  it('a re-click of the armed handle reports the preview state', () => {
    const fixture = mountSource();
    click(fixture);
    showPreview();
    const event = click(fixture);
    const [evt, state] = endCall();
    expect(evt).toBe(event);
    expect(state['to']).toEqual({ x: 100, y: 100 });
    expect('inProgress' in state).toBe(false);
    expect(store.connectionClickStartHandle()).toBeNull();
  });

  it('a re-click of the armed handle without a preview reports the empty state', () => {
    const fixture = mountSource();
    click(fixture);
    click(fixture);
    expect(endCall()[1]).toEqual(EMPTY_FINAL);
    expect(store.connectionClickStartHandle()).toBeNull();
  });

  it('a connection drag forwards its final state to store.onConnectEnd', () => {
    const fixture = mountSource();
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    try {
      fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      const params = spy.mock.calls[0][1] as unknown as { onConnectEnd: (e: MouseEvent, s: unknown) => void };
      const evt = new MouseEvent('mouseup');
      const state = { ...EMPTY_FINAL, to: { x: 1, y: 2 } };
      params.onConnectEnd(evt, state);
      expect(store.onConnectEnd).toHaveBeenCalledWith(evt, state);
    } finally {
      spy.mockRestore();
    }
  });
});

// ── connectExtended wiring (React Handle onConnectExtended) ──

describe('HandleComponent — connect adds the edge, merges defaultEdgeOptions, orders (connect) first', () => {
  let store: FlowStore;
  let restoreElementFromPoint = (): void => {};
  const spies: { mockRestore(): void }[] = [];
  const CONN = { source: 'node-A', sourceHandle: null, target: 'b', targetHandle: null };

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HandleComponent],
      providers: [provideZonelessChangeDetection(), FlowStore, { provide: NODE_ID, useValue: 'node-A' }],
    });
    store = TestBed.inject(FlowStore);
  });

  afterEach(() => {
    restoreElementFromPoint();
    restoreElementFromPoint = () => {};
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function mountSource() {
    const fixture = TestBed.createComponent(HandleComponent);
    setSignalInput(fixture.componentInstance, 'type', 'source' as HandleType);
    fixture.detectChanges();
    return fixture;
  }

  /** Completes a drag-connect by invoking the `onConnect` callback the handle hands XYHandle. */
  function dragConnect(fixture: ReturnType<typeof mountSource>): void {
    const spy = vi.spyOn(system.XYHandle, 'onPointerDown').mockImplementation(() => {});
    spies.push(spy);
    spy.mockClear();
    fixture.componentInstance.onPointerDown(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    const params = spy.mock.calls[spy.mock.calls.length - 1][1] as unknown as { onConnect: (c: typeof CONN) => void };
    params.onConnect(CONN);
  }

  /** Completes a click-connect: an armed start handle elsewhere, then a click on this handle. */
  function clickConnect(fixture: ReturnType<typeof mountSource>): void {
    restoreElementFromPoint = stubElementFromPoint();
    spies.push(vi.spyOn(system.XYHandle, 'isValid').mockReturnValue({ connection: CONN, isValid: true } as never));
    store.connectionClickStartHandle.set({ nodeId: 'b', handleId: null, type: 'source' });
    (fixture.nativeElement as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  const modes: [string, (f: ReturnType<typeof mountSource>) => void][] = [
    ['drag-connect', (f) => dragConnect(f)],
    ['click-connect', (f) => clickConnect(f)],
  ];

  for (const [name, connect] of modes) {
    describe(name, () => {
      it('adds one edge with defaultEdgeOptions merged when uncontrolled, without (edgesChange)', () => {
        store.setDefaultNodesAndEdges([], []);
        store.hasDefaultEdges.set(true);
        store.defaultEdgeOptions.set({ animated: true } as never);
        store.onEdgesChange = vi.fn();
        connect(mountSource());
        expect(store.edges()).toHaveLength(1);
        expect(store.edges()[0]).toMatchObject({ id: 'xy-edge__node-A-b', source: 'node-A', target: 'b', animated: true });
        expect(store.onEdgesChange).not.toHaveBeenCalled();
      });

      it('ignores a duplicate connect', () => {
        store.setDefaultNodesAndEdges([], []);
        store.hasDefaultEdges.set(true);
        const fixture = mountSource();
        connect(fixture);
        store.connectionClickStartHandle.set({ nodeId: 'b', handleId: null, type: 'source' });
        connect(fixture);
        expect(store.edges()).toHaveLength(1);
      });

      it('adds nothing in a controlled flow, but still emits (connect) with the defaults', () => {
        store.defaultEdgeOptions.set({ animated: true } as never);
        const onConnect = vi.fn();
        store.onConnect = onConnect;
        connect(mountSource());
        expect(store.edges()).toHaveLength(0);
        expect(onConnect).toHaveBeenCalledTimes(1);
        expect(onConnect.mock.calls[0][0]).toMatchObject({ source: 'node-A', target: 'b', animated: true });
      });

      it('fires the flow (connect) before the handle (onConnect), with the same merged payload', () => {
        store.defaultEdgeOptions.set({ animated: true } as never);
        const order: string[] = [];
        const payloads: unknown[] = [];
        store.onConnect = (c) => { order.push('flow'); payloads.push(c); };
        const fixture = mountSource();
        fixture.componentInstance.handleConnect.subscribe((c) => { order.push('handle'); payloads.push(c); });
        connect(fixture);
        expect(order).toEqual(['flow', 'handle']);
        expect(payloads[0]).toBe(payloads[1]);
        expect(payloads[0]).toMatchObject({ animated: true });
      });
    });
  }
});
