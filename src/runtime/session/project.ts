/** Journal-only reducer. It reads no clock/port and executes no effect. */
import { normalizeUsage, openBudgetLedger, releaseUnspent, reserve, settle, usageIdentity } from '../../kernel/policy/index.js';
import { asInstant, fail } from '../../protocol/index.js';
import { claimFor, emptyFairness, type FairnessState } from '../../kernel/scheduler/index.js';
import { emptyReplayState, intendedIds, projectOutbox, reconcileIds, replay, storeOk } from '../../kernel/store/index.js';
import type { ExportedSession, StoreResult } from '../../kernel/store/index.js';
import type { Binding, Effect, Event, RuntimeState, SessionSeed } from './types.js';
import type { NodeState } from '../../kernel/graph/index.js';

function index<T>(items: readonly T[], id: (item: T) => string): Record<string, T> {
  return Object.fromEntries([...items].sort((a, b) => id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0).map(item => [id(item), item]));
}
export function initialState(session: Omit<ExportedSession, 'requests'>, seed: SessionSeed): StoreResult<RuntimeState> {
  const budget = openBudgetLedger(seed.policy, seed.reservePerRequest);
  if (!budget.ok) return budget;
  const first = session.events[0];
  const epoch = first === undefined ? session.epoch : first.type === 'session.epoch-changed' ? first.epoch - 1 : first.epoch;
  return storeOk({
    ...emptyReplayState(session.sessionId, epoch), protocol: session.protocol, cancellation: 'none', evolution: 'enabled',
    attempts: {}, effects: index(session.effects, e => e.effectId), receipts: index(session.receipts, r => r.receiptId),
    resourceModes: Object.fromEntries(seed.graph.spec.resourcePolicy.map(r => [r.resourceId, r.mode])),
    events: [], outbox: { entries: [], archivedReceiptIds: [] }, budget: budget.value, usageIssues: [],
    appliedInvocations: [], invocationEffects: {},
    scheduler: { revision: 0, claims: [], leases: { grants: [], nextFencingToken: 1 }, fairness: emptyFairness() },
    intents: [], unknownEffectIds: [], staleEffectIds: [], archivedReceiptIds: [],
  });
}
/** Same initial state and event => byte-identical projection and intentions (DoD 1). */
export function reduce(state: RuntimeState, event: Event): StoreResult<RuntimeState> {
  const replayed = replay([event], state);
  if (!replayed.ok) return replayed;
  const events = [...state.events, event];
  const outbox = projectOutbox(events, new Map(Object.entries(state.effects)), new Map(Object.entries(state.receipts)));
  if (!outbox.ok) return outbox;
  let budget = state.budget;
  const usageIssues = [...state.usageIssues];
  const invocations = new Set(state.appliedInvocations);
  const invocationEffects = { ...state.invocationEffects };
  const attempts = { ...state.attempts };
  const previousFairness = state.scheduler.fairness ?? emptyFairness();
  const deferStreak: Record<string, number> = { ...previousFairness.deferStreak };
  const dispatches: Record<string, number> = { ...previousFairness.dispatches };
  const evolution: RuntimeState['evolution'] =
    event.type === 'host.observed' && event.payload.changedIds.includes('evolution:disabled')
      ? 'disabled'
      : state.evolution;
  if (event.type === 'node.transition') {
    const binding = event.payload.binding as Binding;
    attempts[binding.nodeId] = Math.max(attempts[binding.nodeId] ?? 0, binding.attemptOrdinal);
    if (event.payload.after === 'succeeded' || event.payload.after === 'failed' || event.payload.after === 'cancelled') {
      delete deferStreak[binding.nodeId];
    }
  }
  if (event.type === 'effect.intended') {
    const intendedBinding = event.payload.binding as Binding;
    const alreadyIntendedInRevision = state.events.some(e => e.revision === event.revision && e.type === 'effect.intended');
    if (!alreadyIntendedInRevision) {
      for (const entry of state.nodeStates) {
        if (entry.nodeId !== intendedBinding.nodeId && (entry.state === 'pending' || entry.state === 'ready')) {
          deferStreak[entry.nodeId] = (deferStreak[entry.nodeId] ?? 0) + 1;
        }
      }
    }
    dispatches[intendedBinding.nodeId] = (dispatches[intendedBinding.nodeId] ?? 0) + 1;
    deferStreak[intendedBinding.nodeId] = 0;
    const effect = state.effects[event.payload.effectId as string];
    if (effect.reservationRef !== null) {
      const next = reserve(budget, { requestId: effect.reservationRef, role: 'worker', parentRequestId: null });
      if (next.error !== null) return { ok: false, error: next.error };
      budget = next.ledger;
    }
  }
  if (event.type === 'receipt.applied') {
    const receipt = state.receipts[event.payload.objectRef!.id];
    const effect = state.effects[receipt.effectId];
    // Evidence gate: not-executed proves unspent; cancellation alone does not.
    if (receipt.status === 'not-executed' && effect.reservationRef !== null) {
      const next = releaseUnspent(budget, { requestId: effect.reservationRef, confirmedUnspentMicros: budget.reservePerRequest });
      budget = next.ledger;
      if (next.error !== null) usageIssues.push(next.error);
    }
    // Policy settles by request identity. Repeated webhook/invocation never adds another charge;
    // incomplete telemetry can subsequently be completed, and conflicts remain explicit.
    const invocation = receipt.hostInvocationId;
    const invocationConflict = invocation !== null && invocationEffects[invocation] !== undefined && invocationEffects[invocation] !== receipt.effectId;
    if (invocationConflict) usageIssues.push(fail('EFK_USAGE_CONFLICT', 'host invocation was already associated with another effect', [invocation!]));
    else if (invocation !== null) invocationEffects[invocation] = receipt.effectId;
    for (const row of receipt.usage) {
      // Actual invocation identity, rather than callback count, owns consumption. A callback
      // cannot settle some other effect's reservation by changing requestId.
      if (invocationConflict || invocation === null || row.requestId !== effect.reservationRef) {
        usageIssues.push(fail('EFK_USAGE_CONFLICT', 'usage cannot be associated with this reserved invocation', [row.requestId]));
        continue;
      }
      const normalized = normalizeUsage(row);
      if (!normalized.ok) { usageIssues.push(normalized.error); continue; }
      const next = settle(budget, { ...normalized.value, digest: usageIdentity(row) });
      budget = next.ledger;
      if (next.error !== null) usageIssues.push(next.error);
      else if (receipt.hostInvocationId !== null) invocations.add(receipt.hostInvocationId);
    }
  }
  const intents: Effect[] = [];
  const staleEffectIds: string[] = [];
  for (const id of intendedIds(outbox.value)) {
    const effect = state.effects[id];
    if (effect.binding.epoch === replayed.value.epoch) intents.push(effect);
    else staleEffectIds.push(id);
  }
  const committedIds = new Set(outbox.value.entries.map(e => e.effectId));
  const unresolved = new Set(outbox.value.entries.filter(e => e.state !== 'resolved').map(e => e.effectId));
  const executionEffects = Object.values(state.effects).filter(e => committedIds.has(e.effectId) && (e.reservationRef !== null || e.leases.length > 0));
  const allLeases = executionEffects.flatMap(e => e.leases);
  const active = executionEffects.filter(e => unresolved.has(e.effectId));
  const fairness: FairnessState = { deferStreak, dispatches };
  const scheduler = {
    revision: replayed.value.revision,
    claims: active.map(e => claimFor(e.binding, asInstant(e.deadline), e.leases.length === 0 ? asInstant(e.deadline) : undefined)),
    leases: {
      grants: active.flatMap(e => e.leases.map(lease => ({ ...lease, expiresAt: asInstant(lease.expiresAt), mode: state.resourceModes[lease.resourceId] }))),
      nextFencingToken: Math.max(0, ...allLeases.map(l => l.fencingToken)) + 1,
    },
    fairness,
  };
  const unconfirmed = outbox.value.entries.some(e => e.state === 'unknown' && state.effects[e.effectId].kind === 'host.cancel');
  const cancellation = replayed.value.dispatchMode === 'cancelled' ? 'confirmed'
    : replayed.value.dispatchMode === 'cancelling' ? unconfirmed ? 'unconfirmed' : 'requested' : 'none';
  return storeOk({ ...state, ...replayed.value, events, outbox: outbox.value, budget, attempts,
    usageIssues, invocationEffects, appliedInvocations: [...invocations].sort(), intents, staleEffectIds, scheduler, cancellation, evolution,
    unknownEffectIds: reconcileIds(outbox.value), archivedReceiptIds: outbox.value.archivedReceiptIds });
}
export function project(session: Omit<ExportedSession, 'requests'>, seed: SessionSeed): StoreResult<RuntimeState> {
  let state = initialState(session, seed);
  if (!state.ok) return state;
  for (const event of session.events) {
    state = reduce(state.value, event);
    if (!state.ok) return state;
  }
  return state;
}
export function currentAttemptOf(state: RuntimeState, nodeId: string): number { return state.attempts[nodeId] ?? 1; }
export function nodeStateOf(state: RuntimeState, nodeId: string, attempt: number): NodeState | null {
  return state.nodeStates.find(e => e.nodeId === nodeId && e.attemptOrdinal === attempt)?.state ?? null;
}
export function bindingFor(state: RuntimeState, seed: SessionSeed, nodeId: string, attempt = currentAttemptOf(state, nodeId)): Binding {
  const op = seed.operations[nodeId];
  const argRef = op?.payload.argumentsRef as { readonly binding?: { readonly baseDigest?: unknown } | null } | null | undefined;
  const argDigest = typeof argRef?.binding?.baseDigest === 'string' ? argRef.binding.baseDigest : null;
  const grantRef = seed.grants.find(g => g.scope.workspaceRef !== null)?.scope.workspaceRef;
  const grantDigest = grantRef !== undefined && grantRef !== null && typeof grantRef.digest === 'string' ? grantRef.digest : null;
  const workspaceDigest = argDigest !== null ? argDigest : grantDigest;
  return { sessionId: state.sessionId, hostSessionId: null, graph: seed.graphRef, nodeId,
    attemptId: `node${seed.graph.spec.nodes.findIndex(n => n.nodeId === nodeId)}:a${attempt}:e${state.epoch}`,
    attemptOrdinal: attempt, epoch: state.epoch, baseDigest: workspaceDigest };
}
