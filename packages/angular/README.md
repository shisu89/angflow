# @angflow/angular

An Angular library for building node-based UIs, interactive flow charts, and diagrams. Angular 17+, signals-based, OnPush everywhere, no RxJS in the store.

Angular port of [xyflow](https://github.com/xyflow/xyflow) — the library behind [React Flow](https://reactflow.dev) and [Svelte Flow](https://svelteflow.dev). The framework-agnostic core (`@angflow/system`) is a republish of `@xyflow/system`, so drag, pan/zoom, handle routing, and resize logic are identical to what React Flow ships.

## Features

- **Drag & drop nodes** with snap-to-grid support
- **Multiple edge types** — bezier, straight, step, smooth-step, simple-bezier
- **Custom nodes** — render any Angular component as a node (forms, charts, etc.)
- **Custom edges** — build your own edge components
- **Connections** — drag between handles or click-to-connect
- **Selection** — click, shift-drag box select (partial mode), Ctrl/Cmd multi-select
- **Keyboard shortcuts** — Delete/Backspace, Ctrl+A, Escape, arrow keys
- **Pan & zoom** — scroll, pinch, double-click, or use the controls panel
- **Minimap** — interactive viewport preview with customizable node styling
- **Background** — dots, lines, or cross patterns with configurable gap/size
- **Controls** — zoom in/out, fit view, lock interactivity
- **Node toolbar** — context toolbars positioned relative to nodes
- **Edge toolbar** — context toolbars positioned on edges
- **Node resizer** — drag handles to resize nodes
- **Accessibility** — ARIA labels, keyboard navigation, screen reader announcements
- **Dark mode** — follows the system or page theme, or force one flow with `forceColorMode` (see [Theming](#theming))

## Requirements

- Angular 17+
- Standalone components (no NgModule needed)

## Installation

```bash
npm install @angflow/angular @angflow/system
```

## Quick Start

```typescript
import { Component } from '@angular/core';
import {
  NgFlowComponent,
  HandleComponent,
  BackgroundComponent,
  ControlsComponent,
  MiniMapComponent,
  Position,
} from '@angflow/angular';
import type { Node, Edge, Connection, NodeChangeset, EdgeChangeset } from '@angflow/angular';
import { addEdge } from '@angflow/system';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [NgFlowComponent, BackgroundComponent, ControlsComponent, MiniMapComponent],
  template: `
    <div style="width: 100vw; height: 100vh;">
      <ng-flow
        [nodes]="nodes"
        [edges]="edges"
        [fitView]="true"
        (nodesChange)="onNodesChange($event)"
        (edgesChange)="onEdgesChange($event)"
        (connect)="onConnect($event)"
      >
        <ng-flow-background variant="dots" />
        <ng-flow-controls />
        <ng-flow-minimap />
      </ng-flow>
    </div>
  `,
})
export class App {
  nodes: Node[] = [
    { id: '1', type: 'input', position: { x: 250, y: 0 }, data: { label: 'Start' } },
    { id: '2', position: { x: 250, y: 150 }, data: { label: 'Process' } },
    { id: '3', type: 'output', position: { x: 250, y: 300 }, data: { label: 'End' } },
  ];

  edges: Edge[] = [
    { id: 'e1-2', source: '1', target: '2' },
    { id: 'e2-3', source: '2', target: '3' },
  ];

  onNodesChange(changes: NodeChangeset) {
    this.nodes = changes.applyTo(this.nodes);
  }

  onEdgesChange(changes: EdgeChangeset) {
    this.edges = changes.applyTo(this.edges);
  }

  onConnect(connection: Connection) {
    this.edges = addEdge(connection, this.edges) as Edge[];
  }
}
```

## Theming

Import one stylesheet in your global styles:

```css
@import '@angflow/angular/style.css';   /* structure + angflow's default look (dist/style.css still works) */
```

- `style.css`: everything. `base.css`: structure plus upstream's minimal base look (no built-in node padding, handle sizing or control-button styling). `xy-theme.css`: `base.css` plus upstream's optional full theme; import it **instead of** `style.css`.
- All styles are in `@layer xyflow`, so your unlayered CSS always wins. An unlayered global reset (`* { margin: 0; padding: 0 }`) also wins, so put it in an earlier layer: `@layer reset, xyflow;`.
- The colour scheme follows the system (`prefers-color-scheme`) by default. For page-level theming set `<html data-theme="dark">` (or a `.dark` / `.light` class on an ancestor).
- Force one flow with `<ng-flow forceColorMode="dark" />`.
- Override the `--xy-*` variables to restyle, for example `.xy-flow { --xy-edge-stroke: #999; --xy-node-border-radius: 8px; }`.
- Needs `light-dark()`: Chrome/Edge 123, Firefox 120, Safari 17.5.

## Example App

A full example app lives at [`examples/angular/`](../../examples/angular) in this repo. It's the best place to see working code for every feature — custom nodes and edges, sub-flows, node/edge toolbars, drag-from-sidebar, save/restore, connection validation, and more.

```bash
pnpm install          # from the repo root (first time only)
cd examples/angular
npm run dev           # opens http://localhost:4200
```

The example consumes `@angflow/angular` and `@angflow/system` via pnpm `workspace:*`, so local edits in `packages/angular/` are picked up immediately — no rebuild or reinstall step needed.

The app ships three sections:

- **Gallery** ([`src/app/examples/`](../../examples/angular/src/app/examples)) — focused, one-feature-per-page demos (overview, custom node/edge, edge types, floating edges, node resizer, connection validation, drag-from-sidebar, sub-flows, node/edge toolbars, custom minimap, background variants, save/restore)
- **Showcase** ([`src/app/showcase/`](../../examples/angular/src/app/showcase)) — an end-to-end demo with a node palette, inspector panel, and simulation service; a good template for a real app
- **Kitchen Sink** ([`src/app/kitchen-sink/`](../../examples/angular/src/app/kitchen-sink)) — exercises nearly every feature together with a live event log

## Custom Nodes

Create any Angular component and register it as a node type. The preferred way to read per-node state is `injectNgFlowNode<TData>()`, which returns reactive read-only signals for every property the library tracks (`id`, `data`, `selected`, `dragging`, `zIndex`, `isConnectable`, `position`, `sourcePosition`, `targetPosition`, `dragHandle`, `type`, `collapsed`). Use the `nodrag` CSS class on interactive elements (inputs, dropdowns) to prevent drag interference.

```typescript
import { Component, ChangeDetectionStrategy, inject } from '@angular/core';
import {
  HandleComponent,
  Position,
  NgFlowService,
  injectNgFlowNode,
} from '@angflow/angular';

interface FormData { title: string; name: string; type: string }

@Component({
  selector: 'app-form-node',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [HandleComponent],
  template: `
    <ng-flow-handle type="target" [position]="Position.Top" [isConnectable]="node.isConnectable()" />
    <div class="my-node" [class.selected]="node.selected()">
      <h3>{{ node.data()?.title }}</h3>
      <div class="nodrag">
        <input [value]="node.data()?.name" (input)="onNameChange($event)" />
        <select [value]="node.data()?.type" (change)="onTypeChange($event)">
          <option value="string">String</option>
          <option value="number">Number</option>
        </select>
      </div>
    </div>
    <ng-flow-handle type="source" [position]="Position.Bottom" [isConnectable]="node.isConnectable()" />
  `,
})
export class FormNodeComponent {
  readonly Position = Position;
  readonly node = injectNgFlowNode<FormData>();

  private flowService = inject(NgFlowService);

  onNameChange(event: Event) {
    this.flowService.updateNodeData(this.node.id(), {
      name: (event.target as HTMLInputElement).value,
    });
  }

  onTypeChange(event: Event) {
    this.flowService.updateNodeData(this.node.id(), {
      type: (event.target as HTMLSelectElement).value,
    });
  }
}
```

Register it:

```typescript
nodeTypes = { formNode: FormNodeComponent };
```

```html
<ng-flow [nodes]="nodes" [edges]="edges" [nodeTypes]="nodeTypes" ...>
```

#### Legacy: flat `@Input()`s

The original API — declaring one `@Input()` per tracked property — is still fully supported, so existing custom nodes keep working without changes:

```typescript
export class FormNodeComponent {
  readonly Position = Position;
  readonly id = input.required<string>();
  readonly data = input<FormData>();
  readonly selected = input(false);
  readonly isConnectable = input(true);
  // ...plus type, dragging, zIndex, positionAbsoluteX/Y,
  //    sourcePosition, targetPosition, dragHandle as needed
}
```

Prefer `injectNgFlowNode()` for new code: one injection call replaces ~13 input declarations, the signals are reactive in the same way, and you only pull the fields you actually use.

## Programmatic API

Inject `NgFlowService` for viewport control, node/edge manipulation, and spatial queries:

```typescript
const flowService = inject(NgFlowService);

flowService.fitView();
flowService.zoomIn();
flowService.addNodes({ id: '4', position: { x: 0, y: 0 }, data: { label: 'New' } });
flowService.updateNodeData('2', { label: 'Updated' });
flowService.updateNodeData('2', (node) => ({ count: (node.data['count'] as number) + 1 })); // updater receives the node
flowService.updateNode('2', { position: { x: 10, y: 20 } }, { replace: false });
flowService.changeParent('2', 'group-1'); // reparent, keeping the node in place; null detaches
flowService.deleteElements({ nodes: [{ id: '1' }] });
flowService.screenToFlowPosition({ x: event.clientX, y: event.clientY });
flowService.toObject(); // { nodes, edges, viewport }
```

Reactive selectors return signals:

```typescript
const node = flowService.selectNode('2');                    // Signal of the node (or undefined)
const edge = flowService.selectEdge('e1');                   // Signal of the edge (or undefined)
const internals = flowService.selectInternalNodes(['1', '2']); // Signal of internal nodes, in the given order
```

`updateNode`, `updateNodeData`, `updateEdge` and `updateEdgeData` take an optional `{ replace: true }` to swap the element (or its `data`) wholesale instead of merging.

## Floating Edges

Set `edgeMode="floating"` and edges attach wherever the line to the peer node's
center crosses each node's border — no handle declarations needed:

```html
<ng-flow [nodes]="nodes" [edges]="edges" edgeMode="floating" />
```

Works with nodes that declare zero handles, which makes it ideal for
programmatic / agent-driven graphs. Note: a node with no handles cannot
originate an interactive drag-connection — declared handles still work for
starting connections while rendering stays floating. For per-edge control in
the default mode, set `floating` on individual handles instead:
`<ng-flow-handle type="source" [floating]="true" />`.

## Auto-Layout

`layoutNodes` is a pure dagre wrapper — feed it your nodes and edges, get back
a map of top-left positions:

```ts
import { layoutNodes } from '@angflow/angular/layout'; // needs @dagrejs/dagre installed

const positions = layoutNodes(flow.getNodes(), flow.getEdges(), { direction: 'LR' });
flow.setNodePositions(positions);

// or in one call:
flow.applyLayout(layoutNodes, { direction: 'LR' });
```

Options: `direction` (`'TB' | 'LR' | 'BT' | 'RL'`, default `'TB'`), `nodeSep`
(default 50), `rankSep` (default 80). Node dimensions resolve from `measured` → `width`/`height` →
`initialWidth`/`initialHeight` → 150×40, and edge labels reserve dagre space from
`labelWidth`/`labelHeight` (auto-measured by `applyLayout`) or a default box when an
edge has a non-empty `label`. Any function with the same shape plugs into
`applyLayout` (elk, custom grids, …).

### Controlled vs uncontrolled

angflow follows React Flow 13. Whether a flow applies changes itself depends on which input you bind:

| You bind | Mode | Who applies changes | Instance writes (`NgFlowService`) |
|---|---|---|---|
| `[nodes]` / `[edges]` | Controlled | The host, in `(nodesChange)` / `(edgesChange)` with `changes.applyTo(...)` | Emit only; the host must apply them |
| `[defaultNodes]` / `[defaultEdges]` | Uncontrolled | The store, before the output fires | Applied by the store |
| Neither | Nothing stored | Nobody | Emit only; nothing is stored |
| `[defaultNodes]="[]"` | Uncontrolled, empty | The store | Applied; use this to drive a flow only through `NgFlowService` |

Nodes and edges are decided independently. With both `[defaultNodes]` and `[nodes]` bound, changes apply internally and a new `[nodes]` identity still overwrites the store.

**A controlled flow whose host does not apply changes is frozen**: nodes don't move, selections don't show, deletes do nothing. In dev mode angflow reports this once, after the first position or select changeset, through `(error)` with code `'ng-controlled-frozen'` and a `console.warn`. Fix it with `nodes = changes.applyTo(nodes)` in `(nodesChange)`, or bind `[defaultNodes]`.

Controlled (the host owns the arrays):

```typescript
import { Component } from '@angular/core';
import { NgFlowComponent, type Node, type Edge, type NodeChangeset, type EdgeChangeset } from '@angflow/angular';

@Component({
  selector: 'app-controlled',
  standalone: true,
  imports: [NgFlowComponent],
  template: `
    <div style="width: 100vw; height: 100vh;">
      <ng-flow
        [nodes]="nodes"
        [edges]="edges"
        (nodesChange)="onNodesChange($event)"
        (edgesChange)="onEdgesChange($event)"
      />
    </div>
  `,
})
export class ControlledFlow {
  nodes: Node[] = [{ id: '1', position: { x: 0, y: 0 }, data: { label: 'A' } }];
  edges: Edge[] = [];

  onNodesChange(changes: NodeChangeset) {
    this.nodes = changes.applyTo(this.nodes);
  }

  onEdgesChange(changes: EdgeChangeset) {
    this.edges = changes.applyTo(this.edges);
  }
}
```

Uncontrolled (the store owns the arrays; read them back through `NgFlowService`, which a child of `<ng-flow-provider>` shares with the flow):

```typescript
import { Component, inject } from '@angular/core';
import {
  NgFlowComponent,
  NgFlowProviderComponent,
  NgFlowService,
  type Node,
  type Edge,
} from '@angflow/angular';

@Component({
  selector: 'app-save-button',
  standalone: true,
  template: `<button (click)="save()">Save</button>`,
})
export class SaveButton {
  private flow = inject(NgFlowService);

  save() {
    console.log(this.flow.toObject()); // { nodes, edges, viewport }
  }
}

@Component({
  selector: 'app-uncontrolled',
  standalone: true,
  imports: [NgFlowProviderComponent, NgFlowComponent, SaveButton],
  template: `
    <ng-flow-provider>
      <div style="width: 100vw; height: 90vh;">
        <ng-flow [defaultNodes]="initialNodes" [defaultEdges]="initialEdges" />
      </div>
      <app-save-button />
    </ng-flow-provider>
  `,
})
export class UncontrolledFlow {
  initialNodes: Node[] = [{ id: '1', position: { x: 0, y: 0 }, data: { label: 'A' } }];
  initialEdges: Edge[] = [];
}
```

(`[defaultNodes]` / `[defaultEdges]` are read once, at the first input-effect run; later changes to them are ignored. In an uncontrolled flow `(connect)` needs no handler: the store adds the edge before it emits `(connect)`, and then the handle's `(onConnect)`.)

#### Writes through `NgFlowService` are queued

`setNodes`, `setEdges` (an array or an updater), `addNodes`, `addEdges`, `updateNode`, `updateNodeData`, `updateEdge`, `updateEdgeData`, `changeParent` and `fitView` go through React's batch queue. The queue flushes on a microtask and is diffed into `add` / `replace` / `remove` changes: one changeset per flush, and `updateNode*` / `updateEdge*` emit `replace`. `deleteElements` and the viewport methods are direct.

Reading straight after a write returns stale data until the microtask runs:

```typescript
flow.addNodes({ id: '4', position: { x: 0, y: 0 }, data: { label: 'New' } });
flow.getNode('4');              // undefined: not flushed yet
await Promise.resolve();
flow.getNode('4');              // the node (uncontrolled, or a host that applied the changes)
```

Prefer the updater form, so several writes in one tick compose: `flow.setNodes((nodes) => nodes.map((n) => (n.id === id ? { ...n, selected: true } : n)))`. `getNodes()` / `getEdges()` / `toObject()` return shallow copies (`getNode(id)` / `getEdge(id)` return the live item). To drive a flow only through the service, with no host arrays, bind `[defaultNodes]="[]"` and `[defaultEdges]="[]"`; with neither input bound, writes only emit and nothing is stored.

`fitView()` waits until the nodes are measured, as in React: on an empty flow it keeps waiting, and so it does while a node that isn't `hidden` has never been measured (for example one that never renders, off-screen under `onlyRenderVisibleElements`). Children of a collapsed group don't count. Don't `await` it on a path that must finish. `updateNodeInternals` measures in the next animation frame.

#### Undo / redo (`FlowHistoryService`)

Provide `FlowHistoryService` next to `<ng-flow>`, wrap undoable writes in `history.transaction(() => ...)`, and bind `history.undo()` / `history.redo()` to buttons (`canUndo()` / `canRedo()` are signals). Restores go through the queue, so they apply on the next microtask and a controlled host must apply them like any change. In a controlled flow, make at most one history call per render: the store sees the host's re-bind only at the next render, so a second `undo()` in the same tick records a wrong redo point, and a `transaction()` right after an unbound change merges both into one undo step. From code, wait for a render between calls:

```typescript
import { afterNextRender, inject, Injector } from '@angular/core';

const injector = inject(Injector);
const rendered = () => new Promise<void>((r) => afterNextRender(() => r(), { injector }));
history.undo();
await rendered();
history.undo();
```

#### Change middleware

Register a middleware from an injection context (or pass `{ injector }`); it unregisters when the context is destroyed:

```typescript
import { Component } from '@angular/core';
import { injectOnNodesChangeMiddleware, injectOnEdgesChangeMiddleware } from '@angflow/angular';

// Must be created inside <ng-flow> or <ng-flow-provider> (it injects the flow's store).
@Component({ selector: 'app-middleware', standalone: true, template: '' })
export class MiddlewareHost {
  constructor() {
    // Node middleware runs on drag positions, arrow-key moves and the node-queue flush.
    injectOnNodesChangeMiddleware((changes) => changes.filter((c) => c.type !== 'position' || c.id !== 'locked'));
    // Edge middleware runs on the controlled edge-queue flush.
    injectOnEdgesChangeMiddleware((changes) => changes);
  }
}
```

Selection, measurement, `deleteElements` removals, the position tween and `setNodePositions` do not run middleware: use `[onBeforeDelete]` to veto deletes, or filter in your `(nodesChange)` handler.

## Changes

`(nodesChange)` / `(edgesChange)` emit a `NodeChangeset` / `EdgeChangeset` (upstream 1.0's changes API). Apply it with `changes.applyTo(nodes)`; the methods below inspect or edit it.

| Method | What it does |
|---|---|
| `applyTo(items)` | Returns the items with every change applied |
| `getByType('position')` | The changes of one type, typed per type |
| `getForNode(id)` / `getForEdge(id)` | The changes for one element |
| `toArray()` | A plain `NodeChange[]` / `EdgeChange[]` |
| `for (const c of changes)` | Iterates the changes, grouped by element |
| `isEmpty()` | `true` when there are no changes |
| `getNewNodes()` / `getNewEdges()` | The items from `'add'` changes |
| `add(change)` / `remove(...)` / `removeForNode(id)` / `clear()` | Edit the changeset |

```ts
onNodesChange(changes: NodeChangeset<MyNode>) {
  for (const p of changes.getByType('position')) { /* ... */ }
  this.nodes = changes.applyTo(this.nodes);
}
```

In an uncontrolled flow (`[defaultNodes]` / `[defaultEdges]`) changes are applied before emitting, so clearing or removing changes inside a handler cancels nothing (as in React Flow). In a controlled flow (`[nodes]` / `[edges]`) nothing is applied and your handler must do it (see [Controlled vs uncontrolled](#controlled-vs-uncontrolled)); there, `changes.remove(c)` or `changes.clear()` before `changes.applyTo(...)` does cancel those changes, because your `applyTo` is the only apply.

## Animations

Turn on `[animate]` and the flow animates node entries (fade + scale) and
programmatic position changes (smooth tween, edges tracking mid-flight):

```html
<ng-flow [nodes]="nodes" [edges]="edges" [animate]="true" />
<!-- or tune the duration: -->
<ng-flow [animate]="{ duration: 200 }" />
```

Animated paths: `setNodePositions`, `applyLayout`, and the agent bridge's
`layout_nodes` tool. Dragging is never animated, a drag cancels any in-flight
tween on that node, and everything is disabled under `prefers-reduced-motion`.
Per-call override: `flow.setNodePositions(positions, { animate: false })`.

## Group Collapse

Set `collapsed: true` on a group/parent node and angflow folds it: descendants stop
rendering, the box drops to a header strip (`.collapsed` CSS class), and edges crossing
the boundary reroute onto the box (parallels merge). It is nesting-aware — edges reroute
to the outermost collapsed ancestor.

```ts
flow.setNodeCollapsed(groupId, true);   // or toggleNodeCollapsed(groupId)
```

`collapsed` lives on the node, so in controlled mode it round-trips through
`(nodesChange)` like any other field. A merged (deduped) display edge is render-only and
carries its underlying edge ids on `collapsedFrom`; a 1:1 rerouted edge keeps its original
identity. Rerouted edges attach to the box via the normal edge geometry — cleanest under
`edgeMode="floating"`. The collapsed box renders at `--xy-node-collapsed-height` (40px
default); auto-sizing the expanded box to its children is separate.

## Group Auto-Size

Compute a box that wraps a group's members, or have the service size a group for you:

```ts
import { getGroupBounds } from '@angflow/angular';

// Pure: bounds in the same coordinate space as the members you pass.
const box = getGroupBounds(members, { padding: 24, headerHeight: 40 });

// Imperative: size + position a group to wrap its children, keeping them pinned.
await flow.sizeGroupToChildren(groupId, { padding: 24, headerHeight: 40 });
```

`getGroupBounds` resolves member sizes `measured → width → 0` and applies an asymmetric top
(`headerHeight`) vs. other-sides (`padding`) inset. `sizeGroupToChildren` sets the group's
`width`/`height` and moves its top-left to wrap its `parentId` children, re-basing the children so
they stay visually fixed (nested groups handled via absolute-coordinate translation). It is a no-op
for a childless group.

## Architecture

- **Signal-based state** — Angular 17+ signals for fine-grained reactivity (no RxJS in the store)
- **OnPush everywhere** — all components use `ChangeDetectionStrategy.OnPush`
- **`@angflow/system` core** — framework-agnostic drag, pan/zoom, handle, and resize logic
- **Standalone components** — no NgModule, tree-shakeable

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Delete / Backspace | Remove selected elements |
| Ctrl+A / Cmd+A | Select all |
| Escape | Deselect all |
| Arrow keys | Move selected nodes |
| Shift + drag | Box select |
| Ctrl/Cmd + click | Multi-select |

## Coming from React Flow?

The public API is modeled on React Flow deliberately. `<ng-flow>` mirrors `<ReactFlow>`, `<ng-flow-handle>` mirrors `<Handle>`, `inject(NgFlowService)` replaces `useReactFlow()`, and state hooks (`useNodes`, `useEdges`, `useViewport`) become signals on the service (`flowService.nodes`, `.edges`, `.viewport`). Use `changes.applyTo(...)` on the `(nodesChange)` / `(edgesChange)` outputs (a `NodeChangeset` / `EdgeChangeset`) the same way you'd use `useNodesState` / `useEdgesState`. See the [root README](../../README.md#coming-from-react-flow) for a full mapping table.

## Credits

Built on top of [xyflow](https://github.com/xyflow/xyflow) by [webkid GmbH](https://webkid.io/). The framework-agnostic core (`@angflow/system`) is a republish of `@xyflow/system`; upstream fixes and features flow through.

**Why xyflow as the base?** Pan/zoom, drag, handle routing, and resizer math are hard to get right — xyflow has years of production use shaking those edge cases out, and it deliberately splits that interaction layer from the framework-specific view layer. That split is what makes a faithful Angular port possible. Mirroring the React Flow API on top means the thousands of React Flow examples, Stack Overflow answers, and blog posts also work as documentation for angflow. See the [root README](../../README.md#why-build-on-xyflow) for the full rationale.

If you use angflow in production, please consider [sponsoring xyflow](https://github.com/sponsors/xyflow).

## License

MIT — inherited from xyflow.
