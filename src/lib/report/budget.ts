/**
 * `report.budgets`: boundary-of-report token/USD totals, recomputed from the event chain.
 *
 * DOMAIN: report views (L2 node `l2_report`). Shared by report and budget forecast.
 *
 * Per-run totals combine two sources: cumulative observations (which include every preceding
 * invocation, complete or not) and complete per-invocation telemetry. The reported value is the
 * best lower bound — the maximum of the complete-invocation sum and, over every cumulative
 * anchor, of (anchor total + complete invocations recorded after that anchor). The invocation sum
 * floors stale terminal anchors that undercount earlier invocations; anchored estimates recover
 * usage from incomplete invocations; trailing invocation sums recover telemetry that never
 * reached an anchor. Nothing is ever double counted because each candidate estimate counts every
 * invocation at most once.
 */
import type { JsonValue, LedgerEvent } from '../../types/index.js';
import { payloadObject } from './ledger-view.js';

const MICROS_PER_USD = 1_000_000;

/** Events whose payload may carry a cumulative token total. */
export const TOKEN_TOTAL_EVENTS = ['budget.tokens.observed', 'budget.exhausted', 'budget.termination_failed', 'run.failed', 'run.finished'];
/** Events whose payload may carry a cumulative USD total. */
export const USD_TOTAL_EVENTS = ['budget.usd.observed', 'budget.exhausted', 'budget.termination_failed', 'run.failed', 'run.finished'];

type Payload = Record<string, JsonValue>;
export interface BudgetRunTotals {
  tokens_total: number | null;
  usd_total_micros: number | null;
}

/** Accept unsorted rows without copying normal ledger snapshots. */
function ordered(events: LedgerEvent[]): LedgerEvent[] {
  if (!events.some((event, i) => i > 0 && event.seq <= events[i - 1].seq)) return events;
  // Anchors count only invocations strictly after their sequence.
  return [...events].sort((a, b) => a.seq - b.seq
    || Number(b.event_type === 'adapter.finished') - Number(a.event_type === 'adapter.finished'));
}

/** Each complete invocation increments every estimate equally. An anchor adds one
 * candidate. Keeping the maximum per metric suffices even for stale anchors. */
export function buildBudgetTotalsByRun(events: LedgerEvent[]): Map<string, BudgetRunTotals> {
  const totals = new Map<string, BudgetRunTotals>();
  for (const event of ordered(events)) {
    const invocation = event.event_type === 'adapter.finished';
    const payload = payloadObject(event.payload);
    if (!payload) continue;
    const usage = invocation ? payloadObject(payload.reported_usage) : null;
    const tokens = usage ? invocationTokenTotal(usage)
      : TOKEN_TOTAL_EVENTS.includes(event.event_type) ? tokenTotal(payload) : null;
    const usd = usage ? invocationUsdTotalMicros(usage)
      : USD_TOTAL_EVENTS.includes(event.event_type) ? usdTotalMicros(payload) : null;
    if (tokens === null && usd === null) continue;

    const id = event.run_id ?? '';
    let row = totals.get(id);
    if (!row) {
      row = { tokens_total: null, usd_total_micros: null };
      totals.set(id, row);
    }
    if (tokens !== null) row.tokens_total = advance(row.tokens_total, tokens, invocation);
    if (usd !== null) row.usd_total_micros = advance(row.usd_total_micros, usd, invocation);
  }
  return totals;
}

function advance(previous: number | null, value: number, invocation: boolean): number {
  if (previous === null) return value;
  return invocation ? previous + value : Math.max(previous, value);
}

function tokenTotal(payload: Payload): number | null {
  for (const value of [payload.observed_total, payload.token_usage_total]) {
    if (Number.isSafeInteger(value) && (value as number) >= 0) return value as number;
  }
  return null;
}

function usdTotalMicros(payload: Payload): number | null {
  if (Number.isSafeInteger(payload.observed_total_usd_micros) && (payload.observed_total_usd_micros as number) >= 0) {
    return payload.observed_total_usd_micros as number;
  }
  for (const value of [payload.observed_total_usd, payload.cost_estimate_total_usd]) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value * MICROS_PER_USD);
  }
  return null;
}

function invocationTokenTotal(usage: Payload): number | null {
  return usage.tokens_complete === true && Number.isSafeInteger(usage.tokens_total) && (usage.tokens_total as number) >= 0
    ? (usage.tokens_total as number)
    : null;
}

function invocationUsdTotalMicros(usage: Payload): number | null {
  return usage.cost_complete === true && usage.cost_currency === 'USD'
    && typeof usage.reported_cost === 'number' && Number.isFinite(usage.reported_cost) && usage.reported_cost >= 0
    ? Math.round(usage.reported_cost * MICROS_PER_USD)
    : null;
}

/** `report.budgets`. Both totals are `null` when no complete telemetry exists. */
export function buildBudgets(events: LedgerEvent[]): { tokens_total: number | null; usd_total: number | null } {
  const totals = buildBudgetTotalsByRun(events);
  let tokens: number | null = null, micros: number | null = null;
  for (const row of totals.values()) {
    if (row.tokens_total !== null) tokens = (tokens ?? 0) + row.tokens_total;
    if (row.usd_total_micros !== null) micros = (micros ?? 0) + row.usd_total_micros;
  }
  return { tokens_total: tokens, usd_total: micros === null ? null : micros / MICROS_PER_USD };
}
