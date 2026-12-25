/** Shared counters only. Each public view explicitly selects its own optional fields. */
import type { JsonValue, ReportRunSummary } from '../types/index.js';
import { iterationOf, payloadObject } from './report/ledger-view.js';

export class RunSummary {
  private readonly rejected = new Set<string>();
  private highest = 0;
  private finishedIterations?: number;
  private accepted = 0;
  private status: ReportRunSummary['status'] = 'INCOMPLETE';
  failureCode?: string;
  durationMs?: number;

  observe(seq: number, type: string, value: JsonValue): void {
    const payload = payloadObject(value) ?? {};
    const iteration = iterationOf(value);
    if (iteration !== null) this.highest = Math.max(this.highest, iteration);
    if (type === 'candidate.rejected' || (type === 'gate.decision' && payload.decision === 'REJECT')) {
      this.rejected.add(iteration === null ? 'event:' + seq : 'iteration:' + iteration);
    } else if (type === 'candidate.accepted') this.accepted++;
    else if (type === 'run.finished') {
      this.status = typeof payload.status === 'string' ? payload.status : 'FINISHED';
      const { iterations, duration_ms } = payload;
      if (typeof iterations === 'number' && Number.isInteger(iterations) && iterations >= 0) this.finishedIterations = iterations;
      if (typeof duration_ms === 'number' && Number.isFinite(duration_ms) && duration_ms >= 0) this.durationMs = duration_ms;
    } else if (type === 'run.failed') {
      this.status = 'FAILED';
      if (typeof payload.code === 'string') this.failureCode = payload.code;
    }
  }

  fields(run_id: string, started_at: string, started: JsonValue) {
    const adapter = payloadObject(started)?.adapter;
    return {
      run_id, started_at, adapter: typeof adapter === 'string' ? adapter : 'unknown',
      status: this.status, iterations: this.finishedIterations ?? this.highest,
      accepted_candidates: this.accepted, rejected_candidates: this.rejected.size,
    };
  }
}
