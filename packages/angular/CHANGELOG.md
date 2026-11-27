# @angflow/angular

## 0.4.0 *(unreleased)*

Requires `@angflow/system` 0.2.0. Contains the unreleased 0.3.22 bug-fix (B) and deletion (C) entries, plus the upstream 1.0 API alignment (D1), whose breaking changes come first.

### Breaking changes

Upstream `@xyflow/system` 1.0 / React 13 API alignment. Renamed and removed APIs have no deprecated aliases.

**Two changes compile silently:** `(connectEnd)` / `(clickConnectEnd)` handlers that read `$event.target` now get an object, and a numeric fit padding such as `0.1` now means 0px.

```ts
// 1. Handle bounds type
import { type SystemHandle } from '@angflow/angular';          // before
import { type HandleBounds } from '@angflow/angular';          // after (also new: NodeHandle)
readonly sourceHandle = input<HandleBounds | null>(null);

// 2. Connection queries
flow.getHandleConnections({ nodeId: 'a', type: 'source', id: 'h1' });   // before
flow.getNodeConnections({ nodeId: 'a', type: 'source', handleId: 'h1' }); // after
flow.getNodeConnections('a');                                           // before
flow.getNodeConnections({ nodeId: 'a' });                               // after
flow.selectHandleConnections({ nodeId: 'a', type: 'target' });          // before
flow.selectNodeConnections('a');                                        // before
flow.selectNodeConnections({ nodeId: 'a' });                            // after
flow.selectNodeConnections({ nodeId: 'a', type: 'target' });           // after
// type HandleConnection → NodeConnection. Agents: get_handle_connections → get_node_connections { nodeId, type?, handleId? }
```

```html
<!-- 3. nodeClickDistance is gone: clicks are suppressed only when a drag moved the node -->
<ng-flow [nodeClickDistance]="5" />          <!-- before -->
<ng-flow [nodeDragThreshold]="5" />          <!-- after: below the threshold it is a click -->

<!-- 4. Connection-end payloads -->
<ng-flow (connectEnd)="onEnd($event)" />     <!-- before: $event = MouseEvent | TouchEvent -->
<ng-flow (connectEnd)="onEnd($event.event, $event.connectionState)" />   <!-- after -->
<ng-flow (clickConnectEnd)="onClickEnd($event.event, $event.connectionState)" />

<!-- 5. Pane threshold -->
<ng-flow [paneClickDistance]="10" />         <!-- before: click tolerance, panning started at once -->
<ng-flow [paneDragThreshold]="10" />         <!-- after: no pan or marquee until 10px; default 1 -->
```

```ts
// 4b. `to` is in flow coordinates in (connectEnd), (clickConnectEnd), (reconnectEnd) and flow.connection()
const p = flow.screenToFlowPosition(state.to);   // before: `to` was pane/screen-relative
const p = state.to;                               // after   (state.pointer stays in screen coordinates)

// 6. Fits resolve boolean
const { zoom, clamped } = await flow.fitView();  // before
const ended = await flow.fitView(); const zoom = flow.getZoom();   // after (false = interrupted; it waits while nodes are unmeasured, see E2a-1 item 9)

// 7. Fit padding: numbers are pixels now, default '5%'
flow.fitView({ padding: 0.1 });    // before: ≈4.5% per side. After: 0px
flow.fitView({ padding: '5%' });   // after. Legacy ≈ %: 0.1→4.5%, 0.2→8.3%, 0.5→16.7%, 1→25%, 2→33%
flow.fitBounds(rect, { padding: 40 });            // 40px per side
// Same for [fitViewOptions], <ng-flow-controls [fitViewOptions]> and the agent tools fit_view / fit_bounds.
// Padding left unset (fitView(), fitBounds(), [fitView]="true" with no [fitViewOptions].padding, the
// Controls fit button) changes default from legacy 0.1 (≈4.5% per side) to '5%': nearly identical framing.
```

```ts
// 8. FlowStore (public): click-connect end state
store.connection.set(state);                 // before: writable, screen-space `to`
store.updateConnection(state);               // after: `connection` is a read-only computed (flow `to`);
                                             //        `rawConnection` holds the screen-space state
const s = store.getFinalClickConnectionState();   // new: the payload (clickConnectEnd) emits
```

Behaviour notes for the same entry:

- `nodeClickDistance` removal also drops the exported `DragDirective`'s `ngFlowDragClickDistance` input.
- Jittery node clicks below `nodeDragThreshold` fire `(nodeClick)`. A drag's crossing move only starts the drag (upstream semantics), so the first move past the threshold doesn't move the node.
- A pane press below `paneDragThreshold` fires no `(moveStart)`/`(moveEnd)`.
- `(selectionStart)` fires when the marquee crosses the threshold, not on press.
- Click-connect no longer fires `(connectStart)`/`(connectEnd)`.
- Reconnect drags fire them, and `(reconnectStart)` waits for `connectionDragThreshold`.
- `FlowStore` (public): `connection` is read-only (new `rawConnection`), and `getFinalClickConnectionState()` is new; `paneDragThreshold` replaces `paneClickDistance`, and `nodeClickDistance` is gone; `fitView`/`fitBounds` resolve `boolean`.
- A press on an edge's reconnect anchor that doesn't start a drag no longer hides the edge.
- `(selectionEnd)` fires only after a marquee started.
- Programmatic viewport transitions still fire `(moveStart)`/`(moveEnd)` (this differs from upstream React).
- Crossing the marquee threshold doesn't reset the current selection: unlike upstream's Pane, angflow doesn't call `resetSelectedElements()` there.
- `[selectionOnDrag]` now applies only when the primary button does not pan (`!isLeftClickPan(panOnDrag)`), as upstream. With the default `panOnDrag=true` a plain drag pans and `selectionOnDrag` no longer draws a marquee; use `[panOnDrag]="[1, 2]"` (or hold the selection key).
- On a completing click, `isValid` / `toHandle` in the `(clickConnectEnd)` connection state come from angflow's click-to-connect preview line's nearest-handle snap. Upstream has no preview line, so its click-end state carries no such snap.
- Agent tools: `fit_view` / `fit_bounds` still return `{ zoom, clamped, ended }`; `padding` units are described in the tool schema (see `@angflow/mcp`).

#### Theming (D2)

Upstream 1.0 theming: colour mode follows the system / page by default, all CSS is in `@layer xyflow`.

**Silent change:** without `forceColorMode`, a flow on a dark-mode OS now renders dark.

**Silent change:** angflow's CSS is now in `@layer xyflow`, so an app's **unlayered** global reset (e.g. `* { margin: 0; padding: 0; box-sizing: border-box }`) beats it and strips node padding, panel margins and control-button padding. It compiles fine and only shows up visually. Upstream behaves the same way. Put the reset in a layer declared before xyflow:

```css
@layer reset, xyflow;                 /* declare the order first */
@import '@angflow/angular/style.css'; /* @import must precede every other rule */
@layer reset { * { margin: 0; padding: 0; box-sizing: border-box; } }
```

The examples app does exactly this in `examples/angular/src/styles.css`.

**Silent change:** the default look changed (set the variables below to restore the old one):

| Default | Before | After |
|---|---|---|
| Edge stroke / width | `#999` / 1.5 | `#b1b1b7` / 1 |
| Connection line stroke / width | `#555` / 2 | `#b1b1b7` / 1 |
| Flow background, light mode | `#fafafa` | transparent |
| Node, controls-button and edge-label text, light mode | `inherit` | `CanvasText` |
| Handle size | 8px | 6px |
| MiniMap background, light mode | `#f0f0f0` | `#fff` |

Dark mode also gets its own attribution background (`rgba(150, 150, 150, 0.25)`) and selection colours.

```html
<!-- 1. colorMode input -->
<ng-flow [colorMode]="'dark'" />             <!-- before -->
<ng-flow forceColorMode="dark" />            <!-- after (also [forceColorMode]="'dark'") -->

<!-- 2. 'system' is the default: omit the input -->
<ng-flow [colorMode]="'system'" />           <!-- before -->
<ng-flow />                                  <!-- after: follows prefers-color-scheme or <html data-theme> -->

<!-- 3. The old default was 'light'. To keep it: -->
<ng-flow forceColorMode="light" />
<!-- or, for the whole page: <html data-theme="light"> -->
```

```css
/* 4. Keep the old edge and connection-line look */
.xy-flow {
  --xy-edge-stroke: #999;
  --xy-edge-stroke-width: 1.5;
  --xy-connectionline-stroke: #555;
  --xy-connectionline-stroke-width: 2;
  --xy-background-color: #fafafa;   /* old light-mode flow background */
}
```

- `@layer xyflow`: CSS overrides that only beat angflow by specificity or order still win, and now win more reliably, because unlayered CSS beats any layer. An app that put angflow's CSS in its own layer must order its layers (`@layer base, xyflow, overrides;`).
- `base.css` now matches upstream's minimal `base.css`: no built-in node padding or width, no handle size or border, no control-button styling, and none of angflow's own colour rules (the hover / selected box-shadow on custom node types, the connection-target drop outline). It keeps system's base tokens (edge, background, minimap colours; node border `#bbb`, handle `#333`), as upstream's does. Apps that imported `base.css` and relied on the removed styles should import `style.css` instead; `xy-theme.css` builds on `base.css` and doesn't carry them either.
- Short export paths: `@angflow/angular/style.css`, `base.css` and `xy-theme.css`. The old `@angflow/angular/dist/style.css` and `dist/base.css` keep working.
- Browser floor: `light-dark()` needs Chrome/Edge 123, Firefox 120, Safari 17.5.

Then, the `ColorModeClass` export is removed (`ColorMode` is `'light' | 'dark'`).

#### Changesets (D3)

Upstream 1.0 changes API (#5944, 5ff09ef77, plus follow-ups): `(nodesChange)` / `(edgesChange)` emit a `NodeChangeset` / `EdgeChangeset` instead of an array. Renamed and removed APIs have no deprecated aliases.

**Compiles loudly only under strict templates:** with `strictTemplates` (or `strictOutputEventTypes`) a handler typed `(changes: NodeChange[])` no longer type-checks. Without it, `$event` is `any`, so a handler that calls `changes.filter(...)` still compiles and throws at runtime. Grep your `(nodesChange)` / `(edgesChange)` handlers. The apply-semantics differences below are silent either way.

```ts
// 1. Handlers
onNodesChange(changes: NodeChange[]) {                     // before
  this.nodes = applyNodeChanges(changes, this.nodes);
}
onNodesChange(changes: NodeChangeset<MyNode>) {            // after
  this.nodes = changes.applyTo(this.nodes);
}

// 2. Inspecting changes
for (const c of changes) { /* ... */ }                     // iterate (grouped per element)
changes.getByType('position');                             // typed per-type lists
changes.getForNode('a');                                   // EdgeChangeset: getForEdge(id)
changes.toArray();                                         // NodeChange[] when you need the array

// 3. Applying outside a handler
import { applyNodeChanges } from '@angflow/system';
nodes = applyNodeChanges(nodes, changeset);                // (nodes, changeset), not (changes, nodes)
nodes = changes.applyTo(nodes);                            // same thing
```

- `@angflow/angular` no longer exports `applyNodeChanges` / `applyEdgeChanges`. Use `changes.applyTo(nodes)`, or `applyNodeChanges(nodes, changeset)` / `applyEdgeChanges(edges, changeset)` from `@angflow/system`. There is no array overload.
- `OnNodesChange` / `OnEdgesChange` are `(changes: NodeChangeset<NodeType>) => void` (edges likewise), matching React. The store's `onNodesChange` / `onEdgesChange` take the changesets too.
- `@angflow/angular` re-exports only the change type names, `NodeChangeset` / `EdgeChangeset`, matching React's export list. The creators (`selectionChange`, `removeChange`, `addChange`, `updateChange`, `dataChange`, ...) and `getSelectionChanges` / `getDeselectionChanges` are importable from `@angflow/system`.
- The internal `createSelectionChange`, `getSelectionChanges`, `elementToRemoveChange` and `getElementsDiffChanges` helpers are gone and replaced by those system creators. (`getElementsDiffChanges` was never public and nothing called it, so it is deleted rather than rewritten.)
- `applyDimensionChanges` was removed in E2a-1 (see "React parity (E2a-1)", item 3); apply the whole changeset with `changes.applyTo(nodes)`.

| Before | After |
|---|---|
| `NodeDimensionChange` | `DimensionChange` |
| `NodePositionChange` | `PositionChange` |
| `NodeSelectionChange` / `EdgeSelectionChange` | `SelectionChange` |
| `NodeRemoveChange` / `EdgeRemoveChange` | `RemoveChange` |
| `NodeAddChange<T>` / `EdgeAddChange<T>` | `AddChange<T>` |
| `NodeReplaceChange<T>` / `EdgeReplaceChange<T>` | `ReplaceChange<T>` |

`AddChange.id` is now required. `NodeChange` / `EdgeChange` also include the new `'update'` and `'data'` types.

Apply-semantics differences (upstream's apply):

- A `remove` wins wherever it sits in the batch.
- A `replace` no longer short-circuits later changes for that element.
- An `add` for an id that already exists is ignored.
- `add` changes append; `index` is ignored.
- Iteration groups changes by element (adds first), not in emission order.
- Nodes and edges added through `addNodes` / `addEdges` are stored by reference (the apply pushes the item as-is) rather than shallow-copied.

`updateNode` / `updateEdge` now emit an `'update'` change carrying only the partial (an updater function is resolved first), and `updateNodeData` / `updateEdgeData` emit a merging `'data'` change. They no longer emit a full `'replace'`. Journaling or undo consumers that matched `'replace'` from these APIs must handle `'update'` / `'data'`. A key set to `undefined` in `updateNode` still clears it (`Object.assign` copies own undefined properties), so `setNodeGroup(id, null)` still detaches. `setNodeCollapsed` and `dissolveGroup` still emit `'replace'`. Note that `updateNode(id, { position })` emits one `'update'` change, not a `'position'` change, so `getByType('position')` does not see moves made through `updateNode`.

**Editing the changeset in a handler.** In an uncontrolled flow (`[defaultNodes]` / `[defaultEdges]`) angflow applies the changes before emitting, as React does, so `changes.clear()` or `changes.remove(...)` inside the handler cancels nothing. In a controlled flow angflow applies nothing (see "React parity (E2a-1)"): the handler's `changes.applyTo(...)` is the only apply, so removing a change before that call does cancel it (React-style filtering in the host; item 7 shows it). The change middleware sees arrays.

**Behaviour change (agent tools and `groupNodes`):** because an `add` for an existing id is ignored, `add_node`, `add_nodes`, `add_edge`, `add_edges` and the matching `apply_changes` ops now fail with `InvalidParamsError` (`-32602`; the `apply_changes` batch rolls back with `-32603`) when the id already exists, including an id added earlier in the same batch, and reject duplicate ids within one bulk call. Before, they silently dropped the add and returned the old element. `NgFlowService.groupNodes` now throws when the group id already exists, as the agent `group_nodes` tool does, instead of re-parenting members into the existing node. The agent op-log also deep-clones recorded params, so a later move can no longer rewrite a logged `add_nodes` op.

No agent tool schema change; the `@angflow/mcp` snapshot is unchanged. Ported from xyflow/xyflow#5944 (5ff09ef77).

#### API parity (E1)

React / Svelte instance-API parity: `{ replace }` on the update APIs, `changeParent`, and node / edge selector signals. The updater argument change is breaking and compiles silently for loosely typed callbacks.

```ts
// 1. The updateNodeData / updateEdgeData updater receives the node / edge, not its data
flow.updateNodeData('1', (data) => ({ count: (data['count'] as number) + 1 }));              // before
flow.updateNodeData('1', (node) => ({ count: (node.data['count'] as number) + 1 }));         // after
flow.updateEdgeData('e1', (data) => ({ weight: (data?.['weight'] as number) * 2 }));         // before
flow.updateEdgeData('e1', (edge) => ({ weight: (edge.data?.['weight'] as number) * 2 }));    // after
```

With the default `Record<string, unknown>` data the casts are needed; a typed node / edge generic (`NgFlowService<MyNode, MyEdge>`) makes them unnecessary. There is no compatibility overload. Object-form callers, including the agent bridge, are unaffected.

- **Breaking (small):** `updateNode(id, { data: undefined })` and `updateEdge(id, { data: undefined })` no longer clear `data`. `data` is only applied when truthy, as in Svelte. `position: undefined` is ignored as well (no position change). Other keys set to `undefined` still clear their field.
- **New:** `updateNode`, `updateNodeData`, `updateEdge` and `updateEdgeData` take `options?: { replace: boolean }` (default `false`). `updateNode` / `updateEdge` with `replace` and a full node / edge emit one `'replace'` change; `updateNodeData` / `updateEdgeData` with `replace` swap `data` wholesale instead of merging.
- **New:** `changeParent(nodeId, parentId | null)` on `NgFlowService` and `NgFlowInstance`. It reparents a node and keeps it visually in place (position is corrected for the node's origin). `parentId === nodeId` is a no-op; a missing node or parent warns and changes nothing.
- **New:** `selectNode(id)`, `selectEdge(id)` and `selectInternalNodes(ids)` signals (React's `useNode`, `useEdge`, `useInternalNodes`). `selectInternalNodes` keeps the given order, collapses duplicate ids and skips missing ones.
- **Behaviour (superseded in E2a-1: `updateNode` now emits one `'replace'` change, queued, see "React parity (E2a-1)", item 2):** `updateNode` emitted split `'position'` / `'data'` / `'update'` changes in one changeset.
- **Behaviour (superseded in E2a-1):** `updateNode` always emits a `'replace'` with the merged node, even for the same `data` reference. Pass a new object when you change `data`, e.g. `updateNode(id, { data: { ...node.data, label: 'x' } })`.
- **Behaviour:** `updateNode` is applied immutably, as in React and Svelte: the node object is replaced and the host's `[nodes]` object is never mutated.
- **Behaviour:** `setNodeGroup` reparents in one batch through `changeParent`, without the former second `setNodePositions` step. Its signature and the `set_node_group` agent tool are unchanged; `groupNodes` / `dissolveGroup` are unchanged.
- **Behaviour:** the node selectors (`selectNode`, `selectInternalNode`, `selectInternalNodes`) notify on their own node's position and drag changes (since E2a-1 these produce a new node object; nothing mutates in place). Unrelated nodes' changes still do not notify.
- **Fixed:** touch pinch and drag-pan are now blocked during a connection drag (handle drag, edge reconnect). Wheel and trackpad zoom still work, as upstream (the pan/zoom filter lets wheel events through). The click-to-connect preview is deliberately excluded, so panning while a click connection is pending still works.
- **Fixed:** with `panOnDrag` including `2`, a right-drag pan no longer fires `(paneContextMenu)`, and a plain right-click still fires it exactly once. In that mode it is emitted on mouseup and carries the `mouseup` event (not the native `contextmenu` event), as upstream does.
- **Fixed:** `(paneContextMenu)` fires only when the right-click targets the pane itself, as React's Pane does. A right-click on a node, edge or the nodes-selection box used to fire it as well, next to `(nodeContextMenu)` / `(edgeContextMenu)` / `(selectionContextMenu)`. The browser menu is still suppressed anywhere in the pane.
- **Fixed:** draggable nodes, every edge and the nodes-selection box carry `noPanClassName` (`nopan`), as in React. With `panOnDrag` including `2`, a right-drag starting on a node used to pan the view and emit `(paneContextMenu)` on mouseup. A drag starting on an edge or the nodes-selection box no longer pans, and with `panOnScroll` a wheel over them no longer pans.
- **Fixed:** `setNodeGroup(id, null)` (and the `set_node_group` tool) clears `extent: 'parent'` when detaching, as `dissolveGroup` does. A detached node kept it and logged error 005 on every drag frame.

#### React parity (E2a-1)

Part 1: store semantics. angflow now ports React Flow 13's store: a flow is controlled or uncontrolled, writes through `NgFlowService` go through a batch queue, and the drag fast path is gone. Each breaking item below is a self-contained recipe: search, before → after, edge cases, verify. Items 1 and 2 break most apps.

- **1. Controlled flows no longer apply changes internally (the frozen flow).**
  - Search: `<ng-flow` elements with `[nodes]=` or `[edges]=` and no `[defaultNodes]` / `[defaultEdges]`, whose `(nodesChange)` / `(edgesChange)` handler is missing or does not assign `changes.applyTo(...)`. Regex: `\[nodes\]=|\[edges\]=`.
  - Before → after: angflow applied every change, then emitted, so an `<ng-flow [nodes]="nodes">` with no handler still dragged, selected and deleted. Now the store only emits, and the host must apply, or the flow is frozen (nodes don't move, selection doesn't show, nothing deletes).
    ```ts
    import { Component } from '@angular/core';
    import { NgFlowComponent, type Node, type Edge, type NodeChangeset, type EdgeChangeset } from '@angflow/angular';

    @Component({
      selector: 'app-flow',
      imports: [NgFlowComponent],
      template: `<ng-flow [nodes]="nodes" [edges]="edges" (nodesChange)="onNodesChange($event)" (edgesChange)="onEdgesChange($event)" />`,
    })
    export class AppFlow {
      nodes: Node[] = [{ id: '1', position: { x: 0, y: 0 }, data: { label: 'A' } }];
      edges: Edge[] = [];
      onNodesChange(changes: NodeChangeset) { this.nodes = changes.applyTo(this.nodes); }
      onEdgesChange(changes: EdgeChangeset) { this.edges = changes.applyTo(this.edges); }
    }
    ```
    If you do not want to apply changes yourself, make the flow uncontrolled: replace `[nodes]="nodes"` with `[defaultNodes]="nodes"` and `[edges]="edges"` with `[defaultEdges]="edges"`. The store then applies changes before it emits the outputs. With signals use `nodes.update((n) => changes.applyTo(n))` in the handler and bind `[nodes]="nodes()"`.
  - Edge cases:
    - Nodes and edges are decided independently: `[nodes]` with `[defaultEdges]` is valid.
    - `[defaultNodes]="[]"` / `[defaultEdges]="[]"` makes an empty uncontrolled flow that you drive with `NgFlowService` writes. A flow with neither `[nodes]` nor `[defaultNodes]` stores nothing, and writes from `inject(NgFlowService)` only emit (React behaves the same).
    - With both `[defaultNodes]` and `[nodes]` bound, changes apply internally, defaults are adopted first, and a new `[nodes]` identity still overwrites the store.
    - `[defaultNodes]` / `[defaultEdges]` are read once, at the first input-effect run (before: `ngOnInit`). Later changes to them are ignored.
    - A bare `FlowStore` or `NgFlowProvider` with no `<ng-flow>` is controlled: writes only emit. `FlowStore.reset()` clears the flags; `detachFlow()` keeps them.
    - Measurement (`measured`, handle bounds) still updates the internal lookup in every mode, so edges and `fitView` stay correct in a frozen flow. `selectNode` / `nodesInitialized`-style reads only see `measured` on the user node once the host applies the dimensions changes (`changes.applyTo(...)` does).
    - Specs: seed a bare store with `store.setDefaultNodesAndEdges(nodes, edges)` to get the old apply-internally behaviour (it sets `hasDefaultNodes` / `hasDefaultEdges` for each array it is given; set the flag yourself only for a side you pass no array for).
  - Verify: in dev mode a controlled host that does not apply gets `(error)` with code `'ng-controlled-frozen'` and a `console.warn` once, after the first position or select changeset (text: ``[angflow]: <ng-flow> is controlled ([nodes] is bound) but [nodes] did not change after a position/select changeset was emitted, so the flow is frozen. Apply the changes in (nodesChange): `nodes = changes.applyTo(nodes)`, or bind [defaultNodes] for an uncontrolled flow.``). Drag a node in the app: if it snaps back or doesn't move, the host isn't applying. Tests: `npx vitest run src/lib/services/flow-store.controlled.spec.ts`. Edges are not checked by the warning.
- **2. Instance writes are queued; `updateNode*` / `updateEdge*` / `changeParent` emit `replace`.**
  - Search: `getNodes\(\)|getNode\(|getEdges\(\)|getEdge\(` right after `setNodes|addNodes|updateNode|updateNodeData|setEdges|addEdges|updateEdge|updateEdgeData|changeParent` in the same tick. Also `getByType\('(position|data|update)'\)` and `type === '(position|data|update)'` in `(nodesChange)` / `(edgesChange)` handlers fed by service writes.
  - Before → after:
    ```ts
    // reads
    this.flow.addNodes(n); const d = this.flow.getNode(n.id)!.data;                          // before: sync
    this.flow.addNodes(n); await Promise.resolve(); const d = this.flow.getNode(n.id)!.data; // after: queued, flushed on a microtask
    // writes: prefer the updater form so writes in one tick compose
    this.flow.setNodes((nodes) => nodes.map((x) => (x.id === id ? { ...x, selected: true } : x)));
    // change handlers
    changes.getByType('data')[0].data                // before
    changes.getByType('replace')[0].item.data        // after: the merged node
    ```
    `setNodes` / `setEdges` take an array or an updater; `addNodes` / `addEdges` take one item or an array. The queue is flushed on a microtask and diffed into `add` / `replace` / `remove` changes: one changeset per flush, one version bump per queue. `deleteElements` and the viewport methods stay direct, as in React.
  - Edge cases: a `replace` is emitted even when nothing differs (a new object is always built). Several updates to one node in one tick give one `replace`. A controlled flow only emits; the host must apply (item 1). Drag and selection still emit `position` / `select` changes. An unknown id emits nothing for nodes; a controlled edge flush emits an empty changeset (React quirk). The flush uses a microtask, not a layout effect (deviation, below).
  - Verify: `npx vitest run src/lib/services/ng-flow.service.spec.ts` (describe "queued writes (React useReactFlow)"); in your tests add `await Promise.resolve()` after each write.
- **3. `applyDimensionChanges` is removed.**
  - Search: `applyDimensionChanges`.
  - Before → after: `this.nodes.update((ns) => applyDimensionChanges(ns, changes));` → delete the call. `measured` stays live internally, and a host that re-binds nodes without `measured` keeps it (`userNode.measured ?? internalNode.measured`). To have `measured` in your own array, apply the whole changeset: `this.nodes = changes.applyTo(this.nodes)`.
  - Edge cases: if your handler applied only some changes (for example kept `position` authority in a journal), apply the `dimensions` changes with `changes.getByType('dimensions')` and your own merge.
  - Verify: tsc: `Module '"@angflow/angular"' has no exported member 'applyDimensionChanges'.`
- **4. `triggerNodeChanges` / `triggerEdgeChanges` are renamed `emitNodeChanges` / `emitEdgeChanges` (internal).**
  - Search: `triggerNodeChanges|triggerEdgeChanges`.
  - Before → after: `store.triggerNodeChanges(changes)` → `store.emitNodeChanges(changes)`; same for edges. They are now `@internal`; the `getStoreItems()` keys follow. `emitNodeChanges(changes, { allowFastPath })` lost its second argument: the drag fast path and every in-place mutation of user nodes are gone, so hold no reference to a node object expecting `position` / `dragging` to change in place. Re-read from `(nodesChange)`, `getNodes()` or `getNode(id)`.
  - Edge cases: `setNodePositions` (not animated) and the position tween still clamp top-level, origin-`[0,0]`, childless nodes to `[nodeExtent]` / `node.extent`. A direct position change is not clamped (as in React).
  - Verify: tsc: `Property 'triggerNodeChanges' does not exist on type 'FlowStore'.` and, for the option, `Expected 1 arguments, but got 2.`
- **5. `NgFlowService.batch()` is removed.**
  - Search: `\.batch\(`.
  - Before → after: `flow.batch(() => { flow.setNodes(a); flow.setEdges(b); })` → `flow.setNodes(a); flow.setEdges(b);` (delete the wrapper, keep the body). The queue already coalesces writes in one tick into one changeset per queue. `FlowStore.batch()` stays internal.
  - Edge cases: code that read the store inside the wrapper must await the flush (item 2).
  - Verify: tsc: `Property 'batch' does not exist on type 'NgFlowService'.`
- **6. `getNodes()` / `getEdges()` / `toObject()` return shallow copies.**
  - Search: `=== (this\.)?(flow|service|svc)\.getNodes\(\)`, `getNodes\(\)\.indexOf\(`, and code that mutates the returned array (`getNodes().push`, `.sort(` in place, `.splice(`).
  - Before → after: mutating or identity-comparing the result no longer touches the store. Use `getNode(id)` / `getEdge(id)` for the live item, and `setNodes` / `updateNode` / `updateNodeData` to change it.
  - Edge cases:
    - Each item is a shallow copy too (`{ ...node }`, as React's `getNodes`), so nested objects (`data`, `position`) are shared: do not mutate them (the host's `[nodes]` objects are never mutated by angflow).
    - Main consequence: `flow.setNodes(flow.getNodes().map(...))` now hands the queue a new object for every node, so the flush emits a `replace` for every node, not just the ones you changed. Use the updater form, which receives the store's own items and keeps untouched ones identical:
      ```ts
      flow.setNodes(flow.getNodes().map((n) => (n.id === id ? { ...n, hidden: true } : n)));  // before: a replace per node
      flow.setNodes((nodes) => nodes.map((n) => (n.id === id ? { ...n, hidden: true } : n))); // after: one replace
      ```
      Or `flow.updateNode(id, { hidden: true })`. Same for `setEdges(getEdges().map(...))`.
  - Verify: `npx vitest run src/lib/services/ng-flow.service.spec.ts -t "return shallow copies"` (spec "getNodes(), getEdges() and toObject() return shallow copies", describe "queued writes (React useReactFlow)").
- **7. Change middleware runs only on drag positions and the queue flush.**
  - Search: `nodesChangeMiddleware\.set\(`, `edgesChangeMiddleware\.set\(`, `onNodesChangeMiddleware\(`, `onEdgesChangeMiddleware\(`.
  - Before → after: node and edge middleware used to run on every emitted changeset. Now node middleware runs in `updateNodePositions` (pointer drag, arrow keys) before the emit, and on the node-queue flush. Edge middleware runs on the controlled edge-queue flush only. Selection, measurement, `deleteElements` removals, the position tween and `setNodePositions` go straight to emit. Move the logic:
    ```ts
    // a middleware that vetoed removals       -> use [onBeforeDelete]
    // a middleware that blocked select changes -> filter in the controlled host:
    onNodesChange(changes: NodeChangeset) {
      for (const c of changes.getByType('select')) changes.remove(c);
      this.nodes = changes.applyTo(this.nodes);
    }
    ```
    Returning `[]` from node middleware on a drag means nothing is emitted or applied.
  - Edge cases: edge middleware ran on selection before; it does not now. In uncontrolled flows the edge queue applies and emits nothing. Arrow keys on a focused node and on the selection box share React's `useMoveSelectedNodes` path: one `{ id, type: 'position', position, dragging: false }` change per moved node (no `positionAbsolute`), through the node middleware, and the drag flag is left alone.
  - Verify: `npx vitest run src/lib/services/flow-store.controlled.spec.ts` (middleware scope); `npx vitest run src/lib/directives/key-handler.directive.spec.ts` (arrow keys).
- **8. Uncontrolled connect adds the edge; `(connect)` fires before the handle's `(onConnect)`.**
  - Search: `(connect)=` handlers that call `addEdge` on a flow with `[defaultEdges]`.
  - Before → after: remove that handler's `addEdge` (the store adds the edge, after merging `defaultEdgeOptions`; a duplicate is ignored silently, and no `(edgesChange)` is emitted for it). Controlled flows still add the edge in the host: `(connect)="edges = addEdge($event, edges)"`. Both the flow's `(connect)` and the handle's `(onConnect)` receive the merged params, in that order (before: the handle first).
  - Edge cases: setting `[defaultEdgeOptions]` back to `undefined` now clears the store value (before it kept the old one).
  - Verify: `npx vitest run src/lib/services/flow-store.controlled.spec.ts`; `npx vitest run src/lib/components/handle/handle.component.spec.ts` (the "connectExtended wiring" block: describe "HandleComponent — connect adds the edge, merges defaultEdgeOptions, orders (connect) first").
- **9. `fitView` is queued until the nodes are measured (an empty flow waits).**
  - Search: `\.fitView\(` (especially `await ...fitView(`) and the Controls fit button.
  - Before → after: `await flow.fitView()` on an empty or unmeasured flow now waits for nodes, as in React. Before, it ran at once: on a mounted empty flow it resolved `true` (there was nothing to fit), and without pan/zoom it resolved `false`. Guard with a node count, or do not await: `if (flow.getNodes().length) await flow.fitView();`.
  - Edge cases:
    - A `fitView` before `panZoom` exists resolves once it is set (React's promise hangs: deviation, below).
    - It stays pending while any node that is not `hidden` is unmeasured, as in React. A node that never renders (off-screen under `onlyRenderVisibleElements`) keeps `await flow.fitView()` pending until some other measurement drains it, so don't await it on a path that must finish.
    - Children of a collapsed group don't count: they are never rendered, so the fit runs without them (angflow-only; React has no collapse). This also unblocks the Controls fit button and `[fitView]` on a flow with collapsed groups.
    - The agent `fit_view` tool and the `layout_nodes` fit never hang: on an empty or detached flow they return the no-op result (`zoom: NaN`, `ended: false`), and they wait at most two animation frames for unmeasured nodes, then fit the measured ones.
  - Verify: `npx vitest run src/lib/services/ng-flow.service.fit.spec.ts` (describe "collapsed groups (angflow-only)"); `npx vitest run src/lib/agent/agent-bridge.spec.ts -t "never measured"`.
- **10. `updateNodeInternals` is deferred to the next animation frame.**
  - Search: `updateNodeInternals\(`.
  - Before → after: `flow.updateNodeInternals(id); read(handleBounds)` → read after a frame (`await new Promise(requestAnimationFrame)`) or in the `(nodesChange)` `dimensions` change. Elements are collected synchronously with `.xy-flow__node[data-id="..."]` (no more clash with edge ids); measuring happens in `requestAnimationFrame` (synchronously where it does not exist). It no longer swaps `store.nodes()`: it bumps `version` and emits the `dimensions` changes, so read the lookup with `version()` or `NgFlowService.selectInternalNode(s)` rather than `store.nodes()` as a "measured" signal.
  - Verify: the `updateNodeInternals` specs in `ng-flow.service.fit.spec.ts`.
- **11. Agent bridge: `applied: false`, no restore changeset, event order, string labels.**
  - Search (agent clients): results of `add_nodes` / `add_edges` used as arrays, `flow.history` / `flow.state` ordering assumptions, handlers that expect a `(nodesChange)` after a failed `apply_changes`, agent code that reads a non-string edge `label` (for example a `TemplateRef`) from agent payloads.
  - Before → after: a mutating tool on a controlled host that did not apply the changes still resolves, but the result carries `applied: false` (key absent when applied): an object result gets the key; an array result becomes `{ items: [...], applied: false }`; `null` becomes `{ applied: false }`. Normalise: `const items = Array.isArray(r) ? r : r.items;`. The bridge also reports it through `onError` (`ctx.kind: 'dispatch'`).
    - `apply_changes` runs every op on one draft and commits once. On failure nothing is committed: no `(nodesChange)` / `(edgesChange)`, no history entry. The JSON-RPC `-32603` error with `data.failedIndex` is the signal. A call interleaved at an op's `await` is overwritten by the batch commit (last writer wins).
    - `flow.history` is emitted after the tool settles, so on a mounted flow `flow.state` now comes first. Do not depend on the order.
    - Edge labels in agent payloads are `string | null`; the store keeps the original label.
    - On a controlled host, a call that plans from the store (every mutating tool, `undo`, `redo`, the selection tools) first waits for the host's re-bind of any pending page writes (one render), so those writes are in its snapshot and draft instead of being reverted.
  - Verify: the "bridge on a controlled host that never applies" and "bridge on a controlled host: page writes issued before a call land first" specs in `agent-bridge.spec.ts`. The mcp snapshot is regenerated (`apply_changes` and `dissolve_group` descriptions): `pnpm -F @angflow/mcp test`. See `packages/angular/AGENT_BRIDGE.md`, "Controlled vs uncontrolled hosts".
- **12. `dissolveGroup` (and the other group helpers) compute first and write once.**
  - Search: `dissolveGroup\(` with an `onBeforeDelete` that reads `getNode(child).parentId`; `(nodesChange)` handlers expecting a restore changeset after a vetoed dissolve; `getByType\('position'\)` or changeset-count assertions after `groupNodes\(` / `sizeGroupToChildren\(`; reads right after `setNodeCollapsed\(` / `toggleNodeCollapsed\(`.
  - Before → after:
    - `onBeforeDelete` now runs before the reparent, so children still report `parentId === groupId` inside it, and a veto emits nothing (no reparent changeset, no restore changeset). A narrowed set, a throwing hook or `deletable: false` also emit nothing. `dissolveGroup` can no longer delete its children.
    - `groupNodes` emits one changeset (the group `add` plus a `replace` per member); `sizeGroupToChildren` emits one changeset of `replace` changes. Neither emits a separate `position` changeset any more. Read `getNode(groupId)` after `await Promise.resolve()`.
    - `setNodeCollapsed` / `toggleNodeCollapsed` are queued: read the flag after a microtask or in `(nodesChange)`. Two toggles in one tick cancel out. `sizeGroupToChildren` on an unknown group is a no-op.
    - `groupNodes`, `sizeGroupToChildren`, `setNodeGroup` and `dissolveGroup` land pending writes before they plan, so `flow.addNodes(n); await flow.groupNodes([n.id])` groups `n`, and a move or data write issued just before is kept. In a controlled flow they also wait for the host's re-bind (one render) before planning, and `dissolveGroup` does it again after `onBeforeDelete`, so they resolve a render later than in an uncontrolled flow. Always `await` them before reading the result.
  - Edge cases: in a controlled host that applies after the next render (or never), the helpers plan from what the store holds after that render.
  - Verify: `npx vitest run src/lib/services/ng-flow.service.spec.ts` (describes dissolveGroup, groupNodes, sizeGroupToChildren, collapse writers, and "group helpers in a real controlled host: writes issued just before land first").
- **New (React parity):**
  - `injectOnNodesChangeMiddleware(fn, { injector }?)` / `injectOnEdgesChangeMiddleware(fn, { injector }?)`: register a middleware from an injection context (or pass `{ injector }`); it unregisters on destroy. Middleware maps are keyed by `string | symbol`.
  - `setNodes` / `setEdges` accept an updater `(items) => items`; `NgFlowInstance` follows React's `GeneralHelpers`.
  - Dev warning `'ng-controlled-frozen'` (item 1).
  - FlowHistory `undo()` / `redo()` go through the queue and now work in controlled hosts (before they were silently reverted); they emit only the items that changed. They apply asynchronously (a microtask), `canUndo` / `canRedo` flip immediately. In a controlled host, make at most one history call (`commit`, `transaction`, `undo`, `redo`) per render: the store sees the host's re-bind only at the next render, so two `undo()` calls in one tick record the pre-undo state twice on the redo stack (the next `redo()` skips a step), and a `transaction()` right after an unbound change makes one `undo()` revert both. Wait for a render between calls from code (`afterNextRender`); UI clicks are already a render apart. `undo()` stays synchronous (it returns `boolean`), so it can't wait itself. Verify: `npx vitest run src/lib/services/flow-history.service.spec.ts` (describe "several undos before the host re-binds (documented limitation)").
  - `<ng-flow>` JSDoc documents controlled vs uncontrolled and the frozen flow.
- **Deviations from React 13 (Part 1):**

  | Deviation | Reason |
  |---|---|
  | The queue flushes on a microtask, not in a layout effect | Angular has no "after state write, before paint" hook; the microtask is the closest equivalent and what Svelte uses |
  | The queue array is swapped before `run` | React drops a write pushed from the flush's own handler, an upstream bug |
  | Edge middleware runs on the edge queue | React registers it but never calls it, an upstream bug |
  | `fitView` before panZoom resolves once panZoom is set | React's promise hangs, an upstream bug |
  | Dev-mode warning `'ng-controlled-frozen'` | Agents need loud feedback, and Angular can't detect a missing output handler |

- **Perf:** controlled drag frame time, production builds, Chromium 159: `/stress` (625 nodes) 43.9 → 42.7 ms median, zoneless-200 19.7 → 19.8 ms. No regression.

### Added (additive API)

- `setViewport` resolves `boolean`; `setCenter` / `zoomIn` / `zoomOut` / `zoomTo` resolve
  `false` when interrupted.
- Overlapping `fitView` calls share one promise (every caller gets
  the last fit's result), and `fitBounds` calls share theirs. Pending fits settle with
  `false` when the flow is destroyed.
- Agent tools: `fit_view` / `fit_bounds` results gain `ended`; `set_viewport` now awaits
  its animation and returns a boolean (its JSON-RPC reply arrives after the animation).
- `BaseEdgeComponent` label inputs (`label`, `labelX`, `labelY`, style inputs).
- Key combinations for `deleteKeyCode`, `selectionKeyCode` and `multiSelectionKeyCode`
  (e.g. `'Meta+Backspace'`), with upstream `useKeyPress` semantics.
- `ReconnectEdgeOptions.onError` / `AddEdgeOptions.onError` (from `@angflow/system`).
- `HandleBounds`, `NodeHandle` exports.
- `forceColorMode` input (`'light' | 'dark'`): forces one flow's scheme, overriding the page.
- `@angflow/angular/style.css`, `@angflow/angular/base.css` and `@angflow/angular/xy-theme.css` export paths. `xy-theme.css` is `base.css` plus upstream's optional full theme (import it instead of `style.css`).
- Examples: the `xy-theme` example (route `/xy-theme`, alias `/examples/xy-theme`), which loads `xy-theme.css` through a `<link>` for that page only.
- `FlowStore.rawConnection` and `FlowStore.getFinalClickConnectionState()`.
- Examples: the `drag-threshold` example (port of upstream DragThreshold), in the examples app.
- `onBeforeDelete` may return `{ nodes, edges }` to delete exactly that set (the
  `OnBeforeDelete` type widens; boolean returns keep working).

### FlowStore additions

- New public `FlowStore` members: `fitBounds()`, `detachFlow(owner?)`,
  `updateClickConnectPreview()`, `connectionDragInProgress()`, `isClickConnectPreview()`
  and the static `FLOW_CALLBACKS` list. `FlowStore.reset()` now also clears the flow
  callbacks and the DOM node.

### System type change

- `PanZoomInstance.setViewport` resolves `Promise<boolean>` (was
  `Promise<ZoomTransform | undefined>`). Affects direct `@angflow/system` users only.

### Behaviour changes

- Touch now pans instead of starting a marquee when `panOnDrag` is on. Migration: hold
  the selection key to marquee with touch.
- Selected edges are elevated by default, and edge z-index follows
  `getElevatedEdgeZIndex`: `edge.zIndex ?? 0`, plus 1000 when the edge is selected and
  `elevateEdgesOnSelect` is on, plus the higher internal z of the source/target node when
  that node is in a sub-flow (has a `parentId`) or is selected with elevation on. The old
  code gave every edge `max(source z, target z)`, so top-level edges now sit at 0 (below
  nodes) unless elevated. `[elevateEdgesOnSelect]="false"` does NOT restore the old look.
  Migration: set `zIndex` on the edges that must sit above nodes, or keep elevation on.
  (The input was previously a no-op; `EdgeToolbar` now uses `getElevatedEdgeZIndex` too.)
- The arrow-key step is 5px (was 1px), x4 with Shift, through snapping and extent
  clamping. The position after the move (post snap/clamp) is announced in the aria-live
  region, as upstream's NodeWrapper does. Arrow keys skip selected nodes that aren't
  draggable. The aria-live region is not rendered when `disableKeyboardA11y` is set.
- Built-in edge labels are SVG inside the edge `<g>` (no more HTML overlay).
  Migration: styles targeting `.xy-flow__edge-label` as an HTML div must be rewritten
  for `.xy-flow__edge-textwrapper` / `-textbg` / `-text`, or use `labelStyle` /
  `labelBgStyle`. Numeric style values get `px` as in React. `EdgeTextComponent` is now
  `<g ngFlowEdgeText>`.
- Custom edges no longer get a renderer-drawn label. Migration: render it with
  `<ng-flow-base-edge [label] [labelX] [labelY]>`. Layout still measures these labels
  (via `data-edge-label-for`), like built-in ones.
- Background pattern ids are `pattern-<flowId><id>` and the pattern geometry
  (`patternTransform`, sizes, shapes) matches upstream. `color` / `bgColor` now set the
  `--xy-background-pattern-color-props` / `--xy-background-color-props` custom
  properties (previously `color` had no effect). Dark-mode pattern colours added (#5839).
  The dots `size` was a radius and is now a diameter (upstream), so existing dots render
  at half size: double `size` to keep them. `lineWidth` no longer scales with zoom.
- The pane cursor moved to `.xy-flow__pane::before` (#6029). Migration: cursor overrides
  targeting `.xy-flow__pane` itself should target `::before`; overrides for `.selection`
  must target both the pane and its `::before`.
- A pane click that does not move no longer turns on `nodesSelection` after a
  `selectionOnDrag` press, so it reaches `(paneClick)`.
- `getNodesBounds` (and the `get_nodes_bounds` tool) uses absolute positions for sub-flow
  children and skips nodes that aren't in the store (upstream behaviour).
- `reconnectEdge` with an options object but no `shouldReplaceId` now replaces the id.
- Unmounting a flow that shares a store detaches only that flow's wiring; a sibling or
  newly mounted `<ng-flow>` keeps its callbacks, DOM node and size.
- Deleting a parent deletes its descendants (keyboard, Controls, `deleteElements`, agent
  tools). Migration: to keep children, reparent them first (`setNodeGroup`) or mark them
  `deletable: false`.
- Programmatic deletion (`deleteElements`, Controls, agent tools) respects
  `deletable: false`.
- A non-deletable child of a deleted parent, or a non-deletable edge connected to a
  deleted node, survives with a dangling `parentId` / endpoint (upstream semantics).
- `(nodesDelete)` / `(edgesDelete)` / `(delete)` fire once per deletion (keyboard,
  Controls, `deleteElements`, `delete_elements` tool, `dissolveGroup`), before the
  removal is applied, in upstream's order (edges, then nodes, then `delete`). Migration:
  handlers that read the store expecting the elements gone must defer. The
  `apply_changes` `delete_elements` op writes through `setNodes` / `setEdges` and does
  not fire them (unchanged).
- Keyboard deletion is asynchronous: it goes through `deleteElements` (it used to be
  synchronous) and clears `nodesSelectionActive`. Failures of keyboard and Controls
  deletion, such as a throwing `onBeforeDelete`, are reported through `onError` with id
  `'delete-failed'`; they are no longer unhandled rejections.
- `onBeforeDelete` returning `undefined` / `null` (untyped JS) now throws a `TypeError`;
  it used to veto. This matches upstream. Migration: return `false` to veto.
- `KeyHandlerDirective` no longer has `nodesDelete` / `edgesDelete` / `deleteElements`
  outputs. Used standalone, it requires `NgFlowService` in its injector. Migration: use
  `<ng-flow>`'s outputs.
- `dissolveGroup` (and `dissolve_group`) moves the children out first, then deletes the
  group: `onBeforeDelete` sees only the group and its edges. The children are restored
  if the group survives (a veto, a narrowing hook or `deletable: false`) and also if the
  hook throws or rejects. A move made to a child while an async veto is pending is
  reverted. The intermediate reparent shows in `(nodesChange)`. An `extent: 'parent'`
  child of a top-level group loses `extent`. Under a grandparent, children keep it and
  stay where drawn except an `extent: 'parent'` child overhanging the grandparent, which
  is clamped into it (drawn inside it; the raw `position` is unchanged).
- Agent: `delete_elements` (the tool and the `apply_changes` op) cascades and skips
  `deletable: false`. Results list the ids actually deleted (the op used to echo the
  requested ids). `apply_changes` still bypasses `onBeforeDelete`.
- Agent: an `apply_changes` batch containing a `delete_elements` op is no longer fully
  synchronous (runs of other ops stay synchronous; batches without a delete are
  unchanged). In-process callers (`bridge.callTool`, `window.angflow.callTool`) should
  await `apply_changes` before issuing other calls. WebSocket text frames are
  dispatched one per macrotask, so they don't interleave unless an async
  `AGENT_CAN_MUTATE` gate resolves several requests together; binary frames
  (`await Blob.text()`) can interleave.

### Fixed

- Viewport animations settle when interrupted (#6064, #6158); pane extent cache
  (#5850, #6108, #6054); `Control` pan activation (#5922); middle-mouse pan from
  selections (#5902, #6119).
- Child before parent (#5915; `groupNodes` / `group_nodes` produce this order); internal
  selection state no longer mutated (#6097); `getNodesBounds` (#5871); `extent: 'parent'`
  unmeasured parent (#5889); resizer (#5998, #6084); `getNodesInside` (#5806);
  smooth-step bends (#6036); `reconnectEdge` / `addEdge` `onError` (#6055); `NodeProps`
  narrowing (#6131); dark-mode background (#5839); pane cursor (#6029); de-branded
  dev warnings (#5793).
- Pane click follows upstream order: a marquee end, a connection dropped on the pane and
  clicks during a connection no longer cancel click-to-connect, fire `(paneClick)` or
  reset the selection; a cancelling pane click emits `(clickConnectEnd)`. The connection
  line gets the `connection` and valid/invalid classes (custom lines are wrapped).
- The pane `selection` class tracks upstream `isSelecting`.
- Arrow-key move announcement.
- The `delete_elements` tool description named the wrong result keys (`deletedNodes` /
  `deletedEdges`); the tool returns `deletedNodeIds` / `deletedEdgeIds`.
- Shared-store unmount; MiniMap follows a new `panZoom` after remount;
  `selectNodesData` only emits when node data changes.
- `base.css` no longer includes angflow's theme token block (it carried `style.css`'s colours).
- MiniMap: its background follows the colour scheme. `bgColor` now writes `--xy-minimap-background-color-props`, as upstream does; it used to paint an opaque `#f0f0f0` rect, so the minimap stayed light in dark mode.
- Built-in default, input and output nodes honour `sourcePosition` / `targetPosition`; they were hard-coded to top / bottom. As upstream's NodeWrapper, any node whose `type`, `sourcePosition` or `targetPosition` changes is re-measured, so its edges follow the moved handles.
- `NgFlowService.updateNodeInternals()` re-routes edges when only handle positions changed (same node size); edges used to keep the old handle bounds until an unrelated update.
- The shipped CSS contained un-flattened native `&` nesting (32 selectors in `style.css`, 24 in `base.css`), which browsers without CSS nesting dropped. The CSS is now bundled with postcss (`postcss-import`, `postcss-nested`, `autoprefixer`), which flattens everything.


## 0.3.2

### Changed

- Lowered the `@angular/core` / `@angular/common` peer range from `>=21.0.0` back
  to `>=19.0.0`. The published partial-Ivy output only requires linker 17.1+
  (its `minVersion` is set by the features used — signal inputs — not by the
  compiler that built it), so the library is consumable from Angular 19+ even
  though it is built and tested on Angular 21. Verified by building an Angular 19
  app against the packed output.

### Fixed

- `NgFlowService` now imports `DOCUMENT` from `@angular/common` instead of
  `@angular/core`. `@angular/core` only re-exports `DOCUMENT` on Angular 20+, so
  the previous import broke Angular 19 consumers at bundle time
  (`No matching export … for import "DOCUMENT"`). `@angular/common` exports it on
  both 19 and 21.

## 0.3.0

### Added

- `<ng-flow>` `[autoPanOnNodeFocus]` input (default `true`) — pans the viewport
  when a node receives keyboard focus, matching React's `autoPanOnNodeFocus`.
- Selection box is now draggable as a group and keyboard-movable (arrow keys,
  Shift = 4×, Escape clears the selection), matching React's `NodesSelection`.

### Changed

- Minimap wheel-zoom default changed: `zoomStep` now defaults to `1` (was `10`),
  matching React's runtime default. The minimap also gained functional
  `pannable`/`zoomable`/`inversePan` inputs (previously pan/zoom interactions
  were always-on and unclamped — they now respect `translateExtent` and the new
  inputs' React-parity defaults `pannable=false`/`zoomable=false`).
- `setCenter` now honors `options.interpolate` (`'smooth'` | `'linear'`);
  previously the option was accepted but ignored.

### Removed

- `(autoPanStart)` / `(autoPanEnd)` outputs. They were declared "Not yet wired",
  never emitted, and have no React equivalent. Removed as never-functional API.

## 0.2.0

Current release (group auto-size: `getGroupBounds` + `sizeGroupToChildren`).
For detailed history prior to this file's introduction, see
`git log --oneline -- packages/angular`. Future releases append entries here.
