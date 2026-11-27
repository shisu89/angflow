import {
  DestroyRef,
  Inject,
  Injectable,
  InjectionToken,
  Injector,
  Optional,
  effect,
  inject,
  runInInjectionContext,
  signal,
} from '@angular/core';

import type { NgFlowService } from '../services/ng-flow.service';
import type { Node, Edge } from '../types';
import type { AgentLayoutFn, NodeTemplateSpec } from '../types/node-template';
import { GraphDraft, isDraftApplied } from './graph-draft';
import { AgentHistory } from './history';
import type { AgentHistoryOptions } from './history';
import { OpLog } from './op-log';
import type { OpLogEntry, OpLogOptions } from './op-log';
import { AGENT_TOOL_SCHEMAS } from './tool-schemas';
import type {
  AgentInbound,
  AgentResponse,
  AgentTransport,
  AgentEvent,
  AgentCanMutateFn,
} from './types';

/** Provider token holding the user-supplied transport(s). */
export const AGENT_TRANSPORTS = new InjectionToken<AgentTransport[]>('AngflowAgentTransports');

/** Provider token for history config. `false` disables history entirely. */
export const AGENT_HISTORY_OPTIONS = new InjectionToken<AgentHistoryOptions | false>(
  'AngflowAgentHistoryOptions',
);

/** Optional error sink. Receives transport/dispatch failures that the bridge swallows. */
export const AGENT_ON_ERROR = new InjectionToken<
  (err: unknown, ctx: { kind: 'transport-start' | 'transport-send' | 'dispatch'; transport?: AgentTransport; method?: string }) => void
>('AngflowAgentOnError');

/** Optional host-provided layout function backing the `layout_nodes` tool. */
export const AGENT_LAYOUT = new InjectionToken<AgentLayoutFn>('AngflowAgentLayout');

/** Optional host write-guard for mutating tools. */
export const AGENT_CAN_MUTATE = new InjectionToken<AgentCanMutateFn>('AngflowAgentCanMutate');

/** Optional sink receiving each applied mutating op (for host persistence/replay). */
export const AGENT_ON_OP = new InjectionToken<(entry: OpLogEntry) => void>('AngflowAgentOnOp');
/** Op-log config. `false` disables the op-log + get_changes_since. Default { maxOps: 1000 }. */
export const AGENT_OPLOG_OPTIONS = new InjectionToken<OpLogOptions | false>('AngflowAgentOpLogOptions');

const ERROR_INVALID_PARAMS = -32602;
const ERROR_METHOD_NOT_FOUND = -32601;
const ERROR_FLOW_NOT_FOUND = -32000;
const ERROR_INTERNAL = -32603;
const ERROR_MUTATION_DENIED = -32001;

const MUTATING_TOOLS = new Set<string>([
  'add_node',
  'add_nodes',
  'add_edge',
  'add_edges',
  'update_node',
  'update_node_data',
  'update_edge',
  'update_edge_data',
  'delete_elements',
  'set_nodes',
  'set_edges',
  'group_nodes',
  'set_node_group',
  'set_group_collapsed',
  'dissolve_group',
]);
// apply_changes is treated specially — see dispatch logic.

// Tools that mutate the node-template registry. They change rendering state but
// not graph nodes/edges, so they are canMutate-gated and op-logged, but NOT put
// through the graph-history snapshot (an undo can't restore a template).
const TEMPLATE_TOOLS = new Set<string>(['register_node_template', 'unregister_node_template']);

// Non-history tools that still plan from the store (undo/redo diff against it; the selection
// tools read the current selection). Like the mutating tools, they settle pending writes first.
const SETTLE_FIRST_TOOLS = new Set<string>(['undo', 'redo', 'select_nodes', 'select_edges', 'deselect_all']);

/** Max flow.state emission rate while any node drag is in progress. */
const DRAG_STATE_EMIT_INTERVAL_MS = 100;

type RegisteredFlow = {
  service: NgFlowService;
  /** Tears down the watcher and prevents any in-flight microtask from emitting. */
  dispose: () => void;
};

type ToolHandler = (
  flow: NgFlowService,
  params: Record<string, unknown>,
) => unknown | Promise<unknown>;

/**
 * Routes JSON-RPC requests from one or more transports to registered
 * `NgFlowService` instances, and pushes change events back to the agent.
 *
 * Provide via {@link provideAgentBridge}; register a flow by calling
 * `register(id, ngFlowService)` from `(init)` on `<ng-flow>`.
 *
 * @example
 * ```ts
 * // appConfig.ts
 * providers: [
 *   provideAgentBridge({
 *     transports: [new WindowTransport({ namespace: 'angflow' })],
 *   }),
 * ]
 *
 * // some-component.ts
 * bridge = inject(AngflowAgentBridge);
 *
 * onInit(flow: NgFlowService) {
 *   this.bridge.register('main', flow);
 * }
 * ```
 */
@Injectable({ providedIn: 'root' })
export class AngflowAgentBridge {
  /** Schemas for every exposed tool — feed straight to a Claude / OpenAI tools array. */
  readonly toolSchemas = AGENT_TOOL_SCHEMAS;

  private readonly flows = new Map<string, RegisteredFlow>();
  private readonly transports: AgentTransport[];
  private readonly history: AgentHistory | null;
  private readonly opLog: OpLog | null;
  private readonly onOp: ((entry: OpLogEntry) => void) | null;
  private readonly handlers = new Map<string, ToolHandler>();
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly layoutFn: AgentLayoutFn | null;
  private readonly canMutate: AgentCanMutateFn | null;
  private started = false;
  private nextInProcessId = 1;
  // Shared across flows; mintId's per-flow collision check guarantees uniqueness.
  private nextNodeIdSeq = 0;
  private warnedOnBeforeDeleteBypass = false;

  /** Bumped every time a flow registers/unregisters. Useful for diagnostics. */
  readonly registeredFlows = signal<string[]>([]);

  private readonly onError:
    | ((err: unknown, ctx: { kind: 'transport-start' | 'transport-send' | 'dispatch'; transport?: AgentTransport; method?: string }) => void)
    | null;

  constructor(
    @Optional() @Inject(AGENT_TRANSPORTS) transports: AgentTransport[] | null,
    @Optional() @Inject(AGENT_HISTORY_OPTIONS) historyOptions: AgentHistoryOptions | false | null,
    @Optional() @Inject(AGENT_ON_ERROR) onError: ((err: unknown, ctx: { kind: 'transport-start' | 'transport-send' | 'dispatch'; transport?: AgentTransport; method?: string }) => void) | null,
    @Optional() @Inject(AGENT_LAYOUT) layoutFn: AgentLayoutFn | null,
    @Optional() @Inject(AGENT_CAN_MUTATE) canMutate: AgentCanMutateFn | null,
    @Optional() @Inject(AGENT_ON_OP) onOp: ((entry: OpLogEntry) => void) | null,
    @Optional() @Inject(AGENT_OPLOG_OPTIONS) opLogOptions: OpLogOptions | false | null,
  ) {
    this.transports = transports ?? [];
    this.history =
      historyOptions === false ? null : new AgentHistory(historyOptions ?? undefined);
    this.onError = onError ?? null;
    this.layoutFn = layoutFn ?? null;
    this.canMutate = canMutate ?? null;
    this.onOp = onOp ?? null;
    this.opLog = opLogOptions === false ? null : new OpLog(opLogOptions ?? undefined);
    this.installHandlers();
    this.start();
    this.destroyRef.onDestroy(() => this.stop());
  }

  private reportError(err: unknown, ctx: { kind: 'transport-start' | 'transport-send' | 'dispatch'; transport?: AgentTransport; method?: string }): void {
    if (!this.onError) return;
    try {
      this.onError(err, ctx);
    } catch {
      // An onError handler must not crash the bridge.
    }
  }

  /**
   * A draft of the flow's graph for one tool call. Queued writes land first, so
   * the draft (and the single commit that replaces the store arrays) starts from
   * them rather than folding over them. In a controlled flow `dispatch` has already
   * waited for the host's re-bind (`settleWrites`); the flush here catches writes
   * queued since (it is a no-op otherwise).
   */
  private draftOf(flow: NgFlowService): GraphDraft {
    flow.flushQueues();
    return new GraphDraft(flow.getStoreGraph());
  }

  /**
   * Commit a draft once (`setNodes` / `setEdges`, skipped for an untouched side),
   * settle, and report whether the store now holds the draft. An untouched draft
   * commits nothing and counts as applied.
   */
  private async commitDraft(flow: NgFlowService, draft: GraphDraft): Promise<boolean> {
    const nodesTouched = draft.touched.nodes.size > 0;
    const edgesTouched = draft.touched.edges.size > 0;
    if (!nodesTouched && !edgesTouched) return true;
    if (nodesTouched) flow.setNodes(draft.nodes);
    if (edgesTouched) flow.setEdges(draft.edges);
    await flow.whenSettled();
    return isDraftApplied(flow.getStoreGraph(), draft);
  }

  /** Commit a draft-based tool's draft, then return its result, marked `applied: false` when the host didn't apply. */
  private async commit(flow: NgFlowService, draft: GraphDraft, method: string, result: unknown): Promise<unknown> {
    return this.settledResult(method, result, await this.commitDraft(flow, draft));
  }

  /**
   * `result` unchanged when `applied`; otherwise reported through `onError`
   * (`kind: 'dispatch'`) and returned with `applied: false` (see {@link withAppliedFalse}).
   */
  private settledResult(method: string, result: unknown, applied: boolean): unknown {
    if (applied) return result;
    this.reportError(
      new Error(
        `[angflow] ${method}: the host did not apply the changes (controlled flow without (nodesChange)/(edgesChange) applyTo?)`,
      ),
      { kind: 'dispatch', method },
    );
    return withAppliedFalse(result);
  }

  /**
   * Register a flow under `id`. The bridge subscribes to its `nodes`,
   * `edges`, and `viewport` signals and emits change events to all
   * transports.
   *
   * Returns a disposer; if not called manually, registration leaks until
   * the bridge itself is torn down. In Angular components, call from
   * `(init)` on `<ng-flow>` and pair with `OnDestroy`.
   */
  register(id: string, flow: NgFlowService): () => void {
    const existing = this.flows.get(id);
    if (existing) {
      // Idempotent re-register: same id + same service is a no-op so callers
      // can safely call from (init) without tracking lifecycle.
      if (existing.service === flow) {
        return () => this.unregister(id);
      }
      // Different service under the same id: tear down the old watcher and
      // drop history (the previous snapshots refer to a different graph and
      // restoring them into this service would corrupt it).
      existing.dispose();
      this.history?.dropFlow(id);
      this.opLog?.dropFlow(id);
    }

    const dispose = this.watchFlow(id, flow);
    this.flows.set(id, { service: flow, dispose });
    this.registeredFlows.set(Array.from(this.flows.keys()));
    this.emit({ event: 'flow.registered', params: { flowId: id } });

    return () => this.unregister(id);
  }

  unregister(id: string): void {
    const entry = this.flows.get(id);
    if (!entry) return;
    entry.dispose();
    this.flows.delete(id);
    this.history?.dropFlow(id);
    this.opLog?.dropFlow(id);
    this.registeredFlows.set(Array.from(this.flows.keys()));
    this.emit({ event: 'flow.unregistered', params: { flowId: id } });
  }

  /** Look up a registered flow. */
  getFlow(id: string): NgFlowService | undefined {
    return this.flows.get(id)?.service;
  }

  /** Mint a unique node/group id for a flow (collision-safe vs agent-supplied ids). */
  private mintId(flow: NgFlowService, prefix: string): string {
    let id: string;
    do {
      id = `${prefix}_${++this.nextNodeIdSeq}`;
    } while (flow.getNode(id));
    return id;
  }

  /**
   * Invoke a tool directly without going through a transport. Behaves
   * identically to a JSON-RPC request: captures a history snapshot, emits
   * `flow.history` / `flow.state` events, and throws a structured error
   * (with `code` and `data` attached) on failure.
   */
  async callTool(method: string, params: Record<string, unknown> = {}, opts?: { source?: string }): Promise<unknown> {
    const response = await this.dispatch({
      id: `in-process:${this.nextInProcessId++}`,
      method,
      params,
      source: opts?.source,
    });
    if ('error' in response) {
      const err = new Error(response.error.message) as Error & { code?: number; data?: unknown };
      err.code = response.error.code;
      err.data = response.error.data;
      throw err;
    }
    return response.result;
  }

  // ── Internals ────────────────────────────────────────────────────────

  private start(): void {
    if (this.started) return;
    this.started = true;
    for (const t of this.transports) {
      try {
        const maybePromise = t.start((req) => this.dispatch(req));
        if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
          (maybePromise as Promise<void>).catch((err) =>
            this.reportError(err, { kind: 'transport-start', transport: t }),
          );
        }
      } catch (err) {
        this.reportError(err, { kind: 'transport-start', transport: t });
      }
    }
  }

  /** Stop all transports. Invoked automatically when the owning injector is destroyed. */
  private stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const t of this.transports) {
      try {
        t.stop();
      } catch {
        // A transport that throws during teardown must not break the others.
      }
    }
  }

  private async dispatch(req: AgentInbound): Promise<AgentResponse> {
    const handler = this.handlers.get(req.method);
    if (!handler) {
      return {
        id: req.id,
        error: { code: ERROR_METHOD_NOT_FOUND, message: `Unknown method: ${req.method}` },
      };
    }
    try {
      const params = req.params ?? {};
      if (req.method === 'list_flows') {
        // list_flows ignores the service arg; null stub avoids resolving a flow.
        const result = await handler(null as unknown as NgFlowService, params);
        return { id: req.id, result };
      }
      const flow = this.resolveFlow(params['flowId']);
      const flowId = this.findFlowId(flow);
      const isApplyChanges = req.method === 'apply_changes';
      const isLayout = req.method === 'layout_nodes';
      // The guarded/recorded set: forward graph mutations only. Reads, selection,
      // viewport, and undo/redo/clear_history are intentionally NOT gated — the
      // guard protects against agent writes, not the host's own recovery ops.
      const isMutating = MUTATING_TOOLS.has(req.method) || isApplyChanges || isLayout;
      const isTemplateMutation = TEMPLATE_TOOLS.has(req.method);
      const source = req.source;
      if (this.canMutate && (isMutating || isTemplateMutation)) {
        let verdict: boolean | string;
        try {
          verdict = await this.canMutate({ method: req.method, params }, source);
        } catch (err) {
          this.reportError(err, { kind: 'dispatch', method: req.method });
          verdict = false; // fail safe
        }
        if (verdict !== true) {
          throw new MutationDeniedError(typeof verdict === 'string' && verdict ? verdict : 'Mutation denied by host.');
        }
      }

      // Pending page writes land before the snapshot and the tool's draft. Uncontrolled: a
      // synchronous queue flush. Controlled: the flush only emits, so also wait for the host's
      // re-bind (one render); planning from the store before it would fold stale items over them.
      if (isMutating || SETTLE_FIRST_TOOLS.has(req.method)) {
        const settling = flow.settleWrites();
        if (settling) await settling;
      }

      // Pre-mutation snapshot for history capture. Skipped for non-mutating tools.
      // The raw store arrays, not copies: nothing mutates store items in place,
      // and keeping identities lets an undo diff only what the call changed.
      // Queued writes landed above, so the snapshot matches the tool's draft.
      let snapshot: { nodes: readonly Node[]; edges: readonly Edge[] } | null = null;
      if (this.history && isMutating) {
        flow.flushQueues();
        snapshot = flow.getStoreGraph();
      }

      const result = await handler(flow, params);

      // Whether this call counts as a recordable mutation (mirrors the history
      // capture conditions). Computed independently of `this.history` so the
      // op-log records even when history is disabled.
      let recorded = false;
      if (isMutating && flowId) {
        if (isApplyChanges) {
          const ops = (params['ops'] as Array<Record<string, unknown>>) ?? [];
          recorded = ops.some(
            (o) => o['op'] !== 'select_nodes' && o['op'] !== 'select_edges' && o['op'] !== 'deselect_all',
          );
        } else if (isLayout) {
          const positions = (result as { positions?: Record<string, unknown> } | null)?.positions ?? {};
          recorded = Object.keys(positions).length > 0;
        } else {
          recorded = true;
        }
      }
      if (recorded && flowId) {
        if (this.history && snapshot) {
          this.history.capture(flowId, snapshot);
          this.emitHistory(flowId, source);
        }
        this.recordOp(flowId, req.method, params, source);
      }
      // Template-registry mutations are op-logged (for get_changes_since
      // visibility) but not history-snapshotted.
      if (isTemplateMutation && flowId) {
        this.recordOp(flowId, req.method, params, source);
      }

      return { id: req.id, result: result ?? null };
    } catch (err) {
      if (err instanceof FlowNotFoundError) {
        return { id: req.id, error: { code: ERROR_FLOW_NOT_FOUND, message: err.message } };
      }
      if (err instanceof MethodUnavailableError) {
        return { id: req.id, error: { code: ERROR_METHOD_NOT_FOUND, message: err.message } };
      }
      if (err instanceof InvalidParamsError) {
        return { id: req.id, error: { code: ERROR_INVALID_PARAMS, message: err.message } };
      }
      if (err instanceof ApplyChangesError) {
        return {
          id: req.id,
          error: {
            code: ERROR_INTERNAL,
            message: err.message,
            data: { failedIndex: err.failedIndex },
          },
        };
      }
      if (err instanceof MutationDeniedError) {
        return { id: req.id, error: { code: ERROR_MUTATION_DENIED, message: err.message } };
      }
      // Anything that lands here is an unexpected throw inside a handler — a
      // bug or an underlying service failure. Surface it via onError so the
      // host can log / report it; the wire response is still -32603.
      this.reportError(err, { kind: 'dispatch', method: req.method });
      return {
        id: req.id,
        error: {
          code: ERROR_INTERNAL,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private findFlowId(flow: NgFlowService): string | null {
    for (const [id, entry] of this.flows.entries()) {
      if (entry.service === flow) return id;
    }
    return null;
  }

  private emitHistory(flowId: string, source?: string): void {
    if (!this.history) return;
    const status = this.history.status(flowId);
    this.emit({ event: 'flow.history', params: { flowId, ...status, ...(source ? { source } : {}) } });
  }

  private recordOp(flowId: string, method: string, params: Record<string, unknown>, source?: string): void {
    if (!this.opLog) return;
    // Deep-clone params (JSON-RPC data): an added node or edge is the params
    // object itself, kept by reference in the store, so a later mutation of it
    // (by the caller, say) would otherwise rewrite the logged op.
    const entry = this.opLog.append(flowId, { method, params: cloneParams(params), source });
    if (this.onOp) {
      try { this.onOp(entry); } catch (err) { this.reportError(err, { kind: 'dispatch', method }); }
    }
  }

  private emit(evt: AgentEvent): void {
    for (const t of this.transports) {
      try {
        t.send(evt);
      } catch (err) {
        // Transport errors are isolated per-transport; never let one break the
        // bridge. Forward to onError if the host wants to observe them.
        this.reportError(err, { kind: 'transport-send', transport: t });
      }
    }
  }

  private resolveFlow(rawId: unknown): NgFlowService {
    if (typeof rawId === 'string' && rawId.length > 0) {
      const entry = this.flows.get(rawId);
      if (!entry) throw new FlowNotFoundError(`No flow registered with id "${rawId}"`);
      return entry.service;
    }
    if (this.flows.size === 0) {
      throw new FlowNotFoundError('No flows are registered with the agent bridge.');
    }
    if (this.flows.size > 1) {
      throw new InvalidParamsError(
        `Multiple flows registered (${Array.from(this.flows.keys()).join(', ')}); pass flowId to disambiguate.`,
      );
    }
    return this.flows.values().next().value!.service;
  }

  private watchFlow(id: string, flow: NgFlowService): () => void {
    let pending = false;
    let destroyed = false;
    let lastSignature = '';
    let lastEmitTime = Number.NEGATIVE_INFINITY;
    let trailingTimer: ReturnType<typeof setTimeout> | null = null;

    const emitState = (isDrag: boolean) => {
      // Re-read at emit time so coalesced/throttled bursts see the latest state.
      const params = {
        flowId: id,
        nodes: flow.getNodes(),
        edges: flow.getEdges().map(toAgentEdge),
        viewport: flow.getViewport(),
        selection: {
          nodeIds: flow.selectedNodes().map((n: Node) => n.id),
          edgeIds: flow.selectedEdges().map((e: Edge) => e.id),
        },
      };
      const sig = signatureOf(params);
      if (sig === lastSignature) return;
      lastSignature = sig;
      // Only record the drag-emission timestamp when actually in a drag — so a
      // non-drag emission (register, mutation tool) does not push back the next
      // drag frame's throttle window.
      if (isDrag) {
        lastEmitTime = Date.now();
      } else {
        lastEmitTime = Number.NEGATIVE_INFINITY;
      }
      this.emit({ event: 'flow.state', params });
    };

    const ref = runInInjectionContext(this.injector, () =>
      effect(() => {
        // Touch every signal we want to broadcast so the effect re-runs on change.
        flow.nodes();
        flow.edges();
        flow.viewport();
        flow.selectedNodes();
        flow.selectedEdges();

        if (pending) return;
        pending = true;
        queueMicrotask(() => {
          pending = false;
          // A queued microtask may outlive the effect (unregister between
          // effect run and microtask drain). Drop late emissions so we never
          // push state for a flowId that's no longer registered.
          if (destroyed) return;
          // While a drag is in flight the store re-emits nodes per pointer
          // frame; serializing the whole graph at that rate floods every
          // transport. Throttle to one emission per interval with a trailing
          // emit so the final drag state is never lost. The timer only
          // schedules the emission — no view state is written here.
          const dragging = flow.getNodes().some((n: Node) => n.dragging === true);
          if (dragging) {
            const elapsed = Date.now() - lastEmitTime;
            if (elapsed < DRAG_STATE_EMIT_INTERVAL_MS) {
              if (trailingTimer === null) {
                trailingTimer = setTimeout(() => {
                  trailingTimer = null;
                  if (destroyed) return;
                  emitState(true);
                }, DRAG_STATE_EMIT_INTERVAL_MS - elapsed);
              }
              return;
            }
          }
          if (trailingTimer !== null) {
            clearTimeout(trailingTimer);
            trailingTimer = null;
          }
          emitState(dragging);
        });
      }),
    );
    return () => {
      destroyed = true;
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      ref.destroy();
    };
  }

  private installHandlers(): void {
    this.handlers.set('list_flows', () => Array.from(this.flows.keys()));

    this.handlers.set('get_state', (flow, params) => {
      const hasGroup = params['groupId'] !== undefined;
      const hasBounds = params['bounds'] !== undefined;
      if (hasGroup && hasBounds) {
        throw new InvalidParamsError('Pass either "groupId" or "bounds", not both.');
      }
      const allNodes = flow.getNodes();
      const allEdges = flow.getEdges();
      let nodes = allNodes;
      let edges = allEdges;
      if (hasGroup) {
        const groupId = requireString(params, 'groupId');
        if (!flow.getNode(groupId)) {
          throw new InvalidParamsError(`get_state: no node with id "${groupId}".`);
        }
        const ids = descendantIdsOf(groupId, buildChildMap(allNodes));
        nodes = allNodes.filter((n) => ids.has(n.id));
        edges = inducedEdges(allEdges, ids);
      } else if (hasBounds) {
        const rect = requireRect(params, 'bounds');
        nodes = allNodes.filter((n) => flow.isNodeIntersecting(n, rect, true));
        const idSet = new Set(nodes.map((n) => n.id));
        edges = inducedEdges(allEdges, idSet);
      }
      return {
        nodes,
        edges: edges.map(toAgentEdge),
        viewport: flow.getViewport(),
        collapsedHiddenIds: flow.getCollapsedHiddenIds(),
      };
    });

    this.handlers.set('get_summary', (flow) => {
      const nodes = flow.getNodes();
      const edges = flow.getEdges();
      const childMap = buildChildMap(nodes);
      const groups = nodes
        .filter((n) => n.type === 'group')
        .map((g) => ({
          id: g.id,
          label: nodeTitle(g),
          collapsed: g.collapsed === true,
          memberCount: descendantIdsOf(g.id, childMap).size,
        }));
      return {
        counts: { nodes: nodes.length, edges: edges.length, groups: groups.length },
        groups,
        titles: nodes.map((n) => ({ id: n.id, type: n.type ?? 'default', label: nodeTitle(n) })),
        viewport: flow.getViewport(),
        bounds: nodes.length > 0 ? flow.getNodesBounds(nodes) : null,
        collapsedHiddenIds: flow.getCollapsedHiddenIds(),
      };
    });

    this.handlers.set('get_nodes', (flow) => flow.getNodes());
    this.handlers.set('get_edges', (flow) => flow.getEdges().map(toAgentEdge));

    this.handlers.set('get_node', (flow, params) => {
      const id = requireString(params, 'id');
      return flow.getNode(id) ?? null;
    });

    this.handlers.set('get_edge', (flow, params) => {
      const id = requireString(params, 'id');
      const edge = flow.getEdge(id);
      return edge ? toAgentEdge(edge) : null;
    });

    this.handlers.set('add_node', (flow, params) => {
      // Shallow-clone so we never mutate the caller's params object when minting.
      const raw = { ...requireObject(params, 'node') };
      if (raw['id'] == null || raw['id'] === '') {
        raw['id'] = this.mintId(flow, 'node');
      }
      const node = validateNodeShape(raw, 'add_node');
      const draft = this.draftOf(flow);
      assertNewIds(draft, 'node', [node], 'add_node');
      draft.addNodes([node]);
      return this.commit(flow, draft, 'add_node', draft.getNode(node.id) ?? null);
    });

    this.handlers.set('group_nodes', (flow, params) => {
      const nodeIds = optionalStringArray(params, 'nodeIds');
      if (!nodeIds || nodeIds.length === 0) {
        throw new InvalidParamsError('Param "nodeIds" must be a non-empty array of strings.');
      }
      const draft = this.draftOf(flow);
      for (const id of nodeIds) {
        if (!draft.hasNode(id)) throw new InvalidParamsError(`group_nodes: unknown node id "${id}".`);
      }
      const suppliedGroupId = typeof params['groupId'] === 'string' && params['groupId'] ? (params['groupId'] as string) : undefined;
      if (suppliedGroupId && draft.hasNode(suppliedGroupId)) {
        throw new InvalidParamsError(`group_nodes: a node with id "${suppliedGroupId}" already exists.`);
      }
      const groupId = suppliedGroupId ?? this.mintId(flow, 'group');
      const label = typeof params['label'] === 'string' ? (params['label'] as string) : undefined;
      const collapsed = typeof params['collapsed'] === 'boolean' ? (params['collapsed'] as boolean) : undefined;
      // padding/headerHeight: inline typeof (not optionalPositiveNumber) — 0 is a valid inset.
      const padding = typeof params['padding'] === 'number' ? (params['padding'] as number) : undefined;
      const headerHeight = typeof params['headerHeight'] === 'number' ? (params['headerHeight'] as number) : undefined;
      // The service's planning reads the lookup. This draft is the store graph
      // (the queues were just flushed), so the lookup describes the draft exactly.
      const plan = flow.planGroupNodes(nodeIds, { groupId, label, collapsed, padding, headerHeight });
      draft.replaceAll(plan.update(draft.nodes));
      return this.commit(flow, draft, 'group_nodes', { groupId });
    });

    this.handlers.set('set_node_group', (flow, params) => {
      const nodeId = requireString(params, 'nodeId');
      const draft = this.draftOf(flow);
      if (!draft.hasNode(nodeId)) throw new InvalidParamsError(`set_node_group: unknown node id "${nodeId}".`);
      const rawGroup = params['groupId'];
      if (rawGroup !== null && typeof rawGroup !== 'string') {
        throw new InvalidParamsError('Param "groupId" must be a string or null.');
      }
      const groupId = rawGroup as string | null;
      if (groupId !== null) {
        if (!draft.hasNode(groupId)) throw new InvalidParamsError(`set_node_group: unknown group id "${groupId}".`);
        if (groupId === nodeId || descendantIdsOf(nodeId, buildChildMap(draft.nodes)).has(groupId)) {
          throw new InvalidParamsError('set_node_group: groupId would create a cycle (it is the node or a descendant).');
        }
      }
      // Planned from the lookup, which describes this draft (see group_nodes).
      const patch = flow.planNodeGroup(nodeId, groupId);
      if (patch) draft.updateNode(nodeId, patch);
      return this.commit(flow, draft, 'set_node_group', { nodeId, groupId });
    });

    this.handlers.set('set_group_collapsed', (flow, params) => {
      const groupId = requireString(params, 'groupId');
      const draft = this.draftOf(flow);
      if (!draft.hasNode(groupId)) throw new InvalidParamsError(`set_group_collapsed: unknown group id "${groupId}".`);
      const collapsed = params['collapsed'];
      if (typeof collapsed !== 'boolean') throw new InvalidParamsError('Param "collapsed" must be a boolean.');
      draft.updateNode(groupId, { collapsed });
      return this.commit(flow, draft, 'set_group_collapsed', { groupId, collapsed });
    });

    this.handlers.set('dissolve_group', async (flow, params) => {
      const groupId = requireString(params, 'groupId');
      if (!flow.getNode(groupId)) throw new InvalidParamsError(`dissolve_group: unknown group id "${groupId}".`);
      // Service path: dissolveGroup runs onBeforeDelete and the delete callbacks.
      const memberIds = await flow.dissolveGroup(groupId);
      const result = { dissolvedGroupId: groupId, memberIds };
      // [] means nothing was emitted (veto / kept / deletable: false), or the group had no
      // children; only a dissolve with members has an outcome to check.
      if (memberIds.length === 0) return result;
      await flow.whenSettled();
      const stored = new Set(flow.getStoreGraph().nodes.map((n) => n.id));
      return this.settledResult('dissolve_group', result, !stored.has(groupId) && memberIds.every((id) => stored.has(id)));
    });

    this.handlers.set('get_group_bounds', (flow, params) => {
      const groupId = requireString(params, 'groupId');
      if (!flow.getNode(groupId)) return null;
      return flow.getGroupBox(groupId);
    });

    this.handlers.set('add_edge', (flow, params) => {
      const edge = validateEdgeShape(requireObject(params, 'edge'), 'add_edge');
      const draft = this.draftOf(flow);
      assertNewIds(draft, 'edge', [edge], 'add_edge');
      draft.addEdges([edge]);
      return this.commit(flow, draft, 'add_edge', agentEdgeOrNull(draft.getEdge(edge.id)));
    });

    this.handlers.set('update_node', (flow, params) => {
      const id = requireString(params, 'id');
      const patch = requireObject(params, 'patch') as Partial<Node>;
      validateStylePatch(patch, 'update_node/patch', 'node');
      const draft = this.draftOf(flow);
      if (!draft.hasNode(id)) return null;
      return this.commit(flow, draft, 'update_node', draft.updateNode(id, patch) ?? null);
    });

    this.handlers.set('update_edge', (flow, params) => {
      const id = requireString(params, 'id');
      const patch = requireObject(params, 'patch') as Partial<Edge>;
      validateStylePatch(patch, 'update_edge/patch', 'edge');
      const draft = this.draftOf(flow);
      if (!draft.hasEdge(id)) return null;
      return this.commit(flow, draft, 'update_edge', agentEdgeOrNull(draft.updateEdge(id, patch)));
    });

    this.handlers.set('delete_elements', async (flow, params) => {
      const nodeIds = optionalStringArray(params, 'nodeIds');
      const edgeIds = optionalStringArray(params, 'edgeIds');
      // Service path: deleteElements runs onBeforeDelete and the delete callbacks.
      const result = await flow.deleteElements({
        nodes: nodeIds?.map((id) => ({ id })) ?? [],
        edges: edgeIds?.map((id) => ({ id })) ?? [],
      });
      const out = {
        deletedNodeIds: result.deletedNodes.map((n: Node) => n.id),
        deletedEdgeIds: result.deletedEdges.map((e: Edge) => e.id),
      };
      if (out.deletedNodeIds.length === 0 && out.deletedEdgeIds.length === 0) return out;
      await flow.whenSettled();
      const graph = flow.getStoreGraph();
      const deadNodes = new Set(out.deletedNodeIds);
      const deadEdges = new Set(out.deletedEdgeIds);
      const applied = !graph.nodes.some((n) => deadNodes.has(n.id)) && !graph.edges.some((e) => deadEdges.has(e.id));
      return this.settledResult('delete_elements', out, applied);
    });

    this.handlers.set('set_nodes', (flow, params) => {
      const nodes = requireArray(params, 'nodes').map((n, i) =>
        validateNodeShape(n, `set_nodes[${i}]`),
      );
      const draft = this.draftOf(flow);
      draft.replaceAll(nodes);
      return this.commit(flow, draft, 'set_nodes', undefined);
    });

    this.handlers.set('set_edges', (flow, params) => {
      const edges = requireArray(params, 'edges').map((e, i) =>
        validateEdgeShape(e, `set_edges[${i}]`),
      );
      const draft = this.draftOf(flow);
      draft.replaceAll(undefined, edges);
      return this.commit(flow, draft, 'set_edges', undefined);
    });

    this.handlers.set('fit_view', async (flow, params) => {
      const padding = optionalPadding(params);
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      const minZoom = optionalPositiveNumber(params, 'minZoom');
      const nodeIds = optionalStringArray(params, 'nodeIds');
      const nodes = nodeIds
        ? nodeIds
            .map((id) => flow.getNode(id))
            .filter((n): n is Node => !!n)
            .map((n) => ({ id: n.id }))
        : undefined;
      const options = { padding, duration, minZoom, nodes };
      // Measure first: an interrupted fit, or a graph change mid-animation, still reports this call's target.
      const target = flow.measureFitView(options);
      // No target: nothing to fit (empty flow or no panZoom). A queued fit would wait forever.
      // fitViewBounded: unmeasured nodes that never render can't keep the call pending.
      const ended = target !== null ? await flow.fitViewBounded(options) : false;
      return { zoom: target?.zoom ?? NaN, clamped: target?.clamped ?? false, ended };
    });

    this.handlers.set('set_viewport', (flow, params) => {
      const viewport = requireObject(params, 'viewport') as { x: number; y: number; zoom: number };
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      return flow.setViewport(viewport, { duration });
    });

    this.handlers.set('get_viewport', (flow) => flow.getViewport());

    this.handlers.set('get_internal_node', (flow, params) => {
      const id = requireString(params, 'id');
      const internal = flow.getInternalNode(id);
      if (!internal) return null;
      return {
        id: internal.id,
        positionAbsolute: internal.internals?.positionAbsolute ?? internal.position,
        measured: internal.measured
          ? { width: internal.measured.width, height: internal.measured.height }
          : null,
        handleBounds: internal.internals?.handleBounds ?? null,
      };
    });

    this.handlers.set('get_nodes_bounds', (flow, params) => {
      const nodeIds = optionalStringArray(params, 'nodeIds');
      const nodes = nodeIds ? flow.getNodes(nodeIds) : flow.getNodes();
      return flow.getNodesBounds(nodes);
    });

    this.handlers.set('get_intersecting_nodes', (flow, params) => {
      const id = requireString(params, 'id');
      const partially = typeof params['partially'] === 'boolean' ? (params['partially'] as boolean) : true;
      const node = flow.getNode(id);
      if (!node) return [];
      return flow.getIntersectingNodes(node, partially);
    });

    this.handlers.set('is_node_in_area', (flow, params) => {
      const id = requireString(params, 'id');
      const area = requireObject(params, 'area') as { x: number; y: number; width: number; height: number };
      const partially = typeof params['partially'] === 'boolean' ? (params['partially'] as boolean) : true;
      const node = flow.getNode(id);
      if (!node) return false;
      return flow.isNodeIntersecting(node, area, partially);
    });

    this.handlers.set('get_outgoers', (flow, params) => {
      const id = requireString(params, 'id');
      // Use the signal-based selector then read its current value to stay non-reactive at the JSON boundary.
      return flow.selectOutgoers(id)();
    });

    this.handlers.set('get_incomers', (flow, params) => {
      const id = requireString(params, 'id');
      return flow.selectIncomers(id)();
    });

    this.handlers.set('get_connected_edges', (flow, params) => {
      const nodeIds = optionalStringArray(params, 'nodeIds');
      if (!nodeIds) throw new InvalidParamsError('Param "nodeIds" must be an array of strings.');
      return flow.getConnectedEdges(nodeIds).map(toAgentEdge);
    });

    this.handlers.set('get_node_connections', (flow, params) => {
      const nodeId = requireString(params, 'nodeId');
      const type = params['type'] ?? null;
      if (type !== null && type !== 'source' && type !== 'target') {
        throw new InvalidParamsError('Param "type" must be "source" or "target".');
      }
      const handleId = params['handleId'] ?? null;
      if (handleId !== null && typeof handleId !== 'string') {
        throw new InvalidParamsError('Param "handleId" must be a string.');
      }
      if (handleId !== null && type === null) {
        throw new InvalidParamsError('Param "handleId" requires "type": handle ids are only unique per handle type.');
      }
      return flow.getNodeConnections({ nodeId, type, handleId });
    });

    this.handlers.set('get_handle_data', (flow, params) => {
      const nodeId = requireString(params, 'nodeId');
      const type = requireString(params, 'type');
      if (type !== 'source' && type !== 'target') {
        throw new InvalidParamsError('Param "type" must be "source" or "target".');
      }
      const rawHandleId = params['handleId'];
      if (rawHandleId !== null && typeof rawHandleId !== 'string') {
        throw new InvalidParamsError('Param "handleId" must be a string or null.');
      }
      return flow.getHandleData(nodeId, rawHandleId as string | null, type) ?? null;
    });

    this.handlers.set('screen_to_flow_position', (flow, params) => {
      const position = requireObject(params, 'position') as { x: number; y: number };
      const snapToGrid = typeof params['snapToGrid'] === 'boolean' ? (params['snapToGrid'] as boolean) : undefined;
      return flow.screenToFlowPosition(position, snapToGrid !== undefined ? { snapToGrid } : undefined);
    });

    this.handlers.set('flow_to_screen_position', (flow, params) => {
      const position = requireObject(params, 'position') as { x: number; y: number };
      return flow.flowToScreenPosition(position);
    });

    this.handlers.set('zoom_in', (flow, params) => {
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      return flow.zoomIn({ duration });
    });

    this.handlers.set('zoom_out', (flow, params) => {
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      return flow.zoomOut({ duration });
    });

    this.handlers.set('zoom_to', (flow, params) => {
      const level = params['level'];
      if (typeof level !== 'number') throw new InvalidParamsError('Param "level" must be a number.');
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      return flow.zoomTo(level, { duration });
    });

    this.handlers.set('set_center', (flow, params) => {
      const x = params['x'];
      const y = params['y'];
      if (typeof x !== 'number' || typeof y !== 'number') {
        throw new InvalidParamsError('Params "x" and "y" must be numbers.');
      }
      const zoom = typeof params['zoom'] === 'number' ? (params['zoom'] as number) : undefined;
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      return flow.setCenter(x, y, { zoom, duration });
    });

    this.handlers.set('fit_bounds', async (flow, params) => {
      const bounds = requireObject(params, 'bounds') as { x: number; y: number; width: number; height: number };
      const padding = optionalPadding(params);
      const duration = typeof params['duration'] === 'number' ? (params['duration'] as number) : undefined;
      const minZoom = optionalPositiveNumber(params, 'minZoom');
      const target = flow.measureFitBounds(bounds, { padding, minZoom });
      const ended = await flow.fitBounds(bounds, { padding, duration, minZoom });
      return { zoom: target?.zoom ?? NaN, clamped: target?.clamped ?? false, ended };
    });

    this.handlers.set('add_nodes', (flow, params) => {
      const nodes = requireArray(params, 'nodes').map((n, i) =>
        validateNodeShape(n, `add_nodes[${i}]`),
      );
      const draft = this.draftOf(flow);
      assertNewIds(draft, 'node', nodes, 'add_nodes');
      draft.addNodes(nodes);
      return this.commit(flow, draft, 'add_nodes', nodes.map((n) => draft.getNode(n.id)).filter((n): n is Node => !!n));
    });

    this.handlers.set('add_edges', (flow, params) => {
      const edges = requireArray(params, 'edges').map((e, i) =>
        validateEdgeShape(e, `add_edges[${i}]`),
      );
      const draft = this.draftOf(flow);
      assertNewIds(draft, 'edge', edges, 'add_edges');
      draft.addEdges(edges);
      return this.commit(
        flow,
        draft,
        'add_edges',
        edges.map((e) => draft.getEdge(e.id)).filter((e): e is Edge => !!e).map(toAgentEdge),
      );
    });

    this.handlers.set('update_node_data', (flow, params) => {
      const id = requireString(params, 'id');
      const dataPatch = requireObject(params, 'dataPatch');
      const draft = this.draftOf(flow);
      if (!draft.hasNode(id)) return null;
      return this.commit(flow, draft, 'update_node_data', draft.updateNodeData(id, dataPatch) ?? null);
    });

    this.handlers.set('update_edge_data', (flow, params) => {
      const id = requireString(params, 'id');
      const dataPatch = requireObject(params, 'dataPatch');
      const draft = this.draftOf(flow);
      if (!draft.hasEdge(id)) return null;
      return this.commit(flow, draft, 'update_edge_data', agentEdgeOrNull(draft.updateEdgeData(id, dataPatch)));
    });

    // Top-level selection tools keep the service path (they emit `select` changes), then settle.
    this.handlers.set('select_nodes', async (flow, params) => {
      const nodeIds = optionalStringArray(params, 'nodeIds');
      if (!nodeIds) throw new InvalidParamsError('Param "nodeIds" must be an array of strings.');
      const additive = typeof params['additive'] === 'boolean' ? (params['additive'] as boolean) : false;
      flow.setSelection({ nodeIds, additive });
      await flow.whenSettled();
      const result = { selectedNodeIds: flow.selectedNodes().map((n) => n.id) };
      return this.settledResult('select_nodes', result, selectionMatches(flow.getStoreGraph(), { nodeIds, additive }));
    });

    this.handlers.set('select_edges', async (flow, params) => {
      const edgeIds = optionalStringArray(params, 'edgeIds');
      if (!edgeIds) throw new InvalidParamsError('Param "edgeIds" must be an array of strings.');
      const additive = typeof params['additive'] === 'boolean' ? (params['additive'] as boolean) : false;
      flow.setSelection({ edgeIds, additive });
      await flow.whenSettled();
      const result = { selectedEdgeIds: flow.selectedEdges().map((e) => e.id) };
      return this.settledResult('select_edges', result, selectionMatches(flow.getStoreGraph(), { edgeIds, additive }));
    });

    this.handlers.set('deselect_all', async (flow) => {
      flow.setSelection({ nodeIds: [], edgeIds: [], additive: false });
      await flow.whenSettled();
      return this.settledResult('deselect_all', undefined, selectionMatches(flow.getStoreGraph(), { additive: false }));
    });

    this.handlers.set('apply_changes', async (flow, params) => {
      const ops = requireArray(params, 'ops') as Array<Record<string, unknown>>;

      // Cap the AGGREGATE element count across all ops. Each add_nodes/add_edges
      // op is already capped at MAX_BULK_ELEMENTS, but nothing bounded the
      // product — 5000 add_nodes ops of 5000 nodes each would request ~25M
      // inserts in one synchronous batch (main-thread freeze / OOM).
      let requestedElements = 0;
      for (const o of ops) {
        const op = o['op'];
        if (op === 'add_node' || op === 'add_edge') requestedElements += 1;
        else if (op === 'add_nodes') requestedElements += Array.isArray(o['nodes']) ? (o['nodes'] as unknown[]).length : 0;
        else if (op === 'add_edges') requestedElements += Array.isArray(o['edges']) ? (o['edges'] as unknown[]).length : 0;
      }
      if (requestedElements > MAX_BULK_ELEMENTS) {
        throw new InvalidParamsError(
          `apply_changes: the batch requests ${requestedElements} elements, exceeding the maximum of ${MAX_BULK_ELEMENTS} across all ops.`,
        );
      }

      // apply_changes' delete_elements op uses the same element selection as
      // the delete_elements tool (cascade, `deletable`) but bypasses
      // onBeforeDelete: it runs on the batch's draft, which a failure discards
      // (the host hook can't take part in a discardable batch). Warn once per
      // bridge lifetime if the host actually has the veto hook registered —
      // otherwise the silent veto-loss is very hard to discover.
      if (!this.warnedOnBeforeDeleteBypass && flow.hasOnBeforeDeleteHook()) {
        const hasDelete = ops.some((o) => o['op'] === 'delete_elements');
        if (hasDelete) {
          this.warnedOnBeforeDeleteBypass = true;
          console.warn(
            '[angflow] apply_changes/delete_elements bypasses onBeforeDelete. ' +
              'Call the standalone `delete_elements` tool if you need the veto hook.',
          );
        }
      }

      // Every op runs on one draft; later ops see earlier ones through it. On
      // failure the draft is discarded: nothing is committed or emitted. On
      // success it commits once. A delete op awaits its selection (microtasks only).
      const draft = this.draftOf(flow);
      const results: Array<{ ok: true; value: unknown }> = [];
      for (let i = 0; i < ops.length; i++) {
        try {
          const op = ops[i];
          const value = op['op'] === 'delete_elements' ? await executeDeleteOp(draft, op) : executeOp(draft, op);
          results.push({ ok: true, value });
        } catch (err) {
          throw new ApplyChangesError(i, err instanceof Error ? err.message : String(err));
        }
      }
      return this.commit(flow, draft, 'apply_changes', { results });
    });

    this.handlers.set('undo', async (flow, params) => {
      if (!this.history) return { undone: 0, canUndo: false, canRedo: false };
      const flowId = this.findFlowId(flow);
      if (!flowId) return { undone: 0, canUndo: false, canRedo: false };
      const steps = typeof params['steps'] === 'number' ? (params['steps'] as number) : 1;
      const draft = this.draftOf(flow);
      const result = this.history.undo(flowId, steps, flow.getStoreGraph());
      if (result) draft.replaceAll(result.snapshot.nodes, result.snapshot.edges);
      const applied = await this.commitDraft(flow, draft);
      this.emitHistory(flowId);
      const status = this.history.status(flowId);
      return this.settledResult(
        'undo',
        { undone: result?.consumed ?? 0, canUndo: status.canUndo, canRedo: status.canRedo },
        applied,
      );
    });

    this.handlers.set('redo', async (flow, params) => {
      if (!this.history) return { redone: 0, canUndo: false, canRedo: false };
      const flowId = this.findFlowId(flow);
      if (!flowId) return { redone: 0, canUndo: false, canRedo: false };
      const steps = typeof params['steps'] === 'number' ? (params['steps'] as number) : 1;
      const draft = this.draftOf(flow);
      const result = this.history.redo(flowId, steps, flow.getStoreGraph());
      if (result) draft.replaceAll(result.snapshot.nodes, result.snapshot.edges);
      const applied = await this.commitDraft(flow, draft);
      this.emitHistory(flowId);
      const status = this.history.status(flowId);
      return this.settledResult(
        'redo',
        { redone: result?.consumed ?? 0, canUndo: status.canUndo, canRedo: status.canRedo },
        applied,
      );
    });

    this.handlers.set('history_status', (flow) => {
      if (!this.history) return { canUndo: false, canRedo: false, pastDepth: 0, futureDepth: 0 };
      const flowId = this.findFlowId(flow);
      if (!flowId) return { canUndo: false, canRedo: false, pastDepth: 0, futureDepth: 0 };
      return this.history.status(flowId);
    });

    this.handlers.set('clear_history', (flow) => {
      if (!this.history) return;
      const flowId = this.findFlowId(flow);
      if (!flowId) return;
      this.history.clear(flowId);
      this.emitHistory(flowId);
    });

    this.handlers.set('get_changes_since', (flow, params) => {
      const flowId = this.findFlowId(flow);
      if (!this.opLog || !flowId) return { ops: [], cursor: 0, truncated: false };
      const since = typeof params['since'] === 'number' ? (params['since'] as number) : 0;
      return this.opLog.since(flowId, since);
    });

    this.handlers.set('list_node_types', (flow) => ({ types: flow.getNodeTypeNames() }));
    this.handlers.set('list_edge_types', (flow) => ({ types: flow.getEdgeTypeNames() }));

    this.handlers.set('register_node_template', (flow, params) => {
      const name = requireString(params, 'name');
      if (name.length === 0) {
        throw new InvalidParamsError('Param "name" must be a non-empty string.');
      }
      const spec = validateTemplateSpec(requireObject(params, 'spec'), 'register_node_template');
      const claimed = flow
        .getNodeTypeNames()
        .find((t) => t.name === name && t.source !== 'template');
      if (claimed) {
        throw new InvalidParamsError(
          `register_node_template: "${name}" is already registered by the ` +
            `${claimed.source === 'builtin' ? 'library' : 'host application'} and cannot be overridden.`,
        );
      }
      flow.registerNodeTemplate(name, spec);
      return { name };
    });

    this.handlers.set('unregister_node_template', (flow, params) => {
      const name = requireString(params, 'name');
      return { removed: flow.unregisterNodeTemplate(name) };
    });

    this.handlers.set('list_node_templates', (flow) => ({
      templates: flow.getNodeTemplates(),
    }));

    this.handlers.set('layout_nodes', async (flow, params) => {
      if (!this.layoutFn) {
        throw new MethodUnavailableError(
          'layout_nodes unavailable: no layout function configured. ' +
            'Pass `layout` to provideAgentBridge (e.g. dagreLayout from @angflow/angular/layout).',
        );
      }
      const direction = params['direction'] ?? 'TB';
      if (typeof direction !== 'string' || !['TB', 'LR', 'BT', 'RL'].includes(direction)) {
        throw new InvalidParamsError('Param "direction" must be one of: TB, LR, BT, RL.');
      }
      const nodeSep = typeof params['nodeSep'] === 'number' ? (params['nodeSep'] as number) : undefined;
      const rankSep = typeof params['rankSep'] === 'number' ? (params['rankSep'] as number) : undefined;
      const minZoom = optionalPositiveNumber(params, 'minZoom');
      const nodeIds = optionalStringArray(params, 'nodeIds');
      if (nodeIds) {
        for (const id of nodeIds) {
          if (!flow.getNode(id)) {
            throw new InvalidParamsError(`Param "nodeIds" contains unknown node id "${id}".`);
          }
        }
      }
      const targetNodes = nodeIds
        ? nodeIds.map((id) => flow.getNode(id)!)
        : flow.getNodes();
      const idSet = new Set(targetNodes.map((n) => n.id));

      const layoutNodes = targetNodes.map((n) => {
        const internal = flow.getInternalNode(n.id);
        return {
          id: n.id,
          width: internal?.measured?.width ?? n.width ?? 150,
          height: internal?.measured?.height ?? n.height ?? 40,
          position: { x: n.position.x, y: n.position.y },
          // Forward parentId only when the parent is also being laid out, so the
          // layout fn clusters grouped children within their group. Excluding the
          // parent (e.g. via nodeIds) drops it — the child is then a free node.
          parentId: n.parentId != null && idSet.has(n.parentId) ? n.parentId : undefined,
        };
      });
      // Induced subgraph: only edges with BOTH endpoints in the target set.
      const layoutEdges = flow
        .getEdges()
        .filter((e) => idSet.has(e.source) && idSet.has(e.target))
        .map((e) => ({ source: e.source, target: e.target }));

      const raw = await this.layoutFn(layoutNodes, layoutEdges, {
        direction: direction as 'TB' | 'LR' | 'BT' | 'RL',
        nodeSep,
        rankSep,
      });
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('layout function must return an object map of nodeId -> {x, y}.');
      }

      // Validate the full result BEFORE applying anything so a bad position
      // rolls back cleanly (nothing applied, no history entry).
      const applied: Record<string, { x: number; y: number }> = {};
      const unknownIds: string[] = [];
      for (const [id, pos] of Object.entries(raw as Record<string, { x: number; y: number }>)) {
        if (!idSet.has(id)) {
          unknownIds.push(id);
          continue;
        }
        if (
          !pos ||
          typeof pos.x !== 'number' ||
          typeof pos.y !== 'number' ||
          !Number.isFinite(pos.x) ||
          !Number.isFinite(pos.y)
        ) {
          throw new Error(`layout function returned an invalid position for node "${id}"`);
        }
        applied[id] = { x: pos.x, y: pos.y };
      }
      if (unknownIds.length > 0) {
        console.warn(
          `[angflow] layout_nodes: layout function returned positions for unknown node ids ` +
            `(ignored): ${unknownIds.join(', ')}`,
        );
      }

      // Re-check existence at apply time: the graph may have changed while the
      // (possibly async) layout fn ran — e.g. a human deleted a node. Only
      // nodes that still exist are moved, reported, and counted for history.
      const actuallyApplied: Record<string, { x: number; y: number }> = {};
      const before = new Map<string, Node>();
      for (const [id, position] of Object.entries(applied)) {
        const node = flow.getNode(id);
        if (!node) continue;
        actuallyApplied[id] = position;
        before.set(id, node);
      }
      // Honors the host's [animate] input: positions tween when it's on, and
      // the await keeps the subsequent fitView measuring settled positions.
      // Layout fns emit flow-absolute coordinates, so apply in absolute space:
      // setNodePositions resolves each parented child against its parent's new
      // position, keeping grouped children inside their group.
      // Service path (it may tween), then settle so a controlled host's rebind
      // has landed before the check and the fit measure the final positions.
      await flow.setNodePositions(actuallyApplied, { coordinateSpace: 'absolute' });
      const moved = Object.keys(actuallyApplied).length > 0;
      if (moved) await flow.whenSettled();
      const positionsApplied = !moved || layoutLanded(flow, actuallyApplied, before);

      const shouldFit = params['fitView'] !== false;
      let fit: { zoom: number; clamped: boolean; ended: boolean } | null = null;
      if (shouldFit && moved) {
        try {
          const target = flow.measureFitView({ minZoom });
          const ended = target !== null ? await flow.fitViewBounded({ minZoom }) : false;
          fit = { zoom: target?.zoom ?? NaN, clamped: target?.clamped ?? false, ended };
        } catch (err) {
          // Best-effort viewport fit: never fail the tool over a cosmetic step,
          // but surface the error to hosts observing onError.
          this.reportError(err, { kind: 'dispatch', method: 'layout_nodes' });
        }
      }
      return this.settledResult('layout_nodes', { positions: actuallyApplied, fit }, positionsApplied);
    });
  }
}

class FlowNotFoundError extends Error {}
class InvalidParamsError extends Error {}

/**
 * Reject adds whose id already exists in the draft (changesets ignore an 'add'
 * for an existing id, which would otherwise look like a successful create) or
 * repeats within the same call. Inside apply_changes the draft already holds
 * earlier ops' adds (and lacks earlier ops' deletes), so those count accordingly.
 */
function assertNewIds(
  draft: GraphDraft,
  kind: 'node' | 'edge',
  items: ReadonlyArray<{ id: string }>,
  label: string,
): void {
  const seen = new Set<string>();
  for (const { id } of items) {
    const exists = kind === 'node' ? draft.hasNode(id) : draft.hasEdge(id);
    if (exists) throw new InvalidParamsError(`${label}: a ${kind} with id "${id}" already exists.`);
    if (seen.has(id)) throw new InvalidParamsError(`${label}: duplicate ${kind} id "${id}" in the batch.`);
    seen.add(id);
  }
}

function cloneParams(params: Record<string, unknown>): Record<string, unknown> {
  try {
    return typeof structuredClone === 'function'
      ? structuredClone(params)
      : (JSON.parse(JSON.stringify(params)) as Record<string, unknown>);
  } catch {
    // Non-cloneable values (functions etc.): fall back to a shallow clone.
    return { ...params };
  }
}
/** Tool exists in the catalog but the deployment lacks a required capability. Maps to -32601. */
class MethodUnavailableError extends Error {}
class MutationDeniedError extends Error {}
class ApplyChangesError extends Error {
  constructor(public readonly failedIndex: number, message: string) {
    super(message);
  }
}

/**
 * Build a stable signature of the emit payload, used to suppress duplicate
 * emissions when controlled-mode round-trips bounce identical state through
 * the store twice. Must hash every field that can change via a mutating
 * tool — including `data`, `style`, `type`, `hidden`, `animated`, `label` —
 * otherwise `update_node_data` / `update_edge_data` updates would be silently
 * dropped.
 */
function signatureOf(params: {
  flowId: string;
  nodes: readonly Node[];
  edges: readonly Edge[];
  viewport: { x: number; y: number; zoom: number };
  selection: { nodeIds: string[]; edgeIds: string[] };
}): string {
  // Curated subset of node/edge fields that surface in `flow.state` consumers
  // (renderers, history, agents). Order is fixed by the literal so JSON.stringify
  // produces a deterministic string.
  const n = params.nodes.map((node) => ({
    id: node.id,
    p: [node.position.x, node.position.y],
    m: node.measured ? [node.measured.width ?? null, node.measured.height ?? null] : null,
    t: node.type ?? null,
    h: node.hidden === true,
    d: node.data ?? null,
    s: node.style ?? null,
  }));
  const e = params.edges.map((edge) => ({
    id: edge.id,
    src: edge.source,
    tgt: edge.target,
    sh: edge.sourceHandle ?? null,
    th: edge.targetHandle ?? null,
    t: edge.type ?? null,
    h: edge.hidden === true,
    a: edge.animated === true,
    l: agentLabel(edge.label),
    d: edge.data ?? null,
    s: edge.style ?? null,
  }));
  try {
    return JSON.stringify({ n, e, v: params.viewport, sel: params.selection });
  } catch {
    // Defensive: if any field is non-serializable (e.g. cyclic data), fall back
    // to a coarser signature so dedup never silently swallows updates.
    return `__nonserializable__:${Date.now()}:${Math.random()}`;
  }
}

/**
 * Agent payloads carry string labels only: any other label (a TemplateRef, say) is sent
 * as `null`. Edges whose label is absent or a string are passed through as is.
 */
function toAgentEdge<E extends Edge>(edge: E): E {
  const label: unknown = edge.label;
  return label === undefined || label === null || typeof label === 'string' ? edge : ({ ...edge, label: null } as unknown as E);
}

function agentEdgeOrNull(edge: Edge | undefined): Edge | null {
  return edge ? toAgentEdge(edge) : null;
}

function agentLabel(label: unknown): string | null {
  return typeof label === 'string' ? label : null;
}

/**
 * Mark a result whose commit the host didn't apply: an object gains `applied: false`
 * (on a shallow copy), an array becomes `{ items, applied: false }`, and `null` /
 * `undefined` becomes `{ applied: false }`.
 */
function withAppliedFalse(result: unknown): unknown {
  if (result === null || result === undefined) return { applied: false };
  if (Array.isArray(result)) return { items: result, applied: false };
  if (typeof result === 'object') return { ...(result as Record<string, unknown>), applied: false };
  return { value: result, applied: false };
}

/**
 * Whether the stored selection is what `setSelection(params)` asked for: every
 * requested (existing) node / edge is selected and, unless `additive`, nothing else is.
 */
function selectionMatches(
  graph: { nodes: readonly Node[]; edges: readonly Edge[] },
  params: { nodeIds?: readonly string[]; edgeIds?: readonly string[]; additive: boolean },
): boolean {
  const wantNodes = new Set(params.nodeIds ?? []);
  const wantEdges = new Set(params.edgeIds ?? []);
  const ok = (item: { id: string; selected?: boolean }, want: ReadonlySet<string>) =>
    want.has(item.id) ? item.selected === true : params.additive || !item.selected;
  return graph.nodes.every((n) => ok(n, wantNodes)) && graph.edges.every((e) => ok(e, wantEdges));
}

/** Within this distance a laid-out node counts as already at its target. */
const LAYOUT_EPSILON = 1e-6;

/**
 * Whether `layout_nodes`' moves reached the store. A moved node is a new object
 * (applyChanges replaces it), so a node that is still the object captured before
 * the apply must already sit at its target: the tween skips zero-distance moves.
 * Its target is flow-absolute; a top-level node's `position` is compared as is
 * (setNodePositions passes it through), a child's resolved absolute position too.
 */
function layoutLanded(
  flow: NgFlowService,
  positions: Record<string, { x: number; y: number }>,
  before: ReadonlyMap<string, Node>,
): boolean {
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.abs(a.x - b.x) <= LAYOUT_EPSILON && Math.abs(a.y - b.y) <= LAYOUT_EPSILON;
  for (const [id, target] of Object.entries(positions)) {
    const node = flow.getNode(id);
    if (!node || node !== before.get(id)) continue;
    const abs = flow.getAbsolutePosition(id);
    if (!near(node.position, target) && !(abs && near(abs, target))) return false;
  }
  return true;
}

/** apply_changes' delete_elements op: the delete_elements tool's element selection, on the draft, without onBeforeDelete. */
async function executeDeleteOp(draft: GraphDraft, op: Record<string, unknown>): Promise<unknown> {
  const nodeIds = Array.isArray(op['nodeIds']) ? (op['nodeIds'] as string[]) : [];
  const edgeIds = Array.isArray(op['edgeIds']) ? (op['edgeIds'] as string[]) : [];
  // Same selection as NgFlowService.deleteElements (descendants, deletable, connected
  // edges), but no onBeforeDelete: a failing batch discards its draft and the host hook
  // can't take part in that. With no hook getElementsToRemove only yields microtasks,
  // so nothing renders and no user event runs mid-batch.
  return draft.deleteElements(nodeIds, edgeIds);
}

function executeOp(draft: GraphDraft, op: Record<string, unknown>): unknown {
  const kind = op['op'];
  // `delete_elements` is handled by `executeDeleteOp` (async).
  switch (kind) {
    case 'add_node': {
      const node = validateNodeShape(op['node'], 'apply_changes/add_node');
      assertNewIds(draft, 'node', [node], 'apply_changes/add_node');
      draft.addNodes([node]);
      return draft.getNode(node.id) ?? null;
    }
    case 'add_nodes': {
      const nodes = op['nodes'];
      if (!Array.isArray(nodes)) throw new InvalidParamsError('add_nodes: "nodes" must be an array.');
      if (nodes.length > MAX_BULK_ELEMENTS) {
        throw new InvalidParamsError(
          `add_nodes: "nodes" exceeds the maximum of ${MAX_BULK_ELEMENTS} elements per call (got ${nodes.length}).`,
        );
      }
      const validated = nodes.map((n, i) =>
        validateNodeShape(n, `apply_changes/add_nodes[${i}]`),
      );
      assertNewIds(draft, 'node', validated, 'apply_changes/add_nodes');
      draft.addNodes(validated);
      return validated.map((n) => draft.getNode(n.id)).filter((n): n is Node => !!n);
    }
    case 'add_edge': {
      const edge = validateEdgeShape(op['edge'], 'apply_changes/add_edge');
      assertNewIds(draft, 'edge', [edge], 'apply_changes/add_edge');
      draft.addEdges([edge]);
      return agentEdgeOrNull(draft.getEdge(edge.id));
    }
    case 'add_edges': {
      const edges = op['edges'];
      if (!Array.isArray(edges)) throw new InvalidParamsError('add_edges: "edges" must be an array.');
      if (edges.length > MAX_BULK_ELEMENTS) {
        throw new InvalidParamsError(
          `add_edges: "edges" exceeds the maximum of ${MAX_BULK_ELEMENTS} elements per call (got ${edges.length}).`,
        );
      }
      const validated = edges.map((e, i) =>
        validateEdgeShape(e, `apply_changes/add_edges[${i}]`),
      );
      assertNewIds(draft, 'edge', validated, 'apply_changes/add_edges');
      draft.addEdges(validated);
      return validated.map((e) => draft.getEdge(e.id)).filter((e): e is Edge => !!e).map(toAgentEdge);
    }
    case 'update_node': {
      const id = op['id'];
      const patch = op['patch'];
      if (typeof id !== 'string') throw new InvalidParamsError('update_node: "id" must be a string.');
      if (!patch || typeof patch !== 'object') throw new InvalidParamsError('update_node: "patch" must be an object.');
      if (!draft.hasNode(id)) throw new InvalidParamsError(`update_node: node "${id}" not found.`);
      validateStylePatch(patch, 'apply_changes/update_node', 'node');
      return draft.updateNode(id, patch as Partial<Node>) ?? null;
    }
    case 'update_node_data': {
      const id = op['id'];
      const dataPatch = op['dataPatch'];
      if (typeof id !== 'string') throw new InvalidParamsError('update_node_data: "id" must be a string.');
      if (!dataPatch || typeof dataPatch !== 'object') throw new InvalidParamsError('update_node_data: "dataPatch" must be an object.');
      if (!draft.hasNode(id)) throw new InvalidParamsError(`update_node_data: node "${id}" not found.`);
      return draft.updateNodeData(id, dataPatch as Record<string, unknown>) ?? null;
    }
    case 'update_edge': {
      const id = op['id'];
      const patch = op['patch'];
      if (typeof id !== 'string') throw new InvalidParamsError('update_edge: "id" must be a string.');
      if (!patch || typeof patch !== 'object') throw new InvalidParamsError('update_edge: "patch" must be an object.');
      if (!draft.hasEdge(id)) throw new InvalidParamsError(`update_edge: edge "${id}" not found.`);
      validateStylePatch(patch, 'apply_changes/update_edge', 'edge');
      return agentEdgeOrNull(draft.updateEdge(id, patch as Partial<Edge>));
    }
    case 'update_edge_data': {
      const id = op['id'];
      const dataPatch = op['dataPatch'];
      if (typeof id !== 'string') throw new InvalidParamsError('update_edge_data: "id" must be a string.');
      if (!dataPatch || typeof dataPatch !== 'object') throw new InvalidParamsError('update_edge_data: "dataPatch" must be an object.');
      if (!draft.hasEdge(id)) throw new InvalidParamsError(`update_edge_data: edge "${id}" not found.`);
      return agentEdgeOrNull(draft.updateEdgeData(id, dataPatch as Record<string, unknown>));
    }
    case 'select_nodes': {
      const nodeIds = op['nodeIds'];
      if (!Array.isArray(nodeIds)) throw new InvalidParamsError('select_nodes: "nodeIds" must be an array.');
      const additive = typeof op['additive'] === 'boolean' ? (op['additive'] as boolean) : false;
      // A select op sets `selected` on the draft: the host sees `replace` changes, not `select`.
      draft.select({ nodeIds: nodeIds as string[], additive });
      return null;
    }
    case 'select_edges': {
      const edgeIds = op['edgeIds'];
      if (!Array.isArray(edgeIds)) throw new InvalidParamsError('select_edges: "edgeIds" must be an array.');
      const additive = typeof op['additive'] === 'boolean' ? (op['additive'] as boolean) : false;
      draft.select({ edgeIds: edgeIds as string[], additive });
      return null;
    }
    case 'deselect_all': {
      draft.select({ nodeIds: [], edgeIds: [], additive: false });
      return null;
    }
    default:
      throw new InvalidParamsError(`Unknown op kind: ${String(kind)}`);
  }
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new InvalidParamsError(`Param "${key}" must be a string.`);
  return value;
}

function requireObject(params: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = params[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`Param "${key}" must be an object.`);
  }
  return value as Record<string, unknown>;
}

/** Hard cap on elements per bulk call (nodes, edges, apply_changes ops). */
const MAX_BULK_ELEMENTS = 5000;

function requireArray(params: Record<string, unknown>, key: string): unknown[] {
  const value = params[key];
  if (!Array.isArray(value)) throw new InvalidParamsError(`Param "${key}" must be an array.`);
  if (value.length > MAX_BULK_ELEMENTS) {
    throw new InvalidParamsError(
      `Param "${key}" exceeds the maximum of ${MAX_BULK_ELEMENTS} elements per call (got ${value.length}).`,
    );
  }
  return value;
}

function optionalStringArray(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new InvalidParamsError(`Param "${key}" must be an array of strings.`);
  }
  if (value.length > MAX_BULK_ELEMENTS) {
    throw new InvalidParamsError(
      `Param "${key}" exceeds the maximum of ${MAX_BULK_ELEMENTS} elements per call (got ${value.length}).`,
    );
  }
  return value as string[];
}

/** Fit padding param: pixels (a number >= 0) or '<n>px' / '<n>%'. null/undefined → the default. */
function optionalPadding(params: Record<string, unknown>): number | `${number}px` | `${number}%` | undefined {
  const v = params['padding'];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?(px|%)$/.test(v)) return v as `${number}px`;
  throw new InvalidParamsError('Param "padding" must be pixels (a number >= 0) or a string like "10%" or "20px".');
}

function optionalPositiveNumber(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidParamsError(`Param "${key}" must be a finite number greater than 0.`);
  }
  return value;
}

function requireRect(
  params: Record<string, unknown>,
  key: string,
): { x: number; y: number; width: number; height: number } {
  const v = requireObject(params, key);
  for (const k of ['x', 'y', 'width', 'height'] as const) {
    if (typeof v[k] !== 'number' || !Number.isFinite(v[k])) {
      throw new InvalidParamsError(`Param "${key}.${k}" must be a finite number.`);
    }
  }
  return v as { x: number; y: number; width: number; height: number };
}

/** Build a parentId → child-ids map from a node list in one pass. */
function buildChildMap(nodes: readonly Node[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.parentId != null) {
      const arr = map.get(n.parentId);
      if (arr) arr.push(n.id);
      else map.set(n.parentId, [n.id]);
    }
  }
  return map;
}

/**
 * Nesting-aware descendant ids of a node (excludes the node itself; cycle-guarded).
 * Takes a prebuilt child map so callers that resolve many groups (e.g. get_summary)
 * build it once rather than per group.
 */
function descendantIdsOf(groupId: string, childrenByParent: ReadonlyMap<string, string[]>): Set<string> {
  const out = new Set<string>();
  // BFS with an index pointer rather than queue.shift() (which is O(n) per
  // dequeue) — keeps this O(n) for deep hierarchies up to the bulk cap.
  const queue = [...(childrenByParent.get(groupId) ?? [])];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    if (out.has(id)) continue; // self-parent / cycle guard
    out.add(id);
    const kids = childrenByParent.get(id);
    if (kids) queue.push(...kids);
  }
  return out;
}

/** Edges whose source AND target are both in the id set. */
function inducedEdges(edges: readonly Edge[], nodeIds: ReadonlySet<string>): Edge[] {
  return edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target));
}

/** Best-effort display title for a node: data.label/title/name, else type, else id. */
function nodeTitle(node: Node): string {
  const data = node.data as Record<string, unknown> | undefined;
  for (const key of ['label', 'title', 'name'] as const) {
    const v = data?.[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  if (typeof node.type === 'string' && node.type.length > 0) return node.type;
  return node.id;
}

const BADGE_COLOR_SET = new Set(['slate', 'indigo', 'emerald', 'amber', 'rose']);
const HANDLE_POSITION_SET = new Set(['top', 'right', 'bottom', 'left']);

const KNOWN_SPEC_KEYS = new Set(['title', 'icon', 'accent', 'variant', 'badges', 'fields', 'body', 'handles']);

/** Validate a NodeTemplateSpec payload. Throws InvalidParamsError naming the offending field. */
function validateTemplateSpec(value: unknown, ctx: string): NodeTemplateSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`${ctx}: spec must be an object.`);
  }
  const s = value as Record<string, unknown>;
  for (const key of Object.keys(s)) {
    if (!KNOWN_SPEC_KEYS.has(key)) {
      throw new InvalidParamsError(`${ctx}: unknown spec key "${key}".`);
    }
  }
  for (const key of ['title', 'icon', 'accent', 'body']) {
    if (s[key] !== undefined && typeof s[key] !== 'string') {
      throw new InvalidParamsError(`${ctx}: spec.${key} must be a string.`);
    }
  }
  if (s['variant'] !== undefined && s['variant'] !== 'compact' && s['variant'] !== 'detailed') {
    throw new InvalidParamsError(`${ctx}: spec.variant must be "compact" or "detailed".`);
  }
  if (s['badges'] !== undefined) {
    if (!Array.isArray(s['badges'])) throw new InvalidParamsError(`${ctx}: spec.badges must be an array.`);
    (s['badges'] as unknown[]).forEach((raw, i) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InvalidParamsError(`${ctx}: spec.badges[${i}] must be an object.`);
      }
      const b = raw as Record<string, unknown>;
      if (typeof b['text'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.badges[${i}].text must be a string.`);
      }
      if (b['color'] !== undefined && !BADGE_COLOR_SET.has(b['color'] as string)) {
        throw new InvalidParamsError(
          `${ctx}: spec.badges[${i}].color must be one of: ${Array.from(BADGE_COLOR_SET).join(', ')}.`,
        );
      }
      if (b['showIf'] !== undefined && typeof b['showIf'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.badges[${i}].showIf must be a string.`);
      }
    });
  }
  if (s['fields'] !== undefined) {
    if (!Array.isArray(s['fields'])) throw new InvalidParamsError(`${ctx}: spec.fields must be an array.`);
    (s['fields'] as unknown[]).forEach((raw, i) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InvalidParamsError(`${ctx}: spec.fields[${i}] must be an object.`);
      }
      const f = raw as Record<string, unknown>;
      if (typeof f['label'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.fields[${i}].label must be a string.`);
      }
      if (typeof f['value'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.fields[${i}].value must be a string.`);
      }
      if (f['showIf'] !== undefined && typeof f['showIf'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.fields[${i}].showIf must be a string.`);
      }
    });
  }
  if (s['handles'] !== undefined) {
    if (!Array.isArray(s['handles'])) throw new InvalidParamsError(`${ctx}: spec.handles must be an array.`);
    (s['handles'] as unknown[]).forEach((raw, i) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new InvalidParamsError(`${ctx}: spec.handles[${i}] must be an object.`);
      }
      const h = raw as Record<string, unknown>;
      if (h['type'] !== 'source' && h['type'] !== 'target') {
        throw new InvalidParamsError(`${ctx}: spec.handles[${i}].type must be "source" or "target".`);
      }
      if (h['position'] !== undefined && !HANDLE_POSITION_SET.has(h['position'] as string)) {
        throw new InvalidParamsError(
          `${ctx}: spec.handles[${i}].position must be one of: top, right, bottom, left.`,
        );
      }
      if (h['id'] !== undefined && typeof h['id'] !== 'string') {
        throw new InvalidParamsError(`${ctx}: spec.handles[${i}].id must be a string.`);
      }
    });
  }
  return value as NodeTemplateSpec;
}

/**
 * CSS values that can fetch remote resources (`url(`) or execute in legacy
 * engines (`expression(`). Angular's style sanitization already blocks
 * script execution, so this is a narrow redressing/beaconing guard rather
 * than a full CSS allowlist.
 *
 * The backslash clause defeats CSS unicode-escape obfuscation — e.g. `\75 rl(…)`
 * decodes to `url(…)` in the browser and would otherwise slip past a plain
 * substring match. Legitimate inline node/edge styles never need a backslash.
 */
const CSS_VALUE_BLOCKLIST = /url\s*\(|expression\s*\(|\\/i;

/** Shared style/className validation for agent-supplied nodes and edges. */
function validateStyleAndClassName(
  o: Record<string, unknown>,
  ctx: string,
  kind: 'node' | 'edge',
): void {
  const style = o['style'];
  if (style !== undefined) {
    if (!style || typeof style !== 'object' || Array.isArray(style)) {
      throw new InvalidParamsError(
        `${ctx}: ${kind}.style must be a plain object of CSS property/value pairs.`,
      );
    }
    for (const [prop, raw] of Object.entries(style as Record<string, unknown>)) {
      // Validate the KEY too: edge styles are rendered via raw `[attr.style]`
      // string concatenation, so a key like "x: url(...); y" would smuggle a
      // remote-fetch declaration past a value-only check.
      if (/[:;\\]|url\s*\(|expression\s*\(/i.test(prop)) {
        throw new InvalidParamsError(
          `${ctx}: ${kind}.style property name "${prop}" is invalid (must be a plain CSS property).`,
        );
      }
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new InvalidParamsError(`${ctx}: ${kind}.style["${prop}"] must be a string or number.`);
      }
      if (typeof raw === 'string' && CSS_VALUE_BLOCKLIST.test(raw)) {
        throw new InvalidParamsError(
          `${ctx}: ${kind}.style["${prop}"] must not contain "url(", "expression(", or a "\\" escape.`,
        );
      }
    }
  }
  if (o['className'] !== undefined && typeof o['className'] !== 'string') {
    throw new InvalidParamsError(`${ctx}: ${kind}.className must be a string.`);
  }
}

/**
 * Validate the style/className on a mutation patch (update_node / update_edge /
 * apply_changes update ops). Unlike validateNodeShape/validateEdgeShape this
 * runs on partial patches, so agent-supplied styles on the update paths get the
 * same url()/expression()/key guard as the add paths.
 */
function validateStylePatch(patch: unknown, ctx: string, kind: 'node' | 'edge'): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  const p = patch as Record<string, unknown>;
  if ('style' in p || 'className' in p) {
    validateStyleAndClassName(p, ctx, kind);
  }
}

/** Validate that `value` is a structurally valid Node payload for add_*. */
function validateNodeShape(value: unknown, ctx: string): Node {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`${ctx}: node must be an object.`);
  }
  const n = value as Record<string, unknown>;
  if (typeof n['id'] !== 'string' || n['id'].length === 0) {
    throw new InvalidParamsError(`${ctx}: node.id must be a non-empty string.`);
  }
  const pos = n['position'];
  if (!pos || typeof pos !== 'object' || Array.isArray(pos)) {
    throw new InvalidParamsError(`${ctx}: node.position must be { x, y }.`);
  }
  const p = pos as Record<string, unknown>;
  if (typeof p['x'] !== 'number' || typeof p['y'] !== 'number') {
    throw new InvalidParamsError(`${ctx}: node.position.{x,y} must be numbers.`);
  }
  if (!Number.isFinite(p['x'] as number) || !Number.isFinite(p['y'] as number)) {
    throw new InvalidParamsError(`${ctx}: node.position.{x,y} must be finite (no NaN/Infinity).`);
  }
  validateStyleAndClassName(n, ctx, 'node');
  return value as Node;
}

/** Validate that `value` is a structurally valid Edge payload for add_*. */
function validateEdgeShape(value: unknown, ctx: string): Edge {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError(`${ctx}: edge must be an object.`);
  }
  const e = value as Record<string, unknown>;
  if (typeof e['id'] !== 'string' || e['id'].length === 0) {
    throw new InvalidParamsError(`${ctx}: edge.id must be a non-empty string.`);
  }
  if (typeof e['source'] !== 'string' || e['source'].length === 0) {
    throw new InvalidParamsError(`${ctx}: edge.source must be a non-empty string.`);
  }
  if (typeof e['target'] !== 'string' || e['target'].length === 0) {
    throw new InvalidParamsError(`${ctx}: edge.target must be a non-empty string.`);
  }
  validateStyleAndClassName(e, ctx, 'edge');
  return value as Edge;
}
