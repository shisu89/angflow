import {
  addChange,
  replaceChange,
  removeChange,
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
