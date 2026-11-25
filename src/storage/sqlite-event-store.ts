/** Durable SQLite-backed `EventStore` preserving exact kernel journal/outbox/recovery invariants. */
import { decode, gateRuntimeVersion } from '../protocol/index.js';
import type {
  AppendOutcome, AppendRequest, CreateSessionInput, DispatchInput, Effect, Event, EventDraft,
  EventPayload, EventStore, ExportedSession, JournalProjection, OutboxProjection, ProtocolEnvelope,
  Receipt, ReceiptInput, ReceiptOutcome, SessionHandle, StoreResult,
} from '../kernel/store/contracts.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import { canonical, type DigestPort } from '../kernel/store/identity.js';
import { intendedIds, reconcileIds } from '../kernel/store/outbox.js';
import { commitBatch, newSessionRecord, type SessionRecord } from './store-session.js';
import { reviveSession } from './store-recovery.js';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite-driver.js';

export interface SqliteEventStore extends EventStore {
  restoreSession(exported: ExportedSession): StoreResult<SessionHandle>;
  sessionIds(): readonly string[];
  close(): void;
}

export interface SqliteStoreOptions {
  readonly filename?: string;
  readonly db?: SqliteDatabase;
  readonly digest: DigestPort;
}

interface SessionRow {
  readonly session_id: string;
  readonly initial_epoch: number;
  readonly epoch: number;
  readonly protocol_json: string;
  readonly revision: number;
  readonly last_sequence: number;
}

function payloadOf(overrides: Partial<EventPayload>): EventPayload {
  return {
    binding: null, objectRef: null, before: null, after: null,
    effectId: null, decisionId: null, changedIds: [], error: null, ...overrides,
  };
}

export function createSqliteEventStore(options: SqliteStoreOptions): SqliteEventStore {
  const ownDb = options.db === undefined;
  const db = options.db ?? openSqliteDatabase(options.filename ?? ':memory:');
  const { digest } = options;
  const cache = new Map<string, SessionRecord>();

  const getSessionRow = db.prepare<SessionRow>(
    'SELECT session_id, initial_epoch, epoch, protocol_json, revision, last_sequence FROM efk_sessions WHERE session_id = ?',
  );
  const insertSessionRow = db.prepare(
    'INSERT INTO efk_sessions (session_id, initial_epoch, epoch, protocol_json, revision, last_sequence) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const updateSessionRow = db.prepare(
    'UPDATE efk_sessions SET epoch = ?, revision = ?, last_sequence = ? WHERE session_id = ?',
  );
  const insertEventRow = db.prepare(
    'INSERT INTO efk_events (session_id, sequence, event_id, revision, epoch, event_json) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertEffectRow = db.prepare(
    'INSERT INTO efk_effects (session_id, effect_id, idempotency_key, effect_json) VALUES (?, ?, ?, ?)',
  );
  const insertReceiptRow = db.prepare(
    'INSERT INTO efk_receipts (session_id, receipt_id, receipt_json) VALUES (?, ?, ?)',
  );
  const insertRequestRow = db.prepare(
    'INSERT INTO efk_requests (session_id, request_ordinal, request_id, request_digest, outcome_json, request_json) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const selectEvents = db.prepare<{ event_json: string }>('SELECT event_json FROM efk_events WHERE session_id = ? ORDER BY sequence ASC');
  const selectEffects = db.prepare<{ effect_json: string }>('SELECT effect_json FROM efk_effects WHERE session_id = ? ORDER BY rowid ASC');
  const selectReceipts = db.prepare<{ receipt_json: string }>('SELECT receipt_json FROM efk_receipts WHERE session_id = ? ORDER BY rowid ASC');
  const selectRequests = db.prepare<{ request_json: string }>('SELECT request_json FROM efk_requests WHERE session_id = ? ORDER BY request_ordinal ASC');
  const selectSessionIds = db.prepare<{ session_id: string }>('SELECT session_id FROM efk_sessions ORDER BY rowid ASC');
  const selectMetadata = db.prepare<{ bytes: string }>('SELECT bytes FROM efk_session_metadata WHERE session_id = ? AND namespace = ?');
  const writeMetadata = db.prepare(`INSERT INTO efk_session_metadata (session_id, namespace, bytes)
    SELECT session_id, ?, ? FROM efk_sessions WHERE session_id = ?
    ON CONFLICT (session_id, namespace) DO UPDATE SET bytes = excluded.bytes`);

  const handleOf = (session: SessionRecord): SessionHandle => ({
    sessionId: session.sessionId,
    epoch: session.epoch,
    schemaVersion: session.protocol.schemaVersion,
  });

  const loadSession = (sessionId: string): StoreResult<SessionRecord> => {
    const row = getSessionRow.get(sessionId);
    if (row === undefined) return storeFail('EFK_SCHEMA_INVALID', `unknown session ${sessionId}`, [sessionId]);
    const cached = cache.get(sessionId);
    if (cached !== undefined && cached.revision === row.revision && cached.epoch === row.epoch
      && cached.lastSequence === row.last_sequence) {
      return storeOk(cached);
    }
    const exported: ExportedSession = {
      sessionId: row.session_id,
      initialEpoch: row.initial_epoch,
      epoch: row.epoch,
      protocol: JSON.parse(row.protocol_json) as ProtocolEnvelope,
      revision: row.revision,
      events: selectEvents.all(sessionId).map(r => JSON.parse(r.event_json) as Event),
      effects: selectEffects.all(sessionId).map(r => JSON.parse(r.effect_json) as Effect),
      receipts: selectReceipts.all(sessionId).map(r => JSON.parse(r.receipt_json) as Receipt),
      requests: selectRequests.all(sessionId).map(r => JSON.parse(r.request_json) as AppendRequest),
    };
    return reviveSession(exported, digest);
  };

  const readTx = db.transaction(loadSession);
  const readSession = (id: string): StoreResult<SessionRecord> => {
    const loaded = readTx(id);
    if (loaded.ok && !db.inTransaction) cache.set(id, loaded.value);
    return loaded;
  };

  type Stage = (session: SessionRecord) => void;
  function writeTransaction<Args extends unknown[], T>(write: (stage: Stage, ...args: Args) => StoreResult<T>) {
    const run = db.transaction(write);
    return (...args: Args): StoreResult<T> => {
      let staged: SessionRecord | undefined;
      try {
        const outcome = run(session => { staged = session; }, ...args);
        // Releasing a savepoint does not commit a transaction owned by the caller.
        if (outcome.ok && staged !== undefined && !db.inTransaction) cache.set(staged.sessionId, staged);
        return outcome;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY_SNAPSHOT') {
          return storeFail('EFK_REVISION_CONFLICT', 'SQLite snapshot was superseded by a concurrent writer');
        }
        throw error;
      }
    };
  }

  function persistBatch(
    stage: Stage,
    base: SessionRecord,
    requestId: string,
    expectedRevision: number,
    epoch: number,
    drafts: readonly EventDraft[],
    effects: readonly Effect[],
    receipts: readonly Receipt[],
  ): StoreResult<AppendOutcome> {
    const session: SessionRecord = { ...base, events: [...base.events], effects: new Map(base.effects),
      receipts: new Map(base.receipts), idempotency: new Map(base.idempotency),
      eventIds: new Set(base.eventIds), requestIndex: new Map(base.requestIndex) };
    const prevEventCount = session.events.length;
    const prevRequestCount = session.requestIndex.size;

    const outcome = commitBatch(digest, session, requestId, expectedRevision, epoch, drafts, effects, receipts);
    if (!outcome.ok || outcome.value.disposition === 'duplicate') return outcome;

    updateSessionRow.run(session.epoch, session.revision, session.lastSequence, session.sessionId);
    for (let i = prevEventCount; i < session.events.length; i += 1) {
      const ev = session.events[i];
      insertEventRow.run(session.sessionId, ev.sequence, ev.eventId, ev.revision, ev.epoch, canonical(ev));
    }
    for (const [id, eff] of session.effects) {
      if (!base.effects.has(id)) insertEffectRow.run(session.sessionId, eff.effectId, eff.idempotencyKey, canonical(eff));
    }
    for (const [id, rec] of session.receipts) {
      if (!base.receipts.has(id)) insertReceiptRow.run(session.sessionId, rec.receiptId, canonical(rec));
    }
    const reqEntry = session.requestIndex.get(requestId)!;
    insertRequestRow.run(
      session.sessionId,
      prevRequestCount,
      requestId,
      reqEntry.digest,
      canonical(reqEntry.outcome),
      canonical(reqEntry.request),
    );
    stage(session);
    return outcome;
  }

  const append = writeTransaction((stage, req: AppendRequest) => {
    const loaded = loadSession(req.sessionId);
    if (!loaded.ok) return loaded;
    return persistBatch(stage, loaded.value, req.requestId, req.expectedRevision, req.epoch, req.events, req.effects, req.receipts);
  });
  const applyReceiptTx = writeTransaction((stage, sessionId: string, input: ReceiptInput, reconcile: boolean): StoreResult<ReceiptOutcome> => {
    const loaded = loadSession(sessionId);
    if (!loaded.ok) return loaded;
    const session = loaded.value;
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
    const entry = session.outboxState.entries.find(candidate => candidate.effectId === receipt.effectId);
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
    const committed = persistBatch(stage, session, `receipt:${receipt.receiptId}`, input.expectedRevision, input.epoch, [draft], [], [receipt]);
    if (!committed.ok) return committed;
    return storeOk({ disposition: stale ? 'archived' : 'applied', revision: committed.value.revision, effectId: receipt.effectId, receiptId: receipt.receiptId });
  });

  const createTx = writeTransaction((stage, input: CreateSessionInput): StoreResult<SessionHandle> => {
    const decoded = decode('ProtocolVersion', input.protocol);
    if (!decoded.ok) return decoded;
    if (gateRuntimeVersion(decoded.value) === 'unsupported') {
      return storeFail('EFK_PROTOCOL_UNSUPPORTED', `unsupported protocol ${decoded.value.namespace}@${decoded.value.schemaVersion}`);
    }
    const existing = getSessionRow.get(input.sessionId);
    if (existing !== undefined) {
      const protocol = JSON.parse(existing.protocol_json) as ProtocolEnvelope;
      if (existing.epoch === input.epoch && canonical(protocol) === canonical(decoded.value)) {
        const loaded = loadSession(input.sessionId);
        return loaded.ok ? storeOk(handleOf(loaded.value)) : loaded;
      }
      return storeFail('EFK_REVISION_CONFLICT', `session ${input.sessionId} already exists at epoch ${existing.epoch}`, [input.sessionId]);
    }
    const session = newSessionRecord(input.sessionId, input.epoch, decoded.value);
    insertSessionRow.run(session.sessionId, session.initialEpoch, session.epoch, canonical(session.protocol), session.revision, session.lastSequence);
    stage(session);
    return storeOk(handleOf(session));
  });

  const restoreTx = writeTransaction((stage, exported: ExportedSession): StoreResult<SessionHandle> => {
    if (getSessionRow.get(exported.sessionId) !== undefined) {
      return storeFail('EFK_REVISION_CONFLICT', `session ${exported.sessionId} is already open`, [exported.sessionId]);
    }
    const revived = reviveSession(exported, digest);
    if (!revived.ok) return revived;
    const session = revived.value;
    insertSessionRow.run(session.sessionId, session.initialEpoch, session.epoch, canonical(session.protocol), session.revision, session.lastSequence);
    for (const ev of session.events) insertEventRow.run(session.sessionId, ev.sequence, ev.eventId, ev.revision, ev.epoch, canonical(ev));
    for (const eff of session.effects.values()) insertEffectRow.run(session.sessionId, eff.effectId, eff.idempotencyKey, canonical(eff));
    for (const rec of session.receipts.values()) insertReceiptRow.run(session.sessionId, rec.receiptId, canonical(rec));
    let ordinal = 0;
    for (const [reqId, entry] of session.requestIndex) {
      insertRequestRow.run(session.sessionId, ordinal++, reqId, entry.digest, canonical(entry.outcome), canonical(entry.request));
    }
    stage(session);
    return storeOk(handleOf(session));
  });

  const dispatchEffect = writeTransaction((stage, sessionId: string, input: DispatchInput): StoreResult<AppendOutcome> => {
    const loaded = loadSession(sessionId);
    if (!loaded.ok) return loaded;
    const s = loaded.value;
    const entry = s.outboxState.entries.find(c => c.effectId === input.effectId);
    if (entry === undefined) return storeFail('EFK_SCHEMA_INVALID', `unknown effect ${input.effectId}`, [input.effectId]);
    if (entry.state !== 'intended') return storeFail('EFK_CLAIM_CONFLICT', `effect ${input.effectId} is ${entry.state}; only an intended effect is dispatchable`, [input.effectId]);
    const effect = s.effects.get(input.effectId) as Effect;
    if (effect.binding.epoch !== s.epoch) return storeFail('EFK_LEASE_STALE', `effect ${input.effectId} was intended at epoch ${effect.binding.epoch}, session is at ${s.epoch}`, [input.effectId]);
    return persistBatch(stage, s, `dispatch:${input.claimId}`, input.expectedRevision, input.epoch, [{
      protocol: s.protocol, eventId: input.claimId, sessionId: s.sessionId, epoch: input.epoch,
      causedBy: input.claimId, type: 'effect.dispatched',
      payload: payloadOf({ binding: effect.binding, effectId: input.effectId, changedIds: [input.effectId] }), visibility: 'internal',
    }], [], []);
  });

  return {
    createSession: createTx,
    append,
    sessionMetadata: {
      read: (id, namespace) => storeOk(selectMetadata.get(id, namespace)?.bytes ?? null),
      write: (id, namespace, bytes) => writeMetadata.run(namespace, bytes, id).changes === 1
        ? storeOk(undefined) : storeFail('EFK_HOST_SESSION_MISMATCH', 'metadata session does not exist', [id]),
    },
    exportSession(sessionId: string): StoreResult<ExportedSession> {
      const loaded = readSession(sessionId);
      if (!loaded.ok) return loaded;
      const s = loaded.value;
      return storeOk({
        sessionId: s.sessionId, epoch: s.epoch,
        ...(s.events[0]?.type === 'session.epoch-changed' ? { initialEpoch: s.initialEpoch } : {}),
        protocol: s.protocol, revision: s.revision, events: [...s.events],
        effects: [...s.effects.values()], receipts: [...s.receipts.values()],
        requests: [...s.requestIndex.values()].map(entry => JSON.parse(canonical(entry.request)) as AppendRequest),
      });
    },
    replay(sessionId: string): StoreResult<JournalProjection> {
      const loaded = readSession(sessionId);
      if (!loaded.ok) return loaded;
      const s = loaded.value;
      const pendingEffectIds: string[] = [];
      const staleEffectIds: string[] = [];
      for (const effectId of intendedIds(s.outboxState)) {
        const effect = s.effects.get(effectId) as Effect;
        (effect.binding.epoch === s.replayState.epoch ? pendingEffectIds : staleEffectIds).push(effectId);
      }
      return storeOk({ ...s.replayState, pendingEffectIds, unknownEffectIds: reconcileIds(s.outboxState), staleEffectIds });
    },
    outbox(sessionId: string): StoreResult<OutboxProjection> {
      const loaded = readSession(sessionId);
      return loaded.ok ? storeOk(loaded.value.outboxState) : loaded;
    },
    nextEffects(sessionId: string): StoreResult<readonly Effect[]> {
      const loaded = readSession(sessionId);
      if (!loaded.ok) return loaded;
      const s = loaded.value;
      return storeOk(intendedIds(s.outboxState).map(id => s.effects.get(id) as Effect).filter(e => e.binding.epoch === s.epoch));
    },
    dispatchEffect,
    applyReceipt: (sessionId, input) => applyReceiptTx(sessionId, input, false),
    reconcileEffect: (sessionId, input) => applyReceiptTx(sessionId, input, true),
    restoreSession: restoreTx,
    sessionIds: () => selectSessionIds.all().map(r => r.session_id),
    close: () => {
      if (ownDb && db.open) {
        try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore read-only */ }
        db.close();
      }
    },
  };
}
