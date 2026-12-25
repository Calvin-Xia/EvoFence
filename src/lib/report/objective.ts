/**
 * `report.objective`: per-metric/direction aggregates over the accepted generations.
 *
 * DOMAIN: report views (L2 node `l2_report`). Scores are folded into per-group extrema in generation order.
 *
 * Objective metadata comes from each run's `contract_snapshot`, never from the contract currently
 * on disk: labels and direction are historical facts of the run that produced the score. An
 * unknown direction stays `null` (best_score/delta stay `null`) — it is never assumed to be
 * maximize. A single group is returned WITHOUT the `groups` key (spec-f2 deep-equals it).
 */
import type { LedgerEvent, ReportGenerationSummary, ReportObjective, ReportObjectiveGroup } from '../../types/index.js';
import { payloadObject } from './ledger-view.js';

type Direction = 'maximize' | 'minimize';

interface ObjectiveSnapshot {
  metric: string | null;
  direction: Direction | null;
}

function objectiveSnapshot(event: LedgerEvent): ObjectiveSnapshot {
  const snapshot = payloadObject(payloadObject(event.payload)?.contract_snapshot);
  const objective = payloadObject(snapshot?.objective);
  return {
    metric: typeof objective?.name === 'string' && objective.name.trim() ? objective.name : null,
    direction: objective?.direction === 'minimize' || objective?.direction === 'maximize' ? objective.direction : null,
  };
}

export function buildObjective(events: LedgerEvent[], generations: ReportGenerationSummary[]): ReportObjective | null {
  const snapshotByRun = new Map<string, ObjectiveSnapshot>();
  for (const event of events) {
    if (event.event_type === 'run.started' && event.run_id) snapshotByRun.set(event.run_id, objectiveSnapshot(event));
  }

  const groups = new Map<string, ReportObjectiveGroup>();
  for (const generation of generations) {
    if (generation.objective_score === null) continue;
    const snapshot = (generation.run_id && snapshotByRun.get(generation.run_id)) || { metric: null, direction: null };
    const key = `${snapshot.metric ?? ''}::${snapshot.direction ?? ''}`;
    const score = generation.objective_score;
    const previous = groups.get(key);
    const first = previous?.first_score ?? score;
    const best = snapshot.direction === null ? null : snapshot.direction === 'minimize'
      ? Math.min(previous?.best_score ?? score, score) : Math.max(previous?.best_score ?? score, score);
    groups.set(key, { ...snapshot, first_score: first, best_score: best,
      delta: best === null ? null : snapshot.direction === 'minimize' ? first - best : best - first });
  }

  const summaries = [...groups.values()];
  if (!summaries.length) return null;
  if (summaries.length === 1) return summaries[0];
  // Incompatible objectives (different metrics/directions, or missing snapshots): refuse to
  // combine them into one best_score/delta and report per-group aggregates only.
  return {
    metric: null,
    direction: null,
    first_score: null,
    best_score: null,
    delta: null,
    groups: summaries,
  };
}
