# EvoFence native session binding for DeepSeek Harness

This integration binds the existing DSH agent/session to the EvoFence session service. It reuses the host model, instructions, ToolRuntime and transcript. Kernel policy, reservations, claims and independent evaluation remain in the injected runtime ports.

The user selected version decision A: follow the locally exercised DSH **0.2.0-rc.2**. Both `engines.dsh` and the `@deepseek-ai/dsh-*` peer dependencies (`@deepseek-ai/dsh-agent`, `@deepseek-ai/dsh-session-projection`, `@deepseek-ai/dsh-tools`, alongside `@deepseek-ai/cordis`) align with that runtime, while `engines.node` matches root `>=22.13.0`. The former **0.1.7-rc.1** pin and read-only ledger tools are historical behavior; their Profile installation evidence does not establish compatibility of this native binding.

## Composition

Build the repository with `npm run build`. The plugin entrypoint (`index.js`) imports `'evofence/hosts/dsh'` (with a checkout fallback to `../../dist/hosts/dsh/index.js` when loaded directly from the source tree without `node_modules/evofence`). The retained `evofence@0.5.1` dependency remains pinned to the root package version.

The Cordis plugin exports `evofence-cordis-runtime`, injects `['tools', 'agents', 'sessionProjections']`, and treats `evofenceRuntime` as an **optional** service (`ctx.get('evofenceRuntime')` / `ctx.evofenceRuntime`):

- When `evofenceRuntime` is supplied, it is validated against the `DshComposition` contract in [types.ts](../../src/hosts/dsh/types.ts) (including exact host `version`, `helpers`, `ports`, `sessionFor`, `allowTool`, and `onObservation`).
- When `evofenceRuntime` is absent, `apply(ctx)` falls back to `createDefaultDshComposition()` — an in-memory composition with zero `better-sqlite3` dependency whose default `sessionFor` returns `null` so non-delegated host sessions continue unaffected without blocking activation.

`DshComposition` fields in [types.ts](../../src/hosts/dsh/types.ts):

- Exact host `version`, native message/tool/schema helpers and the existing session-service ports, excluding `host`.
- `sessionFor(agent)`: an explicit kernel seed with `sessionId === agent.id === agent.session.id`; return `null` for sessions not delegated to EvoFence. Supply the same seed when reopening the journal.
- `allowTool(effect, execution)`: the kernel request permission input, composed with the host's existing tool policies and enforced monotonically via `ctx.tools.guard` when available.
- `usageSource` and `onObservation`: explicit usage provenance and metadata-only observation delivery.
- `maxPreSteps` / `allowMultiStepToolLoop`: optional bound for multi-step tool-calling turns (defaults to `1`, where implicit extra loop steps are rejected).

The entry performs no backend or credential discovery and launches no CLI subprocess. `cordis.patch.yml` declares `id: evofence-cordis-runtime` and `name: '@local/evofence-deepseek-harness'` to match `index.js`. `evofence/hosts/dsh` also exports `createDshDelegationBinding` and `createDefaultDshComposition`.

## Native operations

| Tool | Behavior |
| --- | --- |
| `evofence_status` | This caller's kernel state, binding health and unknown-effect/usage issue identifiers. |
| `evofence_continue` | Queue one admitted round on the same native agent after its current turn and any active operation settle. |
| `evofence_pause` | Pause evolution dispatch while ordinary native work remains available (restricted from model schemas via `ctx.tools.restrict`). |
| `evofence_resume` | Explicit manifest re-admission and epoch advance; does not replay unknown actions (restricted from model schemas via `ctx.tools.restrict`). |
| `evofence_reconcile` | Resolve confirmed receipts and preserve unknown outcomes (restricted from model schemas via `ctx.tools.restrict`). |
| `evofence_evaluate` | Invoke the registered independent task evaluator (restricted from model schemas via `ctx.tools.restrict`). Tool completion alone cannot pass a task. |

ToolRuntime supplies the exact live caller. Native session creation/resume, pre-step, monotonic tool guard (`ctx.tools.guard`), tool policy/result and transcript events feed the binding. The `evofenceNative` session projection and transcript reconstruction preserve receipts, usage rows, idempotency keys, and projected `boardLinks` across native `resume`. The native board is read-only here: an owner must map to an existing kernel claim; this binding never creates or acquires native board ownership.

## Failure, recovery and usage

Hook loss, callback/runtime errors and plugin teardown refuse further evolution and attempt a journal pause. An earlier host `tools/pre-execute` denial without tool dispatch does not trigger a false hook-coverage fault. A pause-store failure remains visible as `pauseError` while local refusal stays armed. The plugin removes its own registrations; it does not cancel or dispose ordinary host work. Native reopen uses the same session id and requires explicit re-admission. Unknown actions remain unknown across reopen and reconciliation.

Invocation identity uses the durable native settlement sequence. Token counters preserve the host's disjoint uncached/cache-read/cache-write/output semantics; missing counters and absent USD/invoice values remain `null`. Duplicate invocation rows are checked, and the runtime retains reservations when cost is unknown. By default (`maxPreSteps = 1`), a kernel model effect admits one native pre-step and implicit extra loop steps are rejected; callers may configure `maxPreSteps` or `allowMultiStepToolLoop` for bounded tool turns. SDK/provider retries within that step are not a proven budget bound; multiple observed invocations beyond `maxPreSteps` degrade the binding without being collapsed into one reservation.

This integration implements `host.agent`, `host.tool` (with cancellable `AbortSignal`), scoped native cancellation, and exports `createDshDelegationBinding` for `host.delegate`. Cancellation does not establish long-running tool, parent/child or provider billing guarantees. Restart reconciliation does not infer an external side effect from a transcript.

## Evidence scripts (local generation, not shipped)

From the repository root:

```sh
node integrations/deepseek-harness/evidence/revalidate-native.mjs
node integrations/deepseek-harness/evidence/negative-controls.mjs
node integrations/deepseek-harness/evidence/verify-lane.mjs
```

The scripts write their output under `.evofence/out/dsh-evidence/` — **not** into this integration
directory. The JSON copies kept under `evidence/` are historical snapshots: they are gitignored, and
their recorded `sourceSha256` values no longer match the current working tree, so treat them as a
record of an earlier run rather than as evidence you can reproduce from this checkout. Re-running a
script refreshes local output; it does not update those copies.

The first script re-executes the existing native probe. The second temporarily mutates two owned source files, requires red tests, restores their exact bytes and requires green tests. The third records every required gate and two consecutive lane test runs.

The evidence uses real Cordis, AgentLoop, ToolRuntime, projections and native resume, with synthetic LLM and memory persistence fixtures. Provider-live, native disk/crash and installed Profile compatibility remain unverified. See [L3-DSH-REPORT.md](L3-DSH-REPORT.md) for checkpoint evidence, the version decision, all 13 retained unknowns and integration diff scope.
