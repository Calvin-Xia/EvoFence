/** Backends supply the transaction and projection. Delivery checks and event drafts are shared. */
import type { AppendOutcome, DispatchInput, Effect, EventDraft, EventPayload, OutboxProjection,
  Receipt, ReceiptInput, ReceiptOutcome, StoreResult } from '../kernel/store/contracts.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import { canonical } from '../kernel/store/identity.js';
import type { SessionRecord } from './store-session.js';

type Commit = (session: SessionRecord, requestId: string, expectedRevision: number, epoch: number,
  drafts: readonly EventDraft[], effects: readonly Effect[], receipts: readonly Receipt[]) => StoreResult<AppendOutcome>;
type Project = (session: SessionRecord) => StoreResult<OutboxProjection>;

function payloadOf(overrides: Partial<EventPayload>): EventPayload {
  return {
    binding: null, objectRef: null, before: null, after: null,
    effectId: null, decisionId: null, changedIds: [], error: null, ...overrides,
  };
}

export function applyReceipt(session: SessionRecord, input: ReceiptInput, reconcile: boolean,
  project: Project, commit: Commit): StoreResult<ReceiptOutcome> {
  const { receipt } = input;
  const effect = session.effects.get(receipt.effectId);
  if (effect === undefined) return storeFail('EFK_SCHEMA_INVALID', `receipt references unknown effect ${receipt.effectId}`, [receipt.effectId]);
  if (input.objectRef.id !== receipt.receiptId) {
    return storeFail('EFK_ARTIFACT_BINDING_MISMATCH', `objectRef ${input.objectRef.id} does not carry receipt ${receipt.receiptId}`, [receipt.receiptId]);
  }
  const existing = session.receipts.get(receipt.receiptId);
  if (existing !== undefined) {
    if (canonical(existing) !== canonical(receipt)) {
      return storeFail('EFK_IDEMPOTENCY_COLLISION', `receipt ${receipt.receiptId} is already committed with different content`, [receipt.receiptId]);
    }
    return storeOk({ disposition: 'duplicate', revision: session.revision, effectId: receipt.effectId, receiptId: receipt.receiptId });
  }
  if (reconcile && (receipt.status === 'unknown' || receipt.observability.length === 0)) {
    return storeFail('EFK_EFFECT_UNKNOWN', `effect ${receipt.effectId} still has no actual observability; it stays unknown`, [receipt.effectId]);
  }
  const view = project(session);
  if (!view.ok) return view;
  const entry = view.value.entries.find(candidate => candidate.effectId === receipt.effectId);
  if (entry === undefined) return storeFail('EFK_SCHEMA_INVALID', `receipt references unknown effect ${receipt.effectId}`, [receipt.effectId]);
  if (entry.state !== 'dispatched' && entry.state !== 'unknown') {
    return storeFail('EFK_CLAIM_CONFLICT', `effect ${receipt.effectId} is ${entry.state}; a receipt requires a dispatched effect`, [receipt.effectId]);
  }
  const stale = receipt.binding.epoch !== input.epoch || canonical(receipt.binding) !== canonical(effect.binding);
  if (receipt.status !== 'unknown' && receipt.observability.length === 0) {
    return storeFail('EFK_EFFECT_UNKNOWN', `receipt ${receipt.receiptId} claims ${receipt.status} for effect ${receipt.effectId} without observability`, [receipt.effectId]);
  }
  const draft: EventDraft = {
    protocol: session.protocol, eventId: receipt.receiptId, sessionId: session.sessionId,
    epoch: input.epoch, causedBy: receipt.receiptId, type: stale ? 'receipt.archived' : 'receipt.applied',
    payload: payloadOf({ binding: effect.binding, objectRef: input.objectRef, effectId: receipt.effectId, changedIds: [receipt.effectId] }),
    visibility: 'internal',
  };
  const committed = commit(session, `receipt:${receipt.receiptId}`, input.expectedRevision, input.epoch, [draft], [], [receipt]);
  if (!committed.ok) return committed;
  return storeOk({ disposition: stale ? 'archived' : 'applied', revision: committed.value.revision, effectId: receipt.effectId, receiptId: receipt.receiptId });
}

export function dispatchEffect(session: SessionRecord, input: DispatchInput,
  project: Project, commit: Commit): StoreResult<AppendOutcome> {
  const projection = project(session);
  if (!projection.ok) return projection;
  const entry = projection.value.entries.find((candidate) => candidate.effectId === input.effectId);
  if (entry === undefined) return storeFail('EFK_SCHEMA_INVALID', `unknown effect ${input.effectId}`, [input.effectId]);
  if (entry.state !== 'intended') {
    return storeFail('EFK_CLAIM_CONFLICT', `effect ${input.effectId} is ${entry.state}; only an intended effect is dispatchable`, [input.effectId]);
  }
  const effect = session.effects.get(input.effectId) as Effect;
  if (effect.binding.epoch !== session.epoch) {
    return storeFail('EFK_LEASE_STALE', `effect ${input.effectId} was intended at epoch ${effect.binding.epoch}, session is at ${session.epoch}`, [input.effectId]);
  }
  const draft: EventDraft = {
    protocol: session.protocol,
    eventId: input.claimId,
    sessionId: session.sessionId,
    epoch: input.epoch,
    causedBy: input.claimId,
    type: 'effect.dispatched',
    payload: payloadOf({ binding: effect.binding, effectId: input.effectId, changedIds: [input.effectId] }),
    visibility: 'internal',
  };
  return commit(session, `dispatch:${input.claimId}`, input.expectedRevision, input.epoch, [draft], [], []);
}
