/**
 * Shared projection verification for SQLite ledgers (`verifyIntegrity`) and exported
 * bundles (`verifyBundle`): ensures `generations` rows match `generation.accepted` events
 * and `active_generation` matches the ledger's latest `generation.accepted`/`generation.rollback`.
 */
import type {
  GenerationRecord,
  LedgerEventRecord,
  LedgerVerification,
} from '../../types/ledger.js';
import { ZERO_HASH } from '../../types/ledger.js';

function invalidAt(seq: number, prev: string, hash: string): LedgerVerification {
  return {
    valid: false,
    sequence: seq,
    expected_previous_hash: prev,
    observed_hash: hash,
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function sameGeneration(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return a.generation_id === b.generation_id
    && a.run_id === b.run_id
    && a.sha === b.sha
    && a.parent_sha === b.parent_sha
    && a.created_at === b.created_at;
}

export function verifyProjectionConsistency(
  records: readonly LedgerEventRecord[],
  generations: readonly GenerationRecord[],
  activeGenerationId: string | null,
  activeGenerationRow?: GenerationRecord | null,
): LedgerVerification {
  const head = records.length ? records[records.length - 1].event_hash : ZERO_HASH;
  const acceptedById = new Map<string, { event: LedgerEventRecord; payload: Record<string, unknown> }>();
  const rollbackEvents: { event: LedgerEventRecord; targetId: string }[] = [];
  let expectedActiveId: string | null = null;

  for (const record of records) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(record.payload_json);
    } catch {
      return invalidAt(record.seq, record.previous_hash, record.event_hash);
    }
    const payload = asObject(parsed);
    if (record.event_type === 'generation.accepted') {
      if (
        !payload
        || typeof payload.generation_id !== 'string'
        || typeof payload.run_id !== 'string'
        || record.run_id !== payload.run_id
        || typeof payload.sha !== 'string'
        || typeof payload.parent_sha !== 'string'
        || typeof payload.created_at !== 'string'
        || acceptedById.has(payload.generation_id)
      ) {
        return invalidAt(record.seq, record.previous_hash, record.event_hash);
      }
      acceptedById.set(payload.generation_id, { event: record, payload });
      expectedActiveId = payload.generation_id;
    } else if (record.event_type === 'generation.rollback') {
      if (!payload || typeof payload.generation_id !== 'string' || !acceptedById.has(payload.generation_id)) {
        return invalidAt(record.seq, record.previous_hash, record.event_hash);
      }
      rollbackEvents.push({ event: record, targetId: payload.generation_id });
      expectedActiveId = payload.generation_id;
    }
  }

  if (generations.length !== acceptedById.size) {
    return invalidAt(records.length + 1, head, ZERO_HASH);
  }
  const seenGenIds = new Set<string>();
  for (const gen of generations) {
    const genObj = asObject(gen);
    if (!genObj || typeof genObj.generation_id !== 'string' || seenGenIds.has(genObj.generation_id)) {
      return invalidAt(records.length + 1, head, ZERO_HASH);
    }
    seenGenIds.add(genObj.generation_id);
    const match = acceptedById.get(genObj.generation_id);
    if (!match || !sameGeneration(genObj, match.payload)) {
      const refEvent = match?.event;
      return invalidAt(
        refEvent?.seq ?? records.length + 1,
        refEvent?.previous_hash ?? head,
        refEvent?.event_hash ?? ZERO_HASH,
      );
    }
  }

  void rollbackEvents;
  if (activeGenerationId !== expectedActiveId) {
    return invalidAt(records.length + 1, head, ZERO_HASH);
  }
  if (expectedActiveId !== null && !seenGenIds.has(expectedActiveId)) {
    return invalidAt(records.length + 1, head, ZERO_HASH);
  }
  if (activeGenerationRow !== undefined) {
    if (expectedActiveId === null) {
      if (activeGenerationRow !== null) return invalidAt(records.length + 1, head, ZERO_HASH);
    } else {
      const rowObj = asObject(activeGenerationRow);
      const expected = acceptedById.get(expectedActiveId)?.payload;
      if (!rowObj || !expected || !sameGeneration(rowObj, expected)) {
        return invalidAt(records.length + 1, head, ZERO_HASH);
      }
    }
  }
  return { valid: true, events: records.length, head };
}
