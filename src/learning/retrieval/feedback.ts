import type { ArtifactRef, ArtifactStore } from '../../kernel/artifacts/index.js';
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import type { DigestPort, StoreResult } from '../../kernel/store/index.js';
import type { AssetIdentity, AssetUsageStats, FeedbackSnapshot, FeedbackStore, RetrievalResult, UsageFeedback } from './types.js';

const keyFor = (asset: AssetIdentity): string => canonical({ assetId: asset.assetId, revision: asset.revision, digest: asset.digest });

export function createFeedbackStore(initial?: FeedbackSnapshot): FeedbackStore {
  const stats = new Map<string, AssetUsageStats>();
  if (initial !== undefined) {
    for (const entry of initial.entries) stats.set(keyFor(entry.asset), entry);
  }
  function upsert(asset: AssetIdentity, update: (prev: AssetUsageStats) => AssetUsageStats): AssetUsageStats {
    const k = keyFor(asset);
    const prev: AssetUsageStats = stats.get(k) ?? {
      asset: { assetId: asset.assetId, revision: asset.revision, digest: asset.digest },
      retrievedCount: 0, usedCount: 0, ignoredCount: 0, lastDisposition: null, lastReason: null, updatedAt: 0,
    };
    const next = update(prev);
    stats.set(k, next);
    return next;
  }
  return {
    get: asset => stats.get(keyFor(asset)),
    list: () => [...stats.values()].sort((a, b) => keyFor(a.asset) < keyFor(b.asset) ? -1 : keyFor(a.asset) > keyFor(b.asset) ? 1 : 0),
    record(asset, disposition, reason, at = 0, retrieved = true) {
      return upsert(asset, prev => ({
        ...prev,
        retrievedCount: prev.retrievedCount + (retrieved ? 1 : 0),
        usedCount: prev.usedCount + (disposition === 'used' ? 1 : 0),
        ignoredCount: prev.ignoredCount + (disposition === 'ignored' ? 1 : 0),
        lastDisposition: disposition,
        lastReason: reason,
        updatedAt: Math.max(prev.updatedAt, at),
      }));
    },
    recordRetrieved(asset, at = 0) {
      return upsert(asset, prev => ({
        ...prev,
        retrievedCount: prev.retrievedCount + 1,
        updatedAt: Math.max(prev.updatedAt, at),
      }));
    },
    snapshot: () => ({
      version: 1,
      entries: [...stats.values()].sort((a, b) => keyFor(a.asset) < keyFor(b.asset) ? -1 : keyFor(a.asset) > keyFor(b.asset) ? 1 : 0),
    }),
  };
}

export function loadFeedbackSnapshot(artifacts: ArtifactStore, ref: ArtifactRef): StoreResult<FeedbackStore> {
  const bytes = artifacts.get(ref);
  if (!bytes.ok) return bytes;
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.value); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return storeFail('EFK_SCHEMA_INVALID', 'feedback snapshot is not JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ||
      (parsed as FeedbackSnapshot).version !== 1 || !Array.isArray((parsed as FeedbackSnapshot).entries)) {
    return storeFail('EFK_SCHEMA_INVALID', 'invalid feedback snapshot shape');
  }
  return storeOk(createFeedbackStore(parsed as FeedbackSnapshot));
}

export function saveFeedbackSnapshot(
  store: FeedbackStore, artifacts: ArtifactStore, ref: ArtifactRef, digest?: DigestPort,
): StoreResult<ArtifactRef> {
  const bytes = canonical(store.snapshot());
  const targetRef: ArtifactRef = digest === undefined ? ref : { ...ref, digest: digest.digest(bytes) };
  const saved = artifacts.put(targetRef, bytes);
  return saved.ok ? storeOk(targetRef) : saved;
}

export interface RecordUsageOptions {
  readonly store?: FeedbackStore;
  readonly at?: number;
  readonly artifacts?: ArtifactStore;
  readonly snapshotRef?: ArtifactRef;
  readonly digest?: DigestPort;
}

/** Complete reported feedback for selected assets and optionally persist usage metrics. */
export function recordUsage(
  result: RetrievalResult, feedback: readonly UsageFeedback[], options?: RecordUsageOptions,
): StoreResult<RetrievalResult> {
  const selected = result.attribution.filter(a => a.retrieved && a.entryIds.length > 0);
  if (feedback.length !== selected.length) return storeFail('EFK_SCHEMA_INVALID', 'usage feedback must cover every selected asset');
  const reports = new Map<string, UsageFeedback>();
  for (const report of feedback) {
    const key = canonical(report.asset);
    if (reports.has(key) || !selected.some(a => canonical(a.asset) === key) ||
        !['used', 'ignored'].includes(report.disposition) || typeof report.reason !== 'string' || report.reason.trim().length === 0) {
      return storeFail('EFK_SCHEMA_INVALID', 'usage feedback is duplicated, unselected or lacks an explicit reason');
    }
    reports.set(key, report);
  }
  if (options?.store !== undefined) {
    const at = options.at ?? 0;
    for (const report of feedback) options.store.record(report.asset, report.disposition, report.reason, at, true);
    if (options.artifacts !== undefined && options.snapshotRef !== undefined) {
      const saved = saveFeedbackSnapshot(options.store, options.artifacts, options.snapshotRef, options.digest);
      if (!saved.ok) return saved;
    }
  }
  return storeOk({ ...result, attribution: result.attribution.map(a => {
    const report = reports.get(canonical(a.asset));
    return report === undefined ? a : { ...a, disposition: report.disposition, feedbackReason: report.reason };
  }) });
}
