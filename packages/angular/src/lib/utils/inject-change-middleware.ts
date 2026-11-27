import { assertInInjectionContext, DestroyRef, inject, Injector } from '@angular/core';
import type { EdgeChange, NodeChange } from '@angflow/system';
import { FlowStore } from '../services/flow-store.service';
import type { Edge, Node } from '../types';

function resolve(options: { injector?: Injector } | undefined, fn: (...args: never[]) => unknown): { store: FlowStore; destroyRef: DestroyRef } {
  if (!options?.injector) assertInInjectionContext(fn);
  const injector = options?.injector ?? inject(Injector);
  return { store: injector.get(FlowStore), destroyRef: injector.get(DestroyRef) };
}

/**
 * Registers a middleware that transforms node changes before they are emitted (React
 * `experimental_useOnNodesChangeMiddleware`). Runs on drag positions and the node-queue flush.
 * Unregisters when the calling context is destroyed. Pass `{ injector }` outside an injection
 * context.
 *
 * Ported from packages/react/src/hooks/useOnNodesChangeMiddleware.ts:12-30.
 */
export function injectOnNodesChangeMiddleware<N extends Node = Node>(
  fn: (changes: NodeChange<N>[]) => NodeChange<N>[],
  options?: { injector?: Injector },
): void {
  const { store, destroyRef } = resolve(options, injectOnNodesChangeMiddleware);
  const key = Symbol();
  const map = store.nodesChangeMiddleware as unknown as Map<symbol, typeof fn>;
  map.set(key, fn);
  destroyRef.onDestroy(() => map.delete(key));
}

/**
 * Registers a middleware that transforms edge changes before they are emitted (React
 * `experimental_useOnEdgesChangeMiddleware`). Runs on the controlled edge-queue flush.
 * Unregisters when the calling context is destroyed. Pass `{ injector }` outside an injection
 * context.
 */
export function injectOnEdgesChangeMiddleware<E extends Edge = Edge>(
  fn: (changes: EdgeChange<E>[]) => EdgeChange<E>[],
  options?: { injector?: Injector },
): void {
  const { store, destroyRef } = resolve(options, injectOnEdgesChangeMiddleware);
  const key = Symbol();
  const map = store.edgesChangeMiddleware as unknown as Map<symbol, typeof fn>;
  map.set(key, fn);
  destroyRef.onDestroy(() => map.delete(key));
}
