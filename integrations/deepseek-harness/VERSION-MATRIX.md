# DSH host version matrix

Which DSH version each artifact under [evidence/](evidence) describes, and what is still unverified. The bundle floor is `engines.dsh >=0.2.2-rc.5` in [package.json](package.json); DSH evaluates that range in `dsh-app-boot` before it imports plugin code, so an older host refuses the bundle instead of loading it.

| Artifact | Host | Kind | Status |
| --- | --- | --- | --- |
| `evidence/native-revalidation/VERSION-PIN.json` | `0.2.0-rc.2` | native install pin | historical |
| `evidence/native-revalidation/HOST-MANIFEST.json` | `0.2.0-rc.2` | capability draft over the pin above | historical |
| `evidence/native-revalidation/offline-trace.json` | `0.2.0-rc.2` | fixture trace, no provider call | historical |
| `evidence/native-revalidation/live-trace.json` | — | paid live request | `status: not-run`, `paidRequests: 0` |
| `evidence/version-decision.json` | `0.2.0-rc.2` | declared/observed equality check | historical |
| `evidence/gates.json` | `0.2.0-rc.2` | 22-case session suite output | historical |
| this table, 2026-11-25 | `0.2.2-rc.5` | 21-case native fixture run, no provider call | earlier desktop fixture |
| Native session tests and offline probe | `0.2.2-rc.5` and `0.3.0-rc.4` | npm packages, Node 24.24.0 on Windows x64 | 21/21 each, three probe checkpoints each |

The `0.2.0-rc.2` artifacts were recorded while the bundle still declared `0.2.0-rc.2`; `version-decision.json` carries the hash of that older manifest and does not describe the current one. `evidence/` is git-ignored except for its probe scripts, so those files exist only in a working copy that generated them.

## Native SDK verification on 2026-12-25

The shared test loader resolves the selected host’s native tool registry and session data/store services on 0.3. The 0.2.2 package uses the native executor and session service. The Cordis bundle continues to consume the injected tools, agents and projections. Both versions exposed only status and continue to the delegated model. Unloading the plugin removed its controls and projection while preserving host tools.

The offline probe checks task revisions, live root identity, child message receipt and native session resume. It rejects a missing event on both SDKs. The 0.3 path reconstructs the projection from a validated full log. Only the older path exercises projection checkpoint restore and incompatible version rejection. Neither proves crash recovery or subagent governance.

An isolated 0.3.0-rc.4 web profile with the local bundle in its package list emitted `evofence-cordis-runtime` in `--dump-config`. This checks profile composition only. A provider must inject `evofenceRuntime` for activation.

## Native fixture run at 0.2.2-rc.5 (2026-11-25)

`test/l3-dsh-session.test.js` passed 21/21 against the installed desktop host (`@deepseek-ai/dsh` 0.2.2-rc.5), using the real Cordis context, AgentLoop, ToolRuntime, session projections and in-memory persistence with a synthetic LLM. The desktop packages live inside `app.asar`, so the run used the installation's own Electron binary as Node:

```sh
EVOFENCE_DSH_PACKAGE_ROOT=<install>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh \
ELECTRON_RUN_AS_NODE=1 <install>/<electron> --test test/l3-dsh-session.test.js
```

This is a fixture trace: it makes no provider request, reads no credential and mutates no budget. It is stronger than the `0.2.0-rc.2` rows because it exercises the interfaces the current bundle actually calls, and weaker than a live trace because the model is synthetic.

## Contract review at 0.2.2-rc.5 (static, 2026-11-25)

Read-only inspection of the installed build (`cordis`, `dsh-scope`, `dsh-agent`, `dsh-agent-loop`, `dsh-tools`, `dsh-session-projection`, `dsh-app-boot`) confirmed that the interfaces this adapter uses still exist with the expected shapes:

- `tools`, `agents` and `sessionProjections` are provided services; `ctx.get(name)` returns `undefined` for an absent service instead of throwing.
- Agent-subject dispatch fuses the subject into the payload (`agentEvents`), so the `agent/request` listener receives `agent` even though the emitter does not pass it.
- `tools.register(definition, { when })` exists, but `tools.executable()` refuses a conditional registration outside a model step's admitted set. The adapter therefore scopes tool visibility with `tools.restrict` per Agent instead of `when`, so a direct native dispatch while the loop is idle keeps working.
- `tools.guard` and `tools.restrict` keep their signatures; `restrict` requires an `agent.ctx` scope and rejects unknown tool names.
- `sessionProjections.register` returns a callable disposer that is also thenable, and the definition fields this adapter supplies (`stateSchema`, `stateVersion`, `wire.viewSchema`, `wire.view`) are the ones the service reads.
- `PreToolDecision`, `PreStepDecision` and `ToolExecution` match the returns and fields used by the hooks.
- `engines.dsh` is enforced by `dsh-app-boot`; the CLI requires Node `>=24.9.0`, matching the bundle.

## Unverified

- Activation and teardown inside a real profile with the GUI attached.
- A governed turn against a live provider (no paid request has been recorded at any version).
- The projection-failure path: a rejected `sessionProjections.register` is logged by the projection service, while the binding keeps running.
- The bounded-`maxTokens` gate on a real DSH agent: DSH treats `AgentOptions.maxTokens` as optional, and EvoFence refuses dispatch with `EFK_BUDGET_NOT_AUTHORIZED` when it is absent rather than substituting a limit.
