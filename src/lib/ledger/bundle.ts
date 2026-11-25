import { isDeepStrictEqual } from 'node:util';
import type { LedgerExport, LedgerVerification } from '../../types/ledger.js';
import { EvoFenceError } from '../errors.js';
import { verifyChain } from './chain.js';
import { verifyProjectionConsistency } from './integrity.js';

const BUNDLE_SCHEMA_VERSION = 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Verify an exported ledger bundle without opening the local SQLite ledger. */
export function verifyBundle(bundle: LedgerExport): LedgerVerification {
  if (!isPlainObject(bundle)) {
    throw new EvoFenceError('LEDGER_BUNDLE_INCOMPATIBLE', 'Ledger bundle must be a JSON object.');
  }
  if (bundle.schema_version !== BUNDLE_SCHEMA_VERSION) {
    throw new EvoFenceError(
      'LEDGER_BUNDLE_INCOMPATIBLE',
      `Unsupported ledger bundle schema_version ${String(bundle.schema_version)}; expected ${BUNDLE_SCHEMA_VERSION}.`,
    );
  }
  if (!Array.isArray(bundle.events) || !Array.isArray(bundle.generations) || !isPlainObject(bundle.integrity)) {
    throw new EvoFenceError(
      'LEDGER_BUNDLE_INCOMPATIBLE',
      'Ledger bundle is missing required integrity, generations, or events collections.',
    );
  }
  if (bundle.active_generation !== null && !isPlainObject(bundle.active_generation)) {
    throw new EvoFenceError(
      'LEDGER_BUNDLE_INCOMPATIBLE',
      'Ledger bundle active_generation must be null or a generation object.',
    );
  }

  for (const event of bundle.events) {
    if (!isPlainObject(event) || typeof event.payload_json !== 'string') {
      throw new EvoFenceError('LEDGER_BUNDLE_INCOMPATIBLE', 'Ledger bundle contains a malformed event entry.');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(event.payload_json);
    } catch {
      throw new EvoFenceError(
        'LEDGER_BUNDLE_PAYLOAD_MISMATCH',
        `Bundle payload does not match payload_json at event sequence ${String(event.seq)}: payload_json is not valid JSON.`,
      );
    }
    if (!isDeepStrictEqual(event.payload, payload)) {
      throw new EvoFenceError(
        'LEDGER_BUNDLE_PAYLOAD_MISMATCH',
        `Bundle payload does not match payload_json at event sequence ${String(event.seq)}.`,
      );
    }
  }
  const computed = verifyChain(bundle.events);
  if (!computed.valid) return computed;
  const projection = verifyProjectionConsistency(
    bundle.events,
    bundle.generations,
    bundle.active_generation?.generation_id ?? null,
    bundle.active_generation,
  );
  if (!projection.valid) return projection;
  if (!bundle.integrity.valid) return bundle.integrity;
  if (bundle.integrity.events !== computed.events || bundle.integrity.head !== computed.head) {
    return {
      valid: false,
      sequence: computed.events + 1,
      expected_previous_hash: computed.head,
      observed_hash: bundle.integrity.head,
    };
  }
  return computed;
}
