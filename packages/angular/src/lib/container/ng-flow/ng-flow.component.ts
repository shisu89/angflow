import {
  Component,
  ChangeDetectionStrategy,
  input,
  output,
  effect,
  untracked,
  viewChild,
  contentChildren,
  ElementRef,
  OnInit,
  OnDestroy,
  AfterViewInit,
  Type,
  inject,
  DestroyRef,
  computed,
  TemplateRef,
  Injector,
  isDevMode,
  afterNextRender,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  ConnectionMode,
  ConnectionLineType,
  PanOnScrollMode,
  SelectionMode,
  infiniteExtent,
  XYPanZoom,
  getDimensions,
  type Viewport,
  type CoordinateExtent,
  type NodeOrigin,
  type SnapGrid,
  type PanZoomInstance,
  type Transform,
  type KeyCode,
  type PanelPosition,
  type ProOptions,
  type ColorMode,
  type ZIndexMode,
  type AriaLabelConfig,
  type FinalConnectionState,
  type HandleType,
  type Connection,
  type NodeChangeset,
  type EdgeChangeset,
  type OnConnectStartParams,
} from '@angflow/system';

import { FlowStore } from '../../services/flow-store.service';
import { ClickConnectPreview } from '../../services/click-connect-preview.service';
import { NgFlowService } from '../../services/ng-flow.service';
import { injectFlowStore, injectNgFlowService } from '../../utils/inject-flow-store';
import { NodeRendererComponent } from '../node-renderer/node-renderer.component';
import { EdgeRendererComponent } from '../edge-renderer/edge-renderer.component';
import { ViewportComponent } from '../viewport/viewport.component';
import { PaneComponent } from '../pane/pane.component';
import { ConnectionLineComponent } from '../../components/connection-line/connection-line.component';
import { SelectionBoxComponent } from '../../components/selection-box/selection-box.component';
import { A11yDescriptionsComponent } from '../../components/a11y-descriptions/a11y-descriptions.component';
import { AttributionComponent } from '../../components/attribution/attribution.component';
import { KeyHandlerDirective } from '../../directives/key-handler.directive';
import { NgFlowNodeTypeDirective } from '../../directives/node-type.directive';
import type {
  Node,
  Edge,
  NodeTypes,
  EdgeTypes,
  DefaultEdgeOptions,
  FitViewOptions,
  IsValidConnection,
  OnBeforeDelete,
} from '../../types';

const VIEWPORT_EPSILON = 1e-4;

function viewportsEqual(a: Viewport, b: Viewport): boolean {
  return (
    Math.abs(a.x - b.x) < VIEWPORT_EPSILON &&
    Math.abs(a.y - b.y) < VIEWPORT_EPSILON &&
    Math.abs(a.zoom - b.zoom) < VIEWPORT_EPSILON
  );
}

/**
 * Root component for an Angular Flow canvas. Renders nodes, edges, handles,
 * and the pan/zoom viewport; dispatches pointer, keyboard, and drag events;
 * and provides {@link FlowStore} and {@link NgFlowService} to descendant
 * plugin components like `<ng-flow-background>`, `<ng-flow-controls>`, and
 * `<ng-flow-minimap>`.
 *
 * **Controlled vs uncontrolled** (as React Flow 12+). Nodes and edges are
 * decided independently:
 * - **Controlled:** bind `[nodes]` / `[edges]`, and re-assign them from
 *   `(nodesChange)` / `(edgesChange)` after applying the emitted changeset with
 *   `changes.applyTo(...)`. angflow only emits; it applies nothing itself. A host
 *   that does not apply the changes gets a **frozen** flow: drags, selection,
 *   resizes, deletes and `NgFlowService` writes all emit, but nothing moves.
 *   Measurement (`measured`, handle bounds) still updates internally.
 * - **Uncontrolled:** bind `[defaultNodes]` / `[defaultEdges]`. angflow applies
 *   every change internally before emitting it, and the outputs are
 *   informational. Bind `[defaultNodes]="[]"` to drive an initially empty flow
 *   through `NgFlowService` writes without a host array; with neither input bound
 *   the store stays empty and those writes only emit.
 * - **Both bound:** changes apply internally, and a new `[nodes]` identity still
 *   overwrites the store.
 *
 * @example
 * ```html
 * <ng-flow
 *   [nodes]="nodes"
 *   [edges]="edges"
 *   [fitView]="true"
 *   (nodesChange)="onNodesChange($event)"
 *   (edgesChange)="onEdgesChange($event)"
 *   (connect)="onConnect($event)"
 * >
 *   <ng-flow-background variant="dots" />
 *   <ng-flow-controls />
 *   <ng-flow-minimap />
 * </ng-flow>
 * ```
 *
 * ```typescript
 * onNodesChange(changes: NodeChangeset) {
 *   this.nodes = changes.applyTo(this.nodes);
 * }
 *
 * onEdgesChange(changes: EdgeChangeset) {
 *   this.edges = changes.applyTo(this.edges);
 * }
 * ```
 */
@Component({
  selector: 'ng-flow',
  standalone: true,
  imports: [
    CommonModule,
    NodeRendererComponent,
    EdgeRendererComponent,
    ViewportComponent,
    PaneComponent,
    ConnectionLineComponent,
    SelectionBoxComponent,
    KeyHandlerDirective,
    A11yDescriptionsComponent,
    AttributionComponent,
  ],
  providers: [
    // Reuse a FlowStore/NgFlowService provided by an enclosing provider;
    // otherwise create our own. Reuse triggers for ANY ancestor that provides
    // FlowStore: <ng-flow-provider> is the supported pattern, but a root-level
    // FlowStore or a <ng-flow> rendered inside another flow's subtree would also
    // be reused. Factories run in an injection context, so `new NgFlowService()`
    // resolves its inject(FlowStore) against THIS injector — i.e. the
    // shared-or-fresh store below.
    {
      provide: FlowStore,
      useFactory: () => {
        const parentStore = inject(FlowStore, { optional: true, skipSelf: true });
        if (parentStore) return parentStore;
        const store = new FlowStore();
        // Node-injector useFactory providers don't get ngOnDestroy called
        // automatically — wire the tween/rAF cleanup and graph-state reset
        // explicitly. Only registered for the fresh branch: unmounting an inner
        // <ng-flow> in a provider context must NOT reset the shared store.
        inject(DestroyRef).onDestroy(() => {
          store.reset();
          store.ngOnDestroy();
        });
        return store;
      },
    },
    {
      // NgFlowService has no ngOnDestroy; its only cleanup self-registers via
      // the injected DestroyRef (keyPressed listeners). In the fresh branch that
      // DestroyRef belongs to this component's injector; in the reuse branch it
      // belongs to the provider's injector (which outlives this component).
      // Either way the cleanup fires at the right time — no extra wiring needed.
      provide: NgFlowService,
      useFactory: () =>
        inject(NgFlowService, { optional: true, skipSelf: true }) ?? new NgFlowService(),
    },
    // Draws the click-to-connect preview line. Provided here (not root) so it
    // binds to THIS flow's FlowStore; instantiated in the constructor for its
    // side effects.
    ClickConnectPreview,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    'class': 'ng-flow xy-flow',
    'role': 'application',
    '(scroll)': 'onWrapperScroll($event)',
    '[class.dark]': 'forceColorMode() === "dark"',
    '[class.light]': 'forceColorMode() === "light"',
    '[style.width.px]': 'widthInput()',
    '[style.height.px]': 'heightInput()',
    'style': 'display: block; position: relative; overflow: hidden; width: 100%; height: 100%; isolation: isolate;',
  },
  template: `
    <div
      class="ng-flow__container xy-flow__container"
      #container
      ngFlowKeyHandler
      [deleteKeyCode]="deleteKeyCode()"
      [selectionKeyCode]="selectionKeyCode()"
      [multiSelectionKeyCode]="multiSelectionKeyCode()"
      [panActivationKeyCode]="panActivationKeyCode()"
      [zoomActivationKeyCode]="zoomActivationKeyCode()"
      [disableKeyboardA11y]="disableKeyboardA11y()"
    >
      <ng-flow-pane
        [panOnDrag]="effectivePanOnDrag()"
        [selectionOnDrag]="effectiveSelectionOnDrag()"
        [selectionKeyCode]="selectionKeyCode()"
        [selectionMode]="selectionMode()"
        [autoPanOnSelection]="autoPanOnSelection()"
        [autoPanSpeed]="autoPanSpeed()"
        (pointerdown)="onPanePointerDown()"
        (pointerup)="onPanePointerUp($event)"
        (click)="onPaneClick($event)"
        (contextmenu)="onPaneContextMenu($event)"
        (mouseenter)="onPaneMouseEnter($event)"
        (mousemove)="paneMouseMove.emit($event)"
        (mouseleave)="onPaneMouseLeave($event)"
        (selectionStart)="selectionStart.emit($event)"
        (selectionEnd)="selectionEnd.emit($event)"
        (paneScroll)="paneScroll.emit($event)"
      >
        <ng-flow-viewport [transform]="store.transform()">
          <ng-flow-edge-renderer
            [customEdgeTypes]="edgeTypes()"
            (edgeClick)="edgeClick.emit($event)"
            (edgeDoubleClick)="edgeDoubleClick.emit($event)"
            (edgeContextMenu)="edgeContextMenu.emit($event)"
            (edgeMouseEnter)="edgeMouseEnter.emit($event)"
            (edgeMouseMove)="edgeMouseMove.emit($event)"
            (edgeMouseLeave)="edgeMouseLeave.emit($event)"
            (reconnect)="reconnect.emit($event)"
            (reconnectStart)="reconnectStart.emit($event)"
            (reconnectEnd)="reconnectEnd.emit($event)"
          />
          <ng-flow-connection-line [customComponent]="connectionLineComponent()" [connectionLineType]="connectionLineType()" />
          <ng-flow-node-renderer
            [customNodeTypes]="nodeTypes()"
            [nodeTemplateMap]="nodeTemplateMap()"
            (nodeClick)="nodeClick.emit($event)"
            (nodeDoubleClick)="nodeDoubleClick.emit($event)"
            (nodeContextMenu)="nodeContextMenu.emit($event)"
            (nodeMouseEnter)="nodeMouseEnter.emit($event)"
            (nodeMouseMove)="nodeMouseMove.emit($event)"
            (nodeMouseLeave)="nodeMouseLeave.emit($event)"
          />
        </ng-flow-viewport>
        <ng-flow-selection-box (contextMenu)="selectionContextMenu.emit({ event: $event, nodes: store.selectedNodes() })" />
      </ng-flow-pane>
      <ng-content />
      <ng-flow-a11y-descriptions />
      @if (!hideAttribution()) {
        <ng-flow-attribution />
      }
      @if (!disableKeyboardA11y()) {
        <div [id]="'ng-flow__aria-live-' + store.rfId()" class="ng-flow__aria-live xy-flow__aria-live xy-flow__a11y-descriptions" aria-live="assertive" aria-atomic="true"
             style="position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0,0,0,0); border: 0;">
          {{ store.ariaLiveMessage() }}
        </div>
      }
    </div>
  `,
})
export class NgFlowComponent<NodeType extends Node = Node, EdgeType extends Edge = Edge>
  implements OnInit, AfterViewInit, OnDestroy
{
  readonly store = injectFlowStore<NodeType, EdgeType>();
  readonly service = injectNgFlowService<NodeType, EdgeType>();
  // Instantiated for its side effects: draws the click-to-connect preview line.
  private readonly clickConnectPreview = inject(ClickConnectPreview);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  /** Dev-mode frozen-flow guard: armed once, on the first position/select changeset. */
  private frozenCheckArmed = false;
  private readonly containerRef = viewChild<ElementRef<HTMLDivElement>>('container');
  private readonly paneRef = viewChild(PaneComponent);

  /** Content-projected node type templates */
  private readonly nodeTypeDirectives = contentChildren(NgFlowNodeTypeDirective);

  /** Map of type name → TemplateRef built from content-projected templates */
  readonly nodeTemplateMap = computed(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const map = new Map<string, TemplateRef<any>>(); // heterogeneous node templates
    for (const dir of this.nodeTypeDirectives()) {
      map.set(dir.type, dir.template);
    }
    return map;
  });

  private resizeObserver: ResizeObserver | null = null;
  private panZoomInstance: PanZoomInstance | null = null;

  // ── Data (controlled-mode inputs; pair with the *Change outputs) ──────

  /**
   * Nodes to render (controlled mode). Re-bind from `(nodesChange)` with
   * `changes.applyTo(nodes)`: unless `[defaultNodes]` is also bound, angflow does
   * not apply changes itself, so a host that doesn't re-bind freezes the flow.
   *
   * Defaults to `undefined` (not `[]`) so an unbound `[nodes]` is distinguishable
   * from an explicit empty array: the input-sync effect skips `undefined`, which
   * lets uncontrolled mode (`defaultNodes`) survive first change detection.
   */
  readonly nodesModel = input<NodeType[] | undefined>(undefined, { alias: 'nodes' });

  /**
   * Edges to render (controlled mode). Re-bind from `(edgesChange)` with
   * `changes.applyTo(edges)`: unless `[defaultEdges]` is also bound, angflow does
   * not apply changes itself.
   */
  readonly edgesModel = input<EdgeType[] | undefined>(undefined, { alias: 'edges' });

  /** Controlled viewport ({ x, y, zoom }). Re-bind from (viewportChange) to keep it in sync; equal values are not re-applied. */
  readonly viewportModel = input<Viewport | undefined>(undefined, { alias: 'viewport' });

  // ── Data (input-only for uncontrolled mode) ───────────────────────────

  /**
   * Initial nodes; binding it makes the nodes **uncontrolled**: every node change
   * is applied internally before it is emitted. Adopted once, at the first
   * input-sync run (before the first render, as React's `initialState`); later
   * changes to this input are ignored. If `[nodes]` is bound too, it overwrites
   * these, but changes still apply internally. `[defaultNodes]="[]"` gives an
   * empty flow you drive with `NgFlowService` writes.
   */
  readonly defaultNodes = input<NodeType[]>();

  /**
   * Initial edges; binding it makes the edges **uncontrolled** (applied
   * internally before emitting). Adopted once, with `defaultNodes`; a bound
   * `[edges]` overwrites them.
   */
  readonly defaultEdges = input<EdgeType[]>();

  /** Initial viewport for uncontrolled mode. Defaults to `{ x: 0, y: 0, zoom: 1 }`. */
  readonly defaultViewport = input<Viewport>({ x: 0, y: 0, zoom: 1 });

  // ── Configuration inputs ──────────────────────────────────────────────

  /** Map of node `type` → Angular component (or `<ng-template ngFlowNodeType>`) used to render custom nodes. */
  readonly nodeTypes = input<NodeTypes>({});

  /** Map of edge `type` → Angular component used to render custom edges. */
  readonly edgeTypes = input<EdgeTypes>({});

  /** Shared defaults merged into every edge (e.g. `type`, `animated`, `markerEnd`). */
  readonly defaultEdgeOptions = input<DefaultEdgeOptions>();

  /**
   * Whether connections require a matching source/target pair.
   * `Strict` (default) enforces source→target; `Loose` allows any direction.
   */
  readonly connectionMode = input<ConnectionMode>(ConnectionMode.Strict);

  /** Path shape drawn while the user is dragging a connection. */
  readonly connectionLineType = input<ConnectionLineType>(ConnectionLineType.Bezier);

  /** Custom Angular component to render the in-progress connection line. */
  readonly connectionLineComponent = input<Type<unknown> | null>(null);

  /** Inline styles applied to the default connection-line SVG path. */
  readonly connectionLineStyle = input<Partial<CSSStyleDeclaration>>();

  /** Inline styles applied to the wrapper element around the connection line. */
  readonly connectionLineContainerStyle = input<Partial<CSSStyleDeclaration>>();

  /** Fixed pixel width for the canvas. If omitted, host stretches to its parent. */
  readonly widthInput = input<number | undefined>(undefined, { alias: 'width' });

  /** Fixed pixel height for the canvas. If omitted, host stretches to its parent. */
  readonly heightInput = input<number | undefined>(undefined, { alias: 'height' });

  // ── Interaction flags ─────────────────────────────────────────────────

  /** Whether nodes can be dragged. */
  readonly nodesDraggable = input(true);

  /** Whether handles accept new connections. */
  readonly nodesConnectable = input(true);

  /** Whether nodes are focusable via keyboard. */
  readonly nodesFocusable = input(true);

  /** Whether edges are focusable via keyboard. */
  readonly edgesFocusable = input(true);

  /** Whether an existing edge's endpoint can be dragged to a different handle. */
  readonly edgesReconnectable = input(true);

  /** Whether nodes and edges can be selected (clicked / box-selected). */
  readonly elementsSelectable = input(true);

  /** Whether clicking a node during drag selects it. */
  readonly selectNodesOnDrag = input(true);

  /** Whether click-to-connect is enabled as an alternative to drag-to-connect. */
  readonly connectOnClick = input(true);

  // ── Pan/Zoom flags ────────────────────────────────────────────────────

  /** Enable panning by dragging the pane. Pass `number[]` to restrict to specific mouse buttons. */
  readonly panOnDrag = input<boolean | number[]>(true);

  /** Pan the viewport with the scroll wheel instead of zooming. */
  readonly panOnScroll = input(false);

  /** Axis constraints for `panOnScroll` (`Free`, `Horizontal`, `Vertical`). */
  readonly panOnScrollMode = input<PanOnScrollMode>(PanOnScrollMode.Free);

  /** Multiplier for scroll-pan speed. */
  readonly panOnScrollSpeed = input(0.5);

  /** Enable zooming with the scroll wheel. */
  readonly zoomOnScroll = input(true);

  /** Enable pinch-to-zoom on touch devices. */
  readonly zoomOnPinch = input(true);

  /** Enable double-click to zoom in. */
  readonly zoomOnDoubleClick = input(true);

  /** Prevent the page from scrolling while the pointer is over the canvas. */
  readonly preventScrolling = input(true);

  // ── Selection ─────────────────────────────────────────────────────────

  /** Start a box-selection on plain drag (without holding the selection key). */
  readonly selectionOnDrag = input(false);

  protected readonly effectivePanOnDrag = computed<boolean | number[]>(
    () => this.store.panActivationKeyActive() || this.panOnDrag()
  );

  protected readonly effectivePanOnScroll = computed(
    () => this.store.panActivationKeyActive() || this.panOnScroll()
  );

  protected readonly effectiveSelectionOnDrag = computed(
    () => !this.store.panActivationKeyActive() && this.selectionOnDrag()
  );

  /** Selection geometry: `Full` only selects fully contained nodes; `Partial` also selects those that overlap. */
  readonly selectionMode = input<SelectionMode>(SelectionMode.Full);

  // ── Viewport constraints ──────────────────────────────────────────────

  /** Minimum allowed zoom level. */
  readonly minZoom = input(0.5);

  /** Maximum allowed zoom level. */
  readonly maxZoom = input(2);

  /** `[[x1, y1], [x2, y2]]` extent the viewport can be panned within. */
  readonly translateExtent = input<CoordinateExtent>(infiniteExtent);

  /** `[[x1, y1], [x2, y2]]` extent node positions are clamped to. */
  readonly nodeExtent = input<CoordinateExtent>(infiniteExtent);

  // ── Grid/Snap ─────────────────────────────────────────────────────────

  /** Snap dragged nodes to `snapGrid`. */
  readonly snapToGrid = input(false);

  /** `[x, y]` grid size used when `snapToGrid` is `true`. */
  readonly snapGrid = input<SnapGrid>([15, 15]);

  // ── Fit view ──────────────────────────────────────────────────────────

  /** Fit all nodes into view on initial render. */
  readonly fitView = input(false);

  /**
   * Options for the initial `fitView` call (padding, specific nodes, min/max zoom).
   * `padding`: pixels when a number (`40` = 40px per side), or `'10%'` / `'20px'`; default `'5%'`.
   */
  readonly fitViewOptions = input<FitViewOptions<NodeType>>();

  // ── Keyboard keys ─────────────────────────────────────────────────────

  /** Key(s) that delete selected elements. `null` disables the shortcut. */
  readonly deleteKeyCode = input<KeyCode | null>(['Backspace', 'Delete']);

  /** Key held to start a box-selection. `null` disables. */
  readonly selectionKeyCode = input<KeyCode | null>('Shift');

  /** Key held to temporarily enable panning. `null` disables. */
  readonly panActivationKeyCode = input<KeyCode | null>(' ');

  /** Key held to add to an existing selection instead of replacing it. `null` disables. */
  readonly multiSelectionKeyCode = input<KeyCode | null>(['Meta', 'Control']);

  /** Key held to enable zooming when it's otherwise disabled. `null` disables. */
  readonly zoomActivationKeyCode = input<KeyCode | null>('Meta');

  // ── Auto-pan ──────────────────────────────────────────────────────────

  /** Pan the viewport automatically when dragging a node near the edge. */
  readonly autoPanOnNodeDrag = input(true);

  /** Pan the viewport automatically when dragging a connection near the edge. */
  readonly autoPanOnConnect = input(true);

  /** Pan the viewport automatically when extending a box selection near the edge. */
  readonly autoPanOnSelection = input(true);

  /** Pixels-per-frame speed for auto-pan. */
  readonly autoPanSpeed = input(15);

  /** Pan the viewport automatically when a node receives keyboard focus. */
  readonly autoPanOnNodeFocus = input(true);

  // ── Distances ─────────────────────────────────────────────────────────

  /** Radius (in px) within which a handle is considered a valid connection target. */
  readonly connectionRadius = input(20);

  /** Radius (in px) within which an edge endpoint is considered a valid reconnection target. */
  readonly reconnectRadius = input(10);

  /** Minimum pixels the pointer must travel before a node drag begins. */
  readonly nodeDragThreshold = input(1);

  /** Minimum pixels the pointer must travel before a connection drag begins. */
  readonly connectionDragThreshold = input(1);

  /**
   * Pixels the pointer must move on the pane before a pan or a box selection starts
   * (upstream `paneDragThreshold`). A press that moves less is a click. 0 starts at once.
   */
  readonly paneDragThreshold = input(1);

  // ── Appearance ────────────────────────────────────────────────────────

  /**
   * Forces a colour scheme on the flow by adding a `light` / `dark` class, overriding the page
   * (`<html data-theme>`, `.dark`/`.light` ancestors) and the system preference. Leave unset to
   * follow them. Page-level theming is typically done with `data-theme` on `<html>`.
   */
  readonly forceColorMode = input<ColorMode | undefined>(undefined);

  /** Raise a node's `z-index` when selected. */
  readonly elevateNodesOnSelect = input(true);

  /** Raise an edge's `z-index` by 1000 when selected. Defaults to `true`, like upstream. */
  readonly elevateEdgesOnSelect = input(true);

  /** Skip rendering nodes/edges outside the viewport (expensive graphs benefit). */
  readonly onlyRenderVisibleElements = input(false);

  /** `'basic'` flat layering or `'auto'` based on selection and connection state. */
  readonly zIndexMode = input<ZIndexMode>('basic');

  /** `[x, y]` origin within a node that its `position` refers to (0 = top-left, 0.5 = center). */
  readonly nodeOrigin = input<NodeOrigin>([0, 0]);

  /** Default fill color for SVG edge markers. */
  readonly defaultMarkerColor = input<string | null>('#b1b1b7');

  /**
   * 'handles' (default): edges attach at declared handles. 'floating': edges
   * ignore handles and attach where the line to the peer node's center crosses
   * the node border — no handle boilerplate needed. Nodes without handles
   * cannot originate interactive drag-connections; declared handles still work
   * for starting connections in floating mode.
   */
  readonly edgeMode = input<'handles' | 'floating'>('handles');

  /**
   * Enable node animations: entry fade/scale for newly added nodes and smooth
   * position tweening for programmatic moves (`setNodePositions`,
   * `applyLayout`, the agent bridge's `layout_nodes`). Pass `{ duration }` to
   * change the default 300ms. Disabled automatically under
   * `prefers-reduced-motion`. Dragging is never animated.
   */
  readonly animate = input<boolean | { duration?: number }>(false);

  // ── CSS class names ───────────────────────────────────────────────────

  /** Elements with this class prevent node dragging when interacted with. */
  readonly noDragClassName = input('nodrag');

  /** Elements with this class prevent wheel/pinch zooming when scrolled. */
  readonly noWheelClassName = input('nowheel');

  /** Elements with this class prevent pane panning when dragged. */
  readonly noPanClassName = input('nopan');

  // ── Accessibility ─────────────────────────────────────────────────────

  /** Disable all keyboard interaction (arrow-key move, delete, select-all). */
  readonly disableKeyboardA11y = input(false);

  /** Overrides for ARIA labels and live-region announcements. */
  readonly ariaLabelConfig = input<Partial<AriaLabelConfig>>();

  // ── Validation ────────────────────────────────────────────────────────

  /** Callback that decides whether a proposed `Connection` is allowed. */
  readonly isValidConnection = input<IsValidConnection<EdgeType>>();

  // ── Pro ────────────────────────────────────────────────────────────────

  /** Reserved options object (no-op in the open-source build). */
  readonly proOptions = input<ProOptions>();

  /** Where the library attribution badge is placed. */
  readonly attributionPosition = input<PanelPosition>('bottom-right');

  /** Hide the library attribution badge entirely. */
  readonly hideAttribution = input(false);

  // ── ID ────────────────────────────────────────────────────────────────

  /** Unique id for this flow instance; used to namespace DOM ids when mounting multiple flows. */
  readonly flowId = input<string | undefined>(undefined, { alias: 'id' });

  // ── Debug ─────────────────────────────────────────────────────────────

  /** Log internal state transitions to the console. */
  readonly debug = input(false);

  // ── Event outputs ─────────────────────────────────────────────────────

  /**
   * Fires with a `NodeChangeset` for every node change (drag, select, measure,
   * resize, delete, `NgFlowService` writes). The changeset is applied internally
   * only when `[defaultNodes]` is bound, before this fires, so clearing or editing
   * it in the handler cancels nothing. In a controlled flow you must apply it,
   * `nodes = changes.applyTo(nodes)`, and re-bind `[nodes]`, or nothing changes.
   */
  readonly nodesChange = output<NodeChangeset<NodeType>>({ alias: 'nodesChange' });

  /**
   * Fires with an `EdgeChangeset` for every edge change. Applied internally only
   * when `[defaultEdges]` is bound; in a controlled flow you must apply it,
   * `edges = changes.applyTo(edges)`, and re-bind `[edges]`, or nothing changes.
   */
  readonly edgesChange = output<EdgeChangeset<EdgeType>>({ alias: 'edgesChange' });

  /** Fires once after the pan/zoom viewport is initialized. Payload is the `NgFlowService` for imperative calls. */
  readonly init = output<NgFlowService<NodeType, EdgeType>>({ alias: 'init' });

  /** Single-click on a node. */
  readonly nodeClick = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeClick' });
  /** Double-click on a node. */
  readonly nodeDoubleClick = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeDoubleClick' });
  /** Pointer entered a node. */
  readonly nodeMouseEnter = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeMouseEnter' });
  /** Pointer moved over a node. */
  readonly nodeMouseMove = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeMouseMove' });
  /** Pointer left a node. */
  readonly nodeMouseLeave = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeMouseLeave' });
  /** Right-click on a node. */
  readonly nodeContextMenu = output<{ event: MouseEvent; node: Node }>({ alias: 'nodeContextMenu' });
  /** A node drag started. `nodes` contains all nodes being dragged (for multi-select). */
  readonly nodeDragStart = output<{ event: MouseEvent; node: Node; nodes: Node[] }>({ alias: 'nodeDragStart' });
  /** A node drag is in progress (fires per pointer move). */
  readonly nodeDrag = output<{ event: MouseEvent; node: Node; nodes: Node[] }>({ alias: 'nodeDrag' });
  /** A node drag ended. */
  readonly nodeDragStop = output<{ event: MouseEvent; node: Node; nodes: Node[] }>({ alias: 'nodeDragStop' });

  /** Single-click on an edge. */
  readonly edgeClick = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeClick' });
  /** Double-click on an edge. */
  readonly edgeDoubleClick = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeDoubleClick' });
  /** Right-click on an edge. */
  readonly edgeContextMenu = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeContextMenu' });
  /** Pointer entered an edge. */
  readonly edgeMouseEnter = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeMouseEnter' });
  /** Pointer moved over an edge. */
  readonly edgeMouseMove = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeMouseMove' });
  /** Pointer left an edge. */
  readonly edgeMouseLeave = output<{ event: MouseEvent; edge: Edge }>({ alias: 'edgeMouseLeave' });

  /** A new connection was completed. Pair with `addEdge` to append it to `edges`. */
  readonly connect = output<Connection>({ alias: 'connect' });
  /**
   * A connection drag started on a handle or an edge's reconnect anchor (after
   * `connectionDragThreshold`). Click-to-connect fires `(clickConnectStart)` instead.
   */
  readonly connectStart = output<{ event: MouseEvent | TouchEvent; params: OnConnectStartParams }>({ alias: 'connectStart' });
  /**
   * A connection drag on a handle or an edge's reconnect anchor ended (valid or not).
   * `connectionState.to` is in flow coordinates. Click-to-connect fires `(clickConnectEnd)` instead.
   */
  readonly connectEnd = output<{ event: MouseEvent | TouchEvent; connectionState: FinalConnectionState }>({ alias: 'connectEnd' });

  /** The first click of a click-to-connect interaction landed on a handle. */
  readonly clickConnectStart = output<{ event: MouseEvent; params: OnConnectStartParams }>({ alias: 'clickConnectStart' });
  /**
   * A click-to-connect ended: the second click, a re-click of the armed handle, or a pane click.
   * `connectionState` is the preview's final state (`to` in flow coordinates) or the empty state.
   */
  readonly clickConnectEnd = output<{ event: MouseEvent; connectionState: FinalConnectionState }>({ alias: 'clickConnectEnd' });

  /** An existing edge was dragged to a new endpoint. Pair with `reconnectEdge` to update `edges`. */
  readonly reconnect = output<{ edge: Edge; connection: Connection }>({ alias: 'reconnect' });
  /**
   * A reconnection drag on an edge endpoint started, once the drag passes
   * `connectionDragThreshold`. Carries the original pointerdown event; fires before `(connectStart)`.
   */
  readonly reconnectStart = output<{ event: MouseEvent; edge: Edge; handleType: HandleType }>({ alias: 'reconnectStart' });
  /** A reconnection drag ended; includes the final `connectionState`. */
  readonly reconnectEnd = output<{ event: MouseEvent | TouchEvent; edge: Edge; handleType: HandleType; connectionState: FinalConnectionState }>({ alias: 'reconnectEnd' });

  /** Click on the empty pane (not on a node, edge, or handle). */
  readonly paneClick = output<MouseEvent>({ alias: 'paneClick' });
  /** Right-click on the empty pane. */
  readonly paneContextMenu = output<MouseEvent>({ alias: 'paneContextMenu' });
  /**
   * Pointer entered the pane. Suppressed when it pairs with a leave that was
   * itself suppressed mid-gesture — the consumer never learned the pointer had
   * left, so this enter would be an unpaired duplicate.
   */
  readonly paneMouseEnter = output<MouseEvent>({ alias: 'paneMouseEnter' });
  /** Pointer moved over the pane. */
  readonly paneMouseMove = output<MouseEvent>({ alias: 'paneMouseMove' });
  /**
   * Pointer left the pane. While a pan/box-select/node-drag/resize/connection
   * gesture is in flight the leave is latched instead of emitted: it is
   * delivered when the gesture ends if the pointer is still outside, and
   * dropped entirely if the pointer returned first. Enter/leave therefore stay
   * paired, at the cost of a leave arriving later than the DOM event.
   */
  readonly paneMouseLeave = output<MouseEvent>({ alias: 'paneMouseLeave' });
  /** Scroll wheel on the pane (only fires when `panOnScroll` is enabled). */
  readonly paneScroll = output<WheelEvent | undefined>({ alias: 'paneScroll' });

  /** A pan/zoom interaction started. */
  readonly moveStart = output<{ event: MouseEvent | TouchEvent | null; viewport: Viewport }>({ alias: 'moveStart' });
  /** A pan/zoom interaction is in progress (fires per frame). */
  readonly move = output<{ event: MouseEvent | TouchEvent | null; viewport: Viewport }>({ alias: 'move' });
  /** A pan/zoom interaction ended. */
  readonly moveEnd = output<{ event: MouseEvent | TouchEvent | null; viewport: Viewport }>({ alias: 'moveEnd' });
  /** Fires with the new `Viewport` after any pan/zoom change. */
  readonly viewportChange = output<Viewport>({ alias: 'viewportChange' });

  /** Fires whenever the set of selected nodes/edges changes. */
  readonly selectionChange = output<{ nodes: Node[]; edges: Edge[] }>({ alias: 'selectionChange' });
  /** A drag of the current multi-selection started. */
  readonly selectionDragStart = output<{ event: MouseEvent; nodes: Node[] }>({ alias: 'selectionDragStart' });
  /** A drag of the current multi-selection is in progress. */
  readonly selectionDrag = output<{ event: MouseEvent; nodes: Node[] }>({ alias: 'selectionDrag' });
  /** A drag of the current multi-selection ended. */
  readonly selectionDragStop = output<{ event: MouseEvent; nodes: Node[] }>({ alias: 'selectionDragStop' });
  /** A box-selection gesture started. */
  readonly selectionStart = output<MouseEvent>({ alias: 'selectionStart' });
  /** A box-selection gesture ended. */
  readonly selectionEnd = output<MouseEvent>({ alias: 'selectionEnd' });
  /** Right-click on the current multi-selection. */
  readonly selectionContextMenu = output<{ event: MouseEvent; nodes: Node[] }>({ alias: 'selectionContextMenu' });

  /** Fires once per deletion, before the removal is applied. Includes the set approved by `onBeforeDelete`. */
  readonly nodesDelete = output<Node[]>({ alias: 'nodesDelete' });
  /** Fires once per deletion, before the removal is applied. Includes edges removed because they connect to deleted nodes. */
  readonly edgesDelete = output<Edge[]>({ alias: 'edgesDelete' });
  /** Combined `(delete)` output firing once with both deleted `nodes` and `edges`. */
  readonly deleteEvent = output<{ nodes: Node[]; edges: Edge[] }>({ alias: 'delete' });

  /**
   * Called before elements are deleted, with the set that would be removed
   * (descendants and connected edges included). Return `false` to cancel,
   * `true` to proceed, or `{ nodes, edges }` to delete exactly that set
   * instead. May be async.
   */
  readonly onBeforeDelete = input<OnBeforeDelete<NodeType, EdgeType> | undefined>(undefined);

  /** Fires when the store reports an internal validation or consistency error. */
  readonly error = output<{ id: string; message: string }>({ alias: 'error' });

  private lastNodesRef: NodeType[] | null = null;
  private lastEdgesRef: EdgeType[] | null = null;
  private defaultsAdopted = false;

  /**
   * Dev-mode guard (angflow deviation from React, which has none): a controlled flow ([nodes]
   * bound, no [defaultNodes]) whose host doesn't apply the emitted changes is frozen. After the
   * first emitted position/select changeset, one check runs after the next render and reports
   * `'ng-controlled-frozen'` via `onError` if `[nodes]` did not change. Never re-arms.
   */
  private armFrozenFlowCheck(changes: NodeChangeset<NodeType>): void {
    if (!isDevMode() || this.frozenCheckArmed) return;
    if (this.nodesModel() === undefined || this.store.hasDefaultNodes()) return;
    if (changes.getByType('position').length + changes.getByType('select').length === 0) return;
    this.frozenCheckArmed = true;
    const before = this.nodesModel();
    afterNextRender(
      () => {
        if (this.nodesModel() === before) {
          this.store.onError()(
            'ng-controlled-frozen',
            '<ng-flow> is controlled ([nodes] is bound) but [nodes] did not change after a position/select changeset was emitted, so the flow is frozen. Apply the changes in (nodesChange): `nodes = changes.applyTo(nodes)`, or bind [defaultNodes] for an uncontrolled flow.',
          );
        }
      },
      { injector: this.injector },
    );
  }

  constructor() {
    // Sync inputs → store via effects (React `StoreUpdater`).
    // [defaultNodes] / [defaultEdges] are adopted once, at the first run of this
    // effect, before the [nodes] branch: a bound [nodes] then overwrites them,
    // while hasDefaultNodes() stays true. The edges effect below runs after this
    // one, so a bound [edges] overwrites [defaultEdges] the same way.
    // `lastNodesRef` skips a re-set when the input identity is unchanged.
    effect(() => {
      if (!this.defaultsAdopted) {
        this.defaultsAdopted = true;
        untracked(() => {
          const dn = this.defaultNodes();
          const de = this.defaultEdges();
          if (dn || de) this.store.setDefaultNodesAndEdges(dn, de);
        });
      }
      const nodes = this.nodesModel();
      if (nodes !== undefined && nodes !== this.lastNodesRef) {
        this.lastNodesRef = nodes;
        this.store.setNodes(nodes);
      }
    });

    effect(() => {
      const edges = this.edgesModel();
      if (edges !== undefined && edges !== this.lastEdgesRef) {
        this.lastEdgesRef = edges;
        this.store.setEdges(edges);
      }
    });

    // Controlled viewport: apply [viewport] input changes to the store.
    // `untracked` keys this effect to the input only — tracking the store read
    // would re-run it on every user pan and fight the pointer. syncViewport
    // updates d3's internal transform without dispatching a zoom event, so
    // applying the input never re-emits (viewportChange); together with the
    // epsilon guard this prevents controlled-mode feedback loops.
    // NOTE: transform-only write — deliberately NO bumpVersion() (transform
    // consumers read transform() directly; see the version signal's contract).
    effect(() => {
      const vp = this.viewportModel();
      if (!vp) return;
      untracked(() => {
        if (viewportsEqual(vp, this.store.viewport())) return;
        this.store.transform.set([vp.x, vp.y, vp.zoom]);
        this.store.panZoom()?.syncViewport(vp);
      });
    });

    // Flush a latched pane leave when the gesture that suppressed it ends.
    // Signal-driven, no NgZone — see onPaneMouseLeave for why the latch exists.
    effect(() => {
      if (this.store.gestureActive()) return;
      const latched = this.latchedPaneLeave;
      if (latched) {
        this.latchedPaneLeave = null;
        this.paneMouseLeave.emit(latched);
      }
    });

    // Emit (selectionChange) when the set of selected node/edge ids changes.
    // selectedNodes/selectedEdges recompute on any nodes/edges change, so key on
    // the id-set to avoid re-emitting when unrelated data changed. The initial
    // empty selection is not emitted (parity with React's onSelectionChange).
    let prevSelectionKey: string | null = null;
    effect(() => {
      const nodes = this.store.selectedNodes();
      const edges = this.store.selectedEdges();
      const key =
        nodes.map((n) => n.id).sort().join(',') + '|' + edges.map((e) => e.id).sort().join(',');
      if (key === prevSelectionKey) return;
      const isInitial = prevSelectionKey === null;
      prevSelectionKey = key;
      if (isInitial && nodes.length === 0 && edges.length === 0) return;
      this.selectionChange.emit({ nodes: nodes as Node[], edges: edges as Edge[] });
    });

    // Sync configuration inputs → store
    effect(() => {
      this.store.nodesDraggable.set(this.nodesDraggable());
      this.store.nodesConnectable.set(this.nodesConnectable());
      this.store.nodesFocusable.set(this.nodesFocusable());
      this.store.edgesFocusable.set(this.edgesFocusable());
      this.store.disableKeyboardA11y.set(this.disableKeyboardA11y());
      this.store.edgesReconnectable.set(this.edgesReconnectable());
      this.store.elementsSelectable.set(this.elementsSelectable());
      this.store.selectNodesOnDrag.set(this.selectNodesOnDrag());
      this.store.connectOnClick.set(this.connectOnClick());
      this.store.connectionMode.set(this.connectionMode());
      this.store.snapToGrid.set(this.snapToGrid());
      this.store.snapGrid.set(this.snapGrid());
      this.store.elevateNodesOnSelect.set(this.elevateNodesOnSelect());
      this.store.elevateEdgesOnSelect.set(this.elevateEdgesOnSelect());
      this.store.connectionRadius.set(this.connectionRadius());
      this.store.connectionDragThreshold.set(this.connectionDragThreshold());
      this.store.nodeDragThreshold.set(this.nodeDragThreshold());
      this.store.paneDragThreshold.set(this.paneDragThreshold());
      this.store.autoPanOnConnect.set(this.autoPanOnConnect());
      this.store.autoPanOnNodeDrag.set(this.autoPanOnNodeDrag());
      this.store.autoPanOnSelection.set(this.autoPanOnSelection());
      this.store.autoPanSpeed.set(this.autoPanSpeed());
      this.store.autoPanOnNodeFocus.set(this.autoPanOnNodeFocus());
      this.store.noDragClassName.set(this.noDragClassName());
      this.store.noWheelClassName.set(this.noWheelClassName());
      this.store.noPanClassName.set(this.noPanClassName());
      this.store.debug.set(this.debug());
      this.store.zIndexMode.set(this.zIndexMode());
      this.store.onlyRenderVisibleElements.set(this.onlyRenderVisibleElements());
      this.store.edgeMode.set(this.edgeMode());
      this.store.animate.set(this.animate());
    });

    effect(() => {
      const id = this.flowId();
      if (id !== undefined) {
        this.store.rfId.set(id);
      }
    });

    // nodeExtent / nodeOrigin get a dedicated effect (not the config sync above)
    // because they must re-adopt and re-clamp existing nodes on change, which is
    // too expensive to run on every unrelated config change.
    effect(() => {
      const origin = this.nodeOrigin();
      const extent = this.nodeExtent();
      untracked(() => this.store.setNodeExtentAndOrigin(origin, extent));
    });

    effect(() => {
      this.store.defaultEdgeOptions.set(this.defaultEdgeOptions());
    });

    effect(() => {
      const isValid = this.isValidConnection();
      this.store.isValidConnection.set(isValid);
    });

    effect(() => {
      this.store.onBeforeDelete = this.onBeforeDelete() ?? null;
      this.installedCallbacks['onBeforeDelete'] = this.store.onBeforeDelete;
    });

    // Sync registered type names → store for agent-bridge discovery.
    effect(() => {
      this.store.hostNodeTypeNames.set(Object.keys(this.nodeTypes()));
      this.store.hostEdgeTypeNames.set(Object.keys(this.edgeTypes()));
      this.store.contentNodeTemplateNames.set(Array.from(this.nodeTemplateMap().keys()));
    });

    effect(() => {
      this.store.setMinZoom(this.minZoom());
    });

    effect(() => {
      this.store.setMaxZoom(this.maxZoom());
    });

    effect(() => {
      this.store.setTranslateExtent(this.translateExtent());
    });

    // Re-sync pan/zoom options whenever the relevant inputs change
    effect(() => {
      // Read all pan/zoom inputs to establish signal dependencies
      this.effectivePanOnDrag();
      this.effectivePanOnScroll();
      this.panOnScrollMode();
      this.panOnScrollSpeed();
      this.zoomOnScroll();
      this.zoomOnPinch();
      this.zoomOnDoubleClick();
      this.store.zoomActivationKeyActive();
      this.store.panActivationKeyActive();
      this.preventScrolling();
      this.noPanClassName();
      this.noWheelClassName();
      this.paneDragThreshold();
      // userSelectionActive is consumed inside updatePanZoomOptions(); read it
      // here explicitly — the method body short-circuits while panZoomInstance
      // is null on first run, so the inner read never registers a dependency.
      this.store.userSelectionActive();
      this.store.connectionInProgress();
      this.updatePanZoomOptions();
    });

    // Wire store change callbacks to outputs
    this.store.onNodesChange = (changes: NodeChangeset<NodeType>) => {
      this.armFrozenFlowCheck(changes);
      this.nodesChange.emit(changes);
    };

    this.store.onEdgesChange = (changes: EdgeChangeset<EdgeType>) => {
      this.edgesChange.emit(changes);
    };

    // Wire connection callbacks
    this.store.onConnect = (connection: Connection) => {
      this.connect.emit(connection);
    };
    this.store.onConnectStart = (event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
      this.connectStart.emit({ event, params });
    };
    this.store.onConnectEnd = (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
      this.connectEnd.emit({ event, connectionState });
    };
    this.store.onClickConnectStart = (event: MouseEvent, params: OnConnectStartParams) => {
      this.clickConnectStart.emit({ event, params });
    };
    this.store.onClickConnectEnd = (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
      this.clickConnectEnd.emit({ event: event as MouseEvent, connectionState });
    };

    // Wire node drag callbacks so XYDrag can fire them for multi-node dragging
    this.store.onNodeDragStart = (event: MouseEvent, node: NodeType, nodes: NodeType[]) => {
      this.nodeDragStart.emit({ event, node, nodes });
    };
    this.store.onNodeDrag = (event: MouseEvent, node: NodeType, nodes: NodeType[]) => {
      this.nodeDrag.emit({ event, node, nodes });
    };
    this.store.onNodeDragStop = (event: MouseEvent, node: NodeType, nodes: NodeType[]) => {
      this.nodeDragStop.emit({ event, node, nodes });
    };
    this.store.onSelectionDragStart = (event: MouseEvent, nodes: NodeType[]) => {
      this.selectionDragStart.emit({ event, nodes });
    };
    this.store.onSelectionDrag = (event: MouseEvent, nodes: NodeType[]) => {
      this.selectionDrag.emit({ event, nodes });
    };
    this.store.onSelectionDragStop = (event: MouseEvent, nodes: NodeType[]) => {
      this.selectionDragStop.emit({ event, nodes });
    };

    // All deletion (keyboard, Controls, service, agent) → outputs.
    this.store.onNodesDelete = (nodes: NodeType[]) => this.nodesDelete.emit(nodes);
    this.store.onEdgesDelete = (edges: EdgeType[]) => this.edgesDelete.emit(edges);
    this.store.onDelete = (params: { nodes: NodeType[]; edges: EdgeType[] }) => this.deleteEvent.emit(params);

    // Remember the handlers this component installed so detachFlow() on destroy
    // only clears slots that still hold them (a sibling or newer <ng-flow> sharing
    // the store keeps its own).
    for (const k of FlowStore.FLOW_CALLBACKS) {
      if (k !== 'onBeforeDelete') this.installedCallbacks[k] = this.store[k];
    }
  }

  ngOnInit(): void {
    // Bridge store errors to the (error) output. Preserve the default handler
    // (ngDevWarn) so unbound consumers still see console warnings in dev mode.
    const previousOnError = this.store.onError();
    const onErrorWrapper = (id: string, message: string) => {
      previousOnError?.(id, message);
      this.error.emit({ id, message });
    };
    this.store.onError.set(onErrorWrapper);
    // Restore the previous handler on destroy so a shared store's onError chain
    // doesn't grow a layer (targeting a destroyed component) on every remount.
    this.destroyRef.onDestroy(() => {
      if (this.store.onError() === onErrorWrapper) this.store.onError.set(previousOnError);
    });

    // Queue fit view if requested. The store consumes the flag once nodes are
    // measured (setNodes / updateNodeInternals). With zero nodes it stays
    // queued: the default viewport is kept, and the first non-empty measured
    // setNodes still gets the initial fit.
    if (this.fitView()) {
      this.store.fitViewQueued.set(true);
      this.store.fitViewOptions.set(this.fitViewOptions());
    }
  }

  ngAfterViewInit(): void {
    const containerEl = this.containerRef()?.nativeElement;
    if (!containerEl) return;

    this.ownDomNode = containerEl;
    this.store.domNode.set(containerEl);

    // Seed container dimensions synchronously BEFORE initPanZoom drains any
    // queued init fitView. The ResizeObserver below only delivers dimensions
    // asynchronously (next frame), so without this seed the first fitView runs
    // against width/height 0 — getViewportForBounds then returns zoom 0, which
    // clamps to minZoom and emits NaN transforms through the animated
    // interpolateZoom. Mirrors React's useResizeHandler, including the non-zero
    // fallback so a zero-sized container never yields a degenerate fit.
    const initialSize = getDimensions(containerEl);
    this.store.width.set(initialSize.width || 500);
    this.store.height.set(initialSize.height || 500);

    // Set up ResizeObserver for container dimensions
    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        this.store.width.set(width);
        this.store.height.set(height);
      }
    });
    this.resizeObserver.observe(containerEl);

    // Initialize XYPanZoom
    this.initPanZoom(containerEl);

    // Initialize box selection listener (must be after panZoom so capture fires first)
    this.paneRef()?.initSelectionListener();

    // Emit init event
    this.init.emit(this.service);
  }

  /** Store callback slots this component installed (identity-checked on detach). */
  private readonly installedCallbacks: Record<string, unknown> = {};
  private ownDomNode: HTMLDivElement | null = null;

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.panZoomInstance?.destroy();
    // detachFlow() runs for both branches (fresh-store and provider-reuse): the
    // XYPanZoom instance, DOM node, size and output callbacks all belong to this
    // component, so whatever store is in use must no longer reference them.
    // Graph state (nodes/edges/etc.) is reset only when this component owns the
    // store (fresh branch) — that is handled via the factory's DestroyRef
    // callback above. An enclosing provider's store keeps its graph state across
    // inner <ng-flow> unmounts.
    this.store.detachFlow({
      domNode: this.ownDomNode,
      callbacks: this.installedCallbacks,
    });
  }

  onPanePointerDown(): void {
    // A new gesture starts: drop swallow flags whose click never arrived, so
    // they can't eat this gesture's click.
    this.connectionEndedOnPane = false;
    this.store.selectionInProgress.set(false);
  }

  /**
   * `<ng-content/>` is projected as a SIBLING of `.xy-flow__pane` (see the
   * template), so a pointer crossing from the canvas onto a projected minimap
   * or panel fires a real `mouseleave` on the pane — indistinguishable from
   * leaving onto unrelated page chrome. Mid-gesture that is a lie: the gesture
   * is still tracking the pointer. Consumers using `paneMouseLeave` to tear
   * down hover chrome would tear down chrome that owns the live gesture.
   *
   * So while a gesture is active the leave is latched, not emitted, and:
   *  - if the pointer returns first, the latch is dropped and the paired enter
   *    is swallowed too (the consumer never learned the pointer left, so an
   *    enter would be an unpaired duplicate);
   *  - if the gesture ends with the pointer still outside, the latched leave is
   *    delivered then, preserving the enter/leave pairing.
   */
  private latchedPaneLeave: MouseEvent | null = null;

  onPaneMouseEnter(event: MouseEvent): void {
    if (this.latchedPaneLeave) {
      this.latchedPaneLeave = null;
      return;
    }
    this.paneMouseEnter.emit(event);
  }

  onPaneMouseLeave(event: MouseEvent): void {
    if (this.store.gestureActive()) {
      this.latchedPaneLeave = event;
      return;
    }
    this.paneMouseLeave.emit(event);
  }

  /**
   * Undo native scroll on the flow wrapper. Focusing a node outside the current
   * viewport — Tab navigation, or a programmatic `focus()` without
   * `preventScroll` — makes the browser scroll this container to reveal the
   * node, which shifts the whole pane (Panels, Controls, MiniMap) out of view.
   * The viewport is panned via CSS transform, so any real scroll here is
   * unwanted. Mirrors React Flow's `wrapperOnScroll` guard.
   */
  onWrapperScroll(event: Event): void {
    (event.target as HTMLElement).scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }

  /** Set when a connection drag is released over the empty pane; the synthesised click consumes it. */
  private connectionEndedOnPane = false;

  onPanePointerUp(event: PointerEvent): void {
    // The pane's pointerup bubbles before XYHandle's document listener ends the connection,
    // so the connection is still in progress here. Only a mouse release is followed by a
    // synthesised click; a moved touch/pen gesture fires none, and the flag would otherwise
    // swallow the next genuine tap (same reasoning as pane.component.ts finishSelection).
    // The click-to-connect preview also reports inProgress; its cancelling click must not be eaten.
    if (event.pointerType === 'mouse' && event.target === event.currentTarget && this.store.connectionDragInProgress()) {
      this.connectionEndedOnPane = true;
    }
  }

  onPaneClick(event: MouseEvent): void {
    // Upstream Pane onClick order: the click that ends a marquee, the click after a
    // connection drag dropped on the pane, and any click while a connection drag is in
    // progress are swallowed — they must not cancel a pending click-to-connect or reset
    // the selection. The click-to-connect preview also reports inProgress, so only a
    // connection *drag* counts. No distance check follows: as in upstream, d3-zoom's
    // clickDistance(paneDragThreshold) already suppresses the click after a real pan.
    if (this.store.selectionInProgress() || this.connectionEndedOnPane || this.store.connectionDragInProgress()) {
      this.store.selectionInProgress.set(false);
      this.connectionEndedOnPane = false;
      return;
    }

    // Don't deselect when clicking on nodes, edges, handles, or selection box (event bubbles up)
    const target = event.target as HTMLElement;
    if (target.closest('.xy-flow__node') || target.closest('.xy-flow__edge') ||
        target.closest('.xy-flow__handle') || target.closest('.xy-flow__selection')) {
      return;
    }

    // A genuine empty-canvas click cancels a pending click-to-connect (and its
    // preview line) and reports it. Placed after the handle/node/edge guard so the
    // first click that ARMS a handle — which also bubbles here — doesn't cancel it.
    if (this.store.connectionClickStartHandle()) {
      const connectionState = this.store.getFinalClickConnectionState();
      this.store.onClickConnectEnd?.(event, connectionState);
      this.store.connectionClickStartHandle.set(null);
    }

    if (this.store.nodesSelectionActive()) {
      this.store.nodesSelectionActive.set(false);
      return;
    }

    this.store.resetSelectedElements();
    this.paneClick.emit(event);
  }

  /**
   * Native `contextmenu` on the pane. Always suppresses the browser menu. Emits only when the
   * target is the `.xy-flow__pane` element itself, as React's `Pane` `invokeHandler` does: a
   * right-click on a node, edge or the selection box bubbles here but is theirs alone. When
   * right-drag panning is enabled (`panOnDrag` includes 2), XYPanZoom emits `(paneContextMenu)`
   * itself on a right-click that did not drag, so this handler must not emit a second time.
   * Mirrors React's `Pane.onContextMenu`.
   */
  onPaneContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (event.target !== event.currentTarget) return;
    const panOnDrag = this.effectivePanOnDrag();
    if (Array.isArray(panOnDrag) && panOnDrag.includes(2)) {
      return;
    }
    this.emitPaneContextMenu(event);
  }

  private emitPaneContextMenu(event: MouseEvent): void {
    // Right-click also cancels a pending click-to-connect.
    if (this.store.connectionClickStartHandle()) {
      this.store.connectionClickStartHandle.set(null);
    }
    this.paneContextMenu.emit(event);
  }

  private initPanZoom(domNode: HTMLDivElement): void {
    const paneElement = domNode.querySelector('.xy-flow__pane') as Element;
    if (!paneElement) return;

    const initialViewport = this.viewportModel() ?? this.defaultViewport();

    const panZoom = XYPanZoom({
      domNode: paneElement,
      minZoom: this.minZoom(),
      maxZoom: this.maxZoom(),
      viewport: initialViewport,
      translateExtent: this.translateExtent(),
      onDraggingChange: (dragging: boolean) => {
        this.store.paneDragging.set(dragging);
      },
      onPanZoomStart: (event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
        this.moveStart.emit({ event, viewport });
      },
      onPanZoom: (event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
        const transform: Transform = [viewport.x, viewport.y, viewport.zoom];
        // Transform-only write: every transform consumer (viewport CSS
        // transform, minimap mask, culling, connection line) reads
        // this.transform() directly — bumping version here would dirty all
        // node/edge templates O(N+E) per pan frame for nothing.
        this.store.transform.set(transform);
        this.move.emit({ event, viewport });
        this.viewportChange.emit(viewport);
      },
      onPanZoomEnd: (event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
        this.moveEnd.emit({ event, viewport });
      },
    });

    this.panZoomInstance = panZoom;

    // Set the initial transform and attach the d3 zoom handlers (via update)
    // BEFORE draining any queued fitView. setPanZoom() drains the queue
    // synchronously; if the handlers aren't attached yet, a fit applied during
    // the drain lands in d3 but never propagates to store.transform, and the
    // post-drain transform write below would clobber it anyway.
    this.store.transform.set([initialViewport.x, initialViewport.y, initialViewport.zoom]);
    this.updatePanZoomOptions();

    // Drain a queued initial fitView last; resolveFitView() writes the fitted
    // transform back into the store.
    this.store.setPanZoom(panZoom);
  }

  private updatePanZoomOptions(): void {
    this.panZoomInstance?.update({
      panOnDrag: this.effectivePanOnDrag(),
      panOnScroll: this.effectivePanOnScroll(),
      panOnScrollMode: this.panOnScrollMode(),
      panOnScrollSpeed: this.panOnScrollSpeed(),
      zoomOnScroll: this.zoomOnScroll(),
      zoomOnPinch: this.zoomOnPinch(),
      zoomOnDoubleClick: this.zoomOnDoubleClick(),
      zoomActivationKeyPressed: this.store.zoomActivationKeyActive(),
      panActivationKeyPressed: this.store.panActivationKeyActive(),
      preventScrolling: this.preventScrolling(),
      noPanClassName: this.noPanClassName(),
      noWheelClassName: this.noWheelClassName(),
      userSelectionActive: this.store.userSelectionActive(),
      connectionInProgress: this.store.connectionInProgress(),
      onPaneContextMenu: (event: MouseEvent) => this.emitPaneContextMenu(event),
      lib: 'ng',
      onTransformChange: (transform: Transform) => {
        this.store.transform.set(transform);
      },
      paneDragThreshold: this.paneDragThreshold(),
    });
  }
}
