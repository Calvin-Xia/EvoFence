import type { ArtifactRef } from '../kernel/artifacts/index.js';
import { storeFail, storeOk } from '../kernel/store/index.js';
import type { StoreResult } from '../kernel/store/index.js';
import type { Effect } from '../runtime/host-port/index.js';
import { createRevocationService } from '../evaluation/revocation/index.js';
import type { MonitorInput, OrdinaryTaskView, RevocationPorts, RevocationRecord, SessionInvalidationEvent } from '../evaluation/revocation/index.js';
import { emptyRegistry, globalState } from './assets/index.js';
import type { AssetRef, AssetRevision, CandidateArea, DecisionMode, QualificationContext, RegistrySnapshot } from './assets/index.js';
import { createPromotionService } from './promotion/index.js';
import type { AssetPointer, PromotionPorts, PromotionRecord, PromotionState } from './promotion/index.js';
import { candidateToAssetRevision, extractExperience, proposeDeterministically, stageCandidate } from './proposals/index.js';
import type { CandidateAssetInput, CandidateSpec, Experience, ProposalLimits, ProposalPorts, TraceSelection } from './proposals/index.js';
import { createFeedbackStore, recordUsage, retrieveContext } from './retrieval/index.js';
import type { AssetUsageStats, FeedbackStore, RecordUsageOptions, RetrievalInput, RetrievalPorts, RetrievalResult, UsageFeedback } from './retrieval/index.js';

export interface LearningLoopPorts {
  readonly proposals: ProposalPorts;
  readonly promotion: PromotionPorts;
  readonly retrieval: RetrievalPorts;
  readonly revocation: RevocationPorts;
  readonly feedback?: FeedbackStore;
  readonly area?: CandidateArea;
}

export interface MineAndStageInput {
  readonly selections: readonly TraceSelection[];
  readonly limits: ProposalLimits;
  readonly asset: Omit<CandidateAssetInput, 'assetId' | 'revision' | 'createdAt'> & {
    readonly assetIdPrefix?: string;
    readonly createdAt?: number;
  };
  readonly candidates?: readonly CandidateSpec[];
  readonly area?: CandidateArea;
  readonly maxStage?: number;
}

export interface MineAndStageResult {
  readonly experience: Experience;
  readonly candidates: readonly CandidateSpec[];
  readonly stagedFiles: readonly string[];
  readonly revisions: readonly AssetRevision[];
  readonly state: PromotionState;
}

export interface ValidateAndPromoteInput {
  readonly requestId: string;
  readonly pointerId: string;
  readonly asset: AssetRef;
  readonly candidateDecisionRef?: ArtifactRef;
  readonly evaluationRef: ArtifactRef;
  readonly ruleId: string;
  readonly temporary: boolean;
  readonly mode?: DecisionMode;
  readonly trialExpiresAt?: number;
  readonly context: QualificationContext;
  readonly effect?: Effect | ((promoted: PromotionRecord) => StoreResult<Effect>);
}

export interface MonitorAndRecoverResult {
  readonly revoked: boolean;
  readonly record: RevocationRecord | null;
}

/** Composable end-to-end orchestrator connecting mining -> staging -> promotion -> retrieval -> revocation. */
export function createLearningLoop(ports: LearningLoopPorts) {
  const feedback = ports.feedback ?? createFeedbackStore();
  const promotion = createPromotionService(ports.promotion);
  const revocation = createRevocationService(ports.revocation);

  return {
    promotion,
    revocation,
    feedback,

    initialize(pointers: readonly AssetPointer[], registry: RegistrySnapshot = emptyRegistry()): Promise<StoreResult<PromotionState>> {
      return promotion.initialize(registry, pointers);
    },

    async mineAndStage(input: MineAndStageInput): Promise<StoreResult<MineAndStageResult>> {
      const at = input.asset.createdAt ?? ports.promotion.clock.now();
      const extracted = extractExperience(input.selections, input.limits, at, ports.proposals);
      if (!extracted.ok) return extracted;
      const experience = extracted.value;
      const proposed = input.candidates !== undefined
        ? storeOk(input.candidates)
        : proposeDeterministically(experience, ports.proposals);
      if (!proposed.ok) return proposed;
      const selected = proposed.value.slice(0, input.maxStage ?? proposed.value.length);
      const area = input.area ?? ports.area;
      const stagedFiles: string[] = [];
      const revisions: AssetRevision[] = [];
      let stateResult = promotion.inspect();
      if (!stateResult.ok) return stateResult;

      for (const candidate of selected) {
        if (area !== undefined) {
          const written = await stageCandidate(candidate, experience, area, at, ports.proposals);
          if (!written.ok) return written;
          stagedFiles.push(written.value);
        }
        const prefix = input.asset.assetIdPrefix ?? 'asset';
        const assetId = `${prefix}-${candidate.candidateId.slice(7, 23)}`;
        const existingCount = stateResult.value.registry.revisions.filter(r => r.candidate.asset.assetId === assetId).length;
        const converted = candidateToAssetRevision(candidate, {
          scope: input.asset.scope,
          compatibility: input.asset.compatibility,
          createdAt: at,
          dependencies: input.asset.dependencies,
          expiresAt: input.asset.expiresAt,
          contentProducer: input.asset.contentProducer,
          contentVisibility: input.asset.contentVisibility,
          assetId,
          revision: existingCount + 1,
        }, ports.proposals);
        if (!converted.ok) return converted;
        const staged = await promotion.stage(converted.value);
        if (!staged.ok) return staged;
        revisions.push(converted.value);
        stateResult = staged;
      }
      return storeOk({ experience, candidates: selected, stagedFiles, revisions, state: stateResult.value });
    },

    async validateAndPromote(input: ValidateAndPromoteInput): Promise<StoreResult<PromotionRecord>> {
      const inspected = promotion.inspect();
      if (!inspected.ok) return inspected;
      const state = globalState(inspected.value.registry, input.asset);
      if (state === 'staged') {
        if (input.candidateDecisionRef === undefined) {
          return storeFail('EFK_ASSET_QUALIFICATION_INVALID', 'staged asset requires candidateDecisionRef before promotion');
        }
        const validated = await promotion.validate({
          asset: input.asset,
          decisionRef: input.candidateDecisionRef,
          context: input.context,
          mode: input.mode,
          trialExpiresAt: input.trialExpiresAt,
        });
        if (!validated.ok) return validated;
      }
      const current = promotion.inspect();
      if (!current.ok) return current;
      const pointer = current.value.pointers.find(p => p.pointerId === input.pointerId);
      if (pointer === undefined) {
        return storeFail('EFK_ASSET_QUALIFICATION_INVALID', 'target pointer is not registered');
      }
      const promoted = await promotion.promote({
        requestId: input.requestId,
        expected: pointer,
        asset: input.asset,
        evaluationRefs: [input.evaluationRef],
        ruleId: input.ruleId,
        temporary: input.temporary,
        mode: input.mode,
        trialExpiresAt: input.trialExpiresAt,
        context: input.context,
      });
      if (!promoted.ok || input.effect === undefined) return promoted;
      const effectRes = typeof input.effect === 'function' ? input.effect(promoted.value) : storeOk(input.effect);
      if (!effectRes.ok) return effectRes;
      return promotion.activate({ promotionId: promoted.value.promotionId, effect: effectRes.value });
    },

    retrieve(
      input: Omit<RetrievalInput, 'registry' | 'feedback'> & {
        readonly registry?: RegistrySnapshot;
        readonly feedback?: FeedbackStore | readonly AssetUsageStats[];
      },
    ): StoreResult<RetrievalResult> {
      let registry = input.registry;
      if (registry === undefined) {
        const inspected = promotion.inspect();
        if (!inspected.ok) return inspected;
        registry = inspected.value.registry;
      }
      return retrieveContext({
        ...input,
        registry,
        feedback: input.feedback ?? feedback,
      }, ports.retrieval);
    },

    recordFeedback(
      result: RetrievalResult, usageFeedback: readonly UsageFeedback[], options?: Omit<RecordUsageOptions, 'store'>,
    ): StoreResult<RetrievalResult> {
      return recordUsage(result, usageFeedback, {
        ...options,
        store: feedback,
        at: options?.at ?? ports.promotion.clock.now(),
      });
    },

    async monitorAndRecover(input: MonitorInput): Promise<StoreResult<MonitorAndRecoverResult>> {
      const monitored = await revocation.monitor(input);
      if (!monitored.ok) return monitored;
      if (monitored.value === null) return storeOk({ revoked: false, record: null });
      const recovered = await revocation.recover(monitored.value.requestId);
      if (!recovered.ok) return recovered;
      return storeOk({ revoked: true, record: recovered.value });
    },

    ordinaryView(context: QualificationContext): OrdinaryTaskView {
      return revocation.ordinaryView(context);
    },

    onSessionInvalidated(listener: (event: SessionInvalidationEvent) => void | Promise<void>): () => void {
      return revocation.onSessionInvalidated(listener);
    },
  };
}
