# E2a: library parity with React 13 (store semantics and API surface)

Status: design, 2026-11-27. Part of the upstream 1.0 reconciliation, roadmap E2. E2 is split in two:
- E2a: the library gaps (this spec);
- E2b: port all 23 missing React examples onto the fixed library and refresh `docs/examples-parity.md`.

E2a has two parts, and each gets its own plan, reviews and push:
- **Part 1 (E2a-1), store semantics:** the high-risk behaviour change.
- **Part 2 (E2a-2), API surface:** mostly additive.

Research notes, with file:line references for every item below, are in `docs/superpowers/specs/2026-11-27-e2a-research/`:
- `controlled-mode.md`: controlled vs uncontrolled flows, plus the impact inventory;
- `upstream-gaps.md`: G1–G18 and divergences D1–D19;
- `examples-mapping.md`: the 23 examples, for E2b.

The rest of this spec cites them as **[CM §x]**, **[UG Gx/Dx]** and **[EM]**.

## Policy

- **Match React 13 (`packages/react`, system 1.0.1), and port its code where it exists.** This was decided on 2026-11-27, because upstream has far more maintainers.
- **Breaking changes are acceptable in this release (0.4.0, unpublished), but regressions are not.**
  - Every behaviour change has a spec that proves the new behaviour.
  - The full suite stays green: unit tests, both example builds, the examples' `ng test`, and the upstream e2e suite with FRAMEWORK=ng and 0 known failures.
- **Deviations** are allowed only where Angular forces them or where upstream has a clear bug. Each one is listed under "Deliberate deviations" with its reason.
- **Docs are written for AI coding agents.** Every breaking change gets a recipe in the CHANGELOG:
  - what to search for (an exact symbol or regex);
  - the code before and after;
  - edge cases;
  - how to verify: the `tsc` error you'll see, or the test to run.

## Decisions (brainstorm 2026-11-27)

1. **Controlled mode matches React.** Changes are applied internally only when `[defaultNodes]` / `[defaultEdges]` is bound. In a controlled flow the store only emits, and the host applies the changes and passes `[nodes]` / `[edges]` back.
2. **Instance writes go through React's batch queue.** `setNodes` / `setEdges` accept an array or an updater. `addNodes`, `updateNode*`, `updateEdge*` and `changeParent` all push to the queue. The queue is flushed on a microtask, diffed into `add` / `replace` / `remove` changes, and emitted. As a result `updateNode` emits `replace`, which reverses E1's Svelte-style split.
3. **Middleware scope:**
   - Node middleware runs only on the node-queue flush and on drag positions (`updateNodePositions`), as in React.
   - Edge middleware runs on the edge-queue flush. That is React's evident intent; React registers edge middleware but never calls it, which is an upstream bug.
4. **Agent bridge: draft, commit once, settle.** Each tool works on a local `{nodes, edges}` draft and commits one write. If a controlled host never applies the changes, the tool reports `applied: false` instead of failing.
5. **Rich labels:** `label?: string | TemplateRef<{ $implicit: Edge }>`, rendered as children of the SVG `<text>`.
6. **Store access:** export `injectFlowStore()` and document which `FlowStore` members are readable.
7. Settled by the policy, without a separate question:
   - a lone `'+'` key never matches, as upstream;
   - the initial empty selection is emitted;
   - error002 is ported as a dev-mode warning;
   - React's uncontrolled edge queue emits nothing, and that is ported verbatim;
   - the queue applies `next`, not the middleware output, as React does.
8. **New sub-project H**, after E3 and before F: agent-oriented shipped docs. It covers `MIGRATION.md` for 0.3→0.4 (including recipes added after the fact for A–E1), `AGENTS.md` / `llms.txt`, and the package `files` field.

---

## Part 1 (E2a-1): store semantics

### 1.1 Controlled vs uncontrolled [CM §1, §3.1]

- **`FlowStore.emitNodeChanges(changes)` / `emitEdgeChanges(changes)`** replace `triggerNodeChanges` / `triggerEdgeChanges`. They are a verbatim port of React `store/index.ts:268-309`:
  - an empty list returns early;
  - one `NodeChangeset` is built;
  - `if (hasDefaultNodes()) setNodes(changeset.applyTo(nodes()))`;
  - then `onNodesChange?.(changeset)`.
  - No middleware runs here.
- **Delete the drag fast path** and the `allowFastPath` option. The library never mutates a user node object. Also remove the shallow-clone workarounds that existed only because of that mutation: FlowHistory snapshot, and the bridge `dispatch` / `apply_changes`.
- **`reset()`** clears `hasDefaultNodes` / `hasDefaultEdges`.
- **`[defaultNodes]` / `[defaultEdges]`** are adopted at the first input-effect run, not in `ngOnInit`, so first-render `nodesInitialized` and `fitView` match React's `initialState` [CM Q12].
- **`updateNodeInternals`** keeps the system lookup mutation, so `measured` and handle bounds stay live internally in both modes. Two changes:
  - replace `nodes.update(n => [...n])` with `bumpVersion()`;
  - drop the extra `updateAbsolutePositions` if a spec shows the system call already covers it.

  It then calls `emitNodeChanges(dimensionChanges)`.
- **Remove `applyDimensionChanges`** and the README section "Controlled mode and `measured`". `adoptUserNodes` already keeps `measured` when the host drops it [CM §1.4].
- **Unchanged code paths:** selection, resize, delete, keyboard and tween all emit through `emit*`. In a controlled flow, a host that doesn't apply leaves the flow frozen, as React does.
- **Dev-mode guard.** The `(nodesChange)` / `(edgesChange)` outputs are always wired, so a missing handler can't be detected that way. Instead, the dev mode (`isDevMode()`) checks one CD after the first emitted changeset. It warns once per flow, through `onError` with an angflow-specific id `'ng-controlled-frozen'`, when all of these hold:
  - the flow is controlled;
  - a `position` or `select` changeset was emitted;
  - the `[nodes]` identity did not change.

  The message names the fix: apply `changes.applyTo(nodes)`, or use `[defaultNodes]`. This is the "fail loudly for agents" rule; React has no equivalent, so it is listed as a deviation.

### 1.2 Batch queue [UG G1/G2, D5, D16, D17]

- **`utils/changes.ts`** gets an internal `getElementsDiffChanges({ items, lookup })`, a verbatim port of React `utils/changes.ts:18-64`.
- **`services/update-queue.ts`** holds `UpdateQueue<T>`. A `push` schedules one `queueMicrotask` flush, and `flush()` is callable synchronously. The array is swapped before `run`, so a write pushed from inside the flush's handler is not lost; that is a deviation, see below.
- **`FlowStore.nodeQueue` / `edgeQueue`** run React BatchProvider `index.tsx:28-92` verbatim:
  - fold the queued items;
  - diff;
  - run the middleware (§1.3);
  - `if (hasDefault*) set*(next)`;
  - emit if there are changes. The node queue skips an empty emit, the controlled edge queue emits even when empty, and the uncontrolled edge queue never emits.
  - When there are no changes but a fit is queued, the node queue uses the rAF `setNodes` fallback, guarded for SSR.

  `FlowStore.flushQueues()` is internal and is used by tests and the bridge.
- **NgFlowService, in React `useReactFlow`'s shape:**
  - `setNodes(nodes | updater)` and `setEdges(edges | updater)`;
  - `addNodes` / `addEdges` push `prev => [...prev, ...new]`;
  - `updateNode(id, update, { replace })` pushes a `prev.map(...)` updater. It uses `{...node, ...patch}`, or the full node when `replace && isNode(next)`;
  - `updateNodeData`, `updateEdge`, `updateEdgeData` and `changeParent` build on these.
  - Viewport methods and `deleteElements` stay direct, as in React.
- **`NgFlowInstance`** types follow React's `GeneralHelpers`.
- **Remove `NgFlowService.batch()`.** The queue coalesces synchronous calls. `store.batch()` stays internal, for version-bump coalescing.
- **`getNodes()` / `getEdges()` / `toObject()`** return shallow copies, as React does [UG D1].
- **Read-after-write:** right after a write, `getNodes()` returns the old state until the flush, as in React. The JSDoc says so.

### 1.3 Middleware [UG D11]

- **Node middleware runs in exactly two places:**
  - `updateNodePositions`, before the emit;
  - the node-queue flush.
- **Edge middleware** runs in the edge-queue flush, on the diff before it is emitted. In an uncontrolled flow the edge queue doesn't emit, so the middleware has no effect there. That follows from porting the React queue.
- **Registration.** Keep `onNodesChangeMiddleware(id, fn)` / `onEdgesChangeMiddleware(id, fn)` on the service. Add `injectOnNodesChangeMiddleware(fn)` / `injectOnEdgesChangeMiddleware(fn)`, keyed by a `Symbol` and unregistered through `DestroyRef`, which is React's hook shape. Both are exported.

### 1.4 Connect [UG G3 c.3, G5, D8]

`FlowStore.connectExtended(params)` ports React `Handle/index.tsx:120-134`:
- `edgeParams = {...defaultEdgeOptions, ...params}`;
- `if (hasDefaultEdges()) setEdges(addEdge(edgeParams, edges(), { onError }))`. This is direct and emits no `(edgesChange)`, as in React;
- then the flow emits `(connect)`, and after that the handle's `(onConnect)` fires, in React's order.

Drag-connect and click-connect both use it. The `defaultEdgeOptions` sync also propagates `undefined` [UG D15].

### 1.5 fitView queued until measured [UG G12, D18]

- **`FlowStore.queueFitView(options)`:**
  - sets `fitViewQueued` and the options;
  - pushes `n => [...n]` onto the node queue;
  - returns the shared resolver's promise.
- **`NgFlowService.fitView`** and the Controls fit button use it. The immediate `store.fitView` stays internal.
- **Drain points:** `setNodes` (when the nodes are initialized), `updateNodeInternals`, `setPanZoom` and the queue's no-change rAF branch.
- **Deliberate deviation:** the `setPanZoom` drain is kept, so the promise never hangs. Upstream's hangs before panZoom exists.

### 1.6 `updateNodeInternals` deferred [UG G11, D9]

- Elements are collected synchronously with `.xy-flow__node[data-id="${CSS.escape(id)}"]`, which removes the clash with edge ids.
- The store call runs in `requestAnimationFrame`, synchronously when rAF is unavailable.

### 1.7 angflow-only helpers become compute-then-write [CM §3.2, Q9]

These helpers have no React reference. Each one computes its result from the current lookup up front and issues one queued write, never reading the store back:
- `setNodePositions` without animation emits position changes;
- `setNodeCollapsed` goes through `updateNode`;
- `groupNodes`, `sizeGroupToChildren` and `setNodeGroup` each use one `setNodes(prev => …)` updater that adds the group and reparents and repositions the members;
- `applyLayout`;
- `dissolveGroup` computes its deletion set with `getElementsToRemove` on a locally reparented copy, **before** emitting, so the cascade can never delete the children. That is a data-loss guard, and a spec proves the children survive.

### 1.8 FlowHistory [CM §4.4]

- `restore` goes through `setNodes` / `setEdges`, so it is queued and emitting. Undo therefore works in controlled hosts; today a controlled host silently reverts it.
- Document that undo and redo are applied asynchronously.

### 1.9 Agent bridge [CM §4.3, Q1, Q3]

- **Draft model.** Every mutating tool, and every `apply_changes` op, runs pure helpers against a draft taken from `getNodes()` / `getEdges()`.
  - Existence and duplicate-id checks, `getElementsToRemove`, and return values all come from the draft.
  - The commit is one `setNodes(draft.nodes)` plus one `setEdges(draft.edges)`.
  - Rollback discards the draft, so the snapshot restore goes away.
- **`whenSettled()`** (internal; on the service or the bridge):
  1. flush the queues;
  2. wait for the next render of the attached flow (`afterNextRender` with the flow's injector), so a controlled host's rebind has reached the store. With no flow attached, it waits for a microtask instead.

  Only after that does the tool emit `flow.state`, run `layout_nodes`' fit, and resolve.
- **`applied: false`.** After settling, the tool compares the store with the draft. If they differ (the host vetoed the changes or didn't apply them), the result gains `applied: false` and a warning goes to `reportError`. Undo and redo commit through `setNodes`.
- **Labels.** Agent payloads carry string labels only (`typeof label === 'string' ? label : null`), because of §2.3.
- **AGENT_BRIDGE.md** is rewritten in the same commit:
  - a new section on controlled vs uncontrolled hosts;
  - the ordering notes;
  - the rollback and concurrency notes;
  - duplicate ids, now checked against the draft;
  - the `applied` field.

  If a tool description changes, the mcp snapshot is regenerated.

### 1.10 Perf gate [CM Q4/Q5]

- **Benchmark.** A controlled drag frame now costs O(n): host `applyTo`, then the input effect, then `adoptUserNodes`. Benchmark the drag frame time on `stress` (625 nodes) and on the 200-node zoneless seed, before and after, with the same Playwright trace method E3 will use.
- **Acceptance:** the median frame time regresses by at most 1.5×, or stays under 16 ms.
- **If it fails:** optimise inside the library, for example an incremental adopt for position-only diffs. Never by mutating user nodes again. Record the numbers in the report.

### 1.11 Part 1 migration surface [CM §4]

- **Library specs:** about 17 files, roughly 400–500 tests.
  - A shared `seedUncontrolled(store, nodes, edges)` helper wraps `setDefaultNodesAndEdges`.
  - Service writes are followed by `await flushed()`.
  - The `updateNode` change-shape assertions become `replace`.
  - The fast-path specs are deleted.
- **New specs:**
  - a frozen controlled flow;
  - a controlled flow whose host applies the changes;
  - connect adds an edge only in an uncontrolled flow;
  - queue composition, the diff kinds, and the edge-queue quirks;
  - middleware scope;
  - `reset()` clears the flags;
  - the `dissolveGroup` children survive;
  - the frozen-flow dev warning;
  - the bridge in uncontrolled hosts, in controlled hosts that apply, and in controlled hosts that don't.
- **Examples:** all 55 hosts already apply `changes.applyTo` [CM §4.1]. Re-check every example that writes through the service and reads back straight after (`set-nodes-batching`, `update-node`, kitchen-sink, `floating-tidy`, `layouting`, `save-restore`, `stress`, agent examples), and fix any stale read.
- **Generic-tests host:** already React's contract. Rerun the full ng e2e set.

---

## Part 2 (E2a-2): API surface

### 2.1 `defaultEdgeOptions` in rendering [UG G3]

- The edge renderer merges `{...defaultEdgeOptions, ...edge}` per edge, memoised in a WeakMap keyed by both the edge and the options object, so the `edgeMemo` identity check still holds. Type, classes, `animated`, `hidden`, `selectable` and the other flags, `zIndex`, `interactionWidth`, label and markers all see the merged edge.
- Edge event outputs emit the merged edge, as React does.
- `getEdges()` stays raw.

### 2.2 Markers [UG G4, D4]

- A `defaultMarkerColor` store signal, defaulting to `'#b1b1b7'` and synced from the input.
- **`markers`** comes from the system `createMarkerIds(edges, { id: rfId, defaultColor, defaultMarkerStart, defaultMarkerEnd })`.
- **Template:** a port of React `MarkerDefinitions`, `Marker` and `MarkerSymbols`:
  - an `svg.xy-flow__marker[aria-hidden]`, rendered only when there are markers;
  - a `marker.xy-flow__arrowhead` element carrying `markerWidth` / `markerHeight` (default 12.5), `markerUnits` (default `strokeWidth`) and `orient` (default `auto-start-reverse`);
  - an open `arrow` polyline vs a closed, filled `arrowclosed` polyline;
  - inline style colour semantics: a string colour, `null` for the CSS variable, an explicit `undefined` for `none`.
- An unknown type reports error009 once and renders nothing.
- **Breaking:** a string marker is a marker **id**, wrapped as `url('#id')`.

### 2.3 Rich labels [UG G6]

- **Types:** `EdgeLabelOptions.label` and `EdgeProps.label` become `string | TemplateRef<{ $implicit: Edge }>`.
- **Rendering:** `EdgeTextComponent` renders a template label with `ngTemplateOutlet` inside `<svg:text>`. The context is memoised per edge.
- **Re-measure:** template labels re-measure through a `ResizeObserver` on the `<text>`, written through a signal.
- **Docs:** state that elements in the template need the `svg:` prefix, for example `<svg:tspan>`. HTML labels stay the job of `EdgeLabelRenderer`, as upstream.
- **Serialisation:** the bridge, `toObject` docs, history and layout handle non-string labels. The bridge sends strings only.

### 2.4 BaseEdge and custom edges [UG G7, D6, D7]

- **New BaseEdge inputs:**
  - `id`, set on the visible path;
  - `className`, appended to the path's class;
  - `pathLength`;
  - `style` as `CSSProperties | string`.
- The visible path is rendered before the interaction path, which uses `stroke-opacity="0"`. A falsy `interactionWidth` omits the interaction path.
- The exported built-in edges pass `[id]`.
- Custom edges receive `style`, and the renderer **provides `EDGE_ID`** to them; it is exported today but never provided.

### 2.5 Hook-shaped injection functions (React hooks with no angflow counterpart)

These are new exports. Each one needs an injection context, or an `{ injector }` option:
- **`injectNodeConnections({ id?, handleType?, handleId?, onConnect?, onDisconnect? } | () => params)`** [UG G8/G9]:
  - the id is inferred from `NODE_ID`, and error014 is thrown when there is none;
  - equality uses `areConnectionMapsEqual`;
  - the callbacks fire only after the first run.
  - Add `UseNodeConnectionsParams` to system types; check it against upstream system first.
  - `selectNodeConnections` delegates to it, with React's param names.
- **`injectKeyPress(keyCode | Signal, { target, actInsideInputWithModifier, preventDefault })`** [UG G14, D13]:
  - works standalone, without a flow;
  - ports upstream matching exactly: input suppression, exact count, Meta keyup clear, the `preventDefault` rule, and a reset on blur and contextmenu;
  - a lone `'+'` never matches.
  - `KeyPressTracker` is aligned with it, and `selectKeyPressed` delegates to it.
- **`injectOnSelectionChange({ onChange })`** and `NgFlowService.onSelectionChange(fn)` [UG G13, D10]:
  - backed by `FlowStore.onSelectionChangeHandlers`;
  - the listener compares ids in lookup order, unsorted;
  - the initial empty selection is emitted;
  - `(selectionChange)` is typed with the generics.
  - `selectSelectedElements` gains id-membership equality.
- **`injectOnViewportChange({ onStart, onChange, onEnd })`**: a port of `useOnViewportChange`.
- **`nodesState(initial)` / `edgesState(initial)`**: the equivalents of React's `useNodesState` / `useEdgesState`. Each returns a writable signal and a handler, `onChange: (cs) => sig.set(cs.applyTo(sig()))`.
- **`injectFlowStore()` / `injectNgFlowService()`** are exported [UG G18]. The README gets a "readable store state" table, taken from UG G18 c. Writable callback fields such as `onNodesChange` are documented, so a DevTools ChangeLogger can wrap them [UG G15]. `emit*`, the queues and `batch` are `@internal`.

### 2.6 Selectors and instance helpers [UG G10, D2, D3, D12]

- **`selectNodesData`** gains React's overloads:
  - a single id (or a `Signal` of one) returns an object or `null`;
  - an array (or a `Signal` of one) returns an array, de-duplicated through a `Set`;
  - it reads `nodes()` rather than `version()`, with shallow equality.

  `selectEdgesData` is aligned with the same overloads.
- **`getIntersectingNodes` / `isNodeIntersecting`** take `Node | { id } | Rect` and an optional `nodes` list. They use `nodeToRect` with `nodeOrigin` and React's overlap rule.
- **`getNodesBounds`** accepts `(Node | InternalNode | string)[]`.

### 2.7 Box selection [UG D14]

- Pane marquee selection also selects the edges connected to the selected nodes, honouring `edge.selectable ?? defaultEdgeOptions.selectable ?? true`.
- It emits only when the id sets change (`areSetsEqual`), as React's Pane does.

### 2.8 error002 [UG G17]

- In dev mode, an effect compares the `nodeTypes` / `edgeTypes` maps value by value per key. When a component under a key changes, it emits `(error)` `'002'` once.
- `nodeTemplateMap` is excluded.

### 2.9 Retire the generic-test overrides [UG D19]

Remove the overrides under `examples/angular/src/app/generic-tests/overrides/` that exist only because of these gaps, then run `check:generic-tests` and e2e.

---

## Deliberate deviations (each listed in the CHANGELOG)

| Deviation | Reason |
|---|---|
| The queue flushes on a microtask, not in a layout effect | Angular has no "after state write, before paint" hook; the microtask is the closest equivalent and is what Svelte uses |
| The queue array is swapped before `run` | React drops a write pushed from the flush's own handler, which is an upstream bug |
| Edge middleware runs on the edge queue | React registers it but never calls it, which is an upstream bug |
| `fitView` before panZoom resolves once panZoom is set | React's promise hangs, which is an upstream bug |
| Dev-mode frozen-flow warning `'ng-controlled-frozen'` | Agents need loud feedback, and Angular can't detect a missing output handler |
| No generic SVG attribute spread on BaseEdge | Angular can't spread props; only the `id`, `className`, `pathLength` and `style` inputs are supported |
| Labels in templates need `svg:` prefixes | The Angular template namespace is fixed where the template is declared |

## Docs

- **CHANGELOG (`packages/angular`):** an "#### React parity (E2a)" block. For each break, an agent-oriented recipe covering search, before → after, edge cases and verification:
  - controlled flows no longer apply changes;
  - instance writes are queued, and `updateNode*` emits `replace`;
  - `applyDimensionChanges` is removed;
  - `triggerNodeChanges` is renamed to `emitNodeChanges`;
  - `batch()` is removed;
  - `getNodes()` returns copies;
  - middleware scope;
  - a string marker is an id;
  - `selectNodesData` returns an object or `null` for a single id;
  - the selection initial emit and order;
  - the key-press `'+'` change;
  - the intersection signature.
- **`packages/system/CHANGELOG.md`:** `UseNodeConnectionsParams`.
- **README:**
  - controlled vs uncontrolled, including the frozen flow and `defaultNodes={[]}`;
  - queue timing;
  - the new `inject*` functions;
  - the readable store state table;
  - TemplateRef labels;
  - markers.

  Delete the "measured" section.
- **AGENT_BRIDGE.md:** per §1.9.
- **Report:** an "E2a results" section, with the perf numbers.

## Out of scope

- The 23 example ports (E2b).
- E3 perf work, beyond the §1.10 gate.
- Shipped MIGRATION, AGENTS and `llms.txt` docs (H).
- Svelte-only APIs.

## Verification (each part)

- Unit tests (system, angular, mcp), `tsc`, typecheck, lint and codespell pass.
- Both example builds and the examples' `ng test` pass.
- The mcp snapshot is unchanged, or regenerated with the reason stated.
- E2e verdict OK with 0 known failures.
- Part 1: the §1.10 perf numbers are recorded.
- **Manual Chromium check:**
  - Part 1: a controlled drag; a frozen flow showing the dev warning; uncontrolled connect; an agent tool on a controlled host.
  - Part 2: marker colour precedence; a TemplateRef label.
