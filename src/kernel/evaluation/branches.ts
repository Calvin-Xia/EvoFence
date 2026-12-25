/** A11: produce one entry per required branch, including missing/failed/cancelled attempts. */
import { decode } from '../../protocol/index.js';
import { bindingMismatches, checkBinding } from '../artifacts/index.js';
import { canonical, storeFail, storeOk } from '../store/index.js';
import type { StoreResult } from '../store/index.js';
import type { BranchEvidence, EvaluationContext, EvaluationGap, Registration, TaskContract, TaskEvidenceReport } from './types.js';

export function evaluateBranches(task: TaskContract, report: TaskEvidenceReport, context: EvaluationContext,
  issuer: Registration['issuer'], byRef: ReadonlyMap<string, EvaluationContext['evidence'][number]>): StoreResult<{
  readonly branches: readonly BranchEvidence[]; readonly gaps: readonly EvaluationGap[];
}> {
  const branches: BranchEvidence[] = [], gaps: EvaluationGap[] = [];
  const reported = new Map<string, BranchEvidence | null>();
  for (const branch of report.branchReport) {
    reported.set(branch.nodeId, reported.has(branch.nodeId) ? null : branch);
  }
  for (const nodeId of task.requiredBranches) {
    const candidate = reported.get(nodeId);
    const expected = context.branches.get(nodeId);
    const branch = candidate ?? {
      nodeId, binding: null, state: null, artifactRefs: [], decisionRef: null, gapReason: null,
    };
    let gapReason: string | null = null;
    if (!candidate) gapReason = candidate === undefined ? 'branch-missing' : 'branch-duplicate';
    else if (branch.binding === null || expected === undefined) gapReason = 'branch-binding-missing';
    else if (bindingMismatches(branch.binding, expected).length > 0 || expected.nodeId !== nodeId) gapReason = 'branch-binding-stale';
    else if (branch.state !== 'succeeded') {
      gapReason = `branch-state-${branch.state === null ? 'missing' : branch.state}`;
    } else if (branch.artifactRefs.length === 0 || branch.decisionRef === null) gapReason = 'branch-evidence-missing';
    else {
      const runs = new Map<string, string>();
      let hasDiff = false;
      for (const ref of [...branch.artifactRefs, branch.decisionRef]) {
        const bound = checkBinding(ref, { productKind: 'node-product', binding: expected, schema: ref.schema });
        if (!bound.ok) return storeFail(bound.error.code, 'branch observation does not match the current branch attempt');
        const key = canonical(ref);
        const item = byRef.get(key);
        if (!item?.bytes.trim()) gapReason = 'branch-bytes-missing';
        if (item && ref !== branch.decisionRef) {
          if (ref.schema.name === 'Receipt') runs.set(key, item.bytes);
          if (ref.schema.name === 'ActualDiff' && item.bytes.trim()) hasDiff = true;
        }
      }
      let observed = false;
      for (const bytes of runs.values()) {
        let input: unknown;
        try { input = JSON.parse(bytes); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; input = null; }
        const receipt = decode('Receipt', input);
        observed ||= receipt.ok && receipt.value.status === 'completed' && receipt.value.observability.length > 0
          && canonical(receipt.value.binding) === canonical(expected);
      }
      if (!observed) gapReason = 'branch-run-evidence-missing';
      if (task.scope.workspaceRef !== null && !hasDiff) gapReason = 'branch-diff-missing';
      const bytes = byRef.get(canonical(branch.decisionRef))?.bytes;
      if (bytes !== undefined) {
        let input: unknown;
        try { input = JSON.parse(bytes); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; input = null; }
        const decision = decode('DecisionRecord', input);
        if (!decision.ok || branch.decisionRef.schema.name !== 'DecisionRecord' || decision.value.kind !== 'task'
          || decision.value.outcome !== 'completed' || canonical(decision.value.issuer) !== canonical(issuer)
          || canonical(branch.decisionRef.producer) !== canonical(issuer)
          || canonical(decision.value.contractRef) !== canonical(report.contractRef)
          || canonical((decision.value.taskEvidenceRef as { binding: unknown }).binding) !== canonical(expected)
          || !decision.value.inputs.some(ref => runs.has(canonical(ref)))) {
          gapReason = 'branch-decision-invalid';
        }
      }
    }
    branches.push({ ...branch, gapReason });
    if (gapReason !== null) gaps.push({ gapReason, branchId: nodeId, refs: branch.artifactRefs,
      status: gapReason === 'branch-state-failed' || gapReason === 'branch-state-cancelled' ? 'failed' : 'unknown',
      repair: 'Collect the current branch products and evaluator decision; repair failed branches in a new attempt.' });
  }
  const required = new Set(task.requiredBranches);
  if (report.branchReport.some(b => !required.has(b.nodeId))) {
    gaps.push({ gapReason: 'branch-unexpected', branchId: null, refs: [], status: 'unknown',
      repair: 'Submit exactly the contract requiredBranches set, retaining every failed and cancelled entry.' });
  }
  return storeOk({ branches, gaps });
}
