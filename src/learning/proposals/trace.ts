import { readArtifact, withheldReason } from '../../kernel/artifacts/index.js';
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import { immutable } from '../assets/identity.js';
import type { Experience, ExperiencePattern, ObservationContext, PatternFacet, ProposalLimits, ProposalPorts,
  ProposalResult, TraceEvent, TraceSelection, VisibleTrace } from './types.js';

export const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;
export function validateLimits(limits: ProposalLimits): ProposalResult<ProposalLimits> {
  const fields = ['maxTraces', 'maxTraceBytes', 'maxEvents', 'maxPatterns', 'maxCandidates', 'maxCandidateBytes',
    'maxTextChars', 'maxInputTokens', 'maxOutputTokens', 'maxGenerationRequests', 'maxGenerationMicros'];
  if (Object.keys(limits).length !== fields.length || fields.some(key =>
    !Number.isSafeInteger(limits[key as keyof ProposalLimits]) || limits[key as keyof ProposalLimits] <= 0)) {
    return storeFail('EFK_SCHEMA_INVALID', 'proposal limits must be explicit finite positive integers');
  }
  return storeOk(limits);
}

const RESTRICTED_VISIBILITY = new Set(['private', 'held-out', 'final']);
const RESTRICTED_PARTITION = new Set(['held-out', 'final']);
const SENSITIVE_TEXT = /secret|credential|password|api[_-]?key|token[=: _-]|bearer\s+\S+|sk-[a-z0-9-]+|holdout|held[-_ ]out|private[_-]|final[_-]|FINAL_SENTINEL|:\/\/[^\s/@]*:[^\s/@]*@/gi;

function hasRestrictedClassification(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasRestrictedClassification);
  const record = value as Record<string, unknown>;
  if (typeof record.visibility === 'string' && RESTRICTED_VISIBILITY.has(record.visibility)) return true;
  if (typeof record.partition === 'string' && RESTRICTED_PARTITION.has(record.partition)) return true;
  return Object.values(record).some(hasRestrictedClassification);
}

function sanitizeText(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0) return null;
  const scrubbed = trimmed.replace(SENSITIVE_TEXT, '[redacted]');
  const chars = Array.from(scrubbed);
  if (chars.length <= maxChars) return scrubbed;
  if (maxChars <= 3) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 3).join('')}...`;
}

function firstString(record: Record<string, unknown>, keys: readonly string[], maxChars: number): string | null {
  for (const key of keys) {
    const clean = sanitizeText(record[key], maxChars);
    if (clean !== null) return clean;
  }
  return null;
}

function extractContext(row: Record<string, unknown>, maxTextChars: number, defaults: Partial<ObservationContext> = {}): ObservationContext | null {
  const fieldBound = Math.min(128, maxTextChars);
  const summaryBound = Math.min(512, maxTextChars);
  const errObj = row.error !== null && typeof row.error === 'object' && !Array.isArray(row.error)
    ? row.error as Record<string, unknown> : null;
  const errorCode = firstString(row, ['errorCode'], fieldBound) ??
    (errObj ? firstString(errObj, ['code'], fieldBound) : null) ??
    (typeof row.code === 'string' ? sanitizeText(row.code, fieldBound) : null) ??
    defaults.errorCode ?? null;
  const exitCode = Number.isSafeInteger(row.code) ? (row.code as number) :
    Number.isSafeInteger(row.exitCode) ? (row.exitCode as number) : (defaults.exitCode ?? null);
  const checkName = firstString(row, ['checkName', 'check'], fieldBound) ?? defaults.checkName ?? null;
  const toolName = firstString(row, ['toolName', 'tool'], fieldBound) ?? defaults.toolName ?? null;
  const phase = firstString(row, ['phase', 'stage', 'step'], fieldBound) ?? defaults.phase ?? null;
  const summary = firstString(row, ['summary', 'reason', 'message', 'detail', 'stopReason', 'stderr'], summaryBound) ??
    (errObj ? firstString(errObj, ['message'], summaryBound) : null) ?? defaults.summary ?? null;
  if (errorCode === null && exitCode === null && checkName === null && toolName === null && phase === null && summary === null) {
    return null;
  }
  return { errorCode, exitCode, checkName, toolName, phase, summary };
}

function inferOutcome(row: Record<string, unknown>): 'success' | 'failure' | null {
  if (row.outcome === 'success' || row.outcome === 'failure') return row.outcome;
  if (typeof row.ok === 'boolean') return row.ok ? 'success' : 'failure';
  if (Number.isSafeInteger(row.code)) return row.code === 0 ? 'success' : 'failure';
  if (row.status === 'completed' || row.status === 'succeeded') return 'success';
  if (row.status === 'failed' || row.status === 'error') return 'failure';
  return null;
}

/** Operational observations + bounded privacy-checked context. Terminal results/verdicts stay excluded. */
function observation(row: Record<string, unknown>, maxTextChars: number): {
  facet: PatternFacet; outcome: 'success' | 'failure'; label: string; context: ObservationContext | null;
} | null {
  const fieldBound = Math.min(128, maxTextChars);
  if (row.type === 'check' && typeof row.label === 'string' && Number.isSafeInteger(row.code)) {
    const checkName = sanitizeText(row.checkName, fieldBound) ?? sanitizeText(row.label, fieldBound);
    return {
      facet: 'visible-check', outcome: row.code === 0 ? 'success' : 'failure', label: row.label,
      context: extractContext(row, maxTextChars, { checkName, exitCode: row.code as number }),
    };
  }
  if (row.type === 'fatal') {
    return { facet: 'session-recovery', outcome: 'failure', label: 'driver-failed', context: extractContext(row, maxTextChars) };
  }
  if (row.type === 'same-session-recovery') {
    return { facet: 'session-recovery', outcome: 'success', label: 'continuity-observed', context: extractContext(row, maxTextChars) };
  }
  if (row.type === 'native-usage' && typeof row.complete === 'boolean' && typeof row.poolRecorded === 'boolean') {
    return {
      facet: 'usage-completeness', outcome: row.complete && row.poolRecorded ? 'success' : 'failure',
      label: 'usage-recorded', context: extractContext(row, maxTextChars),
    };
  }
  if (row.type === 'native-abort-ack' && typeof row.receiptStatus === 'string') {
    return {
      facet: 'cancel-confirmation', outcome: row.receiptStatus === 'cancelled' ? 'success' : 'failure',
      label: 'receipt-confirmation', context: extractContext(row, maxTextChars, { summary: sanitizeText(row.receiptStatus, fieldBound) }),
    };
  }
  if (row.type === 'tool' || row.type === 'tool-call' || row.type === 'tool-result') {
    const outcome = inferOutcome(row);
    if (outcome !== null) {
      const toolName = firstString(row, ['toolName', 'tool', 'label'], fieldBound);
      const label = toolName ?? 'tool';
      return { facet: 'tool-execution', outcome, label, context: extractContext(row, maxTextChars, { toolName }) };
    }
  }
  if (row.type === 'phase' || row.type === 'stage') {
    const outcome = inferOutcome(row);
    if (outcome !== null) {
      const phase = firstString(row, ['phase', 'stage', 'label'], fieldBound);
      const label = phase ?? 'phase';
      return { facet: 'phase-execution', outcome, label, context: extractContext(row, maxTextChars, { phase }) };
    }
  }
  if (row.type === 'error') {
    const toolName = firstString(row, ['toolName', 'tool'], fieldBound);
    const phase = firstString(row, ['phase', 'stage'], fieldBound);
    const facet: PatternFacet = toolName ? 'tool-execution' : phase ? 'phase-execution' : 'session-recovery';
    const label = firstString(row, ['errorCode', 'label'], fieldBound) ?? 'runtime-error';
    return { facet, outcome: 'failure', label, context: extractContext(row, maxTextChars, { toolName, phase }) };
  }
  return null;
}

export function extractExperience(
  selections: readonly TraceSelection[], limits: ProposalLimits, at: number, ports: ProposalPorts,
): ProposalResult<Experience> {
  const bounded = validateLimits(limits); if (!bounded.ok) return bounded;
  if (selections.length === 0 || selections.length > limits.maxTraces || new Set(selections.map(s => s.ref.id)).size !== selections.length) {
    return storeFail('EFK_SCHEMA_INVALID', 'trace selection must be nonempty, unique and bounded');
  }
  // Admit the complete selection before the first read, including both independent privacy axes.
  for (const selection of selections) {
    const allowed = withheldReason(selection.ref, 'asset-staging');
    if (!allowed.ok) return storeFail(allowed.error.code, 'trace selection rejected');
    if (allowed.value !== 'none') return storeFail('EFK_PRIVACY_VIOLATION', 'trace selection is not learner-visible');
    if (selection.ref.partition !== 'train') return storeFail('EFK_EVALUATION_PROTOCOL_MISMATCH', 'source traces must belong to train');
    if (!['provider-live', 'native-fixture', 'unknown'].includes(selection.grade) ||
        typeof selection.whyVisible !== 'string' || selection.whyVisible.trim().length === 0 ||
        selection.whyVisible.length > limits.maxTextChars ||
        Object.keys(selection.scope).length !== 4 || ['projectId', 'hostId', 'modelId', 'taskId'].some(key => {
          const value = selection.scope[key as keyof typeof selection.scope];
          return typeof value !== 'string' || value.trim().length === 0 || value.length > limits.maxTextChars;
        })) return storeFail('EFK_SCHEMA_INVALID', 'trace selection requires explicit visibility, evidence grade and scope');
  }
  const traces: VisibleTrace[] = [];
  let totalEvents = 0;
  for (const selection of selections) {
    const read = readArtifact(selection.ref, 'asset-staging', at, ports.artifacts, selection.expectation);
    if (!read.ok) return storeFail(read.error.code, 'source trace admission failed');
    if (utf8Bytes(read.value) > limits.maxTraceBytes) return storeFail('EFK_SCHEMA_INVALID', 'trace byte limit exceeded');
    if (ports.digest.digest(read.value) !== selection.ref.digest) return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', 'trace bytes differ from the source pin');
    const lines = read.value.split(/\r?\n/); if (lines[lines.length - 1] === '') lines.pop();
    totalEvents += lines.length;
    if (totalEvents > limits.maxEvents) return storeFail('EFK_SCHEMA_INVALID', 'trace event limit exceeded');
    const events: TraceEvent[] = [];
    for (let index = 0; index < lines.length; index++) {
      let row: unknown;
      try { row = JSON.parse(lines[index]); }
      catch (error) {
        if (error instanceof SyntaxError) return storeFail('EFK_SCHEMA_INVALID', 'trace contains invalid JSONL');
        throw error;
      }
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return storeFail('EFK_SCHEMA_INVALID', 'trace event must be an object');
      const record = row as Record<string, unknown>;
      if (hasRestrictedClassification(record)) {
        return storeFail('EFK_PRIVACY_VIOLATION', 'trace contains a restricted event');
      }
      const observed = observation(record, limits.maxTextChars); if (observed === null) continue;
      if (observed.label.length > limits.maxTextChars) return storeFail('EFK_SCHEMA_INVALID', 'event label exceeds limit');
      events.push({
        facet: observed.facet, label: observed.label, context: observed.context,
        link: {
          traceId: selection.ref.id, traceDigest: selection.ref.digest, line: index + 1,
          eventDigest: ports.digest.digest(lines[index]), type: record.type as string, outcome: observed.outcome,
        },
      });
    }
    traces.push({ ...selection, totalLines: lines.length, events });
  }
  const groups = new Map<string, ExperiencePattern>();
  for (const trace of traces) for (const event of trace.events) {
    const key = canonical({ scope: trace.scope, facet: event.facet });
    const previous = groups.get(key);
    const pattern: ExperiencePattern = previous === undefined ? {
      patternId: ports.digest.digest(key), scope: trace.scope,
      facet: event.facet, successes: [], failures: [], failureContexts: [],
    } : previous;
    if (event.link.outcome === 'success') {
      groups.set(key, { ...pattern, successes: [...pattern.successes, event.link] });
    } else {
      const ctx = event.context ?? { errorCode: null, exitCode: null, checkName: null, toolName: null, phase: null, summary: null };
      const failureContexts = pattern.failureContexts ?? [];
      const nextContexts = failureContexts.length < limits.maxEvents ? [...failureContexts, {
        line: event.link.line, eventDigest: event.link.eventDigest,
        label: sanitizeText(event.label, Math.min(128, limits.maxTextChars)) ?? event.label.slice(0, limits.maxTextChars),
        ...ctx,
      }] : failureContexts;
      groups.set(key, { ...pattern, failures: [...pattern.failures, event.link], failureContexts: nextContexts });
    }
  }
  if (groups.size > limits.maxPatterns) return storeFail('EFK_SCHEMA_INVALID', 'pattern limit exceeded');
  const material = { traces, patterns: [...groups.values()].sort((a, b) => a.patternId < b.patternId ? -1 : 1), limits };
  return storeOk(immutable({ ...material, digest: ports.digest.digest(canonical(material)) }));
}
