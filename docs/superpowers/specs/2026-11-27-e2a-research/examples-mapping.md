# E2: React example to Angular port mapping

Source: `examples/react/src/examples/<Name>/` (I read every file). Target: `examples/angular/src/app/examples/<kebab>/`.
I checked angflow APIs against `packages/angular/src/lib/{public-api.ts, services/ng-flow.service.ts, services/flow-store.service.ts, container/ng-flow/ng-flow.component.ts, types/general.ts}` and both READMEs.
**None of the 23 examples contain React Pro content.** No `proOptions` and no Pro components appear anywhere.

---

## Cross-cutting facts (verified, these drive most porting notes)

| React | angflow | Verified at |
|---|---|---|
| `useReactFlow()` | `inject(NgFlowService)` from a component **inside** `<ng-flow>` or `<ng-flow-provider>`. The host component that *renders* `<ng-flow>` cannot inject it. It uses `viewChild(NgFlowComponent)?.service`, the `(init)` output (emits `NgFlowService`), or `providers: [FlowStore, NgFlowService]` on itself. That last one is the ReactFlowProvider equivalent: `<ng-flow>` reuses an ancestor `FlowStore` via `skipSelf`. | ng-flow.component.ts providers |
| `ReactFlowProvider` | `<ng-flow-provider>` (`NgFlowProviderComponent`, `providers: [FlowStore, NgFlowService]`). If an inner `<ng-flow>` unmounts, the graph state is not reset. **No existing Angular example uses it yet.** | components/ng-flow-provider |
| `useNodesState`/`useEdgesState` | `[nodes]`/`[edges]` + `(nodesChange)="nodes = $event.applyTo(nodes)"` (a `NodeChangeset`) | README "Changes" |
| `useNodes`/`useEdges`/`useViewport` | `flow.nodes` / `flow.edges` / `flow.viewport` (signals), and `selectViewport()` | service |
| `useConnection` | `flow.connection` signal (`ConnectionState`) | service |
| `useNodesInitialized(opts)` | `flow.nodesInitialized` signal / `selectNodesInitialized({ includeHiddenNodes? })`. Hidden nodes are ignored by default, which matches React. | service:1266 |
| `useNodeConnections({handleType, handleId, onConnect, onDisconnect})` | `selectNodeConnections({ nodeId, type, handleId })`. **`nodeId` is required** (read it from `injectNgFlowNode().id()` or `inject(NODE_ID)`). It has no `onConnect`/`onDisconnect` callbacks; see gaps. | service:1159 |
| `useNodesData(ids)` | `selectNodesData(ids)`. The **id list is fixed when you call it** (it is not a signal). | service:1140 |
| `useUpdateNodeInternals()` | `flow.updateNodeInternals(id \| ids)`. It runs **synchronously**, while React defers it with `requestAnimationFrame`. | service:1284 vs react hooks/useUpdateNodeInternals.ts |
| `useKeyPress(keys)` | `flow.selectKeyPressed(keys)`. It needs an `NgFlowService` in scope. `KeyPressTracker` (utils/key-press.ts) is **not exported**. | service:1332 |
| `useOnSelectionChange({onChange})` | `(selectionChange)` output (one host handler, keyed on id-set, skips the initial empty selection), or `selectSelectedElements()` signal + `effect` | ng-flow.component.ts:~800 |
| `experimental_useOnNodesChangeMiddleware(fn)` | `flow.onNodesChangeMiddleware(id: string, fn)` returns an unregister function. Wire it to `DestroyRef.onDestroy`. Edges have the same API. | service:1461, store:746 |
| `useReactFlowStoreApi()` / `useNodesStore(sel)` / `useOptionsStore(sel)` | `inject(FlowStore)` (exported class) inside a flow subtree: `store.nodeLookup` (plain Map), `store.version()` signal (bumped on every lookup change), `store.nodes()`, `store.setNodes()`, and the public field `store.onNodesChange`. `injectFlowStore` is not in public-api, but `inject(FlowStore)` works. | public-api.ts |
| `ViewportPortal`, `Panel`, `Background`, `Controls`, `MiniMap` | `ng-flow-viewport-portal`, `ng-flow-panel`, `ng-flow-background` (`variant="dots"\|"lines"`), `ng-flow-controls`, `ng-flow-minimap` (`[pannable]` `[zoomable]` are plain boolean inputs, so write `[pannable]="true"`) | public-api |
| `BaseEdge`, `EdgeText`, `getBezierPath`, `getSmoothStepPath`, `MarkerType` | `ng-flow-base-edge`, `g[ngFlowEdgeText]`, and the path utilities re-exported from `@angflow/angular` | public-api |
| `onX` props | Same-named outputs without the `on` prefix: `(nodeClick)`, `(nodeDrag*)`, `(selectionDrag*)`, `(edgeClick/DoubleClick/MouseEnter/Move/Leave)`, `(paneClick)`, `(connect)`, `(init)`, `(delete)`, `(selectionChange)`. Drag payload is `{event,node,nodes}` and click payload is `{event,node}`. | ng-flow.component.ts:606-743 |

### Important behavioural differences found while verifying

1. **`NgFlowService.setNodes` / `setEdges` do not emit `(nodesChange)`/`(edgesChange)` and skip middleware.** They call `store.setNodes` directly (service:263, store:482), even though the JSDoc says "Triggers (nodesChange)". In React 1.0, `setNodes` from `useReactFlow` is queued (BatchProvider). It is diffed into add/replace/remove changes, run through middleware, and emitted to `onNodesChange`. Consequence: in **controlled** mode, `flow.setNodes(...)` leaves the host's `nodes` field stale, and the next `applyTo(this.nodes)` reverts it. What to use instead in controlled ports:
   - reassign the host array directly, or
   - use the emitting APIs: `updateNode`, `updateNodeData`, `addNodes`, `addEdges`, `deleteElements`, `setSelection`.

   In **uncontrolled** mode (`defaultNodes`), `flow.setNodes` is fine.
2. **`setNodes`/`setEdges` accept an array only, not an updater function.** Write `flow.setNodes(flow.getNodes().map(...))`.
3. **`defaultEdgeOptions` is a no-op.** The input is copied into `store.defaultEdgeOptions` and read nowhere else: not merged into rendered edges, not into `(connect)` params, not into markers. I grepped the whole `packages/angular/src/lib`. React merges it in EdgeWrapper, in Handle onConnect, and in MarkerDefinitions. (The existing `easy-connect` example binds it as well.)
4. **`defaultMarkerColor` is a no-op.** It is declared at ng-flow.component.ts:534 and never read. Angflow's marker `<defs>` (edge-renderer.component.ts:147-170) do not use system's `createMarkerIds`. The renderer:
   - hardcodes `markerUnits="strokeWidth"` and `orient="auto-start-reverse"`;
   - ignores `strokeWidth`;
   - uses the same polyline for `arrow` and `arrowclosed`;
   - falls back to `currentColor`, where React uses `'none'` / `defaultMarkerColor`.
5. **Uncontrolled connect does not add an edge.** React (Handle `onConnectExtended`) runs `setEdges(addEdge(...))` when `hasDefaultEdges` is set. Angflow sets `store.hasDefaultEdges` and never reads it, and `store.onConnect` only emits `(connect)`. So with `defaultEdges` and no `(connect)` handler, dragging a connection does nothing.
6. **The store always applies changes before emitting, in controlled mode too** (store:742-863). React applies them internally only when `hasDefaultNodes`. In controlled React, the user's `onNodesChange` is the only way state moves. Ports that rely on "host ignores changes, so nothing moves" (BrokenNodes) behave differently.
7. **`fitView()` runs immediately against the current lookup.** React's `useReactFlow().fitView` queues until nodes are measured. `fitView()` right after `setNodes`/`addNodes` fits stale or unmeasured geometry. Workaround: `afterNextRender`, `requestAnimationFrame`, or an effect on `nodesInitialized`.
8. **Edge `label` is `string` only** (types/edges.ts). React accepts a ReactNode, such as `<tspan>`s.
9. **`ng-flow-base-edge` has no `id` or `pathLength` inputs.** React's `BaseEdge` sets `id` on the path, which `<textPath href="#id">` uses, and accepts `pathLength`.
10. **`selectSelectedElements()` re-fires on every `nodes()` change.** That includes each drag frame, because `selectedNodes` is a plain `filter` computed. React's `useOnSelectionChange` fires only when the selection changes.

---

## Per-example mapping

### 1. Basic → `basic` (size **M**)
- **Demonstrates:** an uncontrolled flow (`defaultNodes`/`defaultEdges`) with an imperative-API button panel and drag/selection-drag/click logging. Also exercises: `fitViewOptions.padding` with mixed units, `selectNodesOnDrag={false}`, `elevateEdgesOnSelect`, `elevateNodesOnSelect={false}`, `autoPanOnSelection`, `nodeDragThreshold={0}`, min/max zoom, and hiding the flow via `style.display:none` and showing it again.
- **APIs → angflow:**
  - `defaultNodes`/`defaultEdges` → `[defaultNodes]`/`[defaultEdges]`
  - `onNodesChange={console.log}` → `(nodesChange)`
  - `onNodeClick`/`onNodeDrag*` → `(nodeClick)`/`(nodeDragStart|nodeDrag|nodeDragStop)`
  - `onSelectionDrag*` → `(selectionDragStart|selectionDrag|selectionDragStop)`
  - all boolean and zoom props exist as inputs; `fitView`+`fitViewOptions` exist (system `Padding` supports `{top:'100px',…}`)
  - `className` → host `class`; `style` → `[style.display]`
  - `Background(Dots)`/`MiniMap`/`Controls`/`Panel` → plugin components
  - `useReactFlow` → `addNodes`, `setNodes`, `getNodes`, `setEdges`, `getEdges`, `deleteElements`, `updateNodeData`, `toObject`, `setViewport`, `fitView` all exist on `NgFlowService`
  - `ReactFlowProvider` → `providers:[FlowStore, NgFlowService]` on the example component, or `viewChild(NgFlowComponent).service`
- **MISSING:** `setNodes(updater)` (write `flow.setNodes(flow.getNodes().map(...))`). `fitView()` straight after `setNodes`/`addNodes` is not queued (difference 7). Uncontrolled connect does not add edges (difference 5), so connecting in this example does nothing unless you add a `(connect)` handler.
- **Notes:** this is uncontrolled, so `flow.setNodes` is safe. Put the "Hide/Show Flow" button outside `<ng-flow>` and bind `[style.display]` on `<ng-flow>`. This exercises the ResizeObserver path.

### 2. BrokenNodes → `broken-nodes` (size **S**)
- **Demonstrates:** a controlled `nodes`/`edges` setup whose `onNodesChange`/`onEdgesChange` are no-ops. Positions only advance through `onNodeDrag` → `setNodes` (copying `node.position`). It logs "received NaN" if a drag position is NaN. This is a regression repro for NaN or broken positions when the user ignores changes.
- **APIs:** `[nodes]`, `[edges]`, `(nodesChange)` (no-op), `(edgesChange)` (no-op), `(connect)` + `addEdge`, `(nodeDrag)`. Node/edge `ariaLabel` is supported (system types).
- **MISSING:** nothing at the API level. **Semantics differ** (difference 6): angflow moves the node internally even with a no-op handler. The host's `nodeDrag` reassignment then pushes a new array into `[nodes]` → `store.setNodes` (`measured` is preserved by `adoptUserNodes`). The port still shows that there are no NaN positions and no jumps, but it cannot reproduce React's "only onNodeDrag moves nodes" model.
- **Notes:** keep `onNodesChange(){}` literally empty, to mirror React. Mention the divergence in the card description.

### 3. ControlledUncontrolled → `controlled-uncontrolled` (size **S/M**)
- **Demonstrates:** an intentionally mixed setup that binds **both** `nodes`/`edges` (from `useNodesState`) and `defaultNodes`/`defaultEdges`. It then drives it through the instance: `setNodes(updater)` (random positions), `setEdges(updater)` (red stroke), `setViewport`, `toObject`. `defaultEdgeOptions={animated:true}`, `Background(Lines)`.
- **APIs:** all exist. Angflow documents that `[nodes]` overrides `defaultNodes`.
- **MISSING:**
  - `setNodes`/`setEdges` updater form.
  - Controlled `flow.setNodes`/`setEdges` do not emit (difference 1). The host arrays go stale, so after "change pos" the next drag reverts the other nodes. Workaround: move nodes with `updateNode(id, {position})` per node (emits position changes), style edges with `updateEdge(id, {style})`, or reassign the host arrays.
  - `defaultEdgeOptions.animated` is a no-op (difference 3), so edges will not animate.
- **Notes:** this example is a useful regression page for difference 1. Port it faithfully, with `flow.setNodes`, and document the expected angflow behaviour. Alternatively, fix the library first (see API gaps).

### 4. DefaultNodes → `default-nodes` (size **S**)
- **Demonstrates:** a purely uncontrolled flow (`defaultNodes`/`defaultEdges`, including `output` type) with instance `setNodes`/`setEdges` updaters, `setViewport`, `toObject`, `defaultEdgeOptions={animated:true}`, `Background(Lines)`, and `Panel`.
- **APIs:** all exist, as in Basic.
- **MISSING:** the updater form (use `getNodes().map`). `defaultEdgeOptions` no-op (difference 3). Uncontrolled connect does not add edges (difference 5).
- **Notes:** this is the simplest port. Use the `providers:[FlowStore, NgFlowService]` pattern on the host component in place of `ReactFlowProvider`.

### 5. DevTools → `devtools` (size **M**)
- **Demonstrates:** an in-flow DevTools panel with two toggles:
  - **Change Logger** wraps the host's `onNodesChange` by swapping `optionsStore.onNodesChange` and lists the last 20 `NodeChange`s.
  - **Node Inspector** uses `ViewportPortal` + `useNodes` to render id, type, position, dimensions and data under each node.

  Upstream style.css is included.
- **APIs → angflow:**
  - `useNodes` → `flow.nodes()`, with `node.measured` on user nodes
  - `ViewportPortal` → `ng-flow-viewport-portal`
  - `Panel` → `ng-flow-panel`
  - `useOptionsStore(s=>s.onNodesChange)` + `useReactFlowStoreApi().optionsStore.setState` → either:
    - **(a, recommended)** `flow.onNodesChangeMiddleware('devtools-change-logger', c => { log(c); return c; })`, unregistered via `DestroyRef`, or
    - **(b, literal port)** `const store = inject(FlowStore); const orig = store.onNodesChange; store.onNodesChange = cs => { orig?.(cs); log(cs.toArray()); }`, restored on destroy.
- **MISSING:** no public "options store" API. Option (b) relies on the public-but-internal `FlowStore.onNodesChange` field. Neither (a) nor (b) sees `flow.setNodes` calls (difference 1), but React's logger does. Change types are a superset in angflow (`'data'` and `'update'` exist too). Extend `ChangeInfo` to show them.
- **Notes:** split into child components inside `<ng-flow>` in the same file: `DevToolsComponent`, `ChangeLoggerComponent`, `NodeInspectorComponent`. Rename CSS `.react-flow__devtools*` → `.ng-flow__devtools*`, or keep the names and scope them with component styles. Use `@for (node of flow.nodes(); track node.id)`.

### 6. Edges → `edges` (size **L**)
- **Demonstrates:**
  - All built-in edge types with labels: bezier, smoothstep, simplebezier, step, straight.
  - A label-only edge (`stroke:none`), and animated + styled edges.
  - Label bg styling (`labelBgPadding`/`labelBgBorderRadius`/`labelBgStyle`).
  - Three custom edges:
    - `textPath` along the path;
    - `EdgeText` with bg and click;
    - smoothstep with `pathLength=100` and a dash-draw CSS animation.
  - A **JSX `<tspan>` label**.
  - Rich markers (`markerUnits`, `orient`, `strokeWidth`, `markerStart`).
  - **Marker color precedence tests:** explicit, `undefined`, `null` (meant to use the `--xy-edge-stroke` CSS var), and implicit (meant to use `defaultMarkerColor='purple'`).
  - `defaultEdgeOptions.markerEnd` (red arrow).
  - CSS variables `--xy-edge-stroke(-width)`, `snapToGrid`, all edge mouse events, and `onDelete`.
- **APIs → angflow:**
  - `edgeTypes` → `[edgeTypes]` with standalone edge components that receive `sourceX`… inputs
  - `BaseEdge`/`EdgeText` → `ng-flow-base-edge` / `g[ngFlowEdgeText]` (host `(click)` works)
  - `getBezierPath`/`getSmoothStepPath` exist
  - `onEdgeClick`/`DoubleClick`/`MouseEnter`/`MouseMove`/`MouseLeave` → outputs exist
  - `onDelete` → `(delete)`
  - `snapToGrid` exists
  - `MarkerType` is re-exported
- **MISSING:**
  - (a) **ReactNode edge label (`<tspan>`)**: label is `string` only (difference 8). Use a custom edge type that renders the tspans.
  - (b) **`BaseEdge` `id` and `pathLength` inputs** (difference 9). CustomEdge1 and CustomEdge3 must render their own `<path [attr.id]>` / `[attr.pathLength]`.
  - (c) **`defaultMarkerColor`** no-op (difference 4).
  - (d) **`defaultEdgeOptions.markerEnd`** no-op (difference 3).
  - (e) **Marker `markerUnits` / `orient` / `strokeWidth` ignored**, `arrow` and `arrowclosed` drawn identically, and `null`/`undefined` color semantics differ (difference 4).

  The marker-color edges (e4-11…e4-14) are the whole point of the later part of this example, so they will render "wrong" until the marker renderer is ported to `createMarkerIds` + React `MarkerSymbols` parity.
- **Notes:** the `<style>` block becomes component `styles` targeting `.ng-flow`/`.xy-flow` with the CSS vars (needs `ViewEncapsulation.None` or `:host ::ng-deep`). The CustomEdge3.css keyframes must be global or `::ng-deep`, because the class is applied to the library-rendered path. This is the largest port, and the best one to land after the marker work.

### 7. Empty → `empty` (size **S**)
- **Demonstrates:** an initially empty controlled flow, an "add node" button at a random window position, `onInit` logging the instance, `onlyRenderVisibleElements={false}`, Controls and Background(Lines).
- **APIs:** `(init)` (emits `NgFlowService`), `(nodeClick)`, `(nodeDragStop)`, `(connect)`+`addEdge`, `[onlyRenderVisibleElements]`. All exist.
- **MISSING:** none.
- **Notes:** a plain absolutely-positioned button inside `<ng-flow>` (projected content) works, as in update-node.

### 8. Middlewares → `middlewares` (size **M**)
- **Demonstrates:** the `experimental_useOnNodesChangeMiddleware` hook. There are two `RestrictExtent` checkbox components (X in [0,500], Y in [-100,500]). Each registers a middleware that clamps `position` changes and `add`/`replace` items. It also contains the SetNodesBatching buttons (queue 4 `setNodes` calls, queue 6 `updateNode` calls). Its data comes from `CancelConnection/data`, which equals Basic's 4 nodes.
- **APIs → angflow:** `flow.onNodesChangeMiddleware(id, fn)` (the store runs all middlewares in Map order before apply/emit). `updateNode(id, updater)` exists and emits.
- **MISSING:**
  - **Middleware does not see `setNodes`.** Neither `flow.setNodes` nor host `[nodes]` reassignment goes through `triggerNodeChanges` (difference 1). So "queue multiple setNodes" + Restrict X will not clamp node `a` at x+2000 in angflow, while React clamps it via the diffed `add`/`replace` changes.
  - No functional `setNodes` queue. React's four calls compose through updaters, which is why the existing `set-nodes-batching` port simulates them with host reassignments.
  - The middleware API needs a string id (React uses an internal Symbol). That is cosmetic: use `crypto.randomUUID()` or a label.
- **Notes:**
  - Implement `RestrictExtentComponent` as a child of `<ng-flow>` (inside `<ng-flow-panel>`) that injects `NgFlowService`. It holds `enabled = signal(false)` and registers once in its constructor, with the fn reading `enabled()` (untracked, fine).
  - Unregister via `inject(DestroyRef).onDestroy(unregister)`.
  - Mutating `change.position` in place is OK; it is what React does too.
  - The batching buttons overlap the existing `set-nodes-batching` example. Keep them for parity, but they are mainly there to show the setNodes/middleware gap.

### 9. NodeSelectionBug → `node-selection-bug` (size **S**)
- **Demonstrates:** a bug repro. First rectangle-select node 0, then click a button (outside `<ReactFlow>`) that deselects everything and appends two nodes with `selected: true`. It checks that the NodesSelection rectangle and the selected state follow the new preselected nodes (stale `nodesSelectionActive` / selection-box bounds).
- **APIs:** controlled `[nodes]` + `(nodesChange)`, `[fitView]`. Rectangle select needs Shift-drag (default `selectionKeyCode`). It exists.
- **MISSING:** none. Angflow's `store.setNodes` recomputes `nodesSelectionActive && hasSelectedNodes` (store:491), which is the code path under test.
- **Notes:** the button must be outside `<ng-flow>` but inside the card. The host reassigns `this.nodes = [...]`, which is the analog of React `setNodes`. A plain counter field replaces `useRef`.

### 10. NodeTypesObjectChange → `node-types-object-change` (size **S**)
- **Demonstrates:** swapping the whole `nodeTypes` object between `{a: NodeA}` and `{b: NodeB}`. React (dev) warns with error002 ("created a new nodeTypes object"). The node whose type is missing in the current map falls back to `default` and logs error003.
- **APIs:** `[nodeTypes]="nodeTypesObjects[nodeTypesId()]"`. Angflow re-resolves `getNodeComponent(node.type)` on every CD (node-renderer.component.ts:445), and `*ngComponentOutlet` swaps the component. A missing type falls back to `DefaultNodeComponent` and reports `onError('003', …)` once per type per renderer (deduped again globally by `ngDevWarn`).
- **MISSING:** **no error002 equivalent** (I grepped and found no `'002'` emit in angular src). That is defensible: Angular inputs are not recreated per render, and template object literals are pure-memoized, so the React footgun does not exist. Document this in the card description instead of adding a warning. Note that the error003 dedupe means toggling back and forth warns only once.
- **Notes:** different from the existing `node-type-change` example (which ports `NodeTypeChange`: it swaps `node.type`, not the map). Define the two maps as module consts so identity changes only on toggle.

### 11. Provider → `provider` (size **M**)
- **Demonstrates:** a `ReactFlowProvider` wrapping both a `Sidebar` (outside `<ReactFlow>`) and the flow. The sidebar reads `useNodes` (positions list) and `useViewport` (transform) and has a "select all nodes" button using `useReactFlow().setNodes`. Uses `connectionMode Loose`, `onInit`, and responsive CSS-module layout.
- **APIs → angflow:** `<ng-flow-provider>` containing `<app-provider-sidebar>` + `<ng-flow>`. The sidebar does `inject(NgFlowService)`: `flow.nodes()`, `flow.viewport()`. `[connectionMode]="ConnectionMode.Loose"` and `(init)` exist.
- **MISSING:** "select all" via `flow.setNodes(nodes.map(selected:true))` is the controlled-mode stale-host problem (difference 1). Use **`flow.setSelection({ nodeIds: flow.getNodes().map(n => n.id) })`** instead: it emits `select` changes through `(nodesChange)`, which gives the same user-visible behaviour. Updater `setNodes` is also missing.
- **Notes:** this is the first example to use `NgFlowProviderComponent`, which makes it valuable coverage. The CSS module becomes component styles (`.providerflow`, `.aside`, media query). Format numbers with `toFixed(2)` in the template or a `computed`.

### 12. Redux → `redux` (size **M**)
- **Demonstrates:** external state management. A `@reduxjs/toolkit` slice holds nodes, edges and selection. `onNodesChange`/`onEdgesChange` dispatch reducers that run `changeset.applyTo(state.nodes)`. `onSelectionChange` stores the selection. `attributionPosition="top-right"`. Overview-style data (input/output, styled node, animated, arrow and step edges).
- **APIs:** `[nodes]`/`[edges]` from the store signals, `(nodesChange)`/`(edgesChange)` with a `NodeChangeset`, `(selectionChange)`, `[attributionPosition]`, `[fitView]`. All exist.
- **MISSING:** none (react-redux has no place here).
- **Notes, Angular idiom with no new deps:**
  - Create an `@Injectable() class FlowStateStore` with private `signal`s for `nodes`, `edges`, `selectedNodes`, `selectedEdges`, exposed via `asReadonly()`.
  - Its "action" methods mirror the reducers: `onNodesChange(cs) { this._nodes.update(n => cs.applyTo(n)) }`, `onEdgesChange`, `setSelectedNodesAndEdges`, `setNodes`, `setEdges`.
  - Provide it in the example component's `providers` (scoped, so it is destroyed with the route). The template binds `[nodes]="state.nodes()"` and `(nodesChange)="state.onNodesChange($event)"`.
  - Name it to avoid confusion with the library's `FlowStore`, e.g. `ReduxLikeFlowState`.
  - Optional: an explicit `dispatch(action)` with a discriminated union, if the "reducer" shape should be visible. A plain-methods signal store is more idiomatic.

### 13. Switch → `switch` (size **S**)
- **Demonstrates:** swapping the whole controlled graph between flow A and flow B (different ids, `ariaLabel`s). It tests lookup and connection-lookup cleanup on full replacement, and logs drag events with `nodeDragThreshold={10}`.
- **APIs:** `[nodes]`/`[edges]` reassignment, drag outputs, `[nodeDragThreshold]`, `(nodeClick)`, `(connect)`. All exist.
- **MISSING:** none.
- **Notes:** buttons are absolute-positioned inside `<ng-flow>`. Reassign `this.nodes = NODES_A` (consts; consider fresh copies so drags do not mutate the consts, because the fast path mutates user node objects in place: store:820-829).

### 14. UseConnection → `use-connection` (size **S**)
- **Demonstrates:** `useConnection()` logging the connection state on every change during a connection drag. Includes Background and MiniMap.
- **APIs:** `flow.connection` signal. Read it from a child component inside `<ng-flow>`, or via `providers:[FlowStore,NgFlowService]` on the host, then `effect(() => console.log('connection', flow.connection()))`.
- **MISSING:** none.
- **Notes:** an on-screen readout (`inProgress`, `fromHandle`, `toHandle`, `isValid`) inside `<ng-flow-panel>` is more useful than console-only logging. Keep the console log for parity.

### 15. UseKeyPress → `use-key-press` (size **S**)
- **Demonstrates:** `useKeyPress(['Meta'])` **without any ReactFlow/provider**. It renders an empty `<div/>` and logs `{metaPressed}`.
- **APIs:** `flow.selectKeyPressed(['Meta'])` + `effect`.
- **MISSING:**
  - **No standalone key-press helper usable outside a flow context.** `selectKeyPressed` lives on `NgFlowService`, which needs a `FlowStore`, and `KeyPressTracker` is not exported. Workaround: `providers: [FlowStore, NgFlowService]` on the example component (no `<ng-flow>` rendered).
  - Minor: `selectKeyPressed` has its own matcher (service:1332-1390). It does not suppress keys inside inputs, does not do exact key-count matching, and does not clear on Meta keyup, unlike upstream `useKeyPress`/`KeyPressTracker`.
- **Notes:** render a visible "Meta pressed: true/false" readout in the card.

### 16. UseNodeConnections → `use-node-connections` (size **M**)
- **Demonstrates:** two custom node types (single-handle, and multi-handle with ids t1/t2/s1/s2). Each handle wrapper calls `useNodeConnections({handleType, handleId, onConnect, onDisconnect})` and logs the connection list on change plus the connect/disconnect callbacks. Uses `defaultEdgeOptions={animated:true}`, min/max zoom, MiniMap, Controls, Background.
- **APIs:**
  - `selectNodeConnections({ nodeId: injectNgFlowNode().id(), type, handleId })`
  - `ng-flow-handle` with `type`, `position`, `id` (alias), host `[style.top.px]`
  - `[nodeTypes]`
- **MISSING:**
  - **`onConnect`/`onDisconnect` callbacks of `useNodeConnections`.** Angflow's `ng-flow-handle` has only an `(onConnect)` output, emitting a `Connection` when a connection completes on that handle. It has **no onDisconnect anywhere** (grepped). Workaround: an `effect` that diffs the previous and current `selectNodeConnections` arrays by `edgeId` and logs added and removed entries.
  - `nodeId` must be passed explicitly. React infers it from context.
  - `defaultEdgeOptions` is a no-op (difference 3).
- **Notes:** create a small `CustomHandleComponent` used inside the node template. It needs `nodeId`, `type`, `handleId` inputs, wraps `<ng-flow-handle>`, and holds the effect. Check that a `ng-flow-handle` nested one level inside another component still gets `nodeId`. `HandleComponent.nodeId` is "Injected from parent NodeWrapperComponent". Verify how it resolves before building, or keep the handles directly in the node template and put the diffing effects on the node.

### 17. UseNodesData → `use-nodes-data` (size **M**)
- **Demonstrates:** a data-flow pipeline.
  - `TextNode` has two inputs. One uses local state + `updateNodeData`, to avoid a jumping caret; the other is bound straight to `data.text`.
  - `UppercaseNode` reads the source node's data through `useNodeConnections(target)` + `useNodesData(source)` and writes the uppercased text into its own data. Its target handle is connectable only when there are no connections.
  - `ResultNode` lists the texts of all incoming text/uppercase nodes.
- **APIs:** `updateNodeData`, `selectNodeConnections`, `selectNodesData`, `ng-flow-handle [isConnectable]`, `injectNgFlowNode`.
- **MISSING:** **`selectNodesData` with reactive or dynamic ids.** React's `useNodesData(connections.map(c => c.source))` re-subscribes when connections change. Angflow's id list is fixed when you call it. Workaround: `const sources = computed(() => conns().map(c => c.source)); const data = computed(() => { flow.nodes(); return sources().map(id => flow.getNode(id)).filter(Boolean) });` (`getNode` is not reactive on its own, so read `flow.nodes()` for tracking). Alternatively, recreate the `selectNodesData` signal inside a `computed`. Consider adding a `Signal<string[]>` overload (API gap).
- **Notes:** `UppercaseNode`'s `useEffect` → `effect(() => flow.updateNodeData(id, { text }))`. Writing to the store inside an effect is allowed in Angular 19+; guard against a no-op loop by comparing with the current text. In `TextNode`, use a local `signal` for the first input and `[value]="node.data().text"` for the second. The `isTextNode` guard moves to module scope.

### 18. UseNodesInit → `use-nodes-initialized` (size **S**)
- **Demonstrates:** `useNodesInitialized()` logging true/false as nodes mount, with node 4 `hidden` (ignored by default) and `addNode` via `useReactFlow().addNodes` (new unmeasured node → false → true). Uses `maxZoom={Infinity}`.
- **APIs:** `flow.nodesInitialized` / `selectNodesInitialized()`, `addNodes` (emits an `add` change, so it is controlled-safe), `ng-flow-panel`.
- **MISSING:** none.
- **Notes:** an on-screen readout plus `effect` logging. The host needs the service before `<ng-flow>` renders, so use `providers:[FlowStore,NgFlowService]` (or a child panel component).

### 19. UseOnSelectionChange → `use-on-selection-change` (size **S**)
- **Demonstrates:** two independent `useOnSelectionChange` subscribers (`SelectionLogger` components inside the flow). One can be unmounted with a toggle, and a toggle flips `elementsSelectable`. `CustomNode.tsx` in that folder is **unused** (a copy of UseUpdateNodeInternals' node), so do not port it.
- **APIs:** `SelectionLoggerComponent` inside `<ng-flow>` with `@if (secondLoggerActive())`, `inject(NgFlowService)`, `[elementsSelectable]`.
- **MISSING:** **no multi-subscriber `onSelectionChange` callback API** (React registers each handler in `onSelectionChangeHandlers`). Workaround inside each logger: `effect` on `flow.selectSelectedElements()`, keyed by the sorted id-set so it does not fire on every drag frame (difference 10), and skipping the initial empty selection, as the `(selectionChange)` output does. Possible library add: `selectSelectionChange()` returning an id-keyed signal, or an `onSelectionChange(fn)` registration that returns an unregister function.
- **Notes:** S size once the id-keyed equality is in place.

### 20. UseReactFlow → `use-react-flow` (size **M**)
- **Demonstrates:** most of the instance API in a controlled flow:
  - clicking the pane adds a node at `screenToFlowPosition`;
  - clicking a node awaits `setCenter(x,y,{zoom:1,duration:1200})`;
  - awaited `zoomIn` and `fitView` (default and linear `ease`), and `zoomOut({duration:0})`;
  - `addNodes`, reset nodes (`setNodes` from the instance), logging `getNodes`/`getEdges`;
  - `deleteElements` (selected and fixed), `setNodes`+`setEdges`+`fitView`, `updateNodeData`;
  - a one-time `addEdges` on mount (`useRef` guard);
  - `debug`, `maxZoom={Infinity}`.
- **APIs:** all exist on `NgFlowService` and resolve Promises (`setCenter`/`zoomIn`/`fitView` resolve booleans). `ViewportAnimationOptions.ease` exists. `[debug]`, `(paneClick)` and `(nodeClick)` exist.
- **MISSING:**
  - "reset nodes" uses the **instance** `setNodes` on a controlled flow, so the host array goes stale (difference 1). Reassign the host array instead, or keep it faithful and note it.
  - `fitView()` right after setNodes is not queued (difference 7).
  - The one-time `addEdges` on mount must run after the flow exists: use `(init)` or `afterNextRender`. It emits an `add` change, so it is controlled-safe.
- **Notes:** module-level `let id = 5` → a class field counter. `onPaneClick` gets a `MouseEvent`, so use `clientX`/`clientY`.

### 21. UseUpdateNodeInternals → `use-update-node-internals` (size **S**)
- **Demonstrates:** a custom node with an "add handle" button that increments the source handle count and calls `updateNodeInternals([id])` so edges can attach to the new handles. Clicking the pane adds a default node with Left/Right positions.
- **APIs:** `flow.updateNodeInternals(id)`, `@for` over `handleIds()` rendering `<ng-flow-handle [id]="'handle-'+i" [style.top.px]="10*i">`, `screenToFlowPosition`, `(paneClick)`.
- **MISSING:** **timing.** Angflow's `updateNodeInternals` measures synchronously. Called in the click handler right after `handleCount.update()`, it runs before Angular renders the new handle, so the new handle is not measured. React defers it with `requestAnimationFrame`. In the port, call it inside `afterNextRender(() => flow.updateNodeInternals(id), { injector })`, or `requestAnimationFrame`. Worth fixing in the library: defer like React. The node-renderer already uses `afterNextRender` for its own handle-layout key changes.
- **Notes:** small port, and it makes a good regression check for the timing difference.

### 22. MeasurementRace → `measurement-race` (size **M**)
- **Demonstrates:** a regression harness for the React StoreUpdater race. A controlled flow loads nodes. When node `a` gets `handleBounds`, a nodes-store subscription re-adopts **stale** user-node clones (`optionsStore.getState().setNodes`) before dimension changes are delivered. It asserts that measurement recovers (`N measured, N ready`), that the edge renders, and then exercises "Reset measurements" (strip `measured`) and "Toggle hidden". Status labels use `data-testid` `measurement-races` and `measurement-status`.
- **APIs → angflow:**
  - `useNodesStore(sel)` → `inject(FlowStore)` + `computed(() => { store.version(); const ns = [...store.nodeLookup.values()]; … })`
  - `useReactFlowStoreApi().nodesStore.subscribe` → `effect` on `store.version()` reading `store.nodeLookup.get('a')?.internals.handleBounds`
  - `optionsStore.getState().setNodes(stale)` → `store.setNodes(stale.map(n => ({...n})))`
  - controlled `[nodes]` + `(nodesChange)`
- **MISSING:** no public "nodes store" subscription. `FlowStore` is exported and works, but it is an internal-ish surface (no `injectFlowStore` in public-api; `inject(FlowStore)` is fine). The race itself is React-specific (StoreUpdater effect ordering). In angflow, `updateNodeInternals` applies internals and triggers dimension changes in one synchronous call, and an effect only runs afterwards. So the port re-adopts *after* the dimension changes. It still checks the "stale `[nodes]` without `measured`" recovery, which `adoptUserNodes` handles by keeping `internalNode.measured`/`handleBounds`, but it is not the same interleaving.
- **Notes:** the components must live inside `<ng-flow>` (status in `<ng-flow-panel>`), or the host should provide `[FlowStore, NgFlowService]`. Keep the button labels exact ("Load nodes", "Load nodes with explicit dimensions", "Reset measurements", "Toggle hidden") and keep the data-testids, for e2e parity.

### 23. Remount → `remount` (size **S**)
- **Demonstrates:** a `key` remount of `<ReactFlow>` under a persistent `ReactFlowProvider`, with uncontrolled defaults, fitView, Background, Controls, and a pannable/zoomable MiniMap. It checks that remount re-initializes cleanly: no leaked listeners, markers, or minimap state, and fitView runs again.
- **APIs:** `<ng-flow-provider>` (persistent) wrapping `@for (k of [remountKey()]; track k) { <ng-flow [defaultNodes] [defaultEdges] [fitView]="true">…</ng-flow> }`. The single-element `@for` with a changing track key destroys and recreates the view, which is the idiomatic React `key` analog. `@if` toggled off and on across a tick also works, but is clunkier.
- **MISSING:** none. Angflow semantics: with a provider, unmounting the inner `<ng-flow>` does not reset the store (graph state survives). On remount, `ngOnInit` calls `setDefaultNodesAndEdges` again, so the defaults overwrite any edits. `panZoom` is recreated, and the `(error)` chain is restored on destroy (ng-flow.component.ts:~1000). Uncontrolled connect does not add edges (difference 5).
- **Notes:** use `[pannable]="true" [zoomable]="true"` on the minimap. The button sits above the flow in a flex column, so the card canvas needs `display:flex; flex-direction:column`.

---

## Size summary

| S | M | L |
|---|---|---|
| BrokenNodes, ControlledUncontrolled (S/M), DefaultNodes, Empty, NodeSelectionBug, NodeTypesObjectChange, Switch, UseConnection, UseKeyPress, UseNodesInit, UseOnSelectionChange, UseUpdateNodeInternals, Remount | Basic, DevTools, Middlewares, Provider, Redux, UseNodeConnections, UseNodesData, UseReactFlow, MeasurementRace | Edges |

---

## Upstream Playwright e2e exposure (`tests/playwright/e2e`)

- Only **MeasurementRace** is exercised: `e2e/measurement-race.spec.ts` → `page.goto('/examples/measurement-race')`. It is gated by `test.skip(FRAMEWORK !== 'react', 'React StoreUpdater measurement ordering')`, so it does **not** run against angflow today. It also asserts `.react-flow__edge-path` / `.react-flow__node` selectors.
  - Recommendation: still add `'measurement-race': 'measurement-race'` to `UPSTREAM_EXAMPLE_ALIASES`, so the upstream route resolves for manual runs. Today `/examples/measurement-race` silently redirects to `overview`.
- No other target example is reached through a `goto('/examples/…')`. The only other example routes in e2e are `color-mode`, `xy-theme` and `backgrounds`, which are already aliased. `nodes-data-hooks.spec.ts` ("useNodesData") uses `/tests/generic/nodes/data-updates`, not the UseNodesData example.
- Upstream React paths, in case you want aliases for parity:

  | React example | Upstream path |
  |---|---|
  | Basic | `basic` |
  | BrokenNodes | `broken-nodes` |
  | ControlledUncontrolled | `controlled-uncontrolled` |
  | DefaultNodes | `default-nodes` |
  | DevTools | `devtools` |
  | Edges | `edges` |
  | Empty | `empty` |
  | MeasurementRace | `measurement-race` |
  | Middlewares | `middlewares` |
  | NodeTypesObjectChange | `nodetypesobject-change` |
  | Provider | `provider` |
  | Remount | `remount` |
  | Switch | `switch` |
  | UseConnection | `use-connection` |
  | UseNodesInit | `use-nodes-initialized` |
  | UseOnSelectionChange | `use-on-selection-change` |
  | UseReactFlow | `usereactflow` |
  | UseNodeConnections | `usenodeconnections` |
  | UseNodesData | `usenodesdata` |
  | UseUpdateNodeInternals | `useupdatenodeinternals` |
  | Redux | `redux` |
  | UseKeyPress | `use-key-press` |
  | NodeSelectionBug | `node-selection-bug` |

  (from `examples/react/src/App/routes.ts`). Only `measurement-race` needs an alias for e2e.

---

## Conventions for a new Angular example

Based on `drag-threshold`, `update-node`, `multi-flows`, `set-nodes-batching`, `custom-node-inject`, `app.routes.ts` and `examples/angular/README.md`:

- **Files:** one file, `src/app/examples/<kebab>/<kebab>.component.ts`. Sub-components (custom nodes and edges, sidebar, logger) are **inlined in the same file**, as multi-flows and custom-node-inject do. Only `stress/` has helper files.
- **Component:**
  - standalone (implicit; no `standalone: true` in examples), `changeDetection: ChangeDetectionStrategy.OnPush`, inline `template` and `styles`;
  - selector `app-<kebab>-example`, class `<Pascal>ExampleComponent`;
  - sub-components use `app-<thing>` selectors, e.g. `app-single-mini-flow`, `app-emoji-inject-node`.
- **Imports:**
  - components and types from `@angflow/angular`: `NgFlowComponent`, `BackgroundComponent`, `ControlsComponent`, `MiniMapComponent`, `PanelComponent`, `type Node, Edge, NodeChangeset, EdgeChangeset, Connection`;
  - `addEdge` from `@angflow/system` by convention (it is also re-exported from `@angflow/angular`);
  - `ExampleCardComponent` from `@examples-shared/example-card.component` (tsconfig path alias).
- **Wrapper:** `<app-example-card title="…" description="…">` with inputs `title` (required) and `description`. Wrap `<ng-flow>` inside it. The description usually states what is demonstrated and "(port of upstream X)". The card provides a flex canvas (`.card__canvas { flex:1; position:relative }`).
- **Host style:** `:host { display: flex; flex: 1; min-width: 0; min-height: 0; }`. Panels use `var(--xy-node-*)` tokens or `#ffffffcc` + blur.
- **State:** usually plain fields reassigned in handlers, which is fine under OnPush because template events mark the view dirty: `onNodesChange(c: NodeChangeset) { this.nodes = c.applyTo(this.nodes); }`. Use signals for UI toggles. Initial data goes in module-level consts or factory functions.
- **Imperative API from the host:** `private readonly flow = viewChild(NgFlowComponent)` (or `.required`), then `this.flow()?.service`. Guard it in constructor effects (see update-node's comment). Children inside `<ng-flow>` and custom nodes use `inject(NgFlowService)` / `injectNgFlowNode()`.
- **Registration:** add an `import` and a `{ name: 'Human name', path: '<kebab>', component: XExampleComponent }` row to `HARNESS_ROUTES` in `src/app/app.routes.ts`. `app.ts` builds the sidebar nav from `HARNESS_ROUTES`. Add `UPSTREAM_EXAMPLE_ALIASES` entries only when an upstream spec does `goto('/examples/<name>')`.
- **Docs:** update `docs/examples-parity.md` (it lists each of these as ➖ for Angular). The README also mentions a `scripts/sync-manifest.ts` entry in `angflow-pro` for the public showcase, which is optional.
- **Zoneless rules** (CLAUDE.md): never inject `NgZone`. Drive updates from D3 or rAF callbacks via signal writes.

---

## Consolidated API gaps (most important)

| # | Gap | Affects | Evidence | Suggested fix / workaround |
|---|---|---|---|---|
| G1 | `NgFlowService.setNodes`/`setEdges` neither emit `(nodesChange)`/`(edgesChange)` nor run middleware, so the controlled host goes stale (the JSDoc claims it triggers nodesChange) | ControlledUncontrolled, Provider, UseReactFlow, Middlewares, DevTools, Basic (benign, uncontrolled) | service.ts:263 → store.setNodes:482 (no emit); React BatchProvider diffs → middleware → onNodesChange | Library: diff into add/replace/remove changes (`getElementsDiffChanges`-style) and route them through `triggerNodeChanges`. Workaround: reassign the host array, or use the emitting APIs (`updateNode`, `setSelection`, `addNodes`, …) |
| G2 | `setNodes`/`setEdges` take no updater function, and there is no queued or batched setNodes semantics | Basic, ControlledUncontrolled, DefaultNodes, Middlewares, Provider, UseReactFlow | types/general.ts NgFlowInstance `setNodes: (nodes) => void` | Add a `(nodes: T[] \| ((prev: T[]) => T[]))` overload |
| G3 | `defaultEdgeOptions` is stored but never applied (render, connect, markers) | DefaultNodes, ControlledUncontrolled, UseNodeConnections, Edges (and existing easy-connect / edge-routing) | only refs: ng-flow.component.ts:324/867, store:339/1341 | Merge it in the edge renderer (`{...defaultEdgeOptions, ...edge}`), in `(connect)` params, and in the marker collection |
| G4 | `defaultMarkerColor` is never read. The marker renderer does not use system `createMarkerIds`, ignores `markerUnits`/`orient`/`strokeWidth`, draws `arrow` the same as `arrowclosed`, and uses `currentColor` as the fallback instead of React's semantics | Edges | ng-flow.component.ts:534 only; edge-renderer.component.ts:147-170, 830 | Port React's `MarkerDefinitions` + `MarkerSymbols` |
| G5 | Uncontrolled mode (`defaultEdges`) does not add an edge on connect (`hasDefaultEdges` is set but unused) | Basic, DefaultNodes, Remount | store:177/521 only; React Handle `onConnectExtended` | Apply `addEdge` in the store when `hasDefaultEdges()` |
| G6 | Edge `label` is `string` only (no template or rich label) | Edges (`<tspan>` label) | types/edges.ts:23 | Accept `TemplateRef` or a component, or use a custom edge |
| G7 | `ng-flow-base-edge` has no `id` or `pathLength` input | Edges (CustomEdge textPath, CustomEdge3) | base-edge.component.ts inputs | Add `[id]` → path `id`, and `[pathLength]` |
| G8 | `selectNodeConnections` has no `onConnect`/`onDisconnect` callbacks; there is no handle-level disconnect event anywhere | UseNodeConnections | handle.component.ts:95 (only `(onConnect)`); no `onDisconnect` in src | Workaround: diff in an `effect`. Library: an `(onDisconnect)` output or a callback option |
| G9 | `selectNodeConnections` requires an explicit `nodeId` (no node-context inference) | UseNodeConnections, UseNodesData | service:1159 | Workaround: `injectNgFlowNode().id()` / `inject(NODE_ID)` |
| G10 | `selectNodesData` takes static ids only (no `Signal<string[]>`) | UseNodesData | service:1140 | Add a signal overload. Workaround: `computed` over `flow.nodes()` |
| G11 | `updateNodeInternals` is synchronous; React defers it with rAF, so calling it right after a state change misses newly rendered handles | UseUpdateNodeInternals (and the unused copy in UseOnSelectionChange) | service:1284 vs react useUpdateNodeInternals.ts | Defer via `afterNextRender` or rAF in the library. Workaround in the example |
| G12 | `fitView()` is not queued until nodes are measured (React queues after setNodes/addNodes) | Basic, UseReactFlow | store.fitView:955 (immediate) vs react useReactFlow.ts ~300 | Reuse the internal `fitViewQueued` from `service.fitView`. Workaround: `afterNextRender` |
| G13 | No multi-subscriber `onSelectionChange` registration, and `selectSelectedElements()` re-emits on every node change (e.g. drag frames) | UseOnSelectionChange | store:423 plain `filter` computed | Workaround: an id-keyed effect. Library: an `onSelectionChange(fn)` registration or an id-equal signal |
| G14 | No standalone key-press helper outside a flow (`selectKeyPressed` needs `NgFlowService`; `KeyPressTracker` not exported), and `selectKeyPressed` matching differs from upstream `useKeyPress` (no input suppression, no exact-count, no Meta-keyup clear) | UseKeyPress | public-api.ts; service:1332 | Export an `injectKeyPress()` built on `KeyPressTracker`. Workaround: `providers:[FlowStore,NgFlowService]` |
| G15 | No public options-store / `onNodesChange` interception API | DevTools | — | Use `onNodesChangeMiddleware` (it misses setNodes, see G1), or wrap the `FlowStore.onNodesChange` field |
| G16 | Changes are always applied internally, even in controlled mode (React only applies when `hasDefaultNodes`). The README line "applies before emitting, as React Flow does" is accurate only for uncontrolled React | BrokenNodes (semantics), any "host vetoes by ignoring changes" pattern | store:742-863; react store/index.ts emitNodeChanges | Architectural decision; document it. Hosts veto through middleware |
| G17 | No error002 (nodeTypes identity change) warning | NodeTypesObjectChange | no '002' emit in angular src | Probably intentional (not needed in Angular); document it in the example |
| G18 | No public nodes-store subscription or selector hook (`useNodesStore`, `useReactFlowStoreApi`) | MeasurementRace | — | `inject(FlowStore)` + `effect` on `store.version()` works; consider exporting `injectFlowStore` |

Not gaps (verified to exist): `(init)`, `(selectionDrag*)`, `(edgeMouseEnter/Move/Leave)`, `(edgeDoubleClick)`, `(delete)`, `[elevateNodesOnSelect]`, `[elevateEdgesOnSelect]`, `[autoPanOnSelection]`, `[selectNodesOnDrag]`, `[nodeDragThreshold]`, `[onlyRenderVisibleElements]`, `[attributionPosition]`, `[debug]`, `[connectionMode]`, `ViewportPortal`, `ng-flow-provider`, `onNodesChangeMiddleware`, `selectNodesInitialized({includeHiddenNodes})`, `connection` signal, Promise-returning viewport methods with `ease`, node and edge `ariaLabel`, and `Padding` with px/% units.
