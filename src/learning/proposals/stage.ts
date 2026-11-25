import { decode } from '../../protocol/index.js';
import type { ActorRef, ArtifactRef } from '../../kernel/artifacts/index.js';
import { canonical, storeFail, storeOk } from '../../kernel/store/index.js';
import type { AssetCategory, AssetRef, AssetRevision, Compatibility, RegistryPorts, RegistrySnapshot, Scope } from '../assets/index.js';
import { revisionDigest, stageRevision, writeProjectCandidate } from '../assets/index.js';
import type { CandidateArea } from '../assets/index.js';
import { validateCompatibility } from '../assets/compatibility.js';
import { bindDrafts } from './candidate.js';
import { collectGeneration } from './generation.js';
import { extractExperience } from './trace.js';
import type { CandidateDraft, CandidateSpec, Experience, GenerationCollector, GenerationPlan, ProposalPorts, ProposalResult } from './types.js';

const CATEGORY_TO_KIND: Readonly<Record<Exclude<AssetCategory, 'code-patch'>, AssetRevision['candidate']['kind']>> = {
  'graph-template': 'template',
  strategy: 'memory',
  experience: 'memory',
  skill: 'skill',
  tool: 'tool-policy',
};

export interface CandidateAssetInput {
  readonly assetId?: string;
  readonly revision?: number;
  readonly scope: Scope;
  readonly compatibility: Compatibility;
  readonly createdAt: number;
  readonly dependencies?: readonly AssetRef[];
  readonly expiresAt?: number | null;
  readonly contentProducer?: ActorRef;
  readonly contentVisibility?: 'public' | 'internal';
}

function draftOf(candidate: CandidateSpec): CandidateDraft {
  const { patternId, category, hypothesis, conditions, support, counterexamples, content } = candidate;
  return { patternId, category, hypothesis, conditions, support, counterexamples, content };
}

/** Re-read exact sources at cp3/staging time; the extraction snapshot cannot substitute for current evidence. */
export function verifyCandidates(
  candidates: readonly CandidateSpec[], experience: Experience, at: number, ports: ProposalPorts,
  model?: {
    readonly plan: GenerationPlan | readonly GenerationPlan[];
    readonly collector: GenerationCollector;
    readonly sessionId: string;
    readonly effectId: string | readonly string[];
  },
): ProposalResult<readonly CandidateSpec[]> {
  const refreshed = extractExperience(experience.traces.map(({ ref, expectation, scope, whyVisible, grade }) =>
    ({ ref, expectation, scope, whyVisible, grade })), experience.limits, at, ports);
  if (!refreshed.ok) return refreshed;
  if (refreshed.value.digest !== experience.digest) return storeFail('EFK_SOURCE_PIN_DRIFT', 'source experience changed before staging');
  let checked: ProposalResult<readonly CandidateSpec[]>;
  if (model !== undefined) checked = collectGeneration(refreshed.value, model.plan, model.sessionId, model.effectId, at, model.collector);
  else {
    if (candidates.some(c => c.generation.method !== 'deterministic')) return storeFail('EFK_USAGE_INCOMPLETE', 'host-generated staging requires its journal-derived accounting');
    checked = bindDrafts(candidates.map(draftOf), refreshed.value,
      { method: 'deterministic', requests: 0, estimatedUsdMicros: 0, usage: [] }, ports);
  }
  if (!checked.ok) return checked;
  const selected = checked.value.filter(c => candidates.some(input => input.candidateId === c.candidateId));
  if (canonical(selected) !== canonical(candidates)) return storeFail('EFK_ARTIFACT_DIGEST_MISMATCH', 'candidate content, provenance or accounting changed');
  return storeOk(selected);
}

/** Exclusive project staging only. No registry transition, control-plane write, promotion or activation. */
export async function stageCandidate(
  candidate: CandidateSpec, experience: Experience, area: CandidateArea, at: number, ports: ProposalPorts,
  model?: Parameters<typeof verifyCandidates>[4],
): Promise<ProposalResult<string>> {
  const verified = verifyCandidates([candidate], experience, at, ports, model); if (!verified.ok) return verified;
  const filename = `${candidate.candidateId.replace(':', '-')}.json`;
  const written = await writeProjectCandidate(area, filename, canonical(candidate));
  return written.ok ? storeOk(written.value) : written;
}

function taskCovered(compatibility: Compatibility, taskId: string): boolean {
  if (compatibility.taskIds.includes('*') || compatibility.taskIds.includes(taskId)) return true;
  if (compatibility.taskIds.some(t => t.endsWith('*') && taskId.startsWith(t.slice(0, -1)))) return true;
  return (compatibility.taskFamilies ?? []).some(fam =>
    taskId === fam || taskId.startsWith(`${fam}:`) || taskId.startsWith(`${fam}-`) || taskId.startsWith(`${fam}/`));
}

/** Convert a staged CandidateSpec into an immutable AssetRevision and hydrate its content artifact. */
export function candidateToAssetRevision(
  candidate: CandidateSpec, input: CandidateAssetInput, ports: ProposalPorts,
): ProposalResult<AssetRevision> {
  if (candidate.qualification !== 'staged' || candidate.sourceTraces.length === 0 ||
      !Object.hasOwn(CATEGORY_TO_KIND, candidate.category)) {
    return storeFail('EFK_ASSET_QUALIFICATION_INVALID', 'only staged candidates with source traces can enter asset registry');
  }
  const compatCheck = validateCompatibility(input.compatibility);
  if (!compatCheck.ok) return compatCheck;
  const scopeCheck = decode('Scope', input.scope);
  if (!scopeCheck.ok) return scopeCheck;
  const timeCheck = decode('Instant', input.createdAt);
  if (!timeCheck.ok) return timeCheck;
  if (!input.compatibility.hosts.some(h => h.hostId === candidate.scope.hostId) ||
      !input.compatibility.models.some(m => m.providerModel === candidate.scope.modelId) ||
      !taskCovered(input.compatibility, candidate.scope.taskId)) {
    return storeFail('EFK_ASSET_SCOPE_DENIED', 'candidate scope does not fit target asset compatibility');
  }
  const assetId = input.assetId ?? `candidate-${candidate.candidateId.slice(7, 23)}`;
  const assetIdCheck = decode('Id', assetId);
  if (!assetIdCheck.ok) return assetIdCheck;
  const revisionNumber = input.revision ?? 1;
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
    return storeFail('EFK_SCHEMA_INVALID', 'asset revision must be a positive integer');
  }
  const payload = canonical({
    candidateId: candidate.candidateId, category: candidate.category,
    hypothesis: candidate.hypothesis, conditions: candidate.conditions,
    content: candidate.content, scope: candidate.scope,
  });
  const contentDigest = ports.digest.digest(payload);
  const contentRef: ArtifactRef = {
    protocol: { namespace: 'evofence.runtime/1', schemaVersion: '1.1.0' },
    id: `candidate-content:${contentDigest.slice(7, 39)}`,
    digest: contentDigest,
    producer: input.contentProducer ?? { actorId: 'proposal-staging', kind: 'kernel', identityRef: null },
    binding: null,
    schema: { name: 'CandidateSpec', version: '1.0.0', digest: ports.digest.digest('CandidateSpec') },
    location: `staging:${contentDigest.slice(7)}`,
    visibility: input.contentVisibility ?? 'internal',
    expiresAt: input.expiresAt ?? null,
    partition: 'train',
  };
  const existing = ports.artifacts.get(contentRef);
  if (!existing.ok) {
    const put = ports.artifacts.put(contentRef, payload);
    if (!put.ok) return put;
  } else if (existing.value !== payload) {
    return storeFail('EFK_IDEMPOTENCY_COLLISION', 'staged content artifact already exists with different bytes');
  }
  const assetProtocol = { namespace: 'evofence.assets/1', schemaVersion: '1.0.0' } as const;
  const hypothesis = `${candidate.hypothesis.intervention} (${candidate.hypothesis.expectedImprovement})`;
  const revision: AssetRevision = {
    category: candidate.category,
    compatibility: input.compatibility,
    createdAt: input.createdAt,
    candidate: {
      protocol: assetProtocol,
      asset: {
        protocol: assetProtocol, assetId, revision: revisionNumber,
        digest: 'sha256:' + '0'.repeat(64), scope: input.scope, qualificationRef: null,
      },
      kind: CATEGORY_TO_KIND[candidate.category],
      contentRefs: [contentRef],
      sourceTraces: [...candidate.sourceTraces],
      dependencies: [...(input.dependencies ?? [])],
      hypothesis,
      qualification: 'staged',
      evaluationRef: null,
      expiresAt: input.expiresAt ?? null,
      revocationRef: null,
    },
  };
  const computed = revisionDigest(revision, ports.digest);
  const finalized: AssetRevision = {
    ...revision,
    candidate: { ...revision.candidate, asset: { ...revision.candidate.asset, digest: computed } },
  };
  return storeOk(finalized);
}

/** Convert a CandidateSpec into an AssetRevision and stage it directly into RegistrySnapshot. */
export function registerStagedCandidate(
  snapshot: RegistrySnapshot, candidate: CandidateSpec, input: CandidateAssetInput,
  proposalPorts: ProposalPorts, registryPorts: RegistryPorts,
): ProposalResult<{ readonly registry: RegistrySnapshot; readonly revision: AssetRevision }> {
  const converted = candidateToAssetRevision(candidate, input, proposalPorts);
  if (!converted.ok) return converted;
  const staged = stageRevision(snapshot, converted.value, registryPorts);
  if (!staged.ok) return staged;
  return storeOk({ registry: staged.value, revision: converted.value });
}
