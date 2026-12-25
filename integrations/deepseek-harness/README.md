# EvoFence native session binding for DeepSeek Harness

This integration binds an existing DSH agent/session to the EvoFence session service. It reuses the host model, instructions, ToolRuntime and transcript. Kernel policy, reservations, claims and independent evaluation remain in the injected runtime ports.

The bundle accepts DSH **`>=0.2.2-rc.5`**. Run the DSH host with Node **24.9.0 or newer**. DSH reads `engines.dsh` from the package manifest and refuses an older host before it imports plugin code, including later prereleases in that comparison. The bundle uses the services injected by Cordis, so its npm manifest needs no DSH SDK peers. Activation also checks for the agents, guarded tool execution and session projection services.

## Requirements

- A profile service named `evofenceRuntime` provides the `DshComposition`: helpers, ports, session seeds, tool policy and observation callback. Nothing in DSH supplies it. The plugin declares it as a **required injection**, so without a provider the bundle row exists but applies nothing — no hooks, no tools, no restrictions.
- A provider is not included here. Its design — seed construction, budget mapping, subagent scope and acceptance checks — is [docs/dsh-provider-design.md](../../docs/dsh-provider-design.md).
- The governed native agent must expose a bounded `maxTokens` that fits the session output budget. EvoFence refuses dispatch rather than substituting a limit for the user's model options.
- Subagents are not governed: the binding attaches one native agent session, so a governed turn that spawns a DSH subagent leaves the child's model requests and tool calls outside this journal.
- Install from the linked checkout (see Composition). The package is private and scoped `@local`, so the registry path is not the supported route.

## Composition

Run `npm run build` from the repository root, then link `./integrations/deepseek-harness` into the DSH Profile. The linked entrypoint uses the checkout's `dist/hosts/dsh/index.js` so it loads the host adapter built from the same sources as the bundle.

The retained `evofence@0.5.1` dependency matches the root manifest. Use the linked checkout for this adapter revision.

The Cordis plugin is the `evofence-cordis-runtime` entry: it exports that plugin `name`, injects `['tools', 'agents', 'sessionProjections', 'evofenceRuntime']`, and requires `evofenceRuntime` as an **injected** service. Cordis applies a plugin only after every injected service exists, so load order is the host's job: a provider bundle that loads after this one activates the binding at that moment, and a profile with no provider never applies it.

- The supplied `evofenceRuntime` must report a Running host `version` inside the bundle range. The service supplies the helpers, ports, session seeds, tool policy and observation callback in `DshComposition`. [Composition contract](../../src/hosts/dsh/types.ts)
- `createDefaultDshComposition()` remains the in-memory base (zero `better-sqlite3` dependency, zero credentials) for tests and for a provider that wants to extend it; its default `sessionFor` returns `null`, so a provider that does not override it governs nothing. It is no longer an activation fallback.

`DshComposition` fields in [types.ts](../../src/hosts/dsh/types.ts):

- Running host `version`, native message/tool/schema helpers and the existing session-service ports, excluding `host`.
- `sessionFor(agent)`: an explicit kernel seed with `sessionId === agent.id === agent.session.id`; return `null` for sessions not delegated to EvoFence. Supply the same seed when reopening the journal.
- `allowTool(effect, execution)` supplies the kernel's tool permission. `ctx.tools.guard` checks the exact execution after native policies run.
- `usageSource` and `onObservation`: explicit usage provenance and metadata-only observation delivery.

The entry performs no backend or credential discovery and launches no CLI subprocess. `cordis.patch.yml` declares `id: evofence-cordis-runtime` and `name: '@local/evofence-deepseek-harness'` to match `index.js`. `evofence/hosts/dsh` also exports `createDefaultDshComposition`.

## Tool surface

Six tools exist. Registrations stay unconditional so a native direct dispatch outside a model step can still execute them; visibility is scoped per Agent instead. A session this binding does not own restricts all six, and a governed one restricts the admin four, so an unbound session never sees them in its schema.

| Tool | Availability | Behavior |
| --- | --- | --- |
| `evofence_status` | bound, model-visible | This caller's kernel state, binding health and unknown-effect/usage issue identifiers. |
| `evofence_continue` | bound, model-visible | Queue one admitted round on the same native agent after its current turn and any active operation settle. |
| `evofence_pause` | bound, withheld from this agent's view | Pause evolution dispatch while ordinary native work remains available (`ctx.tools.restrict` denies it to this Agent; a host call from another scope can still invoke it). |
| `evofence_resume` | bound, withheld from this agent's view | Explicit manifest re-admission and epoch advance; does not replay unknown actions. |
| `evofence_reconcile` | bound, withheld from this agent's view | Resolve confirmed receipts and preserve unknown outcomes. |
| `evofence_evaluate` | bound, withheld from this agent's view | Invoke the registered independent task evaluator. Tool completion alone cannot pass a task. |

ToolRuntime supplies the exact live caller. A `host.tool` effect uses one native batch entry and requires a result with the same call ID. Native reopen reconstructs host state from the kernel journal, native transcript and session metadata. Use the SQLite event store or provide a durable `EventStore.sessionMetadata` implementation to retain board mappings and host receipts across processes. An owner on the native task board must map to an existing kernel claim.

## Failure, recovery and usage

Hook loss, callback/runtime errors and plugin teardown refuse further evolution and attempt a journal pause. An earlier host `tools/pre-execute` denial without tool dispatch does not trigger a false hook-coverage fault. A pause-store failure remains visible as `pauseError` while local refusal stays armed. The plugin removes its own registrations; it does not cancel or dispose ordinary host work. Native reopen uses the same session id and requires explicit re-admission. Unknown actions remain unknown across reopen and reconciliation.

Invocation identity uses the durable native settlement sequence. Token counters preserve uncached input, cache reads, cache writes and output. For usage, missing counters and absent USD/invoice values remain `null`. The runtime retains reservations when cost is unknown. Each model effect admits one native request, so implicit extra loop steps are rejected. The session binding also denies DSH loop retries before the provider runs. The provider's own transport retry behavior is outside DSH's request hook.

The binding supports `host.agent`, `host.tool` and scoped native cancellation on both tested SDKs. DSH routes team delegation through its Subagent service. EvoFence does not govern those children.

## Native verification

Point `EVOFENCE_DSH_PACKAGE_ROOT` at the installed `@deepseek-ai/dsh` package directory. The session suite exercises the required native interfaces on that SDK.

```sh
npm run build
node --test test/l3-dsh-session.test.js test/dsh-adaptation-fixes.test.js
node scripts/probes/dsh-native-probe.mjs
```

The native session tests load the plugin with a supplied runtime. The separate offline probe exercises host services and writes diagnostics under `.evofence/out/probes/dsh/`. Check `offline-trace.json` for the observed version, three checkpoints and limitations. Both use a synthetic model and memory persistence. The native session suite skips when the SDK is absent.

[Version matrix](VERSION-MATRIX.md) covers the tested `0.3.0-rc.4` and `0.2.2-rc.5` packages. The older `0.2.0-rc.2` evidence scripts for fault injection and lane acceptance are historical. No paid live model request has been recorded.
