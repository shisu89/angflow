# E2a: controlled vs uncontrolled, ported from React

Read-only research, 2026-11-27. Repo at `0a226ad64`.
Policy (user): port React's store behaviour as closely as possible. Breaking changes are acceptable. Don't keep angflow divergences for compatibility; list what has to migrate.

Paths: `R/` = `packages/react/src`, `S/` = `packages/system/src`, `A/` = `packages/angular/src/lib`, `EX/` = `examples/angular/src`.

---

## 1. React reference, end to end

### 1.1 Which mode you are in
- `R/store/initialState.ts:79-80`: `storeNodes = defaultNodes ?? nodes ?? []` (same for edges). The initial lookup is adopted from whichever array is present.
- `R/store/initialState.ts:114-115`: `hasDefaultNodes: defaultNodes !== undefined`, `hasDefaultEdges: defaultEdges !== undefined`. Nodes and edges are decided **independently**.
- `R/store/index.ts:167-178` `setDefaultNodesAndEdges(nodes?, edges?)`: calls `setNodes`/`setEdges` and sets the flags to true. `StoreUpdater` calls it once on mount (`R/components/StoreUpdater/index.tsx:107-117`). The unmount cleanup calls `reset()` (`store/index.ts:464-477`), which restores the initial options, so the flags go back to false.
- `StoreUpdater` (`:119-152`) diffs props by reference and calls `setNodes(props.nodes)` / `setEdges(props.edges)` (`:129-130`) whenever the `nodes`/`edges` prop identity changes. It skips `undefined` (`:127`). This is the **only** way controlled data reaches the store.

### 1.2 What `hasDefaultNodes` / `hasDefaultEdges` gate (the whole list)
| Site | Gate |
|---|---|
| `store/index.ts:268-288` `emitNodeChanges` | `if (hasDefaultNodes) setNodes(new NodeChangeset(changes).applyTo(nodes))`. Then **always** `onNodesChange?.(changeset)`. |
| `store/index.ts:289-309` `emitEdgeChanges` | Same pattern for edges. |
| `components/BatchProvider/index.tsx:52-54` (node queue) | `if (hasDefaultNodes) setNodes(next)`. The diff changes are emitted to `onNodesChange` in **both** modes (`:57-58`). |
| `BatchProvider/index.tsx:83-91` (edge queue) | `if (hasDefaultEdges) setEdges(next); else if (onEdgesChange) emit diff`. In uncontrolled mode the edge queue emits **nothing**, which is asymmetric with nodes. |
| `components/Handle/index.tsx:120-134` `onConnectExtended` | `if (hasDefaultEdges) setEdges(addEdge({...defaultEdgeOptions, ...params}, edges, {onError}))`. Then `onConnect(edgeParams)`. |

Nothing else reads the flags. Reconnect (`EdgeWrapper/EdgeUpdateAnchors`) only calls `onReconnect`. It never applies anything, in either mode.

### 1.3 `emitNodeChanges` / `emitEdgeChanges` (formerly `triggerNodeChanges`)
`store/index.ts:268-309`. One changeset instance is built. In uncontrolled mode it is applied with `applyTo` and passed to `setNodes` (an immutable `adoptUserNodes(checkEquality: true)`). It is then emitted. There is **no middleware** here, **no in-place fast path**, and React never mutates user nodes.

### 1.4 Who emits through it
- **Drag**: XYDrag computes positions on its own **copies**. `S/xydrag/utils.ts:56-68` builds `dragItems` with a fresh `internals: { positionAbsolute }`. `S/xydrag/XYDrag.ts:207-217` writes `dragItem.position` / `dragItem.internals.positionAbsolute` and calls `updateNodePositions(dragItems, true)`. The lookup is **not** touched. `store/index.ts:212-267` `updateNodePositions` builds `position` changes (with `dragging`), clamps for `expandParent`, adds `handleExpandParent` changes (`:255-260`), updates the in-progress connection's `from` (`:235-238`), runs **`onNodesChangeMiddlewareMap`** (`:262-264`) and calls `emitNodeChanges`. **In controlled mode, nothing moves until the host applies the changes and passes `nodes` back.**
- **Measurement**: `store/index.ts:184-211` `updateNodeInternals`. The system's `updateNodeInternals` **mutates `nodeLookup` directly** (`measured`, `handleBounds`, absolute positions) in both modes. The store then calls `nodesStore.setState({})` (a notify with the same array), `publishNodes`, and `emitNodeChanges(dimensionChanges)`. So **`measured` is always live internally**. Applying the dimension change only writes `measured` into the user array.
- `measured` survives controlled round-trips: `S/utils/store.ts:293-296` in `adoptUserNodes` uses `userNode.measured?.width ?? internalNode?.measured?.width` (same for height), and `parseHandles(userNode, internalNode)` keeps handle bounds. A host that drops `measured` does **not** reset it. Unchanged user objects are reused as-is (`:283-284`, `checkEquality`).
- **Selection**: `addSelectedNodes` / `addSelectedEdges` / `unselectNodesAndEdges` / `resetSelectedElements` (`store/index.ts:311-406`) only build `select` changes and call `emit*`. In controlled mode a click selects nothing until the host applies. Pane marquee (`R/container/Pane/index.tsx:241-264`) also selects connected edges, and it emits only when the id set changed (`areSetsEqual`).
- **Resize**: `R/additional-components/NodeResizer/NodeResizeControl.tsx:85,155,167` calls `emitNodeChanges` (position + dimensions).
- **Delete**: `R/hooks/useReactFlow.ts:166-201` `deleteElements` runs `getElementsToRemove`, then `onEdgesDelete` + `emitEdgeChanges(remove)`, then `onNodesDelete` + `emitNodeChanges(remove)`, then `onDelete`.
- **Viewport**: `panBy`/`setCenter`/zoom (`store/index.ts:432-456`) never touch nodes.

### 1.5 Instance writes go through the batch queue (`useReactFlow` + `BatchProvider`)
- `useReactFlow.ts:71-77` `setNodes(payload)` / `setEdges(payload)` push the array or updater function onto a queue. `addNodes`/`addEdges` (`:143-150`) push `nodes => [...nodes, ...new]`. `updateNode`/`updateEdge` (`:98-130`) push a `prev.map(...)` updater. `updateNodeData`/`updateEdgeData` (`:253-287`) go through `updateNode`/`updateEdge`. `changeParent` (`:263-276`) calls `updateNode` (via system `changeParentNode`). `fitView` (`:295-305`) pushes `nodes => [...nodes]` to force a flush.
- The queue (`BatchProvider/useQueue.ts:36-44, 49-61`) is flushed in a **layout effect before the next render**. It is asynchronous with respect to the caller: `getNodes()` right after `addNodes()` returns the old array. Several calls in one tick compose, because each updater receives the previous queued result (`BatchProvider/index.tsx:38-41`).
- Node flush (`:28-70`): `next = fold(queue)`, then `changes = getElementsDiffChanges({ items: next, lookup: nodeLookup })` (`R/utils/changes.ts:32-62`, which yields `add` / `replace({...item})` / `remove`), then node middleware. If uncontrolled, `setNodes(next)`. **The applied value is `next`, not the middleware output**, so middleware only affects what the host sees. Then `onNodesChange(new NodeChangeset(changes))` if there are changes, or a rAF `setNodes(nodes)` when only a fit is queued.
- Edge flush (`:74-92`): no middleware. `onEdgesChangeMiddlewareMap` is registered (`R/hooks/useOnEdgesChangeMiddleware.ts`) but **never consumed** anywhere in React.
- `updateNode` therefore emits **`replace`** changes from the diff. It does not split into Svelte-style `position`/`data`/`update` changes.

### 1.6 Corner cases (confirmed from code)
- **`nodes` bound, no `onNodesChange`**: every interaction emits into nothing and the store is never written, so the flow is **frozen** (no drag, select, resize, delete, add or update). Measurement still updates the lookup internally (§1.4), so edges and `fitView` stay correct.
- **Neither `nodes` nor `defaultNodes`**: the store starts empty and `hasDefaultNodes` is false. `instance.addNodes()` emits `add` changes and nothing renders. You must pass `defaultNodes={[]}` to use the instance in uncontrolled mode.
- **Both bound**: `hasDefaultNodes` is true, so changes apply internally, *and* any change to the `nodes` prop identity overwrites the store.

### 1.7 Svelte 1.0 (for comparison)
`packages/svelte/src/lib/store/initial-store.svelte.ts:190-239`: changes are queued per **microtask** (`queueMicrotask`, `:195`). The flush calls `onnodeschange(changes)` **first** and then **always** applies `changes.applyTo(this.nodes)` unless the handler emptied the changeset. Nodes are `$bindable`, so there is no controlled/uncontrolled split: the handler can veto, and the library always applies. angflow today is a hybrid: it always applies, but before emitting (React's order without React's gate). `NgFlowService.updateNode` splits changes the way Svelte does.

---

## 2. angflow today

### 2.1 How data reaches the store
- `A/container/ng-flow/ng-flow.component.ts:296-310`: `nodesModel` (alias `nodes`, default `undefined`), `edgesModel`, `defaultNodes`, `defaultEdges`.
- `:750-767`: effects call `store.setNodes(nodes)` / `store.setEdges(edges)` when the input identity changes (`lastNodesRef` guard) and skip `undefined`. This is the equivalent of StoreUpdater.
- `:985-991` `ngOnInit`: `if (defaultN || defaultE) store.setDefaultNodesAndEdges(defaultN, defaultE)`.
- `:927-929`: `store.onNodesChange = c => this.nodesChange.emit(c)` is **always installed**, so the store cannot tell "no handler". There is no public way to count `OutputEmitterRef` listeners. This is not needed for nodes, which React never gates on handler presence.
- **Uncontrolled detection**: `A/services/flow-store.service.ts:176-177` `hasDefaultNodes`/`hasDefaultEdges` signals are set at `:514-523`. Nothing reads them: the state is dead today (the only other hit is the `types/store.ts:45-46` interface). `reset()` (`:1204-1215`) does not clear them.

### 2.2 Every place that applies changes internally
**FlowStore (`A/services/flow-store.service.ts`)**
1. `triggerNodeChanges` `:742-871`:
   - The middleware loop runs on **every** changeset (`:746-750`), not only drag and batch as in React.
   - **Fast path** for all-`position` changesets (`:756-860`) writes `internalNode.position`, `internals.positionAbsolute`, `dragging` **and mutates the user's node object in place** (`:819-832`, `userNode.position = …`, `userNode.dragging = …`). It optionally runs `updateAbsolutePositions`, `bumpVersion`, `nodes.set([...currentNodes])`.
   - The full path `:862-864` calls `setNodes(changeset.applyTo(this.nodes()))` unconditionally, then emits (`:870`).
2. `triggerEdgeChanges` `:873-892`: middleware (angflow-only; React never consumes edge middleware), then `setEdges(changeset.applyTo(edges()))` unconditionally, then emit.
3. `updateNodeInternals` `:526-562`: lookup mutation (same as React) plus an extra `updateAbsolutePositions`, `nodes.update(n => [...n])` (array churn; React only notifies) and `bumpVersion`, then `triggerNodeChanges(dimensions)`, which **writes `measured` into user nodes**.
4. `updateNodePositions` `:565-628`: same as React, minus middleware (that runs in trigger), plus angflow's tween cancel and the `nodeDragging` flag.
5. Tween loop `:640-720`: emits `position` changes per rAF (`:703`) and so takes the fast path.
6. Selection: `addSelectedNodes` `:894`, `addSelectedEdges` `:905`, `unselectNodesAndEdges` `:916-934`, `resetSelectedElements` `:1103`. All route through trigger, so they are applied.

**NgFlowService (`A/services/ng-flow.service.ts`)**: synchronous, with no queue.
- `setNodes` `:263-265` / `setEdges` `:814-816` call `store.setNodes/setEdges` **directly, with no changes emitted at all**. In controlled mode the host's array goes stale and the host's next `[nodes]` reassign silently reverts the write. This is a latent bug, and it hits FlowHistory and the bridge's `set_nodes`, undo and rollback.
- `addNodes` `:268-272`, `addEdges` `:819-823` → `trigger*(add)`.
- `updateNode` `:286-314` (Svelte split into `position`/`data`/`update`, `allowFastPath:false`), `updateNodeData` `:329-344`, `updateEdge` `:834-857`, `updateEdgeData` `:865-880` → trigger.
- `changeParent` `:357-367` → `updateNode`.
- angflow-only APIs that **read the store back after writing**:
  - `sizeGroupToChildren` `:382-406`: `updateNode`, then `setNodePositions`.
  - `groupNodes` `:417-459`: `batch{ addNodes(group); updateNode(parentId)… }`, then `setNodePositions`, which **filters `nodeLookup.has(id)` (`:620`) and so needs the group already adopted**.
  - `setNodeGroup` `:470-488`.
  - `dissolveGroup` `:505-565`: a reparent `replace`, then `deleteElements`, which reads `store.nodes()` to compute the cascade. **If the reparent is not applied yet, the children are deleted together with the group.** Then `restore()` reads `getNode`.
  - `setNodeCollapsed` `:586-591`.
  - `setNodePositions` `~:612-640` (trigger or tween).
  - `applyLayout` `~:700-735`.
  - `setSelection` `:894-915` (unselect, then select, inside `store.batch`).
- `deleteElements` `:989-1020` matches React: `getElementsToRemove`, then `on*Delete`, then `trigger*(remove)`.

**Components and directives** (all through trigger, all applied today):
- `components/node-resizer/node-resizer.component.ts:300,307`
- `components/selection-box/selection-box.component.ts:223` (arrow keys, `updateNodePositions`)
- `directives/key-handler.directive.ts:122,172,187-188,234` (unselect, delete, select-all, arrow keys)
- `container/node-renderer/node-renderer.component.ts:335-395`
- `container/edge-renderer/edge-renderer.component.ts:678-712`
- `container/pane/pane.component.ts:246`: emits `addSelectedNodes` on **every pointer move** with no set-equality guard and without connected edges, unlike React's Pane.
- `directives/drag.directive.ts:97`
- `components/controls/controls.component.ts:199`
- `container/ng-flow/ng-flow.component.ts:1175`

**Connect** (`components/handle/handle.component.ts:212-215, 299-302`; `ng-flow.component.ts:936-938`): only emits `(connect)`. It **never adds an edge in uncontrolled mode** (React does when `hasDefaultEdges`), and it does not merge `defaultEdgeOptions` into the payload.

**FlowHistoryService** (`A/services/flow-history.service.ts:47-63`): snapshot from `store.nodes()`. `restore` calls `service.setNodes/setEdges`, a direct store write, so in a controlled host undo is overwritten by the host's next reassign (latent bug).

**Agent bridge** (`A/agent/agent-bridge.service.ts`): every mutating tool goes through NgFlowService (list in §4.3). `apply_changes` (`:957-1042`) relies on synchronous apply throughout.

**Utility**: `A/utils/changes.ts` `applyDimensionChanges` (exported at `public-api.ts:62`) has no React equivalent. Its premise ("re-emitting nodes that don't carry `measured` resets the stored dimensions", `packages/angular/README.md:282-298`) is **false** given the `adoptUserNodes` fallback in §1.4.

---

## 3. Proposed design (closest React port)

### 3.1 FlowStore
1. **Rename** `triggerNodeChanges`/`triggerEdgeChanges` to `emitNodeChanges`/`emitEdgeChanges` (React 13 / xyflow 1.0 names), and update the `getStoreItems` boundary at `flow-store.service.ts:1366-1374`.
2. `emitNodeChanges(changes)`, verbatim from `R/store/index.ts:268-288`:
   ```ts
   if (!changes.length) return;
   const changeset = new NodeChangeset<NodeType>(changes);
   if (this.debug()) console.log('Angular Flow: queue node changes', changes);
   if (this.hasDefaultNodes()) this.setNodes(changeset.applyTo(this.nodes()));
   this.onNodesChange?.(changeset);
   ```
   - No middleware here.
   - **Delete the fast path** and the `allowFastPath` option. React never mutates user nodes in place. With the fast path gone, the shallow-clone workarounds in FlowHistory (`:47-49`) and the bridge (`:332-342`, `:994-1002`) can also go.
   - `emitEdgeChanges` is the same, gated on `hasDefaultEdges`.
3. **Middleware**: run `nodesChangeMiddleware` only in `updateNodePositions` (before emit) and in the node batch-queue flush. `edgesChangeMiddleware` / `NgFlowService.onEdgesChangeMiddleware` is dead in React. Per policy, either drop it or keep it registered but unconsumed. Recommend dropping it, or keeping it only in the edge queue if parity is not strict. *(Open question Q6.)*
4. **Drag fast path in controlled mode**: React has none. During a drag the lookup is **not** updated internally. Each frame goes `emit`, then the host applies, then `[nodes]` changes, then the input effect, then `setNodes` (`adoptUserNodes`, `checkEquality`). XYDrag works from its own `dragItems` copies (`S/xydrag/utils.ts:56-68`), so a frame-late lookup is harmless. This matches React: React re-renders, then StoreUpdater calls `setNodes`.
5. `updateNodeInternals`: keep the system mutation and the `fitViewQueued` handling. Replace `nodes.update(n => [...n])` with `bumpVersion()` only (React's `nodesStore.setState({})`). Then call `emitNodeChanges(dimensionChanges)`. Check whether the extra `updateAbsolutePositions` call is still required after the system's `updateNodeInternals`, and drop it if not. Dimension changes then reach user nodes only in uncontrolled mode or when the host applies them. `measured` stays live internally either way.
6. **Selection**: unchanged code. It emits only, so controlled hosts must apply. Port React Pane's `areSetsEqual` guard and connected-edge selection into `pane.component.ts:246` (a related divergence that affects controlled-mode emit volume).
7. **Batch queue** (port `BatchProvider` into FlowStore, or into an `NgFlowService`-owned helper):
   - `nodeQueue` / `edgeQueue` of `T[] | (prev: T[]) => T[]`.
   - `push` schedules one flush per tick with `queueMicrotask`. This is the Angular analogue of React's pre-render layout effect and is the same mechanism Svelte uses. It is zoneless-safe: rule 3 allows timers that delay work, and the flush only writes signals.
   - Node flush = `R/components/BatchProvider/index.tsx:28-70` verbatim: fold, then `getElementsDiffChanges` (port `R/utils/changes.ts:32-62` into `A/utils/changes.ts`, replacing `applyDimensionChanges`), then middleware, then `if (hasDefaultNodes) setNodes(next)`, then emit if there are changes, or rAF `setNodes(nodes)` when only `fitViewQueued` is set.
   - Edge flush = `:74-92` verbatim, including "uncontrolled edges emit nothing".
   - Expose `flushQueues()` (internal) so `store.batch()` end, tests and the bridge can drain synchronously.
8. **Connect**: port `R/components/Handle/index.tsx:120-134`: `edgeParams = {...defaultEdgeOptions, ...params}`; `if (hasDefaultEdges) setEdges(addEdge(edgeParams, edges, {onError}))`; then emit `(connect)` with `edgeParams`. This applies to both the drag and the click-connect paths in `handle.component.ts`.
9. `reset()`: also reset `hasDefaultNodes`/`hasDefaultEdges` to false, as React does via `initialState`.

### 3.2 NgFlowService (port `useReactFlow`)
- `setNodes`/`setEdges` accept an array or an updater and push to the queue. This **changes them from direct store writes to change-emitting writes**, which fixes the latent controlled-mode bug.
- `addNodes`/`addEdges` push `prev => [...prev, ...new]`.
- `updateNode`/`updateEdge` push a `prev.map(...)` updater with `{...node, ...patch}` or replace. This emits **`replace`** changes (via the diff) and drops the Svelte split and `allowFastPath:false`.
- `updateNodeData`/`updateEdgeData` go through `updateNode`/`updateEdge`. `changeParent` is a verbatim port. `deleteElements` is unchanged: emit-based and synchronous in uncontrolled mode, as in React.
- `fitView` keeps angflow's resolver, but its trigger becomes a queue push (React `:295-305`).
- angflow-only helpers must stop reading back after writing. Each one should compute everything up-front from the current lookup and issue **one** write:
  - `setNodePositions(no animate)`: `emitNodeChanges(position changes)`, the same path as the keyboard arrows.
  - Tween: unchanged (emits per frame).
  - `setNodeCollapsed`: `updateNode(id, {collapsed})`.
  - `groupNodes` / `sizeGroupToChildren` / `setNodeGroup`: one `setNodes(prev => …)` updater that adds the group, reparents and repositions the members in a single array. Absolute→relative math comes from the current lookup and the group box computed up-front. No `nodeLookup.has()` filter on the new group.
  - `dissolveGroup`: compute the deletion set **before** reparenting, using `getElementsToRemove` on a locally reparented copy, so the cascade cannot hit children. Then emit the reparent `replace` changes and the `remove` changes. Veto/restore stays as is but must compute from the captured `raw` data, not from `getNode` read-backs.
- `setSelection`: unchanged (emits).

### 3.3 Semantics table
| Setup | Interaction / API write | Store | `(nodesChange)` |
|---|---|---|---|
| `[defaultNodes]` | any | applied internally (sync for emit paths, microtask for queue paths) | emitted (informational) |
| `[nodes]` + handler that applies | any | updated when the host rebinds `[nodes]` (next CD) | emitted, host applies |
| `[nodes]`, no handler / no apply | any | **frozen**. Only `measured`/handle bounds update internally | emitted into the void |
| neither bound (incl. bare `FlowStore`/`NgFlowProvider` with no flow) | any | stays empty. API writes are no-ops | emitted |
| both bound | any | applied internally, and `[nodes]` identity changes overwrite | emitted |

### 3.4 Docs and JSDoc to rewrite
- `ng-flow.component.ts:85-110` (class doc), `:286-312` (inputs) and `:600-612` (outputs: "angflow has already applied it internally" becomes "applied internally only in uncontrolled mode; in controlled mode you must apply it").
- `packages/angular/README.md:282-298`: delete the "Controlled mode and `measured`" section and `applyDimensionChanges`.
- `packages/angular/README.md:320`: "angflow applies changes before emitting, as React Flow does…" becomes "in uncontrolled mode changes are applied before emitting; in controlled mode nothing is applied".
- Root `README.md:181-186`: add the "nodes frozen without handler" note and the `defaultNodes={[]}` requirement for instance writes.
- `types/general.ts:43,55` snippets are fine.

---

## 4. IMPACT (what breaks or changes behaviour)

### 4.1 `examples/angular` (53 gallery examples + kitchen-sink + zoneless app)
- A grep of every file containing `<ng-flow` (55 hosts) shows:
  - **55/55 bind `[nodes]`**, **0 use `[defaultNodes]`/`[defaultEdges]`**.
  - Every host with a `(nodesChange)`/`(edgesChange)` handler applies it with `changes.applyTo(...)`: about 51 node handlers and 49 edge handlers. Forms used: `this.nodes = changes.applyTo(this.nodes)`, or `signal.update(...applyTo)`.
  - 2 examples bind nodes only: `backgrounds`, `drag-threshold`.
  - **No example relies on the internal apply for the main flow.** All of them are already controlled hosts in React style.
- **Behaviour changes to check**:
  - **Edges added on connect**: in a controlled host the edge appears only if the host handles `(connect)` (`addEdge`). Grep every example that binds `[edges]` without a `(connect)` handler. Today connect never adds an edge internally either, so nothing regresses. Only the uncontrolled path gains behaviour.
  - Service writes now emit and are applied by the host on the next CD. This affects:
    - `set-nodes-batching` (`:93-98`, six `updateNode` calls in one tick; with the queue they compose as in React, while today each call reads `store.nodes()`).
    - `update-node` (`:80-105`).
    - `kitchen-sink/nodes.ts:166-177` (`updateNodeData`, `deleteElements`, `getNode` then `addNodes`).
    - `floating-tidy` (`applyLayout`).
    - `layouting`, `save-restore`, `stress`, `agent-bridge`, `agent-chat`. Grep these for service write-then-read sequences.
  - The changeset type mix changes: `updateNode` now emits `replace` instead of `position`/`data`/`update`. The kitchen-sink event log and any example that inspects `getByType('data')` will show different entries.
  - Drag goes through the full adopt path every frame. Perf check: `stress` (25×25 = 625 nodes, `stress.component.ts:19`) and `zoneless/seed-graph-200.ts`.
- **Generic-tests host** (`EX/app/generic-tests/generic-test-host.component.ts:47-97`, used by upstream Playwright via `FRAMEWORK=ng`):
  - It is controlled, and it mirrors React's `examples/react/src/generic-tests/Flow.tsx:27-37`: `applyTo` on nodes and edges, `addEdge` on `connect`, `reconnectEdge` on `reconnect`. So it already has exactly the React contract, and **e2e semantics become identical to React**.
  - The upstream configs never use `defaultNodes`.
  - Overrides that change outcome:
    - `overrides/nodes/components/nodes-data-updates-node.component.ts:48-58` (`flow.setNodes`, `updateNodeData`) and `connection-updates-node.component.ts:47-53` (`flow.setEdges`) **now round-trip through the host**. Today the store is written directly and the host signal goes stale (latent bug). Expect these tests to pass with more fidelity. Re-run `nodes-data-hooks.spec.ts` and `connection-hooks.spec.ts`.
  - `known-failures.ng.ts` is currently empty. Rerun the full ng e2e set (14 routes: 11 generic + `backgrounds`, `color-mode`, `measurement-race`).
- `EX/app/generic-tests/flow-props.ts`: no change.

### 4.2 `packages/angular` specs (65 spec files; about 1155 tests per the last review)
Core problem: most specs inject a **bare `FlowStore`/`NgFlowService`** (no `<ng-flow>`, no `defaultNodes`). They seed with `store.setNodes(...)` / `flow.setNodes(...)` and then assert on `store.nodes()` / `getNode()` / `.selected` after a mutation. Under the port, `hasDefaultNodes=false`, so **nothing is applied**. In addition, `flow.setNodes` becomes a queued (microtask) change-emitter, so a seed done through the service no longer populates the store at all.

22 spec files both seed and mutate. Counts are grep hits: seed calls / mutating calls / read-backs.

| Spec | seed | mut | readback | Notes |
|---|---|---|---|---|
| `services/ng-flow.service.spec.ts` | 143 | 213 | 183 | biggest; `updateNode` split assertions (`position`/`data`/`update`) must change to `replace` |
| `agent/agent-bridge.spec.ts` (205 `it`) | 95 (81 `flow.setNodes` seeds) | 140 | 72 | `setup()` (`:44-69`) builds a bare flow |
| `services/flow-store.service.spec.ts` | 84 | 69 | 78 | fast-path tests (in-place mutation, `allowFastPath`) are **deleted**; middleware-on-every-changeset tests change |
| `container/node-renderer/node-renderer.component.spec.ts` | 39 | 15 | 23 | selection by click |
| `directives/key-handler.directive.spec.ts` | 21 | 35 | 10 | delete, select-all, arrows |
| `services/flow-history.service.spec.ts` | 11 | 8 | 4 | restore now emits and queues |
| `container/ng-flow/ng-flow.component.spec.ts` | 8 | 17 | 9 | has a real controlled host (`:514-537`, applies); `:571-600` changeset tests survive, but the "fast path" wording goes; `:189-207` uncontrolled tests stay |
| `container/edge-renderer/edge-renderer.selection.spec.ts` | 7 | 3 | 4 | |
| `container/edge-renderer/edge-renderer.reconnect.spec.ts` | 8 | 2 | 4 | |
| `components/ng-flow-provider/ng-flow-provider.component.spec.ts` | 5 | 1 | 4 | |
| `components/selection-box/selection-box.{drag,keyboard}.spec.ts` | 2+1 | 3+6 | 4+6 | |
| `components/controls/controls.component.spec.ts` | 4 | 5 | 2 | |
| `container/edge-renderer/edge-renderer.memo.spec.ts` | 2 | 1 | 3 | |
| `services/flow-store.initial-dimensions.spec.ts` | 2 | 1 | 2 | `measured` now lands in user nodes only if uncontrolled |
| `directives/drag.directive.spec.ts` | 1 | 1 | 2 | |
| `components/handle/handle.component.spec.ts`, `container/pane/pane.auto-pan.spec.ts`, `container/ng-flow/ng-flow.pane-click.spec.ts`, `services/flow-store.gesture.spec.ts`, `components/minimap/minimap.component.spec.ts`, `container/edge-renderer/edge-renderer.labels.spec.ts` | small | | 0 | probably unaffected (no read-back) |

**Estimate**: about 17 spec files and roughly 400–500 individual tests depend on the internal apply. The migration is mostly mechanical:
- (a) Seed uncontrolled with `store.setDefaultNodesAndEdges(nodes, edges)`. That is synchronous and mirrors React `defaultNodes`. Use a shared `seedUncontrolled()` test helper.
- (b) After service writes, `await` a microtask or `store.flushQueues()`.
- (c) Rewrite the `updateNode` changeset-shape assertions.
- (d) Add new specs: controlled frozen without apply; controlled with a host that applies; connect adds an edge only if `hasDefaultEdges`; queue composition (`set-nodes-batching` semantics); diff `add`/`replace`/`remove`; uncontrolled edge queue emits nothing; middleware only on drag and queue; `reset()` clears the flags.

### 4.3 Agent bridge (`A/agent/agent-bridge.service.ts`) and `AGENT_BRIDGE.md`
The bridge **assumes synchronous apply everywhere**:
- **Read-back right after a write**:
  - `add_node` `:631-632` (`return flow.getNode(id)`), `add_edge` `:700-701`, `update_node` `:708-709`, `update_edge` `:716-717`.
  - `apply_changes` ops `add_node(s)`/`add_edge(s)`/`update_*` (`:1376-1442` return `getNode`/`getEdge`).
  - `executeOp` existence checks `!flow.getNode(id)` for an update after an earlier add in the same batch (`:1420,1430,1439,1449`).
  - `assertNewIds` relies on an earlier add being visible. AGENT_BRIDGE.md:514 documents "an earlier op's add in the same batch counts as existing".
  - `executeDeleteOp` `:1347-1367` runs `getElementsToRemove` over `flow.getNodes()` after earlier ops, then `setNodes(filter)`.
  - `group_nodes`/`set_node_group`/`dissolve_group` (`:635-690`) inherit the NgFlowService read-backs (§3.2).
  - `layout_nodes` (`:1139`; apply at `:1234`, fit at `:1240`): `setNodePositions`, then `measureFitView`/`fitView` read the lookup.
- **Rollback/undo/redo/set_*** (`:1031-1036`, `:1055-1058`, `:1076-1079`, `:737`, `:744`) use `flow.setNodes`/`setEdges`. Today those are direct store writes (no emit), so in a **controlled host a bridge undo is reverted on the host's next reassign** (latent bug).
- `dispatch` (`:332-342`) snapshots before the handler. `flow.history` is emitted synchronously, then `flow.state` after a microtask (AGENT_BRIDGE.md:227-230). `watchFlow` (`:466-530`) reads `getNodes()` reactively, which is fine.

**Proposed bridge contract** (angflow-only feature, so no React reference):
1. **Draft model.** Every mutating tool, including each `apply_changes` op, runs against a local `{nodes, edges}` draft taken from `flow.getNodes()/getEdges()`, using pure helpers. Commit with one `flow.setNodes(draft.nodes)` + `flow.setEdges(draft.edges)`: queue, diff, `add`/`replace`/`remove` changes, emit, and apply if uncontrolled. Consequences:
   - **Rollback = discard the draft.** The snapshot restore disappears.
   - Duplicate-id and existence checks run against the draft.
   - Return values come from the draft, not from store read-back, so they are mode-independent.
   - `delete_elements` inside `apply_changes` runs `getElementsToRemove` on the draft.
2. **Settle.** After the commit, `await flow.whenSettled()`: drain the queue, then wait for the next change detection (`afterNextRender` on the flow's injector, or `ApplicationRef.whenStable()`) so a controlled host's `[nodes]` rebind has reached the store. Only then emit `flow.state`, run `layout_nodes`' `fitView`, and resolve. `flow.history` stays synchronous-after-handler, but it now comes after an await. Update AGENT_BRIDGE.md:227-230.
3. **Host vetoes or doesn't apply** (controlled host with no or partial apply): after settling, compare the store with the draft. Recommend not failing; instead report it through `onError`/`reportError` plus an optional `applied: false` field. *(Q1.)*
4. History snapshots stay pre-mutation `getNodes()`. Undo/redo commit through `setNodes` (emits), so they work for controlled hosts.

AGENT_BRIDGE.md sections to rewrite:
- Wiring: a new "controlled vs uncontrolled hosts" section saying that a controlled host must apply `(nodesChange)`/`(edgesChange)` or bridge writes are no-ops.
- `:265` (`delete_elements` inside `apply_changes` "writes via setNodes" becomes "draft").
- `:267-274`: snapshot-rollback semantics and the concurrency note (no microtask boundary at delete ops any more if the draft approach is used; there is one await at commit/settle instead).
- `:401`: history vs UI changes.
- `:514`: duplicate ids, now draft-based.
- `:227-230`: ordering.
- Tool descriptions in `tool-schemas.ts` (`:779`, `:913-915` mention "applied"). If any description text changes, **regenerate the mcp snapshot**.

Bridge spec: 205 tests. `setup()`/`setupWithLayout()` (`:44-95`) must create an **uncontrolled** flow (`store.setDefaultNodesAndEdges([], [])`), and the 81 `flow.setNodes(...)` seeds must either become `setDefaultNodesAndEdges(seed)` or be followed by `await flush`. Add a controlled-host suite: a `TestBed` host with `[nodes]` + `applyTo`, plus a non-applying host.

### 4.4 FlowHistoryService (`A/services/flow-history.service.ts`)
- `restore` (`:60-63`) calls `service.setNodes/setEdges`, which now queue and emit, so undo works in controlled hosts (it is silently reverted there today).
- `undo()/redo()` return `true` before the store reflects the change, and `canUndo` flips immediately. Document "applied asynchronously".
- `snapshot()` (`:46-52`) no longer needs the fast-path clone.
- Spec: 11 seeds, 8 mutations, 4 read-backs, so a few `await`s are needed.

### 4.5 `@angflow/mcp`
- `packages/mcp/test/*` uses `fake-canvas.ts` and never touches FlowStore. **No test impact.**
- The schema snapshot drift test fails only if `AGENT_TOOL_SCHEMAS` text changes. If it does, run `pnpm -F @angflow/mcp run generate:schemas` and patch-bump mcp.

### 4.6 README and docs
- Root `README.md:60-95, 181-186` and `packages/angular/README.md:56-92` show controlled snippets that already apply, so they are fine. Add the frozen / `defaultNodes` notes.
- Delete `packages/angular/README.md:282-298` (the "measured" section and `applyDimensionChanges`) and fix `:320`.
- Add a CHANGELOG breaking-change entry covering:
  - changes are no longer applied in controlled mode;
  - the fast path and in-place mutation are removed;
  - `NgFlowService` writes are queued (microtask) and emit `add`/`replace`/`remove`;
  - `updateNode` emits `replace`;
  - `applyDimensionChanges` is removed;
  - `triggerNodeChanges` is renamed to `emitNodeChanges`;
  - uncontrolled connect adds the edge;
  - middleware now runs only on drag and on queued writes.
- `docs/examples-parity.md`: no change expected.

---

## 5. Risks and open questions
- **Q1. Bridge in a controlled host: who applies?** The host does, via `(nodesChange)`. If the host doesn't, bridge writes no-op. Options: (a) document and report `applied:false` (recommended); (b) let the bridge register as an extra uncontrolled writer (diverges from React); (c) refuse to register on a controlled flow with no handler (undetectable, because the outputs are always wired).
- **Q2. Queue flush timing.** Microtask (recommended; matches Svelte and React's pre-render timing) or synchronous unless inside `batch()`. Synchronous would keep many specs and bridge read-backs working in uncontrolled mode, but diverges from React (`getNodes()` right after `addNodes()` is stale in React). Microtask also gives React's updater composition (`set-nodes-batching`).
- **Q3. Settle primitive.** `afterNextRender` needs an injector, and with no `<ng-flow>` mounted (bare store) it may never fire. Fall back to a microtask when no flow is attached. The zonal suite needs `ApplicationRef.whenStable()` parity. Under zoneless, CD runs from the output listener's `markViewDirty` (template-bound handlers) or from signal writes (programmatic `.subscribe` hosts such as the generic-tests host, which writes a signal and calls `setInput` from an effect). Both schedule CD, so no Zone is needed (rule 2 holds).
- **Q4. Perf.** The controlled drag frame becomes: host `applyTo` (O(n)), CD, input effect, `adoptUserNodes` (copies the Map, O(n) loop, rebuilds only changed nodes, `resolveSubflowsForNode` per node), `bumpVersion`, `visibleNodes` (`Array.from(lookup)`). Today it is O(changes) in place. React pays the same cost. Benchmark `stress` (625 nodes) and the 200-node zoneless seed before and after. Templates track by `node.id` (`node-renderer.component.ts:88`), so new internal-node objects do not recreate DOM. If it is too slow, optimise in system (incremental adopt for position-only diffs) rather than reintroducing user-node mutation.
- **Q5. Removing the fast path in uncontrolled mode too** is required for parity: React applies immutably. It also costs O(n) per frame for uncontrolled flows. Same benchmark.
- **Q6. Edge middleware.** React registers it and never runs it. Drop the API, or keep it only in the edge queue?
- **Q7. Uncontrolled edge queue emits nothing** (React quirk, `BatchProvider:83-91`). Port it verbatim (policy) or emit for symmetry? Recommend verbatim plus a comment.
- **Q8. Middleware does not affect what is applied in uncontrolled queue writes** (React applies `next`, not the middleware output). Port verbatim.
- **Q9. angflow-only group APIs** (`groupNodes`, `dissolveGroup`, `sizeGroupToChildren`, `setNodeGroup`, `setNodePositions` absolute) must be rewritten as single compute-then-write operations. `dissolveGroup` has a **data-loss risk** if ported naively: the cascade delete would take the children, because the reparent is not yet in the store.
- **Q10. Tween and layout**: `setNodePositions(animate)` resolves when the tween ends, not when the host has applied the last frame. `layout_nodes`' `fitView` must await settle (Q3).
- **Q11. Multi-flow `NgFlowProvider`**: `hasDefaultNodes` is store-wide, as in React. Two `<ng-flow>` sharing a store with different modes is undefined, and React behaves the same way.
- **Q12. `defaultNodes` timing.** angflow applies it in `ngOnInit`, which is after the input effects are created. React adopts it in `initialState`. Consider adopting in the constructor or at the first effect run so first-render `nodesInitialized` and `fitView` match. This is low risk.
- **Q13. Dead state today**: `hasDefaultNodes` is never read, so turning it on is the whole behaviour change. Grep for any external consumer of `FlowStore.triggerNodeChanges` (it is a public store API via `injectFlowStore`) before renaming.
