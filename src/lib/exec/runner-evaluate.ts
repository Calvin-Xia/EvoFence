/**
 * Exec domain · one iteration's evaluation + accept stage.
 *
 * Behavior-preserving transplant of the second half of the 0.3.0 `runEvolution` loop body:
 * candidate diff check → evidence → risk/verdict → policy re-check → pre-commit re-check →
 * commit + pin + `candidate.accepted`. The loop's `break` / `continue` became `return true` /
 * `return false`; ordering, payloads and error codes are unchanged.
 */
/* Evidence bundles, risk assessments and gate verdicts are dynamic ledger payloads. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { sha256, stableStringify } from '../fs.js';
import path from 'node:path';
import { collectEvidence } from '../evidence.js';
import { assessRisk } from '../policy.js';
import { decisionForCandidateCheck, evaluateEvidenceGate, verdictForEvidence } from '../gate/index.js';
import { changedPaths, changedPathsBetween, commitCandidate, diffHash, pinGeneration } from '../git.js';
import { checkFinalCandidate, checkTaskFile } from './runner-candidate.js';
import { helperPath, verifyPolicyHashes } from './runner-events.js';
import { evaluateRunBudget } from './runner-budgeted.js';
import { publicFailurePacket } from './runner-task.js';
import { removeCandidate } from './runner-candidate.js';
import type { CandidateStage, RunContext } from './runner-context.js';
import type { CandidateCheckCode, EvidenceBundle } from '../../types/index.js';

function syntheticBaselineBundle(ctx: RunContext, baselineScore: number | null): EvidenceBundle {
  return {
    schema_version: 1,
    run_id: ctx.runId,
    iteration: 0,
    phase: 'baseline',
    candidate_sha: null,
    started_at: new Date(ctx.runStartedAt).toISOString(),
    duration_ms: 0,
    public: [],
    private: { total: 0, passed: 0, failed: 0, cases: [] },
    objective: baselineScore === null
      ? null
      : {
          command_sha256: '',
          passed: true,
          result: 'PASS',
          exit_code: 0,
          duration_ms: 0,
          stdout_sha256: '',
          stderr_sha256: '',
          stdout_bytes: 0,
          stderr_bytes: 0,
          hidden: false,
          score: baselineScore,
          configured: true,
          valid_score: true,
        },
    all_public_passed: true,
    all_private_within_tolerance: true,
  };
}

export async function evaluateCandidate(ctx: RunContext, stage: CandidateStage): Promise<boolean> {
  const { state, outcome } = ctx;
  const { iteration, parentSha, iterationId, proposal, proposalDigest, claims } = stage;
  const worktree = state.worktree as string;
  const countsReached = () => {
    const budget = evaluateRunBudget(ctx);
    return budget.reason === 'MAX_FAILED_CANDIDATES' || budget.reason === 'MAX_CONSECUTIVE_NO_IMPROVEMENT';
  };
  const cleanup = async () => {
    await removeCandidate(ctx.root, worktree, ctx.runTempRoot);
    state.worktree = null;
  };

  let actualPaths = (await changedPaths(worktree, parentSha)).filter((filename) => !helperPath(filename));
  const diffCheck = checkTaskFile(ctx.contract, actualPaths, proposal, claims);
  if (!diffCheck.accepted) {
    const decision = decisionForCandidateCheck((diffCheck.code ?? 'NO_CHANGE') as CandidateCheckCode);
    const failure: any = { ...diffCheck };
    ctx.ledger.append('gate.decision', ctx.runId, { iteration, decision, failure });
    outcome.iterations.push({ iteration, decision, failure });
    if (decision === 'ESCALATE' || decision === 'QUARANTINE') outcome.status = decision;
    state.failureCount += 1;
    state.noImprovementCount += 1;
    outcome.previous_failure_packet = publicFailurePacket(decision, failure);
    await cleanup();
    if (decision === 'ESCALATE' || decision === 'QUARANTINE' || countsReached()) return true;
    return false;
  }

  const candidateDiffBeforeEvidence = await diffHash(worktree, parentSha);
  const candidateEvidence: any = await collectEvidence({ root: worktree, artifactRoot: path.join(ctx.root, '.evofence'), contract: ctx.contract, holdout: ctx.holdout as any, runId: ctx.runId, iteration, deadlineAt: ctx.deadlineAt, phase: 'candidate', onProgress: ctx.onProgress as any });
  ctx.ledger.append('evidence.candidate', ctx.runId, { iteration, base_sha: parentSha, evidence: candidateEvidence });
  if (candidateEvidence.objective?.score === undefined) candidateEvidence.objective = null;

  actualPaths = (await changedPaths(worktree, parentSha)).filter((filename) => !helperPath(filename));
  const candidateDiffAfterEvidence = await diffHash(worktree, parentSha);
  const finalFileCheck = checkFinalCandidate(ctx.contract, actualPaths, proposal, claims, candidateDiffBeforeEvidence, candidateDiffAfterEvidence);
  if (!finalFileCheck.accepted) {
    const decision = decisionForCandidateCheck((finalFileCheck.code ?? 'NO_CHANGE') as CandidateCheckCode);
    const failure: any = { ...finalFileCheck };
    ctx.ledger.append('gate.decision', ctx.runId, { iteration, decision, failure, base_sha: parentSha });
    outcome.iterations.push({ iteration, decision, failure });
    if (decision === 'ESCALATE' || decision === 'QUARANTINE') outcome.status = decision;
    state.failureCount += 1;
    state.noImprovementCount += 1;
    outcome.previous_failure_packet = publicFailurePacket(decision, failure);
    await cleanup();
    if (decision === 'ESCALATE' || decision === 'QUARANTINE' || countsReached()) return true;
    return false;
  }

  const risk: any = assessRisk(actualPaths, proposal, ctx.contract);
  const baselineBundle = state.baselineEvidence ?? syntheticBaselineBundle(ctx, state.baselineScore);
  const evidenceJudgement = evaluateEvidenceGate({
    baseline: baselineBundle,
    candidate: candidateEvidence as EvidenceBundle,
    tolerance: ctx.contract.acceptance.hidden_regression_tolerance,
    direction: ctx.contract.objective.direction,
    min_delta: ctx.contract.objective.min_delta,
    require_objective_improvement: ctx.contract.acceptance.require_objective_improvement,
  });
  const verdict = verdictForEvidence(
    evidenceJudgement,
    risk,
    ctx.contract.acceptance.require_objective_improvement,
  );
  const candidateScore = typeof candidateEvidence.objective?.score === 'number' && Number.isFinite(candidateEvidence.objective.score)
    ? candidateEvidence.objective.score as number
    : null;
  const policyAfterEvidence = await verifyPolicyHashes(ctx, 'EVALUATION');
  const gateResult: any = policyAfterEvidence.drifted || !policyAfterEvidence.passed
    ? { decision: 'QUARANTINE', reason: policyAfterEvidence.reason ?? 'POLICY_CHANGED_DURING_EVALUATION' }
    : { ...verdict };
  const evidenceOk = evidenceJudgement.evidence_ok;
  ctx.ledger.append('gate.decision', ctx.runId, { iteration, ...gateResult, evidence_ok: evidenceOk, base_sha: parentSha });

  if (gateResult.decision !== 'ACCEPT') {
    outcome.iterations.push({ iteration, ...gateResult });
    if (gateResult.decision === 'ESCALATE' || gateResult.decision === 'QUARANTINE') outcome.status = gateResult.decision;
    state.failureCount += 1;
    state.noImprovementCount += 1;
    outcome.previous_failure_packet = publicFailurePacket(gateResult.decision, gateResult);
    await cleanup();
    if (outcome.status === 'ESCALATE' || outcome.status === 'QUARANTINE' || countsReached()) return true;
    return false;
  }

  const generationId = `g-${iterationId}`;
  const preCommitPaths = (await changedPaths(worktree, parentSha)).filter((filename) => !helperPath(filename));
  const preCommitDiffHash = await diffHash(worktree, parentSha);
  const preCommitCheck = checkFinalCandidate(ctx.contract, preCommitPaths, proposal, claims, candidateDiffAfterEvidence, preCommitDiffHash);
  if (!preCommitCheck.accepted) {
    const failure = { reason: 'PRECOMMIT_VALIDATION_FAILED', ...preCommitCheck };
    ctx.ledger.append('gate.decision', ctx.runId, { iteration, decision: 'QUARANTINE', failure, base_sha: parentSha });
    outcome.iterations.push({ iteration, decision: 'QUARANTINE', failure });
    outcome.status = 'QUARANTINE';
    outcome.previous_failure_packet = publicFailurePacket('QUARANTINE', failure);
    await cleanup();
    return true;
  }

  const acceptedSha = await commitCandidate(worktree, parentSha, generationId);
  const finalDiffHash = await diffHash(worktree, parentSha, acceptedSha);
  const committedPaths = (await changedPathsBetween(worktree, parentSha, acceptedSha)).filter((filename) => !helperPath(filename));
  const committedFileCheck = checkTaskFile(ctx.contract, committedPaths, proposal, claims);
  if (!committedFileCheck.accepted || finalDiffHash !== preCommitDiffHash) {
    const failure = {
      reason: 'COMMITTED_CANDIDATE_MISMATCH',
      ...(committedFileCheck.accepted ? {} : committedFileCheck),
      pre_commit_diff_sha256: preCommitDiffHash,
      committed_diff_sha256: finalDiffHash,
    };
    ctx.ledger.append('gate.decision', ctx.runId, { iteration, decision: 'QUARANTINE', failure, base_sha: parentSha });
    outcome.iterations.push({ iteration, decision: 'QUARANTINE', failure });
    outcome.status = 'QUARANTINE';
    outcome.previous_failure_packet = publicFailurePacket('QUARANTINE', failure);
    await cleanup();
    return true;
  }

  await pinGeneration(ctx.root, generationId, acceptedSha);
  ctx.ledger.recordGeneration({ generation_id: generationId, run_id: ctx.runId, sha: acceptedSha, parent_sha: parentSha, created_at: new Date().toISOString() });
  const improvement = typeof gateResult.improvement === 'number' && Number.isFinite(gateResult.improvement)
    ? gateResult.improvement
    : null;
  const record = { generation_id: generationId, sha: acceptedSha, parent_sha: parentSha, diff_sha256: finalDiffHash, objective_score: candidateScore, improvement };
  ctx.ledger.append('candidate.accepted', ctx.runId, { iteration, ...record, evidence_artifact: candidateEvidence.artifact, proposal_sha256: proposalDigest });
  state.activeGeneration = ctx.ledger.activeGeneration();
  state.activeSha = acceptedSha;
  state.baselineScore = candidateScore;
  state.baselineEvidence = candidateEvidence as EvidenceBundle;
  state.noImprovementCount = 0;
  outcome.iterations.push({ iteration, decision: 'ACCEPT', ...record } as any);
  outcome.active_generation = state.activeGeneration;
  ctx.onProgress({ type: 'candidate.accepted', iteration, generation_id: generationId, sha: acceptedSha, improvement });
  await cleanup();
  return false;
}
