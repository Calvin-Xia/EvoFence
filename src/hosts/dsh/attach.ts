/** Session attach/retry: a native agent either becomes a bound EvoFence session or stays shielded. */
import { decode, fail } from '../../protocol/index.js';
import { err, type HostResult } from '../../runtime/host-port/index.js';
import { createSessionService } from '../../runtime/session/index.js';
import { restrictAdminControls } from './controls.js';
import { agentRegistered, emitObservation, stopEvolution, unexpected } from './health.js';
import { identity } from './mapping.js';
import { createDshHost } from './port.js';
import { restoreSessionState } from './recovery.js';
import type { DshComposition, DshSession, DshStatus, NativeAgent, NativeContext } from './types.js';

/** State and views the attach lifecycle needs from the binding that owns the session table. */
export interface SessionRegistry {
  readonly sessions: Map<string, DshSession>;
  readonly attachErrors: Map<string, ReturnType<typeof fail>>;
  readonly attachSources: Map<string, string>;
  readonly attachRetries: Map<string, number>;
  readonly declined: Set<string>;
  readonly agentCleanups: Map<string, () => void>;
  current(agent: NativeAgent): DshSession | undefined;
  status(id: string): HostResult<DshStatus>;
  shield(agent: NativeAgent): void;
  isDisposed(): boolean;
  /** Flush binding-level faults (for example a failed projection registration) to a bound session. */
  onAttached(session: DshSession): void;
}

/** An attach that fails after the session reached the table must leave no half-bound session. */
function rejectAttach(registry: SessionRegistry, agent: NativeAgent, error: ReturnType<typeof fail>): HostResult<DshStatus> {
  registry.sessions.delete(agent.id);
  registry.attachErrors.set(agent.id, error);
  return err(error);
}

function attachFresh(ctx: NativeContext, composition: DshComposition, registry: SessionRegistry,
  agent: NativeAgent, source: string): HostResult<DshStatus> {
  let s: DshSession | undefined;
  try {
    const request = composition.sessionFor(agent);
    if (request === null) {
      registry.declined.add(agent.id);
      return err(fail('EFK_HOST_SESSION_MISMATCH', 'native session was not delegated to EvoFence', [agent.id]));
    }
    // Native identity is an external boundary. The L2 binding may carry hostSessionId=null;
    // keep its immutable bytes and establish the mapping here, never rewrite the receipt.
    const valid = decode('Id', agent.id);
    if (!valid.ok) return valid;
    if (request.sessionId !== agent.id || agent.session.id !== agent.id || !agentRegistered(ctx, agent)) {
      return err(fail('EFK_HOST_SESSION_MISMATCH', 'kernel seed must identify this exact live native session', [agent.id]));
    }
    let owned!: DshSession;
    const host = createDshHost(ctx, composition, () => owned);
    const runtime = createSessionService({ ...composition.ports, host });
    owned = { agent, request, host, runtime, boardLinks: new Map(), receipts: new Map(),
      usages: new Map(), dispatched: new Map(), fault: null, pauseError: null, disposed: false,
      running: null, contextText: [], busy: false, continueQueued: false };
    s = owned;
    const opened = source === 'resume' ? runtime.open(request) : runtime.create(request);
    if (!opened.ok) return rejectAttach(registry, agent, opened.error);
    registry.sessions.set(agent.id, s);
    if (source === 'resume') {
      const state = runtime.read(request.sessionId);
      if (!state.ok) return rejectAttach(registry, agent, state.error);
      const restored = restoreSessionState(composition, s, state.value);
      if (!restored.ok) { stopEvolution(s, composition, restored.error); return rejectAttach(registry, agent, restored.error); }
      if (state.value.dispatchMode === 'active') {
        const paused = runtime.pause(request.sessionId, { commandId: identity(composition, 'dsh-reopen', [agent.id, state.value.revision]),
          expectedRevision: state.value.revision, reason: 'native-reopen-needs-readmission' });
        if (!paused.ok) { stopEvolution(s, composition, paused.error); return rejectAttach(registry, agent, paused.error); }
      }
    }
    registry.agentCleanups.get(agent.id)?.();
    const unrestrict = restrictAdminControls(agent);
    if (unrestrict !== null) registry.agentCleanups.set(agent.id, unrestrict);
    emitObservation(s, composition, { type: `agent/${source}`, hostSessionId: agent.id, seq: null, callId: null, isError: null });
    return registry.status(agent.id);
  } catch {
    if (s !== undefined) registry.sessions.delete(agent.id);
    const error = s === undefined ? fail('EFK_EFFECT_UNKNOWN', 'DSH session setup failed; ordinary session remains available', [agent.id])
      : unexpected(s, composition, 'attach');
    registry.attachErrors.set(agent.id, error);
    return err(error);
  }
}

export function attachAgent(ctx: NativeContext, composition: DshComposition, registry: SessionRegistry,
  agent: NativeAgent, source: string): HostResult<DshStatus> {
  if (registry.isDisposed()) return err(fail('EFK_HOST_SESSION_MISMATCH', 'Cordis binding was uninstalled'));
  const prior = registry.current(agent);
  if (prior !== undefined) return registry.status(agent.id);
  const attached = attachFresh(ctx, composition, registry, agent, source);
  if (attached.ok) {
    registry.attachErrors.delete(agent.id);
    registry.attachSources.delete(agent.id);
    registry.attachRetries.delete(agent.id);
    registry.declined.delete(agent.id);
    const session = registry.sessions.get(agent.id);
    if (session !== undefined) registry.onAttached(session);
    return attached;
  }
  if (!registry.declined.has(agent.id)) registry.attachSources.set(agent.id, source);
  registry.shield(agent);
  if (typeof ctx.logger?.warn === 'function') {
    ctx.logger.warn(`[evofence] session ${agent.id} is not bound (${attached.error.code}): ${attached.error.message}`);
  }
  return attached;
}

/**
 * A transient attach failure leaves the session ungoverned. Retry when the native agent goes idle,
 * at most three times, and only when the composition still offers a seed: a session it declines
 * outright is never retried.
 */
export function retryAgent(ctx: NativeContext, composition: DshComposition, registry: SessionRegistry,
  agent: NativeAgent): void {
  const source = registry.attachSources.get(agent.id);
  if (source === undefined || registry.isDisposed()) return;
  if ((registry.attachRetries.get(agent.id) ?? 0) >= 3) return;
  if (composition.sessionFor(agent) === null) return;
  registry.attachRetries.set(agent.id, (registry.attachRetries.get(agent.id) ?? 0) + 1);
  attachAgent(ctx, composition, registry, agent, source);
}
