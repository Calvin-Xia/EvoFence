/** Cordis registrations and the application-service binding are owned by this plugin scope. */
import { fail } from '../../protocol/index.js';
import { canonical } from '../../kernel/store/index.js';
import { err, ok, type ArtifactRef, type HostResult } from '../../runtime/host-port/index.js';
import { attachAgent, retryAgent, type SessionRegistry } from './attach.js';
import { CONTROL_TOOLS, registerControls, restrictControlTools } from './controls.js';
import { agentRegistered, emitObservation, healthy, stopEvolution, unexpected } from './health.js';
import { identity, nativeBoard } from './mapping.js';
import { registerNativeProjection } from './projection.js';
import { saveRecoverySnapshot } from './recovery.js';
import type { DshBinding, DshComposition, DshSession, DshStatus, NativeAgent, NativeContext, NativeExecution } from './types.js';
import { DSH_HOST_RANGE, isSupportedDshVersion } from './version.js';

export function createDshBinding(ctx: NativeContext, composition: DshComposition): DshBinding {
  if (composition === null || typeof composition !== 'object') {
    throw new Error('DSH binding requires a valid DshComposition');
  }
  if (!isSupportedDshVersion(composition.version)) {
    throw new Error(`DSH binding requires ${DSH_HOST_RANGE}`);
  }
  if (typeof ctx?.on !== 'function' || typeof ctx.effect !== 'function'
    || typeof ctx.agents?.get !== 'function' || typeof ctx.agents.list !== 'function'
    || typeof ctx.tools?.guard !== 'function' || typeof ctx.tools.register !== 'function' || typeof ctx.tools.execute !== 'function'
    || typeof ctx.sessionProjections?.register !== 'function') {
    throw new Error('DSH binding requires native agents, guarded tools and session projections; the host API does not match this bundle');
  }
  if (typeof composition.sessionFor !== 'function' || typeof composition.allowTool !== 'function'
    || typeof composition.onObservation !== 'function' || typeof composition.helpers?.message !== 'function'
    || typeof composition.helpers.defineTool !== 'function' || composition.ports == null) {
    throw new Error('DSH binding requires a valid DshComposition');
  }
  const sessions = new Map<string, DshSession>();
  const attachErrors = new Map<string, ReturnType<typeof fail>>();
  /** Why an unattached agent failed, so an idle retry can repeat the same open/create intent. */
  const attachSources = new Map<string, string>();
  const attachRetries = new Map<string, number>();
  /** Sessions the composition declined outright; they are never retried. */
  const declined = new Set<string>();
  const jobs = new Map<string, Promise<HostResult<unknown>>>();  const activeOps = new Map<string, Promise<HostResult<unknown>>>();
  const agentCleanups = new Map<string, () => void>();
  const disposers: (() => void)[] = [];
  let disposed = false;

  function session(id: string): HostResult<DshSession> {
    const found = sessions.get(id);
    if (found === undefined) return err(attachErrors.get(id) ?? fail('EFK_HOST_SESSION_MISMATCH', 'native session has no EvoFence binding', [id]));
    return ok(found);
  }
  function current(agent: NativeAgent): DshSession | undefined {
    const found = sessions.get(agent.id);
    return found?.agent === agent ? found : undefined;
  }
  function isCurrent(s: DshSession): boolean {
    return !disposed && current(s.agent) === s && agentRegistered(ctx, s.agent) && !s.disposed;
  }
  function toolSignature(exec: Readonly<NativeExecution>): string {
    return canonical([exec.agent?.id, exec.callId, exec.name, exec.arguments]);
  }
  function guardTool(s: DshSession, exec: Readonly<NativeExecution>): string | undefined {
    if (!isCurrent(s) || !healthy(s).ok) return 'EvoFence execution is unconfirmed';
    const running = s.running!;
    if (!running.toolChecks.has(exec.callId)) {
      unexpected(s, composition, 'tool-policy-hook');
      return 'EvoFence tool policy hook did not run';
    }
    try {
      const approved = running.toolApprovals.get(exec);
      if (approved !== undefined && approved === toolSignature(exec)) return undefined;
    } catch { unexpected(s, composition, 'tool-policy-hook'); }
    return 'EvoFence did not authorize this tool execution';
  }
  function status(id: string): HostResult<DshStatus> {
    const found = session(id);
    if (!found.ok) return found;
    const s = found.value, read = s.runtime.read(s.request.sessionId);
    if (!read.ok) return read;
    const health = healthy(s);
    return ok({ hostSessionId: s.agent.id, sessionId: read.value.sessionId,
      health: s.disposed ? 'disposed' : health.ok ? 'active' : 'degraded', error: s.fault, pauseError: s.pauseError,
      revision: read.value.revision, epoch: read.value.epoch, dispatchMode: read.value.dispatchMode,
      nodeStates: read.value.nodeStates, unknownEffectIds: read.value.unknownEffectIds,
      usageIssues: read.value.usageIssues.map(issue => issue.code) });
  }
  function shield(agent: NativeAgent): void {
    // A session this binding does not own must not advertise a control surface it cannot serve.
    // This is a host restriction, not a conditional registration: a registration predicate would
    // also refuse the ordinary native direct-dispatch path outside a model step.
    if (agentCleanups.has(agent.id)) return;
    const unhide = restrictControlTools(agent, CONTROL_TOOLS);
    if (unhide !== null) agentCleanups.set(agent.id, unhide);
  }
  const firstBoundSession = (): DshSession | undefined => [...sessions.values()].find(session => !session.disposed);
  const projection = registerNativeProjection(ctx, composition, firstBoundSession);
  const registry: SessionRegistry = {
    sessions, attachErrors, attachSources, attachRetries, declined, agentCleanups,
    current, status, shield, isDisposed: () => disposed, onAttached: session => projection.flush(session),
  };
  function attach(agent: NativeAgent, source: string): HostResult<DshStatus> {
    return attachAgent(ctx, composition, registry, agent, source);
  }
  function retryAttach(agent: NativeAgent): void {
    retryAgent(ctx, composition, registry, agent);
  }
  async function operation(id: string, work: (s: DshSession) => Promise<HostResult<unknown>>): Promise<HostResult<unknown>> {
    const found = session(id);
    if (!found.ok) return found;
    const s = found.value, health = healthy(s);
    if (!health.ok) return health;
    if (!isCurrent(s)) return err(fail('EFK_HOST_SESSION_MISMATCH', 'native agent was replaced', [id]));
    if (s.busy) return err(fail('EFK_REVISION_CONFLICT', 'another EvoFence operation owns this native session', [id]));
    s.busy = true;
    let run!: Promise<HostResult<unknown>>;
    run = (async () => {
      try {
        const result = await work(s);
        if (!result.ok) stopEvolution(s, composition, result.error);
        return result;
      } catch { return err(unexpected(s, composition, 'runtime-operation')); }
      finally {
        s.busy = false;
        if (activeOps.get(id) === run) activeOps.delete(id);
      }
    })();
    activeOps.set(id, run);
    return run;
  }
  const binding: DshBinding = {
    attach, session, status,
    step: id => operation(id, async s => {
      if (s.agent.status !== 'idle') return err(fail('EFK_REVISION_CONFLICT', 'ordinary native work is still running', [id]));
      return s.runtime.step(s.request.sessionId);
    }),
    pause(id, reason) {
      const found = session(id);
      if (!found.ok) return found;
      const s = found.value, state = s.runtime.read(s.request.sessionId);
      if (!state.ok) return state;
      return s.runtime.pause(s.request.sessionId, { commandId: identity(composition, 'dsh-user-pause', [id, state.value.revision, reason]),
        expectedRevision: state.value.revision, reason });
    },
    resume(id, manifestRef) {
      const found = session(id);
      if (!found.ok) return found;
      const s = found.value, health = healthy(s);
      if (!health.ok) return health;
      const state = s.runtime.read(s.request.sessionId);
      if (!state.ok) return state;
      return s.runtime.resume(s.request.sessionId, { commandId: identity(composition, 'dsh-user-resume', [id, state.value.revision]),
        expectedRevision: state.value.revision, epoch: state.value.epoch + 1, manifestRef });
    },
    evaluate: (id, effectId) => operation(id, s => s.runtime.evaluate(s.request.sessionId, effectId)),
    observe: id => operation(id, s => s.runtime.observe(s.request.sessionId)),
    reconcile: id => operation(id, s => s.runtime.reconcile(s.request.sessionId)),
    continue(id) {
      const found = session(id);
      if (!found.ok) return found;
      const s = found.value, health = healthy(s);
      if (!health.ok) return health;
      if (!isCurrent(s)) return err(fail('EFK_HOST_SESSION_MISMATCH', 'native agent was replaced', [id]));
      if (s.continueQueued) return err(fail('EFK_REVISION_CONFLICT', 'EvoFence continuation already queued', [id]));
      s.continueQueued = true;
      // A native tool returns before its current turn can become idle. Queue once, wait for idle and any
      // enclosing operation to commit, then reuse that same agent; never deadlock inside the tool body.
      const job = (async () => {
        let result: HostResult<unknown>;
        try {
          await s.agent.whenIdle();
          if (!isCurrent(s)) {
            result = err(fail('EFK_HOST_SESSION_MISMATCH', 'queued continuation lost its native agent', [id]));
          } else {
            const inflight = activeOps.get(id);
            if (inflight !== undefined) await inflight;
            result = isCurrent(s)
              ? await binding.step(id)
              : err(fail('EFK_HOST_SESSION_MISMATCH', 'queued continuation lost its native agent', [id]));
          }
        } catch {
          result = err(unexpected(s, composition, 'continue-idle'));
        } finally {
          s.continueQueued = false;
        }
        // The tool answered "queued" before this ran; report how the queued round actually settled.
        if (!s.disposed) {
          emitObservation(s, composition, { type: 'continue/settled', hostSessionId: id, seq: null, callId: null, isError: !result.ok });
        }
        return result;
      })();
      jobs.set(id, job);
      return ok(undefined);
    },
    async settle(id) {
      const job = jobs.get(id);
      if (job === undefined) return err(fail('EFK_EFFECT_UNKNOWN', 'no queued continuation', [id]));
      try { return await job; }
      finally { if (jobs.get(id) === job) jobs.delete(id); }
    },
    projectBoard(id, link) {
      const found = session(id);
      if (!found.ok) return found;
      const s = found.value;
      const prior = s.boardLinks.get(link.taskId);
      const undo = () => { if (prior === undefined) s.boardLinks.delete(link.taskId); else s.boardLinks.set(link.taskId, prior); };
      s.boardLinks.set(link.taskId, link);
      const board = nativeBoard(s);
      if (!board.ok) { undo(); stopEvolution(s, composition, board.error); return board; }
      const saved = saveRecoverySnapshot(composition, s);
      if (!saved.ok) { undo(); stopEvolution(s, composition, saved.error); }
      return saved;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const s of sessions.values()) {
        stopEvolution(s, composition, fail('EFK_ACTIVATION_UNCONFIRMED', 'Cordis binding uninstalled; no unconfirmed promotion', [s.agent.id]));
        s.disposed = true;
      }
      for (const cleanup of agentCleanups.values()) cleanup();
      agentCleanups.clear();
      jobs.clear();
      activeOps.clear();
      for (const remove of disposers.reverse()) remove();
    },
  };
  disposers.push(ctx.on('agent/created', async ({ agent, source }) => { binding.attach(agent, source); }));
  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    attachSources.delete(agent.id);
    attachRetries.delete(agent.id);
    attachErrors.delete(agent.id);
    declined.delete(agent.id);
    const s = current(agent);
    if (s === undefined) return;
    stopEvolution(s, composition, fail('EFK_HOST_SESSION_MISMATCH', 'native agent disposed; explicit resume required', [agent.id]));
    s.disposed = true;
    agentCleanups.get(agent.id)?.();
    agentCleanups.delete(agent.id);
  }));
  disposers.push(ctx.on('agent/status', ({ agent, status: nativeStatus }) => {
    const s = current(agent);
    if (s !== undefined) {
      emitObservation(s, composition, { type: `status/${nativeStatus}`, hostSessionId: agent.id, seq: null, callId: null, isError: null });
      return;
    }
    if (nativeStatus === 'idle') retryAttach(agent);
  }));
  disposers.push(ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    const s = current(agent);
    if (s === undefined || s.running === null || decision.kind !== 'enter') return decision;
    s.running.preSteps++;
    if (s.running.preSteps > 1) { unexpected(s, composition, 'unreserved-continuation'); return { kind: 'reject' }; }
    if (!isCurrent(s) || !healthy(s).ok) return { kind: 'reject' };
    if (s.contextText.length === 0) return decision;
    try {
      const injected = s.contextText.map(composition.helpers.message);
      s.contextText = [];
      return { ...decision, messages: [...decision.messages, ...injected] };
    } catch { unexpected(s, composition, 'context-hook'); return { kind: 'reject' }; }
  }));
  disposers.push(ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next();
    const s = current(agent);
    const running = s?.running;
    if (!s || !running || running.effect.kind !== 'host.agent') return config;
    if (!isCurrent(s) || !healthy(s).ok || running.requests !== 0 || running.preSteps !== 1
      || config.maxTokens === undefined || !Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1
      || config.maxTokens > s.request.policy.maxOutputTokens) {
      unexpected(s, composition, 'unreserved-model-request');
      // The native loop checks its abort signal after the request waterfall and before streaming.
      agent.cancel({ kind: 'user' }, { keepInbox: true });
      throw new Error('EvoFence did not authorize this model request');
    }
    running.requests++;
    return config;
  }));
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    const s = exec.agent === undefined ? undefined : current(exec.agent);
    if (s === undefined || s.running === null) return next();
    const running = s.running;
    running.toolChecks.add(exec.callId);
    if (!isCurrent(s) || !healthy(s).ok) return { kind: 'deny', reason: 'EvoFence execution is unconfirmed' };
    try {
      const signature = toolSignature(exec);
      const allowed = await composition.allowTool(running.effect, exec);
      if (!allowed.ok) return { kind: 'deny', reason: allowed.error.code };
      if (s.running !== running || !isCurrent(s) || signature !== toolSignature(exec)) {
        return { kind: 'deny', reason: 'EvoFence tool execution changed during approval' };
      }
      running.toolApprovals.set(exec, signature);
      return next();
    } catch { unexpected(s, composition, 'tool-policy-hook'); return { kind: 'deny', reason: 'EvoFence tool policy failed' }; }
  }));
  disposers.push(ctx.tools.guard(exec => {
    const s = exec.agent === undefined ? undefined : current(exec.agent);
    return s === undefined || s.running === null ? undefined : guardTool(s, exec);
  }));
  // The registry already ran `tools.guard` before this waterfall. Repeat the check because this
  // hook sees the final dispatch execution: if the arguments were replaced after approval, the
  // signature no longer matches and the approval is consumed. That is the only job of the second
  // check; it is not a second policy decision.
  disposers.push(ctx.on('tools/execute', (exec, next) => {
    const s = exec.agent === undefined ? undefined : current(exec.agent);
    if (s !== undefined && s.running !== null) {
      const denial = guardTool(s, exec);
      if (denial !== undefined) return Promise.reject(new Error(denial));
      s.running.toolApprovals.delete(exec);
      s.running.toolDispatched.add(exec.callId);
    }
    return next();
  }));
  disposers.push(ctx.on('tools/result', (exec, result) => {
    const s = exec.agent === undefined ? undefined : current(exec.agent);
    if (s === undefined) return;
    s.running?.toolResults.add(exec.callId);
    if (result.isError) s.running?.toolErrorResults.add(exec.callId);
    emitObservation(s, composition, { type: 'tools/result', hostSessionId: s.agent.id, seq: null, callId: exec.callId, isError: result.isError });
  }));
  disposers.push(ctx.on('session/event', (nativeSession, event) => {
    const s = sessions.get(nativeSession.id);
    if (s === undefined || s.agent.session !== nativeSession) return;
    s.running?.eventSeqs.add(event.seq);
    emitObservation(s, composition, { type: event.type, hostSessionId: s.agent.id, seq: event.seq, callId: null, isError: null });
  }));
  disposers.push(projection.dispose);
  disposers.push(...registerControls(ctx, composition.helpers, binding));
  ctx.effect(() => () => binding.dispose(), 'evofence native session binding');
  for (const agent of ctx.agents.list()) binding.attach(agent, 'existing');
  return binding;
}
