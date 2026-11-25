/** Thin application service. Construction is inert; all outside capabilities are parameter ports. */
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import { openBudgetLedger } from '../../kernel/policy/index.js';
import { project } from './project.js';
import { commit, event, idFor, putObject } from './journal.js';
import { notExecutedReceipt } from './receipts.js';
import { stepSession } from './dispatch.js';
import { pauseSession, resumeSession, cancelSession } from './controls.js';
import { evaluateSession } from './evaluation.js';
import { checkSessionPins, observeSession, receiveReceipt, seedSnapshot } from './operations.js';
import type { RuntimeState, SessionPorts, SessionSeed, SessionService, StoreResult, ReconcileReport } from './types.js';

export function createSessionService(ports: SessionPorts): SessionService {
  const seeds = new Map<string, SessionSeed>();
  function seedOf(sessionId: string): StoreResult<SessionSeed> {
    const seed = seeds.get(sessionId);
    if (seed === undefined) return storeFail('EFK_SCHEMA_INVALID', 'session has no registered seed', [sessionId]);
    return storeOk(seed);
  }
  function read(sessionId: string): StoreResult<RuntimeState> {
    const seed = seedOf(sessionId);
    if (!seed.ok) return seed;
    const exported = ports.store.exportSession(sessionId);
    if (!exported.ok) return exported;
    const pinned = checkSessionPins(ports, exported.value, seed.value, sessionId);
    if (!pinned.ok) return pinned;
    return project(exported.value, seed.value);
  }
  function receive(sessionId: string, input: unknown) {
    const seed = seedOf(sessionId);
    if (!seed.ok) return seed;
    return receiveReceipt(ports, seed.value, input);
  }
  async function reconcile(sessionId: string): Promise<StoreResult<ReconcileReport>> {
    const readState = read(sessionId);
    if (!readState.ok) return readState;
    const targetIds = readState.value.unknownEffectIds;
    const response = await ports.host.reconcile({ sessionId, targetIds });
    if (!response.ok) return response;
    const resolved: string[] = [], notExecuted: string[] = [];
    for (const outcome of response.value) {
      // Real host reconciliation boundary: an unrelated verdict cannot settle another effect.
      if (!targetIds.includes(outcome.effectId)) return storeFail('EFK_ARTIFACT_BINDING_MISMATCH', 'reconcile returned an unrequested effect', [outcome.effectId]);
      if (outcome.verdict === 'unknown') continue;
      if (outcome.error !== null) return { ok: false, error: outcome.error };
      if (outcome.verdict === 'resolved' && (outcome.receipt === null || outcome.receipt.effectId !== outcome.effectId || outcome.receipt.status === 'unknown')) {
        return storeFail('EFK_EFFECT_UNKNOWN', 'resolved reconciliation has no matching actual receipt', [outcome.effectId]);
      }
      const effect = readState.value.effects[outcome.effectId];
      const receipt = outcome.verdict === 'not-executed'
        ? notExecutedReceipt(ports, effect, 'host-reconcile-not-executed') : outcome.receipt!;
      const applied = receive(sessionId, receipt);
      if (!applied.ok) return applied;
      if (applied.value.disposition !== 'archived') (outcome.verdict === 'not-executed' ? notExecuted : resolved).push(outcome.effectId);
    }
    const current = read(sessionId);
    if (!current.ok) return current;
    return storeOk({ sessionId, resolved, notExecuted, unknown: current.value.unknownEffectIds });
  }
  return {
    create(request) {
      const budget = openBudgetLedger(request.policy, request.reservePerRequest);
      if (!budget.ok) return budget;
      if (request.graphRef.graphId !== request.graph.graphId || request.graphRef.revision !== request.graph.revision
        || request.graphRef.digest !== ports.digest.digest(canonical(request.graph.spec))) {
        return storeFail('EFK_SOURCE_PIN_DRIFT', 'graph seed does not match its pinned reference');
      }
      const created = ports.store.createSession(request);
      if (!created.ok) return created;
      seeds.set(request.sessionId, request);
      const state = read(request.sessionId);
      if (!state.ok) return state;
      if (state.value.events.length === 0) {
        const ref = putObject(ports, state.value, idFor(ports, 'graph', request.graphRef), 'GraphSpec', request.graph.spec, null);
        if (!ref.ok) return ref;
        const commandId = idFor(ports, 'create', request.sessionId);
        const seedRef = putObject(ports, state.value, idFor(ports, 'seed', request.sessionId), 'SessionSeed', seedSnapshot(request), null);
        if (!seedRef.ok) return seedRef;
        const accepted = commit(ports, state.value, { commandId, expectedRevision: 0 },
          { events: [event(state.value, commandId, 'graph', 'graph.accepted', { objectRef: ref.value }),
            event(state.value, commandId, 'seed', 'budget.changed', { objectRef: seedRef.value })], effects: [], receipts: [] });
        if (!accepted.ok) return accepted;
      }
      return created;
    },
    open(seed) {
      seeds.set(seed.sessionId, seed);
      return read(seed.sessionId);
    },
    read, receive, reconcile,
    async step(sessionId) {
      const seed = seedOf(sessionId);
      if (!seed.ok) return seed;
      return stepSession(ports, seed.value);
    },
    pause(sessionId, request) {
      const state = read(sessionId);
      if (!state.ok) return state;
      return pauseSession(ports, state.value, request);
    },
    resume(sessionId, request) {
      const state = read(sessionId), seed = seedOf(sessionId);
      if (!state.ok) return state;
      if (!seed.ok) return seed;
      return resumeSession(ports, seed.value, state.value, request);
    },
    async cancel(sessionId, request) {
      const state = read(sessionId), seed = seedOf(sessionId);
      if (!state.ok) return state;
      if (!seed.ok) return seed;
      return cancelSession(ports, seed.value, state.value, request);
    },
    async evaluate(sessionId, effectId) {
      const state = read(sessionId), seed = seedOf(sessionId);
      if (!state.ok) return state;
      if (!seed.ok) return seed;
      return evaluateSession(ports, seed.value, state.value, effectId);
    },
    async observe(sessionId) {
      const seed = seedOf(sessionId);
      if (!seed.ok) return seed;
      return observeSession(ports, seed.value);
    },
    close: sessionId => ports.store.exportSession(sessionId),
  };
}
