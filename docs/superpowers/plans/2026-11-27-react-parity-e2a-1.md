# React 13 parity, Part 1: store semantics — Implementation Plan (sub-project E2a-1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port React 13's store semantics into angflow. After E2a-1:
- **controlled vs uncontrolled:** changes are applied internally only when `[defaultNodes]` / `[defaultEdges]` is bound. A controlled flow only emits; a host that doesn't apply is frozen, and dev mode warns once (`'ng-controlled-frozen'`);
- **emit:** `FlowStore.emitNodeChanges` / `emitEdgeChanges` replace `trigger*Changes`, as a verbatim port of React `store/index.ts:268-309`. The drag fast path and every in-place mutation of user nodes are gone;
- **batch queue:** `NgFlowService` writes (`setNodes` / `setEdges` with an array or an updater, `addNodes`, `addEdges`, `updateNode*`, `updateEdge*`, `changeParent`, `fitView`) go through React's BatchProvider queue, flushed on a microtask and diffed into `add` / `replace` / `remove`. `updateNode` emits `replace`. `batch()` is removed, and `getNodes()` / `getEdges()` / `toObject()` return shallow copies;
- **middleware:** node middleware runs only on drag positions and the node-queue flush; edge middleware runs on the controlled edge-queue flush. `injectOnNodesChangeMiddleware` / `injectOnEdgesChangeMiddleware` exist;
- **connect:** `FlowStore.connectExtended` merges `defaultEdgeOptions`, adds the edge in an uncontrolled flow, and emits `(connect)` before the handle's `(onConnect)`;
- **fitView / updateNodeInternals:** `fitView` is queued until the nodes are measured; `updateNodeInternals` collects elements synchronously and measures in the next animation frame;
- **helpers:** the angflow-only group and layout helpers compute up front and issue one write. `dissolveGroup` can no longer delete the children;
- **history and agent bridge:** FlowHistory undo works in controlled hosts. Bridge tools work on a draft, commit once, settle, and report `applied: false` when a controlled host didn't apply;
- **perf gate:** the controlled drag frame is measured before and after.

**Release:** the single final release is unchanged: system 0.2.0, angular 0.4.0, mcp 0.1.0, unpublished. E2a-1 adds changelog entries under the existing unreleased headings. Part 1 has no `@angflow/system` change. The mcp schema snapshot is regenerated in Task 9, because the `apply_changes` description changes.

**Spec:** `docs/superpowers/specs/2026-11-27-react-parity-e2a-design.md`, Part 1 (§1.1–§1.11) only; it is the contract. Part 2 (§2.x) gets its own plan. Research with file:line references: `docs/superpowers/specs/2026-11-27-e2a-research/controlled-mode.md` (**[CM]**) and `upstream-gaps.md` (**[UG]**).

**BASE:** `ea7b83df6` (`docs: E2a spec (React 13 parity: store semantics and API surface)`). E1 is on `main`, and its final checkpoint was green: system 187, angular 1155, mcp 65, examples 6, e2e verdict OK.

## Task map

| Task | Model | What | Spec § |
|---|---|---|---|
| 0 | sonnet | Preflight; per-file test-name baseline; **perf baseline at BASE** (no commit) | 1.10 |
| 1 | opus | Queue port: `getElementsDiffChanges`, `UpdateQueue`, `FlowStore.nodeQueue` / `edgeQueue` / `flushQueues`; rename `trigger*` → `emit*` (behaviour unchanged) | 1.1 (rename), 1.2, 1.3 (edge queue) |
| 2 | sonnet | Test helpers (`seedUncontrolled`, `flushed`); pre-flip fixture migration A: `services/*.spec.ts`, `agent/agent-bridge.spec.ts` (mechanical) | 1.11 |
| 3 | sonnet | Pre-flip fixture migration B: `components/`, `container/`, `directives/` specs (mechanical) | 1.11 |
| 4 | opus | **The flip:** `emit*` verbatim with the `hasDefault*` gate, no fast path, middleware scope, `reset()`, `defaultNodes` timing, `updateNodeInternals`, `applyDimensionChanges` removed | 1.1, 1.3 |
| 5 | sonnet | `connectExtended`, the `defaultEdgeOptions` sync, the middleware `inject*` functions, the dev-mode frozen-flow warning | 1.1 (guard), 1.3, 1.4 |
| 6 | opus | `NgFlowService` in `useReactFlow`'s shape: queued writes, `replace` changes, copies from `getNodes()`, `batch()` removed, `NgFlowInstance`; temporary flushes in the helpers and the bridge | 1.2 |
| 7 | sonnet | `fitView` queued until measured; `updateNodeInternals` deferred | 1.5, 1.6 |
| 8 | opus | Helpers become compute-then-write; the `dissolveGroup` data-loss guard | 1.7 |
| 9 | opus | Agent bridge: draft, commit once, settle, `applied: false`; `AGENT_BRIDGE.md`; mcp snapshot | 1.9 |
| 10 | sonnet | FlowHistory | 1.8 |
| 11 | sonnet | **Perf gate:** after-measurement against the Task 0 baseline | 1.10 |
| 12 | sonnet | Example re-check, manual Chromium checks, checkpoint | 1.11, Verification |
| 13 | sonnet | Changelog (agent-oriented recipes), README, report | Docs |
| Final | opus | Final review | — |

**Keeping the suite green.** Tasks 2–3 make every spec fixture that mutates through the store *uncontrolled* (`seedUncontrolled`), and add `await flushed()` after every `NgFlowService` write, before any code changes behaviour. That is harmless at that point: the `hasDefault*` flags are read by nothing at BASE, and the writes are still synchronous. Tasks 4 and 6 then flip the behaviour with small, local spec fallout. Task 6 adds temporary synchronous flushes inside the helpers and the bridge, so they keep their read-backs until Tasks 8–9 rewrite them. **No push before the final review:** between Tasks 4 and 8, `dissolveGroup` in a *controlled* host is unsafe (the Task 8 guard fixes it).

## Spec deviations and interpretations (plan time)

The spec's deliberate deviations (microtask flush, array swap before `run`, edge middleware on the edge queue, `fitView` resolving once panZoom is set, `'ng-controlled-frozen'`) are implemented as written. The plan resolves these ambiguities; implementers follow them, and reviewers check them:

1. **Bridge draft source (§1.9).** The spec says the draft is "taken from `getNodes()` / `getEdges()`", but §1.2 makes those return copies. A draft of copies would diff every node as `replace`. The draft is a shallow *array* copy of the raw store arrays (the new `@internal NgFlowService.getStoreGraph()`). Untouched items keep their identity, so the diff contains only what the tool changed.
2. **`applied` check (§1.9).** A controlled host stores the diff's `{...item}` clones, so identity can't tell "applied" from "not applied". For every id the commit touched: a removed id must be absent from the store; an added or replaced id must be present, and every own key of the draft item must be `Object.is`-equal to the store item's key (`measured` excepted). This works because `replaceChange({...item})` is shallow, so `position` / `data` / `style` references survive.
3. **Tools that can't commit a draft.** `delete_elements` and `dissolve_group` need `onBeforeDelete` and the delete callbacks. `layout_nodes` may tween. The top-level `select_nodes` / `select_edges` / `deselect_all` emit `select` changes. These keep their service path, then `whenSettled()`, then the `applied` check against the result they expect. Inside `apply_changes`, the select ops set `selected` on the draft, so the host sees `replace` changes for them (documented in `AGENT_BRIDGE.md`).
4. **Where `applied: false` goes.** It is added only when not applied. An object result gets the key, on a shallow copy. A `null` / `undefined` result becomes `{ applied: false }`. An array result (`add_nodes`, `add_edges`) becomes `{ items: [...], applied: false }`. The warning goes to `reportError` with `ctx.kind: 'dispatch'`.
5. **Dev guard (§1.1).** "One CD after the first emitted changeset" is read as follows. The guard arms on the first emitted node changeset that contains a `position` or `select` change. It runs one check in `afterNextRender`, and never re-arms. "Controlled" means `[nodes]` is bound (`nodesModel() !== undefined`) and `!store.hasDefaultNodes()`. Edges aren't checked.
6. **Extent clamp for angflow-only movers.** The fast path also clamped the positions that `setNodePositions` and the position tween emit, for top-level nodes. React has neither mover. The clamp moves into the code that builds those position changes, so the "respects extent" specs are migrated, not lost.
7. **`dissolveGroup` veto (§1.7).** The deletion set and `onBeforeDelete` now run on a locally reparented copy *before* anything is emitted. A veto therefore emits nothing: there is no longer a reparent changeset followed by a restore changeset. The JSDoc changes accordingly.
8. **Bridge fits never hang (§1.5 × §1.9).** A queued `fitView` stays pending on an empty flow, and on a detached one until panZoom exists. That is React parity, and specs pin it. The bridge's `fit_view` tool and the `layout_nodes` fit call `flow.fitView` only when `flow.measureFitView(options)` is non-null. Otherwise they return the existing no-op result (`zoom: NaN`, `clamped: false`, `ended: false`).
9. **Allowed test deletions.** Allowed: the fast-path mechanics specs listed in Task 4, and the `applyDimensionChanges` specs, because the API is removed. The `batch()` specs are *migrated* to queue coalescing, not deleted. Any other deletion fails review.
10. **`detachFlow` keeps the flags.** A provider-shared store keeps its graph when an `<ng-flow>` unmounts, which is existing angflow behaviour pinned by `ng-flow-provider` specs. Only `reset()` clears `hasDefaultNodes` / `hasDefaultEdges`, as the spec says.
11. **`[defaultNodes]` adopted at the first input-effect run (§1.1).** Angular runs `ngOnInit` before a component's view effects, so this moves adoption slightly *later*, into the same CD pass. Specs pin the order: defaults are adopted first, then a bound `[nodes]` overwrites them (React `StoreUpdater`).
12. **Temporary flushes (Task 6).** These are `flushQueues()` calls in the group helpers and the bridge, and they are removed by Tasks 8 and 9. The final review greps for leftovers.

## Global Constraints

- **Never edit** these. Verify before every commit with `git diff --quiet HEAD -- tests/playwright/e2e tests/playwright/playwright.shared.config.ts tests/playwright/playwright.react.config.ts tests/playwright/playwright.svelte.config.ts tests/playwright/playwright.vue.config.ts packages/react packages/svelte packages/vue examples/react examples/svelte examples/vue examples/astro-xyflow` (exit 0).
  - `tests/playwright/e2e/**`
  - `tests/playwright/playwright.{shared,react,svelte,vue}.config.ts`
  - `packages/{react,svelte,vue}/**`
  - `examples/{react,svelte,vue,astro-xyflow}/**` (the reference you port *from*)

  Never edit a spec to make it pass. `tests/playwright/known-failures.ng.ts` stays an empty array.
- **Policy: match React 13 and port its code.** The reference is in-repo `packages/react/src` (React 13.0.3 / system 1.0.1); read it, never edit it.
  - Breaking changes are OK in 0.4.0. Regressions are not: every behaviour change has a spec proving the new behaviour, and the full suite stays green.
  - Deviations only where Angular forces them or upstream has a clear bug. Each one is listed in the spec's "Deliberate deviations" table or in this plan's interpretations.
  - CHANGELOG breaking entries are agent-oriented recipes: what to search for (an exact symbol or regex), the code before → after, edge cases, and how to verify (the `tsc` error, or the test to run).
  - Code ported from React carries `Ported from packages/react/src/<path>:<lines>` in the commit body.
- **Spec-migration rules (Tasks 2–10).**
  - No test is deleted except those allowed by interpretation 9. Each deletion is listed by full name in the commit body.
  - Assertions are migrated, never weakened. Not allowed: `.skip`, `.todo`, `.only`, the `x`-prefixed `it` / `describe`, replacing a value assertion with `toBeDefined()` / `expect.anything()`, or dropping an `expect`.
  - A test whose semantics legitimately change (for example middleware no longer seeing `deleteElements` removals) keeps a strong assertion of the *new* behaviour. Its old → new name goes in the commit body.
  - Reviewers verify with the test-name diff (see "Commands") and `git diff <prev> -- '*.spec.ts' | grep -E '^\+.*(\.skip|\.todo|\.only|x(it|describe)\(|expect\.anything|toBeDefined\(\))'`, which must be empty unless explained.
- **Zoneless rules (CLAUDE.md):**
  - never inject `NgZone`;
  - views update through signal writes;
  - timers (`queueMicrotask`, `requestAnimationFrame`, `setTimeout`) only delay work, and never exist to force CD;
  - APIs must exist in Angular 19 (`afterNextRender(cb, { injector })` does).
- **Agent bridge rule (CLAUDE.md).** Any bridge behaviour change updates `packages/angular/AGENT_BRIDGE.md` in the same commit. Any `tool-schemas.ts` description change runs `PATH="$SHIM:$PATH" corepack pnpm -F @angflow/mcp run generate:schemas` in the same commit, and the mcp tests pass.
- **Build order and the Angular cache.**
  - `examples/angular` and e2e consume `dist/`. Rebuild system, then angular.
  - **Then delete `examples/angular/.angular/cache`** before any e2e run, example build or examples `ng test`.
  - **Before every e2e run, run `fuser -k 4201/tcp 2>/dev/null || true`.** Perf and manual servers use ports 4210–4212; kill them when done.
  - `typecheck` doesn't cover `examples/angular`, so **both example builds (`build` and `build:zoneless`) are the real gate** for any API change, plus the examples' `ng test`.
- **Line endings.** The working tree may be CRLF while the index is LF.
  - Normalise before editing: `sed -i 's/\r$//' <files>`.
  - New files are LF.
  - The NTFS mount shows every file as mode 755, so compare files with plain `diff`, not `git diff --no-index`.
  - Before each commit, `git diff --stat` must have no file whose changed-line count is about its length.
- **pnpm isn't on PATH.** Every `corepack pnpm …` runs as `PATH="$SHIM:$PATH" corepack pnpm …`, with `SHIM=/tmp/claude-1000/-run-media-shisu-OS-Code-products-web-angflow/40b950f6-b40d-44c0-b6e9-00aaacaa06f9/scratchpad/pnpm-shim`.
  - If that directory is gone, recreate it: `mkdir -p "$SHIM" && corepack enable pnpm --install-directory "$SHIM"`.
  - Shell state doesn't persist, so put the prefix on each command.
- **Focused e2e runs need `FRAMEWORK=ng`**, plus `-c playwright.angular.config.ts --project=chromium`.
- **Lint and codespell in every verify step.**
  - Run `PATH="$SHIM:$PATH" corepack pnpm lint`.
  - Run `uvx codespell <files you changed or added>`: no output.
  - Codespell lower-cases whole words without splitting camelCase. Avoid a single lowercase letter glued to a capitalised word, and avoid two-letter abbreviations of common words. Rename an identifier rather than extend `.codespellrc`.
  - Angular non-spec files forbid `any`, and unused variables start with `_`. Watch for now-unused imports after removals.
- **No dependency changes.** `package.json` dependencies and `pnpm-lock.yaml` stay untouched. `packages/angular/tsconfig.lib.json` may gain an `exclude` entry (Task 2).
- **Scratch files** (perf script, count script, manual-check scripts, logs) live in `$SP=/tmp/claude-1000/-run-media-shisu-OS-Code-products-web-angflow/40b950f6-b40d-44c0-b6e9-00aaacaa06f9/scratchpad`, never in the repo.
- **Changelogs.** Tasks 1–12 don't edit `CHANGELOG.md`; Task 13 writes E2a-1's entries from the commit bodies. Put whatever a release note or recipe needs into your commit body: search pattern, before/after, edge cases.
- **Known failures (checkpoint verdict):** `known failures: 0 entries`, `NOT MATCHED: 0`, `WRONG FILE: 0`, `STALE (now passing): 0`, `chromium failures: 0`, `verdict: OK`.
- **Commits:** trunk-based on `main`.
  - Stage explicit paths (never `git add -A`), and run `git status --short` first.
  - Use conventional subjects; breaking changes carry `!`.
  - Write messages with `git commit -F- <<'EOF' … EOF`, ending in exactly:
    ```
    Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
    Claude-Session: https://claude.ai/code/session_01TsDvoakbnQWDQDb6ZCYo5W
    ```
  - Subagents use exactly these trailers. The model name is intentional.
  - `gh` needs `--repo shisu89/angflow`.
- **Locate code by symbol.** Line numbers are hints as of BASE.
- **Self-contained tasks.** An implementer sees its task, these Global Constraints and "Commands used throughout". If the two disagree, the task text wins and the reviewer flags it.

### Commands used throughout (part of Global Constraints)

```bash
SHIM=/tmp/claude-1000/-run-media-shisu-OS-Code-products-web-angflow/40b950f6-b40d-44c0-b6e9-00aaacaa06f9/scratchpad/pnpm-shim
SP=/tmp/claude-1000/-run-media-shisu-OS-Code-products-web-angflow/40b950f6-b40d-44c0-b6e9-00aaacaa06f9/scratchpad

# Build (root), then drop the Angular CLI cache
PATH="$SHIM:$PATH" corepack pnpm -F @angflow/system build && PATH="$SHIM:$PATH" corepack pnpm -F @angflow/angular build && rm -rf examples/angular/.angular/cache

# vitest, one file (from packages/angular)
cd packages/angular && npx vitest run src/lib/<path>.spec.ts

# Test-name snapshot (from packages/angular); <label> = base, t1, t2, …
cd packages/angular && npx vitest run --reporter=json --outputFile=$SP/vitest-<label>.json >/dev/null 2>&1; \
  node $SP/count-tests.mjs $SP/vitest-<label>.json > $SP/names-<label>.txt
# Per-file counts, and the tests that disappeared since <prev>
sed 's/ :: [a-z]*$//' $SP/names-<label>.txt | awk -F' :: ' '{print $1}' | uniq -c > $SP/counts-<label>.txt
diff $SP/counts-<prev>.txt $SP/counts-<label>.txt
comm -23 <(sed 's/ :: [a-z]*$//' $SP/names-<prev>.txt) <(sed 's/ :: [a-z]*$//' $SP/names-<label>.txt)
grep -c ' :: skipped$' $SP/names-<label>.txt   # must not grow

# Typecheck / lint (root)
cd packages/angular && npx tsc --noEmit
PATH="$SHIM:$PATH" corepack pnpm typecheck
PATH="$SHIM:$PATH" corepack pnpm lint

# Codespell (root)
uvx codespell <files…>

# Example builds (the real gate for API changes)
PATH="$SHIM:$PATH" corepack pnpm -F angular-examples run build
PATH="$SHIM:$PATH" corepack pnpm -F angular-examples run build:zoneless

# Examples unit tests (needs build + cache drop)
PATH="$SHIM:$PATH" corepack pnpm -F angular-examples exec ng test --watch=false --include='src/app/generic-tests/**/*.spec.ts'

# mcp snapshot (only when a tool description changes), then its tests
PATH="$SHIM:$PATH" corepack pnpm -F @angflow/mcp run generate:schemas
PATH="$SHIM:$PATH" corepack pnpm -F @angflow/mcp test

# Stale server, then one e2e spec (from tests/playwright)
fuser -k 4201/tcp 2>/dev/null || true
cd tests/playwright && PATH="$SHIM:$PATH" FRAMEWORK=ng npx playwright test -c playwright.angular.config.ts e2e/<spec>.spec.ts --project=chromium

# Full verdict (root)
fuser -k 4201/tcp 2>/dev/null || true
PATH="$SHIM:$PATH" corepack pnpm --filter playwright test:angular

# Generic-test drift (root)
PATH="$SHIM:$PATH" corepack pnpm --filter angular-examples run check:generic-tests
```

---

## Task 0 (sonnet): Preflight and baselines (no commit)

- [ ] **Step 1: Base.** `git status --short` is empty. `git rev-parse --short HEAD` is `ea7b83df6`, or the plan commit directly on top of it.
- [ ] **Step 2: Shim.** `PATH="$SHIM:$PATH" pnpm --version` prints a version.
- [ ] **Step 3: Count script.** Write `$SP/count-tests.mjs`:
  ```js
  import fs from 'node:fs';
  const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const out = [];
  for (const f of r.testResults) {
    const rel = f.name.replace(/^.*packages\/angular\//, '');
    for (const a of f.assertionResults) out.push(`${rel} :: ${a.fullName} :: ${a.status}`);
  }
  console.log(out.sort().join('\n'));
  ```
  Take the `base` snapshot with the commands above, and record the angular test total.
- [ ] **Step 4: Unit baseline.** Run the root `PATH="$SHIM:$PATH" corepack pnpm test` and record the system, angular and mcp totals.
- [ ] **Step 5: Perf baseline (§1.10), measured at BASE before any code change.**
  - Build both packages, then drop the cache.
  - Start two production servers in the background:
    - `cd examples/angular && PATH="$SHIM:$PATH" corepack pnpm exec ng serve --configuration production --port 4210` (gallery; `/stress` is the 625-node flow);
    - `cd examples/angular && PATH="$SHIM:$PATH" corepack pnpm exec ng run angular-examples:serve-zoneless:production --port 4211` (zoneless harness, 200-node seed at `/`).

    Wait until `curl -sf localhost:4210/stress` and `curl -sf localhost:4211/` succeed.
  - Write `$SP/perf/perf-drag.mjs`. The metric is the **per-move cost**: a synthetic `mousemove` dispatched on the dragged node, through the next animation frame plus a `setTimeout(0)`, so it covers the handler, the host `applyTo`, CD, the input effect, `adoptUserNodes`, style and layout. Chromium runs with vsync and the frame-rate limit disabled, so frames aren't padded to 16.7 ms. A Chrome trace of run 1 is saved for reference; E3 reuses this script:
    ```js
    import { createRequire } from 'node:module';
    const require = createRequire('/run/media/shisu/OS/Code/products/web/angflow/tests/playwright/package.json');
    const { chromium } = require('@playwright/test');
    const SP = process.env.SP; const label = process.argv[2] ?? 'run';
    const RUNS = 5, MOVES = 30, WARMUP = 3;
    const targets = [
      { name: 'stress-625', url: 'http://localhost:4210/stress', pick: '.xy-flow__node[data-id="18"]' },
      { name: 'zoneless-200', url: 'http://localhost:4211/', pick: null }, // node nearest the viewport centre
    ];
    const med = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    const p95 = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
    const browser = await chromium.launch({ args: ['--disable-gpu-vsync', '--disable-frame-rate-limit'] });
    const result = {};
    for (const t of targets) {
      const all = [];
      for (let r = 0; r < RUNS; r++) {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await page.goto(t.url); await page.waitForSelector('.xy-flow__node'); await page.waitForTimeout(1500);
        if (r === 0) await browser.startTracing(page, { path: `${SP}/perf/${label}-${t.name}.trace.json` });
        const costs = await page.evaluate(async ({ pick, MOVES }) => {
          const nodes = [...document.querySelectorAll('.xy-flow__node')];
          const el = pick ? document.querySelector(pick) : nodes.sort((a, b) => {
            const d = (n) => { const r = n.getBoundingClientRect(); return Math.hypot(r.x + r.width / 2 - innerWidth / 2, r.y + r.height / 2 - innerHeight / 2); };
            return d(a) - d(b); })[0];
          const r0 = el.getBoundingClientRect(); const before = el.style.transform;
          const ev = (type, x, y) => new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: x, clientY: y });
          const frame = () => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));
          let x = Math.round(r0.left + 5); const y = Math.round(r0.top + 5);
          el.dispatchEvent(ev('mousedown', x, y)); await frame();
          const out = [];
          for (let i = 0; i < MOVES; i++) { x -= 5; const t0 = performance.now(); el.dispatchEvent(ev('mousemove', x, y)); await frame(); out.push(performance.now() - t0); }
          el.dispatchEvent(ev('mouseup', x, y)); await frame();
          if (el.style.transform === before) throw new Error('node did not move');
          return out;
        }, { pick: t.pick, MOVES });
        if (r === 0) await browser.stopTracing();
        all.push(...costs.slice(WARMUP)); await page.close();
      }
      result[t.name] = { median: med(all), p95: p95(all), samples: all.length };
    }
    await browser.close();
    console.log(JSON.stringify(result, null, 2));
    ```
  - Run `SP=$SP node $SP/perf/perf-drag.mjs base | tee $SP/perf/base.json`. If "node did not move", fix the script (event types or target), never the library.
  - Kill the servers with `fuser -k 4210/tcp 4211/tcp`.
  - Record the medians and p95s. Task 11 compares against them.
- [ ] **Step 6: Report** the baseline numbers (unit totals, the per-file count file, the perf JSON) to the coordinator. Task 11 and the report need them.

---

## Task 1 (opus): Queue port and the `emit*` rename

**Files:**
- Create: `packages/angular/src/lib/services/update-queue.ts`, `services/update-queue.spec.ts`, `services/flow-store.queue.spec.ts`
- Modify: `packages/angular/src/lib/utils/changes.ts` (+ `utils/changes.spec.ts`), `services/flow-store.service.ts`, `types/store.ts` (if it lists `triggerNodeChanges`), and every caller of `triggerNodeChanges` / `triggerEdgeChanges` (lib, specs, `examples/angular`, docs: `grep -rn "trigger\(Node\|Edge\)Changes" packages examples/angular README.md` excluding `packages/react|svelte|vue`). Expect about 38 hits in lib and 59 in specs.

Behaviour of the existing emit paths is **unchanged** in this task: they still always apply, keep the fast path, and still run the middleware. The queue exists and is tested, but nothing in the service uses it yet.

- [ ] **Step 1: `getElementsDiffChanges`.**
  - A verbatim port of `packages/react/src/utils/changes.ts:18-64` into `utils/changes.ts`, with both overloads (`NodeLookup<InternalNodeBase<Node>>` → `NodeChange[]`, `EdgeLookup` → `EdgeChange[]`).
  - `addChange` / `replaceChange` / `removeChange` come from `@angflow/system`.
  - JSDoc `@internal`. **Not** exported from `public-api.ts`.
  - Replace React's file-level `eslint-disable` of `any` with typed generics, or keep a narrowly scoped disable comment at the implementation signature only (lint forbids `any` elsewhere).
- [ ] **Step 2: `UpdateQueue<T>`** in `services/update-queue.ts`:
  ```ts
  export type QueueItem<T> = T[] | ((items: T[]) => T[]);
  /** @internal React BatchProvider's queue, flushed on a microtask (Angular has no pre-paint layout effect). */
  export class UpdateQueue<T> {
    private items: QueueItem<T>[] = [];
    private scheduled = false;
    constructor(private readonly run: (items: QueueItem<T>[]) => void) {}
    push(item: QueueItem<T>): void {
      this.items.push(item);
      if (!this.scheduled) { this.scheduled = true; queueMicrotask(() => this.flush()); }
    }
    /** Runs synchronously. The array is swapped before `run`, so a push from inside `run` is queued, not dropped (React drops it). */
    flush(): void {
      this.scheduled = false;
      const items = this.items;
      this.items = [];
      if (items.length) this.run(items);
    }
    /** Drops pending items (store destroy / reset). */
    clear(): void { this.items = []; }
  }
  ```
- [ ] **Step 3: FlowStore queues.**
  - `readonly nodeQueue = new UpdateQueue<NodeType>((items) => this.runNodeQueue(items))` and the matching `edgeQueue`, both `@internal`.
  - `runNodeQueue` is a verbatim port of `packages/react/src/components/BatchProvider/index.tsx:28-70`:
    - fold the items over `this.nodes()`;
    - `getElementsDiffChanges({ items: next, lookup: this.nodeLookup })`;
    - `for (const mw of this.nodesChangeMiddleware.values()) changes = mw(changes)`, with no early return;
    - `if (this.hasDefaultNodes()) this.setNodes(next)` — note: `next`, not the middleware output;
    - `if (changes.length > 0) this.onNodesChange?.(new NodeChangeset(changes))`;
    - `else if (this.fitViewQueued())` schedule `requestAnimationFrame(() => { if (this.fitViewQueued()) this.setNodes(this.nodes()); })`, guarded with `typeof requestAnimationFrame === 'function'` (SSR: skip).
  - `runEdgeQueue` ports `:74-92`:
    - fold;
    - `if (this.hasDefaultEdges()) this.setEdges(next)`;
    - `else if (this.onEdgesChange)`: diff, then **run `edgesChangeMiddleware`** (deviation: React registers edge middleware but never calls it), then emit `new EdgeChangeset(changes)` **even when empty** (React quirk).
    - Uncontrolled: no emit. Port verbatim, with a comment citing the React lines.
  - `flushQueues(): void` (`@internal`) flushes nodes, then edges.
  - `ngOnDestroy()` and `reset()` call `nodeQueue.clear()` / `edgeQueue.clear()`.
- [ ] **Step 4: Rename.**
  - `triggerNodeChanges` → `emitNodeChanges`, `triggerEdgeChanges` → `emitEdgeChanges`. That covers the store, the `getStoreItems()` keys, every lib caller, specs, examples and docs (not CHANGELOG history).
  - The `debug` log text becomes `'Angular Flow: queue node changes'` / `'… edge changes'`, as React's.
  - Keep the current bodies (fast path, middleware, always-apply) for now. Task 4 replaces them.
  - Mark both `@internal` in the JSDoc (store access is documented in Part 2).
- [ ] **Step 5: Specs.**
  - `update-queue.spec.ts`:
    - one microtask flush for N synchronous pushes;
    - `flush()` runs synchronously and the later microtask is a no-op;
    - a push from inside `run` is flushed in the next microtask and is not lost (deviation test);
    - `clear()` drops pending items.
  - `utils/changes.spec.ts` (`getElementsDiffChanges`):
    - an add is a clone (`!== item`);
    - a replace is `{...item}` when the identity differs;
    - identical identity gives nothing;
    - a missing id gives `remove`;
    - a reorder only gives `[]`;
    - for a node lookup, the comparison is against `internals.userNode`;
    - for an edge lookup, against the edge itself.
  - `flow-store.queue.spec.ts`, against a bare `FlowStore` (React reference cases [UG G1/G2 (d)]):
    - controlled: `nodeQueue.push(arr)`; nothing is emitted synchronously and `nodes()` is unchanged. After `await Promise.resolve()`, one `onNodesChange` arrives with the diff, and `nodes()` is still unchanged.
    - Uncontrolled (`setDefaultNodesAndEdges([], [])`): after the flush, `nodes() === next`.
    - Two pushes in one tick give one changeset against the pre-tick state, and an updater receives the previous queued result.
    - A reorder-only push emits nothing.
    - Node middleware sees and can filter the diff, while the uncontrolled store still equals `next`.
    - Controlled edge queue with an unchanged array: emits an **empty** `EdgeChangeset`. Uncontrolled edge queue: emits nothing, and its middleware isn't called.
    - Edge middleware filters the controlled edge diff.
    - `fitViewQueued` with no changes schedules one rAF `setNodes` (fake rAF via `vi.stubGlobal`).
    - `flushQueues()` drains synchronously.
- [ ] **Step 6: Verify.** Angular vitest (the count is base plus the new tests, and `comm` shows no disappeared test), `tsc`, `typecheck`, `lint`, both example builds (the rename touches examples only if they referenced it; build anyway) and codespell.
- [ ] **Step 7: Commit** as `refactor(store)!: rename trigger*Changes to emit*Changes; port React's batch queue`. The body covers:
  - the rename, with a recipe (search `triggerNodeChanges|triggerEdgeChanges`, replace with `emitNodeChanges|emitEdgeChanges`; `tsc` error TS2339 on the old name);
  - `Ported from packages/react/src/components/BatchProvider/index.tsx:28-92, useQueue.ts:14-62, utils/changes.ts:18-64`;
  - the two queue deviations.

## Task 2 (sonnet): Test helpers; pre-flip fixture migration A (mechanical)

**Files:**
- Create: `packages/angular/src/lib/testing/flow-test-helpers.ts`
- Modify: `packages/angular/tsconfig.lib.json` (add `"src/lib/testing/**"` to `exclude`, so the helpers never ship), and the specs `services/ng-flow.service.spec.ts`, `services/flow-store.service.spec.ts`, `services/flow-history.service.spec.ts`, `services/flow-store.initial-dimensions.spec.ts`, `services/flow-store.gesture.spec.ts`, `agent/agent-bridge.spec.ts`. `services/ng-flow.service.template.spec.ts` and `services/flow-store.dev-warn-sink.spec.ts` only if they mutate and read back.

No library behaviour changes in this task, so every edit must pass on the current code.

- [ ] **Step 1: Helpers.**
  ```ts
  /** Make a FlowStore uncontrolled (React `defaultNodes` / `defaultEdges`) and optionally seed it. Both flags are set even when an array is omitted; an omitted array is left as is. */
  export function seedUncontrolled<N extends Node, E extends Edge>(store: FlowStore<N, E>, nodes?: N[], edges?: E[]): void {
    store.setDefaultNodesAndEdges(nodes, edges);
    store.hasDefaultNodes.set(true);
    store.hasDefaultEdges.set(true);
  }
  /** Await one microtask turn: runs the queue flush scheduled by earlier NgFlowService writes. A write pushed from inside a flush needs a second `await flushed()`. */
  export async function flushed(): Promise<void> { await Promise.resolve(); }
  ```
  Vitest fakes neither `queueMicrotask` nor promises by default. A spec that fakes them calls `store.flushQueues()` instead.
- [ ] **Step 2: Probe patch (local, never committed).**
  - Temporarily gate the apply in `FlowStore.emitNodeChanges` / `emitEdgeChanges`: `if (!this.hasDefaultNodes()) { /* skip apply and fast path */ this.onNodesChange?.(changeset); return; }`, and the same for edges.
  - Run the group-A specs; the failures are exactly the fixtures that rely on the internal apply.
  - **Revert the probe** with `git checkout -- packages/angular/src/lib/services/flow-store.service.ts` before Step 6.
- [ ] **Step 3: Mechanical rules**, applied to every failing fixture and to the whole of `ng-flow.service.spec.ts` / `agent-bridge.spec.ts`:
  1. Bare-store fixtures (`TestBed.inject(FlowStore)` / `new FlowStore()` / a child injector): call `seedUncontrolled(store)` right after creation, in `beforeEach` or in the factory. In `agent-bridge.spec.ts`, do it in both `newFlow()` factories (`setup`, `setupWithLayout`), using `child.get(FlowStore)`.
  2. Seeds through the service in `beforeEach` / setup (`service.setNodes(x)`, `flow.setNodes(x)`, `service.setEdges(y)`) become `seedUncontrolled(store, x, y)`. Same behaviour today; immune to the Task 6 queue. In the bridge spec, where the test only holds `flow`, keep `flow.setNodes(x)` and add `await flushed()` (make the test `async`).
  3. Every `NgFlowService` write inside a test body is followed by `await flushed()` before the next read, and the test becomes `async`. The writes are `setNodes`, `setEdges`, `addNodes`, `addEdges`, `updateNode`, `updateNodeData`, `updateEdge`, `updateEdgeData`, `changeParent`, `setNodeCollapsed`, `toggleNodeCollapsed`, `setSelection`, `setNodeGroup`, `groupNodes`, `sizeGroupToChildren`, `dissolveGroup`, `applyLayout`, `setNodePositions`, `deleteElements`, and FlowHistory `undo` / `redo` / `transaction`. Already-awaited async helpers still get `await flushed()` after the `await`.
  4. Direct `store.setNodes` / `store.setEdges` seeds stay as they are. They are React's direct store writes and keep working.
  5. Tests that deliberately exercise a *controlled* store keep it controlled; mark them with a `// controlled on purpose` comment. If one only passes today because of the internal apply, report it and don't edit it; Task 4 owns it.
- [ ] **Step 4: Re-run with the probe** applied. Group A must be green under the probe, except the tests Task 4 owns: fast-path mechanics, middleware-on-every-changeset, and `applyDimensionChanges`. List those in your report.
- [ ] **Step 5: Revert the probe; verify.** Run the full angular vitest. Take the snapshot `t2` and compare with `base`: every file count is equal, `comm` is empty, and the skipped count is unchanged. Then `tsc`, `typecheck`, `lint` and codespell.
- [ ] **Step 6: Commit** as `test: seed service and bridge spec fixtures uncontrolled; await queue flushes`. The body lists the helper, the rules, and the Task-4-owned failures seen under the probe. `git diff --stat` shows only spec files, the helper and `tsconfig.lib.json`.

## Task 3 (sonnet): Pre-flip fixture migration B (mechanical)

**Files:** the remaining seed-and-mutate specs. At BASE these are:
- `components/controls/controls.component.spec.ts`
- `components/edge-toolbar/edge-toolbar.component.spec.ts`
- `components/handle/handle.component.spec.ts`
- `components/minimap/minimap.component.spec.ts`, `minimap.hidden-nodes.spec.ts`
- `components/ng-flow-provider/ng-flow-provider.component.spec.ts`
- `components/nodes/builtin-node-positions.spec.ts`
- `components/node-toolbar/node-toolbar.component.spec.ts`
- `components/selection-box/selection-box.{drag,keyboard}.spec.ts`
- `container/edge-renderer/edge-renderer.{data-enrichment,labels,memo,reconnect,selection}.spec.ts`
- `container/ng-flow/ng-flow.component.spec.ts`, `ng-flow.pane-click.spec.ts`
- `container/node-renderer/node-renderer.component.spec.ts`
- `container/pane/pane.auto-pan.spec.ts`
- `directives/drag.directive.spec.ts`, `key-handler.directive.spec.ts`

Find any others with `grep -rlE "\.setNodes\(|\.setEdges\(|emitNodeChanges|emitEdgeChanges|addNodes\(|updateNode" packages/angular/src --include=*.spec.ts`.

- [ ] **Step 1: Probe patch** as in Task 2 Step 2, and run these specs to find the failures.
- [ ] **Step 2: Apply the Task 2 rules.** Specs that mount `<ng-flow>` and assert store state after an interaction need one of two changes:
  - (a) a test about an uncontrolled flow binds `[defaultNodes]` / `[defaultEdges]` instead of `[nodes]` / `[edges]` (in `ng-flow-provider`, "sidebar mutations through NgFlowService are visible to the flow" becomes `<ng-flow [defaultNodes]="[]" [defaultEdges]="[]" />`, plus `await flushed()` after `sidebar.flow.setNodes`);
  - (b) a test about a controlled host gets a handler that applies, `(nodesChange)="nodes = $event.applyTo(nodes)"`, plus `fixture.detectChanges()` before the read.

  Pick whichever matches what the test claims. Never switch a test that later re-binds `[nodes]` to `defaultNodes`.
- [ ] **Step 3: Re-run under the probe.** All group-B files are green. Revert the probe.
- [ ] **Step 4: Verify.** Take the snapshot `t3` and compare with `t2`: equal counts, empty `comm`. Then `tsc`, `typecheck`, `lint` and codespell.
- [ ] **Step 5: Commit** as `test: make component and directive spec fixtures uncontrolled`.

## Task 4 (opus): The flip

**Files:**
- Modify: `packages/angular/src/lib/services/flow-store.service.ts`, `services/ng-flow.service.ts` (only `updateNode`'s `allowFastPath` argument and `setNodePositions`' clamp), `container/ng-flow/ng-flow.component.ts`, `utils/changes.ts`, `public-api.ts`
- Specs: `services/flow-store.service.spec.ts`, `utils/changes.spec.ts`, `services/ng-flow.service.spec.ts`, `container/ng-flow/ng-flow.component.spec.ts`, `agent/agent-bridge.spec.ts`, plus the fallout the probe runs predicted.

- [ ] **Step 1: `emitNodeChanges` / `emitEdgeChanges`**, verbatim from `packages/react/src/store/index.ts:268-309`:
  ```ts
  emitNodeChanges(changes: NodeChange<NodeType>[]): void {
    if (changes.length === 0) return;
    const changeset = new NodeChangeset<NodeType>(changes);
    if (this.debug()) console.log('Angular Flow: queue node changes', changes);
    if (this.hasDefaultNodes()) this.setNodes(changeset.applyTo(this.nodes()));
    this.onNodesChange?.(changeset);
  }
  ```
  The edge version is the same, gated on `hasDefaultEdges()`. Delete the fast path, the `allowFastPath` option and its JSDoc; no middleware runs here. Remove `{ allowFastPath: false }` from `NgFlowService.updateNode`.
- [ ] **Step 2: Middleware scope (§1.3).**
  - `updateNodePositions` runs `for (const mw of this.nodesChangeMiddleware.values()) changes = mw(changes)` just before `this.emitNodeChanges(changes)`, as React `store/index.ts:262`.
  - The node-queue flush already runs it (Task 1). Nothing else does: selection, dimensions, remove, add, the tween and `setNodePositions` all go straight to `emit*`.
- [ ] **Step 3: Extent clamp for angflow-only movers (interpretation 6).**
  - Add a private `clampMoverPosition(id, pos)` to the store. It is the fast path's former clamp: for a top-level node with origin `[0,0]` and no children, `clampPosition(pos, isCoordinateExtent(n.extent) ? n.extent : this.nodeExtent(), getNodeDimensions(n))`; otherwise it returns `pos` unchanged.
  - Use it in the tween step and in a new `@internal FlowStore.emitMoverPositions(positions)`, which `NgFlowService.setNodePositions` (non-animated) calls instead of building the changes itself.
  - Pointer drags (XYDrag) and the arrow keys (`calculateNodePosition`) already clamp.
- [ ] **Step 4: `updateNodeInternals`.**
  - Replace `this.nodes.update((n) => [...n])` with `bumpVersion()` alone (React's `nodesStore.setState({})`), and keep the system mutation and the `fitViewQueued` drain.
  - Then write the spec "re-measuring a parent with `nodeOrigin [0.5, 0.5]` keeps its children's `positionAbsolute` correct" (jsdom node element with a stubbed `getBoundingClientRect` / `offsetWidth`, as `flow-store.initial-dimensions.spec.ts` does), and run it without the extra `updateAbsolutePositions` call.
  - If it passes, drop the call. If it fails, keep the call with a comment naming the spec. Record which in the commit body.
  - Finally, `if (changes.length > 0) this.emitNodeChanges(changes)`.
- [ ] **Step 5: `reset()`** also sets `hasDefaultNodes` / `hasDefaultEdges` to `false`. `detachFlow()` doesn't (interpretation 10).
- [ ] **Step 6: `[defaultNodes]` timing (§1.1, interpretation 11).**
  - Remove the `setDefaultNodesAndEdges` call from `ngOnInit`.
  - In the constructor's `nodesModel` effect, before the `[nodes]` branch, add a one-shot block: `if (!this.defaultsAdopted) { this.defaultsAdopted = true; untracked(() => { const dn = this.defaultNodes(), de = this.defaultEdges(); if (dn || de) this.store.setDefaultNodesAndEdges(dn, de); }); }`.
  - Update the comments and JSDoc there, which still mention `triggerNodeChanges`.
- [ ] **Step 7: Remove `applyDimensionChanges`.** Delete it from `utils/changes.ts` and the export at `public-api.ts`, delete its `describe` in `utils/changes.spec.ts` (allowed deletion), and grep `examples/angular` and the READMEs (Task 13 rewrites the README).
- [ ] **Step 8: JSDoc.** In `ng-flow.component.ts`:
  - the class doc: controlled vs uncontrolled; the frozen flow; `[defaultNodes]="[]"` to use instance writes without a host;
  - the `nodesModel` / `defaultNodes` inputs;
  - the `nodesChange` / `edgesChange` outputs: "applied internally only when `[defaultNodes]` / `[defaultEdges]` is bound; in a controlled flow you must apply it, or nothing changes".
- [ ] **Step 9: Spec fallout (allowed deletions and migrations).**
  - **Delete** these fast-path mechanics tests in `flow-store.service.spec.ts`, by name: `fast-path: position-only changes update nodeLookup in-place without setNodes`, `the fast path does not call applyTo`, `updates nodeLookup position in-place (fast path)`, `does not alias position, positionAbsolute and userNode.position to one object`, and any other test that asserts a user node object was mutated in place or that `nodes()` was swapped while keeping the objects. Each one is listed in the body.
  - **Migrate, not delete:**
    - `fast path emits a NodeChangeset carrying the (post-middleware) changes` → via `updateNodePositions`;
    - the `describe`s `position fast-path keeps positionAbsolute consistent` and `position fast-path absolute positions` → retitled "position changes keep positionAbsolute consistent", with the same `positionAbsolute` assertions (now produced by `adoptUserNodes`);
    - the extent-clamp tests → `position` asserted through `setNodePositions` / the tween (the clamp lives there now), and `positionAbsolute` asserted for a direct `emitNodeChanges`;
    - the `middleware pipeline` describe → registered middleware runs on `updateNodePositions` and on the node queue, `[]` means nothing is emitted, and edge middleware runs on the controlled edge queue;
    - `ng-flow.service.spec` `change middleware can intercept deleteElements removals` → `middleware does not see deleteElements removals (React scope)`, a semantics change that goes in the body;
    - `ng-flow.component.spec` `a drag (position fast path) emits a NodeChangeset the host can applyTo` and `agent-bridge.spec` `emits flow.state for a position-only change (drag fast-path)` → drop "fast path" from the title only.
- [ ] **Step 10: New specs.**
  1. **Frozen controlled flow:** a bare store with `onNodesChange` set and no flags. A position change, a select change and a remove change each emit, and `nodes()` and the lookup are unchanged. Measurement still updates `measured` and `handleBounds` in the lookup.
  2. **Controlled host that applies:** a TestBed host `<ng-flow [nodes]="nodes()" (nodesChange)="nodes.set($event.applyTo(nodes()))">`. A selection via `store.addSelectedNodes(['a'])` arrives in the store after `fixture.detectChanges()`, and the host's node objects are never mutated (`Object.isFrozen` deep-frozen seed nodes).
  3. **Uncontrolled:** `[defaultNodes]` applies before emit, and clearing the changeset in the handler changes nothing.
  4. `reset()` clears both flags.
  5. `measured` survives a controlled host that drops it (React `adoptUserNodes` fallback, [CM §1.4]).
  6. Defaults timing: the store holds `defaultNodes` with `hasDefaultNodes()` true before `ngAfterViewInit`. With `[defaultNodes]` and `[nodes]` both bound, `[nodes]` wins and `hasDefaultNodes()` is true. The initial `[fitView]` still drains for explicit-dimension defaults.
  7. **Middleware scope:** a middleware spy is not called for `addSelectedNodes`, `updateNodeInternals` dimensions, `deleteElements`, the tween or `setNodePositions`; it is called for `updateNodePositions` and the node queue.
- [ ] **Step 11: Verify.**
  - Angular vitest: snapshot `t4`. `comm` against `t3` lists exactly the deleted tests above plus the renamed ones (old names); explain each in the body.
  - `tsc`, `typecheck`, `lint`, both example builds, and the examples `ng test` (build and cache drop first).
  - Then the full e2e verdict (the generic host already applies, so expect OK). Codespell.
- [ ] **Step 12: Commit** as `feat(store)!: apply changes internally only in uncontrolled flows (React 13)`. The body has recipes for: controlled flows no longer applying; the fast path removed (no user-node mutation); the middleware scope; `applyDimensionChanges` removed (before/after: drop the call, since `measured` stays live internally); `updateNodeInternals` not swapping `nodes()`; the defaults timing. It also says whether the `updateAbsolutePositions` call stayed, the deleted and renamed tests, and `Ported from packages/react/src/store/index.ts:184-309`.

## Task 5 (sonnet): Connect, `defaultEdgeOptions`, middleware `inject*`, dev-mode warning

**Files:**
- Modify: `services/flow-store.service.ts`, `components/handle/handle.component.ts`, `container/ng-flow/ng-flow.component.ts`, `services/ng-flow.service.ts` (middleware map key type), `public-api.ts`
- Create: `utils/inject-change-middleware.ts` (+ spec)
- Specs: `components/handle/handle.component.spec.ts`, `container/ng-flow/ng-flow.component.spec.ts` or a new `ng-flow.controlled-frozen.spec.ts`

- [ ] **Step 1: `FlowStore.connectExtended(params: Connection): Connection`**, a port of `packages/react/src/components/Handle/index.tsx:120-134`:
  ```ts
  const edgeParams = { ...this.defaultEdgeOptions(), ...params };
  if (this.hasDefaultEdges()) this.setEdges(addEdge(edgeParams as EdgeType | Connection, this.edges(), { onError: this.onError() }));
  this.onConnect?.(edgeParams);
  return edgeParams;
  ```
  `setEdges` is direct, so it emits no `(edgesChange)`, as React. In `handle.component.ts`, both the drag-connect `onConnect` callback and the click-connect `isValid` branch become `const p = store.connectExtended(connection); this.handleConnect.emit(p);`: the flow's `(connect)` fires first, then the handle's `(onConnect)`.
- [ ] **Step 2: `defaultEdgeOptions` sync.** The `ng-flow.component.ts` effect sets `this.store.defaultEdgeOptions.set(this.defaultEdgeOptions())` unconditionally ([UG D15]).
- [ ] **Step 3: Middleware registration (§1.3).**
  - The store maps become `Map<string | symbol, …>`.
  - Add `injectOnNodesChangeMiddleware<N extends Node = Node>(fn: (changes: NodeChange<N>[]) => NodeChange<N>[], options?: { injector?: Injector }): void` and `injectOnEdgesChangeMiddleware`. Each uses `injectFlowStore()` (via `options.injector` when given, with `assertInInjectionContext` otherwise), registers under `const key = Symbol()`, and unregisters with `inject(DestroyRef).onDestroy(() => map.delete(key))`.
  - This is React `hooks/useOnNodesChangeMiddleware.ts:12-30` in Angular's shape. Export both from `public-api.ts`.
  - Keep `NgFlowService.onNodesChangeMiddleware(id, fn)` / `onEdgesChangeMiddleware(id, fn)`.
- [ ] **Step 4: Dev-mode frozen-flow warning (§1.1, interpretation 5).** In `ng-flow.component.ts`'s `store.onNodesChange` wrapper, before `this.nodesChange.emit(changes)`, when all of these hold:
  - `isDevMode()`;
  - the guard is not yet armed (`!this.frozenCheckArmed`);
  - `this.nodesModel() !== undefined && !this.store.hasDefaultNodes()`;
  - `changes.getByType('position').length + changes.getByType('select').length > 0`.

  Then set `frozenCheckArmed = true`, capture `const before = this.nodesModel()`, and register `afterNextRender(() => { if (this.nodesModel() === before) this.store.onError()('ng-controlled-frozen', MSG); }, { injector: this.injector })`.

  `MSG` names the fix: `"<ng-flow> is controlled ([nodes] is bound) but [nodes] did not change after a position/select changeset was emitted, so the flow is frozen. Apply the changes in (nodesChange): \`nodes = changes.applyTo(nodes)\`, or bind [defaultNodes] for an uncontrolled flow."`. It goes through `store.onError()`, so `(error)` emits and `ngDevWarn` logs.
- [ ] **Step 5: Specs.**
  - Connect [UG G5 (d), G3 (d) connect cases]:
    - with `[defaultEdges]="[]"`, a drag-connect a→b adds one edge to `store.edges()` with id `xy-edge__a-b` (check the system `getEdgeId` format) and the defaults merged, and `(edgesChange)` does **not** fire;
    - a duplicate connect is ignored;
    - a controlled `[edges]` flow adds nothing;
    - click-connect gives the same results;
    - the `(connect)` payload includes the defaults;
    - the flow `(connect)` fires before the handle `(onConnect)` (an order array).
  - `defaultEdgeOptions` set, then cleared to `undefined`, reaches the store.
  - `inject*Middleware`: a component using it registers on creation, unregisters on destroy, two instances don't collide (Symbol keys), and the `{ injector }` form works outside an injection context.
  - Frozen warning:
    - a controlled host without apply: a click-select (or `store.addSelectedNodes`) gives `(error)` `'ng-controlled-frozen'` once after `fixture.detectChanges()`, and a second select gives no second warning;
    - a host that applies: none;
    - `[defaultNodes]`: none;
    - neither bound: none;
    - a dimensions-only changeset doesn't arm the guard.
- [ ] **Step 6: Verify.** Angular vitest (snapshot `t5`, `comm` against `t4` empty), `tsc`, `typecheck`, `lint`, both example builds, codespell, and the e2e connect specs (`e2e/click-connect.spec.ts`, and the connection specs in `tests/playwright/e2e`).
- [ ] **Step 7: Commit** as `feat: connectExtended, inject*ChangeMiddleware and the frozen-flow dev warning`. The body has recipes: uncontrolled connect now adds the edge (remove your own `addEdge` in `(connect)` if you bind `[defaultEdges]`, or you get a duplicate warning and no second edge); the handle `(onConnect)` order; `defaultEdgeOptions` clearing. It also lists the deviation `'ng-controlled-frozen'` and `Ported from packages/react/src/components/Handle/index.tsx:120-134`.

## Task 6 (opus): `NgFlowService` in `useReactFlow`'s shape

**Files:**
- Modify: `services/ng-flow.service.ts`, `types/general.ts` (`NgFlowInstance`), `agent/agent-bridge.service.ts` (temporary flushes only), `services/flow-history.service.ts` (compile only, if needed)
- Specs: `services/ng-flow.service.spec.ts`, and any spec the change-shape and read-after-write fallout hits.

- [ ] **Step 1: Writes go through the queue**, as React `hooks/useReactFlow.ts:71-150, 253-287`:
  - `setNodes(payload: NodeType[] | ((nodes: NodeType[]) => NodeType[])): void { this.store.nodeQueue.push(payload); }`, and the same for `setEdges`.
  - `addNodes(payload: NodeType | NodeType[])` pushes `(ns) => [...ns, ...n]`; `addEdges` the same. The empty-array early return goes: React pushes regardless, and the diff is empty.
  - `updateNode(id, nodeUpdate, options = { replace: false })` is `this.setNodes((prev) => prev.map((node) => node.id === id ? (resolve; options.replace && isNode<NodeType>(next) ? next : { ...node, ...next }) : node))`. The Svelte split goes.
  - `updateNodeData` is React's: `updateNode(id, (node) => { const nextData = typeof u === 'function' ? u(node) : u; return options.replace ? { ...node, data: nextData } : { ...node, data: { ...node.data, ...nextData } }; }, options)`.
  - `updateEdge` / `updateEdgeData` are the same over `setEdges`.
  - `changeParent` is unchanged (it calls `updateNode`).
  - `deleteElements` and the viewport methods stay direct.
  - JSDoc on every write: "Queued: applied (uncontrolled) or emitted (controlled) on the next microtask. `getNodes()` right after still returns the previous nodes, as in React."
- [ ] **Step 2: Copies [UG D1].** `getNodes(ids?)`, `getEdges()` and `toObject()` return shallow copies (`{ ...n }`, `{ ...e }`), as React `useReactFlow.ts:133-165`. `getNode` / `getEdge` stay live. Grep internal callers of `getNodes()` / `getEdges()` in the service and the bridge that rely on identity, and switch them to `this.store.nodes()` / `edges()` or the new internal accessor.
- [ ] **Step 3: Internal accessors** (`@internal`, used by Tasks 7–9):
  - `flushQueues(): void` delegates to the store;
  - `getStoreGraph(): { nodes: NodeType[]; edges: EdgeType[] }` returns the live store arrays, which callers must not mutate.
- [ ] **Step 4: Remove `NgFlowService.batch()` [UG D17].** `store.batch()` stays internal. In the bridge, replace every `flow.batch(() => { … })` with its body (the queue coalesces).
- [ ] **Step 5: `NgFlowInstance`** follows React's `GeneralHelpers` (`packages/react/src/types/instance.ts:24-89`): `setNodes` / `setEdges` take an array or an updater, and `addNodes` / `addEdges` take `NodeType[] | NodeType`.
- [ ] **Step 6: Temporary flushes (interpretation 12)**, each marked `// TEMP(E2a-1 Task 8)` or `// TEMP(E2a-1 Task 9)`:
  - `groupNodes`, `sizeGroupToChildren` and `setNodeCollapsed` call `this.store.flushQueues()` after their queued writes, before any read-back;
  - every bridge handler and `executeOp` branch calls `flow.flushQueues()` after its write and before its `getNode` / `getEdge` read-back, the `apply_changes` rollback, undo and redo.

  These keep today's results in uncontrolled flows until the rewrites.
- [ ] **Step 7: Spec fallout.**
  - Change-shape assertions in the describes `update APIs emit update/data changes`, `update APIs: split changes and { replace }`, `changeParent` and `setNodeGroup` become a single `'replace'` per updated node, with `item` carrying the merged node.
  - The "undefined clears the field" spec still holds: `{ ...node, label: undefined }`.
  - `getByType('position')` tests for `updateNode` move: React emits `replace`, so assert `getByType('replace')[0].item.position`. This is a semantics change; list it.
  - The `batch through service` describe → "synchronous writes coalesce into one changeset" (a migration, not a deletion).
  - Read-after-write spots that Task 2 missed get `await flushed()`.
- [ ] **Step 8: New specs** [UG G1/G2 (d)]:
  - `setNodes([...])` emits nothing synchronously and `getNodes()` is old; after `await flushed()`, one `(nodesChange)` carries the add/replace/remove diff;
  - two `setNodes` in one tick give one changeset;
  - an updater composes with the earlier queued items;
  - `addNodes(n); addNodes(m)` give one changeset with two `add`s whose items are clones;
  - `updateNode('1', { data })` emits one `replace` with `data` merged;
  - `updateNodeData(..., { replace: true })` replaces `data` wholesale;
  - a `setNodes` called from inside a `(nodesChange)` triggered by a flush is not lost;
  - uncontrolled: `store.nodes() === next` after the flush;
  - **the `set-nodes-batching` semantics:** six `updateNode` updater calls in one tick compose (positions moved +20 once each, labels set) in one changeset;
  - `getNodes()` / `toObject()` return copies (`!==`, equal by value);
  - neither bound: `setNodes` emits and stores nothing;
  - `groupNodes` still produces a parented member with no "Parent node … not found" / error-005 warning (spy on `console.warn`).
- [ ] **Step 9: Verify.** Angular vitest (snapshot `t6`; `comm` against `t5` lists only renamed tests, all explained), `tsc`, `typecheck`, `lint`, **both example builds** (`setNodes` signature, `batch` removal) and the examples `ng test`. Then the focused e2e `nodes-data-hooks.spec.ts` and `connection-hooks.spec.ts` (their overrides now round-trip through the host), and codespell.
- [ ] **Step 10: Commit** as `feat(service)!: queue instance writes like React's useReactFlow; updateNode emits replace`. The body has recipes for:
  - queued writes (search `getNodes\(\)|getNode\(` right after a write in the same tick; before/after with `await Promise.resolve()` or reading inside `(nodesChange)`; edge case: neither bound → bind `[defaultNodes]="[]"`);
  - `updateNode*` emitting `replace` (search `getByType\('(position|data|update)'\)` in handlers fed by service writes);
  - `batch()` removed (search `\.batch\(`; just delete the wrapper; TS2339 is the `tsc` error);
  - `getNodes()` returning copies (search code mutating `getNodes()` results or comparing by identity);
  - `Ported from packages/react/src/hooks/useReactFlow.ts:71-287`.

## Task 7 (sonnet): `fitView` queued; `updateNodeInternals` deferred

**Files:** `services/flow-store.service.ts`, `services/ng-flow.service.ts`, `agent/agent-bridge.service.ts` (the fit guard of interpretation 8), plus specs (`ng-flow.service.spec.ts`, `flow-store.service.spec.ts`, `components/controls/controls.component.spec.ts`, `agent/agent-bridge.spec.ts`).

- [ ] **Step 1: `FlowStore.queueFitView(options?: FitViewOptionsBase<NodeType>): Promise<boolean>`** [UG G12 (c)], a port of React `useReactFlow.ts:295-305`:
  ```ts
  const chain = this.fitChains.fitView;
  const resolver = (chain.resolver ??= createFitResolver());
  this.fitViewQueued.set(true);
  this.fitViewOptions.set(options);
  this.nodeQueue.push((nodes) => [...nodes]);
  return resolver.promise;
  ```
  Check that `resolveFitView` → `runFitChain('fitView', …)` reuses `chain.resolver` (it uses `??=`), so the queued promise settles with the drained fit's result.
- [ ] **Step 2: Drain points.** These already exist and stay: `setNodes` (initialised and panZoom set), `updateNodeInternals`, `setPanZoom` (the deliberate deviation) and the queue's no-change rAF branch (Task 1). `NgFlowService.fitView` calls `store.queueFitView`; the immediate `store.fitView` stays internal. The Controls fit button already calls the service.
- [ ] **Step 3: Bridge fit guard (interpretation 8).** In the `fit_view` tool and the `layout_nodes` fit, `await flow.fitView(options)` only when `target !== null`; otherwise use `ended = false`. The results are unchanged.
- [ ] **Step 4: `updateNodeInternals(nodeIds)`** [UG G11 (c)]:
  - collect the elements synchronously with `.xy-flow__node[data-id="${NgFlowService.cssEscapeId(id)}"]`;
  - then `if (updates.size === 0) return;`;
  - then `typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => this.store.updateNodeInternals(updates)) : this.store.updateNodeInternals(updates)`.
- [ ] **Step 5: Specs** [UG G12 (d), G11 (d)]:
  - `addNodes(n); fitView()` waits until n is measured, then resolves `true` (mock panZoom and `updateNodeInternals`);
  - with everything measured, it resolves after one rAF in a controlled flow, and on the flush in an uncontrolled one;
  - three `fitView()` calls in one tick share one promise and run `fitViewport` once, with the last options;
  - before panZoom it resolves once `setPanZoom` runs (deviation);
  - with zero nodes it stays pending (React parity; assert with a `Promise.race` against a resolved sentinel after a flush and a rAF);
  - the Controls button is queued;
  - bridge `fit_view` on a detached or empty flow returns the no-op result without hanging;
  - `updateNodeInternals`: nothing is measured synchronously and `handleBounds` are updated after the frame (fake rAF); handles added in the same tick are picked up; a node id equal to an edge id resolves the node element; a missing element is a no-op.
  - Existing specs that `await service.fitView()` without panZoom: give them a panZoom mock, or assert pending; never just delete the await.
- [ ] **Step 6: Verify.** Angular vitest (snapshot `t7`, `comm` against `t6` empty), `tsc`, `typecheck`, `lint`, both example builds, the focused e2e `viewport.spec.ts` / `measurement-race.spec.ts` (if present under `tests/playwright/e2e`), and codespell.
- [ ] **Step 7: Commit** as `feat(service): queue fitView until nodes are measured; defer updateNodeInternals to the next frame`. The body has a recipe: `await flow.fitView()` on an empty flow now waits for nodes, as React; `updateNodeInternals` is no longer synchronous (read `handleBounds` after a frame). It also lists the deviation and `Ported from packages/react/src/hooks/useReactFlow.ts:295-305, useUpdateNodeInternals.ts:52-67`.

## Task 8 (opus): Helpers become compute-then-write; the `dissolveGroup` guard

**Files:** `services/ng-flow.service.ts`, and the specs (`ng-flow.service.spec.ts` describes `groupNodes`, `sizeGroupToChildren`, `setNodeGroup`, `dissolveGroup`, `collapse writers`, `setNodePositions / applyLayout`).

Each helper computes everything from the current lookup up front and issues **one** queued write (or one emit). It never reads the store back after writing. Remove every `TEMP(E2a-1 Task 8)` flush.

- [ ] **Step 1: `setNodeCollapsed(id, collapsed)`** is `this.updateNode(id, { collapsed } as Partial<NodeType>)`. `toggleNodeCollapsed` reads `getNode(id)` *before* its write.
- [ ] **Step 2: `groupNodes(nodeIds, opts)`.**
  - Keep the existing guard (it throws on an existing group id) and the box math: member absolutes via `getAbsolutePosition`, then `getGroupBounds`.
  - Compute each member's relative position with `absoluteToRelative(member, abs[id], box.position)`, the same parent-absolute the old `setNodePositions({ [groupId]: box.position, ...abs }, absolute)` used.
  - Then one `this.setNodes((prev) => [...prev.map((n) => n.id in rel ? { ...n, parentId: groupId, position: rel[n.id] } : n), groupNode])`. Appending the group is fine: `adoptUserNodes` defers children.
- [ ] **Step 3: `sizeGroupToChildren(groupId, opts)`.** It computes `bounds` and the child absolutes as today, then one `setNodes(prev => prev.map(...))` setting the group's `position` / `width` / `height` and each child's `position = absoluteToRelative(child, childAbs, bounds.position)`.
- [ ] **Step 4: `setNodeGroup`** already delegates to `changeParent` / `updateNode`: one queued write, no read-back. Just remove any temporary flush.
- [ ] **Step 5: `setNodePositions` / `applyLayout`.** No read-back after the write: validation runs against the lookup *before* the write, then `store.emitMoverPositions` (Task 4) or the tween. Confirm there's nothing else.
- [ ] **Step 6: `dissolveGroup(groupId)` (the data-loss guard, interpretation 7).**
  - Factor `deleteElements` into `private async matchDeletion(params, nodes, edges)`, which runs `getElementsToRemove` with the empty-set-skipping hook wrapper, and `private emitDeletion(matchingNodes, matchingEdges, extraNodeChanges = [])`, which does `onEdgesDelete` + `emitEdgeChanges(remove…)`, then `onNodesDelete` + `emitNodeChanges([...extraNodeChanges, ...remove…])`, then `onDelete`. `deleteElements` uses both, and its behaviour is unchanged.
  - `dissolveGroup` captures `children`, `raw` and `next` as today, then builds `reparented = store.nodes().map(n => child ? { ...n, parentId: newParentId, position: next[n.id], …extent rule } : n)`.
  - It awaits `matchDeletion({ nodes: [{ id: groupId }] }, reparented, store.edges())`, so the cascade sees the children already moved out of the group, and `onBeforeDelete` sees just the group and its edges.
  - If the group isn't in the matched set (veto, narrowed, or `deletable: false`), return `[]` and **emit nothing**.
  - Otherwise `emitDeletion(matchedNodes, matchedEdges, children.map(c => replaceChange(reparentedById[c.id])))`, so the reparent and the removal land in one node changeset.
  - A throwing hook propagates; nothing was emitted, so there's nothing to restore.
  - It returns `children.map(c => c.id)` from the captured list, not a read-back. Rewrite the JSDoc.
- [ ] **Step 7: Specs.**
  - Existing helper specs keep their assertions on the final positions and parents, after `await flushed()`.
  - Change-shape assertions become `replace`: one changeset for `groupNodes` / `sizeGroupToChildren`.
  - The `dissolveGroup` veto / restore specs migrate: a veto now emits **no** node changeset (assert the spy call count) and the children are untouched. A throwing hook: nothing emitted, the error propagates.
  - New, **data-loss guard**: in (a) an uncontrolled flow and (b) a controlled host that applies inside its handler, dissolving a group with two children and an edge between them leaves both children alive at their previous absolute positions, removes the group and its connected edges, and keeps the child-to-child edge. In (c), a controlled host that applies asynchronously (`queueMicrotask` inside the handler), the children still survive.
  - New: `groupNodes` in a controlled host that applies produces one changeset containing the group `add` and the member `replace`s.
- [ ] **Step 8: Verify.** Angular vitest (snapshot `t8`; `comm` against `t7` shows only explained renames), `tsc`, `typecheck`, `lint`, both example builds, codespell, and `grep -rn "TEMP(E2a-1 Task 8)" packages/angular/src` (empty).
- [ ] **Step 9: Commit** as `fix(service): group helpers compute then write once; dissolveGroup can no longer delete its children`. The body covers: the changeset shape changes (`replace`); the `dissolveGroup` veto emitting nothing; the hook now running before the reparent.

## Task 9 (opus): Agent bridge — draft, commit once, settle

**Files:**
- Modify: `packages/angular/src/lib/agent/agent-bridge.service.ts`, `agent/tool-schemas.ts` (the `apply_changes` description), `services/ng-flow.service.ts` (`whenSettled`), `packages/angular/AGENT_BRIDGE.md`, `packages/mcp/src/generated/**` (regenerated)
- Create: `agent/graph-draft.ts` (+ `graph-draft.spec.ts`)
- Specs: `agent/agent-bridge.spec.ts`

Remove every `TEMP(E2a-1 Task 9)` flush.

- [ ] **Step 1: `NgFlowService.whenSettled(): Promise<void>`** (`@internal`; `inject(Injector)` in the service):
  - flush the queues;
  - if `store.domNode()` is null (no flow attached), `await Promise.resolve()` and return;
  - otherwise `await new Promise<void>((resolve) => afterNextRender(() => resolve(), { injector: this.injector }))`. Registering a render hook schedules a render in both zoneless and zonal hybrid mode, so this can't hang. A spec proves it with nothing dirty.
- [ ] **Step 2: `GraphDraft`** in `agent/graph-draft.ts`. It is pure, with no Angular:
  - constructed from `flow.getStoreGraph()` (interpretation 1): `nodes = [...g.nodes]`, `edges = [...g.edges]`, plus id indexes;
  - methods:
    - `hasNode` / `getNode` / `hasEdge` / `getEdge`;
    - `addNodes(items)` / `addEdges(items)`;
    - `updateNode(id, patch)` (`{ ...n, ...patch }`, React's merge) and `updateNodeData(id, dataPatch)` (`{ ...n, data: { ...n.data, ...dataPatch } }`);
    - `updateEdge` / `updateEdgeData`;
    - `select({ nodeIds?, edgeIds?, additive })`, which sets `selected` and clears it on the others unless `additive`;
    - `async deleteElements(nodeIds, edgeIds)`, which runs `getElementsToRemove` over the draft with no hook and returns `{ deletedNodeIds, deletedEdgeIds }`;
    - `replaceAll(nodes, edges)`, for `set_nodes` / `set_edges` / undo / redo;
  - `touched: { nodes: Set<string>; edges: Set<string> }` records every id that was added, replaced or removed.
  - `graph-draft.spec.ts` covers each method, and that untouched items keep their identity.
- [ ] **Step 3: Commit and settle helper** in the bridge: `private async commitDraft(flow, draft): Promise<boolean>`:
  - `if (draft.touched.nodes.size) flow.setNodes(draft.nodes); if (draft.touched.edges.size) flow.setEdges(draft.edges);` — no push when untouched, which also avoids the controlled empty `EdgeChangeset`;
  - `await flow.whenSettled()`;
  - return `isApplied(flow.getStoreGraph(), draft)`, which is interpretation 2: removed ids are absent; added or replaced ids are present with every draft key `Object.is`-equal, except `measured`.
  - When it returns false: `reportError(new Error('[angflow] <tool>: the host did not apply the changes (controlled flow without (nodesChange)/(edgesChange) applyTo?)'), { kind: 'dispatch', method })`, and decorate the result (interpretation 4).
- [ ] **Step 4: Tools on the draft** (interpretation 3 lists the exceptions):
  - `add_node`, `add_nodes`, `add_edge`, `add_edges`: `assertNewIds` runs against the draft; return values come from the draft.
  - `update_node`, `update_node_data`, `update_edge`, `update_edge_data`: an unknown id keeps today's top-level behaviour — return `null`, check what the spec pins.
  - `set_nodes`, `set_edges`, `set_group_collapsed`, and `group_nodes` / `set_node_group`. Factor the Task 8 group computation into a pure `planGroupNodes(...)` updater shared by the service and the bridge, or apply `flow.groupNodes`' updater to the draft; choose the smaller diff and keep the service as the single source of the math.
  - `apply_changes`: every op runs on one draft. The delete op uses `draft.deleteElements` (it still bypasses `onBeforeDelete`, and the warning stays). Ops later in the batch see earlier adds through the draft. On failure, **discard the draft**: nothing is committed, there's no snapshot restore and no `(nodesChange)`. On success, commit once.
  - `undo` / `redo` use `draft.replaceAll(snapshot)`, then commit.
  - The service path plus `whenSettled()` plus an expected-result `applied` check covers `delete_elements` (the deleted ids are absent), `dissolve_group` (the group is absent and the members are present), `layout_nodes` (the positions are applied; then the fit, after the settle), and the top-level select tools (selection matches).
- [ ] **Step 5: Snapshots.** The dispatch history snapshot and undo / redo's `current` use `flow.getStoreGraph()` arrays, without cloning. Delete the shallow-clone code and comments (`dispatch`, `apply_changes`, `undo`, `redo`). Keep `cloneParams` in `recordOp`.
- [ ] **Step 6: String labels (§1.9).** `signatureOf` and every payload that carries edges (`flow.state`, `get_edges`, `get_edge`, the edge results) map `label` to `typeof label === 'string' ? label : null`, through one `toAgentEdge` helper.
- [ ] **Step 7: Tool description.** The `apply_changes` description changes from "rolled back (snapshot of nodes/edges restored)" / "in a single reactivity cycle" to the draft wording (for example "runs on a draft and commits once; on any error nothing is committed"). Regenerate the mcp snapshot and run the mcp tests. Change no other description unless it is now false (check the `undo` text at `tool-schemas.ts` near "Restores the snapshot").
- [ ] **Step 8: `AGENT_BRIDGE.md`**, in the same commit:
  - a new section "Controlled vs uncontrolled hosts": a controlled host must apply `(nodesChange)` / `(edgesChange)`, or writes don't land and results carry `applied: false`; uncontrolled hosts bind `[defaultNodes]`;
  - the **ordering note** rewritten from what a spec observes (after settling, `flow.state` may arrive before `flow.history`; state the actual order);
  - the "Transactional batch" rollback semantics: draft, nothing committed on failure, no `flow.state` on rollback;
  - the concurrency note: a call interleaved at a delete-op await is now *overwritten* by the batch's single commit (last writer wins), not rolled back; select ops inside a batch commit as `replace` changes;
  - duplicate ids, checked against the draft;
  - the `applied` field and its shapes;
  - the `fit_view` no-op on a detached or empty flow;
  - the `delete_elements`-inside-`apply_changes` text ("writes via setNodes" → "draft").
- [ ] **Step 9: Specs.**
  - The existing 205 bridge tests stay green and uncontrolled (Task 2 set the fixtures).
  - New suites with TestBed component hosts (`fixture.autoDetectChanges()`, the ResizeObserver stub pattern from `ng-flow.component.spec.ts`) and `(init)` registering the service:
    - **(a) controlled, applies:** `add_node` / `update_node_data` / `apply_changes` (add, update, delete) / `group_nodes` / `undo` all land in the host signal, with no `applied` key.
    - **(b) controlled, doesn't apply:** the same calls resolve (they don't throw), carry `applied: false` in each result shape, and call `onError` once per call.
    - **(c) uncontrolled `[defaultNodes]`:** they land.
  - Plus:
    - an `apply_changes` failure emits **no** `(nodesChange)` and leaves the host array identical;
    - a duplicate id within a batch and across ops is detected on the draft;
    - the delete op inside a batch cascades on the draft;
    - `layout_nodes` fits after the settle;
    - the event order (assert the observed order of `flow.history` and `flow.state`);
    - `whenSettled` with an attached flow and nothing changed resolves within one render;
    - a TemplateRef-like non-string label (cast) is sent as `null` (Part 2 prep).
- [ ] **Step 10: Verify.** Angular vitest (snapshot `t9`, `comm` against `t8` empty, or explained renames), the mcp tests (drift test green after the regeneration), `tsc`, `typecheck`, `lint`, both example builds, the examples `ng test`, `grep -rn "TEMP(E2a-1" packages/angular/src` (empty), and codespell (including `AGENT_BRIDGE.md`).
- [ ] **Step 11: Commit** as `feat(agent)!: bridge tools draft, commit once and settle; report applied:false on controlled hosts`. The body covers: the `applied` shapes; the rollback without a restore; the ordering change; the regenerated mcp snapshot (only the `apply_changes` description; give the reason); the string-only labels.

## Task 10 (sonnet): FlowHistory

**Files:** `services/flow-history.service.ts`, `services/flow-history.service.spec.ts`.

- [ ] **Step 1:** `snapshot()` returns `{ nodes: this.store.nodes(), edges: this.store.edges() }` with no clone; there's no in-place mutation any more. `restore(snap)` is `this.service.setNodes(snap.nodes); this.service.setEdges(snap.edges);`, which is queued and emitting.
- [ ] **Step 2: JSDoc.** Undo and redo are applied asynchronously (queued, on the next microtask), and `canUndo` / `canRedo` flip immediately. In a controlled flow, undo emits changes the host must apply.
- [ ] **Step 3: Specs.**
  - The existing specs keep their assertions after `await flushed()` (Task 2).
  - New:
    - **undo in a controlled host that applies** restores the host's array; at BASE it was silently reverted;
    - undo after moving one of three nodes emits exactly one `replace` change (identity-preserving snapshot);
    - undo in a frozen controlled host emits and changes nothing;
    - `canUndo` flips before the flush.
- [ ] **Step 4: Verify.** Angular vitest (snapshot `t10`), `tsc`, `typecheck`, `lint` and codespell.
- [ ] **Step 5: Commit** as `fix(history): undo/redo go through the queue and work in controlled hosts`.

## Task 11 (sonnet): Perf gate (§1.10)

- [ ] **Step 1:** Build both packages, then drop the cache. Start the two production servers exactly as in Task 0 Step 5, and run `SP=$SP node $SP/perf/perf-drag.mjs after | tee $SP/perf/after.json`. Kill the servers.
- [ ] **Step 2: Gate.** For each target, pass if `after.median <= 1.5 × base.median` **or** `after.median < 16` ms. Report p95 too (informational).
- [ ] **Step 3: If it fails, stop and escalate** to the coordinator, which re-dispatches as opus. The fix is a library optimisation, for example an incremental adopt for position-only diffs (`adoptUserNodes` work proportional to changed nodes), or avoiding a second O(n) pass in `visibleNodes` / `displayEdges` per frame. **Never mutate user nodes again.** Re-measure after the fix, with its own commit and spec.
- [ ] **Step 4: Record** the base, after and ratio per target, the Chromium version, and the flags in `$SP/perf/summary.md`, for Task 13's report. No commit unless Step 3 produced a fix.

## Task 12 (sonnet): Examples, manual Chromium checks, checkpoint

- [ ] **Step 1: Example re-check (§1.11).**
  - Read every example that writes through the service and reads back straight after: `set-nodes-batching`, `update-node`, `kitchen-sink` (`nodes.ts` `duplicate()` reads `getNode` before `addNodes`, which is fine), `floating-tidy`, `layouting`, `save-restore`, `stress`, `agent-bridge`, `agent-chat`, `zoneless`, and the generic-test overrides `connection-updates-node` / `nodes-data-updates-node`.
  - Fix any stale read, for example `getNodes()` in the same tick after a write. Fix it in the example, never in `examples/react|svelte|vue`.
  - `grep -rnE "\.batch\(|triggerNodeChanges|applyDimensionChanges|allowFastPath" examples/angular/src` is empty.
- [ ] **Step 2: Manual Chromium check** (time-box 20 min), with throwaway Playwright scripts in `$SP` (`createRequire('<repo>/tests/playwright/package.json')('@playwright/test')`). Use a development server (`ng serve --port 4212`; the dev build exposes the `ng` global):
  1. **Controlled drag:** on `/stress`, drag node 18 with `page.mouse`. The node moves and its edges follow (the edge path `d` changes).
  2. **Frozen flow warning:** reload `/stress`. Before any interaction run `ng.getComponent(document.querySelector('app-stress-example')).onNodesChange = () => {}`, then click a node. The console shows `ng-controlled-frozen` once, and the node isn't selected.
  3. **Uncontrolled connect:** temporarily edit `examples/angular/src/zoneless/zoneless-app.ts` to bind `[defaultNodes]` / `[defaultEdges]` instead of `[nodes]` / `[edges]`, with no change handlers. Serve zoneless dev (`ng run angular-examples:serve-zoneless --port 4211`), drag-connect two handles, and check that a new edge renders. Then `git checkout -- examples/angular/src/zoneless/zoneless-app.ts`; `git status --short` is clean.
  4. **Agent tool on a controlled host:** on `/agent-bridge`, `await angflow.callTool('add_node', { node: { id: 'm1', position: { x: 0, y: 0 }, data: { label: 'M' } } })` returns the node with no `applied` key, and it renders. Then override the host's `onNodesChange` with a no-op (`ng.getComponent(document.querySelector('app-agent-bridge-example'))`) and call `add_node` again: the result has `applied: false`.

  Kill the servers, and report what you saw.
- [ ] **Step 3: Checkpoint.** Run every item under **Checkpoints**.
- [ ] **Step 4: Commit** any example fixes as `fix(examples): no stale reads after queued writes`. If there are none, there is no commit.

## Task 13 (sonnet): Docs

**Files:** `packages/angular/CHANGELOG.md`, `packages/angular/README.md`, root `README.md`, `docs/reviews/2026-11-24-upstream-sync.md`. `AGENT_BRIDGE.md` was already updated in Task 9; touch it only to fix cross-links.

- [ ] **Step 1: Angular CHANGELOG.**
  - Under the unreleased 0.4.0 heading, after "#### API parity (E1)", add "#### React parity (E2a)" with a "Part 1: store semantics" sub-list. Write it from `git log --format=%B ea7b83df6..HEAD`.
  - **Every breaking item is a recipe** with four labelled bullets: **Search** (an exact symbol or regex), **Before → after** (code), **Edge cases**, **Verify** (the `tsc` error or the test to run). The items:
    1. controlled flows no longer apply changes (the frozen flow, `defaultNodes={[]}` for instance writes, both bound, `nodesInitialized` only updating when `measured` reaches the store);
    2. instance writes are queued, and `updateNode*` emits `replace`;
    3. `applyDimensionChanges` is removed;
    4. `triggerNodeChanges` / `triggerEdgeChanges` are renamed to `emit*`;
    5. `batch()` is removed;
    6. `getNodes()` / `getEdges()` / `toObject()` return copies;
    7. the middleware scope;
    8. uncontrolled connect adds the edge, and the handle `(onConnect)` order;
    9. `fitView` is queued (an empty flow waits);
    10. `updateNodeInternals` is deferred;
    11. the bridge: `applied: false`, rollback and ordering;
    12. `dissolveGroup` changes (one changeset; a veto emits nothing).
  - Template for one item:
    ```md
    - **Controlled flows no longer apply changes internally.**
      - Search: `<ng-flow` elements with `[nodes]=` (or `[edges]=`) whose `(nodesChange)` / `(edgesChange)` handler does not assign `changes.applyTo(...)`.
      - Before → after: `<ng-flow [nodes]="nodes">` → `<ng-flow [nodes]="nodes" (nodesChange)="nodes = $event.applyTo(nodes)">`, or `<ng-flow [defaultNodes]="nodes">`.
      - Edge cases: …
      - Verify: dev mode reports `ng-controlled-frozen` through `(error)` and the console; your drag/select tests pass.
    ```
  - **New:** `injectOnNodesChangeMiddleware` / `injectOnEdgesChangeMiddleware`, `setNodes(updater)`, the dev warning.
  - **Deviations** table (the Part 1 rows of the spec's table).
- [ ] **Step 2: README** (`packages/angular/README.md`):
  - delete "### Controlled mode and `measured`" and the `applyDimensionChanges` snippet;
  - add a "Controlled vs uncontrolled" section: the React table from [CM §3.3], the frozen flow, `[defaultNodes]="[]"`, the dev warning;
  - add queue timing, the read-after-write note and the `inject*Middleware` functions;
  - fix the "angflow applies changes before emitting" sentence in "## Changes": "in uncontrolled mode changes are applied before emitting; in controlled mode nothing is applied".

  In the root `README.md`, add the frozen and `defaultNodes` notes near the controlled snippet. Every snippet must type-check against the new signatures.
- [ ] **Step 3: Report.**
  - In `docs/reviews/2026-11-24-upstream-sync.md`, change the roadmap row E to "E1 ✓, E2a-1 ✓; E2a-2, E2b, E3 pending".
  - Add an "### E2a-1 — results" section: the commit SHAs; the test totals (base → final per package, and the per-file count delta with the deleted and renamed tests); the e2e verdict; the mcp snapshot regeneration and its reason; the **perf table** (target, base median, after median, ratio, p95, gate result, Chromium flags); the deviations as executed; the manual-check notes.
- [ ] **Step 4: Verify.** Codespell is clean on the changed docs, and the never-edit check passes.
- [ ] **Step 5: Commit** as `docs: E2a-1 changelog recipes, README and report`.

## Checkpoints

**After Task 12, and the final checkpoint after Task 13.** Copy the D3 script: `cp $SP/d3-final.sh $SP/e2a1-final.sh`, then edit the copy:
- replace every `1284ea381` with `ea7b83df6`;
- change `L=$SP/d3-final` to `L=$SP/e2a1-final`;
- **delete the `module vs upstream` step**;
- replace the `old-name grep` step with `grep -rnE "triggerNodeChanges|triggerEdgeChanges|allowFastPath|applyDimensionChanges|(flow|service|svc)\.batch\(|TEMP\(E2a-1" packages/angular/src packages/mcp/src examples/angular/src README.md packages/angular/README.md packages/angular/AGENT_BRIDGE.md | head` (expect no output);
- relabel the `mcp snapshot unchanged` step as `mcp snapshot (expected CHANGED: apply_changes description, Task 9)`.

Run `bash $SP/e2a1-final.sh`. Expected:
- [ ] build ok; test green (system 187, angular = base + new − deleted, mcp 65+); `tsc`, `typecheck` and `lint` ok.
- [ ] Both example builds ok; examples `ng test` green; the generic-test drift is in sync.
- [ ] mcp snapshot CHANGED, and only `apply_changes` (plus any description Task 9 justified) differs: `git diff ea7b83df6 -- packages/mcp/src/generated`.
- [ ] never-edit ok; codespell ok; the old-name grep is empty; versions are `0.2.0` / `0.4.0` / `0.1.0`; CR count 0; the lockfile is untouched; trailers are checked.
- [ ] Verdict: `known failures: 0 entries`, `NOT MATCHED: 0`, `WRONG FILE: 0`, `STALE: 0`, `chromium failures: 0`, `verdict: OK`.

**Final only:**
- [ ] The perf gate passed and is recorded in the report (Task 11).
- [ ] The manual Chromium checks are recorded (Task 12).
- [ ] The test-name diff `base` → final lists only the allowed deletions (interpretation 9), each named in a commit body.
- [ ] Every commit in `ea7b83df6..HEAD` has exactly `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and the `Claude-Session` line.
- [ ] Nothing is published. Push to `origin main` only after the final review passes and the user approves. Then watch CI with `gh run list --repo shisu89/angflow --branch main --limit 1` and `gh run watch --repo shisu89/angflow <id>`.

## Final review (opus)

The reviewer gets the diff `ea7b83df6..HEAD`, the spec (Part 1), the research notes and this plan, and checks:

- [ ] **Constraints.**
  - The never-edit check passes; there's no `NgZone`; the CR count is 0; the trailers are exact; the lockfile is untouched.
  - The `Ported from` lines are present on Tasks 1, 4, 5, 6 and 7.
  - `src/lib/testing/**` is excluded from the lib build (`ls packages/angular/dist/esm/lib/testing` fails).
- [ ] **React fidelity.**
  - `emitNodeChanges` / `emitEdgeChanges` equal React `store/index.ts:268-309`.
  - `runNodeQueue` / `runEdgeQueue` equal BatchProvider `:28-92`, except the two listed deviations (the swap, and edge middleware on the controlled edge queue).
  - `getElementsDiffChanges` equals `utils/changes.ts:18-64`.
  - `updateNode` / `updateNodeData` / `updateEdge*` / `addNodes` / `setNodes` / `fitView` equal `useReactFlow.ts`.
  - `connectExtended` equals `Handle/index.tsx:120-134`, in the same order.
  - Middleware is read in exactly two node places and one edge place: `grep -n "ChangeMiddleware.values" packages/angular/src/lib`.
- [ ] **No user-node mutation.** `grep -nE "userNode\.(position|dragging)\s*=" packages/angular/src/lib` is empty. A deep-frozen controlled seed survives drag, select, resize, tween, `setNodePositions` and every helper (a spec exists).
- [ ] **Behaviour.**
  - The frozen flow, the applying host and uncontrolled flows each have specs.
  - The dev warning fires once and only when controlled.
  - `reset()` clears the flags.
  - The `dissolveGroup` children survive in all three host modes.
  - Bridge: no snapshot restore; the draft comes from raw arrays (interpretation 1); `applied` uses shallow key equality (interpretation 2); `whenSettled` can't hang (spec); no `TEMP(E2a-1` remains.
  - FlowHistory undo works in a controlled host.
  - `fitView` on an empty or detached flow doesn't hang any bridge call.
- [ ] **Specs migrated, not weakened.**
  - The `base` → final test-name diff lists only the allowed deletions.
  - `git diff ea7b83df6 -- '*.spec.ts' | grep -E '^\+.*(\.skip|\.todo|\.only|x(it|describe)\(|expect\.anything|toBeDefined\(\))'` is empty or explained.
  - Sample 20 migrated tests: each still asserts the same outcome, or a stronger one.
- [ ] **Perf.** The numbers are in the report and the gate passed, with no user-node mutation reintroduced to get there.
- [ ] **Docs.**
  - Every Part 1 breaking change has a four-part recipe in the CHANGELOG.
  - The README "measured" section is gone, and the snippets type-check.
  - `AGENT_BRIDGE.md` covers controlled hosts, ordering, rollback, concurrency, duplicate ids and `applied`.
  - The mcp snapshot diff is only the justified description text.
