import { describe, it, expect } from 'vitest';
import { GraphDraft, isDraftApplied } from './graph-draft';
import type { Node, Edge } from '../types';

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  return { id, position: { x: 0, y: 0 }, data: {}, ...overrides };
}

function makeEdge(id: string, source: string, target: string, overrides: Partial<Edge> = {}): Edge {
  return { id, source, target, ...overrides };
}

function graph() {
  const nodes = [makeNode('a', { data: { n: 1 } }), makeNode('b'), makeNode('c', { parentId: 'a' })];
  const edges = [makeEdge('ab', 'a', 'b', { data: { w: 1 } }), makeEdge('bc', 'b', 'c')];
  return { nodes, edges };
}

describe('GraphDraft', () => {
  it('copies the arrays but keeps every item, and starts untouched', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    expect(draft.nodes).not.toBe(g.nodes);
    expect(draft.edges).not.toBe(g.edges);
    draft.nodes.forEach((n, i) => expect(n).toBe(g.nodes[i]));
    draft.edges.forEach((e, i) => expect(e).toBe(g.edges[i]));
    expect(draft.touched.nodes.size).toBe(0);
    expect(draft.touched.edges.size).toBe(0);
  });

  it('hasNode / getNode / hasEdge / getEdge read the draft', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    expect(draft.hasNode('a')).toBe(true);
    expect(draft.getNode('b')).toBe(g.nodes[1]);
    expect(draft.hasNode('zz')).toBe(false);
    expect(draft.getNode('zz')).toBeUndefined();
    expect(draft.hasEdge('ab')).toBe(true);
    expect(draft.getEdge('bc')).toBe(g.edges[1]);
    expect(draft.hasEdge('zz')).toBe(false);
    expect(draft.getEdge('zz')).toBeUndefined();
  });

  it('addNodes / addEdges append, index and mark the new ids', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const d = makeNode('d');
    const e = makeEdge('cd', 'c', 'd');
    draft.addNodes([d]);
    draft.addEdges([e]);
    expect(draft.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(draft.getNode('d')).toBe(d);
    expect(draft.edges.map((x) => x.id)).toEqual(['ab', 'bc', 'cd']);
    expect(draft.getEdge('cd')).toBe(e);
    expect([...draft.touched.nodes]).toEqual(['d']);
    expect([...draft.touched.edges]).toEqual(['cd']);
    // The source graph is untouched.
    expect(g.nodes).toHaveLength(3);
    expect(g.edges).toHaveLength(2);
  });

  it('updateNode merges shallowly into a new object; the others keep their identity', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const next = draft.updateNode('a', { position: { x: 5, y: 6 }, hidden: true });
    expect(next).toEqual({ ...g.nodes[0], position: { x: 5, y: 6 }, hidden: true });
    expect(next).not.toBe(g.nodes[0]);
    expect(g.nodes[0].position).toEqual({ x: 0, y: 0 });
    expect(draft.getNode('a')).toBe(next);
    expect(draft.nodes[1]).toBe(g.nodes[1]);
    expect(draft.nodes[2]).toBe(g.nodes[2]);
    expect([...draft.touched.nodes]).toEqual(['a']);
    expect(draft.updateNode('zz', {})).toBeUndefined();
    expect([...draft.touched.nodes]).toEqual(['a']);
  });

  it('updateNodeData merges into data and keeps the other keys', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const next = draft.updateNodeData('a', { m: 2 });
    expect(next!.data).toEqual({ n: 1, m: 2 });
    expect(next!.position).toBe(g.nodes[0].position);
    expect(g.nodes[0].data).toEqual({ n: 1 });
    expect(draft.updateNodeData('zz', { m: 1 })).toBeUndefined();
  });

  it('updateEdge / updateEdgeData merge into new objects', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const e1 = draft.updateEdge('ab', { animated: true });
    expect(e1).toEqual({ ...g.edges[0], animated: true });
    const e2 = draft.updateEdgeData('ab', { v: 2 });
    expect(e2!.data).toEqual({ w: 1, v: 2 });
    expect(e2!.animated).toBe(true);
    expect(g.edges[0]).toEqual(makeEdge('ab', 'a', 'b', { data: { w: 1 } }));
    expect(draft.edges[1]).toBe(g.edges[1]);
    expect([...draft.touched.edges]).toEqual(['ab']);
    expect(draft.updateEdge('zz', {})).toBeUndefined();
    expect(draft.updateEdgeData('zz', {})).toBeUndefined();
  });

  it('select replaces only the items whose flag changes, deselecting the rest unless additive', () => {
    const g = graph();
    g.nodes[1] = { ...g.nodes[1], selected: true };
    g.edges[1] = { ...g.edges[1], selected: true };
    const draft = new GraphDraft(g);
    draft.select({ nodeIds: ['a'] });
    expect(draft.nodes.map((n) => !!n.selected)).toEqual([true, false, false]);
    expect(draft.edges.map((e) => !!e.selected)).toEqual([false, false]);
    expect(draft.nodes[2]).toBe(g.nodes[2]); // already unselected: untouched
    expect(draft.edges[0]).toBe(g.edges[0]);
    expect([...draft.touched.nodes].sort()).toEqual(['a', 'b']);
    expect([...draft.touched.edges]).toEqual(['bc']);
  });

  it('select with additive keeps the existing selection and ignores unknown ids', () => {
    const g = graph();
    g.nodes[1] = { ...g.nodes[1], selected: true };
    const draft = new GraphDraft(g);
    draft.select({ nodeIds: ['c', 'ghost'], edgeIds: ['ab'], additive: true });
    expect(draft.nodes.map((n) => !!n.selected)).toEqual([false, true, true]);
    expect(draft.edges.map((e) => !!e.selected)).toEqual([true, false]);
    expect(draft.nodes[1]).toBe(g.nodes[1]);
    expect([...draft.touched.nodes]).toEqual(['c']);
    expect(draft.hasNode('ghost')).toBe(false);
  });

  it('deleteElements cascades over the draft, skips deletable: false, and marks the removals', async () => {
    const g = graph();
    g.nodes.push(makeNode('x', { deletable: false }));
    g.edges.push(makeEdge('ax', 'a', 'x'), makeEdge('locked', 'b', 'x', { deletable: false }));
    const draft = new GraphDraft(g);
    draft.addNodes([makeNode('k', { parentId: 'b' })]); // an earlier add is part of the cascade
    const res = await draft.deleteElements(['a', 'b', 'x', 'ghost'], []);
    expect(res.deletedNodeIds.sort()).toEqual(['a', 'b', 'c', 'k']);
    expect(res.deletedEdgeIds.sort()).toEqual(['ab', 'ax', 'bc']);
    expect(draft.nodes.map((n) => n.id)).toEqual(['x']);
    expect(draft.edges.map((e) => e.id)).toEqual(['locked']);
    expect(draft.hasNode('a')).toBe(false);
    expect(draft.getNode('x')).toBe(g.nodes[3]);
    expect([...draft.touched.nodes].sort()).toEqual(['a', 'b', 'c', 'k']);
    expect([...draft.touched.edges].sort()).toEqual(['ab', 'ax', 'bc']);
  });

  it('deleteElements removes edges by id', async () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const res = await draft.deleteElements([], ['bc']);
    expect(res).toEqual({ deletedNodeIds: [], deletedEdgeIds: ['bc'] });
    expect(draft.edges.map((e) => e.id)).toEqual(['ab']);
    expect(draft.touched.nodes.size).toBe(0);
  });

  it('replaceAll marks only the ids whose item changed, was added or was removed', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    const newB = { ...g.nodes[1], hidden: true };
    draft.replaceAll([g.nodes[0], newB, makeNode('d')], [g.edges[0]]);
    expect(draft.nodes.map((n) => n.id)).toEqual(['a', 'b', 'd']);
    expect(draft.getNode('b')).toBe(newB);
    expect(draft.hasNode('c')).toBe(false);
    expect([...draft.touched.nodes].sort()).toEqual(['b', 'c', 'd']);
    expect([...draft.touched.edges]).toEqual(['bc']);
  });

  it('replaceAll leaves an omitted side alone', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.replaceAll(undefined, []);
    expect(draft.nodes).toHaveLength(3);
    expect(draft.touched.nodes.size).toBe(0);
    expect([...draft.touched.edges].sort()).toEqual(['ab', 'bc']);
  });

  it('replaceAll with the same items touches nothing', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.replaceAll([...g.nodes], [...g.edges]);
    expect(draft.touched.nodes.size).toBe(0);
    expect(draft.touched.edges.size).toBe(0);
  });
});

describe('isDraftApplied', () => {
  it('is true when the store holds the draft arrays (uncontrolled)', async () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.updateNode('a', { hidden: true });
    draft.addEdges([makeEdge('ac', 'a', 'c')]);
    await draft.deleteElements(['b'], []);
    expect(isDraftApplied({ nodes: draft.nodes, edges: draft.edges }, draft)).toBe(true);
  });

  it('is true for a controlled host that stored shallow clones (the diff\'s { ...item })', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.updateNode('a', { position: { x: 1, y: 2 } });
    draft.addNodes([makeNode('d')]);
    const stored = draft.nodes.map((n) => ({ ...n }));
    expect(isDraftApplied({ nodes: stored, edges: g.edges }, draft)).toBe(true);
  });

  it('ignores measured, which the host may add after the commit', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.updateNode('a', { measured: { width: 1, height: 1 } });
    const stored = draft.nodes.map((n) => (n.id === 'a' ? { ...n, measured: { width: 9, height: 9 } } : n));
    expect(isDraftApplied({ nodes: stored, edges: g.edges }, draft)).toBe(true);
  });

  it('is false when the store still holds the pre-draft graph (a host that never applies)', () => {
    const g = graph();
    const draft = new GraphDraft(g);
    draft.updateNode('a', { hidden: true });
    expect(isDraftApplied(g, draft)).toBe(false);
  });

  it('is false when an added id is missing, a removed id is present, or a key differs', async () => {
    const g = graph();
    const added = new GraphDraft(g);
    added.addNodes([makeNode('d')]);
    expect(isDraftApplied(g, added)).toBe(false);

    const removed = new GraphDraft(g);
    await removed.deleteElements([], ['ab']);
    expect(isDraftApplied(g, removed)).toBe(false);

    const changed = new GraphDraft(g);
    changed.updateNodeData('a', { n: 2 });
    const partly = changed.nodes.map((n) => (n.id === 'a' ? { ...n, data: { n: 3 } } : n));
    expect(isDraftApplied({ nodes: partly, edges: g.edges }, changed)).toBe(false);
  });

  it('is true for an untouched draft', () => {
    const g = graph();
    expect(isDraftApplied({ nodes: [], edges: [] }, new GraphDraft(g))).toBe(true);
  });
});
