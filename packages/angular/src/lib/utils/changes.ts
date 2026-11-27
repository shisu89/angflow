import {
  addChange,
  replaceChange,
  removeChange,
  type NodeChangeset,
  type NodeChange,
  type EdgeChange,
  type AddChange,
  type ReplaceChange,
  type RemoveChange,
  type NodeLookup,
  type EdgeLookup,
  type InternalNodeBase,
} from '@angflow/system';
import type { Node, Edge } from '../types';

/** A lookup entry: an internal node (compared through `internals.userNode`) or a plain edge. */
type DiffLookupEntry<T> = T | { internals?: { userNode?: T } };

/**
 * This function is used to find the changes between two sets of elements.
 * It is used to determine which nodes or edges have been added, removed or replaced.
 *
 * Ported from React Flow (`packages/react/src/utils/changes.ts:18-64`). An item whose
 * lookup entry is a different object yields a `replace` change, a new id an `add`
 * change (both with a shallow clone of the item), and a lookup id missing from
 * `items` a `remove` change. A reorder alone yields no change.
 *
 * @internal
 * @param params.items = the next set of elements (nodes or edges)
 * @param params.lookup = a lookup map of the current store elements
 * @returns an array of changes
 */
export function getElementsDiffChanges<NodeType extends Node>({
  items,
  lookup,
}: {
  items: NodeType[] | undefined;
  lookup: NodeLookup<InternalNodeBase<NodeType>>;
}): NodeChange<NodeType>[];
export function getElementsDiffChanges<EdgeType extends Edge>({
  items,
  lookup,
}: {
  items: EdgeType[] | undefined;
  lookup: EdgeLookup<EdgeType>;
}): EdgeChange<EdgeType>[];
export function getElementsDiffChanges<T extends { id: string }>({
  items = [],
  lookup,
}: {
  items: T[] | undefined;
  lookup: Map<string, DiffLookupEntry<T>>;
}): (AddChange<T> | ReplaceChange<T> | RemoveChange)[] {
  const changes: (AddChange<T> | ReplaceChange<T> | RemoveChange)[] = [];
  const itemsLookup = new Map<string, T>(items.map((item) => [item.id, item]));

  for (const [, item] of items.entries()) {
    const lookupItem = lookup.get(item.id);
    // A node lookup holds internal nodes: compare against the user node they wrap.
    const storeItem = (lookupItem as { internals?: { userNode?: T } } | undefined)?.internals?.userNode ?? lookupItem;

    if (storeItem !== undefined && storeItem !== item) {
      changes.push(replaceChange({ ...item }));
    }

    if (storeItem === undefined) {
      changes.push(addChange({ ...item }));
    }
  }

  for (const [id] of lookup) {
    const nextNode = itemsLookup.get(id);

    if (nextNode === undefined) {
      changes.push(removeChange(id));
    }
  }

  return changes;
}

/**
 * Apply only `dimensions`-type changes from a `(nodesChange)` changeset,
 * writing `{ width, height }` into each affected node's `measured`. All other
 * change types are ignored. Returns a **new** array when at least one dimension
 * change applied, otherwise the **original `nodes` reference** (so it is a
 * no-op for change detection when there is nothing to update).
 *
 * For controlled-mode apps that keep authority over `position`/`data` themselves
 * (e.g. a journal) but still want `measured` to flow back so that layout
 * (`applyLayout`), floating edges, and `fitView` stay correct.
 *
 * The `setAttributes` and `resizing` fields of a dimensions change are
 * intentionally NOT applied (unlike `changes.applyTo`) — this helper only
 * syncs `measured`; use `changes.applyTo` if you need the width/height
 * write-back. If multiple dimension changes target the same node, the last
 * one wins.
 *
 * Takes the same `(nodes, changeset)` argument order as `applyNodeChanges`.
 *
 * @example
 * ```typescript
 * onNodesChange(changes: NodeChangeset) {
 *   this.nodes.update((ns) => applyDimensionChanges(ns, changes));
 *   // ...your own position/data handling on top...
 * }
 * ```
 */
export function applyDimensionChanges<NodeType extends Node = Node>(
  nodes: NodeType[],
  changes: NodeChangeset<NodeType>,
): NodeType[] {
  const dims = new Map<string, { width: number; height: number }>();
  for (const change of changes.getByType('dimensions')) {
    if (change.dimensions) {
      dims.set(change.id, change.dimensions);
    }
  }
  if (dims.size === 0) return nodes;

  let changed = false;
  const next = nodes.map((node) => {
    const d = dims.get(node.id);
    if (!d) return node;
    changed = true;
    return { ...node, measured: { width: d.width, height: d.height } };
  });
  return changed ? next : nodes;
}
