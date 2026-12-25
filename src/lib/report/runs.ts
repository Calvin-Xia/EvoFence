/** One report row per run.started, newest first. */
import type { LedgerEvent, ReportRunSummary } from '../../types/index.js';
import { RunSummary } from '../run-summary.js';

export function summarizeRuns(events: LedgerEvent[]): ReportRunSummary[] {
  const runs = new Map<string, RunSummary>();
  const started: LedgerEvent[] = [];
  for (const event of events) {
    if (!event.run_id) continue;
    let run = runs.get(event.run_id);
    if (!run) {
      run = new RunSummary();
      runs.set(event.run_id, run);
    }
    if (event.event_type === 'run.started') started.push(event);
    run.observe(event.seq, event.event_type, event.payload);
  }
  return started.reverse().map(event => {
    const run = runs.get(event.run_id!)!;
    const row: ReportRunSummary = run.fields(event.run_id!, event.created_at, event.payload);
    if (run.failureCode !== undefined) row.failure_code = run.failureCode;
    return row;
  });
}
