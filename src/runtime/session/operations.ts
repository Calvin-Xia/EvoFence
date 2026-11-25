/** Standalone session read, receive, and host-observation operations without service closures. */
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import type { ReceiptOutcome, StoreResult } from '../../kernel/store/index.js';
import type { HostObservation } from '../host-port/index.js';
import { commit, event, idFor, putObject } from './journal.js';
import { project } from './project.js';
import { planReceipt } from './receipts.js';
import type { RuntimeState, SessionPorts, SessionSeed } from './types.js';

export function seedSnapshot(seed: SessionSeed): unknown {
  return {
    graphRef: seed.graphRef,
    policy: seed.policy,
    reservePerRequest: seed.reservePerRequest,
    operations: seed.operations,
    grants: seed.grants,
  };
}

export function checkSessionPins(
  ports: Pick<SessionPorts, 'digest'>,
  exported: { readonly events: readonly { readonly type: string; readonly payload: { readonly objectRef: { readonly digest: string } | null } }[] },
  seed: SessionSeed,
  sessionId: string,
): StoreResult<void> {
  const graphPin = exported.events.find(e => e.type === 'graph.accepted');
  const seedPin = exported.events.find(e => e.type === 'budget.changed');
  if ((graphPin !== undefined && graphPin.payload.objectRef!.digest !== ports.digest.digest(canonical(seed.graph.spec)))
    || (seedPin !== undefined && seedPin.payload.objectRef!.digest !== ports.digest.digest(canonical(seedSnapshot(seed))))) {
    return storeFail('EFK_SOURCE_PIN_DRIFT', 'session seed differs from its committed graph/policy/operation snapshot', [sessionId]);
  }
  return storeOk(undefined);
}

export function readSession(ports: Pick<SessionPorts, 'store' | 'digest'>, seed: SessionSeed): StoreResult<RuntimeState> {
  const exported = ports.store.exportSession(seed.sessionId);
  if (!exported.ok) return exported;
  const pinned = checkSessionPins(ports, exported.value, seed, seed.sessionId);
  if (!pinned.ok) return pinned;
  return project(exported.value, seed);
}

export function receiveReceipt(ports: SessionPorts, seed: SessionSeed, input: unknown): StoreResult<ReceiptOutcome> {
  const state = readSession(ports, seed);
  if (!state.ok) return state;
  const batch = planReceipt(ports, seed, state.value, input, ports.clock.now());
  if (!batch.ok) return batch;
  if (batch.value.disposition === 'duplicate') {
    return storeOk({
      disposition: 'duplicate',
      revision: state.value.revision,
      effectId: batch.value.receipt.effectId,
      receiptId: batch.value.receipt.receiptId,
    });
  }
  let baseSequence = -1;
  if (state.value.lastSequence !== null) baseSequence = state.value.lastSequence;
  // The same reducer owns metering judgement before commit and during replay. Incomplete usage
  // retains its reservation; conflicting evidence cannot advance the attempt/outbox. Actual
  // overspend is committed and exposed rather than hidden by refusing its measurement.
  const preview = project({
    sessionId: seed.sessionId,
    epoch: state.value.epoch,
    protocol: state.value.protocol,
    revision: state.value.revision + 1,
    effects: Object.values(state.value.effects),
    receipts: [...Object.values(state.value.receipts), ...batch.value.receipts],
    events: [
      ...state.value.events,
      ...batch.value.events.map((e, i) => ({
        ...e,
        revision: state.value.revision + 1,
        sequence: baseSequence + 1 + i,
      })),
    ],
  }, seed);
  if (!preview.ok) return preview;
  const conflict = preview.value.usageIssues.slice(state.value.usageIssues.length)
    .find(e => e.code !== 'EFK_USAGE_INCOMPLETE' && e.code !== 'EFK_BUDGET_EXHAUSTED');
  if (conflict !== undefined) return { ok: false, error: conflict };
  const committed = commit(ports, state.value, {
    commandId: batch.value.events[0].causedBy,
    expectedRevision: state.value.revision,
  }, batch.value);
  if (!committed.ok) return committed;
  return storeOk({
    disposition: batch.value.disposition,
    revision: committed.value.revision,
    effectId: batch.value.receipt.effectId,
    receiptId: batch.value.receipt.receiptId,
  });
}

export async function observeSession(ports: SessionPorts, seed: SessionSeed): Promise<StoreResult<HostObservation>> {
  const state = readSession(ports, seed);
  if (!state.ok) return state;
  const observed = await ports.host.observe(seed.sessionId);
  if (!observed.ok) return observed;
  const commandId = idFor(ports, 'observe', [seed.sessionId, state.value.revision]);
  const ref = putObject(ports, state.value, commandId, 'HostObservation', observed.value, null,
    { actorId: 'host', kind: 'host-adapter', identityRef: null });
  if (!ref.ok) return ref;
  const committed = commit(ports, state.value, { commandId, expectedRevision: state.value.revision },
    { events: [event(state.value, commandId, 'observed', 'host.observed', { objectRef: ref.value })], effects: [], receipts: [] });
  if (!committed.ok) return committed;
  return observed;
}
