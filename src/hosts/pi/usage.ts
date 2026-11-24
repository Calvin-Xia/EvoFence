import { fail } from '../../protocol/index.js';
import { dedupeUsage, err, ok, type HostResult, type Usage } from '../../runtime/host-port/index.js';
import type { PiMessage, PiTokenRates, PiUsageEvidence } from './types.js';

const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' ? v as Record<string, unknown> : {};
const count = (v: unknown): number | null => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null;
const rate = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

function rateEstimatedMicros(
  rates: PiTokenRates | undefined,
  tokens: { input: number | null; cacheRead: number | null; cacheWrite: number | null; output: number | null },
): number | null {
  if (!rates || tokens.input === null || tokens.cacheRead === null || tokens.output === null) return null;
  const inputRate = rate(rates.input);
  const outputRate = rate(rates.output);
  if (inputRate === null || outputRate === null) return null;
  const cacheReadRate = tokens.cacheRead === 0 ? (rates.cacheRead === undefined ? 0 : rate(rates.cacheRead)) : rate(rates.cacheRead);
  const cacheWriteCount = tokens.cacheWrite ?? 0;
  const cacheWriteRate = cacheWriteCount === 0 ? (rates.cacheWrite === undefined ? 0 : rate(rates.cacheWrite)) : rate(rates.cacheWrite);
  if (cacheReadRate === null || cacheWriteRate === null) return null;
  const micros = tokens.input * inputRate + tokens.cacheRead * cacheReadRate + cacheWriteCount * cacheWriteRate + tokens.output * outputRate;
  return Number.isFinite(micros) ? Math.ceil(Number(micros.toFixed(9))) : null;
}

/** Validate external meters once. Zero-filled SDK aborted/error receipts are not complete usage. */
export function mapPiUsage(requestId: string, message: PiMessage, evidence?: PiUsageEvidence): HostResult<Usage> {
  const sdk = object(message.usage);
  const zeroFailure = evidence === undefined && (message.stopReason === 'aborted' || message.stopReason === 'error') && sdk.totalTokens === 0;
  const u = zeroFailure ? {} : object(evidence === undefined ? message.usage : evidence.raw);
  const provider = evidence?.source === 'provider' || evidence?.source === 'synthetic';
  const prompt = count(u.prompt_tokens);
  const details = u.prompt_tokens_details;
  const cachedRaw = details === undefined || details === null
    ? undefined
    : typeof details === 'object' && !Array.isArray(details)
      ? (details as Record<string, unknown>).cached_tokens
      : Symbol('invalid');
  const cached = cachedRaw === undefined || cachedRaw === null
    ? (prompt !== null ? 0 : null)
    : count(cachedRaw);
  const input = provider ? (prompt !== null && cached !== null ? prompt - cached : null) : count(u.input);
  const cacheRead = provider ? cached : count(u.cacheRead);
  const cacheWrite = provider ? null : count(u.cacheWrite);
  const output = count(provider ? u.completion_tokens : u.output);
  const reasoning = count(provider ? object(u.completion_tokens_details).reasoning_tokens : u.reasoning);
  const total = count(provider ? u.total_tokens : u.totalTokens);
  const expected = input !== null && cacheRead !== null && output !== null
    ? provider ? input + cacheRead + output : cacheWrite !== null ? input + cacheRead + cacheWrite + output : null : null;
  const sdkCost = object(sdk.cost).total;
  const rawCost = provider ? object(u.cost).total : undefined;
  const sdkTotal = typeof sdkCost === 'number' && Number.isFinite(sdkCost) && sdkCost >= 0 ? sdkCost : null;
  const rawTotal = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  const ratedMicros = rateEstimatedMicros(evidence?.rates, { input, cacheRead, cacheWrite, output });
  const estimated = sdkTotal !== null && (sdkTotal > 0 || ratedMicros === null)
    ? Math.ceil(sdkTotal * 1e6)
    : rawTotal !== null && (rawTotal > 0 || ratedMicros === null)
      ? Math.ceil(rawTotal * 1e6)
      : ratedMicros;
  if ((input !== null && input < 0) || (reasoning !== null && output !== null && reasoning > output)
    || (expected !== null && total !== null && total !== expected)) {
    return err(fail('EFK_USAGE_INCOMPLETE', 'Pi usage components disagree; do not settle', [requestId]));
  }
  const complete = input !== null && cacheRead !== null && output !== null && total !== null && total > 0
    && (provider || (message.stopReason !== 'error' && message.stopReason !== 'aborted'));
  return ok({ requestId, source: evidence?.source ?? (message.usage === undefined || zeroFailure ? 'unknown' : 'host-normalized'),
    inputUncached: input, cacheRead, cacheWrite, output, reasoning, total,
    estimatedUsdMicros: complete ? estimated : null, invoiceUsdMicros: null, complete,
    evidenceRefs: evidence?.evidenceRefs ?? [] });
}
export function addPiUsage(rows: readonly Usage[], next: Usage): HostResult<readonly Usage[]> {
  return dedupeUsage([...rows, next]);
}
/** Frozen SessionPorts settles one reservation per invocation. Keep transport rows separately. */
export function invocationUsage(requestId: string, rows: readonly Usage[], expected: readonly string[]): Usage {
  const complete = expected.length > 0 && expected.length === rows.length
    && expected.every(id => rows.some(r => r.requestId === id && r.complete));
  const sum = (key: 'inputUncached' | 'cacheRead' | 'cacheWrite' | 'output' | 'reasoning' | 'total' | 'estimatedUsdMicros') =>
    rows.length > 0 && rows.every(r => r[key] !== null) ? rows.reduce((n, r) => n + r[key]!, 0) : null;
  return { requestId, source: rows.length === 0 ? 'unknown' : rows.every(r => r.source === 'synthetic') ? 'synthetic' : 'host-normalized',
    inputUncached: sum('inputUncached'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'),
    output: sum('output'), reasoning: sum('reasoning'), total: sum('total'),
    estimatedUsdMicros: complete ? sum('estimatedUsdMicros') : null, invoiceUsdMicros: null, complete,
    evidenceRefs: [...new Set(rows.flatMap(r => r.evidenceRefs))] };
}
