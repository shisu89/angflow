import { getElementsToRemove } from '@angflow/system';

import type { Node, Edge } from '../types';

/**
 * A local, uncommitted copy of a flow's nodes and edges that agent-bridge tools
 * mutate before committing once (`setNodes(draft.nodes)` / `setEdges(draft.edges)`).
 *
 * Built from the raw store arrays (`NgFlowService.getStoreGraph()`), shallow-copied
 * at the array level only: an item the tools never touch keeps its identity, so the
 * queue's diff carries only what the tools changed. Every write replaces the item
 * (`{ ...item, ...patch }`), never mutates it. `touched` records each id that was
 * added, replaced or removed.
 *
 * Pure: no Angular, no store access.
 *
 * @internal
 */
export class GraphDraft<NodeType extends Node = Node, EdgeType extends Edge = Edge> {
  nodes: NodeType[];
  edges: EdgeType[];
  /** Every id added, replaced or removed since the draft was taken. */
  readonly touched = { nodes: new Set<string>(), edges: new Set<string>() };

  private nodeIndex = new Map<string, number>();
  private edgeIndex = new Map<string, number>();

  constructor(graph: { nodes: readonly NodeType[]; edges: readonly EdgeType[] }) {
    this.nodes = [...graph.nodes];
    this.edges = [...graph.edges];
    this.reindexNodes();
    this.reindexEdges();
  }

  hasNode(id: string): boolean {
    return this.nodeIndex.has(id);
  }

  getNode(id: string): NodeType | undefined {
    const i = this.nodeIndex.get(id);
    return i === undefined ? undefined : this.nodes[i];
  }

  hasEdge(id: string): boolean {
    return this.edgeIndex.has(id);
  }

  getEdge(id: string): EdgeType | undefined {
    const i = this.edgeIndex.get(id);
    return i === undefined ? undefined : this.edges[i];
  }

  /** Append nodes. The caller checks ids first (an existing id is appended again, like `addNodes`). */
  addNodes(items: readonly NodeType[]): void {
    for (const n of items) {
      this.nodeIndex.set(n.id, this.nodes.length);
      this.nodes.push(n);
      this.touched.nodes.add(n.id);
    }
  }

  /** Append edges. The caller checks ids first. */
  addEdges(items: readonly EdgeType[]): void {
    for (const e of items) {
      this.edgeIndex.set(e.id, this.edges.length);
      this.edges.push(e);
      this.touched.edges.add(e.id);
    }
  }

  /** Shallow-merge `patch` into the node (React's `updateNode` merge). Returns the new node, or `undefined` for an unknown id. */
  updateNode(id: string, patch: Partial<NodeType>): NodeType | undefined {
    const i = this.nodeIndex.get(id);
    if (i === undefined) return undefined;
    const next = { ...this.nodes[i], ...patch } as NodeType;
    this.nodes[i] = next;
    this.touched.nodes.add(id);
    return next;
  }

  /** Shallow-merge `dataPatch` into the node's `data` (React's `updateNodeData` merge). */
  updateNodeData(id: string, dataPatch: Record<string, unknown>): NodeType | undefined {
    const n = this.getNode(id);
    if (!n) return undefined;
    return this.updateNode(id, { data: { ...n.data, ...dataPatch } } as Partial<NodeType>);
  }

  /** Shallow-merge `patch` into the edge. Returns the new edge, or `undefined` for an unknown id. */
  updateEdge(id: string, patch: Partial<EdgeType>): EdgeType | undefined {
    const i = this.edgeIndex.get(id);
    if (i === undefined) return undefined;
    const next = { ...this.edges[i], ...patch } as EdgeType;
    this.edges[i] = next;
    this.touched.edges.add(id);
    return next;
  }

  /** Shallow-merge `dataPatch` into the edge's `data`. */
  updateEdgeData(id: string, dataPatch: Record<string, unknown>): EdgeType | undefined {
    const e = this.getEdge(id);
    if (!e) return undefined;
    return this.updateEdge(id, { data: { ...e.data, ...dataPatch } } as Partial<EdgeType>);
  }

  /**
   * Set `selected` on the given nodes and edges (unknown ids are ignored). Unless
   * `additive`, every other selected node and edge is deselected first, as
   * `NgFlowService.setSelection` does. Only items whose `selected` flag changes are replaced.
   */
  select(params: { nodeIds?: readonly string[]; edgeIds?: readonly string[]; additive?: boolean }): void {
    const nodeIds = new Set(params.nodeIds ?? []);
    const edgeIds = new Set(params.edgeIds ?? []);
    const additive = params.additive ?? false;
    for (const n of this.nodes) {
      const want = nodeIds.has(n.id) ? true : additive ? !!n.selected : false;
      if (!!n.selected !== want) this.updateNode(n.id, { selected: want } as Partial<NodeType>);
    }
    for (const e of this.edges) {
      const want = edgeIds.has(e.id) ? true : additive ? !!e.selected : false;
      if (!!e.selected !== want) this.updateEdge(e.id, { selected: want } as Partial<EdgeType>);
    }
  }

  /**
   * Remove nodes and edges with the selection `deleteElements` uses (descendants,
   * connected edges, `deletable: false` skipped), via `getElementsToRemove` over the
   * draft with no `onBeforeDelete`. Returns the ids actually removed.
   */
  async deleteElements(
    nodeIds: readonly string[],
    edgeIds: readonly string[],
  ): Promise<{ deletedNodeIds: string[]; deletedEdgeIds: string[] }> {
    const { nodes, edges } = await getElementsToRemove<NodeType, EdgeType>({
      nodesToRemove: nodeIds.map((id) => ({ id })) as Partial<NodeType>[],
      edgesToRemove: edgeIds.map((id) => ({ id })) as Partial<EdgeType>[],
      nodes: this.nodes,
      edges: this.edges,
    });
    const deadNodes = new Set(nodes.map((n) => n.id));
    const deadEdges = new Set(edges.map((e) => e.id));
    if (deadNodes.size > 0) {
      this.nodes = this.nodes.filter((n) => !deadNodes.has(n.id));
      this.reindexNodes();
      for (const id of deadNodes) this.touched.nodes.add(id);
    }
    if (deadEdges.size > 0) {
      this.edges = this.edges.filter((e) => !deadEdges.has(e.id));
      this.reindexEdges();
      for (const id of deadEdges) this.touched.edges.add(id);
    }
    return { deletedNodeIds: [...deadNodes], deletedEdgeIds: [...deadEdges] };
  }

  /**
   * Replace the nodes and/or the edges wholesale (`set_nodes`, `set_edges`, undo, redo,
   * a planned helper update). An omitted side is left as is. Touched ids are found by
   * identity: an item that is the same object as the draft's current one is untouched.
   */
  replaceAll(nodes?: readonly NodeType[], edges?: readonly EdgeType[]): void {
    if (nodes) {
      markReplaced(this.nodes, nodes, this.touched.nodes);
      this.nodes = [...nodes];
      this.reindexNodes();
    }
    if (edges) {
      markReplaced(this.edges, edges, this.touched.edges);
      this.edges = [...edges];
      this.reindexEdges();
    }
  }

  private reindexNodes(): void {
    this.nodeIndex = new Map(this.nodes.map((n, i) => [n.id, i]));
  }

  private reindexEdges(): void {
    this.edgeIndex = new Map(this.edges.map((e, i) => [e.id, i]));
  }
}

function markReplaced<T extends { id: string }>(prev: readonly T[], next: readonly T[], touched: Set<string>): void {
  const before = new Map(prev.map((item) => [item.id, item]));
  const nextIds = new Set<string>();
  for (const item of next) {
    nextIds.add(item.id);
    if (before.get(item.id) !== item) touched.add(item.id);
  }
  for (const id of before.keys()) {
    if (!nextIds.has(id)) touched.add(id);
  }
}

/**
 * Whether the store holds what the draft committed (plan interpretation 2): every
 * touched id that the draft removed is absent from `graph`, and every touched id the
 * draft holds is present with each of the draft item's own keys `Object.is`-equal to
 * the store item's (`measured` excepted). A controlled host stores the diff's
 * shallow clones, so identity alone can't tell; the shallow clone keeps the
 * `position` / `data` / `style` references, so key equality can.
 *
 * @internal
 */
export function isDraftApplied<NodeType extends Node, EdgeType extends Edge>(
  graph: { nodes: readonly NodeType[]; edges: readonly EdgeType[] },
  draft: GraphDraft<NodeType, EdgeType>,
): boolean {
  return (
    touchedMatch(graph.nodes, draft.touched.nodes, (id) => draft.getNode(id)) &&
    touchedMatch(graph.edges, draft.touched.edges, (id) => draft.getEdge(id))
  );
}

function touchedMatch<T extends { id: string }>(
  stored: readonly T[],
  touched: ReadonlySet<string>,
  inDraft: (id: string) => T | undefined,
): boolean {
  if (touched.size === 0) return true;
  const byId = new Map(stored.map((item) => [item.id, item]));
  for (const id of touched) {
    const want = inDraft(id);
    const have = byId.get(id);
    if (!want) {
      if (have) return false;
      continue;
    }
    if (!have) return false;
    if (have === want) continue;
    for (const key of Object.keys(want)) {
      if (key === 'measured') continue;
      if (!Object.is((want as Record<string, unknown>)[key], (have as Record<string, unknown>)[key])) return false;
    }
  }
  return true;
}
