import type { Edge, Node } from '../types';
import type { FlowStore } from '../services/flow-store.service';

/**
 * Make a FlowStore uncontrolled (React `defaultNodes` / `defaultEdges`) and optionally seed it.
 * Both flags are set even when an array is omitted; an omitted array is left as is.
 */
export function seedUncontrolled<N extends Node, E extends Edge>(
  store: FlowStore<N, E>,
  nodes?: N[],
  edges?: E[],
): void {
  store.setDefaultNodesAndEdges(nodes, edges);
  store.hasDefaultNodes.set(true);
  store.hasDefaultEdges.set(true);
}

/**
 * Await one microtask turn: runs the queue flush scheduled by earlier NgFlowService writes.
 * A write pushed from inside a flush needs a second `await flushed()`.
 */
export async function flushed(): Promise<void> {
  await Promise.resolve();
}
