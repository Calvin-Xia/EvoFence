/**
 * `Ledger.recentRuns(limit)` — the sanitized run-summary view.
 *
 * The view is a PUBLIC contract
 * (`docs/refactor-inventory.md` §8.1): it must never expose a prompt, a command, source text
 * or evaluator output, so it reads only `run.started` / `run.finished` / `run.failed` /
 * `candidate.*` / `gate.decision` payloads and emits nine counters.
 *
 * Two behaviours that tests lock and that must not drift:
 *   - `rejected_candidates` counts ITERATIONS, deduplicated: a `candidate.rejected` and a
 *     `gate.decision` REJECT in the same iteration count once.
 *   - `iterations` prefers the authoritative `run.finished` count; otherwise it is the highest
 *     observed iteration, so a failed run still reports how far it got.
 */

import { RunSummary } from '../run-summary.js';
import type { RecentRunSummary } from '../../types/ledger.js';
import { EvoFenceError } from '../errors.js';
import type { SqliteDatabase } from './driver-types.js';

interface RunStartedRow {
  run_id: string;
  created_at: string;
  payload_json: string;
}

interface RunEventRow {
  seq: number;
  event_type: string;
  payload_json: string;
}

/** `Ledger.recentRuns(limit)`: newest first, `limit` restricted to 1..20. */
export function summarizeRuns(db: SqliteDatabase, limit = 10): RecentRunSummary[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new EvoFenceError('INVALID_RUN_LIMIT', 'Run summary limit must be an integer between 1 and 20.');
  }

  const runs = db.prepare<RunStartedRow>(`
    SELECT run_id, created_at, payload_json
    FROM events
    WHERE event_type = 'run.started' AND run_id IS NOT NULL
    ORDER BY seq DESC
    LIMIT ?
  `).all(limit);
  const runEvents = db.prepare<RunEventRow>(`
    SELECT seq, event_type, payload_json
    FROM events
    WHERE run_id = ?
    ORDER BY seq
  `);

  return runs.map((run) => {
    const summary = new RunSummary();
    const started = JSON.parse(run.payload_json);
    for (const event of runEvents.all(run.run_id)) {
      summary.observe(event.seq, event.event_type, JSON.parse(event.payload_json));
    }
    const row: RecentRunSummary = summary.fields(run.run_id, run.created_at, started);
    if (summary.durationMs !== undefined) row.duration_ms = summary.durationMs;
    return row;
  });
}
