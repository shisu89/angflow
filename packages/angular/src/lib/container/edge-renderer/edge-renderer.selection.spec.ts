/**
 * Edge renderer per-element selectable guard tests.
 *
 * Asserts that click / Enter keydown / focus only select edges when
 * `edge.selectable !== false`, while still emitting outputs (e.g. edgeClick)
 * regardless of the guard.  Methods are called directly on the component
 * instance — same idiom as the existing edge-renderer specs.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { EdgeRendererComponent } from './edge-renderer.component';
import { FlowStore } from '../../services/flow-store.service';
import type { Edge } from '../../types';
import { seedUncontrolled } from '../../testing/flow-test-helpers';

function makeEdge(id: string, overrides: Partial<Edge> = {}): Edge {
  return { id, source: 'a', target: 'b', ...overrides };
}

describe('EdgeRendererComponent selection guards', () => {
  let store: FlowStore;
  let component: EdgeRendererComponent;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [EdgeRendererComponent],
      providers: [provideZonelessChangeDetection(), FlowStore],
    });
    store = TestBed.inject(FlowStore);
    seedUncontrolled(store);
    const fixture = TestBed.createComponent(EdgeRendererComponent);
    component = fixture.componentInstance;
  });

  it('click selects a selectable edge (control)', () => {
    store.setEdges([makeEdge('e1')]);
    component.onEdgeEvent(new MouseEvent('click'), store.edges()[0], 'click');
    expect(store.selectedEdges().map((e) => e.id)).toEqual(['e1']);
  });

  it('click does not select an edge with selectable: false (but still emits edgeClick)', () => {
    store.setEdges([makeEdge('e1', { selectable: false })]);
    let clicked = false;
    component.edgeClick.subscribe(() => (clicked = true));

    component.onEdgeEvent(new MouseEvent('click'), store.edges()[0], 'click');

    expect(store.selectedEdges()).toHaveLength(0);
    expect(clicked).toBe(true);
  });

  it('Enter keydown does not select an edge with selectable: false', () => {
    store.setEdges([makeEdge('e1', { selectable: false })]);
    component.onEdgeKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }), store.edges()[0]);
    expect(store.selectedEdges()).toHaveLength(0);
  });

  it('focus does not select an edge with selectable: false', () => {
    store.setEdges([makeEdge('e1', { selectable: false })]);
    component.onEdgeFocus(store.edges()[0]);
    expect(store.selectedEdges()).toHaveLength(0);
  });
  describe('z-index elevation', () => {
    function zOf(fixture: { nativeElement: HTMLElement }, id: string): string {
      const g = fixture.nativeElement.querySelector(`[data-id="${id}"]`)!;
      return (g.closest('svg.ng-flow__edge') as SVGElement).style.zIndex;
    }

    function setup(edge: Partial<Edge>) {
      store.setNodes([
        { id: 'a', data: {}, position: { x: 0, y: 0 } },
        { id: 'b', data: {}, position: { x: 0, y: 200 } },
      ]);
      store.setEdges([makeEdge('e1', edge)]);
      const fixture = TestBed.createComponent(EdgeRendererComponent);
      fixture.detectChanges();
      return fixture;
    }

    it('a selected edge between root nodes renders z-index 1000 by default', async () => {
      const fixture = setup({ selected: true });
      await fixture.whenStable();
      expect(zOf(fixture, 'e1')).toBe('1000');
    });

    it('renders 0 when elevateEdgesOnSelect is false', async () => {
      store.elevateEdgesOnSelect.set(false);
      const fixture = setup({ selected: true });
      await fixture.whenStable();
      expect(zOf(fixture, 'e1')).toBe('0');
    });

    it('edge zIndex 7 renders 7 unselected and 1007 selected', async () => {
      const fixture = setup({ zIndex: 7 });
      await fixture.whenStable();
      expect(zOf(fixture, 'e1')).toBe('7');
      store.setEdges([makeEdge('e1', { zIndex: 7, selected: true })]);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(zOf(fixture, 'e1')).toBe('1007');
    });
  });
});
