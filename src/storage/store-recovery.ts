/** Restore validates identities before maps and replays persisted commands through the real CAS path. */
import { decode, gateRuntimeVersion } from '../protocol/index.js';
import { canonical, type DigestPort } from '../kernel/store/identity.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import type { AppendRequest, ExportedSession, StoreResult } from '../kernel/store/contracts.js';
import { emptyReplayState, replay } from '../kernel/store/projection.js';
import { projectOutbox } from '../kernel/store/outbox.js';
import { commitBatch, newSessionRecord, type SessionRecord } from './store-session.js';
import { uniqueEffects, uniqueIdentities } from './store-identities.js';

function validateRequest(request: AppendRequest): StoreResult<true> {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return storeFail('EFK_SCHEMA_INVALID', 'invalid exported request entry');
  }
  const keys = ['sessionId', 'requestId', 'expectedRevision', 'epoch', 'events', 'effects', 'receipts'];
  if (Object.keys(request).length !== keys.length || !keys.every(k => Object.hasOwn(request, k)) ||
    !decode('Id', request.requestId).ok || !decode('Id', request.sessionId).ok ||
    !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0 ||
    !Number.isSafeInteger(request.epoch) || request.epoch < 1 ||
    !Array.isArray(request.events) || !Array.isArray(request.effects) || !Array.isArray(request.receipts)) {
    return storeFail('EFK_SCHEMA_INVALID', 'invalid exported request entry');
  }
  for (const draft of request.events) {
    if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
      return storeFail('EFK_SCHEMA_INVALID', 'invalid exported request event draft');
    }
    const raw = draft as Record<string, unknown>;
    if (raw.sequence !== undefined || raw.revision !== undefined) {
      return storeFail('EFK_SCHEMA_INVALID', 'exported request draft must not carry sequence or revision');
    }
    const decoded = decode('Event', { ...raw, sequence: 0, revision: 1 });
    if (!decoded.ok) return decoded;
  }
  for (const effect of request.effects) {
    const decoded = decode('Effect', effect);
    if (!decoded.ok) return decoded;
  }
  for (const receipt of request.receipts) {
    const decoded = decode('Receipt', receipt);
    if (!decoded.ok) return decoded;
  }
  return storeOk(true);
}

export function reviveSession(exported: ExportedSession, digest: DigestPort): StoreResult<SessionRecord> {
  // Missing command records cannot be silently migrated: old exports have lost request identities.
  if (!Array.isArray(exported.requests) || !Array.isArray(exported.events) ||
    !Array.isArray(exported.effects) || !Array.isArray(exported.receipts) ||
    !Number.isSafeInteger(exported.epoch) || exported.epoch < 1 ||
    !Number.isSafeInteger(exported.revision) || exported.revision < 0 ||
    (exported.initialEpoch !== undefined && (!Number.isSafeInteger(exported.initialEpoch) || exported.initialEpoch < 1))) {
    return storeFail('EFK_SCHEMA_INVALID', 'session export requires complete requests and journal metadata');
  }
  const id = decode('Id', exported.sessionId); if (!id.ok) return id;
  const protocol = decode('ProtocolVersion', exported.protocol); if (!protocol.ok) return protocol;
  if (gateRuntimeVersion(protocol.value) === 'unsupported') return storeFail('EFK_PROTOCOL_UNSUPPORTED', 'unsupported session export protocol');
  const effectIds = uniqueEffects(exported.effects); if (!effectIds.ok) return effectIds;
  const receiptIds = uniqueIdentities(exported.receipts, row => row.receiptId); if (!receiptIds.ok) return receiptIds;
  const eventIds = uniqueIdentities(exported.events, row => row.eventId); if (!eventIds.ok) return eventIds;
  for (const event of exported.events) {
    const decoded = decode('Event', event); if (!decoded.ok) return decoded;
  }
  for (const effect of exported.effects) {
    const decoded = decode('Effect', effect); if (!decoded.ok) return decoded;
  }
  for (const receipt of exported.receipts) {
    const decoded = decode('Receipt', receipt); if (!decoded.ok) return decoded;
  }
  for (const request of exported.requests) {
    const valid = validateRequest(request); if (!valid.ok) return valid;
  }
  const requestIds = uniqueIdentities(exported.requests, row => row.requestId); if (!requestIds.ok) return requestIds;

  const first = exported.events[0];
  let initialEpoch: number;
  if (exported.initialEpoch !== undefined) {
    if (first !== undefined && first.type !== 'session.epoch-changed' && first.epoch !== exported.initialEpoch) {
      return storeFail('EFK_INVARIANT_VIOLATION', `explicit initialEpoch ${exported.initialEpoch} disagrees with first event epoch ${first.epoch}`);
    }
    if (first === undefined && exported.initialEpoch !== exported.epoch) {
      return storeFail('EFK_INVARIANT_VIOLATION', `empty session initialEpoch ${exported.initialEpoch} disagrees with session epoch ${exported.epoch}`);
    }
    initialEpoch = exported.initialEpoch;
  } else if (first === undefined) {
    initialEpoch = exported.epoch;
  } else if (first.type === 'session.epoch-changed') {
    return storeFail('EFK_INVARIANT_VIOLATION', 'session export starting with session.epoch-changed requires explicit initialEpoch');
  } else {
    initialEpoch = first.epoch;
  }
  const replayed = exported.events.length === 0
    ? storeOk(emptyReplayState(exported.sessionId, initialEpoch))
    : replay(exported.events, undefined, initialEpoch);
  if (!replayed.ok) return replayed;
  if (replayed.value.sessionId !== exported.sessionId || replayed.value.epoch !== exported.epoch || replayed.value.revision !== exported.revision) {
    return storeFail('EFK_INVARIANT_VIOLATION', 'session export metadata differs from journal replay');
  }
  const effectsMap = new Map(exported.effects.map(effect => [effect.effectId, effect]));
  const receiptsMap = new Map(exported.receipts.map(receipt => [receipt.receiptId, receipt]));
  const outbox = projectOutbox(exported.events, effectsMap, receiptsMap); if (!outbox.ok) return outbox;
  const record: SessionRecord = {
    ...newSessionRecord(exported.sessionId, initialEpoch, protocol.value),
    epoch: replayed.value.epoch,
    revision: replayed.value.revision, lastSequence: replayed.value.lastSequence ?? -1,
    replayState: replayed.value,
    outboxState: outbox.value,
    events: [...exported.events],
    effects: effectsMap,
    receipts: receiptsMap,
  };
  for (const event of record.events) record.eventIds.add(event.eventId);
  for (const effect of record.effects.values()) record.idempotency.set(effect.idempotencyKey, effect.effectId);

  const indexed = newSessionRecord(exported.sessionId, initialEpoch, protocol.value);
  for (const request of exported.requests) {
    if (request.sessionId !== exported.sessionId) return storeFail('EFK_INVARIANT_VIOLATION', 'request belongs to another session');
    const committed = commitBatch(digest, indexed, request.requestId, request.expectedRevision, request.epoch,
      request.events, request.effects, request.receipts);
    if (!committed.ok) return committed;
  }
  if (canonical(indexed.events) !== canonical(record.events) || indexed.epoch !== record.epoch || indexed.revision !== record.revision ||
    canonical(Object.fromEntries(indexed.effects)) !== canonical(Object.fromEntries(record.effects)) ||
    canonical(Object.fromEntries(indexed.receipts)) !== canonical(Object.fromEntries(record.receipts))) {
    return storeFail('EFK_INVARIANT_VIOLATION', 'persisted requests do not reproduce the exported journal and content');
  }
  for (const [requestId, entry] of indexed.requestIndex) record.requestIndex.set(requestId, entry);
  return storeOk(record);
}
