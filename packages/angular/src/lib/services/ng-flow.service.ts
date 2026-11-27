import { Injectable, Injector, afterNextRender, inject, computed, signal, DestroyRef, type Signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import {
  pointToRendererPoint,
  rendererPointToPoint,
  getNodesBounds as getNodesBoundsSystem,
  getConnectedEdges as getConnectedEdgesSystem,
  getElementsToRemove,
  getOutgoers as getOutgoersSystem,
  getIncomers as getIncomersSystem,
  shallowNodeData,
  getConnectionsFromLookup,
  getFitViewport,
  getViewportForBounds,
  type XYPosition,
  type SnapGrid,
  type Viewport,
  type Rect,
  type FitViewOptionsBase,
  type FitBoundsOptions,
  type Padding,
  defaultFitViewPadding,
  type NodeConnection,
  type ConnectionState,
  type NodeBase,
  type InternalNodeUpdate,
  type HandleType,
  type NodeChange,
  type EdgeChange,
  removeChange,
  replaceChange,
  changeParentNode,
} from '@angflow/system';

import { injectFlowStore } from '../utils/inject-flow-store';
import type { ViewportAnimationOptions } from './flow-store.service';
import type { Node, Edge, InternalNode, DeleteElementsOptions } from '../types';
import type { NodeTemplateSpec } from '../types/node-template';
import { prefersReducedMotion } from '../utils/position-tween';
import { getGroupBounds, type GroupBoundsOptions } from '../graph/group-bounds';
import { isNode, isEdge } from '../utils/type-guards';

/** Zoom at or below `minZoom + FIT_CLAMP_EPSILON` counts as clamped at the floor. */
const FIT_CLAMP_EPSILON = 1e-6;

/** Keep in sync with `builtInNodeTypes` in container/node-renderer/node-renderer.component.ts. */
const BUILT_IN_NODE_TYPE_NAMES = ['default', 'input', 'output', 'group'] as const;
/** Keep in sync with `builtInEdgeTypes` in container/edge-renderer/edge-renderer.component.ts. */
const BUILT_IN_EDGE_TYPE_NAMES = ['default', 'bezier', 'straight', 'step', 'smoothstep', 'simplebezier'] as const;

/**
 * Imperative API for controlling a flow instance: zoom, pan, fit-view,
 * coordinate conversion, node/edge CRUD, spatial queries, and signal-based
 * state access. Provided by `<ng-flow>` and `<ng-flow-provider>`; inject into
 * any descendant with `inject(NgFlowService)`.
 *
 * @example
 * ```typescript
 * private flow = inject(NgFlowService);
 *
 * zoomToFit() { this.flow.fitView({ padding: '10%' }); }
 * addNode(n: Node) { this.flow.addNodes(n); }
 * ```
 */
@Injectable()
export class NgFlowService<NodeType extends Node = Node, EdgeType extends Edge = Edge> {
  private store = injectFlowStore<NodeType, EdgeType>();
  private destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly doc = inject(DOCUMENT, { optional: true });
  /** Pending `updateNodeInternals` frames, cancelled on destroy. */
  private readonly internalsFrames = new Set<number>();
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (typeof cancelAnimationFrame === 'function') {
        for (const id of this.internalsFrames) cancelAnimationFrame(id);
      }
      this.internalsFrames.clear();
    });
  }

  // ── Reactive signal properties ────────────────────────────────────────
  // Read-only signals for reactive state access in templates and computed signals.
  // These are the Angular equivalent of React's useNodes(), useEdges(), etc.

  /** Reactive access to all nodes. */
  readonly nodes: Signal<NodeType[]> = computed(() => this.store.nodes());

  /** Reactive access to all edges. */
  readonly edges: Signal<EdgeType[]> = computed(() => this.store.edges());

  /** Reactive access to the current viewport (x, y, zoom). */
  readonly viewport: Signal<Viewport> = computed(() => this.store.viewport());

  /** Reactive access to currently selected nodes. */
  readonly selectedNodes: Signal<NodeType[]> = computed(() => this.store.selectedNodes());

  /** Reactive access to currently selected edges. */
  readonly selectedEdges: Signal<EdgeType[]> = computed(() => this.store.selectedEdges());

  /**
   * Reactive connection state during a connection drag or the click-to-connect preview. `to` is in
   * flow coordinates, `pointer` in screen coordinates.
   */
  readonly connection: Signal<ConnectionState> = computed(() => this.store.connection());

  /** Reactive signal indicating whether all nodes have been measured and positioned. */
  readonly nodesInitialized: Signal<boolean> = computed(() => this.store.nodesInitialized());

  /** Reactive access to currently visible nodes (respects onlyRenderVisibleElements). */
  readonly visibleNodes: Signal<import('@angflow/system').InternalNodeBase<NodeType>[]> = computed(() => this.store.visibleNodes());

  /** Reactive access to IDs of currently visible edges (respects onlyRenderVisibleElements). */
  readonly visibleEdgeIds: Signal<Set<string>> = computed(() => this.store.visibleEdgeIds());

  // ── Viewport operations ───────────────────────────────────────────────

  /** Zoom the viewport in by one step. Optionally animate over `duration` ms (with `ease`/`interpolate`). Resolves `true` when the animation ran to the end and `false` when a user gesture or another viewport call interrupted it. */
  zoomIn(options?: ViewportAnimationOptions) {
    return this.store.zoomIn(options);
  }

  /** Zoom the viewport out by one step. Optionally animate over `duration` ms (with `ease`/`interpolate`). Resolves `true` when the animation ran to the end and `false` when a user gesture or another viewport call interrupted it. */
  zoomOut(options?: ViewportAnimationOptions) {
    return this.store.zoomOut(options);
  }

  /** Set the viewport zoom to an absolute level (clamped to `minZoom`/`maxZoom`). Resolves `true` when the animation ran to the end and `false` when a user gesture or another viewport call interrupted it. */
  zoomTo(zoomLevel: number, options?: ViewportAnimationOptions) {
    return this.store.zoomTo(zoomLevel, options);
  }

  /**
   * Zoom and pan so all nodes (or `options.nodes`) fit in the canvas.
   * Respects `minZoom`, `maxZoom`, and `padding`.
   * Resolves `true` when the fit ran to the end or there was nothing to fit once it ran (for example
   * `options.nodes` matched no measured node), and `false` when a user gesture or another viewport
   * call interrupted it, or the flow was destroyed first.
   *
   * Queued until the nodes are measured, as in React, so it can stay pending:
   * - on an empty flow, until nodes arrive;
   * - while a node that isn't `hidden` is unmeasured, until it is measured. A node that never renders
   *   (off-screen under `onlyRenderVisibleElements`) keeps it pending unless another measurement
   *   drains it. Children of a collapsed group don't count (angflow-only: they are never rendered);
   * - before pan/zoom exists, until `<ng-flow>` sets it up (React's promise hangs there).
   *
   * Don't `await` it on a path that must finish (guard with a node count, or don't await).
   * Overlapping `fitView` calls share one promise, which settles with the last fit's result (last options win).
   */
  fitView(options?: FitViewOptionsBase<NodeType>): Promise<boolean> {
    return this.store.queueFitView(options);
  }

  /**
   * @internal Agent bridge: {@link fitView} that can't stay pending. When the store can drain the
   * queued fit (every node measured, `hidden`, or inside a collapsed group) it is exactly
   * `fitView`. Otherwise the fit still waits for measurement, but only for two animation frames
   * (the ResizeObserver reports a node rendered before the first frame by then, and that report
   * drains the fit on its own); a fit still queued after that runs at once over the measured nodes.
   * Nodes that never render (off-screen under `onlyRenderVisibleElements`) would otherwise keep
   * it pending forever. Callers check {@link measureFitView} first, so there is something to fit.
   */
  fitViewBounded(options?: FitViewOptionsBase<NodeType>): Promise<boolean> {
    const ready = this.store.fitViewReady();
    const fit = this.fitView(options);
    if (!ready) {
      const drain = (): void => {
        if (!this.destroyed) this.store.drainQueuedFit();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(drain));
      } else {
        // After the queue's own flush microtask, queued above.
        queueMicrotask(drain);
      }
    }
    return fit;
  }

  /** Set the viewport to an absolute `{ x, y, zoom }`. Optionally animate (`duration`/`ease`/`interpolate`). Resolves `true` when the animation ran to the end and `false` when a user gesture or another viewport call interrupted it. */
  setViewport(viewport: Viewport, options?: ViewportAnimationOptions) {
    return this.store.setViewport(viewport, options);
  }

  /** Get the current viewport `{ x, y, zoom }`. Non-reactive — prefer the `viewport` signal in templates. */
  getViewport(): Viewport {
    return this.store.viewport();
  }

  /** Get the current zoom level. Non-reactive. */
  getZoom(): number {
    return this.store.transform()[2];
  }

  /** Center the viewport on a flow-space coordinate. Optionally animate (`duration`/`ease`/`interpolate`). Resolves `true` when the animation ran to the end and `false` when a user gesture or another viewport call interrupted it. */
  setCenter(x: number, y: number, options?: ViewportAnimationOptions & { zoom?: number }) {
    return this.store.setCenter(x, y, options);
  }

  /**
   * Fit the viewport to a specific `Rect` in flow coordinates. `minZoom`/`maxZoom` are an angflow extension.
   * Resolves `true` when the fit ran to the end, and `false` when a user gesture or another viewport call
   * interrupted it, or pan/zoom isn't initialised. Overlapping `fitBounds` calls share one promise, which
   * settles with the last call's result.
   */
  fitBounds(bounds: Rect, options?: FitBoundsOptions & { minZoom?: number; maxZoom?: number }): Promise<boolean> {
    return this.store.fitBounds(bounds, options);
  }

  // ── Coordinate Conversion ─────────────────────────────────────────────

  /**
   * Convert a viewport/client coordinate (e.g. a `MouseEvent`'s `clientX`/`clientY`)
   * into a position in flow coordinates. Useful when dropping from a palette.
   * Honors `snapToGrid` unless explicitly overridden via `options`.
   */
  screenToFlowPosition(clientPosition: XYPosition, options?: { snapToGrid?: boolean; snapGrid?: SnapGrid }): XYPosition {
    const domNode = this.store.domNode();
    if (!domNode) return clientPosition;

    const { x: domX, y: domY } = domNode.getBoundingClientRect();
    const correctedPosition = {
      x: clientPosition.x - domX,
      y: clientPosition.y - domY,
    };

    return pointToRendererPoint(
      correctedPosition,
      this.store.transform(),
      options?.snapToGrid ?? this.store.snapToGrid(),
      options?.snapGrid ?? this.store.snapGrid()
    );
  }

  /** Inverse of {@link screenToFlowPosition}: convert a flow-space point to viewport/client coordinates. */
  flowToScreenPosition(flowPosition: XYPosition): XYPosition {
    const domNode = this.store.domNode();
    if (!domNode) return flowPosition;

    const { x: domX, y: domY } = domNode.getBoundingClientRect();
    const rendered = rendererPointToPoint(flowPosition, this.store.transform());

    return {
      x: rendered.x + domX,
      y: rendered.y + domY,
    };
  }

  // ── Node Operations ───────────────────────────────────────────────────

  /** Look up the user-facing `Node` object by id. Returns `undefined` if it doesn't exist. */
  getNode(id: string): NodeType | undefined {
    return this.store.nodeLookup.get(id)?.internals?.userNode as NodeType | undefined;
  }

  /**
   * Return shallow copies (`{ ...node }`) of all nodes, or of just those with matching ids when
   * `ids` is provided (an angflow extension). Mutating a copy changes nothing in the flow; use
   * {@link getNode} for the live node object. Ported from React `useReactFlow().getNodes`.
   */
  getNodes(ids?: string[]): NodeType[] {
    if (ids) {
      return ids
        .map((id) => this.getNode(id))
        .filter((n): n is NodeType => n !== undefined)
        .map((n) => ({ ...n }));
    }
    return this.store.nodes().map((n) => ({ ...n }));
  }

  /**
   * Look up the internal node record, which includes computed fields like
   * `positionAbsolute`, `measured`, and handle bounds. Prefer {@link getNode}
   * for user-facing data.
   */
  getInternalNode(id: string): InternalNode<NodeType> | undefined {
    return this.store.nodeLookup.get(id) as InternalNode<NodeType> | undefined;
  }

  /**
   * Resolve a node's absolute (flow-space) top-left position by walking the
   * `parentId` chain from the current store state. Correct immediately after
   * `applyLayout` / `setNodePositions`, regardless of tween timing — unlike a
   * raw read of `internals.positionAbsolute`, which a caller may observe before
   * the derived value is recomputed. Returns `null` for an unknown id.
   *
   * Does NOT apply `extent` clamping — it returns the unclamped chain sum. For a
   * clamped absolute, read `getInternalNode(id)?.internals.positionAbsolute`.
   */
  getAbsolutePosition(id: string): { x: number; y: number } | null {
    const lookup = this.store.nodeLookup;
    const storeOrigin = this.store.nodeOrigin();
    let cur = lookup.get(id);
    if (!cur) return null;
    let x = 0;
    let y = 0;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const origin = cur.origin ?? storeOrigin;
      const w = cur.measured?.width ?? cur.width ?? cur.initialWidth ?? 0;
      const h = cur.measured?.height ?? cur.height ?? cur.initialHeight ?? 0;
      x += cur.position.x - w * origin[0];
      y += cur.position.y - h * origin[1];
      cur = cur.parentId ? lookup.get(cur.parentId) : undefined;
    }
    return { x, y };
  }

  /**
   * Replace the nodes array, or update it with a function of the current nodes. The result is
   * diffed against the current nodes into `add` / `replace` / `remove` changes; every write in
   * one tick (`setNodes`, `addNodes`, `updateNode*`, `changeParent`) is folded into a single
   * changeset. An updater must return a new array rather than mutate the one it receives.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getNodes()` right after still returns the previous nodes, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:71-73`.
   */
  setNodes(payload: NodeType[] | ((nodes: NodeType[]) => NodeType[])): void {
    this.store.nodeQueue.push(payload);
  }

  /**
   * Append one or more nodes. The flush emits an `add` change per node, carrying a shallow
   * clone of it.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getNodes()` right after still returns the previous nodes, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:143-146`.
   */
  addNodes(payload: NodeType | NodeType[]): void {
    const newNodes = Array.isArray(payload) ? payload : [payload];
    this.store.nodeQueue.push((nodes) => [...nodes, ...newNodes]);
  }

  /**
   * Update a single node with a partial, or with an updater function resolved against the
   * node at flush time. The partial is merged shallowly (`{ ...node, ...update }`; a key set to
   * `undefined` clears that field). With `options.replace` and a full node, the node is
   * replaced as given. The flush emits one `replace` change for the node. An unknown id is a
   * no-op.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getNodes()` right after still returns the previous nodes, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:98-113`.
   */
  updateNode(
    id: string,
    nodeUpdate: Partial<NodeType> | ((node: NodeType) => Partial<NodeType>),
    options: { replace: boolean } = { replace: false },
  ): void {
    this.setNodes((prevNodes) =>
      prevNodes.map((node) => {
        if (node.id === id) {
          const nextNode = typeof nodeUpdate === 'function' ? nodeUpdate(node) : nodeUpdate;
          return options.replace && isNode<NodeType>(nextNode) ? nextNode : ({ ...node, ...nextNode } as NodeType);
        }
        return node;
      }),
    );
  }

  /**
   * Update a node's `data`. An updater function receives the current **node** (not its
   * `data`). The update is merged shallowly into the existing `data`, or replaces it with
   * `options.replace`. The flush emits one `replace` change for the node. An unknown id is a
   * no-op.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getNodes()` right after still returns the previous nodes, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:253-262`.
   *
   * @example
   * ```typescript
   * flow.updateNodeData('1', { label: 'Renamed' });
   * flow.updateNodeData('1', (node) => ({ count: (node.data['count'] as number) + 1 }));
   * flow.updateNodeData('1', { label: 'Only key left' }, { replace: true });
   * ```
   */
  updateNodeData(
    id: string,
    dataUpdate: Partial<NodeType['data']> | ((node: NodeType) => Partial<NodeType['data']>),
    options: { replace: boolean } = { replace: false },
  ): void {
    this.updateNode(
      id,
      (node) => {
        const nextData = typeof dataUpdate === 'function' ? dataUpdate(node) : dataUpdate;
        return (options.replace
          ? { ...node, data: nextData }
          : { ...node, data: { ...node.data, ...nextData } }) as Partial<NodeType>;
      },
      options,
    );
  }

  /** @internal Flushes the queued node and edge writes synchronously (agent bridge, helpers, tests). */
  flushQueues(): void {
    this.store.flushQueues();
  }

  /**
   * @internal Agent bridge: flushes the queues, then waits until the attached flow has rendered,
   * so a controlled host's `[nodes]` / `[edges]` rebind (from the flushed changesets) has reached
   * the store. With no flow attached (no `<ng-flow>` DOM node), it waits one microtask instead.
   * Registering the render hook schedules a render in both zoneless and zonal (hybrid) mode, so
   * this resolves even when nothing is dirty; it also resolves if the flow is destroyed first.
   */
  async whenSettled(): Promise<void> {
    this.store.flushQueues();
    if (this.store.domNode() === null) {
      await Promise.resolve();
      return;
    }
    await new Promise<void>((resolve) => {
      let unregister = (): void => {};
      try {
        unregister = this.destroyRef.onDestroy(resolve);
      } catch {
        // Already destroyed: nothing will render.
        resolve();
        return;
      }
      afterNextRender(
        () => {
          unregister();
          resolve();
        },
        { injector: this.injector },
      );
    });
  }

  /**
   * @internal Lands pending writes before a helper (or the agent bridge) plans from the store.
   * Flushes the queues. Uncontrolled (`[defaultNodes]` and `[defaultEdges]`): the store already
   * holds the result, so this returns `null` and the caller stays synchronous. Controlled (either
   * side): the flush only emits, and the host's re-bind reaches the store at its next render, so
   * this returns {@link whenSettled} for the caller to await. That also covers a write flushed
   * earlier in the tick that the host applied but hasn't re-bound yet.
   */
  settleWrites(): Promise<void> | null {
    this.store.flushQueues();
    if (this.store.hasDefaultNodes() && this.store.hasDefaultEdges()) return null;
    return this.whenSettled();
  }

  /**
   * @internal The live store arrays (not copies), for the agent bridge's drafts and snapshots.
   * Callers must not mutate them.
   */
  getStoreGraph(): { nodes: NodeType[]; edges: EdgeType[] } {
    return { nodes: this.store.nodes(), edges: this.store.edges() };
  }

  /**
   * Changes the parent of a node, keeping it visually in place. Equivalent to
   * React's `changeParent`.
   *
   * `parentId === null` moves the node to the top level. The new position is
   * computed by `changeParentNode` from `@angflow/system` (origin-corrected
   * with the node's own `origin`, falling back to `nodeOrigin`) and applied
   * through one `updateNode` call, so it is queued like {@link updateNode} and
   * the flush emits one `replace` change for the node. `parentId === nodeId` is a no-op; a missing node
   * or parent logs a warning and changes nothing. The caller must avoid
   * cycles (a parent that is a descendant of the node).
   */
  changeParent(nodeId: string, parentId: string | null): void {
    changeParentNode(
      nodeId,
      this.store.nodeLookup,
      parentId,
      this.store.nodeOrigin(),
      ({ nodeId: id, parentId: nextParentId, x, y }) => {
        this.updateNode(id, { parentId: nextParentId ?? undefined, position: { x, y } } as Partial<NodeType>);
      },
    );
  }

  /**
   * Size and position a group node to wrap its direct children (nodes with
   * `parentId === groupId`), keeping the children visually fixed. Sets the
   * group's `width`/`height` and moves its top-left to the wrapping box (with
   * `opts.padding`/`headerHeight`/`minWidth`/`minHeight`). No-op if the group is
   * unknown or has no children. Not animated.
   *
   * Computes everything up front from the current lookup: the wrapping box, the
   * group's new `position` (parent-relative when the group is nested) and each
   * child's parent-relative position against the box, which keeps the children
   * visually pinned. Then issues one queued `setNodes` updater, so the flush
   * emits one changeset with a `replace` for the group and for each child. It
   * never reads the store back.
   *
   * Writes issued before it land first: the queues are flushed before the plan, and in a
   * controlled flow it waits for the host's re-bind (one render) before planning.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   */
  async sizeGroupToChildren(groupId: string, opts?: GroupBoundsOptions): Promise<void> {
    const settling = this.settleWrites();
    if (settling) await settling;
    const group = this.getInternalNode(groupId);
    if (!group) return;
    const children = this.store.nodes()
      .filter((n) => n.parentId === groupId)
      .map((n) => this.getInternalNode(n.id))
      .filter((n): n is InternalNode<NodeType> => n != null);
    if (children.length === 0) return;

    const bounds = getGroupBounds(
      children.map((c) => ({ position: c.internals.positionAbsolute, measured: c.measured, width: c.width, height: c.height })),
      opts,
    );

    // The group's new raw position: its parent-relative space when nested, measured with its new size.
    const groupParent = group.parentId ? this.getInternalNode(group.parentId) : undefined;
    const groupPosition = groupParent
      ? this.absoluteToRelative(
          { ...group, width: bounds.width, height: bounds.height },
          bounds.position,
          groupParent.internals.positionAbsolute,
        )
      : bounds.position;
    // Each child keeps its drawn absolute, resolved against the group's NEW absolute (the box).
    const childPositions = new Map<string, XYPosition>(
      children.map((c) => [c.id, this.absoluteToRelative(c, c.internals.positionAbsolute, bounds.position)]),
    );

    this.setNodes((prev) =>
      prev.map((n) => {
        if (n.id === groupId) {
          return { ...n, position: groupPosition, width: bounds.width, height: bounds.height };
        }
        const position = childPositions.get(n.id);
        return position ? { ...n, position } : n;
      }),
    );
  }

  /**
   * Create a `type:'group'` node wrapping the given nodes, reparent them into it,
   * and pin them visually (their absolute positions are preserved). Returns the
   * group id. The group box wraps members with `padding`/`headerHeight` insets.
   *
   * Computes the box and each member's position relative to it up front, then
   * issues one queued `setNodes` updater: the flush emits one changeset with a
   * `replace` per member and an `add` for the group, which is appended after its
   * members. It never reads the store back.
   *
   * Writes issued before it land first (a node added in the same tick can be grouped): the
   * queues are flushed before the plan, and in a controlled flow it waits for the host's
   * re-bind (one render) before planning.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getNode(groupId)` right after the call (without awaiting) still returns `undefined`, as with `addNodes`.
   */
  async groupNodes(
    nodeIds: string[],
    opts?: { groupId?: string; label?: string; collapsed?: boolean; padding?: number; headerHeight?: number },
  ): Promise<string> {
    const settling = this.settleWrites();
    if (settling) await settling;
    const plan = this.planGroupNodes(nodeIds, opts);
    this.setNodes(plan.update);
    return plan.groupId;
  }

  /**
   * @internal The {@link groupNodes} computation, shared with the agent bridge so the math has
   * one source. Reads the current lookup (absolute positions and measured sizes) and returns
   * the group id plus a pure nodes updater: it reparents and repositions the members and appends
   * the group. Throws if `opts.groupId` already exists. Callers land pending writes first
   * ({@link settleWrites}); the planner itself only reads.
   */
  planGroupNodes(
    nodeIds: string[],
    opts?: { groupId?: string; label?: string; collapsed?: boolean; padding?: number; headerHeight?: number },
  ): { groupId: string; update: (nodes: NodeType[]) => NodeType[] } {
    const groupId = opts?.groupId ?? `group_${nodeIds.join('-')}`;
    if (this.getNode(groupId)) {
      throw new Error(`groupNodes: a node with id "${groupId}" already exists.`);
    }
    const members = nodeIds
      .map((id) => this.getInternalNode(id))
      .filter((n): n is InternalNode<NodeType> => n != null);
    const abs = new Map<string, XYPosition>();
    const memberBoxes: { position: { x: number; y: number }; measured?: { width?: number; height?: number }; width?: number | null; height?: number | null }[] = [];
    for (const m of members) {
      const a = this.getAbsolutePosition(m.id);
      if (!a) continue;
      abs.set(m.id, a);
      memberBoxes.push({ position: a, measured: m.measured, width: m.width, height: m.height });
    }
    const box = getGroupBounds(memberBoxes, {
      padding: opts?.padding ?? 20,
      headerHeight: opts?.headerHeight ?? 40,
    });
    const groupNode = {
      id: groupId,
      type: 'group',
      position: box.position,
      width: box.width,
      height: box.height,
      data: opts?.label != null ? { label: opts.label } : {},
      ...(opts?.collapsed != null ? { collapsed: opts.collapsed } : {}),
    } as unknown as NodeType;
    // The group is top-level and drawn at `box.position`, so that is each member's new parent absolute.
    const relative = new Map<string, XYPosition>();
    for (const m of members) {
      const a = abs.get(m.id);
      if (a) relative.set(m.id, this.absoluteToRelative(m, a, box.position));
    }

    // One write: reparent and reposition the members, and append the group
    // (adoptUserNodes resolves children listed before their parent).
    const update = (prev: NodeType[]): NodeType[] => [
      ...prev.map((n) => {
        const position = relative.get(n.id);
        return position ? { ...n, parentId: groupId, position } : n;
      }),
      groupNode,
    ];
    return { groupId, update };
  }

  /**
   * Reparent a node into `groupId` (or detach to top-level when `null`), keeping
   * it visually fixed. Caller must ensure no cycle (the agent bridge guards this).
   * The new position is computed by `changeParentNode`, as in {@link changeParent},
   * and applied through one {@link updateNode} call, so the reparent is one queued
   * `replace` change, applied or emitted on the next microtask.
   * Detaching (`null`) a node with `extent: 'parent'` also clears `extent` in
   * that changeset, as {@link dissolveGroup} does: a top-level node cannot use a
   * parent extent (error 005 on every drag frame otherwise).
   * A missing node or a missing (non-null) group is a silent no-op.
   * Writes issued before it land first (as for {@link groupNodes}), so a group added in the
   * same tick is found.
   */
  async setNodeGroup(nodeId: string, groupId: string | null): Promise<void> {
    const settling = this.settleWrites();
    if (settling) await settling;
    const patch = this.planNodeGroup(nodeId, groupId);
    if (patch) this.updateNode(nodeId, patch);
  }

  /**
   * @internal The {@link setNodeGroup} computation, shared with the agent bridge: the patch
   * (`parentId`, `position`, and `extent: undefined` when detaching an `extent: 'parent'` node)
   * that reparents `nodeId` while keeping it where it is drawn, from the current lookup.
   * `null` for a missing node, a missing (non-null) group, or `groupId === nodeId`.
   * Callers land pending writes first ({@link settleWrites}); the planner itself only reads.
   */
  planNodeGroup(nodeId: string, groupId: string | null): Partial<NodeType> | null {
    const node = this.getNode(nodeId);
    if (!node) return null;
    // Don't orphan parentId against a non-existent group (corrupts absolute coords).
    if (groupId != null && !this.getNode(groupId)) return null;
    // The extent clear is angflow-only; changeParent stays verbatim with upstream React.
    const clearExtent = groupId == null && node.extent === 'parent';
    let patch: Partial<NodeType> | null = null;
    changeParentNode(nodeId, this.store.nodeLookup, groupId, this.store.nodeOrigin(), ({ parentId: nextParentId, x, y }) => {
      patch = {
        parentId: nextParentId ?? undefined,
        position: { x, y },
        ...(clearExtent ? { extent: undefined } : {}),
      } as Partial<NodeType>;
    });
    return patch;
  }

  /**
   * Remove a group node; its direct children survive. Returns the freed ids.
   *
   * The children are reparented to the group's own parent (top-level if it had
   * none), staying where they are drawn (`internals.positionAbsolute`, including
   * any `extent: 'parent'` clamp; the one exception is an `extent: 'parent'` child
   * overhanging a grandparent, which the grandparent's clamp pulls inside). A
   * child of a top-level group loses `extent: 'parent'`; under a grandparent it
   * keeps it.
   *
   * The deletion set is computed first, with `getElementsToRemove` on a locally
   * reparented copy of the nodes, so the cascade can never reach the children
   * (a data-loss guard: nothing is written before the deletion set is known).
   * `onBeforeDelete` therefore sees just the group and its connected edges, and
   * runs before anything is emitted; while it is pending the children are still
   * in the group. Then one node changeset carries a `replace` per child and the
   * group's `remove` (after the edge removals, as in {@link deleteElements}),
   * and `onEdgesDelete` / `onNodesDelete` / `onDelete` fire as for
   * `deleteElements`.
   *
   * Writes issued before the call, in the same tick or while `onBeforeDelete` is
   * pending, are not reverted. Pending writes land before the deletion set is
   * computed and again before the reparent is planned: the queues are flushed,
   * and in a controlled flow it also waits for the host's re-bind (one render)
   * each time, because the host applies a flushed changeset to its own array and
   * `[nodes]` reaches the store only at the next render. Planning from the store
   * before that would emit `replace` changes built from stale nodes.
   *
   * If the group survives (a veto, a narrowing hook that keeps it, or a
   * `deletable: false` group) nothing is emitted and `[]` is returned. A
   * throwing or rejecting `onBeforeDelete` propagates, with nothing emitted.
   */
  async dissolveGroup(groupId: string): Promise<string[]> {
    const settling = this.settleWrites();
    if (settling) await settling;
    const group = this.getNode(groupId);
    if (!group) return [];

    // The cascade runs on a copy where the children already sit outside the group.
    const planned = this.planDissolve(groupId, group);
    const reparented = this.store.nodes().map((n) => planned.get(n.id) ?? n);
    const { nodes: matchedNodes, edges: matchedEdges } = await this.matchDeletion(
      { nodes: [{ id: groupId } as NodeType] },
      reparented,
      this.store.edges(),
    );
    if (!matchedNodes.some((n) => n.id === groupId)) return [];

    // Writes issued while the hook ran (or after the call, in its tick) land first, so the
    // reparent below starts from them.
    const resettling = this.settleWrites();
    if (resettling) await resettling;
    const deleted = new Set(matchedNodes.map((n) => n.id));
    const children = [...this.planDissolve(groupId, this.getNode(groupId) ?? group).values()].filter(
      (c) => !deleted.has(c.id),
    );
    this.emitDeletion(matchedNodes, matchedEdges, children.map((c) => replaceChange(c)));
    return children.map((c) => c.id);
  }

  /**
   * The direct children of `groupId`, reparented to `group.parentId` and positioned
   * to stay where they are drawn, keyed by id. Reads the current lookup only.
   */
  private planDissolve(groupId: string, group: NodeType): Map<string, NodeType> {
    const newParentId = group.parentId;
    const newParentPA = newParentId
      ? (this.getInternalNode(newParentId)?.internals.positionAbsolute ?? { x: 0, y: 0 })
      : { x: 0, y: 0 };
    const planned = new Map<string, NodeType>();
    for (const c of this.store.nodes()) {
      if (c.parentId !== groupId) continue;
      const internal = this.getInternalNode(c.id);
      const position = internal
        ? this.absoluteToRelative(internal, internal.internals.positionAbsolute, newParentPA)
        : { x: c.position.x + group.position.x, y: c.position.y + group.position.y };
      planned.set(c.id, {
        ...c,
        parentId: newParentId,
        position,
        ...(c.extent === 'parent' && newParentId === undefined ? { extent: undefined } : {}),
      });
    }
    return planned;
  }

  /**
   * Current rendered box of a group on the canvas: absolute top-left +
   * measured (or declared) size. Returns null for an unknown id.
   */
  getGroupBox(groupId: string): { x: number; y: number; width: number; height: number } | null {
    const node = this.getNode(groupId);
    if (!node) return null;
    const pos = this.getAbsolutePosition(groupId) ?? node.position;
    const internal = this.getInternalNode(groupId);
    const width = internal?.measured?.width ?? node.width ?? 0;
    const height = internal?.measured?.height ?? node.height ?? 0;
    return { x: pos.x, y: pos.y, width, height };
  }

  /**
   * Set a (group/parent) node's `collapsed` state, through {@link updateNode}: the
   * flush emits a `replace` change so controlled apps can journal it. angflow
   * derives descendant hiding and crossing-edge rerouting from this flag. An
   * unknown id is a no-op.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   */
  setNodeCollapsed(id: string, collapsed: boolean): void {
    this.updateNode(id, { collapsed } as Partial<NodeType>);
  }

  /**
   * Flip a node's `collapsed` state. No-op for unknown ids. The flip is an
   * updater resolved at flush time, so it composes with the writes queued before
   * it (two toggles in one tick cancel out).
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   */
  toggleNodeCollapsed(id: string): void {
    this.updateNode(id, (node) => ({ collapsed: !node.collapsed }) as Partial<NodeType>);
  }

  /**
   * Move many nodes at once from a position map (e.g. the result of
   * `layoutNodes`). Unknown ids are skipped. Animation defaults to the flow's
   * `[animate]` input; pass `opts.animate` (true/false/{duration}) to override
   * per call. Resolves when positions are applied — after the tween when
   * animating, immediately otherwise.
   *
   * Positions are in `node.position` space (parent-relative for child nodes).
   *
   * Pass `opts.coordinateSpace: 'absolute'` to provide flow-absolute coordinates
   * instead; parented nodes are translated to their parent-relative space
   * internally (top-level nodes are unaffected). Default is `'relative'`.
   */
  setNodePositions(
    positions: Record<string, { x: number; y: number }>,
    opts?: { animate?: boolean | { duration?: number }; coordinateSpace?: 'relative' | 'absolute' },
  ): Promise<void> {
    const resolved = opts?.coordinateSpace === 'absolute' ? this.toRelativePositions(positions) : positions;
    const valid: Record<string, { x: number; y: number }> = {};
    for (const [id, pos] of Object.entries(resolved)) {
      if (this.store.nodeLookup.has(id)) valid[id] = pos;
    }
    if (Object.keys(valid).length === 0) return Promise.resolve();

    const setting = opts?.animate ?? this.store.animate();
    const animated = (setting === true || (typeof setting === 'object' && setting !== null)) && !prefersReducedMotion();
    if (animated) {
      const duration =
        typeof setting === 'object' && setting !== null && (setting as { duration?: number }).duration != null
          ? (setting as { duration?: number }).duration!
          : this.store.animationDuration();
      return this.store.tweenNodePositions(valid, duration);
    }

    this.store.emitMoverPositions(valid);
    return Promise.resolve();
  }

  /**
   * Convert a flow-absolute position map into the store's `node.position` space
   * (parent-relative for parented nodes). Inverts the store's child transform
   * (`updateChildNode` → `calculateChildXYZ` → `getNodePositionWithOrigin`):
   * `relative = absolute − parentAbs + dims·origin`, using the child's origin
   * (`node.origin ?? store.nodeOrigin`) and resolved dimensions.
   *
   * `parentAbs` is the parent's NEW absolute position when the SAME map also
   * moves the parent (`positions[parentId]`) — exactly what compound
   * `layoutNodes` returns, which moves a group and its members together. Because
   * the incoming map is already in absolute space, the parent's own entry IS its
   * new absolute, so no recursion is needed. When the map does not move the
   * parent, we fall back to the parent's current `internals.positionAbsolute`.
   * This avoids resolving the child against the parent's *pre-move* absolute,
   * which would offset children by the parent's movement delta (compounding for
   * nested groups).
   *
   * Top-level nodes, unknown ids, and nodes whose parent is missing pass through
   * unchanged. The store re-applies extent clamping on write, so we don't clamp.
   */
  private toRelativePositions(
    positions: Record<string, { x: number; y: number }>,
  ): Record<string, { x: number; y: number }> {
    const out: Record<string, { x: number; y: number }> = {};
    for (const [id, abs] of Object.entries(positions)) {
      const node = this.store.nodeLookup.get(id);
      const parent = node?.parentId ? this.store.nodeLookup.get(node.parentId) : undefined;
      if (!node || !parent) {
        out[id] = abs;
        continue;
      }
      const pAbs = positions[node.parentId!] ?? parent.internals.positionAbsolute;
      out[id] = this.absoluteToRelative(node, abs, pAbs);
    }
    return out;
  }

  /** Inverse of the store's child transform: the raw `position` that draws `node` at `abs` under a parent drawn at `parentAbs`. */
  private absoluteToRelative(node: InternalNode<NodeType>, abs: XYPosition, parentAbs: XYPosition): XYPosition {
    const origin = node.origin ?? this.store.nodeOrigin();
    const w = node.measured?.width ?? node.width ?? node.initialWidth ?? 0;
    const h = node.measured?.height ?? node.height ?? node.initialHeight ?? 0;
    return { x: abs.x - parentAbs.x + w * origin[0], y: abs.y - parentAbs.y + h * origin[1] };
  }

  /**
   * One-call auto-layout: reads the current nodes/edges, runs `layoutFn`
   * (e.g. `layoutNodes` from `@angflow/angular/layout` — passed in, not
   * imported, so dagre stays out of bundles that never lay out), and applies
   * the returned positions via {@link setNodePositions}.
   *
   * ```ts
   * import { layoutNodes } from '@angflow/angular/layout';
   * flow.applyLayout(layoutNodes, { direction: 'LR' });
   * ```
   *
   * Internal nodes (with `measured` dimensions) are passed to `layoutFn`.
   * `opts.animate` overrides the flow's `[animate]` input for this call; all
   * other `opts` keys are forwarded to `layoutFn`.
   *
   * Positions are in `node.position` space (parent-relative for child nodes).
   *
   * Sub-flow note: `layoutNodes` and other flat layout fns emit positions in one
   * global (absolute) space. To place parented nodes from such a fn, pass
   * `opts.coordinateSpace: 'absolute'` — angflow then translates each parented
   * node into its parent-relative space on apply. (Group-aware *layout* itself —
   * clustering children within a box — is separate.)
   */
  async applyLayout<O extends Record<string, unknown>>(
    layoutFn: (
      nodes: InternalNode<NodeType>[],
      edges: EdgeType[],
      opts?: O,
    ) => Record<string, { x: number; y: number }> | Promise<Record<string, { x: number; y: number }>>,
    opts?: O & { animate?: boolean | { duration?: number }; coordinateSpace?: 'relative' | 'absolute' },
  ): Promise<void> {
    const { animate, coordinateSpace, ...layoutOpts } = opts ?? ({} as O & { animate?: boolean | { duration?: number }; coordinateSpace?: 'relative' | 'absolute' });
    const nodes = this.withLiveMeasurements(
      // Fallback for not-yet-measured nodes: a user NodeType lacks `internals`/`measured`,
      // so it cannot be proven an InternalNode<NodeType>; layout reads only position/id.
      this.store.nodes().map((n) => this.getInternalNode(n.id) ?? (n as unknown as InternalNode<NodeType>)),
    );
    const edges = this.withLiveEdgeLabels(this.store.edges());
    // Omit<O & {animate,coordinateSpace}, 'animate'|'coordinateSpace'> is structurally O but
    // TS can't prove it; the stripped keys are exactly the two we destructured out.
    const positions = await layoutFn(nodes, edges, layoutOpts as unknown as O);
    // Passing undefined animate/coordinateSpace is safe: setNodePositions does
    // `opts?.animate ?? store.animate()` and `coordinateSpace === 'absolute'`, so
    // undefined values fall back to the same defaults as omitting opts entirely.
    await this.setNodePositions(positions, { animate, coordinateSpace });
  }

  /**
   * Override each node's `measured` from its live rendered element
   * (`.xy-flow__node[data-id]`) when present. `offsetWidth/Height` are intrinsic
   * layout dims, unaffected by the pane's CSS scale — no zoom math. Reads only;
   * returns shallow clones so store objects are never mutated. Nodes with no
   * element (hidden / SSR / not-yet-rendered) or zero size pass through unchanged
   * so `layoutNodes`' measured→width→initial→default fallback still applies.
   */
  private withLiveMeasurements(nodes: InternalNode<NodeType>[]): InternalNode<NodeType>[] {
    const container = this.store.domNode();
    if (!container) return nodes;
    return nodes.map((n) => {
      const escaped = NgFlowService.cssEscapeId(n.id);
      const el = container.querySelector(`.xy-flow__node[data-id="${escaped}"]`) as HTMLElement | null;
      if (!el) return n;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      if (!width || !height) return n;
      return { ...n, measured: { width, height } };
    });
  }

  /**
   * Fill each edge's `labelWidth`/`labelHeight` from its live label element
   * when present, so `layoutNodes` can reserve dagre space for the label.
   * Edges render their label as an SVG
   * `<g class="xy-flow__edge-textwrapper">` inside the edge's `<g data-id>`;
   * it is measured with `getBBox()`, which is in the label's own user units
   * (flow units, unaffected by the viewport zoom) and includes the background
   * rect's padding. Reads only; returns shallow clones. Edges with no rendered
   * label pass through unchanged.
   */
  private withLiveEdgeLabels(edges: EdgeType[]): EdgeType[] {
    const container = this.store.domNode();
    if (!container) return edges;
    return edges.map((e) => {
      const escaped = NgFlowService.cssEscapeId(e.id);
      // Custom edges render their label through BaseEdgeComponent inside the
      // `.ng-flow__custom-edge` overlay, which is tagged with the edge id.
      const el = (container.querySelector(
        `.xy-flow__edge [data-id="${escaped}"] .xy-flow__edge-textwrapper`,
      ) ?? container.querySelector(
        `.ng-flow__custom-edge[data-edge-label-for="${escaped}"] .xy-flow__edge-textwrapper`,
      )) as SVGGraphicsElement | null;
      const box = el?.getBBox?.();
      if (!box) return e;
      const labelWidth = box.width;
      const labelHeight = box.height;
      if (!labelWidth || !labelHeight) return e;
      return { ...e, labelWidth, labelHeight } as EdgeType;
    });
  }

  /**
   * Escape a string for use in a CSS attribute selector value.
   * Uses the native `CSS.escape` when available (browser), and falls back to a
   * minimal implementation for SSR / jsdom environments.
   */
  private static cssEscapeId(id: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(id);
    }
    // Minimal fallback: escape characters that are special inside CSS strings/selectors
    return id.replace(/["\\]/g, '\\$&');
  }

  // ── Edge Operations ───────────────────────────────────────────────────

  /** Look up an edge by id. */
  getEdge(id: string): EdgeType | undefined {
    return this.store.edgeLookup.get(id) as EdgeType | undefined;
  }

  /**
   * Return shallow copies (`{ ...edge }`) of all edges. Mutating a copy changes nothing in the
   * flow; use {@link getEdge} for the live edge object. Ported from React `useReactFlow().getEdges`.
   */
  getEdges(): EdgeType[] {
    return this.store.edges().map((e) => ({ ...e }));
  }

  /**
   * Replace the edges array, or update it with a function of the current edges. Every write in
   * one tick (`setEdges`, `addEdges`, `updateEdge*`) is folded into one write. A controlled
   * flow gets one `(edgesChange)` with the `add` / `replace` / `remove` diff (empty when nothing
   * changed, as in React); an uncontrolled one stores the result and emits nothing.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getEdges()` right after still returns the previous edges, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:75-77`.
   */
  setEdges(payload: EdgeType[] | ((edges: EdgeType[]) => EdgeType[])): void {
    this.store.edgeQueue.push(payload);
  }

  /**
   * Append one or more edges.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getEdges()` right after still returns the previous edges, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:147-150`.
   */
  addEdges(payload: EdgeType | EdgeType[]): void {
    const newEdges = Array.isArray(payload) ? payload : [payload];
    this.store.edgeQueue.push((edges) => [...edges, ...newEdges]);
  }

  /**
   * Update a single edge with a partial, or with an updater function resolved against the
   * edge at flush time. The partial is merged shallowly (`{ ...edge, ...update }`). With
   * `options.replace` and a full edge, the edge is replaced as given. A controlled flow gets a
   * `replace` change for the edge. An unknown id is a no-op.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getEdges()` right after still returns the previous edges, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:115-130`.
   */
  updateEdge(
    id: string,
    edgeUpdate: Partial<EdgeType> | ((edge: EdgeType) => Partial<EdgeType>),
    options: { replace: boolean } = { replace: false },
  ): void {
    this.setEdges((prevEdges) =>
      prevEdges.map((edge) => {
        if (edge.id === id) {
          const nextEdge = typeof edgeUpdate === 'function' ? edgeUpdate(edge) : edgeUpdate;
          return options.replace && isEdge<EdgeType>(nextEdge) ? nextEdge : ({ ...edge, ...nextEdge } as EdgeType);
        }
        return edge;
      }),
    );
  }

  /**
   * Update an edge's `data`. An updater function receives the current **edge** (not its
   * `data`). The update is merged shallowly into the existing `data`, or replaces it with
   * `options.replace`. An unknown id is a no-op.
   *
   * Queued: applied (uncontrolled) or emitted (controlled) on the next microtask.
   * `getEdges()` right after still returns the previous edges, as in React.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:278-287`.
   */
  updateEdgeData(
    id: string,
    dataUpdate: Partial<EdgeType['data']> | ((edge: EdgeType) => Partial<EdgeType['data']>),
    options: { replace: boolean } = { replace: false },
  ): void {
    this.updateEdge(
      id,
      (edge) => {
        const nextData = typeof dataUpdate === 'function' ? dataUpdate(edge) : dataUpdate;
        return (options.replace
          ? { ...edge, data: nextData }
          : { ...edge, data: { ...edge.data, ...nextData } }) as Partial<EdgeType>;
      },
      options,
    );
  }

  /**
   * Set or modify node/edge selection programmatically. Independent of the
   * global `multiSelectionActive()` mode — pass `additive: true` to add to the
   * current selection, omit it (or pass `false`) to replace the current
   * selection with the given ids.
   *
   * Selection changes flow through the normal change pipeline, so consumers
   * subscribed to `(nodesChange)` / `(edgesChange)` will see selection-change
   * entries.
   *
   * Pass `{}` (or empty arrays) with `additive: false` (the default) to clear
   * the entire selection.
   */
  setSelection(params: { nodeIds?: string[]; edgeIds?: string[]; additive?: boolean }): void {
    const additive = params.additive ?? false;
    const nodeIds = params.nodeIds;
    const edgeIds = params.edgeIds;

    this.store.batch(() => {
      if (!additive) {
        this.store.unselectNodesAndEdges();
      }

      if (nodeIds && nodeIds.length > 0) {
        const changes = nodeIds.map((id) => ({ id, type: 'select' as const, selected: true }));
        this.store.emitNodeChanges(changes as NodeChange<NodeType>[]);
      }

      if (edgeIds && edgeIds.length > 0) {
        const changes = edgeIds.map((id) => ({ id, type: 'select' as const, selected: true }));
        this.store.emitEdgeChanges(changes as EdgeChange<EdgeType>[]);
      }
    });
  }

  // ── Delete ────────────────────────────────────────────────────────────

  /**
   * Whether the host has registered an `onBeforeDelete` veto hook on this flow.
   * Useful for callers (e.g. the agent bridge) that take a synchronous deletion
   * path and want to detect when they're silently bypassing the host's veto.
   */
  hasOnBeforeDeleteHook(): boolean {
    return this.store.onBeforeDelete !== null;
  }

  /**
   * @internal Agent-bridge helper, not public API (like hasOnBeforeDeleteHook): the zoom
   * `fitView(options)` would land on and whether the min-zoom floor clamps it, from the same
   * inputs as the fit. `null` when there is nothing to fit or pan/zoom isn't initialised.
   */
  measureFitView(options?: FitViewOptionsBase<NodeType>): { zoom: number; clamped: boolean } | null {
    if (!this.store.panZoom()) return null;
    const viewport = getFitViewport(
      {
        nodes: this.store.nodeLookup,
        width: this.store.width(),
        height: this.store.height(),
        minZoom: this.store.minZoom(),
        maxZoom: this.store.maxZoom(),
      },
      options
    );
    if (!viewport) return null;
    const effMin = options?.minZoom ?? this.store.minZoom();
    return { zoom: viewport.zoom, clamped: viewport.zoom <= effMin + FIT_CLAMP_EPSILON };
  }

  /** @internal Agent-bridge helper: the target of `fitBounds(bounds, options)`; `null` without pan/zoom. */
  measureFitBounds(
    bounds: Rect,
    options?: { padding?: Padding; minZoom?: number; maxZoom?: number }
  ): { zoom: number; clamped: boolean } | null {
    if (!this.store.panZoom()) return null;
    const effMin = options?.minZoom ?? this.store.minZoom();
    const effMax = options?.maxZoom ?? this.store.maxZoom();
    const viewport = getViewportForBounds(bounds, this.store.width(), this.store.height(), effMin, effMax, options?.padding ?? defaultFitViewPadding);
    return { zoom: viewport.zoom, clamped: viewport.zoom <= effMin + FIT_CLAMP_EPSILON };
  }

  /**
   * Delete the specified nodes and/or edges, like pressing the delete key
   * (upstream `useReactFlow().deleteElements`). `{ id }` stubs are accepted.
   *
   * - Deleting a node also deletes its descendants (child nodes, recursively).
   * - Nodes and edges with `deletable: false` are skipped; a protected child of
   *   a deleted parent survives and keeps its now-dangling `parentId`.
   * - Deletable edges connected to deleted nodes are included.
   * - If an `onBeforeDelete` hook is set it receives the matched set and may
   *   return `false` to cancel, `true` to proceed, or `{ nodes, edges }` to
   *   delete exactly that set instead (sync or async). It is never called with
   *   an empty set.
   * - `onEdgesDelete`, `onNodesDelete` and `onDelete` each fire once, before
   *   their removal is applied.
   *
   * @returns The nodes and edges that were actually deleted (empty arrays if
   *          `onBeforeDelete` vetoed the deletion).
   */
  async deleteElements(params: DeleteElementsOptions): Promise<{ deletedNodes: NodeType[]; deletedEdges: EdgeType[] }> {
    const { nodes: matchingNodes, edges: matchingEdges } = await this.matchDeletion(params, this.store.nodes(), this.store.edges());
    this.emitDeletion(matchingNodes, matchingEdges);
    return { deletedNodes: matchingNodes, deletedEdges: matchingEdges };
  }

  /**
   * The deletion set for `params` over `nodes` / `edges`: `getElementsToRemove`
   * with the host's `onBeforeDelete`, which is never asked about an empty set.
   */
  private matchDeletion(
    params: DeleteElementsOptions,
    nodes: NodeType[],
    edges: EdgeType[],
  ): Promise<{ nodes: NodeType[]; edges: EdgeType[] }> {
    const hook = this.store.onBeforeDelete;
    return getElementsToRemove<NodeType, EdgeType>({
      nodesToRemove: (params.nodes ?? []) as Partial<NodeType>[],
      edgesToRemove: (params.edges ?? []) as Partial<EdgeType>[],
      nodes,
      edges,
      // Angflow never asks the host about an empty set.
      onBeforeDelete: hook
        ? async (p) => (p.nodes.length === 0 && p.edges.length === 0 ? true : hook(p))
        : undefined,
    });
  }

  /**
   * Emit a matched deletion, as React's `deleteElements`: `onEdgesDelete` and the
   * edge removals, then `onNodesDelete` and the node removals, then `onDelete`.
   * `extraNodeChanges` (dissolveGroup's reparent) lead the node changeset, so they
   * land in the same changeset as the removals; they are emitted only alongside
   * node removals.
   *
   * Ported from React `packages/react/src/hooks/useReactFlow.ts:179-198`.
   */
  private emitDeletion(
    matchingNodes: NodeType[],
    matchingEdges: EdgeType[],
    extraNodeChanges: NodeChange<NodeType>[] = [],
  ): void {
    if (matchingEdges.length > 0) {
      this.store.onEdgesDelete?.(matchingEdges);
      this.store.emitEdgeChanges(matchingEdges.map((e) => removeChange(e.id)));
    }
    if (matchingNodes.length > 0) {
      this.store.onNodesDelete?.(matchingNodes);
      this.store.emitNodeChanges([...extraNodeChanges, ...matchingNodes.map((n) => removeChange(n.id))]);
    }
    if (matchingNodes.length > 0 || matchingEdges.length > 0) {
      this.store.onDelete?.({ nodes: matchingNodes, edges: matchingEdges });
    }
  }

  // ── Spatial Queries ───────────────────────────────────────────────────

  /**
   * Return all nodes whose bounding box overlaps `node`'s bounding box.
   *
   * @param partially When `true` (default), nodes that merely overlap count;
   *   when `false`, only nodes fully contained within `node` are returned.
   */
  getIntersectingNodes(node: NodeType, partially = true): NodeType[] {
    const internalNode = this.store.nodeLookup.get(node.id);
    if (!internalNode) return [];

    const nodeRect = {
      x: internalNode.internals?.positionAbsolute?.x ?? node.position.x,
      y: internalNode.internals?.positionAbsolute?.y ?? node.position.y,
      width: internalNode.measured?.width ?? node.width ?? 0,
      height: internalNode.measured?.height ?? node.height ?? 0,
    };

    return this.store.nodes().filter((n) => {
      if (n.id === node.id) return false;
      const otherNode = this.store.nodeLookup.get(n.id);
      if (!otherNode) return false;

      const otherRect = {
        x: otherNode.internals?.positionAbsolute?.x ?? n.position.x,
        y: otherNode.internals?.positionAbsolute?.y ?? n.position.y,
        width: otherNode.measured?.width ?? n.width ?? 0,
        height: otherNode.measured?.height ?? n.height ?? 0,
      };

      if (partially) {
        return !(nodeRect.x + nodeRect.width < otherRect.x ||
                 otherRect.x + otherRect.width < nodeRect.x ||
                 nodeRect.y + nodeRect.height < otherRect.y ||
                 otherRect.y + otherRect.height < nodeRect.y);
      }
      return nodeRect.x <= otherRect.x &&
             nodeRect.y <= otherRect.y &&
             nodeRect.x + nodeRect.width >= otherRect.x + otherRect.width &&
             nodeRect.y + nodeRect.height >= otherRect.y + otherRect.height;
    });
  }

  /**
   * Whether `node`'s bounding box intersects `area`. `partially` has the
   * same semantics as {@link getIntersectingNodes}.
   */
  isNodeIntersecting(node: NodeType, area: Rect, partially = true): boolean {
    const internalNode = this.store.nodeLookup.get(node.id);
    if (!internalNode) return false;

    const nodeRect = {
      x: internalNode.internals?.positionAbsolute?.x ?? node.position.x,
      y: internalNode.internals?.positionAbsolute?.y ?? node.position.y,
      width: internalNode.measured?.width ?? node.width ?? 0,
      height: internalNode.measured?.height ?? node.height ?? 0,
    };

    if (partially) {
      return !(nodeRect.x + nodeRect.width < area.x ||
               area.x + area.width < nodeRect.x ||
               nodeRect.y + nodeRect.height < area.y ||
               area.y + area.height < nodeRect.y);
    }
    return area.x <= nodeRect.x &&
           area.y <= nodeRect.y &&
           area.x + area.width >= nodeRect.x + nodeRect.width &&
           area.y + area.height >= nodeRect.y + nodeRect.height;
  }

  /** Compute the axis-aligned bounding `Rect` that contains all given nodes. */
  getNodesBounds(nodes: NodeType[]): Rect {
    return getNodesBoundsSystem(nodes, { nodeLookup: this.store.nodeLookup, nodeOrigin: this.store.nodeOrigin() });
  }

  /**
   * Ids of all nodes currently hidden because an ancestor group is collapsed
   * (nesting-aware). Non-reactive snapshot — prefer the store signal in templates.
   */
  getCollapsedHiddenIds(): string[] {
    return Array.from(this.store.collapsedHiddenIds());
  }

  // ── Connection Queries ────────────────────────────────────────────────

  /** Return all edges that are incident to any of the given node ids (either end). */
  getConnectedEdges(nodeIds: string | string[]): EdgeType[] {
    const ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    // getConnectedEdges only reads `.id`; pass id-only stubs as NodeBase.
    const nodeObjects = ids.map(id => ({ id })) as NodeBase[];
    return getConnectedEdgesSystem<NodeBase, EdgeType>(nodeObjects, this.store.edges());
  }

  /**
   * Connections of a node (`Connection & { edgeId }`), optionally narrowed to one handle type
   * and, together with `type`, one handle id. A `handleId` without a `type` is ignored, as upstream.
   */
  getNodeConnections(params: { nodeId: string; type?: HandleType | null; handleId?: string | null }): NodeConnection[] {
    return getConnectionsFromLookup(this.store.connectionLookup, params);
  }

  // ── Serialization ─────────────────────────────────────────────────────

  /**
   * Snapshot of `{ nodes, edges, viewport }` suitable for persistence. The nodes and edges are
   * shallow copies, as in React (`useReactFlow.ts:151-165`). Feed the result back into
   * `[nodes]` / `[edges]` / `[viewport]` bindings (or `setNodes` / `setEdges` / `setViewport`)
   * to restore.
   */
  toObject() {
    return {
      nodes: this.store.nodes().map((n) => ({ ...n })),
      edges: this.store.edges().map((e) => ({ ...e })),
      viewport: this.store.viewport(),
    };
  }

  // ── Signal-based queries (Angular equivalents of React hooks) ──────

  /**
   * Returns a signal containing the data for specific node(s).
   * Equivalent to React's `useNodesData()`.
   */
  selectNodesData(nodeIds: string | string[]): Signal<{ id: string; data: Record<string, unknown>; type?: string }[]> {
    const ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    return computed(() => {
      this.store.version();
      return ids
        .map(id => {
          const node = this.store.nodeLookup.get(id);
          const userNode = node?.internals?.userNode as NodeType | undefined;
          if (!userNode) return null;
          return { id: userNode.id, data: userNode.data as Record<string, unknown>, type: userNode.type };
        })
        .filter((n): n is NonNullable<typeof n> => n !== null);
    }, { equal: shallowNodeData });
  }

  /**
   * Returns a signal with the connections of a node, optionally narrowed by handle type and handle id.
   * Equivalent to React's `useNodeConnections({ id, handleType, handleId })`.
   */
  selectNodeConnections(params: { nodeId: string; type?: HandleType | null; handleId?: string | null }): Signal<NodeConnection[]> {
    return computed(() => {
      this.store.version();
      return getConnectionsFromLookup(this.store.connectionLookup, params);
    });
  }

  /**
   * Returns a signal with the user node for a given ID (`undefined` when missing).
   * Notifies when that node object is replaced (every change to a node, a drag
   * move included, produces a new object), not when other nodes change, and not
   * on measurement alone (`measured` lives on the internal node).
   * Equivalent to React's `useNode()`, which reads `nodeLookup.get(id).internals.userNode`.
   */
  selectNode(nodeId: string): Signal<NodeType | undefined> {
    return computed(() => {
      // nodes() is read for the dependency only. setNodes updates the lookup
      // before writing nodes(), and its internals.userNode is the very object
      // held in nodes(), so the O(1) lookup returns what find() would.
      this.store.nodes();
      return this.store.nodeLookup.get(nodeId)?.internals.userNode as NodeType | undefined;
    });
  }

  /**
   * Returns a signal with the edge for a given ID (`undefined` when missing).
   * Notifies only when the edge object itself changes, not when other edges change.
   * Equivalent to React's `useEdge()`.
   */
  selectEdge(edgeId: string): Signal<EdgeType | undefined> {
    return computed(() => {
      // edges() is read for the dependency only; setEdges fills the edge lookup
      // with the same objects before writing edges().
      this.store.edges();
      return this.store.edgeLookup.get(edgeId);
    });
  }

  /**
   * Returns a signal with the internal nodes for the given IDs, in the given
   * order. Duplicate IDs are collapsed and missing IDs are skipped. Notifies when
   * a tracked internal node is replaced (a move, a drag flag, a measurement) or
   * the set of found nodes changes, compared shallowly as React's `useShallow`.
   * Equivalent to React's `useInternalNodes()`.
   */
  selectInternalNodes(nodeIds: readonly string[]): Signal<InternalNode<NodeType>[]> {
    return computed(
      () => {
        this.store.version();
        const result: InternalNode<NodeType>[] = [];
        for (const id of new Set(nodeIds)) {
          const node = this.store.nodeLookup.get(id) as InternalNode<NodeType> | undefined;
          if (node) result.push(node);
        }
        return result;
      },
      { equal: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
    );
  }

  /**
   * Returns a signal with the internal node for a given ID. Notifies when that
   * internal node is replaced (a move, a drag flag, a measurement).
   * Equivalent to React's `useInternalNode()`.
   */
  selectInternalNode(nodeId: string): Signal<InternalNode<NodeType> | undefined> {
    return computed(() => {
      this.store.version();
      return this.store.nodeLookup.get(nodeId) as InternalNode<NodeType> | undefined;
    });
  }

  /**
   * Returns a signal indicating whether all nodes have been initialized (have
   * measured dimensions). Equivalent to React's `useNodesInitialized()`.
   *
   * By default `hidden` nodes are ignored (they are never measured). Pass
   * `{ includeHiddenNodes: true }` to require hidden nodes to be measured too.
   */
  selectNodesInitialized(options?: { includeHiddenNodes?: boolean }): Signal<boolean> {
    if (!options?.includeHiddenNodes) return this.store.nodesInitialized;
    return computed(() => {
      this.store.version();
      const lookup = this.store.nodeLookup;
      if (lookup.size === 0) return false;
      for (const node of lookup.values()) {
        const m = node.measured;
        if (!m || m.width === undefined || m.height === undefined) return false;
      }
      return true;
    });
  }

  /**
   * Triggers a recalculation of node internals (e.g., after handle positions change).
   * Elements are collected synchronously and measured in the next animation frame, so read
   * `handleBounds` after a frame, not straight after the call.
   * Equivalent to React's `useUpdateNodeInternals()`.
   */
  updateNodeInternals(nodeIds: string | string[]): void {
    const ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    const domNode = this.store.domNode();
    if (!domNode) return;

    const updates = new Map<string, InternalNodeUpdate>();
    for (const id of ids) {
      const nodeEl = domNode.querySelector(
        `.xy-flow__node[data-id="${NgFlowService.cssEscapeId(id)}"]`,
      ) as HTMLDivElement | null;
      if (nodeEl) {
        updates.set(id, { id, nodeElement: nodeEl, force: true });
      }
    }

    if (updates.size === 0) return;
    // Elements are collected now; the measurement runs next frame (React's useUpdateNodeInternals).
    if (typeof requestAnimationFrame === 'function') {
      // Guarded like the queue's frame: a frame that fires after destroy measures nothing.
      const id: number = requestAnimationFrame(() => {
        this.internalsFrames.delete(id);
        if (!this.destroyed) this.store.updateNodeInternals(updates);
      });
      this.internalsFrames.add(id);
    } else {
      this.store.updateNodeInternals(updates);
    }
  }

  /**
   * Returns a reactive signal of the current viewport.
   * Equivalent to React's `useViewport()` / `useOnViewportChange()`.
   */
  selectViewport(): Signal<Viewport> {
    return this.store.viewport;
  }

  /**
   * Returns a reactive signal of the currently selected nodes and edges.
   * Equivalent to React's `useOnSelectionChange()`.
   */
  selectSelectedElements(): Signal<{ nodes: NodeType[]; edges: EdgeType[] }> {
    return computed(() => ({
      nodes: this.store.selectedNodes() as NodeType[],
      edges: this.store.selectedEdges() as EdgeType[],
    }));
  }

  private readonly keyPressedSignals = new Map<string, Signal<boolean>>();

  /**
   * Returns a signal that tracks whether a specific key (or any key in an array) is currently pressed.
   * Equivalent to React's `useKeyPress()`. Signals are cached per key set, so
   * repeated calls don't stack document listeners. SSR-safe: returns an inert
   * `false` signal when `document` is unavailable.
   * Automatically cleaned up when the service is destroyed.
   */
  selectKeyPressed(keyCode: string | string[]): Signal<boolean> {
    const keys = Array.isArray(keyCode) ? keyCode : [keyCode];
    const cacheKey = keys.join('\0');
    const cached = this.keyPressedSignals.get(cacheKey);
    if (cached) return cached;

    if (!this.doc) {
      const inert = signal(false).asReadonly();
      this.keyPressedSignals.set(cacheKey, inert);
      return inert;
    }

    // Each spec is a '+'-separated combo whose parts must all be held together;
    // the signal is true when ANY spec matches. Parts match against both
    // KeyboardEvent.key and .code, so 'a', 'KeyA', 'Meta+a', 'Control+Shift+s'
    // all work. A plain 'Shift' or an array ['a','d'] behaves as before.
    const keySpecs = keys.map((k) => k.split('+').map((s) => s.trim()).filter(Boolean));
    const downKeys = new Set<string>();
    const matches = () => keySpecs.some((parts) => parts.length > 0 && parts.every((p) => downKeys.has(p)));

    const pressed = signal(false);
    const onKeyDown = (e: KeyboardEvent) => {
      downKeys.add(e.key);
      downKeys.add(e.code);
      pressed.set(matches());
    };
    const onKeyUp = (e: KeyboardEvent) => {
      downKeys.delete(e.key);
      downKeys.delete(e.code);
      pressed.set(matches());
    };
    // Reset on blur: keyup is not delivered after the window loses focus
    // (Cmd/Alt+Tab, native menus), which would otherwise leave the key stuck.
    const onBlur = () => {
      downKeys.clear();
      pressed.set(false);
    };
    const win = this.doc.defaultView;

    this.doc.addEventListener('keydown', onKeyDown);
    this.doc.addEventListener('keyup', onKeyUp);
    win?.addEventListener('blur', onBlur);

    this.destroyRef.onDestroy(() => {
      this.doc!.removeEventListener('keydown', onKeyDown);
      this.doc!.removeEventListener('keyup', onKeyUp);
      win?.removeEventListener('blur', onBlur);
    });

    const readonlySignal = pressed.asReadonly();
    this.keyPressedSignals.set(cacheKey, readonlySignal);
    return readonlySignal;
  }

  // ── State queries ─────────────────────────────────────────────────────

  /**
   * Whether the viewport/panZoom has been initialized.
   */
  get viewportInitialized(): boolean {
    return this.store.panZoom() !== null;
  }

  /**
   * Returns a signal containing the data for specific edge(s).
   */
  selectEdgesData(edgeIds: string | string[]): Signal<{ id: string; data: Record<string, unknown>; type?: string }[]> {
    const ids = Array.isArray(edgeIds) ? edgeIds : [edgeIds];
    return computed(() => {
      this.store.version();
      return ids
        .map(id => {
          const edge = this.store.edges().find(e => e.id === id);
          if (!edge) return null;
          return { id: edge.id, data: edge.data as Record<string, unknown>, type: edge.type };
        })
        .filter((e): e is NonNullable<typeof e> => e !== null);
    });
  }

  // ── Computed Graph Signals ─────────────────────────────────────────

  /**
   * Returns a reactive signal of the outgoing neighbor nodes for a given node ID.
   */
  selectOutgoers(nodeId: string): Signal<NodeType[]> {
    return computed(() => {
      this.store.version();
      const nodes = this.store.nodes();
      const edges = this.store.edges();
      const node = nodes.find(n => n.id === nodeId);
      if (!node) return [];
      return getOutgoersSystem<NodeType, EdgeType>(node, nodes, edges);
    });
  }

  /**
   * Returns a reactive signal of the incoming neighbor nodes for a given node ID.
   */
  selectIncomers(nodeId: string): Signal<NodeType[]> {
    return computed(() => {
      this.store.version();
      const nodes = this.store.nodes();
      const edges = this.store.edges();
      const node = nodes.find(n => n.id === nodeId);
      if (!node) return [];
      return getIncomersSystem<NodeType, EdgeType>(node, nodes, edges);
    });
  }

  /**
   * Returns a reactive signal of all edges connected to a given node ID (as source or target).
   */
  selectConnectedEdges(nodeId: string): Signal<EdgeType[]> {
    return computed(() => {
      this.store.version();
      return getConnectedEdgesSystem<NodeBase, EdgeType>(
        [{ id: nodeId }] as NodeBase[],
        this.store.edges()
      );
    });
  }

  // ── Change Middleware ──────────────────────────────────────────────

  /**
   * Registers middleware that intercepts node changes before they are applied.
   * Returns an unregister function.
   */
  onNodesChangeMiddleware(id: string, fn: (changes: import('@angflow/system').NodeChange<NodeType>[]) => import('@angflow/system').NodeChange<NodeType>[]): () => void {
    this.store.nodesChangeMiddleware.set(id, fn);
    return () => { this.store.nodesChangeMiddleware.delete(id); };
  }

  /**
   * Registers middleware that intercepts edge changes before they are applied.
   * Returns an unregister function.
   */
  onEdgesChangeMiddleware(id: string, fn: (changes: import('@angflow/system').EdgeChange<EdgeType>[]) => import('@angflow/system').EdgeChange<EdgeType>[]): () => void {
    this.store.edgesChangeMiddleware.set(id, fn);
    return () => { this.store.edgesChangeMiddleware.delete(id); };
  }

  // ── Handle Data ───────────────────────────────────────────────────────

  /**
   * Look up the user-supplied data attached to a handle via `<ng-flow-handle [data]="...">`.
   *
   * @remarks
   * Returns `undefined` if no data is registered. Typically used from
   * `isValidConnection` callbacks to compare source / target handle types.
   *
   * @param nodeId - The node id hosting the handle.
   * @param handleId - The handle id (or `null` if the handle has no id).
   * @param type - `'source'` or `'target'`.
   */
  getHandleData(nodeId: string, handleId: string | null, type: HandleType): unknown {
    return this.store.getHandleData(nodeId, handleId, type);
  }

  // ── Node templates (agent bridge) ─────────────────────────────────────

  /** Reactive view of the data-driven node templates registered on this flow. */
  readonly nodeTemplates: Signal<ReadonlyMap<string, NodeTemplateSpec>> = computed(() =>
    this.store.nodeTemplates(),
  );

  /** Register (or overwrite) a data-driven node template. Renders live via signals. */
  registerNodeTemplate(name: string, spec: NodeTemplateSpec): void {
    const next = new Map(this.store.nodeTemplates());
    next.set(name, spec);
    this.store.nodeTemplates.set(next);
  }

  /** Remove a registered template. Returns whether it existed. */
  unregisterNodeTemplate(name: string): boolean {
    const current = this.store.nodeTemplates();
    if (!current.has(name)) return false;
    const next = new Map(current);
    next.delete(name);
    this.store.nodeTemplates.set(next);
    return true;
  }

  /** List registered templates with their full specs. */
  getNodeTemplates(): Array<{ name: string; spec: NodeTemplateSpec }> {
    return Array.from(this.store.nodeTemplates().entries()).map(([name, spec]) => ({
      name,
      spec,
    }));
  }

  // ── Type discovery (agent bridge) ──────────────────────────────────────

  /**
   * Every node type name renderable on this flow, tagged with its source.
   * Later sources win for duplicate names, mirroring renderer precedence
   * (host components shadow built-ins; templates cannot collide — the bridge
   * rejects registration of names claimed by builtin/host).
   * Note: content-projected `<ng-template ngFlowNodeType>` types are reported
   * as 'host' — both host sources are equivalent from an agent's perspective
   * (app-provided, data contract unknown, not overridable).
   */
  getNodeTypeNames(): Array<{ name: string; source: 'builtin' | 'host' | 'template' }> {
    const result = new Map<string, 'builtin' | 'host' | 'template'>();
    for (const name of BUILT_IN_NODE_TYPE_NAMES) result.set(name, 'builtin');
    for (const name of this.store.hostNodeTypeNames()) result.set(name, 'host');
    for (const name of this.store.contentNodeTemplateNames()) result.set(name, 'host');
    for (const name of this.store.nodeTemplates().keys()) result.set(name, 'template');
    return Array.from(result.entries()).map(([name, source]) => ({ name, source }));
  }

  /** Every edge type name renderable on this flow, tagged with its source. */
  getEdgeTypeNames(): Array<{ name: string; source: 'builtin' | 'host' | 'template' }> {
    const result = new Map<string, 'builtin' | 'host' | 'template'>();
    for (const name of BUILT_IN_EDGE_TYPE_NAMES) result.set(name, 'builtin');
    for (const name of this.store.hostEdgeTypeNames()) result.set(name, 'host');
    return Array.from(result.entries()).map(([name, source]) => ({ name, source }));
  }
}
