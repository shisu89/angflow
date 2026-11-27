# E2a — upstream React 13 designs for gaps G1–G15, G17, G18

Read-only research, 2026-11-27. React reference: `packages/react/src` (react 13.0.3 / system 1.0.1).
angflow: `packages/angular/src/lib` (0.4.0). Paths below are relative to those roots unless they say otherwise.
**Policy applied (coordinator update):** port React's behaviour and code as closely as possible, and flag each
deliberate deviation together with the Angular constraint that forces it. Breaking changes are acceptable.

G16 (whether changes are applied when the flow is controlled) is out of scope. Every place where a design depends
on it is marked **[G16]**.

---

## 0. Cross-cutting: React 13's change pipeline (needed for G1/G2/G5/G12/G15)

React 13 splits its store into `optionsStore`, `nodesStore`, `edgesStore`, `viewportStore`, `connectionStore` and
`selectionStore`. The relevant actions are in `store/index.ts`:

| action | file:line | behaviour |
|---|---|---|
| `setNodes(nodes)` | store/index.ts:118-157 | `adoptUserNodes(..., checkEquality:true)`; `if (fitViewQueued && nodesInitialized) resolveFitView()` and clear the flag; `nodesStore.setState({nodes, nodesInitialized})`. **Never emits onNodesChange.** |
| `setEdges(edges)` | :159-166 | `updateConnectionLookup` + set. Never emits. |
| `updateNodeInternals(updates)` | :184-211 | measure; `if (fitViewQueued) resolveFitView()`; `emitNodeChanges(changes)`. The `params.triggerFitView` arg (types/store.ts:154) is **ignored**. |
| `updateNodePositions(items, dragging)` | :212-267 | builds position changes plus expandParent changes, **runs `onNodesChangeMiddlewareMap`** (:262), then `emitNodeChanges`. |
| `emitNodeChanges(changes)` | :268-287 | `if (!changes.length) return`; `new NodeChangeset`; `if (hasDefaultNodes) setNodes(changeset.applyTo(nodes))`; `onNodesChange?.(changeset)`. **No middleware here.** |
| `emitEdgeChanges(changes)` | :289-308 | the same for edges (`hasDefaultEdges`). |

Middleware scope in React 13 (grep `ChangeMiddlewareMap`):
- `onNodesChangeMiddlewareMap` is read in exactly two places: the BatchProvider node queue (BatchProvider/index.tsx:48) and `updateNodePositions` (store/index.ts:262). Selection, dimension, remove and add changes do **not** pass through middleware.
- `onEdgesChangeMiddlewareMap` is registered by `experimental_useOnEdgesChangeMiddleware` but **never read**. Upstream's edge middleware is dead code.
- Registration is keyed by a per-hook `Symbol()` (hooks/useOnNodesChangeMiddleware.ts:17-29) and exported as `experimental_…`.

angflow today: `FlowStore.triggerNodeChanges` (services/flow-store.service.ts:742-871) runs **all** middleware on
**every** changeset, applies it internally (the fast path or `setNodes(changeset.applyTo(...))`) and then emits. It is
keyed by a string id (`NgFlowService.onNodesChangeMiddleware(id, fn)`, ng-flow.service.ts:1461). This is a divergence;
see §Divergences D11.

---

## G1/G2 — instance `setNodes`/`setEdges` through a batch queue

### (a) Upstream
`hooks/useReactFlow.ts:71-77`:
```ts
const setNodes = (payload) => { batchContext.nodeQueue.push(payload as NodeType[]); };
const setEdges = (payload) => { batchContext.edgeQueue.push(payload as EdgeType[]); };
```
`addNodes`/`addEdges` (:143-150) push updaters `(nodes) => [...nodes, ...newNodes]`. `updateNode`/`updateEdge`
(:98-130) push `setNodes(prev => prev.map(...))`, so they are queued too, and `updateNodeData`, `updateEdgeData` and
`changeParent` build on them. `fitView` (:295-305) pushes `(nodes) => [...nodes]`. **`deleteElements` (:166-201) is NOT
queued:** it calls `emitNodeChanges`/`emitEdgeChanges` directly. The viewport helpers are not queued either.

Queue (`components/BatchProvider/useQueue.ts:14-62`, `types.ts`):
```ts
export type QueueItem<T> = T[] | ((items: T[]) => T[]);
// push(): queue.push(item); setSerial(n => n + 1n)   (a BigInt serial, to survive React auto-batching, #4779)
// useLayoutEffect([serial]): const items = queue.get(); if (items.length) { runQueue(items); queue.reset(); }
```
Node handler (`BatchProvider/index.tsx:28-70`):
```ts
let next = nodes;
for (const payload of queueItems) next = typeof payload === 'function' ? payload(next) : payload;
let changes = getElementsDiffChanges({ items: next, lookup: nodeLookup });
for (const middleware of onNodesChangeMiddlewareMap.values()) changes = middleware(changes);
if (hasDefaultNodes) setNodes(next);                    // uses `next`, NOT the middleware output
if (changes.length > 0) onNodesChange?.(new NodeChangeset(changes));
else if (fitViewQueued) requestAnimationFrame(() => {   // a no-op setNodes still has to drain fitView
  const { fitViewQueued, setNodes } = optionsStore.getState();
  if (fitViewQueued) setNodes(nodesStore.getState().nodes);
});
```
Edge handler (:74-92):
```ts
if (hasDefaultEdges) setEdges(next);
else if (onEdgesChange) onEdgesChange(new EdgeChangeset(getElementsDiffChanges({ items: next, lookup: edgeLookup })));
// No middleware, and no length check: an empty EdgeChangeset IS emitted in controlled mode.
```
Diff (`utils/changes.ts:32-64`): for each item of `next`, if the lookup holds an object (`lookupItem.internals.userNode ?? lookupItem`) and it is `!== item`, emit `replaceChange({...item})`; if it is missing, emit `addChange({...item})`. For each lookup id missing from `next`, emit `removeChange(id)`. **A reorder-only setNodes therefore produces zero changes.**

### (b) angflow
- `NgFlowService.setNodes(nodes)` → `store.setNodes(nodes)` directly (ng-flow.service.ts:263-265). There is no emit, no middleware and no updater function. The JSDoc ("Triggers `(nodesChange)`") is wrong.
- `setEdges` → `store.setEdges` (:814-816), with the same gaps.
- `addNodes`/`addEdges` (:268-272, :819-823) are synchronous `triggerNodeChanges(addChange…)`.
- `updateNode*`/`updateEdge*` (:286-355, :834-892) are synchronous, Svelte-style split `position`/`data`/`update` changes (user's E1 choice).
- `NgFlowInstance.setNodes: (nodes: NodeType[]) => void` (types/general.ts:175).
- `NgFlowService.batch()`/`store.batch()` (store:403-414) coalesces version bumps only. React has no equivalent.
- `store.setNodes` (store:482-506) already matches React's `store.setNodes`: it adopts nodes, drains `fitViewQueued` (gated additionally on `panZoom`), and does not emit.
- No `getElementsDiffChanges` exists in angflow. `addChange`, `replaceChange` and `removeChange` exist in `@angflow/system` (`changes/create.ts:37-58`).

### (c) Proposed change (closest port)
1. **New `utils/changes.ts` export (internal) `getElementsDiffChanges({ items, lookup })`**, a verbatim port of react utils/changes.ts:18-64 with its overloads for NodeLookup/EdgeLookup. It could be argued that it belongs in `@angflow/system`, but upstream keeps it in the wrapper (Svelte has its own), so keep it in angular.
2. **New `services/batch-queue.ts`** (internal):
   ```ts
   export type QueueItem<T> = T[] | ((items: T[]) => T[]);
   export class UpdateQueue<T> {
     private items: QueueItem<T>[] = []; private scheduled = false;
     constructor(private readonly run: (items: QueueItem<T>[]) => void) {}
     push(item: QueueItem<T>): void { this.items.push(item); if (!this.scheduled) { this.scheduled = true; queueMicrotask(() => this.flush()); } }
     flush(): void { this.scheduled = false; const items = this.items; this.items = []; if (items.length) this.run(items); }
   }
   ```
   **Deviation, Angular constraint:** Angular has no layout-effect phase that runs "after this state write, before paint". A microtask is the closest equivalent. It coalesces every synchronous call in a tick, runs before the zoneless scheduler's CD, and keeps React's observable contract that `setNodes(x); getNodes()` still returns the old nodes. `afterNextRender` would be one frame late (React removed its old `setTimeout` for exactly that reason; see the useQueue.ts comment). **Deviation, bug-avoidance:** swap the array *before* `run` (React reads `queue.get()`, runs, then `reset()`s, so a `setNodes` pushed synchronously from inside the `onNodesChange` that the flush triggers is silently dropped). Zoneless rule 3 allows this, because the microtask schedules work and does not force CD.
3. **FlowStore** gains `readonly nodeQueue = new UpdateQueue<NodeType>(items => this.runNodeQueue(items))` and an equivalent `edgeQueue`, plus `flushQueues()` (internal, for the agent bridge, see risks):
   ```ts
   private runNodeQueue(items: QueueItem<NodeType>[]) {
     let next = this.nodes();
     for (const p of items) next = typeof p === 'function' ? p(next) : p;
     let changes = getElementsDiffChanges({ items: next, lookup: this.nodeLookup }) as NodeChange<NodeType>[];
     for (const mw of this.nodesChangeMiddleware.values()) changes = mw(changes);
     if (this.hasDefaultNodes()) this.setNodes(next);                       // [G16]
     if (changes.length > 0) this.onNodesChange?.(new NodeChangeset(changes));
     else if (this.fitViewQueued()) requestAnimationFrame(() => { if (this.fitViewQueued()) this.setNodes(this.nodes()); });
   }
   private runEdgeQueue(items: QueueItem<EdgeType>[]) {
     let next = this.edges(); for (const p of items) next = typeof p === 'function' ? p(next) : p;
     if (this.hasDefaultEdges()) this.setEdges(next);                       // [G16]
     else if (this.onEdgesChange) this.onEdgesChange(new EdgeChangeset(getElementsDiffChanges({ items: next, lookup: this.edgeLookup })));
   }
   ```
   **[G16]** If G16 keeps "always apply internally", replace `if (hasDefaultNodes)` with an unconditional `this.setNodes(next)`. Never re-apply the changeset on top of that, because it would apply twice. In that case the controlled host re-binds `changes.applyTo(nodes)` (replace items are `{...item}` copies), the input effect calls `store.setNodes(hostArray)`, `adoptUserNodes` re-adopts and keeps `measured` (system utils/store.ts:293-296), and that is harmless. If G16 adopts React's semantics, the code above is verbatim. Note that a flow with neither `[nodes]` nor `defaultNodes` then shows nothing after `setNodes` unless the host handles `(nodesChange)`, exactly as in React.
4. **NgFlowService** (React `useReactFlow` shape):
   ```ts
   setNodes(payload: NodeType[] | ((nodes: NodeType[]) => NodeType[])): void { this.store.nodeQueue.push(payload); }
   setEdges(payload: EdgeType[] | ((edges: EdgeType[]) => EdgeType[])): void { this.store.edgeQueue.push(payload); }
   addNodes(payload: NodeType | NodeType[]) { const n = Array.isArray(payload) ? payload : [payload]; this.store.nodeQueue.push(ns => [...ns, ...n]); }
   addEdges(payload: EdgeType | EdgeType[]) { const e = Array.isArray(payload) ? payload : [payload]; this.store.edgeQueue.push(es => [...es, ...e]); }
   ```
   Update `NgFlowInstance` in types/general.ts:172+ to match (React `GeneralHelpers`, types/instance.ts:33,40,69,76).
   **Behaviour change:** `addNodes` now emits `add` changes only via the diff (`addChange({...item})`, a clone) at flush time, not synchronously. React's `addNodes([])` still pushes an updater, which yields a new array with no changes and therefore no emit; the current angflow early-return for an empty array becomes moot.
5. **`updateNode`/`updateNodeData`/`updateEdge`/`updateEdgeData`/`changeParent` — DECISION NEEDED.** React routes these through the queue (`setNodes(prev => prev.map(...))`), so they emit **`replace`** changes. The E1 user choice was Svelte-style split `position`/`data`/`update` changes emitted synchronously. Under the new "prefer React" policy, the closest port reverses E1:
   - **Option A (pure React):** `updateNode = (id, u, {replace}={replace:false}) => this.setNodes(prev => prev.map(n => n.id === id ? (replace && isNode(next) ? next : { ...n, ...next }) : n))`, with the same for the other methods. This loses the `'data'`/`'update'` change types in angflow's own emissions (they stay in `@angflow/system` for hosts). `allowFastPath: false` becomes irrelevant.
   - **Option B:** keep the split changes but queue them as change-producing items. This is not React's design, so it is not recommended under the new policy.
   Whichever option is chosen, **mixing a queued `addNodes` with a synchronous `updateNode` is a correctness hazard.** `groupNodes` (ng-flow.service.ts:442-452) does `addNodes(group)` and then `updateNode(member, {parentId: group})`; if only addNodes were queued, the member would reference a parent that does not exist yet. Either queue everything (A) or flush before each synchronous write.
6. **`batch()`**: with a microtask queue every synchronous call already coalesces. React has no `batch()`. Remove it from `NgFlowService` (breaking), or keep `store.batch` internal for version-bump coalescing only.
7. `setViewport`, `zoom*`, `setCenter` and `fitBounds` stay direct, as in React. `fitView` is covered in G12. `deleteElements` stays direct (`triggerNodeChanges(remove…)`), as in React.

### (d) Unit-spec cases (ng-flow.service.spec.ts / new batch-queue.spec.ts)
- `setNodes([...])` emits nothing synchronously, and `getNodes()` still returns the old array. After `await Promise.resolve()`, `(nodesChange)` fires once with the add/replace/remove diff.
- `setNodes(arr1); setNodes(arr2)` in one tick gives **one** `(nodesChange)` with the diff against the state before the tick.
- An updater receives the result of earlier queued items: `setNodes(a); setNodes(p => [...p, x])` yields a final state of `a + x`.
- `addNodes(n)` followed by `addNodes(m)` in the same tick gives one changeset with 2 `add` changes, whose items are **clones** (`!== n`).
- A reorder-only `setNodes` emits no `(nodesChange)` (React parity).
- Middleware sees the queue's diff changes and can filter them; in uncontrolled mode the stored nodes still equal `next` (React BatchProvider:52-54). **[G16]**
- `setEdges` in controlled mode with an unchanged array emits an **empty** EdgeChangeset (React :85-91), and in uncontrolled mode it emits none.
- `updateNode('1', {data})` emits one `replace` change with `item.data` merged (Option A).
- A `setNodes` called from inside a `(nodesChange)` handler triggered by a flush is not dropped (deviation test).
- Uncontrolled (`defaultNodes`): after the flush, `store.nodes()` is `===` the `next` array.
- `groupNodes` still produces a parented member with no error-005 or "parent not found" warning (the ordering-hazard regression).

### (e) Risks
- **Agent bridge** relies on synchronous application: `add_node` returns `flow.getNode(node.id)` right after `addNodes` (agent/agent-bridge.service.ts:631-632), with the same pattern at :700, :737-744, :910-919, :1033-1078 and :1363-1412. It needs `store.flushQueues()` after each mutation, or `await` a microtask. Update AGENT_BRIDGE.md if any tool's observable timing changes.
- `FlowHistoryService.restore` (services/flow-history.service.ts:60-63) becomes async-applied. `canUndo` and similar flags are fine, but tests that assert state synchronously need `await`.
- Every existing spec that asserts synchronously after `setNodes`/`addNodes`/`updateNode` breaks, so a large spec churn is expected.
- Examples and generic-test overrides that call `flow.setNodes` and read back immediately need checking.
- SSR: `requestAnimationFrame` must be guarded on the fitView branch (`typeof requestAnimationFrame === 'function'`).

---

## G3 — `defaultEdgeOptions` applied

### (a) Upstream
- Render: `components/EdgeWrapper/index.tsx:46`, `edge = defaultEdgeOptions ? { ...defaultEdgeOptions, ...edge } : edge;`. This runs before the type lookup, focusable/reconnectable/selectable, zIndex and marker URLs, so the defaults affect **everything** about rendering.
- Connect: `components/Handle/index.tsx:120-135`:
  ```ts
  const onConnectExtended = (params: Connection) => {
    const { defaultEdgeOptions, onConnect: onConnectAction, hasDefaultEdges } = optionsStore.getState();
    const edgeParams = { ...defaultEdgeOptions, ...params };
    if (hasDefaultEdges) { const { edges } = edgesStore.getState(); const { setEdges, onError } = optionsStore.getState(); setEdges(addEdge(edgeParams, edges, { onError })); }
    onConnectAction?.(edgeParams);   // <ReactFlow onConnect>
    onConnect?.(edgeParams);         // <Handle onConnect>
  };
  ```
  It is used for drag-connect (:167) and click-connect (:226).
- Markers: `container/EdgeRenderer/MarkerDefinitions.tsx:55-63` passes `defaultMarkerStart/End` from `defaultEdgeOptions` to `createMarkerIds`.
- Box selection: `container/Pane/index.tsx:242-250`, `const edgesSelectable = defaultEdgeOptions?.selectable ?? true;` and `edge.selectable ?? edgesSelectable`.
- Not applied: the edges in the store and `getEdges()` stay raw, and reconnect does not merge.

### (b) angflow
`defaultEdgeOptions` is an input (container/ng-flow/ng-flow.component.ts:324) synced into `store.defaultEdgeOptions` (:866-871; it only sets when the value is `!== undefined`, so clearing it back to `undefined` never propagates, which is a bug). It is read only in `getStoreItems` (store:1341). It is not used in the edge renderer (`buildEdgeInputs`, edge-renderer.component.ts:480-600, reads raw `edge.*`), nor in the handle connect paths (handle.component.ts:212-215 and 300-302 emit the raw `connection`), nor in markers (edge-renderer:358-368), nor in pane box selection.

### (c) Proposed change
1. ng-flow effect: `this.store.defaultEdgeOptions.set(this.defaultEdgeOptions())` unconditionally.
2. **Rendering:** the edge renderer resolves `edge = merged(edge)` once per edge at the top of the `@for` (and `visibleEdges` maps through it), so the type, classes, `animated`, `hidden`, `selectable`, `focusable`, `reconnectable`, `zIndex`, `interactionWidth`, label and marker all see the defaults. **Identity constraint (Angular):** `edgeMemo` validates `cached.edge === edge` (edge-renderer:614-628), so a fresh spread per CD would kill the memo. Use a memoising helper:
   ```ts
   private mergeCache = new WeakMap<Edge, { opts: DefaultEdgeOptions | undefined; merged: Edge }>();
   private withDefaults(edge: Edge): Edge {
     const opts = this.store.defaultEdgeOptions(); if (!opts) return edge;
     const c = this.mergeCache.get(edge); if (c && c.opts === opts) return c.merged;
     const merged = { ...opts, ...edge } as Edge; this.mergeCache.set(edge, { opts, merged }); return merged;
   }
   ```
   Apply it in `visibleEdges` (edge-renderer:339-356): `edges.map(e => this.withDefaults(e))`. Event outputs (`edgeClick`, …) emit the merged edge, as in React, where `onClick(event, edge)` receives the merged edge (EdgeWrapper:122-138).
3. **Connect:** add `FlowStore.connectExtended(params: Connection): EdgeType | Connection` (the React `onConnectExtended` body above, using `this.edges()`, `this.setEdges(addEdge(...))` gated on `hasDefaultEdges()` (see G5) and `this.onError()`). It returns `edgeParams`. Handle drag-connect and click-connect then call `const p = store.connectExtended(c); this.handleConnect.emit(p);`, **after** the store call, to match React's order (flow `onConnect` first, then the handle's). Today angflow emits the handle output first (handle.component.ts:213-214, 300-301).
   Type note: React types `onConnect` as `OnConnect = (connection: Connection) => void` but passes `edgeParams` (Connection plus defaults). angflow `(connect)` should stay `Connection`-typed to match React.
4. **Markers:** see G4 (`createMarkerIds` with `defaultMarkerStart/End`).
5. **Box selection:** pane.component.ts:239-246 must also select connected edges, honouring `edge.selectable ?? defaultEdgeOptions?.selectable ?? true` (see Divergence D14). This is a separate gap that G3 touches.

### (d) Specs
- `[defaultEdgeOptions]="{ type: 'step', animated: true }"`: a raw edge renders with the step path class and the `animated` class. An edge's own `type` wins over the default.
- `defaultEdgeOptions.markerEnd = {type:'arrowclosed'}`: the edge path gets `marker-end="url('#1__type=arrowclosed')"` and a `<marker>` is emitted.
- `defaultEdgeOptions.selectable=false`: clicking the edge does not select it, while `edge.selectable:true` still does.
- Connect: `(connect)` payload includes the default fields, and a handle `(onConnect)` fires after `(connect)`.
- `defaultEdgeOptions` set and then cleared to `undefined`: rendering reverts.
- The memo survives: rendering twice with the same edge and options reuses the same inputs object (`edge-renderer.memo.spec.ts` pattern).
- `getEdges()` stays raw (no defaults).

### (e) Risks
`interactionWidth`, `zIndex` and `hidden` defaults change the hit-testing and culling paths. `isCustomEdge(edge.type)` must use the merged type. The agent bridge's `get_edges` stays raw, as React does.

---

## G4 — markers

### (a) Upstream
- `container/EdgeRenderer/MarkerDefinitions.tsx:13-47` (the `Marker` component):
  ```tsx
  const Marker = ({ id, type, color, width = 12.5, height = 12.5, markerUnits = 'strokeWidth', strokeWidth, orient = 'auto-start-reverse', onError }) => {
    if (!Object.hasOwn(arrowSymbols, type)) { onError?.('009', errorMessages['error009'](type)); return null; }
    const Symbol = arrowSymbols[type];
    return <marker className="react-flow__arrowhead" id={id} markerWidth={`${width}`} markerHeight={`${height}`}
             viewBox="-10 -10 20 20" markerUnits={markerUnits} orient={orient} refX="0" refY="0">
             <Symbol color={color} strokeWidth={strokeWidth} /></marker>;
  };
  ```
- `MarkerDefinitions.tsx:54-89`: `createMarkerIds(edges, { id: rfId, defaultColor, defaultMarkerStart: defaultEdgeOptions?.markerStart, defaultMarkerEnd: defaultEdgeOptions?.markerEnd })`. If the list is empty it renders `null`; otherwise `<svg className="react-flow__marker" aria-hidden="true"><defs>…`.
- `MarkerSymbols.tsx`:
  ```tsx
  ArrowSymbol       ({ color = 'none', strokeWidth = 1 }) => <polyline className="arrow"       style={{ strokeWidth, ...(color && { stroke: color }) }}               strokeLinecap="round" fill="none" strokeLinejoin="round" points="-5,-4 0,0 -5,4" />
  ArrowClosedSymbol ({ color = 'none', strokeWidth = 1 }) => <polyline className="arrowclosed" style={{ strokeWidth, ...(color && { stroke: color, fill: color }) }} strokeLinecap="round" strokeLinejoin="round" points="-5,-4 0,0 -5,4 -5,-4" />
  ```
  The colour is an **inline style** (it beats CSS). With `defaultMarkerColor={null}` and no `marker.color`, no stroke style is set and the CSS theme variable applies.
- system `utils/marker.ts:3-51` (already in `@angflow/system`): `getMarkerId(marker, id)` returns a string marker as-is, and otherwise `${id}__` plus the sorted `key=value` pairs joined with `&`. `createMarkerIds` dedups, uses `edge.markerStart || defaultMarkerStart` (and the same for the end marker), pushes `{ id, color: marker.color || defaultColor, ...marker }` (so an explicit `color: undefined` key overrides the default), and sorts by id.
- URLs: `EdgeWrapper/index.tsx:110-112`, `url('#${getMarkerId(edge.markerStart, rfId)}')`. **A string marker is treated as a marker id** and wrapped in `url('#…')`. `rfId` defaults to `'1'` (container/ReactFlow/index.tsx:155).
- `<ReactFlow defaultMarkerColor = '#b1b1b7'>` (ReactFlow/index.tsx:92).

### (b) angflow
- edge-renderer.component.ts:146-170: the template always draws an **open** polyline with `points="-5,-4 0,0 -5,4"`, even for `arrowclosed` (it is only filled). `markerUnits` and `orient` are hard-coded, `stroke-width="1"` is hard-coded, and the colour is the presentation attribute `marker.color || 'currentColor'`. The class `xy-flow__arrowhead` sits on the **polyline**, not the `<marker>`, so system CSS `.xy-flow__arrowhead polyline {…}` (system/src/styles/init.css:177-183) never matches. Unknown types are drawn silently, with no error009.
- edge-renderer:358-368 `markers` collects from raw `store.edges()` and ignores defaults and `defaultMarkerColor`. `addMarker` is at :830-836.
- edge-renderer:838-842 `getMarkerUrl`: **a string marker is returned raw** (React wraps it in `url('#…')`).
- The `defaultMarkerColor` input (ng-flow.component.ts:534) is never read, and the store has no field for it.
- The markers `<defs>` live in an unnamed `<svg>` with no `aria-hidden` and no `xy-flow__marker` class.

### (c) Proposed change
- `FlowStore.defaultMarkerColor = signal<string | null>('#b1b1b7')`, synced from the input.
- `markers = computed(() => createMarkerIds(this.store.edges(), { id: this.store.rfId(), defaultColor: this.store.defaultMarkerColor(), defaultMarkerStart: this.store.defaultEdgeOptions()?.markerStart, defaultMarkerEnd: this.store.defaultEdgeOptions()?.markerEnd }))`, which returns `MarkerProps[]`. Delete `addMarker`.
- Template (a port of Marker plus MarkerSymbols):
  ```html
  @if (markers().length) {
  <svg class="xy-flow__marker" aria-hidden="true" style="position:absolute;width:0;height:0"><defs>  <!-- see risk re: sizing -->
    @for (m of markers(); track m.id) { @if (isKnownMarker(m.type)) {
      <marker class="xy-flow__arrowhead" [id]="m.id" [attr.markerWidth]="m.width ?? 12.5" [attr.markerHeight]="m.height ?? 12.5"
              viewBox="-10 -10 20 20" [attr.markerUnits]="m.markerUnits ?? 'strokeWidth'" [attr.orient]="m.orient ?? 'auto-start-reverse'" refX="0" refY="0">
        @if (m.type === 'arrow') { <polyline class="arrow" [style.stroke-width]="m.strokeWidth ?? 1" [style.stroke]="m.color || null" stroke-linecap="round" fill="none" stroke-linejoin="round" points="-5,-4 0,0 -5,4" /> }
        @else { <polyline class="arrowclosed" [style.stroke-width]="m.strokeWidth ?? 1" [style.stroke]="m.color || null" [style.fill]="m.color || null" stroke-linecap="round" stroke-linejoin="round" points="-5,-4 0,0 -5,4 -5,-4" /> }
      </marker> } }
  </defs></svg> }
  ```
  Exact colour semantics (port them as they are): `createMarkerIds` gives `color = marker.color || defaultColor`, unless the marker has an explicit `color: undefined` key, which the trailing `...marker` spread restores.
  - A string colour sets an inline stroke (and fill for `arrowclosed`).
  - `null` (`[defaultMarkerColor]="null"` and the marker has no colour) sets no inline style, so the CSS var applies. React's default param does not fire for `null`.
  - `undefined` (only through an explicit `color: undefined`) takes the default param `'none'`, which yields `stroke: none` (and `fill: none`).

  In Angular: `[style.stroke]="m.color === undefined ? 'none' : (m.color || null)"`, and the same for `fill` on `arrowclosed`.
- `isKnownMarker(type)` returns `type === 'arrow' || type === 'arrowclosed'`. Otherwise report `onError('009', errorMessages.error009(type))` once per type, deferred with `queueMicrotask` like `reportUnknownEdgeType` (edge-renderer:436-445).
- `getMarkerUrl(marker)` becomes `marker ? \`url('#${getMarkerId(marker, this.store.rfId())}')\` : undefined`, which **wraps string ids** (breaking: a host that passed `"url(#x)"` must now pass `"x"`).
- Move the marker class to `<marker>` so that the system CSS (and upstream themes) match. Confirm whether `init.css:176-183` is upstream or angflow-only. React's inline style wins when a colour is set either way.

### (d) Specs
- `{type:'arrow'}` gives a polyline without the closing point and `fill="none"`, while `{type:'arrowclosed'}` gives a closed polyline with a fill.
- `markerUnits:'userSpaceOnUse'`, `orient:'auto'` and `strokeWidth:2` reach the attributes and style.
- With no `color`, the stroke is `#b1b1b7` (defaultMarkerColor). With `[defaultMarkerColor]="null"`, no inline stroke is set.
- The id format `1__color=red&type=arrow` is sorted and deduplicated across edges, and the ids list is sorted.
- `defaultEdgeOptions.markerEnd` creates a marker even when no edge has one.
- An unknown type emits `(error)` `009` once and renders no `<marker>`.
- A string `markerEnd: 'custom'` renders `marker-end="url('#custom')"`.
- `[id]="'flowA'"` gives marker ids prefixed `flowA__`.
- No markers means no marker `<svg>`.

### (e) Risks
- Multiple flows on a page share the default id `'1'`, as in React (the documented reason for `id`).
- The custom-edge overlay's BaseEdge inline `<svg>` references `url('#…')` across SVG roots, which works within the same document but not in Shadow DOM with separate roots.
- Breaking change for string markers.
- The marker `<svg>` must not intercept pointer events or take layout (React's sits inside `.react-flow__edges`, which is absolutely positioned).

---

## G5 — uncontrolled connect adds the edge

(a) Upstream: Handle/index.tsx:126-130 (quoted in G3), `if (hasDefaultEdges) setEdges(addEdge(edgeParams, edges, { onError }))`. It uses **`setEdges` directly, so no `onEdgesChange` add change fires** in uncontrolled React. `hasDefaultEdges` is set by `setDefaultNodesAndEdges` (store:167-178) when `defaultEdges !== undefined`.
(b) angflow: `store.hasDefaultEdges` is set (store:514-523) but never read. Connect only emits `(connect)` (ng-flow.component.ts:936-938).
(c) This is folded into `FlowStore.connectExtended` (G3 §c.3): `if (this.hasDefaultEdges()) this.setEdges(addEdge(edgeParams, this.edges(), { onError: this.onError() }))`. It is direct and not queued, matching React's direct `setEdges`. **[G16]** This is independent of G16 either way, because React itself bypasses the change pipeline here.
(d) Specs: with `[defaultEdges]="[]"`, a drag-connect from a→b makes `store.edges()` gain one edge with an id from `getEdgeId` (`xy-edge__a-b`) and the defaults merged. `(edgesChange)` does **not** fire. A duplicate connect is ignored (addEdge's `connectionExists`). Controlled `[edges]` adds nothing. Click-connect gives the same result.
(e) Risk: the edge-id format comes from system `addEdge`, so confirm that angflow's system `getEdgeId` matches upstream's.

---

## G6 — rich edge labels: `label?: string | TemplateRef<{ $implicit: Edge }>`

### (a) Upstream
- `types/edges.ts` `EdgeLabelOptions.label?: ReactNode`.
- BaseEdge.tsx:59-70 renders `EdgeText` only when `label && isNumeric(labelX) && isNumeric(labelY)`.
- EdgeText.tsx:9-73 (measurement effect :26-37, render :43-73): it measures `edgeTextRef.getBBox()` in `useEffect([label])`, then renders `<g transform="translate(x - w/2, y - h/2)" class="react-flow__edge-textwrapper" visibility={w ? 'visible' : 'hidden'}>`, an optional bg `<rect>` (padding [2,4], rx 2) and `<text class="react-flow__edge-text" y={h/2} dy="0.3em" style={labelStyle}>{label}</text>{children}`. **The ReactNode is rendered as children of SVG `<text>`**, so rich labels are `<tspan>` and other SVG text content. HTML labels go through `EdgeLabelRenderer` (a portal) instead.
- Built-in edges pass every label prop to BaseEdge (BezierEdge.tsx:41-56). Custom edges receive `label` in `EdgeProps` (types/edges.ts:159-171, which includes the full `EdgeLabelOptions`).

### (b) angflow
- `types/edges.ts:22-29`: `label?: string`. `EdgeProps.label?: string` (:74).
- The renderer's built-in path renders `<g ngFlowEdgeText [label]="edge.label">` inside the edge `<g>` (edge-renderer:237-253).
- `EdgeTextComponent` (components/edges/edge-text.component.ts) uses `<svg:text #text>{{ label() }}</svg:text><ng-content/>` and measures in `afterRenderEffect.earlyRead` keyed on `label()`/`labelStyle()`. BaseEdge (base-edge.component.ts:54-66, `label = input<string>()`) forwards to it.

### (c) Proposed change
- Types:
  ```ts
  export type EdgeLabel<E extends Edge = Edge> = string | TemplateRef<{ $implicit: E }>;
  EdgeLabelOptions.label?: string | TemplateRef<{ $implicit: Edge }>;   // EdgeProps.label too
  ```
- `EdgeTextComponent`: change to `label = input<string | TemplateRef<{ $implicit: Edge }>>()` and add `labelContext = input<{ $implicit: Edge } | undefined>()`. Template:
  ```html
  <svg:text #text …>@if (labelTemplate(); as t) {<ng-container *ngTemplateOutlet="t; context: labelContext()" />} @else {{{ label() }}}</svg:text>
  ```
  Here `labelTemplate = computed(() => this.label() instanceof TemplateRef ? this.label() : null)`. **Angular constraint:** an `<ng-template>`'s element namespace is fixed where the template is *declared*. A host template declared in an HTML context must use `svg:` prefixes (`<ng-template #lbl let-edge><svg:tspan font-weight="bold">{{edge.id}}</svg:tspan> text</ng-template>`). Plain text and interpolation need nothing. This is the faithful analogue of React's "children of `<text>`", so do **not** switch to an HTML/foreignObject label. HTML labels remain the job of `EdgeLabelRenderer`, as upstream.
- The edge renderer passes `[labelContext]="{ $implicit: edge }"`, memoised per edge (for example stored in the `edgeMemo` inputs bag) to avoid a new object each CD.
- BaseEdge: widen `label` the same way. Because custom edges render through `NgComponentOutlet` in the overlay, BaseEdge resolves the context from **`EDGE_ID`** (`inject(EDGE_ID, {optional:true})` plus `store.edgeLookup`). That requires the renderer to actually provide `EDGE_ID` to custom edges: today **EDGE_ID is exported (public-api.ts:56) but never provided anywhere** (see Divergence D7). The fallback is a `labelContext` input on BaseEdge.
- **Re-measure:** today's `earlyRead` only re-runs when `label()` or `labelStyle()` change. Template content changes (for example the `{{edge.data.x}}` inside it) would not re-measure. React re-measures on every `label` identity change, and a ReactNode is a new identity on every parent render, so in practice it re-measures often. Port: when the label is a TemplateRef, observe `<text>` with a `ResizeObserver` (it supports SVG elements and reports the bbox size) and write `bbox` from its callback through a signal write. This complies with zoneless rule 2.

### (d) Specs (edge-text.component.spec.ts, edge-renderer.labels.spec.ts)
- A string label renders unchanged.
- A TemplateRef label renders the template inside `<text>`, the context `$implicit` is the edge, and a `svg:tspan` child is in the SVG namespace (`namespaceURI === 'http://www.w3.org/2000/svg'`).
- A template label plus `labelShowBg` renders the rect.
- A falsy label renders nothing.
- A custom edge using `<ng-flow-base-edge [label]="label()">` with a TemplateRef receives the edge context through `EDGE_ID`.
- The `visibility` attribute is `hidden` until measured (jsdom keeps a zero bbox, so mock `getBBox`).

### (e) Risks
- **Serialisation:** TemplateRefs inside edge objects break `JSON.stringify` (circular). The agent bridge serialises `l: edge.label ?? null` (agent/agent-bridge.service.ts:1333), and `toObject`, flow history clones and layout (layout/layout-nodes.ts:222,272) all touch `label`. The agent bridge must emit only string labels (`typeof label === 'string' ? label : null`), and AGENT_BRIDGE.md must document that.
- `withLiveEdgeLabels` (ng-flow.service.ts:767-787) keeps working, because it measures the DOM.
- The ResizeObserver is per label, but only for template labels.

---

## G7 — BaseEdge props

(a) Upstream BaseEdge.tsx:34-73 and `BaseEdgeProps` (types/edges.ts:178-206) are `Omit<SVGAttributes<SVGPathElement>, 'd'|'path'|'markerStart'|'markerEnd'> & EdgeLabelOptions & { interactionWidth?=20; labelX?; labelY?; path; markerStart?; markerEnd? }`. **Every other SVG attribute is spread onto the visible path** (`<path {...props} d={path} fill="none" className={cc(['react-flow__edge-path', props.className])} />`): `id`, `style` (CSSProperties), `className`, `pathLength`, `strokeWidth`, `strokeDasharray`, aria attributes and so on. The interaction path comes **after** the visible path and uses `strokeOpacity={0}` with `strokeWidth={interactionWidth}`; it is omitted when `interactionWidth` is falsy. The exported built-in edges pass `id` (BezierEdge.tsx:39-42, `_id = isInternal ? undefined : id`).

(b) angflow base-edge.component.ts:70-94 has the inputs `path`, `markerStart`, `markerEnd`, `style` (**a string**), `interactionWidth`, `label`, `labelX`, `labelY` and the label options. It **lacks** `id`, `className`, `pathLength` and `style` as CSSProperties, and has no SVG-attribute escape hatch. Its order differs: the interaction path comes first and uses `stroke="transparent"` with `style="pointer-events: stroke"` (React uses `strokeOpacity 0` and relies on CSS for pointer-events).

(c) Add these inputs to BaseEdge: `id = input<string>()` (bound to `[attr.id]` on the visible path), `className = input<string>()` (appended to `xy-flow__edge-path`), `pathLength = input<number>()` (`[attr.pathLength]`), and `style = input<CSSProperties | string>()`, serialised with `toStyleString` (utils/style.ts) to keep the current string callers working. Reorder the paths to visible then interaction, and port `stroke-opacity="0"`. Keep `pointer-events` as it is (the overlay is `pointer-events:none`, a genuine angflow overlay constraint). The exported `ng-flow-bezier-edge` and the other built-ins pass `[id]="id()"` to BaseEdge (the inline renderer path stays id-less, matching React's `*Internal` variants). There is no generic attribute spread in Angular. Optionally add `pathAttributes = input<Record<string,string>>()` applied by a tiny directive, which would be a deliberate, Angular-forced deviation; otherwise document `id`/`className`/`pathLength`/`style` as the supported subset.

The custom-edge inputs bag (`buildEdgeInputs`, edge-renderer:568-599) **does not pass `style`**, although React `EdgeProps` includes `style` (Divergence D6). Add `style: edge.style`.

(d) Specs: `[id]` renders on the visible path only, and `<textPath href="#id">` in a custom edge resolves. `[pathLength]` sets the attribute. `[className]` is appended. A CSSProperties `style` is serialised. `interactionWidth=0` omits the interaction path. The order is visible then interaction. A custom edge declaring a `style` input receives `edge.style`.
(e) Risk: duplicate DOM ids if a host renders the same edge twice; React has the same issue.

---

## G8/G9 — `useNodeConnections` (useHandleConnections is gone in React 13)

### (a) Upstream `hooks/useNodeConnections.ts:39-73`
```ts
export function useNodeConnections({ id, handleType, handleId, onConnect, onDisconnect }: UseNodeConnectionsParams = {}): NodeConnection[] {
  const nodeId = useNodeId(); const currentNodeId = id ?? nodeId;
  if (!currentNodeId) throw new Error(error014);                         // system constants.ts error014
  const prevConnections = useRef<Map<string, NodeConnection> | null>(null);
  const connections = useEdgesStore(useEqualSelector(
    (s) => s.connectionLookup.get(getConnectionLookupKey(currentNodeId, handleType, handleId)), areConnectionMapsEqual));
  useEffect(() => {
    if (prevConnections.current && prevConnections.current !== connections) {      // not on mount
      const _c = connections ?? new Map();
      handleConnectionChange(prevConnections.current, _c, onDisconnect);
      handleConnectionChange(_c, prevConnections.current, onConnect);
    }
    prevConnections.current = connections ?? new Map();
  }, [connections, onConnect, onDisconnect]);
  return Array.from(connections?.values() ?? []);
}
```
`useHandleConnections` no longer exists in React 13 (grep finds nothing). `getConnectionLookupKey`, `areConnectionMapsEqual` and `handleConnectionChange` all exist in `@angflow/system` (utils/connections.ts:23-90). **`UseNodeConnectionsParams` does NOT exist in angflow's system types.** Upstream it is `{ id?: string; handleType?: HandleType; handleId?: string; onConnect?: (c: NodeConnection[]) => void; onDisconnect?: (c: NodeConnection[]) => void }`; verify against upstream system `types/` when porting. The Svelte port (packages/svelte/src/lib/hooks/useNodeConnections.svelte.ts) is the signal-style reference: a derived value with prev/next maps, plus an effect that fires callbacks only when they are provided.

### (b) angflow
ng-flow.service.ts:1159-1164 is `selectNodeConnections({ nodeId, type?, handleId? })`: a computed over `version()` with no equality, no callbacks and no node-context inference. The key is named `type`, while React uses `handleType`. Handle has only `(onConnect)` (handle.component.ts:95) and no disconnect. Generic-test override: examples/angular/src/app/generic-tests/overrides/nodes/components/connection-updates-node.component.ts:7-25.

### (c) Proposed change
Add `UseNodeConnectionsParams` to `@angflow/system` types (an upstream port) and an injection-context function, React's hook shape:
```ts
// utils/inject-node-connections.ts  (exported)
export function injectNodeConnections(params: UseNodeConnectionsParams | (() => UseNodeConnectionsParams) = {}, opts?: { injector?: Injector }): Signal<NodeConnection[]> {
  const store = injectFlowStore(); const ctxId = inject(NODE_ID, { optional: true });
  const p = typeof params === 'function' ? computed(params) : signal(params).asReadonly();
  const map = computed(() => { store.edges();                                       // setEdges rebuilds connectionLookup, then writes edges()
      const { id, handleType, handleId } = p(); const nodeId = id ?? ctxId;
      if (!nodeId) throw new Error(errorMessages.error014());
      return store.connectionLookup.get(getConnectionLookupKey(nodeId, handleType, handleId)); },
    { equal: (a, b) => areConnectionMapsEqual(a, b) });
  let prev: Map<string, NodeConnection> | null = null;
  effect(() => { const c = map(); const { onConnect, onDisconnect } = untracked(p);
    if (prev && prev !== c) { const n = c ?? new Map(); handleConnectionChange(prev, n, onDisconnect); handleConnectionChange(n, prev, onConnect); }
    prev = c ?? new Map(); });
  return computed(() => Array.from(map()?.values() ?? []));
}
```
- No aliasing problem: system `updateConnectionLookup` (system/src/utils/store.ts:760-776) `clear()`s the lookup and rebuilds fresh inner Maps on every `setEdges`, so `prev` and `next` are distinct objects, as in React.
- `selectNodeConnections` becomes a thin delegate taking React's param names (`{ id?, handleType?, handleId?, onConnect?, onDisconnect? }`), or is removed in favour of `injectNodeConnections` (breaking; preferred under the new policy because React has no service method).
- An effect callback runs during CD. If `onConnect`/`onDisconnect` write signals that is fine (`effect` allows signal writes in Angular ≥19).

### (d) Specs
- Inside a node component without `id`, the hook resolves through `NODE_ID`. Outside a node and without `id`, it throws the error014 text.
- `handleType` and `handleId` narrowing work.
- Adding an edge calls `onConnect` once with `[conn]`, and removing it calls `onDisconnect` once.
- No callbacks fire on initial mount.
- An unrelated edge change does not re-notify (equality).
- Changing `id` through a getter switches the node, and the switch itself fires the connect/disconnect diff, as React's effect does.

### (e) Risks
`effect` timing: the callback fires one CD after the change, not synchronously, which is the same as React's `useEffect`. Retire the generic-test override, then run `check:generic-tests`.

---

## G10 — `useNodesData`

(a) Upstream hooks/useNodesData.ts:25-54. The overloads are `(nodeId: string): Pick<'id'|'type'|'data'> | null` and `(nodeIds: string[]): Pick[]`. The ids are deduplicated through `new Set` (`useShallow`). It iterates the id set, pushes `{id, type, data}` for each node found in `nodeLookup`, and returns `isSingleId ? (data[0] ?? null) : data`, with `shallowNodeData` equality and a pubSub subscription per id.
(b) angflow ng-flow.service.ts:1140-1153: `selectNodesData(string | string[]): Signal<{...}[]>`. It **always returns an array** (even for a single id), keeps static ids, does not dedupe, and recomputes on `version()`.
(c) Proposed overloads (placed on the service, plus an optional `injectNodesData` mirror):
```ts
selectNodesData<N extends Node = NodeType>(nodeId: string | Signal<string>): Signal<DistributivePick<N,'id'|'type'|'data'> | null>;
selectNodesData<N extends Node = NodeType>(nodeIds: string[] | Signal<string[]>): Signal<DistributivePick<N,'id'|'type'|'data'>[]>;
// impl: const read = isSignal(arg) ? arg : () => arg;
// computed(() => { this.store.nodes(); const v = read(); const single = typeof v === 'string';
//   const out = []; for (const id of new Set(single ? [v] : v)) { const n = this.store.nodeLookup.get(id); if (n) out.push({ id: n.id, type: n.type, data: n.data }); }
//   return single ? (out[0] ?? null) : out; }, { equal: shallowNodeData })
```
Port `DistributivePick` if `@angflow/system` lacks it. Reading `nodes()` rather than `version()` avoids recomputing on drag frames, since data changes always replace node objects.
**Breaking:** single-id callers now get an object or `null` (examples/angular/.../nodes-data-updates-node.component.ts:22). `selectEdgesData` (:1398) is angflow-only (React has no `useEdgesData`); either keep it as an extension or align it with the same overloads.
(d) Specs: a single id returns the object, and a missing id returns `null`. An array returns objects in Set order with duplicates collapsed. A `Signal<string[]>` change switches the tracked ids. Dragging (position fast path) causes no re-notification. An `updateNodeData` notifies. Signal equality holds when an unrelated node changes.
(e) Risk: `shallowNodeData` must handle the null/object/array union (upstream's does).

---

## G11 — `updateNodeInternals` deferral

(a) Upstream hooks/useUpdateNodeInternals.ts:52-67 collects `domNode.querySelector('.react-flow__node[data-id="${id}"]')` **synchronously** into `{ id, nodeElement, force: true }`, then calls `requestAnimationFrame(() => updateNodeInternals(updates, { triggerFitView: false }))`. The store ignores `triggerFitView` (store/index.ts:184-211).
(b) angflow ng-flow.service.ts:1284-1301 is synchronous `store.updateNodeInternals(updates)`. Its selector is `[data-id="…"]` without a node class, so it **can match an edge's `<g data-id>`** when ids collide; the node renderer uses `.xy-flow__node` (container/node-renderer/node-renderer.component.ts:91,109).
(c) Keep the synchronous element collection and defer the store call: `if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => this.store.updateNodeInternals(updates)); else this.store.updateNodeInternals(updates);`. Use the selector `.xy-flow__node[data-id="${cssEscape(id)}"]`. Zoneless rule 3 applies: the rAF delays work and the store writes signals. Optionally accept `params?: { triggerFitView: boolean }` for type parity, ignored as upstream does.
(d) Specs, with fake rAF: after a call, nothing is measured synchronously; after the frame, `handleBounds` are updated. Handles added in the same tick as the call are picked up. A node id equal to an edge id resolves the node element. A missing element is a no-op.
(e) Risk: callers that await synchronous internals (the agent bridge?) — grep shows none in lib besides the service itself.

---

## G12 — fitView queued until measured

(a) Upstream useReactFlow.ts:295-305:
```ts
fitView: async (options) => {
  const fitViewResolver = optionsStore.getState().fitViewResolver ?? withResolvers<boolean>();
  optionsStore.setState({ fitViewQueued: true, fitViewOptions: options, fitViewResolver });
  batchContext.nodeQueue.push((nodes) => [...nodes]);
  return fitViewResolver.promise;
}
```
The drain points are `store.setNodes` (:149-151, `fitViewQueued && nodesInitialized`), `updateNodeInternals` (:199-205, unconditional when queued), and the BatchProvider no-change rAF branch (BatchProvider:59-69). `resolveFitView` (:76-114) uses `latestFitViewId`, resolves the shared resolver and clears it. If `panZoom` is null, it returns without resolving after the flag was already cleared, so **the promise hangs** (an upstream bug). Controls also go through the instance's `fitView` (additional-components/Controls/Controls.tsx:44,57), so the button is queued too.
(b) angflow store.fitView (store:955-971) runs `fitViewport` **immediately** against the current lookup. Callers are service.fitView (ng-flow.service.ts:133-135), the Controls fit button (components/controls/controls.component.ts:180) and the agent bridge (:761, :1241). The init-time queue already exists (`fitViewQueued`/`fitViewOptions`, store:291-292, drained in setNodes :499-505, updateNodeInternals :547-551 and setPanZoom :1003-1010). The shared resolver is `fitChains.fitView.resolver` (store:1221-1256).
(c) `FlowStore.queueFitView(options?): Promise<boolean>`:
```ts
const chain = this.fitChains.fitView; const r = (chain.resolver ??= createFitResolver());
this.fitViewQueued.set(true); this.fitViewOptions.set(options); this.nodeQueue.push((n) => [...n]); return r.promise;
```
`resolveFitView` → `runFitChain` reuses `chain.resolver`. `NgFlowService.fitView` calls `queueFitView`. Keep the immediate `store.fitView` internal (for example for `measureFitView`). **Deliberate deviation:** keep the `panZoom()` gate in setNodes and the `setPanZoom` drain, so the promise never hangs. It is an upstream bug, not an upstream design.
**Dependency:** this needs the G1 queue for the no-change rAF branch. Without G1, an equivalent is `queueMicrotask(() => requestAnimationFrame(() => fitViewQueued() && this.setNodes(this.nodes())))`.
(d) Specs: `addNodes(n); fitView()` makes the fit wait until n is measured (mock `updateNodeInternals`), then the promise resolves `true` and the transform covers n. `fitView()` with all nodes measured resolves after one rAF. Three `fitView()` calls in one tick return the same promise and run `fitViewport` once (the options of the last call win, because `setState` overwrites them). `fitView()` before panZoom resolves once panZoom is set (deviation test). With zero nodes it stays queued (`nodesInitialized` is false for `[]`, system utils/store.ts:265). The Controls fit button is queued too.
(e) Risk: the agent bridge's `fit_view` tools await the promise, so their latency grows by a frame. Their `{zoom, clamped, ended}` return contract is unchanged, but update AGENT_BRIDGE.md timing notes if they exist.

---

## G13 — selection-change subscribers

(a) Upstream:
- hooks/useOnSelectionChange.ts:47-62 appends `onChange` to `optionsStore.onSelectionChangeHandlers` on mount and filters it out on unmount (keyed by function identity).
- components/SelectionListener/index.tsx: the listener renders only `if (onSelectionChange || handlers.length > 0)` (:73-85). Its selectors read `nodeLookup`/`edgeLookup` for `selected` items, with equality `shallow(a.map(id), b.map(id))`, which is **order-sensitive and unsorted** (:17-44). Its `useEffect([selectedNodes, selectedEdges, onSelectionChange, …])` (:59-68) calls `onSelectionChange?.(params); handlers.forEach(fn => fn(params))`, re-reading both stores so the payload holds the current objects.
- **It fires on mount**, including the initial empty selection, and again whenever the `onSelectionChange` prop identity changes.
(b) angflow ng-flow.component.ts:798-813 uses an effect keyed on **sorted** ids and **suppresses the initial empty emission** (its comment claims this is React parity, but per the code above it is not). There is a single `(selectionChange)` output (:713, typed `Node[]`/`Edge[]` rather than generics) and no registration API. `selectSelectedElements()` (ng-flow.service.ts:1316-1321) has no equality, so it re-notifies on every nodes change (drag frames). The store's `selectedNodes`/`selectedEdges` (store:423-429) filter `nodes()`/`edges()`.
(c) Proposed change:
- `FlowStore.onSelectionChangeHandlers = signal<OnSelectionChangeFunc<NodeType, EdgeType>[]>([])`.
- `NgFlowService.onSelectionChange(fn): () => void`, plus an exported `injectOnSelectionChange({ onChange })` that registers through `DestroyRef`, matching React's hook shape.
- Move the listener effect into the ng-flow component (keeping it there), active when `(selectionChange)` has subscribers or handlers exist. Use React's equality: id arrays compared element-wise in order, taken from `nodeLookup` iteration order. Emit on the first run (the initial empty selection), then call the output and every handler with `{ nodes, edges }` read fresh.
- **Angular constraint:** an `output()` cannot cheaply report whether it has subscribers, so either always emit (simplest; React only gates for performance) or track handlers only.
- `selectSelectedElements` gets `{ equal: idArraysEqual }` (membership-only, like the listener). Alternatively remove it, since React has no such hook; prefer `injectOnSelectionChange` or `computed` over `selectedNodes`.
- Type the output with generics: `output<{ nodes: NodeType[]; edges: EdgeType[] }>`.
(d) Specs: the initial empty emission fires once after the first render. Selecting a node emits once, and dragging the selected node emits nothing more. Two registered handlers both receive the payload, and an unregistered one stops. Emission order follows lookup order (no sorting). The payload holds the current objects (after `updateNodeData` on a selected node, the next membership change carries the new data). The `selectSelectedElements` signal does not notify on drag.
(e) Risk: the "initial empty emit" is a behaviour change that hosts may notice. Verify it with React's example (`examples/react` UseOnSelectionChange) before committing to it.

---

## G14 — `useKeyPress` → exported `injectKeyPress()`

(a) Upstream hooks/useKeyPress.ts:48-149, `useKeyPress(keyCode: KeyCode | null = null, options = { target: document, actInsideInputWithModifier: true })`. Its options are `{ target?: Window|Document|HTMLElement|ShadowRoot|null; actInsideInputWithModifier?: boolean; preventDefault?: boolean }`. On keydown it suppresses the event inside inputs (unless a modifier is held and `actInsideInputWithModifier` is true), adds `event[key|code]`, and matches exactly (`keys.length === pressedKeys.size`). **On a match it calls `event.preventDefault()` unless `preventDefault === false`**, and only when a modifier is held or the target is not a BUTTON/A (:96-105); then it sets pressed. On keyup it uses a loose match: if the combination is held it releases and clears, otherwise it deletes the key. A `Meta` keyup clears the set (:122). It resets on window `blur` **and `contextmenu`** (:136-137). Parsing uses `'+'` splitting with the `'++'` trick.
(b) angflow:
- `utils/key-press.ts` `KeyPressTracker` is an internal, framework-free port of the matching. It differs in that a **lone `'+'` maps to the plus key** (upstream yields `['','']`, which never matches), and it has no `preventDefault` or reset handling (the KeyHandler directive does those itself: directives/key-handler.directive.ts:37-38, 105-116). It is not exported.
- `NgFlowService.selectKeyPressed` (:1332-1388) is a *different* algorithm: an any-subset match on both key and code, no exact count, no input suppression, no Meta clear, no `preventDefault`, no `contextmenu` reset. It needs a flow injector.
(c) Proposed change: export from public-api
```ts
export type InjectKeyPressOptions = { target?: Window | Document | HTMLElement | ShadowRoot | null; actInsideInputWithModifier?: boolean; preventDefault?: boolean; injector?: Injector };
export function injectKeyPress(keyCode: KeyCode | null | Signal<KeyCode | null> = null, options?: InjectKeyPressOptions): Signal<boolean>
```
Implementation: `inject(DOCUMENT)` (from `@angular/common`, per the Angular-19 memory note) and `DestroyRef`, with **no FlowStore**, so it works standalone. Re-create the `KeyPressTracker` when `keyCode` changes (an effect re-binds the listeners, like React's `[keyCode]` deps). Listeners: keydown/keyup on `target ?? document`, blur and contextmenu on `defaultView`, with SSR returning an inert `false` signal. The keydown match adds the React `preventDefault` rule (port the `composedPath()[0]` BUTTON/A check). Pressed state lives in a `signal` (rule 2). Then either remove `selectKeyPressed` (breaking; React has no service method) or make it `return injectKeyPress(keyCode, { injector: this.injector })`.
- Lone `'+'`: **decision**. Strict React parity means it never matches. angflow's fix is arguably an improvement; flag it to the user. This is not an Angular constraint.
(d) Specs (utils/key-press.spec.ts and a new inject-key-press.spec.ts): it works in a bare `TestBed` component with no `ng-flow`. `'Shift'` is true while held. `'Meta+s'` matches only with exactly those two keys held. Typing in an `<input>` does nothing, but `Meta+a` inside an input does with the default option and does not with `actInsideInputWithModifier:false`. A matched key `preventDefault`s, but not on a BUTTON without a modifier, and never with `preventDefault:false`. A Meta keyup clears stuck keys. Window blur and contextmenu reset. A `target` element scopes the listening. A `Signal` keyCode change re-binds.
(e) Risk: the KeyHandler directive keeps its own tracker usage; only the hook-level surface changes. Retire the generic-test overrides that exist only because of `selectKeyPressed`.

---

## G15 — options-store interception (DevTools ChangeLogger)

(a) Upstream example examples/react/src/examples/DevTools/DevTools/ChangeLogger.tsx:33-60 does `const onNodesChange = useOptionsStore(s => s.onNodesChange); const { optionsStore } = useReactFlowStoreApi();` and then `optionsStore.setState({ onNodesChange: (changes) => { userOnNodesChange(changes); log(changes) } })`, wrapping the user's handler exactly once (a ref guard). React provides no dedicated API; the public store-API hooks *are* the API.
(b) angflow `FlowStore.onNodesChange` and `onEdgesChange` are plain writable fields (store:372-373) set by ng-flow (ng-flow.component.ts:927-933). `injectFlowStore()` exists (utils/inject-flow-store.ts:13-19) but is **not exported** from public-api.ts.
(c) G18 (exporting `injectFlowStore`) is sufficient for a faithful port: `const store = injectFlowStore(); const user = store.onNodesChange; store.onNodesChange = (cs) => { user?.(cs); log(cs); }`. Once G1 lands, the queue calls `this.onNodesChange` too, so the logger sees setNodes diffs (React parity). Caveats to document:
  1. ng-flow assigns `store.onNodesChange` in its **constructor**, so a DevTools component inside `<ng-flow>` (a child) wraps after it, which works. A component *outside* (a sibling under `ng-flow-provider`) must wrap in `afterNextRender`.
  2. `detachFlow` only clears slots that still hold ng-flow's own handler (store:1159-1202). A wrapped slot survives ng-flow destroy, which is a stale-closure risk. Either document it, or make `detachFlow` clear unconditionally when the owner is the last flow.
  3. Unlike zustand there is no reactive "onNodesChange changed" signal. Not needed, because the field is set once.
  No middleware-based alternative is needed. Middleware is a different (transforming) API, and in React it does not see selection, dimension or remove changes anyway.
(d) Specs: wrapping `store.onNodesChange` in a child component logs drag, select and dimension changes, and after G1 also `setNodes` diffs. The `(nodesChange)` output still fires. ng-flow destroy plus re-create does not double-wrap.
(e) Risk: low. It is a documentation and export change.

---

## G17 — error002 (nodeTypes/edgeTypes identity change)

(a) Upstream container/GraphView/useNodeOrEdgeTypesWarning.ts:17-34 runs only in `process.env.NODE_ENV === 'development'`. In `useEffect([types])` it compares the **per-key values** of the previous and current maps (the union of keys), and `onError('002', errorMessages.error002())` fires on the first difference. It is called for both nodeTypes and edgeTypes (GraphView/index.tsx:108-109). It warns only when a component reference under a key changes, not on a mere new object with the same values.
(b) angflow: there is no `'002'` emit. `nodeTypes`/`edgeTypes` are signal inputs (ng-flow.component.ts:318-321).
(c) **It maps.** Angular template object literals (`[nodeTypes]="{ a: A }"`) are memoised pure functions, so a new object normally means changed contents, and class references are stable. Swapping a component under a key destroys and recreates every node of that type through `ngComponentOutlet`, the same cost React warns about. A typical Angular trigger is a getter or method returning `{...}` (`[nodeTypes]="getTypes()"`) where a value differs, or a conditional component. Port verbatim:
```ts
// ng-flow.component.ts constructor
const warnTypesChange = (read: () => Record<string, unknown>) => { let prev = untracked(read);
  effect(() => { const next = read(); if (!isDevMode()) return;
    for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) if (prev[k] !== next[k]) { this.store.onError()?.('002', errorMessages.error002()); break; }
    prev = next; }); };
warnTypesChange(() => this.nodeTypes()); warnTypesChange(() => this.edgeTypes());
```
`isDevMode()` stands in for `NODE_ENV === 'development'`. The default `{}` is shared, like React's `emptyTypes`. Running inside an effect is fine, and onError emits `(error)` (deferral is not needed because this is not inside a template binding).
(d) Specs: the same object gives no error. A new object with the same values gives no error (React parity). Changing a value under an existing key, or adding a key, gives `(error)` `{id:'002'}` once per change. In prod mode (`enableProdMode` is not available in vitest, so mock `isDevMode`) it does not fire. Edge types behave the same way.
(e) Risk: the node-template map (`nodeTemplateMap`, from `<ng-template ngFlowNodeType>`) is angflow-only; do not warn on it.

---

## G18 — export `injectFlowStore()`

(b) It is already implemented (utils/inject-flow-store.ts:13-19) together with `injectNgFlowService`. Only `FlowStore` (the class) is exported (public-api.ts:51).
(c) Export `injectFlowStore` (and `injectNgFlowService`) from public-api. Document the following as **readable public state**, by analogy with React's `use*Store` slices:
- **Graph (nodes/edges stores):** `nodes`, `edges` (signals), `nodeLookup`, `parentLookup`, `edgeLookup`, `connectionLookup` (mutable Maps: read-only by contract; reactive via `version()`/`nodes()`/`edges()`), `version`, `nodesInitialized`, `hasDefaultNodes`, `hasDefaultEdges`, `selectedNodes`, `selectedEdges`, `visibleNodes`, `visibleEdgeIds`, `displayEdges` (angflow collapse), `collapsedHiddenIds`.
- **Viewport store:** `transform`, `viewport`, `width`, `height`, `minZoom`, `maxZoom`, `translateExtent`, `panZoom`, `domNode`.
- **Connection store:** `connection`, `connectionInProgress`, `rawConnection` (unstable), `connectionClickStartHandle`.
- **Selection store:** `userSelectionActive`, `userSelectionRect`, `nodesSelectionActive`, `multiSelectionActive`, `selectionKeyActive`, `selectionInProgress`.
- **Interaction flags (angflow extras):** `paneDragging`, `nodeDragging`, `nodeResizing`, `gestureActive`, `panActivationKeyActive`, `zoomActivationKeyActive`.
- **Options (read-only mirrors of inputs):** `rfId`, `nodeOrigin`, `nodeExtent`, `snapGrid`, `snapToGrid`, `nodesDraggable`, `nodesConnectable`, `nodesFocusable`, `edgesFocusable`, `elementsSelectable`, `edgesReconnectable`, `elevateNodesOnSelect`, `elevateEdgesOnSelect`, `selectNodesOnDrag`, `connectionMode`, `connectionRadius`, `connectOnClick`, `defaultEdgeOptions`, `defaultMarkerColor` (new), `zIndexMode`, `onlyRenderVisibleElements`, `ariaLabelConfig`, `debug`, `lib`, `fitViewQueued`, `fitViewOptions`, the `autoPan*`, `nodeDragThreshold`, `connectionDragThreshold`, `paneDragThreshold`, `noDragClassName`, `noWheelClassName`, `noPanClassName`, `edgeMode` and `animate`.
- **Writable by contract (React allows `optionsStore.setState`):** the callback fields `onNodesChange`, `onEdgesChange`, `onConnect*`, `onNodeDrag*`, `onSelectionDrag*`, `onNodesDelete`, `onEdgesDelete`, `onDelete` and `onBeforeDelete` (G15).
- **Internal (do not document):** `batch`/`bumpVersion`, `triggerNodeChanges`/`triggerEdgeChanges` (React exposes `emitNodeChanges` through the store API but does not document it; mark these `@internal`), `getStoreItems`, `handleDataRegistry`/`register…`, tweens, `fitChains`, `detachFlow`/`reset`, `FLOW_CALLBACKS`, `nodeTemplates`/`host*TypeNames` (agent bridge), `nodesChangeMiddleware` maps, and the queues (G1).
(d) Specs: an export smoke test (`public-api` exposes `injectFlowStore`), and the generic type flows through (a type test in types/node-props.spec.ts style).
(e) Risk: documenting `nodeLookup` as readable freezes its shape (InternalNode), the same commitment React makes.

---

## Other React 13 instance / hook API angflow lacks or diverges on (brief)
- `useNodesState` / `useEdgesState` (hooks/useNodesEdgesState.ts) have no angflow helper. A possible addition is `nodesState(initial)` returning `[signal, onNodesChange]`.
- `useOnViewportChange({ onStart, onChange, onEnd })` (hooks/useOnViewportChange.ts) is missing; angflow has `selectViewport()` and the `(moveStart/move/moveEnd)` outputs only, with no registration helper.
- `useConnection(selector?)`: angflow has a `connection` signal but no selector parameter (a `computed` suffices; document it).
- `useStore`-style selectors: React 13 exports `useOptionsStore`, `useReactFlowStoreApi`, `useViewportStore`, `useConnectionStore`, `useNodesStore`, `useEdgesStore`, `useSelectionStore`, `useShallow` and `useEqualSelector` (index.ts:20-30). G18 covers these through `injectFlowStore()` plus `computed(…, { equal })`.
- `useNodeId` corresponds to the `NODE_ID` token (present). `useNodes`/`useEdges`/`useNode`/`useEdge`/`useInternalNode(s)` correspond to service signals (present).
- `experimental_useOnNodesChangeMiddleware(fn)`/`…Edges…` are keyed by a Symbol per call site. angflow's `onNodesChangeMiddleware(id, fn)` is keyed by a string. Align with an `injectOnNodesChangeMiddleware(fn)` that uses a Symbol and DestroyRef.

## Divergences noticed (existing angflow API vs React 13) — realignment candidates
- **D1** `getNodes()`, `getEdges()` and `toObject()` return live store references (ng-flow.service.ts:214-221, 809-811, 1126-1132). React returns shallow copies (`{...n}`, useReactFlow.ts:133-165). `getNodes(ids?)` is an angflow extension.
- **D2** `getIntersectingNodes(node, partially)` and `isNodeIntersecting(node, area, partially)` (ng-flow.service.ts:1025-1087) take only a full Node. React takes `Node | { id } | Rect`, plus an optional `nodes` list (useReactFlow.ts:207-251). It uses `nodeToRect` with `nodeOrigin` and `getOverlappingArea`: partial means `area > 0`, full means the overlap is ≥ either rect's area. angflow counts edge-touching rects as intersecting and ignores `nodeOrigin`.
- **D3** `getNodesBounds(nodes: NodeType[])` vs React `(NodeType | InternalNode | string)[]`.
- **D4** A string `markerStart`/`markerEnd` is used as a raw URL; React treats it as a marker id (see G4).
- **D5** `updateNode*`/`updateEdge*` are synchronous Svelte-style split changes; React queues them as `replace` changes (G1 §5, a user decision).
- **D6** Custom-edge inputs omit `style` (edge-renderer.component.ts:568-599), which React `EdgeProps` includes.
- **D7** The `EDGE_ID` token is exported but never provided to custom edges.
- **D8** The handle connect order (handle output before the flow `(connect)`) is the reverse of React's, and the connect payload lacks `defaultEdgeOptions`.
- **D9** The `updateNodeInternals` selector `[data-id]` is ambiguous with edges, and it is not deferred.
- **D10** `(selectionChange)`: the ids are sorted, the initial empty emission is suppressed, and the payload is non-generic.
- **D11** Middleware applies to every changeset (selection, dimensions, remove, add), whereas React applies it only to the setNodes queue and drag positions; edge middleware in React is dead code. **Decision:** narrow to React's scope, or keep angflow's broader scope as a deliberate superset. Note the upstream edge-middleware bug when deciding. Its registration is also a string id rather than a Symbol and is not `experimental_`.
- **D12** `selectNodesData` returns an array for a single id; React returns an object or `null`.
- **D13** `selectKeyPressed` uses a different matching algorithm from upstream (see G14). `KeyPressTracker` treats a lone `'+'` differently.
- **D14** Box selection (container/pane/pane.component.ts:239-246) never selects connected edges. React selects every edge connected to the box-selected nodes, honouring `edge.selectable ?? defaultEdgeOptions.selectable ?? true`, and emits only when a set changes (container/Pane/index.tsx:242-263).
- **D15** The `defaultEdgeOptions` sync effect ignores `undefined` (ng-flow.component.ts:866-871), so options cannot be cleared.
- **D16** React's edge queue emits an empty `EdgeChangeset` in controlled mode, and its node queue skips the emit when empty. angflow has no queue yet (G1).
- **D17** `NgFlowService.batch()` has no React counterpart; it becomes redundant with the G1 queue.
- **D18** React's `fitView` before panZoom hangs its promise; angflow's drain-on-setPanZoom is better. Keep it as a deliberate deviation (G12).
- **D19** Generic-test overrides that exist only because of these gaps (examples/angular/src/app/generic-tests/overrides/nodes/components/{connection-updates,nodes-data-updates}-node.component.ts, and others for keyPress and selection) should be retired as the gaps close, with `pnpm --filter angular-examples run check:generic-tests` run afterwards.

## G16 dependency summary
G1 queue apply step (`hasDefaultNodes` gate vs always-apply), G1 middleware-vs-`next` in uncontrolled mode, G15 (what the logger sees is unaffected), G5 (unaffected: React bypasses the pipeline), and the behaviour of flows with no node bindings after setNodes.
