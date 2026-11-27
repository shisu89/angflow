/**
 * KeyHandlerDirective select-all tests.
 *
 * Asserts that Ctrl+A (handleSelectAll) respects per-element `selectable`
 * flags and does not add nodes or edges where `selectable === false`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Component, provideZonelessChangeDetection, ɵSIGNAL } from '@angular/core';
import { By } from '@angular/platform-browser';
import { KeyHandlerDirective } from './key-handler.directive';
import { FlowStore } from '../services/flow-store.service';
import { NgFlowService } from '../services/ng-flow.service';
import type { Node, Edge } from '../types';
import type { NodeChange } from '@angflow/system';
import { seedUncontrolled } from '../testing/flow-test-helpers';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

@Component({
  standalone: true,
  imports: [KeyHandlerDirective],
  template: `<div ngFlowKeyHandler></div>`,
})
class HostComponent {}

function setSignalInput<T>(instance: unknown, inputName: string, value: T): void {
  const sig = (instance as Record<string, unknown>)[inputName];
  const node = (sig as Record<symbol, { applyValueToInputSignal(n: unknown, v: unknown): void }>)[ɵSIGNAL as unknown as symbol];
  node.applyValueToInputSignal(node, value);
}

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, ...overrides };
}
function makeEdge(id: string, overrides: Partial<Edge> = {}): Edge {
  return { id, source: 'n1', target: 'n2', ...overrides };
}

describe('KeyHandlerDirective select-all', () => {
  let store: FlowStore;
  let directive: KeyHandlerDirective;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    directive = fixture.debugElement
      .query(By.directive(KeyHandlerDirective))
      .injector.get(KeyHandlerDirective);
  });

  it('Ctrl+A selects all nodes and edges when none have selectable: false (control)', () => {
    store.setNodes([makeNode('n1'), makeNode('n2')]);
    store.setEdges([makeEdge('e1'), makeEdge('e2')]);

    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }));

    expect(store.selectedNodes().map((n) => n.id).sort()).toEqual(['n1', 'n2']);
    expect(store.selectedEdges().map((e) => e.id).sort()).toEqual(['e1', 'e2']);
  });

  it('Ctrl+A skips nodes and edges with selectable: false', () => {
    store.setNodes([makeNode('n1'), makeNode('n2', { selectable: false })]);
    store.setEdges([makeEdge('e1'), makeEdge('e2', { selectable: false })]);

    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }));

    expect(store.selectedNodes().map((n) => n.id)).toEqual(['n1']);
    expect(store.selectedEdges().map((e) => e.id)).toEqual(['e1']);
  });

  it('resets stuck modifier keys on window blur', () => {
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Shift' }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta' }));
    expect(store.selectionKeyActive()).toBe(true);
    expect(store.multiSelectionActive()).toBe(true);

    // Window blur (e.g. Cmd+Tab) never delivers keyup — the reset must clear both.
    directive.onWindowBlur();

    expect(store.selectionKeyActive()).toBe(false);
    expect(store.multiSelectionActive()).toBe(false);
  });

  it('tracks the default literal-space pan key and prevents page scrolling', () => {
    const down = new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', cancelable: true,
    });
    directive.onKeyDown(down);
    expect(store.panActivationKeyActive()).toBe(true);
    expect(down.defaultPrevented).toBe(true);

    directive.onKeyUp(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }));
    expect(store.panActivationKeyActive()).toBe(false);
  });

  it('matches a configured Space value through KeyboardEvent.code', () => {
    setSignalInput(directive, 'panActivationKeyCode', 'Space');
    directive.onKeyDown(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }));
    expect(store.panActivationKeyActive()).toBe(true);
  });

  it('treats activation-key arrays as alternatives', () => {
    setSignalInput(directive, 'panActivationKeyCode', ['Space', 'KeyP']);
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP' }));
    expect(store.panActivationKeyActive()).toBe(true);
  });

  it('keeps pan activation active until every held alternative key is released', () => {
    setSignalInput(directive, 'panActivationKeyCode', ['Space', 'KeyP']);

    directive.onKeyDown(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP' }));
    directive.onKeyUp(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }));

    expect(store.panActivationKeyActive()).toBe(true);

    directive.onKeyUp(new KeyboardEvent('keyup', { key: 'p', code: 'KeyP' }));
    expect(store.panActivationKeyActive()).toBe(false);
  });

  it('treats repeated pan keydown events as one held physical key', () => {
    const down = new KeyboardEvent('keydown', { key: ' ', code: 'Space' });
    directive.onKeyDown(down);
    directive.onKeyDown(down);
    directive.onKeyUp(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }));

    expect(store.panActivationKeyActive()).toBe(false);
  });

  it('clears pan activation when its pressed key is released after configuration changes', () => {
    directive.onKeyDown(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }));
    setSignalInput(directive, 'panActivationKeyCode', 'KeyP');
    directive.onKeyUp(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }));

    expect(store.panActivationKeyActive()).toBe(false);
  });

  it('tracks and releases the zoom activation key', () => {
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft' }));
    expect(store.zoomActivationKeyActive()).toBe(true);
    directive.onKeyUp(new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft' }));
    expect(store.zoomActivationKeyActive()).toBe(false);
  });

  it('clears zoom activation when its pressed key is released after configuration changes', () => {
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft' }));
    setSignalInput(directive, 'zoomActivationKeyCode', 'Control');
    directive.onKeyUp(new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft' }));

    expect(store.zoomActivationKeyActive()).toBe(false);
  });

  it('ignores activation keys from editable targets', () => {
    const input = document.createElement('input');
    const event = new KeyboardEvent('keydown', { key: ' ', code: 'Space' });
    Object.defineProperty(event, 'target', { value: input });
    directive.onKeyDown(event);
    expect(store.panActivationKeyActive()).toBe(false);
  });

  it('does not swallow Space on a focused button or link, but still tracks the key', () => {
    for (const tag of ['button', 'a']) {
      const el = document.createElement(tag);
      const event = new KeyboardEvent('keydown', { key: ' ', code: 'Space', cancelable: true });
      Object.defineProperty(event, 'target', { value: el });

      directive.onKeyDown(event);

      // The button/link must still activate on Space...
      expect(event.defaultPrevented).toBe(false);
      // ...while pan activation tracks the held key exactly as it would elsewhere.
      expect(store.panActivationKeyActive()).toBe(true);

      directive.onKeyUp(new KeyboardEvent('keyup', { key: ' ', code: 'Space' }));
    }
  });

  it('still prevents the default for a modifier-qualified activation key on a button', () => {
    const button = document.createElement('button');
    const event = new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: button });

    directive.onKeyDown(event);

    expect(event.defaultPrevented).toBe(true);
    expect(store.zoomActivationKeyActive()).toBe(true);
  });

  it('honors null activation inputs', () => {
    setSignalInput(directive, 'panActivationKeyCode', null);
    setSignalInput(directive, 'zoomActivationKeyCode', null);
    directive.onKeyDown(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft' }));
    expect(store.panActivationKeyActive()).toBe(false);
    expect(store.zoomActivationKeyActive()).toBe(false);
  });

  it('clears every held modifier on blur and context menu', () => {
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Shift' }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta' }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: ' ' }));
    directive.onWindowBlur();
    expect(store.selectionKeyActive()).toBe(false);
    expect(store.multiSelectionActive()).toBe(false);
    expect(store.panActivationKeyActive()).toBe(false);
    expect(store.zoomActivationKeyActive()).toBe(false);

    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta' }));
    directive.onContextMenu();
    expect(store.multiSelectionActive()).toBe(false);
    expect(store.zoomActivationKeyActive()).toBe(false);
  });
});

describe('KeyHandlerDirective key combinations', () => {
  let store: FlowStore;
  let directive: KeyHandlerDirective;
  let fixture: ReturnType<typeof TestBed.createComponent<HostComponent>>;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    directive = fixture.debugElement
      .query(By.directive(KeyHandlerDirective))
      .injector.get(KeyHandlerDirective);
  });

  it("deleteKeyCode 'Meta+Backspace' deletes on Meta+Backspace but not on Backspace", async () => {
    setSignalInput(directive, 'deleteKeyCode', 'Meta+Backspace');
    store.setNodes([makeNode('n1', { selected: true })]);

    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace' }));
    await flush();
    expect(store.nodes().map((n) => n.id)).toEqual(['n1']);
    directive.onKeyUp(new KeyboardEvent('keyup', { key: 'Backspace', code: 'Backspace' }));

    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true }));
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', metaKey: true }));
    await flush();
    expect(store.nodes().map((n) => n.id)).toEqual([]);
  });

  it("deleteKeyCode 'Meta+Backspace' does not delete from inside a text input", async () => {
    setSignalInput(directive, 'deleteKeyCode', 'Meta+Backspace');
    store.setNodes([makeNode('n1', { selected: true })]);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.addEventListener('keydown', (e) => directive.onKeyDown(e));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true, bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', metaKey: true, bubbles: true }),
    );
    input.remove();
    await flush();
    expect(store.nodes().map((n) => n.id)).toEqual(['n1']);
  });

  it("selectionKeyCode 'Shift+s' is active only while both are held", () => {
    setSignalInput(directive, 'selectionKeyCode', 'Shift+s');
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true }));
    expect(store.selectionKeyActive()).toBe(false);
    directive.onKeyDown(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', shiftKey: true }));
    expect(store.selectionKeyActive()).toBe(true);
    directive.onKeyUp(new KeyboardEvent('keyup', { key: 's', code: 'KeyS', shiftKey: true }));
    expect(store.selectionKeyActive()).toBe(false);
  });
});

describe('KeyHandlerDirective arrow keys', () => {
  let store: FlowStore;
  let directive: KeyHandlerDirective;
  let root: HTMLDivElement;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    directive = fixture.debugElement
      .query(By.directive(KeyHandlerDirective))
      .injector.get(KeyHandlerDirective);
    root = document.createElement('div');
    document.body.appendChild(root);
    store.domNode.set(root);
  });

  afterEach(() => {
    root.remove();
  });

  const press = (key: string, init: KeyboardEventInit = {}) =>
    directive.onKeyDown(new KeyboardEvent('keydown', { key, ...init }));
  const pos = (id: string) => store.nodeLookup.get(id)!.internals.positionAbsolute;

  function focusNode(id: string): void {
    const el = document.createElement('div');
    el.className = 'xy-flow__node';
    el.setAttribute('data-id', id);
    el.tabIndex = 0;
    root.appendChild(el);
    el.focus();
  }

  it('ArrowRight moves a selected node by 5', () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    press('ArrowRight');
    expect(pos('n1')).toEqual({ x: 5, y: 0 });
  });

  it('Shift+ArrowRight moves by 20', () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    press('ArrowRight', { shiftKey: true });
    expect(pos('n1')).toEqual({ x: 20, y: 0 });
  });

  it('moves by the snap grid when snapping, and the result snaps', () => {
    store.snapToGrid.set(true);
    store.snapGrid.set([15, 15]);
    store.setNodes([makeNode('n1', { selected: true, position: { x: 7, y: 0 } })]);
    press('ArrowRight');
    expect(pos('n1')).toEqual({ x: 15, y: 0 });
  });

  it('clamps to nodeExtent', () => {
    store.nodeExtent.set([[0, 0], [100, 100]]);
    store.setNodes([makeNode('n1', { selected: true, position: { x: 98, y: 0 } })]);
    press('ArrowRight');
    expect(pos('n1')).toEqual({ x: 100, y: 0 });
  });

  it('ArrowLeft at x: 0 inside nodeExtent stays at 0', () => {
    store.nodeExtent.set([[0, 0], [100, 100]]);
    store.setNodes([makeNode('n1', { selected: true })]);
    press('ArrowLeft');
    expect(pos('n1')).toEqual({ x: 0, y: 0 });
  });

  it('does not move a non-draggable selected node', () => {
    store.setNodes([makeNode('n1', { selected: true, draggable: false })]);
    press('ArrowRight');
    expect(pos('n1')).toEqual({ x: 0, y: 0 });
  });

  it('announces the focused node new position', () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    focusNode('n1');
    press('ArrowRight');
    expect(store.ariaLiveMessage()).toBe('Moved selected node right. New position, x: 5, y: 0');
  });

  it('runs node middleware: a middleware that blocks a node also blocks its keyboard move', () => {
    store.setNodes([makeNode('n1', { selected: true }), makeNode('n2', { selected: true, position: { x: 50, y: 0 } })]);
    const seen: NodeChange[][] = [];
    store.nodesChangeMiddleware.set('block-n1', (changes) => {
      seen.push(changes);
      return changes.filter((c) => !('id' in c) || c.id !== 'n1');
    });
    press('ArrowRight');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual([
      { id: 'n1', type: 'position', position: { x: 5, y: 0 }, dragging: false },
      { id: 'n2', type: 'position', position: { x: 55, y: 0 }, dragging: false },
    ]);
    expect(store.nodes().find((n) => n.id === 'n1')!.position).toEqual({ x: 0, y: 0 });
    expect(store.nodes().find((n) => n.id === 'n2')!.position).toEqual({ x: 55, y: 0 });
  });

  it('does not touch the drag flag (a keyboard nudge is not a pointer drag)', () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    store.nodeDragging.set(true);
    press('ArrowRight');
    expect(store.nodeDragging()).toBe(true);
    expect(pos('n1')).toEqual({ x: 5, y: 0 });
  });

  it('moves without announcing when no node is focused', () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    press('ArrowRight');
    expect(pos('n1')).toEqual({ x: 5, y: 0 });
    expect(store.ariaLiveMessage()).toBe('');
  });
});

describe('KeyHandlerDirective delete', () => {
  let store: FlowStore;
  let directive: KeyHandlerDirective;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection(), FlowStore, NgFlowService],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    directive = fixture.debugElement
      .query(By.directive(KeyHandlerDirective))
      .injector.get(KeyHandlerDirective);
  });

  const press = (key = 'Backspace') => directive.onKeyDown(new KeyboardEvent('keydown', { key, code: key }));

  it('a selected parent deletes its unselected children and connected edges', async () => {
    store.setNodes([makeNode('p', { selected: true }), makeNode('c', { parentId: 'p' }), makeNode('x')]);
    store.setEdges([makeEdge('cx', { source: 'c', target: 'x' })]);
    press();
    await flush();
    expect(store.nodes().map((n) => n.id)).toEqual(['x']);
    expect(store.edges()).toEqual([]);
  });

  it('respects deletable: false', async () => {
    store.setNodes([makeNode('n1', { selected: true, deletable: false })]);
    store.setEdges([makeEdge('e', { selected: true, deletable: false })]);
    press();
    await flush();
    expect(store.nodes()).toHaveLength(1);
    expect(store.edges()).toHaveLength(1);
  });

  it('honours an onBeforeDelete object result', async () => {
    store.setNodes([makeNode('n1', { selected: true }), makeNode('n2', { selected: true })]);
    store.onBeforeDelete = ({ nodes }) => ({ nodes: nodes.filter((n) => n.id === 'n2'), edges: [] });
    press();
    await flush();
    expect(store.nodes().map((n) => n.id)).toEqual(['n1']);
  });

  it('clears nodesSelectionActive', async () => {
    store.setNodes([makeNode('n1', { selected: true })]);
    store.nodesSelectionActive.set(true);
    press();
    expect(store.nodesSelectionActive()).toBe(false);
  });

  it('a throwing onBeforeDelete goes to onError, not to an unhandled rejection', async () => {
    const onError = vi.fn();
    store.onError.set(onError);
    const unhandled = vi.fn();
    const proc = (globalThis as any).process; // spec files allow `any`; avoids depending on @types/node in tsc
    proc.on('unhandledRejection', unhandled);
    try {
      store.setNodes([makeNode('n1', { selected: true })]);
      store.onBeforeDelete = () => { throw new Error('boom'); };
      press();
      await flush();
      await flush(); // give Node a turn to report an unhandled rejection
      expect(onError).toHaveBeenCalledWith('delete-failed', expect.stringContaining('boom'));
      expect(unhandled).not.toHaveBeenCalled();
      expect(store.nodes()).toHaveLength(1);
    } finally {
      proc.off('unhandledRejection', unhandled);
    }
  });

  it('has no delete outputs of its own', () => {
    expect('nodesDelete' in directive).toBe(false);
    expect('edgesDelete' in directive).toBe(false);
    expect('deleteElements' in directive).toBe(false);
  });
});
