import { Injectable, OnDestroy, signal, computed, type WritableSignal, type Signal } from '@angular/core';
import {
  adoptUserNodes,
  updateAbsolutePositions,
  panBy as panBySystem,
  updateNodeInternals as updateNodeInternalsSystem,
  updateConnectionLookup,
  addEdge,
  handleExpandParent,
  fitViewport,
  getViewportForBounds,
  getHandlePosition,
  pointToRendererPoint,
  infiniteExtent,
  clampPosition,
  getNodeDimensions,
  isCoordinateExtent,
  ConnectionMode,
  initialConnection,
  defaultAriaLabelConfig,
  Position,
  getNodesInside,
  calculateNodePosition,
  snapPosition,
  type XYPosition,
  type NodeChange,
  type EdgeChange,
  type SelectionChange,
  NodeChangeset,
  EdgeChangeset,
  selectionChange,
  getSelectionChanges,
  type ParentExpandChild,
  type Transform,
  type Viewport,
  type PanZoomInstance,
  type CoordinateExtent,
  type NodeOrigin,
  type SnapGrid,
  type ConnectionState,
  type SelectionRect,
  type InternalNodeBase,
  type NodeLookup,
  type ParentLookup,
  type EdgeLookup,
  type OnError,
  type ZIndexMode,
  type AriaLabelConfig,
  type FitViewOptionsBase,
  type FitBoundsOptions,
  type Rect,
  type HandleType,
  type OnConnectEnd,
  type FinalConnectionState,
  setDevWarnSink,
  defaultFitViewPadding,
} from '@angflow/system';

import type { Node, Edge, OnBeforeDelete } from '../types';
import type { NodeTemplateSpec } from '../types/node-template';
import { ngDevWarn } from '../utils/dev-warn';
import { getElementsDiffChanges } from '../utils/changes';
import { UpdateQueue, type QueueItem } from './update-queue';

/**
 * Animation options accepted by the viewport helpers (zoomIn/zoomOut/zoomTo/
 * setViewport/setCenter). `ease` is a custom easing fn (t: 0→1); `interpolate`
 * chooses the interpolation curve. Mirrors the system PanZoomTransformOptions.
 */
export type ViewportAnimationOptions = {
  duration?: number;
  ease?: (t: number) => number;
  interpolate?: 'smooth' | 'linear';
};
import { sampleTween, prefersReducedMotion, type TweenEntry } from '../utils/position-tween';
import { getCollapsedHiddenIds, rewriteEdgesForCollapse, type DisplayEdge } from '../graph/collapse';

type FitResolver = { promise: Promise<boolean>; resolve: (r: boolean) => void; reject: (e: unknown) => void };
type FitChain = { latestId: number; resolver: FitResolver | null };

/** Hand-rolled `Promise.withResolvers` (ES2024; the package targets ES2022). */
function createFitResolver(): FitResolver {
  let resolve!: (r: boolean) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<boolean>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Content equality for derived string-id sets. Used as a computed `equal` so
 * a recompute that lands on identical membership keeps the previous Set
 * identity and does not notify consumers. Exported for tests.
 */
export function stringSetEquals(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

@Injectable()
export class FlowStore<NodeType extends Node = Node, EdgeType extends Edge = Edge> implements OnDestroy {
  // ── Writable signals ──────────────────────────────────────────────────

  readonly rfId = signal('1');
  readonly width = signal(0);
  readonly height = signal(0);
  readonly transform: WritableSignal<Transform> = signal<Transform>([0, 0, 1]);

  // ── Handle data registry ──────────────────────────────────────────────
  // Keyed by `${nodeId}:${handleId === null ? '\u0000' : handleId}:${type}`.
  // The null-character sentinel distinguishes null from "". Populated by
  // HandleComponent.
  private readonly _handleData = signal<Map<string, unknown>>(new Map());

  /** Internal read-only accessor for reactive consumers (edge renderer, connection line). */
  readonly handleDataRegistry: Signal<Map<string, unknown>> = this._handleData.asReadonly();

  constructor() {
    // @angflow/system's own diagnostics (error006/error007 from addEdge and
    // reconnectEdge) go through its `devWarn`, whose default gate is
    // `process.env.NODE_ENV` — never defined by Angular's esbuild builder, so
    // those warnings were unreachable for every Angular consumer. Redirect
    // them into the same Angular-native channel this store's `onError` uses.
    //
    // Installed here rather than as a module-level side effect on purpose:
    // this package declares `"sideEffects": ["*.css"]`, so a bundler is
    // permitted to drop a top-level call it cannot prove is needed — and a
    // diagnostic channel that silently vanishes under production bundling is
    // the exact failure this change exists to remove.
    //
    // Idempotent: every FlowStore installs the same function.
    setDevWarnSink(ngDevWarn);
  }

  private handleKey(nodeId: string, handleId: string | null, type: HandleType): string {
    return `${nodeId}:${handleId === null ? '\u0000' : handleId}:${type}`;
  }

  /** Register or update a handle's user-supplied data. Pass `undefined` to clear. */
  registerHandleData(nodeId: string, handleId: string | null, type: HandleType, data: unknown): void {
    const key = this.handleKey(nodeId, handleId, type);
    const current = this._handleData();
    if (data === undefined) {
      if (!current.has(key)) return;
      const next = new Map(current);
      next.delete(key);
      this._handleData.set(next);
      return;
    }
    if (current.get(key) === data) return;
    const next = new Map(current);
    next.set(key, data);
    this._handleData.set(next);
  }

  /** Remove a handle's registration. Safe to call for unknown keys. */
  unregisterHandleData(nodeId: string, handleId: string | null, type: HandleType): void {
    const key = this.handleKey(nodeId, handleId, type);
    const current = this._handleData();
    if (!current.has(key)) return;
    const next = new Map(current);
    next.delete(key);
    this._handleData.set(next);
  }

  /** Public lookup helper. Returns undefined if no data is registered. */
  getHandleData(nodeId: string, handleId: string | null, type: HandleType): unknown {
    return this._handleData().get(this.handleKey(nodeId, handleId, type));
  }

  readonly nodes: WritableSignal<NodeType[]> = signal<NodeType[]>([]);
  readonly edges: WritableSignal<EdgeType[]> = signal<EdgeType[]>([]);

  readonly nodesInitialized = signal(false);

  readonly hasDefaultNodes = signal(false);
  readonly hasDefaultEdges = signal(false);

  readonly paneDragging = signal(false);
  readonly nodesSelectionActive = signal(false);
  readonly userSelectionActive = signal(false);

  /**
   * True while a node drag is in flight. Written from `updateNodePositions`,
   * which XYDrag calls with `true` per frame during a drag and with `false`
   * exactly once at drag end — the only choke point that sees both edges.
   * Callers that omit the `dragging` argument leave this signal untouched.
   */
  readonly nodeDragging = signal(false);

  /** True while a node resize is in flight. Written by NodeResizerComponent. */
  readonly nodeResizing = signal(false);

  /**
   * Any pointer gesture the flow owns is in progress. Used to suppress pane
   * hover events that would otherwise fire when the pointer crosses onto
   * content projected via `<ng-content/>` (minimap, panels), which sits as a
   * sibling of the pane rather than inside it.
   */
  readonly gestureActive = computed(
    () =>
      this.paneDragging() ||
      this.userSelectionActive() ||
      this.nodeDragging() ||
      this.nodeResizing() ||
      this.rawConnection().inProgress
  );

  /**
   * Transient flag set by PaneComponent.onMouseUp after a completed marquee
   * drag. Consumed (and reset to false) by NgFlowComponent.onPaneClick so the
   * click synthesised from the same mouseup does not clear the selection box.
   * Ported from React's `selectionInProgress` ref in Pane/index.tsx.
   */
  readonly selectionInProgress = signal(false);

  /** Id of the node currently showing Stage 2 floating-drop feedback during a connection drag.
   *  Null when no candidate is active or when Stage 1 owns the drop target. */
  readonly connectionTargetNodeId = signal<string | null>(null);
  readonly userSelectionRect = signal<SelectionRect | null>(null);
  readonly multiSelectionActive = signal(false);
  readonly selectionKeyActive = signal(false);
  readonly panActivationKeyActive = signal(false);
  readonly zoomActivationKeyActive = signal(false);

  readonly panZoom = signal<PanZoomInstance | null>(null);
  readonly minZoom = signal(0.5);
  readonly maxZoom = signal(2);
  readonly translateExtent = signal<CoordinateExtent>(infiniteExtent);
  readonly nodeExtent = signal<CoordinateExtent>(infiniteExtent);

  readonly domNode = signal<HTMLDivElement | null>(null);
  readonly noDragClassName = signal('nodrag');
  readonly noWheelClassName = signal('nowheel');
  readonly noPanClassName = signal('nopan');

  readonly nodeOrigin = signal<NodeOrigin>([0, 0]);
  readonly nodeDragThreshold = signal(1);
  readonly connectionDragThreshold = signal(1);
  readonly paneDragThreshold = signal(1);
  readonly snapGrid = signal<SnapGrid>([15, 15]);
  readonly snapToGrid = signal(false);

  readonly nodesDraggable = signal(true);
  readonly nodesConnectable = signal(true);
  readonly nodesFocusable = signal(true);
  readonly edgesFocusable = signal(true);
  readonly disableKeyboardA11y = signal(false);
  readonly edgesReconnectable = signal(true);
  readonly elementsSelectable = signal(true);
  readonly elevateNodesOnSelect = signal(true);
  readonly elevateEdgesOnSelect = signal(true);
  readonly selectNodesOnDrag = signal(true);

  // ── Agent template registry & type discovery ─────────────────────────
  /** Data-driven node templates registered at runtime (via the agent bridge). */
  readonly nodeTemplates = signal<ReadonlyMap<string, NodeTemplateSpec>>(new Map());
  /** Type names supplied by the host via the `nodeTypes` input on <ng-flow>. */
  readonly hostNodeTypeNames = signal<string[]>([]);
  /** Type names supplied by the host via the `edgeTypes` input on <ng-flow>. */
  readonly hostEdgeTypeNames = signal<string[]>([]);
  /** Type names from content-projected `<ng-template ngFlowNodeType>` templates. */
  readonly contentNodeTemplateNames = signal<string[]>([]);

  readonly connectionMode = signal<ConnectionMode>(ConnectionMode.Strict);
  /**
   * XYHandle's connection state, `to` in screen coordinates (pane-relative). Written by
   * updateConnection / updateClickConnectPreview / cancelConnection. Read `connection` instead
   * unless you need the raw screen-space state.
   */
  readonly rawConnection = signal<ConnectionState>({ ...initialConnection });
  /**
   * True while a connection *drag* is in progress (XYHandle, edge reconnect); not for the
   * click-to-connect preview line, which must not block panning. A boolean `computed`, so it
   * doesn't notify on every pointer move.
   */
  readonly connectionInProgress = computed(() => this.rawConnection().inProgress && !this.connectionIsClickPreview());

  /**
   * The current connection with `to` in flow coordinates, like upstream React's store
   * (`deriveConnection`). Recomputed when the raw state or, during a connection, the viewport changes.
   */
  readonly connection: Signal<ConnectionState> = computed(() => {
    const raw = this.rawConnection();
    return raw.inProgress ? { ...raw, to: pointToRendererPoint(raw.to, this.transform()) } : raw;
  });
  readonly connectionClickStartHandle = signal<{ nodeId: string; handleId: string | null; type: import('@angflow/system').HandleType } | null>(null);
  readonly connectOnClick = signal(true);
  readonly connectionRadius = signal(20);

  readonly fitViewQueued = signal(false);
  readonly fitViewOptions = signal<FitViewOptionsBase<NodeType> | undefined>(undefined);

  readonly autoPanOnConnect = signal(true);
  readonly autoPanOnNodeDrag = signal(true);
  readonly autoPanOnNodeFocus = signal(true);
  readonly autoPanOnSelection = signal(true);
  readonly autoPanSpeed = signal(15);

  readonly isValidConnection = signal<((connection: EdgeType | import('@angflow/system').Connection) => boolean) | undefined>(undefined);
  readonly onError = signal<OnError>(ngDevWarn);

  readonly lib = signal('ng');
  readonly debug = signal(false);
  readonly zIndexMode = signal<ZIndexMode>('basic');
  readonly ariaLabelConfig = signal<AriaLabelConfig>(defaultAriaLabelConfig);

  readonly onlyRenderVisibleElements = signal(false);
  /**
   * 'handles' (default): edges attach at declared handles. 'floating': edges
   * ignore handles and attach at the ray-rect intersection from each node's
   * border toward the peer node's center — zero handle boilerplate. Set via
   * the `edgeMode` input on `<ng-flow>`.
   */
  readonly edgeMode = signal<'handles' | 'floating'>('handles');

  /**
   * Animation master switch, mirrored from the `[animate]` input on
   * `<ng-flow>`: `false` (default) | `true` | `{ duration?: number }`.
   * Controls node entry animation and position tweening.
   */
  readonly animate = signal<boolean | { duration?: number }>(false);

  /** True when animations should run (input on, OS reduced-motion off). */
  animationEnabled(): boolean {
    const a = this.animate();
    return (a === true || (typeof a === 'object' && a !== null)) && !prefersReducedMotion();
  }

  /** Tween/entry duration in ms. Default 300. */
  animationDuration(): number {
    const a = this.animate();
    return typeof a === 'object' && a !== null && a.duration != null ? a.duration : 300;
  }

  readonly ariaLiveMessage = signal('');

  // ── Default edge options ───────────────────────────────────────────
  readonly defaultEdgeOptions = signal<import('../types').DefaultEdgeOptions | undefined>(undefined);

  // ── Connection callbacks (set by NgFlowComponent) ──────────────────
  onConnect: ((connection: import('@angflow/system').Connection) => void) | null = null;
  onConnectStart: ((event: MouseEvent | TouchEvent, params: import('@angflow/system').OnConnectStartParams) => void) | null = null;
  onConnectEnd: OnConnectEnd | null = null;
  onClickConnectStart: ((event: MouseEvent, params: import('@angflow/system').OnConnectStartParams) => void) | null = null;
  onClickConnectEnd: OnConnectEnd | null = null;

  // ── Delete validation callback ────────────────────────────────────
  onBeforeDelete: OnBeforeDelete<NodeType, EdgeType> | null = null;

  // ── Node drag callbacks (set by NgFlowComponent, consumed by XYDrag) ──
  onNodeDragStart: ((event: MouseEvent, node: NodeType, nodes: NodeType[]) => void) | null = null;
  onNodeDrag: ((event: MouseEvent, node: NodeType, nodes: NodeType[]) => void) | null = null;
  onNodeDragStop: ((event: MouseEvent, node: NodeType, nodes: NodeType[]) => void) | null = null;
  onSelectionDragStart: ((event: MouseEvent, nodes: NodeType[]) => void) | null = null;
  onSelectionDrag: ((event: MouseEvent, nodes: NodeType[]) => void) | null = null;
  onSelectionDragStop: ((event: MouseEvent, nodes: NodeType[]) => void) | null = null;

  // ── Change middleware maps ─────────────────────────────────────────
  readonly nodesChangeMiddleware = new Map<string | symbol, (changes: NodeChange<NodeType>[]) => NodeChange<NodeType>[]>();
  readonly edgesChangeMiddleware = new Map<string | symbol, (changes: EdgeChange<EdgeType>[]) => EdgeChange<EdgeType>[]>();

  // ── Batch queues (React BatchProvider) ─────────────────────────────
  /** @internal Queued node writes (React BatchProvider `nodeQueue`), flushed on a microtask. */
  readonly nodeQueue = new UpdateQueue<NodeType>((items) => this.runNodeQueue(items));
  /** @internal Queued edge writes (React BatchProvider `edgeQueue`), flushed on a microtask. */
  readonly edgeQueue = new UpdateQueue<EdgeType>((items) => this.runEdgeQueue(items));

  /** @internal Flushes the node queue, then the edge queue, synchronously. */
  flushQueues(): void {
    this.nodeQueue.flush();
    this.edgeQueue.flush();
  }

  /**
   * Ported from React Flow `packages/react/src/components/BatchProvider/index.tsx:28-70`.
   * Folds the queued items, diffs the result against the lookup, runs the node
   * middleware on the diff, applies `next` (not the middleware output) when the
   * flow is uncontrolled, and emits the diff when it isn't empty.
   */
  private runNodeQueue(queueItems: QueueItem<NodeType>[]): void {
    let next = this.nodes();
    for (const payload of queueItems) {
      next = typeof payload === 'function' ? payload(next) : payload;
    }

    let changes = getElementsDiffChanges({ items: next, lookup: this.nodeLookup });

    for (const middleware of this.nodesChangeMiddleware.values()) {
      changes = middleware(changes);
    }

    if (this.hasDefaultNodes()) {
      this.setNodes(next);
    }

    // Only fire onNodesChange if there are changes to the nodes.
    if (changes.length > 0) {
      this.onNodesChange?.(new NodeChangeset<NodeType>(changes));
    } else if (this.fitViewQueued() && typeof requestAnimationFrame === 'function') {
      // No changes, but a queued fitView still needs a setNodes to drain it.
      requestAnimationFrame(() => {
        if (!this.tweenDestroyed && this.fitViewQueued()) {
          this.setNodes(this.nodes());
        }
      });
    }
  }

  /**
   * Ported from React Flow `packages/react/src/components/BatchProvider/index.tsx:74-92`.
   * Uncontrolled: applies `next` and emits nothing. Controlled: emits the diff even
   * when it is empty (a React quirk kept verbatim). Deviation: the edge middleware
   * runs on the controlled diff; React registers edge middleware but never calls it.
   */
  private runEdgeQueue(queueItems: QueueItem<EdgeType>[]): void {
    let next = this.edges();
    for (const payload of queueItems) {
      next = typeof payload === 'function' ? payload(next) : payload;
    }

    if (this.hasDefaultEdges()) {
      this.setEdges(next);
    } else if (this.onEdgesChange) {
      let changes = getElementsDiffChanges({ items: next, lookup: this.edgeLookup });
      for (const middleware of this.edgesChangeMiddleware.values()) {
        changes = middleware(changes);
      }
      this.onEdgesChange(new EdgeChangeset<EdgeType>(changes));
    }
  }

  // ── Mutable lookup maps (not deeply reactive, updated imperatively) ───

  readonly nodeLookup: NodeLookup<InternalNodeBase<NodeType>> = new Map();
  readonly parentLookup: ParentLookup<InternalNodeBase<NodeType>> = new Map();
  readonly edgeLookup: EdgeLookup<EdgeType> = new Map();
  readonly connectionLookup: import('@angflow/system').ConnectionLookup = new Map();

  // ── Callback references ───────────────────────────────────────────────

  onNodesChange: ((changes: NodeChangeset<NodeType>) => void) | null = null;
  onEdgesChange: ((changes: EdgeChangeset<EdgeType>) => void) | null = null;
  // Fired by programmatic deletion (NgFlowService.deleteElements, dissolveGroup,
  // the delete_elements agent tool) so those paths notify (nodesDelete)/(edgesDelete)/
  // (delete) too. The apply_changes delete_elements op writes via setNodes/setEdges
  // and does not fire them.
  onNodesDelete: ((nodes: NodeType[]) => void) | null = null;
  onEdgesDelete: ((edges: EdgeType[]) => void) | null = null;
  onDelete: ((params: { nodes: NodeType[]; edges: EdgeType[] }) => void) | null = null;

  // A version counter bumped on graph changes (node/edge add/remove/move,
  // selection, measurement) to trigger recomputation of visibleNodes /
  // visibleEdges without rebuilding the full nodeLookup. Deliberately NOT
  // bumped on transform (pan/zoom) writes — transform consumers read
  // this.transform() directly.
  readonly version = signal(0);
  private batchDepth = 0;
  private batchDirty = false;

  bumpVersion(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.version.update(v => v + 1);
  }

  /**
   * Coalesce multiple updates into a single version bump / reactivity cycle.
   * Usage: `store.batch(() => { store.setNodes(...); store.setEdges(...); })`
   */
  batch(fn: () => void): void {
    this.batchDepth++;
    try {
      fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.version.update(v => v + 1);
      }
    }
  }

  // ── Computed signals ──────────────────────────────────────────────────

  readonly viewport: Signal<Viewport> = computed(() => {
    const t = this.transform();
    return { x: t[0], y: t[1], zoom: t[2] };
  });

  readonly selectedNodes: Signal<NodeType[]> = computed(() =>
    this.nodes().filter((n) => n.selected)
  );

  readonly selectedEdges: Signal<EdgeType[]> = computed(() =>
    this.edges().filter((e) => e.selected)
  );

  readonly collapsedHiddenIds = computed(() => {
    this.version();
    return getCollapsedHiddenIds(this.nodeLookup);
  }, { equal: stringSetEquals });

  readonly visibleNodes: Signal<InternalNodeBase<NodeType>[]> = computed(() => {
    // Read version to trigger recomputation on any visual change (drag, add, remove)
    this.version();
    const hidden = this.collapsedHiddenIds();
    const base = !this.onlyRenderVisibleElements()
      ? Array.from(this.nodeLookup.values())
      : getNodesInside(this.nodeLookup, { x: 0, y: 0, width: this.width(), height: this.height() }, this.transform(), true);
    return hidden.size ? base.filter((n) => !hidden.has(n.id)) : base;
  });

  readonly displayEdges = computed<DisplayEdge<EdgeType>[]>(() => {
    this.version();
    const edges = this.edges();
    const hidden = this.collapsedHiddenIds();
    if (hidden.size) {
      return rewriteEdgesForCollapse(edges, this.nodeLookup, hidden);
    }
    // Return a *fresh* array even when not rewriting for collapse. `version()` is
    // read above so this recomputes on node-position changes (drag, tween), but a
    // `computed` only notifies its consumers when the return value changes under
    // `Object.is`. Returning the same `edges` reference would swallow that
    // notification, so the EdgeRenderer would not re-render and edge paths would
    // freeze mid-drag while the nodes move (edges read live node positions, so the
    // geometry must be recomputed). `visibleNodes` returns a fresh array for the
    // same reason — keep these two symmetric.
    return [...edges] as DisplayEdge<EdgeType>[];
  });

  readonly visibleEdgeIds: Signal<Set<string>> = computed(() => {
    // Read version + edges signal
    this.version();
    const edges = this.edges();

    if (!this.onlyRenderVisibleElements()) {
      return new Set(edges.map((e) => e.id));
    }
    const visibleNodeIds = new Set(this.visibleNodes().map((n) => n.id));
    return new Set(
      edges
        .filter((e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target))
        .map((e) => e.id)
    );
  }, { equal: stringSetEquals });

  // ── Actions ───────────────────────────────────────────────────────────

  setNodes(nodes: NodeType[]): void {
    const { nodesInitialized, hasSelectedNodes } = adoptUserNodes(nodes, this.nodeLookup, this.parentLookup, {
      nodeOrigin: this.nodeOrigin(),
      nodeExtent: this.nodeExtent(),
      elevateNodesOnSelect: this.elevateNodesOnSelect(),
      checkEquality: true,
      zIndexMode: this.zIndexMode(),
    });

    const nextNodesSelectionActive = this.nodesSelectionActive() && hasSelectedNodes;

    this.nodesInitialized.set(nodesInitialized);
    this.nodesSelectionActive.set(nextNodesSelectionActive);
    this.nodes.set(nodes);
    this.bumpVersion();

    // Only drain the queue once panZoom exists — otherwise resolveFitView()
    // no-ops against a null panZoom and we would silently lose the request.
    // setPanZoom() drains the queue when panZoom is created later.
    if (this.fitViewQueued() && this.panZoom() && this.fitViewReady()) {
      this.resolveFitView();
      this.fitViewQueued.set(false);
      this.fitViewOptions.set(undefined);
    }
  }

  setEdges(edges: EdgeType[]): void {
    updateConnectionLookup(this.connectionLookup, this.edgeLookup, edges);
    this.edges.set(edges);
    this.bumpVersion();
  }

  setDefaultNodesAndEdges(nodes?: NodeType[], edges?: EdgeType[]): void {
    if (nodes) {
      this.setNodes(nodes);
      this.hasDefaultNodes.set(true);
    }
    if (edges) {
      this.setEdges(edges);
      this.hasDefaultEdges.set(true);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateNodeInternals(updates: Map<string, any>): void { // store drag-callback boundary mirrors xyflow's untyped signature
    const { changes, updatedInternals } = updateNodeInternalsSystem(
      updates,
      this.nodeLookup,
      this.parentLookup,
      this.domNode(),
      this.nodeOrigin(),
      this.nodeExtent(),
      this.zIndexMode()
    );

    if (!updatedInternals) {
      return;
    }

    if (this.fitViewQueued() && this.panZoom()) {
      this.resolveFitView();
      this.fitViewQueued.set(false);
      this.fitViewOptions.set(undefined);
    }

    // Internal measurements can change without changing the public nodes array
    // (React's `nodesStore.setState({})`). Bump `version` so lookup consumers
    // (visibleNodes, displayEdges) re-read `measured` and handle bounds: a
    // re-measure that only moves handles (no size change) must still re-route edges.
    this.bumpVersion();

    if (changes.length > 0) {
      this.emitNodeChanges(changes as NodeChange<NodeType>[]);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateNodePositions(nodeDragItems: Map<string, any>, dragging?: boolean): void { // store drag-callback boundary mirrors xyflow's untyped signature
    // Only a caller that actually knows the gesture state may touch the flag.
    // XYDrag always passes an explicit boolean (true per frame, false once at
    // drag end), so drag end still clears it. Programmatic movers — arrow-key
    // nudges (moveSelectedNodes: a focused node or the selection box), agent-driven position writes — omit it and
    // must not clear a pointer drag that is still in flight.
    if (dragging !== undefined) this.nodeDragging.set(dragging);
    const isDragging = dragging ?? false;
    const parentExpandChildren: ParentExpandChild[] = [];
    let changes: NodeChange<NodeType>[] = [];
    const conn = this.rawConnection();

    for (const [id, dragItem] of nodeDragItems) {
      // A user drag takes ownership of the node — kill any in-flight tween.
      // Symmetric with tweenNodePositions skipping dragging nodes: drag cancels
      // tweens here; tweens skip nodes whose dragging flag is already set.
      if (this.positionTweens.size > 0) this.cancelPositionTween(id);
      const node = this.nodeLookup.get(id);
      const expandParent = !!(node?.expandParent && node?.parentId && dragItem?.position);

      const change: NodeChange<NodeType> = {
        id,
        type: 'position',
        position: expandParent
          ? { x: Math.max(0, dragItem.position.x), y: Math.max(0, dragItem.position.y) }
          : dragItem.position,
        dragging: isDragging,
      };

      if (node && conn.inProgress && conn.fromNode?.id === node.id) {
        const updatedFrom = getHandlePosition(node, conn.fromHandle, Position.Left, true);
        // Keep whether this is a drag or the click-connect preview.
        const moved = { ...conn, from: updatedFrom };
        if (this.connectionIsClickPreview()) this.updateClickConnectPreview(moved);
        else this.updateConnection(moved);
      }

      if (expandParent && node!.parentId) {
        parentExpandChildren.push({
          id,
          parentId: node!.parentId,
          rect: {
            ...dragItem.internals.positionAbsolute,
            width: dragItem.measured.width ?? 0,
            height: dragItem.measured.height ?? 0,
          },
        });
      }

      changes.push(change);
    }

    if (parentExpandChildren.length > 0) {
      const parentExpandChanges = handleExpandParent(
        parentExpandChildren,
        this.nodeLookup,
        this.parentLookup,
        this.nodeOrigin()
      );
      changes.push(...(parentExpandChanges as NodeChange<NodeType>[]));
    }

    // Node middleware runs here (drag positions) and on the node queue only,
    // as in React `store/index.ts:262-264`.
    for (const middleware of this.nodesChangeMiddleware.values()) {
      changes = middleware(changes);
    }

    this.emitNodeChanges(changes);
  }

  /**
   * Moves every selected, draggable node by `direction` (5px per step, the snap grid when
   * snapping) times `factor`, through {@link updateNodePositions}, so node middleware runs as for
   * a drag. Used by the arrow keys on a focused node and on the selection box. `dragging` is
   * omitted, so the drag flag is untouched and each change carries `dragging: false`.
   * Returns the new absolute position of each moved node (before middleware).
   *
   * Ported from packages/react/src/hooks/useMoveSelectedNodes.ts:15-64, including its in-place
   * write of `position` / `internals.positionAbsolute` into the internal nodes (the drag items
   * are the internal nodes, as XYDrag's are). The user nodes are never mutated.
   */
  moveSelectedNodes(direction: XYPosition, factor: number): Map<string, XYPosition> {
    const nodesDraggable = this.nodesDraggable();
    const snapToGrid = this.snapToGrid();
    const snapGrid = this.snapGrid();
    const nodeExtent = this.nodeExtent();
    const nodeOrigin = this.nodeOrigin();
    const onError = this.onError();
    const nodeUpdates = new Map<string, InternalNodeBase<NodeType>>();
    const moved = new Map<string, XYPosition>();

    // By default a node moves 5px per press; with snapping the grid is the velocity.
    const xVelo = snapToGrid ? snapGrid[0] : 5;
    const yVelo = snapToGrid ? snapGrid[1] : 5;
    const xDiff = direction.x * xVelo * factor;
    const yDiff = direction.y * yVelo * factor;

    for (const [, node] of this.nodeLookup) {
      if (!(node.selected && (node.draggable || (nodesDraggable && typeof node.draggable === 'undefined')))) {
        continue;
      }
      let nextPosition = {
        x: node.internals.positionAbsolute.x + xDiff,
        y: node.internals.positionAbsolute.y + yDiff,
      };
      if (snapToGrid) nextPosition = snapPosition(nextPosition, snapGrid);

      const { position, positionAbsolute } = calculateNodePosition({
        nodeId: node.id,
        nextPosition,
        nodeLookup: this.nodeLookup,
        nodeExtent,
        nodeOrigin,
        onError,
      });
      node.position = position;
      node.internals.positionAbsolute = positionAbsolute;
      nodeUpdates.set(node.id, node);
      moved.set(node.id, positionAbsolute);
    }

    if (nodeUpdates.size > 0) this.updateNodePositions(nodeUpdates);
    return moved;
  }

  // ── Position tweening ───────────────────────────────────────────────────
  // One shared rAF loop interpolates every active tween and pushes plain
  // position changes through emitNodeChanges, so nodes AND edges re-render
  // together each frame (edges read store positions — CSS transforms would
  // detach them). Zoneless-safe: the rAF callback only writes signals.

  private readonly positionTweens = new Map<string, TweenEntry>();
  private tweenWaiters: Array<{ ids: Set<string>; resolve: () => void }> = [];
  private tweenRafId: number | null = null;
  private tweenDestroyed = false;

  /**
   * Animate the given nodes from their current positions to `positions` over
   * `duration` ms. Positions are in `node.position` space — parent-relative
   * for nodes with `parentId`, absolute for top-level nodes. This matches the
   * space that `emitNodeChanges` writes, keeping from/to/emitted coherent.
   * Unknown ids and zero-distance moves are skipped. Resolves when every
   * requested node has finished (or had its tween cancelled by a drag /
   * retarget).
   */
  tweenNodePositions(positions: Record<string, { x: number; y: number }>, duration: number): Promise<void> {
    if (this.tweenDestroyed) return Promise.resolve();
    const start = performance.now();
    const ids: string[] = [];
    for (const [id, to] of Object.entries(positions)) {
      const node = this.nodeLookup.get(id);
      if (!node) continue;
      // A node mid-drag belongs to the user — don't fight the pointer.
      // (Symmetric with updateNodePositions cancelling tweens on drag.)
      if (node.dragging) continue;
      // Tween in node.position space (parent-relative for child nodes): this is
      // the space emitNodeChanges writes, so from/to/emitted stay coherent.
      const current = node.position;
      const from = { x: current.x, y: current.y };
      if (from.x === to.x && from.y === to.y) {
        this.positionTweens.delete(id);
        continue;
      }
      // Retarget: overwriting the entry restarts from the live position.
      this.positionTweens.set(id, { from, to: { x: to.x, y: to.y }, start, duration });
      ids.push(id);
    }
    if (ids.length === 0) {
      this.settleTweenWaiters();
      return Promise.resolve();
    }
    this.ensureTweenLoop();
    return new Promise((resolve) => {
      this.tweenWaiters.push({ ids: new Set(ids), resolve });
    });
  }

  /** Cancel one node's active tween (no-op when none). Used by drag. */
  cancelPositionTween(id: string): void {
    if (this.positionTweens.delete(id)) {
      this.settleTweenWaiters();
    }
  }

  private ensureTweenLoop(): void {
    if (this.tweenDestroyed) return;
    if (this.tweenRafId !== null) return;
    const step = () => {
      const now = performance.now();
      const changes: NodeChange[] = [];
      const finished: string[] = [];
      for (const [id, entry] of this.positionTweens) {
        const { position, done } = sampleTween(entry, now);
        changes.push({ id, type: 'position', position: this.clampMoverPosition(id, position) });
        if (done) finished.push(id);
      }
      for (const id of finished) this.positionTweens.delete(id);
      if (changes.length > 0) {
        this.emitNodeChanges(changes as NodeChange<NodeType>[]);
      }
      this.settleTweenWaiters();
      this.tweenRafId = this.positionTweens.size > 0 ? requestAnimationFrame(step) : null;
    };
    this.tweenRafId = requestAnimationFrame(step);
  }

  /**
   * Emit plain `position` changes for angflow-only movers
   * (`NgFlowService.setNodePositions` without animation), clamped as the tween
   * clamps them. Unknown ids are skipped.
   *
   * @internal
   */
  emitMoverPositions(positions: Record<string, { x: number; y: number }>): void {
    const changes: NodeChange<NodeType>[] = [];
    for (const [id, position] of Object.entries(positions)) {
      if (!this.nodeLookup.has(id)) continue;
      changes.push({ id, type: 'position', position: this.clampMoverPosition(id, position) });
    }
    this.emitNodeChanges(changes);
  }

  /**
   * Clamp a position written by an angflow-only mover (the tween,
   * `emitMoverPositions`) to the node's effective extent. React has neither
   * mover; pointer drags (XYDrag) and the arrow keys (`calculateNodePosition`)
   * clamp on their own. Only a top-level, origin-`[0,0]`, childless node is
   * clamped here; any other position is returned unchanged, and `adoptUserNodes`
   * clamps its `positionAbsolute`. Against the default infinite extent this is a
   * no-op.
   */
  private clampMoverPosition(id: string, pos: { x: number; y: number }): { x: number; y: number } {
    const node = this.nodeLookup.get(id);
    if (!node) return pos;
    const origin = node.origin ?? this.nodeOrigin();
    if (node.parentId || this.parentLookup.has(id) || origin[0] !== 0 || origin[1] !== 0) {
      return pos;
    }
    const extent = isCoordinateExtent(node.extent) ? node.extent : this.nodeExtent();
    return clampPosition(pos, extent, getNodeDimensions(node));
  }

  private settleTweenWaiters(): void {
    if (this.tweenWaiters.length === 0) return;
    this.tweenWaiters = this.tweenWaiters.filter((w) => {
      for (const id of w.ids) {
        if (this.positionTweens.has(id)) return true;
      }
      w.resolve();
      return false;
    });
  }

  ngOnDestroy(): void {
    this.nodeQueue.clear();
    this.edgeQueue.clear();
    this.tweenDestroyed = true;
    if (this.tweenRafId !== null) {
      cancelAnimationFrame(this.tweenRafId);
      this.tweenRafId = null;
    }
    this.positionTweens.clear();
    this.settleTweenWaiters();
    this.settlePendingFits();
  }

  /**
   * Emit a node changeset, applying it internally first when the flow is
   * uncontrolled (`[defaultNodes]` bound, `hasDefaultNodes()`). A controlled
   * flow only emits: the host applies the changeset and passes `[nodes]` back,
   * or nothing changes. No middleware runs here (see `updateNodePositions` and
   * the node queue), and user node objects are never mutated.
   *
   * Ported from React Flow `packages/react/src/store/index.ts:268-288`.
   *
   * @internal Store access is documented separately; use `NgFlowService` from app code.
   */
  emitNodeChanges(changes: NodeChange<NodeType>[]): void {
    if (changes.length === 0) {
      return;
    }

    const changeset = new NodeChangeset<NodeType>(changes);

    if (this.debug()) {
      console.log('Angular Flow: queue node changes', changes);
    }

    if (this.hasDefaultNodes()) {
      this.setNodes(changeset.applyTo(this.nodes()));
    }

    this.onNodesChange?.(changeset);
  }

  /**
   * Emit an edge changeset, applying it internally first when the flow is
   * uncontrolled (`[defaultEdges]` bound, `hasDefaultEdges()`).
   *
   * Ported from React Flow `packages/react/src/store/index.ts:289-309`.
   *
   * @internal Store access is documented separately; use `NgFlowService` from app code.
   */
  emitEdgeChanges(changes: EdgeChange<EdgeType>[]): void {
    if (changes.length === 0) {
      return;
    }

    const changeset = new EdgeChangeset<EdgeType>(changes);

    if (this.debug()) {
      console.log('Angular Flow: queue edge changes', changes);
    }

    if (this.hasDefaultEdges()) {
      this.setEdges(changeset.applyTo(this.edges()));
    }

    this.onEdgesChange?.(changeset);
  }

  addSelectedNodes(selectedNodeIds: string[]): void {
    if (this.multiSelectionActive()) {
      const nodeChanges = selectedNodeIds.map((nodeId) => selectionChange(nodeId, true));
      this.emitNodeChanges(nodeChanges);
      return;
    }

    this.emitNodeChanges(getSelectionChanges(this.nodeLookup, new Set([...selectedNodeIds])));
    this.emitEdgeChanges(getSelectionChanges(this.edgeLookup));
  }

  addSelectedEdges(selectedEdgeIds: string[]): void {
    if (this.multiSelectionActive()) {
      const changedEdges = selectedEdgeIds.map((edgeId) => selectionChange(edgeId, true));
      this.emitEdgeChanges(changedEdges);
      return;
    }

    this.emitEdgeChanges(getSelectionChanges(this.edgeLookup, new Set([...selectedEdgeIds])));
    this.emitNodeChanges(getSelectionChanges(this.nodeLookup, new Set()));
  }

  unselectNodesAndEdges(params: { nodes?: NodeType[]; edges?: EdgeType[] } = {}): void {
    const nodesToUnselect = params.nodes ?? this.nodes();
    const edgesToUnselect = params.edges ?? this.edges();

    const nodeChanges: SelectionChange[] = [];
    for (const node of nodesToUnselect) {
      if (!node.selected) continue;
      nodeChanges.push(selectionChange(node.id, false));
    }

    const edgeChanges: SelectionChange[] = [];
    for (const edge of edgesToUnselect) {
      if (!edge.selected) continue;
      edgeChanges.push(selectionChange(edge.id, false));
    }

    this.emitNodeChanges(nodeChanges);
    this.emitEdgeChanges(edgeChanges);
  }

  // ── Viewport actions ──────────────────────────────────────────────────

  panBy(delta: { x: number; y: number }): Promise<boolean> {
    return panBySystem({
      delta,
      panZoom: this.panZoom(),
      transform: this.transform(),
      translateExtent: this.translateExtent(),
      width: this.width(),
      height: this.height(),
    });
  }

  /**
   * Queue a fit until the nodes are measured (what `NgFlowService.fitView` calls).
   * Overlapping calls share one promise and the last options win. The fit runs when
   * `setNodes`, `updateNodeInternals`, `setPanZoom` or the queue's no-change frame drains
   * `fitViewQueued`; `setNodes` and `setPanZoom` drain only once {@link fitViewReady}.
   * On an empty flow, or while a node that isn't hidden or collapsed away is unmeasured,
   * it stays pending, as in React.
   * Ported from packages/react/src/hooks/useReactFlow.ts:295-305.
   */
  queueFitView(options?: FitViewOptionsBase<NodeType>): Promise<boolean> {
    const chain = this.fitChains.fitView;
    const resolver = (chain.resolver ??= createFitResolver());
    this.fitViewQueued.set(true);
    this.fitViewOptions.set(options);
    this.nodeQueue.push((nodes) => [...nodes]);
    return resolver.promise;
  }

  /**
   * Fit the viewport to the nodes now, over whatever is measured (not queued). Overlapping
   * calls share one promise (as upstream React's store): a fit superseded by a later fit
   * doesn't settle on its own interruption, every caller receives the last fit's result.
   * Non-fit viewport calls still interrupt it and settle it with `false`. Resolves `false`
   * at once without pan/zoom.
   */
  fitView(options?: FitViewOptionsBase<NodeType>): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return Promise.resolve(false);

    return this.runFitChain('fitView', () =>
      fitViewport(
        {
          nodes: this.nodeLookup,
          width: this.width(),
          height: this.height(),
          panZoom: pz,
          minZoom: this.minZoom(),
          maxZoom: this.maxZoom(),
        },
        options
      )
    );
  }

  /**
   * Fit the viewport to a flow-space `Rect`. Overlapping `fitBounds` calls share one
   * promise on their own chain (separate from `fitView`'s), settled with the last
   * call's result.
   */
  fitBounds(bounds: Rect, options?: FitBoundsOptions & { minZoom?: number; maxZoom?: number }): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return Promise.resolve(false);

    return this.runFitChain('fitBounds', () => {
      const viewport = getViewportForBounds(
        bounds,
        this.width(),
        this.height(),
        options?.minZoom ?? this.minZoom(),
        options?.maxZoom ?? this.maxZoom(),
        options?.padding ?? defaultFitViewPadding
      );
      return pz.setViewport(viewport, { duration: options?.duration, ease: options?.ease, interpolate: options?.interpolate });
    });
  }

  /**
   * @internal Whether a queued fit may drain on `setNodes` / `setPanZoom`: `nodesInitialized`
   * (every node measured or `hidden`, as in React), or every unmeasured node sits inside a
   * collapsed group. The collapse exception is angflow-only: collapsed descendants are never
   * rendered, so they are never measured, and they are not `hidden`, so `nodesInitialized`
   * alone would keep the fit pending forever. `nodesInitialized` itself keeps React's meaning.
   */
  fitViewReady(): boolean {
    if (this.nodesInitialized()) return true;
    // As adoptUserNodes: an empty flow is not initialised, so the fit waits for nodes.
    if (this.nodeLookup.size === 0) return false;
    let collapsedAway: Set<string> | null = null;
    for (const node of this.nodeLookup.values()) {
      if (node.hidden || (node.measured?.width !== undefined && node.measured?.height !== undefined)) continue;
      collapsedAway ??= getCollapsedHiddenIds(this.nodeLookup);
      if (!collapsedAway.has(node.id)) return false;
    }
    return true;
  }

  /**
   * @internal Run a queued fit now, over the measured nodes, and clear the queue flag (the agent
   * bridge's bounded wait, `NgFlowService.fitViewBounded`). It settles the shared `fitView`
   * promise. A no-op when no fit is queued or there is no pan/zoom.
   */
  drainQueuedFit(): void {
    if (!this.fitViewQueued() || !this.panZoom()) return;
    this.resolveFitView();
    this.fitViewQueued.set(false);
    this.fitViewOptions.set(undefined);
  }

  /**
   * Set the panZoom instance and drain any fitView queued before it existed.
   * Init order is setNodes (ngOnInit) → panZoom (ngAfterViewInit); a flow whose
   * nodes carry explicit dimensions reports nodesInitialized on that first
   * setNodes, so the queued fit must wait here for panZoom rather than firing
   * against null. Signal-write-driven (no timer): the queue drains exactly once.
   */
  setPanZoom(panZoom: PanZoomInstance | null): void {
    this.panZoom.set(panZoom);
    if (panZoom && this.fitViewQueued() && this.fitViewReady()) {
      this.resolveFitView();
      this.fitViewQueued.set(false);
      this.fitViewOptions.set(undefined);
    }
  }

  async setCenter(x: number, y: number, options?: ViewportAnimationOptions & { zoom?: number }): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return false;

    const nextZoom = options?.zoom ?? this.maxZoom();

    return pz.setViewport(
      {
        x: this.width() / 2 - x * nextZoom,
        y: this.height() / 2 - y * nextZoom,
        zoom: nextZoom,
      },
      { duration: options?.duration, ease: options?.ease, interpolate: options?.interpolate }
    );
  }

  async setViewport(viewport: Viewport, options?: ViewportAnimationOptions): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return false;

    return pz.setViewport(viewport, options);
  }

  async zoomIn(options?: ViewportAnimationOptions): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return false;
    return pz.scaleBy(1.2, options);
  }

  async zoomOut(options?: ViewportAnimationOptions): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return false;
    return pz.scaleBy(1 / 1.2, options);
  }

  async zoomTo(zoomLevel: number, options?: ViewportAnimationOptions): Promise<boolean> {
    const pz = this.panZoom();
    if (!pz) return false;
    return pz.scaleTo(zoomLevel, options);
  }

  setMinZoom(minZoom: number): void {
    this.panZoom()?.setScaleExtent([minZoom, this.maxZoom()]);
    this.minZoom.set(minZoom);
  }

  setMaxZoom(maxZoom: number): void {
    this.panZoom()?.setScaleExtent([this.minZoom(), maxZoom]);
    this.maxZoom.set(maxZoom);
  }

  setTranslateExtent(extent: CoordinateExtent): void {
    this.panZoom()?.setTranslateExtent(extent);
    this.translateExtent.set(extent);
  }

  setNodeExtent(extent: CoordinateExtent): void {
    this.setNodeExtentAndOrigin(this.nodeOrigin(), extent);
  }

  /**
   * Update the node extent and/or origin and re-adopt existing nodes so their
   * positions are re-clamped immediately. Routing the `[nodeExtent]` /
   * `[nodeOrigin]` inputs through here (rather than a raw signal `.set`) makes
   * runtime changes take effect on nodes already in the store instead of waiting
   * for the next unrelated `setNodes`.
   */
  setNodeExtentAndOrigin(nodeOrigin: NodeOrigin, extent: CoordinateExtent): void {
    this.nodeOrigin.set(nodeOrigin);
    this.nodeExtent.set(extent);

    // Re-adopt nodes with the new extent/origin so positions are clamped
    const currentNodes = this.nodes();
    adoptUserNodes(currentNodes, this.nodeLookup, this.parentLookup, {
      nodeOrigin,
      nodeExtent: extent,
      elevateNodesOnSelect: this.elevateNodesOnSelect(),
      checkEquality: false,
      zIndexMode: this.zIndexMode(),
    });

    updateAbsolutePositions(this.nodeLookup, this.parentLookup, {
      nodeOrigin,
      nodeExtent: extent,
      zIndexMode: this.zIndexMode(),
    });

    this.nodes.update(n => [...n]);
    this.bumpVersion();
  }

  resetSelectedElements(): void {
    this.unselectNodesAndEdges();
    this.nodesSelectionActive.set(false);
  }

  // ── Connection actions ────────────────────────────────────────────────

  /**
   * True while `connection()` holds the click-to-connect preview line (written by
   * `ClickConnectPreview`) rather than a real connection drag. A signal, so
   * `connectionInProgress` tracks it directly.
   */
  private readonly connectionIsClickPreview = signal(false);

  cancelConnection(): void {
    this.connectionIsClickPreview.set(false);
    this.rawConnection.set({ ...initialConnection });
  }

  /**
   * Handle-connect entry point (React `onConnectExtended`): merges `defaultEdgeOptions` into the
   * connection, adds the edge in an uncontrolled flow (`hasDefaultEdges`; direct `setEdges`, so
   * no `(edgesChange)`), and fires the flow's `(connect)`. Returns the merged params so the
   * handle can emit them from its own `(onConnect)`.
   *
   * Ported from packages/react/src/components/Handle/index.tsx:120-134.
   */
  connectExtended(params: import('@angflow/system').Connection): import('@angflow/system').Connection {
    const edgeParams = { ...this.defaultEdgeOptions(), ...params };
    if (this.hasDefaultEdges()) {
      this.setEdges(addEdge(edgeParams as EdgeType | import('@angflow/system').Connection, this.edges(), { onError: this.onError() }) as EdgeType[]);
    }
    this.onConnect?.(edgeParams);
    return edgeParams;
  }

  /** Writes a connection drag's state (XYHandle, edge reconnect). */
  updateConnection(connectionState: ConnectionState): void {
    this.connectionIsClickPreview.set(false);
    this.rawConnection.set(connectionState);
  }

  /** Writes the click-to-connect preview line's state (`ClickConnectPreview`). */
  updateClickConnectPreview(connectionState: ConnectionState): void {
    this.connectionIsClickPreview.set(true);
    this.rawConnection.set(connectionState);
  }

  /** Whether `connection()` is an in-progress connection *drag*, not the click-to-connect preview. */
  connectionDragInProgress(): boolean {
    return this.rawConnection().inProgress && !this.connectionIsClickPreview();
  }

  /** Whether `connection()` currently holds the click-to-connect preview line. */
  isClickConnectPreview(): boolean {
    return this.rawConnection().inProgress && this.connectionIsClickPreview();
  }

  /**
   * The final state of a click-to-connect, as `(clickConnectEnd)` reports it (upstream Pane/Handle
   * onClick): the preview line's state with `to` in flow coordinates while the preview is shown,
   * otherwise the empty state, so a concurrent connection drag never leaks into it. A shallow copy
   * without `inProgress`; `toPosition` is the end handle's position or null.
   */
  getFinalClickConnectionState(): FinalConnectionState {
    const source = this.isClickConnectPreview() ? this.connection() : initialConnection;
    const { inProgress: _inProgress, ...rest } = source;
    return { ...rest, toPosition: rest.toHandle ? rest.toHandle.position : null } as FinalConnectionState;
  }

  // ── Reset ─────────────────────────────────────────────────────────────

  /** Callback slots an <ng-flow> installs on the store. */
  static readonly FLOW_CALLBACKS = [
    'onNodesChange', 'onEdgesChange', 'onConnect', 'onConnectStart', 'onConnectEnd',
    'onClickConnectStart', 'onClickConnectEnd', 'onBeforeDelete',
    'onNodeDragStart', 'onNodeDrag', 'onNodeDragStop',
    'onSelectionDragStart', 'onSelectionDrag', 'onSelectionDragStop',
    'onNodesDelete', 'onEdgesDelete', 'onDelete',
  ] as const;

  /**
   * Clears what a mounted <ng-flow> wired into this store (output callbacks, DOM node,
   * size, panZoom, connection/interaction state), keeping the graph and configuration,
   * so a provider-shared store holds no reference to the destroyed component.
   *
   * With `owner`, only that flow's wiring is cleared: a callback slot only if it still
   * holds the owner's handler, and the DOM/size/panZoom/gesture state only if
   * `domNode()` is the owner's element. A sibling <ng-flow>, or one that mounted before
   * this one was destroyed, keeps its wiring. Without `owner` everything is cleared.
   */
  detachFlow(owner?: { domNode: HTMLDivElement | null; callbacks: Record<string, unknown> }): void {
    const self = this as unknown as Record<string, unknown>;
    for (const k of FlowStore.FLOW_CALLBACKS) {
      if (!owner || (k in owner.callbacks && self[k] === owner.callbacks[k])) self[k] = null;
    }
    if (owner && (owner.domNode === null || this.domNode() !== owner.domNode)) return;
    this.settlePendingFits();
    this.domNode.set(null);
    this.width.set(0);
    this.height.set(0);
    this.panZoom.set(null);
    this.cancelConnection();
    this.connectionClickStartHandle.set(null);
    this.connectionTargetNodeId.set(null);
    this.nodeDragging.set(false);
    this.nodeResizing.set(false);
    this.paneDragging.set(false);
    this.userSelectionActive.set(false);
    this.userSelectionRect.set(null);
    this.selectionInProgress.set(false);
    this.nodesSelectionActive.set(false);
    this.multiSelectionActive.set(false);
    this.selectionKeyActive.set(false);
    this.panActivationKeyActive.set(false);
    this.zoomActivationKeyActive.set(false);
  }

  reset(): void {
    this.nodeQueue.clear();
    this.edgeQueue.clear();
    this.detachFlow();
    this.nodeLookup.clear();
    this.parentLookup.clear();
    this.edgeLookup.clear();
    this.connectionLookup.clear();

    this.nodes.set([]);
    this.edges.set([]);
    this.hasDefaultNodes.set(false);
    this.hasDefaultEdges.set(false);
    this.transform.set([0, 0, 1]);
    this.nodesInitialized.set(false);
    this.fitViewQueued.set(false);
    this._handleData.set(new Map());
  }

  // ── Internal helpers ──────────────────────────────────────────────────

  private readonly fitChains: Record<'fitView' | 'fitBounds', FitChain> = {
    fitView: { latestId: 0, resolver: null },
    fitBounds: { latestId: 0, resolver: null },
  };

  /**
   * Runs `run` and settles the chain's shared promise with the LATEST call's result.
   * A call superseded by a newer one on the same chain never settles on its own
   * interruption; it receives the newer call's result. Non-fit viewport calls
   * (scroll, setViewport, zoom*) still interrupt it and settle it with `false`.
   * Mirrors upstream React's `latestFitViewId` / `fitViewResolver` (store/index.ts).
   */
  private runFitChain(kind: 'fitView' | 'fitBounds', run: () => Promise<boolean>): Promise<boolean> {
    const chain = this.fitChains[kind];
    const resolver = (chain.resolver ??= createFitResolver());
    const id = ++chain.latestId;
    run().then(
      (result) => {
        // A newer call on this chain started while this one ran; it settles the shared promise.
        if (id !== chain.latestId) return;
        resolver.resolve(result);
        if (chain.resolver === resolver) chain.resolver = null;
      },
      (error) => {
        if (id !== chain.latestId) return;
        if (chain.resolver === resolver) chain.resolver = null;
        resolver.reject(error);
      }
    );
    return resolver.promise;
  }

  /**
   * Settle every pending fit promise with `false` and drop it. Called on destroy:
   * the store can't rely on d3 firing `end` on removed elements. Bumping `latestId`
   * makes any run still in flight a superseded one, so it can't settle the promise again.
   */
  private settlePendingFits(): void {
    for (const chain of Object.values(this.fitChains)) {
      chain.latestId++;
      const resolver = chain.resolver;
      chain.resolver = null;
      resolver?.resolve(false);
    }
  }

  private async resolveFitView(): Promise<void> {
    const pz = this.panZoom();
    if (!pz) return;

    // Shares the fitView chain, so a user fitView() during the initial fit joins its promise.
    // A rejection is the joined caller's to handle (their promise still rejects); swallow it
    // here so the fire-and-forget internal callers don't surface it as unhandled.
    try {
      await this.runFitChain('fitView', () =>
        fitViewport(
          {
            nodes: this.nodeLookup,
            width: this.width(),
            height: this.height(),
            panZoom: pz,
            minZoom: this.minZoom(),
            maxZoom: this.maxZoom(),
          },
          this.fitViewOptions()
        )
      );
    } catch {
      return;
    }

    // fitViewport applies the transform to d3's internal state; mirror it into
    // the store so consumers (viewport CSS transform, minimap, culling) reflect
    // the fit. Without this, an initial fitView drained before the d3 'zoom'
    // handlers are attached lands in d3 but never reaches the store, and the
    // first user pan/zoom starts from a different transform than what's rendered.
    // Transform-only write (no version bump), matching the onPanZoom handler.
    // Best-effort: guard getViewport so a partial panZoom never throws out of
    // the fit (the transform sync is an optimization, not load-bearing).
    if (typeof pz.getViewport === 'function') {
      const vp = pz.getViewport();
      this.transform.set([vp.x, vp.y, vp.zoom]);
    }
  }

  /**
   * Returns a snapshot of store items needed by @angflow/system subsystems (XYDrag, XYHandle, etc.).
   */
  getStoreItems() {
    return {
      nodes: this.nodes(),
      nodeLookup: this.nodeLookup,
      edges: this.edges(),
      edgeLookup: this.edgeLookup,
      connectionLookup: this.connectionLookup,
      parentLookup: this.parentLookup,
      nodeOrigin: this.nodeOrigin(),
      nodeExtent: this.nodeExtent(),
      elevateNodesOnSelect: this.elevateNodesOnSelect(),
      elevateEdgesOnSelect: this.elevateEdgesOnSelect(),
      connectionMode: this.connectionMode(),
      domNode: this.domNode(),
      transform: this.transform(),
      panZoom: this.panZoom(),
      snapGrid: this.snapGrid(),
      snapToGrid: this.snapToGrid(),
      nodesDraggable: this.nodesDraggable(),
      selectNodesOnDrag: this.selectNodesOnDrag(),
      nodeDragThreshold: this.nodeDragThreshold(),
      multiSelectionActive: this.multiSelectionActive(),
      panActivationKeyActive: this.panActivationKeyActive(),
      zoomActivationKeyActive: this.zoomActivationKeyActive(),
      connectionRadius: this.connectionRadius(),
      connectionDragThreshold: this.connectionDragThreshold(),
      isValidConnection: this.isValidConnection(),
      autoPanOnConnect: this.autoPanOnConnect(),
      autoPanOnNodeDrag: this.autoPanOnNodeDrag(),
      autoPanOnNodeFocus: this.autoPanOnNodeFocus(),
      autoPanOnSelection: this.autoPanOnSelection(),
      autoPanSpeed: this.autoPanSpeed(),
      defaultEdgeOptions: this.defaultEdgeOptions(),
      width: this.width(),
      height: this.height(),
      minZoom: this.minZoom(),
      maxZoom: this.maxZoom(),
      translateExtent: this.translateExtent(),
      zIndexMode: this.zIndexMode(),
      lib: this.lib(),
      connection: this.rawConnection(),
      connectOnClick: this.connectOnClick(),
      noDragClassName: this.noDragClassName(),
      noPanClassName: this.noPanClassName(),
      noWheelClassName: this.noWheelClassName(),

      // Node drag callbacks for XYDrag multi-select support
      onNodeDragStart: this.onNodeDragStart ?? undefined,
      onNodeDrag: this.onNodeDrag ?? undefined,
      onNodeDragStop: this.onNodeDragStop ?? undefined,
      onSelectionDragStart: this.onSelectionDragStart ?? undefined,
      onSelectionDrag: this.onSelectionDrag ?? undefined,
      onSelectionDragStop: this.onSelectionDragStop ?? undefined,

      // Store-bound callbacks for system subsystems
      panBy: (delta: { x: number; y: number }) => this.panBy(delta),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      updateNodePositions: (items: Map<string, any>, dragging?: boolean) => this.updateNodePositions(items, dragging), // store API boundary
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      unselectNodesAndEdges: (params?: any) => this.unselectNodesAndEdges(params), // store API boundary
      addSelectedNodes: (ids: string[]) => this.addSelectedNodes(ids),
      addSelectedEdges: (ids: string[]) => this.addSelectedEdges(ids),
      updateConnection: (conn: ConnectionState) => this.updateConnection(conn),
      cancelConnection: () => this.cancelConnection(),
      emitNodeChanges: (changes: NodeChange[]) => this.emitNodeChanges(changes as NodeChange<NodeType>[]),
      emitEdgeChanges: (changes: EdgeChange[]) => this.emitEdgeChanges(changes as EdgeChange<EdgeType>[]),
    };
  }
}
