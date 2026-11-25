import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryArtifactStore, createMemoryEventStore } from '../dist/storage/index.js';
import { canonical } from '../dist/kernel/store/index.js';
import { bindingFor, createSessionService, planRound } from '../dist/runtime/session/index.js';
import {
  candidateToAssetRevision,
  collectGeneration,
  compatible,
  createFeedbackStore,
  createLearningLoop,
  createPromotionService,
  dispatchGeneration,
  emptyRegistry,
  extractExperience,
  generationPrompt,
  globalState,
  loadFeedbackSnapshot,
  prepareGeneration,
  proposeDeterministically,
  qualification,
  recordDecision,
  recordUsage,
  registerStagedCandidate,
  retrieveContext,
  revisionDigest,
  saveFeedbackSnapshot,
  stageRevision,
} from '../dist/learning/index.js';
import { createRevocationService } from '../dist/evaluation/revocation/index.js';
import { normalCdf, statistics } from '../dist/evaluation/evolution/statistics.js';
import { harness, node, graph, usage } from './l2-runtime-support.test.js';
import { evidenceRef, outcome as policyOutcome, task } from './l2-policy-fixtures.js';

const hash = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const digest = { digest: hash };
const protocol = { namespace: 'evofence.runtime/1', schemaVersion: '1.1.0' };
const assetProtocol = { namespace: 'evofence.assets/1', schemaVersion: '1.0.0' };
const actor = (actorId, kind = 'kernel') => ({ actorId, kind, identityRef: null });
const unwrap = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const denied = (r, code) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.error.code, code); return r.error; };

const defaultLimits = {
  maxTraces: 8, maxTraceBytes: 4_000_000, maxEvents: 4000, maxPatterns: 32, maxCandidates: 5,
  maxCandidateBytes: 65536, maxTextChars: 300, maxInputTokens: 60000, maxOutputTokens: 4096,
  maxGenerationRequests: 2, maxGenerationMicros: 120,
};

function makeEnv(nowValue = 20) {
  let now = nowValue;
  let ordinal = 0;
  const artifacts = createMemoryArtifactStore({ digest });
  const journal = createMemoryEventStore({ digest });
  unwrap(journal.createSession({ sessionId: 'promotion-session', epoch: 1, protocol }));
  const issuers = {
    candidate: actor('candidate-service', 'evaluator'),
    promotion: actor('promotion-service'),
    activation: actor('activation-service'),
    revocation: actor('permission-root'),
  };
  const hostIssuer = actor('fixture-host-adapter', 'host-adapter');
  const monitorIssuer = actor('quality-monitor', 'evaluator');
  function artifact(bytes, name = 'Material', overrides = {}) {
    const id = `art-${++ordinal}`;
    const ref = {
      protocol, id, digest: hash(bytes), producer: actor('fixture-source'), binding: null,
      schema: { name, version: '1.1.0', digest: hash(name) }, location: `fixture:${id}`,
      visibility: 'internal', partition: 'train', expiresAt: null, ...overrides,
    };
    unwrap(artifacts.put(ref, bytes));
    return ref;
  }
  const source = artifact('train source', 'VisibleTaskTrace');
  const manifest = artifact('host manifest', 'HostManifest');
  const payload = artifact('model payload', 'ModelPayload');
  const protocolRef = artifact('eval protocol', 'EvaluationProtocol');
  const model = { providerModel: 'fixture/model', reasoningRequested: 'high', reasoningGuarantee: 'payload-only', payloadRef: payload };
  const scope = { workspaceRef: null, readResources: ['repo'], writeResources: ['project-staging'], artifactScopes: ['assets'], trustDomain: 'same-user' };
  const context = {
    hostId: 'fixture-host', hostVersion: '1', hostManifestRef: manifest, hostSessionId: 'host-session',
    model, repoId: 'repo-main', baseDigest: hash('base-commit-1'), taskId: 'task-auth-1', taskFamily: 'auth', scope, at: now,
  };
  const registryPorts = { digest, artifacts, issuers, authorize: () => ({ ok: true, value: true }) };
  const compat = (overrides = {}) => ({
    hosts: [{ hostId: context.hostId, version: context.hostVersion, manifestRef: manifest }],
    models: [model],
    repositories: [{ repoId: context.repoId, baseDigest: context.baseDigest }],
    taskIds: [context.taskId],
    protocolRef,
    ...overrides,
  });
  function buildRevision(assetId, revNum, contentText, dependencies = [], compatOverrides = {}) {
    const rev = {
      category: 'strategy', createdAt: 10, compatibility: compat(compatOverrides),
      candidate: {
        protocol: assetProtocol,
        asset: { protocol: assetProtocol, assetId, revision: revNum, digest: hash('placeholder'), scope, qualificationRef: null },
        kind: 'memory', contentRefs: [artifact(contentText, 'AssetContent', { visibility: 'internal' })],
        sourceTraces: [source], dependencies, hypothesis: `Hypothesis for ${assetId}: ${contentText.slice(0, 60)}`,
        qualification: 'staged', evaluationRef: null, expiresAt: null, revocationRef: null,
      },
    };
    rev.candidate.asset.digest = revisionDigest(rev, digest);
    return rev;
  }
  function makeEvaluation(rev, overrides = {}, jOverrides = {}) {
    const j = {
      cellStatus: 'complete', look: 'CONFIRMATORY_LOOK', verdict: 'positive', protocolRef,
      analysisRef: source, costBasis: 'measured-usage-estimate',
      guardrailCost: 'passed', guardrailWall: 'passed', guardrailTruncation: 'passed', ...jOverrides,
    };
    const receipt = {
      evaluationId: `eval-${++ordinal}`, candidate: rev.candidate.asset, baseDigest: context.baseDigest,
      dependencyRefs: rev.candidate.dependencies, protocolRef, dataSplitRefs: [source],
      hostManifestRefs: [manifest], modelBindings: [model], requiredJudgements: [j],
      usageComplete: true, evidenceRefs: [source], ...overrides,
    };
    const ref = artifact(canonical(receipt), 'EvaluationReceipt', { producer: actor('independent-evaluator', 'evaluator'), visibility: 'private' });
    return { receipt, ref, judgement: j };
  }
  function makeDecision(kind, rev, evalBundle, activationRef = null) {
    const outcome = kind === 'candidate' ? 'validated' : kind === 'promotion' ? 'promoted' : 'active';
    const issuer = issuers[kind];
    const rec = {
      protocol, decisionId: `${kind}-${++ordinal}`, kind, outcome, inputs: rev.candidate.contentRefs,
      contractRef: null, taskEvidenceRef: null,
      evaluationReceiptRef: kind === 'activation' ? null : (evalBundle?.ref ?? null), activationReceiptRef: activationRef,
      evaluatorVersion: kind === 'candidate' ? 'eval/1' : 'l4-promotion/1', evaluationProtocolRef: protocolRef,
      reasons: [], evidenceRefs: [], feedbackVisibility: 'internal', issuer,
      capabilityJudgement: kind === 'candidate' ? evalBundle.judgement : null,
    };
    return artifact(canonical(rec), 'DecisionRecord', { producer: issuer, visibility: 'private' });
  }
  function makeActivationReceipt(rev, evalRef, prevSnap, nextSnap, sessionId = context.hostSessionId) {
    const rec = {
      protocol, asset: rev.candidate.asset, hostSessionId: sessionId, scope,
      previousSnapshot: prevSnap, newSnapshot: nextSnap, actualStatus: 'active',
      authorizationRef: 'host-grant', evaluationRef: evalRef,
    };
    return artifact(canonical(rec), 'ActivationReceipt', { producer: hostIssuer });
  }
  function makeRule(ruleId, assets, hostSessionIds, authRef = 'host-grant') {
    const root = {
      grantId: `${ruleId}-root`, rootAuthorityRef: 'root-authority', parentGrantRef: null, actor: issuers.revocation,
      sessionId: 'promotion-session', nodeIds: ['activation-node'], scope,
      capabilities: ['asset.promote', 'host.activate', 'asset.revoke', 'host.cancel'],
      maxDelegationDepth: 3, expiresAt: 1000, revocationEpoch: 0, approvalRef: null,
    };
    return {
      ruleId, authorizationRef: authRef,
      hostSessionId: hostSessionIds[0], hostSessionIds,
      assets, allowTemporary: true,
      authority: {
        revokedEpoch: 0, root,
        parent: { ...root, grantId: `${ruleId}-parent`, parentGrantRef: root.grantId },
        task: scope,
        node: { nodeId: 'activation-node', scope, capabilities: ['asset.promote', 'host.activate', 'asset.revoke', 'host.cancel'] },
      },
    };
  }
  return {
    artifacts, journal, issuers, hostIssuer, monitorIssuer, source, manifest, payload, protocolRef,
    model, scope, context, registryPorts, compat, artifact, buildRevision, makeEvaluation, makeDecision,
    makeActivationReceipt, makeRule,
    retrievalScaffold: (goal = 'resolve failing check') => {
      const taskContract = task({ taskId: context.taskId, scope, authorityGrant: { ...task().authorityGrant, scope },
        requiredOutcomes: [policyOutcome({ description: goal })] });
      const baseInputs = {
        contractRef: { taskId: taskContract.taskId, version: taskContract.version, digest: hash(canonical(taskContract)) },
        binding: { sessionId: 'session-1', hostSessionId: context.hostSessionId,
          graph: { graphId: 'graph-1', revision: 1, digest: hash('graph') }, nodeId: 'retrieval-node',
          attemptId: 'retrieval-attempt', attemptOrdinal: 1, epoch: 1, baseDigest: context.baseDigest },
        nodeInputRefs: [], plan: { inputRefs: [], maxTokens: 60000, preserveHostResources: true, isolation: 'fresh' },
        artifacts: [], at: context.at,
      };
      const window = { windowTokens: 100000, reservedOutputTokens: 4096, hostInputTokens: 100, strategy: 'reject', excerptChars: 64 };
      return { taskContract, baseInputs, window };
    },
    getNow: () => now, setNow: v => { now = v; context.at = v; },
    grant: (grantId = 'host-grant') => ({
      grantId, rootAuthorityRef: 'root-authority', scope,
      budget: {
        poolId: 'fixture-pool', category: 'development', authorizationRef: null,
        maxRequests: 0, maxInputTokens: 0, maxOutputTokens: 0, maxUsdMicros: 0,
        maxWallMs: 100, maxConcurrentRequests: 2, priceRef: null, missingUsagePolicy: 'retain-reservation',
      },
      issuedEpoch: 1, expiresAt: 1000, remainingDepth: 1, maxConcurrency: 2, revocationEpoch: 0, revoked: false,
    }),
  };
}

// 1. Proposals & Trace Mining
test('1.1 trace.ts preserves bounded redacted failure context while blocking private/final/non-train leaks', () => {
  const artifacts = createMemoryArtifactStore({ digest });
  const rows = [
    { type: 'tool-result', toolName: 'bash', ok: false, exitCode: 124, errorCode: 'E_TIMEOUT', phase: 'verify',
      summary: 'command failed while token=abc123 sk-livekey99 secret password leak test' },
    { type: 'tool-result', toolName: 'bash', ok: true, phase: 'verify', summary: 'retry passed with shorter timeout' },
    { type: 'phase', phase: 'patch-apply', status: 'failed', reason: 'merge conflict in api_key_handler' },
    { type: 'phase', phase: 'patch-apply', status: 'completed', summary: 'cleanly applied patch' },
    { type: 'check', label: 'lint:focused', checkName: 'lint:focused', code: 1, errorCode: 'E_LINT', detail: 'unused import https://user:pass@host/repo' },
    { type: 'check', label: 'lint:focused', checkName: 'lint:focused', code: 0 },
    { type: 'final-result', message: 'FINAL_SENTINEL should never appear', score: 100 },
  ];
  const traceBytes = rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  const ref = {
    protocol, id: 'trace-1', digest: hash(traceBytes), producer: actor('trace-gen', 'host-adapter'), binding: null,
    schema: { name: 'VisibleTaskTrace', version: '1.0.0', digest: hash('VisibleTaskTrace') },
    location: 'fixture:trace-1', visibility: 'internal', partition: 'train', expiresAt: null,
  };
  unwrap(artifacts.put(ref, traceBytes));
  const sel = [{
    ref, expectation: { productKind: 'pre-source', schema: ref.schema, binding: null },
    scope: { projectId: 'proj', hostId: 'fixture-host', modelId: 'fixture/model', taskId: 'task-auth-1' },
    grade: 'native-fixture', whyVisible: 'training trace',
  }];
  const exp = unwrap(extractExperience(sel, { ...defaultLimits, maxTextChars: 120 }, 1000, { artifacts, digest }));
  assert.equal(exp.traces[0].events.length, 6);
  const toolPat = exp.patterns.find(p => p.facet === 'tool-execution');
  const phasePat = exp.patterns.find(p => p.facet === 'phase-execution');
  const checkPat = exp.patterns.find(p => p.facet === 'visible-check');
  assert.ok(toolPat && phasePat && checkPat);
  assert.equal(toolPat.failureContexts[0].toolName, 'bash');
  assert.equal(toolPat.failureContexts[0].exitCode, 124);
  assert.equal(toolPat.failureContexts[0].errorCode, 'E_TIMEOUT');
  assert.equal(toolPat.failureContexts[0].phase, 'verify');
  assert.ok(toolPat.failureContexts[0].summary.includes('[redacted]'));
  assert.ok(!toolPat.failureContexts[0].summary.includes('sk-livekey99'));
  assert.ok(!checkPat.failureContexts[0].summary.includes('user:pass@host'));
  assert.ok(!JSON.stringify(exp).includes('FINAL_SENTINEL'));

  const cands = unwrap(proposeDeterministically(exp, { artifacts, digest }));
  assert.ok(cands.some(c => c.hypothesis.intervention.includes('E_TIMEOUT') || c.content.includes('bash')));

  // Reject private/non-train and nested restricted metadata
  const devRef = { ...ref, id: 'trace-dev', partition: 'dev' };
  unwrap(artifacts.put(devRef, traceBytes));
  denied(extractExperience([{ ...sel[0], ref: devRef }], defaultLimits, 1000, { artifacts, digest }), 'EFK_EVALUATION_PROTOCOL_MISMATCH');

  const privRef = { ...ref, id: 'trace-priv', visibility: 'private' };
  unwrap(artifacts.put(privRef, traceBytes));
  denied(extractExperience([{ ...sel[0], ref: privRef }], defaultLimits, 1000, { artifacts, digest }), 'EFK_PRIVACY_VIOLATION');

  const nestedBytes = `${JSON.stringify({ type: 'tool', toolName: 'bash', ok: false, meta: { visibility: 'held-out' } })}\n`;
  const nestedRef = { ...ref, id: 'trace-nested', digest: hash(nestedBytes) };
  unwrap(artifacts.put(nestedRef, nestedBytes));
  denied(extractExperience([{ ...sel[0], ref: nestedRef }], defaultLimits, 1000, { artifacts, digest }), 'EFK_PRIVACY_VIOLATION');
});

test('1.2 multi-request generation + provider-live grade + candidateToAssetRevision & registerStagedCandidate', async () => {
  const env = makeEnv(1000);
  const traceBytes = [
    JSON.stringify({ type: 'check', label: 'unit:auth', code: 1, errorCode: 'E_AUTH', summary: 'token expired' }),
    JSON.stringify({ type: 'check', label: 'unit:auth', code: 0 }),
  ].join('\n') + '\n';
  const traceRef = env.artifact(traceBytes, 'VisibleTaskTrace');
  const sel = [{
    ref: traceRef, expectation: { productKind: 'pre-source', schema: traceRef.schema, binding: null },
    scope: { projectId: 'proj', hostId: env.context.hostId, modelId: env.model.providerModel, taskId: env.context.taskId },
    grade: 'provider-live', whyVisible: 'visible train trace',
  }];
  const ports = { artifacts: env.artifacts, digest };
  const exp = unwrap(extractExperience(sel, defaultLimits, 1000, ports));
  const drafts = unwrap(proposeDeterministically(exp, ports)).map(({ patternId, category, hypothesis, conditions, support, counterexamples, content }) =>
    ({ patternId, category, hypothesis, conditions, support, counterexamples, content }));

  const outputSchema = { name: 'CandidateDrafts', version: '1.0.0', digest: hash('CandidateDrafts') };
  const n1 = node('learner1', { terminal: true, outputSchemas: [outputSchema] });
  const n2 = node('learner2', { terminal: true, outputSchemas: [outputSchema] });
  n1.termination.maxAttempts = 1; n2.termination.maxAttempts = 1;
  const h = harness({ spec: graph({ nodes: [n1, n2] }),
    budget: { maxUsdMicros: 800, priceRef: traceRef } });
  h.seed.reservePerRequest = 40;
  h.artifacts = createMemoryArtifactStore({ digest });
  h.ports.artifacts = h.artifacts;
  unwrap(h.artifacts.put(traceRef, traceBytes));
  const promptStr = generationPrompt(exp);
  const promptRef = { ...traceRef, id: 'gen-prompt', schema: { ...traceRef.schema, name: 'CandidateGenerationInput' }, digest: hash(promptStr), location: 'fixture:gen-prompt' };
  const plan = unwrap(prepareGeneration(exp, promptRef, { count: s => Math.ceil(s.length / 4), hostInputTokens: 10 }, { artifacts: h.artifacts, digest }));
  h.seed.operations.learner1 = plan.operation;
  h.seed.operations.learner2 = plan.operation;
  h.ports.store = createMemoryEventStore({ digest });
  const service = createSessionService(h.ports);
  unwrap(service.create({ ...h.seed, epoch: 1, protocol }));
  const rawOutput = canonical(drafts);
  const provEvidence = evidenceRef();
  h.ports.host.execute = async ({ effect }) => {
    const outRef = { ...traceRef, id: `drafts-${effect.effectId}`, digest: hash(rawOutput), schema: outputSchema, binding: effect.binding, location: `fixture:${effect.effectId}` };
    unwrap(h.artifacts.put(outRef, rawOutput));
    return { ok: true, value: {
      protocol, receiptId: `r-${effect.effectId}`, effectId: effect.effectId, hostInvocationId: `inv-${effect.effectId}`,
      binding: effect.binding, status: 'completed', artifactRefs: [outRef],
      usage: [usage(effect.reservationRef, { source: 'provider', evidenceRefs: [provEvidence], estimatedUsdMicros: effect.binding.nodeId === 'learner1' ? 35 : 40 })],
      observability: ['provider'], error: null,
    } };
  };
  const plannedState = unwrap(service.read(h.seed.sessionId));
  const admissions = Object.fromEntries(h.seed.graph.spec.nodes.map(n => [n.nodeId,
    h.ports.policy.inspect(h.seed, n, bindingFor(plannedState, h.seed, n.nodeId), 1000)]));
  const batch = unwrap(planRound(plannedState, h.seed, { ...h.ports, now: 1000 }, admissions, 'plan-multi'));
  unwrap(h.ports.store.append({ sessionId: h.seed.sessionId, requestId: 'plan-multi',
    expectedRevision: plannedState.revision, epoch: plannedState.epoch, ...batch }));
  const effectIds = batch.effects.map(e => e.effectId);
  assert.equal(effectIds.length, 2);

  // Too tight budget over sum of reservations (80 > 79) must fail before dispatch too
  denied(await dispatchGeneration({ ...exp, limits: { ...defaultLimits, maxGenerationMicros: 79 } }, [plan, plan], h.seed, effectIds, 1000,
    { artifacts: h.artifacts, digest, sessions: service }), 'EFK_BUDGET_NOT_AUTHORIZED');
  // Valid multi-request dispatch & collection detects provider-live grade and sums micros
  const multi = unwrap(await dispatchGeneration(exp, [plan, plan], h.seed, effectIds, 1000, { artifacts: h.artifacts, digest, sessions: service }));
  assert.equal(multi[0].generation.method, 'host-effect');
  assert.equal(multi[0].generation.requests, 2);
  assert.equal(multi[0].generation.reservedMicros, 80);
  assert.equal(multi[0].generation.estimatedUsdMicros, 75);
  assert.equal(multi[0].generation.grade, 'provider-live');
  assert.deepEqual(multi[0].generation.effectIds, effectIds);

  // Convert CandidateSpec -> AssetRevision & stage in registry
  const revision = unwrap(candidateToAssetRevision(multi[0], {
    assetId: 'auth-fix', revision: 1, scope: env.scope, compatibility: env.compat(), createdAt: 20,
  }, ports));
  const { registry: reg, revision: regRev } = unwrap(registerStagedCandidate(emptyRegistry(), multi[0], {
    assetId: 'auth-fix', revision: 1, scope: env.scope, compatibility: env.compat(), createdAt: 20,
  }, ports, env.registryPorts));
  assert.equal(globalState(reg, revision.candidate.asset), 'staged');
  assert.equal(regRev.candidate.asset.digest, revision.candidate.asset.digest);

  // Scope mismatch rejected cleanly
  denied(candidateToAssetRevision(multi[0], {
    assetId: 'auth-fix', scope: env.scope, compatibility: env.compat({ taskIds: ['other-task'] }), createdAt: 20,
  }, ports), 'EFK_ASSET_SCOPE_DENIED');
});

// 2. Compatibility, Qualification, and Decisions
test('2.1 flexible repo-scoped / wildcard / family compatibility works while strict defaults stay strict', () => {
  const env = makeEnv(20);
  const strictRev = env.buildRevision('strict-asset', 1, 'strict content');
  const flexRev = env.buildRevision('flex-asset', 1, 'flex content', [], {
    repositories: [{ repoId: 'repo-main', baseDigest: null }],
    taskIds: ['auth-*'],
    taskFamilies: ['auth'],
    policy: { repository: 'repo-scoped', task: 'family', host: 'host-id', model: 'provider-model' },
  });
  const shiftedContext = {
    ...env.context,
    baseDigest: hash('new-git-commit-99'),
    taskId: 'auth-token-refresh',
    taskFamily: 'auth',
    hostVersion: '2',
    model: { ...env.model, reasoningRequested: 'low' },
  };
  assert.equal(compatible(strictRev, env.context), true);
  assert.equal(compatible(strictRev, shiftedContext), false);
  assert.equal(compatible(flexRev, shiftedContext), true);
  // Different repoId or non-matching task family/prefix still rejected!
  assert.equal(compatible(flexRev, { ...shiftedContext, repoId: 'other-repo' }), false);
  assert.equal(compatible(flexRev, { ...shiftedContext, taskId: 'billing-1', taskFamily: 'billing' }), false);
});

test('2.2 qualification active vs promoted, cross-revision snapshot chain, and trial non-RCT mode', () => {
  const env = makeEnv(20);
  const rev1 = env.buildRevision('chain-asset', 1, 'v1 body');
  const rev2 = env.buildRevision('chain-asset', 2, 'v2 body');
  let reg = unwrap(stageRevision(emptyRegistry(), rev1, env.registryPorts));
  reg = unwrap(stageRevision(reg, rev2, env.registryPorts));
  const ev1 = env.makeEvaluation(rev1);
  reg = unwrap(recordDecision(reg, { asset: rev1.candidate.asset, decisionRef: env.makeDecision('candidate', rev1, ev1), context: env.context, at: 20 }, env.registryPorts));
  reg = unwrap(recordDecision(reg, { asset: rev1.candidate.asset, decisionRef: env.makeDecision('promotion', rev1, ev1), context: env.context, at: 20 }, env.registryPorts));

  // Promoted but not activated: state is 'promoted', eligible true, usable false
  const qPromoted = unwrap(qualification(reg, rev1.candidate.asset, env.context));
  assert.equal(qPromoted.state, 'promoted'); assert.equal(qPromoted.eligible, true); assert.equal(qPromoted.usable, false);

  const baseSnap = env.artifact('base-snap', 'HostSnapshot');
  const snap1 = env.artifact('snap-1', 'HostSnapshot');
  const snap2 = env.artifact('snap-2', 'HostSnapshot');
  const act1 = env.makeActivationReceipt(rev1, ev1.ref, baseSnap, snap1, env.context.hostSessionId);
  reg = unwrap(recordDecision(reg, { asset: rev1.candidate.asset, decisionRef: env.makeDecision('activation', rev1, ev1, act1), context: env.context, at: 20 }, env.registryPorts));
  assert.equal(globalState(reg, rev1.candidate.asset), 'active');
  assert.equal(unwrap(qualification(reg, rev1.candidate.asset, env.context)).state, 'active');
  assert.equal(unwrap(qualification(reg, rev1.candidate.asset, env.context)).usable, true);
  // Different hostSessionId must NOT see asset as active/usable!
  const qOtherSess = unwrap(qualification(reg, rev1.candidate.asset, { ...env.context, hostSessionId: 'other-session' }));
  assert.equal(qOtherSess.state, 'promoted'); assert.equal(qOtherSess.eligible, true); assert.equal(qOtherSess.usable, false);

  // Promote rev2 and test cross-revision snapshot chain enforcement
  const ev2 = env.makeEvaluation(rev2);
  reg = unwrap(recordDecision(reg, { asset: rev2.candidate.asset, decisionRef: env.makeDecision('candidate', rev2, ev2), context: env.context, at: 20 }, env.registryPorts));
  reg = unwrap(recordDecision(reg, { asset: rev2.candidate.asset, decisionRef: env.makeDecision('promotion', rev2, ev2), context: env.context, at: 20 }, env.registryPorts));
  const brokenAct2 = env.makeActivationReceipt(rev2, ev2.ref, baseSnap, snap2, env.context.hostSessionId);
  denied(recordDecision(reg, { asset: rev2.candidate.asset, decisionRef: env.makeDecision('activation', rev2, ev2, brokenAct2), context: env.context, at: 20 }, env.registryPorts),
    'EFK_ARTIFACT_BINDING_MISMATCH');
  const validAct2 = env.makeActivationReceipt(rev2, ev2.ref, snap1, snap2, env.context.hostSessionId);
  reg = unwrap(recordDecision(reg, { asset: rev2.candidate.asset, decisionRef: env.makeDecision('activation', rev2, ev2, validAct2), context: env.context, at: 20 }, env.registryPorts));
  assert.equal(unwrap(qualification(reg, rev2.candidate.asset, env.context)).state, 'active');

  // Non-RCT trial mode allows exploratory_only while keeping CONFIRMATORY_LOOK strict
  const trialRev = env.buildRevision('trial-asset', 1, 'trial body');
  reg = unwrap(stageRevision(reg, trialRev, env.registryPorts));
  const trialEval = env.makeEvaluation(trialRev, {}, { look: 'other', verdict: 'exploratory_only', guardrailCost: 'unknown' });
  const trialCandDec = env.makeDecision('candidate', trialRev, trialEval);
  denied(recordDecision(reg, { asset: trialRev.candidate.asset, decisionRef: trialCandDec, context: env.context, at: 20 }, env.registryPorts),
    'EFK_ASSET_QUALIFICATION_INVALID');
  const trial = { mode: 'trial', trialExpiresAt: 30, context: env.context, at: 20, asset: trialRev.candidate.asset };
  denied(recordDecision(reg, { ...trial, trialExpiresAt: undefined, decisionRef: trialCandDec }, env.registryPorts), 'EFK_SCHEMA_INVALID');
  reg = unwrap(recordDecision(reg, { ...trial, decisionRef: trialCandDec }, env.registryPorts));
  assert.equal(globalState(reg, trialRev.candidate.asset), 'validated');
  const trialPromotion = env.makeDecision('promotion', trialRev, trialEval);
  denied(recordDecision(reg, { ...trial, trialExpiresAt: 40, decisionRef: trialPromotion }, env.registryPorts), 'EFK_ASSET_SCOPE_DENIED');
  reg = unwrap(recordDecision(reg, { ...trial, decisionRef: trialPromotion }, env.registryPorts));
  const trialActivation = env.makeActivationReceipt(trialRev, trialEval.ref, baseSnap, snap1);
  reg = unwrap(recordDecision(reg, { ...trial, decisionRef: env.makeDecision('activation', trialRev, trialEval, trialActivation) }, env.registryPorts));
  const persisted = JSON.parse(canonical(reg));
  assert.equal(persisted.history.at(-1).decisionMode, 'trial');
  assert.equal(persisted.history.at(-1).expiresAt, 30);
  assert.equal(unwrap(qualification(persisted, trial.asset, env.context)).usable, false);
  assert.equal(unwrap(qualification(persisted, trial.asset, { ...env.context, at: 29 }, undefined, 'trial')).usable, true);
  assert.equal(unwrap(qualification(persisted, trial.asset, { ...env.context, at: 30 }, undefined, 'trial')).usable, false);
  assert.equal(unwrap(qualification(persisted, trial.asset, { ...env.context, hostSessionId: 'other' }, undefined, 'trial')).usable, false);

  // CONFIRMATORY_LOOK cannot pass with unknown guardrail or exploratory verdict even under mode='trial'
  const badConfRev = env.buildRevision('bad-conf', 1, 'bad conf');
  reg = unwrap(stageRevision(reg, badConfRev, env.registryPorts));
  const badConfEval = env.makeEvaluation(badConfRev, {}, { look: 'CONFIRMATORY_LOOK', verdict: 'exploratory_only' });
  denied(recordDecision(reg, { asset: badConfRev.candidate.asset, decisionRef: env.makeDecision('candidate', badConfRev, badConfEval), context: env.context, at: 20, mode: 'trial', trialExpiresAt: 30 }, env.registryPorts),
    'EFK_ASSET_QUALIFICATION_INVALID');
});

// 3. Retrieval Auto-Hydration, requireActive, Ranking, and Persisted Feedback
test('3.1 retrieval auto-hydrates materials, filters requireActive, ranks by relevance+active+feedback and persists metrics', () => {
  const env = makeEnv(20);
  const shortIrrel = env.buildRevision('short-misc', 1, 'ok tip');
  const relPromoted = env.buildRevision('rel-promoted', 1, 'typescript compiler cache strategy retry backoff');
  const relActive = env.buildRevision('rel-active', 1, 'typescript compiler incremental cache invalidation fix');
  const relBoosted = env.buildRevision('rel-boosted', 1, 'typescript compiler cache verification longer diagnostic rule');

  let reg = emptyRegistry();
  for (const rev of [shortIrrel, relPromoted, relActive, relBoosted]) {
    reg = unwrap(stageRevision(reg, rev, env.registryPorts));
    const ev = env.makeEvaluation(rev);
    reg = unwrap(recordDecision(reg, { asset: rev.candidate.asset, decisionRef: env.makeDecision('candidate', rev, ev), context: env.context, at: 20 }, env.registryPorts));
    reg = unwrap(recordDecision(reg, { asset: rev.candidate.asset, decisionRef: env.makeDecision('promotion', rev, ev), context: env.context, at: 20 }, env.registryPorts));
    if (rev === relActive || rev === relBoosted) {
      const s0 = env.artifact(`prev-${rev.candidate.asset.assetId}`, 'HostSnapshot');
      const s1 = env.artifact(`next-${rev.candidate.asset.assetId}`, 'HostSnapshot');
      const act = env.makeActivationReceipt(rev, ev.ref, s0, s1);
      reg = unwrap(recordDecision(reg, { asset: rev.candidate.asset, decisionRef: env.makeDecision('activation', rev, ev, act), context: env.context, at: 20 }, env.registryPorts));
    }
  }
  const { taskContract, baseInputs, window } = env.retrievalScaffold('fix typescript compiler cache misses');
  const retrievalPorts = { artifacts: env.artifacts, digest, tokenizer: { id: 'char4', countTokens: t => Math.ceil(t.length / 4) } };

  // Auto-hydrate without supplying materials; requireActive filters out promoted-only entries
  const onlyActive = unwrap(retrieveContext({
    registry: reg, context: env.context, taskContract, role: 'executor', baseInputs,
    autoHydrate: true, query: 'typescript compiler cache',
    window,
    budget: { maxAssets: 2, maxAddedTokens: 500 },
  }, retrievalPorts));
  assert.equal(onlyActive.mode, 'candidate');
  const pickedIds = onlyActive.candidate.assets.map(a => a.assetId);
  assert.equal(pickedIds.length, 2);
  assert.ok(!pickedIds.includes('short-misc'));
  assert.ok(!pickedIds.includes('rel-promoted'));

  // Persist negative feedback on relActive and positive feedback on relBoosted, save/reload snapshot, verify ranking updates
  const store = createFeedbackStore();
  unwrap(recordUsage(onlyActive, [
    { asset: onlyActive.candidate.assets.find(a => a.assetId === 'rel-active'), disposition: 'ignored', reason: 'stale tip' },
    { asset: onlyActive.candidate.assets.find(a => a.assetId === 'rel-boosted'), disposition: 'used', reason: 'resolved compiler error' },
  ], { store, at: 25, artifacts: env.artifacts, snapshotRef: {
    protocol, id: 'fb-snap-rec', digest: hash('{}'), producer: actor('feedback-mgr'), binding: null,
    schema: { name: 'FeedbackSnapshot', version: '1.1.0', digest: hash('FeedbackSnapshot') },
    location: 'fixture:fb-snap-rec', visibility: 'private', partition: 'train', expiresAt: null,
  }, digest }));
  const savedRef = saveFeedbackSnapshot(store, env.artifacts, {
    protocol, id: 'fb-snap', digest: hash('{}'), producer: actor('feedback-mgr'), binding: null,
    schema: { name: 'FeedbackSnapshot', version: '1.1.0', digest: hash('FeedbackSnapshot') },
    location: 'fixture:fb-snap', visibility: 'private', partition: 'train', expiresAt: null,
  }, digest);
  const reloaded = unwrap(loadFeedbackSnapshot(env.artifacts, unwrap(savedRef)));
  assert.equal(reloaded.get(relBoosted.candidate.asset).usedCount, 1);
  assert.equal(reloaded.get(relActive.candidate.asset).ignoredCount, 1);

  const afterFeedback = unwrap(retrieveContext({
    registry: reg, context: env.context, taskContract, role: 'executor', baseInputs,
    autoHydrate: true, requireActive: false, query: 'typescript compiler cache', feedback: reloaded,
    window,
    budget: { maxAssets: 1, maxAddedTokens: 500 },
  }, retrievalPorts));
  assert.equal(afterFeedback.candidate.assets[0].assetId, 'rel-boosted');
});

// 4. First-Activation Rollback & Multi-Session Revocation + Hooks
test('4.1 multi-session revocation, cross-session cancellation, session invalidation hooks & changedIds, plus post-base reactivation', async () => {
  const env = makeEnv(20);
  const rootRev = env.buildRevision('shared-skill', 1, 'root shared instruction');
  const derivRev = env.buildRevision('derived-skill', 1, 'derived instruction', [rootRev.candidate.asset]);
  const replaceRev = env.buildRevision('shared-skill', 2, 'fixed replacement');

  let reg = unwrap(stageRevision(emptyRegistry(), rootRev, env.registryPorts));
  reg = unwrap(stageRevision(reg, derivRev, env.registryPorts));
  reg = unwrap(stageRevision(reg, replaceRev, env.registryPorts));

  const evRoot = env.makeEvaluation(rootRev);
  const evDeriv = env.makeEvaluation(derivRev);
  const evReplace = env.makeEvaluation(replaceRev);

  reg = unwrap(recordDecision(reg, { asset: rootRev.candidate.asset, decisionRef: env.makeDecision('candidate', rootRev, evRoot), context: env.context, at: 20 }, env.registryPorts));
  reg = unwrap(recordDecision(reg, { asset: derivRev.candidate.asset, decisionRef: env.makeDecision('candidate', derivRev, evDeriv), context: env.context, at: 20 }, env.registryPorts));
  reg = unwrap(recordDecision(reg, { asset: replaceRev.candidate.asset, decisionRef: env.makeDecision('candidate', replaceRev, evReplace), context: env.context, at: 20 }, env.registryPorts));

  const ruleAlpha = env.makeRule('rule-alpha', [rootRev.candidate.asset, replaceRev.candidate.asset], ['session-alpha']);
  const ruleBeta = env.makeRule('rule-beta', [rootRev.candidate.asset, derivRev.candidate.asset], ['session-beta']);
  const ruleWildcard = env.makeRule('rule-wild', [rootRev.candidate.asset], ['*']);
  const grant = env.grant();

  let allowExec = true;
  let releasePendingExec;
  const pendingStarted = new Promise(resolve => { releasePendingExec = resolve; });
  const pendingWaiters = [];
  const receipts = new Map();
  let ordinal = 0;

  const host = {
    async observe() {
      return { ok: true, value: { host: 'fixture-host', idle: true,
        capabilities: { nativeSessionBinding: { status: 'verified' }, settledAndIdle: { status: 'verified' } },
        cancellation: 'unknown', recovery: 'unknown', isolation: 'same-user', boardOwners: [] } };
    },
    async execute({ effect }) {
      const targetSnap = effect.inputRefs.find(r => r.schema.name === 'HostSnapshot') ?? env.artifact(`snap-${++ordinal}`, 'HostSnapshot');
      if (effect.effectId === 'effect:beta-deriv') {
        releasePendingExec();
        await new Promise(resolve => pendingWaiters.push(resolve));
        if (!allowExec) return { ok: false, error: { code: 'EFK_ACTIVATION_UNCONFIRMED', message: 'cancelled before completion', retry: 'never', refs: [], visibility: 'internal' } };
      }
      const act = {
        protocol, asset: effect.payload.assetRef, hostSessionId: effect.binding.hostSessionId, scope: env.scope,
        previousSnapshot: effect.payload.previousSnapshot, newSnapshot: targetSnap, actualStatus: 'active',
        authorizationRef: 'host-grant',
        evaluationRef: effect.payload.assetRef.revision === 2 ? evReplace.ref :
          effect.payload.assetRef.assetId === 'derived-skill' ? evDeriv.ref : evRoot.ref,
      };
      const actRef = env.artifact(canonical(act), 'ActivationReceipt', { producer: env.hostIssuer });
      const receipt = {
        protocol, receiptId: `rcpt-${++ordinal}`, effectId: effect.effectId, hostInvocationId: `inv-${effect.effectId}`,
        binding: effect.binding, status: 'completed', artifactRefs: [actRef], usage: [], observability: ['test-host'], error: null,
      };
      receipts.set(effect.effectId, receipt);
      return { ok: true, value: receipt };
    },
    async reconcile({ targetIds }) {
      return { ok: true, value: targetIds.map(id => {
        const r = receipts.get(id);
        return { effectId: id, verdict: r ? 'resolved' : 'not-executed', receipt: r ?? null, error: null };
      }) };
    },
    async cancel({ targetIds }) {
      allowExec = false;
      for (const w of pendingWaiters) w();
      return { ok: true, value: { status: 'cancelled', targets: targetIds.map(id => ({ targetId: id, confirmation: 'native-ack', observability: ['ack'] })), error: null } };
    },
    async context() { return { ok: false, error: { code: 'EFK_CAPABILITY_UNSUPPORTED', message: 'unused', retry: 'never', refs: [], visibility: 'internal' } }; },
    async usage() { return { ok: false, error: { code: 'EFK_CAPABILITY_UNSUPPORTED', message: 'unused', retry: 'never', refs: [], visibility: 'internal' } }; },
  };

  const ruleMap = new Map([['rule-alpha', ruleAlpha], ['rule-beta', ruleBeta], ['rule-wild', ruleWildcard]]);
  const promoPorts = {
    sessionId: 'promotion-session', journal: env.journal, registry: env.registryPorts, host,
    clock: { now: env.getNow }, hostIssuer: env.hostIssuer,
    policy: {
      rule: id => ({ ok: true, value: ruleMap.get(id) ?? null }),
      grant: id => ({ ok: true, value: id === 'host-grant' ? grant : null }),
      verifyLease: (e, at) => e.leases.every(l => l.epoch === e.binding.epoch && l.expiresAt > at) ? { ok: true, value: true } : { ok: false, error: { code: 'EFK_LEASE_STALE', message: 'stale', retry: 'never', refs: [], visibility: 'internal' } },
    },
  };
  const promo = createPromotionService(promoPorts);
  const baseA = env.artifact('base-alpha', 'HostSnapshot');
  const baseB = env.artifact('base-beta', 'HostSnapshot');
  unwrap(await promo.initialize(reg, [
    { pointerId: 'ptr-alpha', version: 0, hostSessionId: 'session-alpha', scope: env.scope, active: null, promoted: null, snapshot: baseA },
    { pointerId: 'ptr-beta', version: 0, hostSessionId: 'session-beta', scope: env.scope, active: null, promoted: null, snapshot: baseB },
  ]));

  const ctxAlpha = { ...env.context, hostSessionId: 'session-alpha' };
  const ctxBeta = { ...env.context, hostSessionId: 'session-beta' };
  const makeEff = (rec, overrideId) => ({
    protocol, effectId: overrideId ?? `effect:${rec.promotionId}`, idempotencyKey: `idem:${overrideId ?? rec.promotionId}`,
    binding: { sessionId: 'promotion-session', hostSessionId: rec.context.hostSessionId, graph: { graphId: 'g', revision: 1, digest: hash('g') },
      nodeId: 'activation-node', attemptId: `att:${rec.promotionId}`, attemptOrdinal: 1, epoch: 1, baseDigest: env.context.baseDigest },
    authorityRef: 'host-grant', reservationRef: null,
    leases: [{ resourceId: 'assets', ownerClaimId: `c:${rec.promotionId}`, epoch: 1, fencingToken: 1, expiresAt: 1000 }],
    inputRefs: rec.targetSnapshot ? [rec.targetSnapshot] : [], deadline: 900, kind: 'host.activate',
    payload: { context: null, toolName: null, argumentsRef: null, graphRef: null, targetIds: [],
      assetRef: rec.asset, previousSnapshot: rec.previous.snapshot, deliveryGuarantee: 'none' },
  });

  // Activate root on alpha (first activation) and root on beta (first activation), then start in-flight derivative on beta
  const pA = unwrap(await promo.promote({ requestId: 'p-alpha', expected: unwrap(promo.inspect()).pointers[0], asset: rootRev.candidate.asset, evaluationRefs: [evRoot.ref], ruleId: 'rule-alpha', temporary: false, context: ctxAlpha }));
  unwrap(await promo.activate({ promotionId: pA.promotionId, effect: makeEff(pA) }));
  const pB = unwrap(await promo.promote({ requestId: 'p-beta', expected: unwrap(promo.inspect()).pointers[1], asset: rootRev.candidate.asset, evaluationRefs: [evRoot.ref], ruleId: 'rule-beta', temporary: false, context: ctxBeta }));
  unwrap(await promo.activate({ promotionId: pB.promotionId, effect: makeEff(pB) }));
  const pBDeriv = unwrap(await promo.promote({ requestId: 'p-beta-deriv', expected: unwrap(promo.inspect()).pointers[1], asset: derivRev.candidate.asset, evaluationRefs: [evDeriv.ref], ruleId: 'rule-beta', temporary: false, context: ctxBeta }));
  const inFlightPromise = promo.activate({ promotionId: pBDeriv.promotionId, effect: makeEff(pBDeriv, 'effect:beta-deriv') });
  await pendingStarted;

  const sigVal = { asset: rootRev.candidate.asset, context: ctxAlpha, source: 'dev', metric: 'task_success', value: 0.2, measuredAt: 20 };
  const sigRef = env.artifact(canonical(sigVal), 'QualitySignal', { producer: env.monitorIssuer, partition: 'dev', visibility: 'private' });
  const hookEvents = [];
  const revSvc = createRevocationService({
    promotion: promoPorts, monitorIssuer: env.monitorIssuer,
    signalInventory: () => ({ ok: true, value: [sigRef] }),
    verifySignal: () => ({ ok: true, value: true }),
    policy: () => ({ ok: true, value: { minimums: { task_success: 0.8 }, maxAgeMs: 100, requireQuality: false } }),
    restoreEffect: rec => ({ ok: true, value: makeEff(rec) }),
    onSessionInvalidated: ev => { hookEvents.push(ev); },
  });

  // Also subscribe via .onSessionInvalidated method
  const subEvents = [];
  revSvc.onSessionInvalidated(ev => { subEvents.push(ev); });

  const monitored = unwrap(await revSvc.monitor({
    requestId: 'rev-multi-1', asset: rootRev.candidate.asset, context: ctxAlpha, ruleId: 'rule-alpha',
    signalRefs: [sigRef],
    sessionRuleIds: { 'session-alpha': 'rule-alpha', 'session-beta': 'rule-beta' },
    activeSessions: [{ sessionId: 'obs-gamma', hostSessionId: 'session-gamma', assets: [rootRev.candidate.asset] }],
  }));
  assert.equal(monitored.restores.length, 2);
  assert.equal(monitored.cancellations.length, 1);
  assert.equal(monitored.cancellations[0].hostSessionId, 'session-beta');
  assert.equal(monitored.cancellations[0].ruleId, 'rule-beta');
  assert.ok(hookEvents.some(e => e.hostSessionId === 'session-alpha'));
  assert.ok(hookEvents.some(e => e.hostSessionId === 'session-beta'));
  assert.ok(hookEvents.some(e => e.hostSessionId === 'session-gamma' && e.sessionId === 'obs-gamma'));
  assert.equal(subEvents.length, hookEvents.length);

  const recovered = unwrap(await revSvc.recover(monitored.requestId));
  await inFlightPromise;
  assert.equal(recovered.status, 'complete');
  const after = unwrap(promo.inspect());
  assert.equal(after.pointers[0].active, null);
  assert.deepEqual(after.pointers[0].snapshot, baseA);
  assert.equal(after.pointers[1].active, null);
  assert.deepEqual(after.pointers[1].snapshot, baseB);
  assert.deepEqual(revSvc.ordinaryView(ctxAlpha).versions, []);
  assert.deepEqual(revSvc.ordinaryView(ctxBeta).versions, []);

  // Verify journal asset.transition changedIds recorded affected host sessions
  const exported = unwrap(env.journal.exportSession('promotion-session'));
  const revRecordEvents = exported.events.filter(e => e.type === 'asset.transition' && e.payload.objectRef?.schema.name === 'RevocationRecord');
  assert.ok(revRecordEvents.some(e => e.payload.changedIds.includes('session-alpha') && e.payload.changedIds.includes('session-beta') && e.payload.changedIds.includes('session-gamma')));

  // Wildcard hostSessionIds rule allows revocation too + reactivating rev 2 from baseA succeeds
  assert.equal(globalState(after.registry, rootRev.candidate.asset), 'revoked');
  const pReplace = unwrap(await promo.promote({
    requestId: 'p-replace', expected: after.pointers[0], asset: replaceRev.candidate.asset,
    evaluationRefs: [evReplace.ref], ruleId: 'rule-alpha', temporary: false, context: ctxAlpha,
  }));
  const actReplace = unwrap(await promo.activate({ promotionId: pReplace.promotionId, effect: makeEff(pReplace) }));
  assert.equal(actReplace.status, 'active');
  assert.equal(unwrap(promo.inspect()).pointers[0].active.revision, 2);
});

// 5. Evolution Evaluation Statistics Fixes
test('5.1 statistics fixes: bca95 with singleton-repo stratum, scoreNullSe |mve| check, and conditionalPower', () => {
  const mkPair = (stratum, repoId, ctrl, trt) => ({ sample: { stratum, repoId }, control: { success: ctrl }, treatment: { success: trt } });

  // 1) Singleton stratum: solo stratum has 1 repo (10 pairs), multi stratum has 4 repos (10 pairs each)
  const soloMultiPairs = [
    ...Array.from({ length: 10 }, (_, i) => mkPair('solo', 'repo-solo', 0, i < 6 ? 1 : 0)),
    ...Array.from({ length: 10 }, () => mkPair('multi', 'r1', 0, 1)),
    ...Array.from({ length: 10 }, (_, i) => mkPair('multi', 'r2', 0, i < 5 ? 1 : 0)),
    ...Array.from({ length: 10 }, () => mkPair('multi', 'r3', 0, 0)),
    ...Array.from({ length: 10 }, (_, i) => mkPair('multi', 'r4', 0, i < 7 ? 1 : 0)),
  ];
  const soloStats = statistics(soloMultiPairs, 0.1, 7, 1000, 100, digest);
  assert.notEqual(soloStats.bca95, null);
  assert.ok(soloStats.bca95[0] < soloStats.delta && soloStats.delta < soloStats.bca95[1]);
  assert.equal(typeof soloStats.bcaMvePositive, 'boolean');

  // 2) scoreNullSe requires pi >= Math.abs(mve), NOT pi >= mve * mve
  // 40 pairs, n01=10, n10=0 => pi = 0.25. For mve = 0.30, 0.25 >= 0.09 (old bug) is false under |mve|!
  const edgePiPairs = [
    ...Array.from({ length: 10 }, (_, i) => mkPair('s', `r${i % 2}`, 0, 1)),
    ...Array.from({ length: 30 }, (_, i) => mkPair('s', `r${i % 2}`, 0, 0)),
  ];
  assert.equal(statistics(edgePiPairs, 0.30, 11, 500, 80, digest).scoreNullSe, null);
  assert.equal(statistics(edgePiPairs, -0.30, 11, 500, 80, digest).scoreNullSe, null);
  const validNullSe = statistics(edgePiPairs, 0.25, 11, 500, 80, digest).scoreNullSe;
  assert.ok(Math.abs(validNullSe - Math.sqrt((0.25 - 0.25 * 0.25) / 40)) < 1e-12);

  // 3) Frozen midpoint power depends on paired discordance, independently of the final cluster SE.
  // Compare two datasets with identical n=80, n01=32, n10=0 (delta=0.40, pi=0.40, mve=0.15, plannedN=160)
  const balancedRepos = Array.from({ length: 8 }, (_, r) =>
    Array.from({ length: 10 }, (__, i) => mkPair('s', `rb-${r}`, 0, i < 4 ? 1 : 0))).flat();
  const clusteredRepos = [
    ...Array.from({ length: 3 }, (_, r) => Array.from({ length: 10 }, () => mkPair('s', `rc-hi-${r}`, 0, 1))).flat(),
    ...Array.from({ length: 10 }, (_, i) => mkPair('s', 'rc-mid', 0, i < 2 ? 1 : 0)),
    ...Array.from({ length: 4 }, (_, r) => Array.from({ length: 10 }, () => mkPair('s', `rc-lo-${r}`, 0, 0))).flat(),
  ];
  const unclusteredStats = statistics(balancedRepos, 0.15, 13, 1000, 160, digest);
  const clusteredStats = statistics(clusteredRepos, 0.15, 13, 1000, 160, digest);
  assert.equal(unclusteredStats.delta, clusteredStats.delta);
  assert.ok(clusteredStats.se > unclusteredStats.se);
  assert.equal(clusteredStats.conditionalPower, unclusteredStats.conditionalPower);
  const expectedClusterPower = 1 - normalCdf(1.960 - (0.4 - 0.15) / Math.sqrt(0.4 / 160));
  assert.ok(Math.abs(clusteredStats.conditionalPower - expectedClusterPower) < 1e-12);
  assert.equal(statistics(clusteredRepos, 0.15, 13, 1000, 0, digest).conditionalPower, null);
});

// 6. End-to-End Composable Learning Loop
test('6.1 createLearningLoop drives mining -> staging -> promotion -> active retrieval -> feedback -> revocation -> base fallback', async () => {
  const env = makeEnv(20);
  const dir = mkdtempSync(join(tmpdir(), 'evofence-loop-'));
  try {
    const stagingRoot = join(dir, 'staging');
    mkdirSync(stagingRoot, { recursive: true });
    const area = { projectRoot: dir, stagingRoot, userSkillRoots: [] };
    const sysRef = env.artifact('system base instructions', 'TaskPrompt');
    const baseSnap = env.artifact('initial-base-snap', 'HostSnapshot');
    const rule = env.makeRule('preauthorized', [], [env.context.hostSessionId]);
    let dynamicAsset = null;
    let dynamicEval = null;
    const host = {
      async observe() {
        return { ok: true, value: { host: 'fixture-host', idle: true,
          capabilities: { nativeSessionBinding: { status: 'verified' }, settledAndIdle: { status: 'verified' } },
          cancellation: 'unknown', recovery: 'unknown', isolation: 'same-user', boardOwners: [] } };
      },
      async execute({ effect }) {
        const snap = effect.inputRefs.find(r => r.schema.name === 'HostSnapshot') ?? env.artifact('applied-loop-snap', 'HostSnapshot');
        const evalRef = effect.payload.assetRef ? dynamicEval.ref : env.artifact('unused', 'EvaluationReceipt');
        const act = {
          protocol, asset: effect.payload.assetRef, hostSessionId: env.context.hostSessionId, scope: env.scope,
          previousSnapshot: effect.payload.previousSnapshot, newSnapshot: snap, actualStatus: 'active',
          authorizationRef: 'host-grant', evaluationRef: evalRef,
        };
        const actRef = env.artifact(canonical(act), 'ActivationReceipt', { producer: env.hostIssuer });
        return { ok: true, value: {
          protocol, receiptId: `loop-r-${effect.effectId}`, effectId: effect.effectId, hostInvocationId: `loop-inv-${effect.effectId}`,
          binding: effect.binding, status: 'completed', artifactRefs: [actRef], usage: [], observability: ['loop'], error: null,
        } };
      },
      async reconcile({ targetIds }) { return { ok: true, value: targetIds.map(id => ({ effectId: id, verdict: 'unknown', receipt: null, error: null })) }; },
      async cancel() { return { ok: true, value: { status: 'cancelled', targets: [], error: null } }; },
      async context() { return { ok: false, error: { code: 'EFK_CAPABILITY_UNSUPPORTED', message: 'unused', retry: 'never', refs: [], visibility: 'internal' } }; },
      async usage() { return { ok: false, error: { code: 'EFK_CAPABILITY_UNSUPPORTED', message: 'unused', retry: 'never', refs: [], visibility: 'internal' } }; },
    };
    const promotionPorts = {
      sessionId: 'promotion-session', journal: env.journal, registry: env.registryPorts, host,
      clock: { now: env.getNow }, hostIssuer: env.hostIssuer,
      policy: {
        rule: id => ({ ok: true, value: id === 'preauthorized' ? { ...rule, assets: dynamicAsset ? [dynamicAsset] : [] } : null }),
        grant: id => ({ ok: true, value: id === 'host-grant' ? env.grant() : null }),
        verifyLease: () => ({ ok: true, value: true }),
      },
    };
    const invalidations = [];
    let currentSigRef = null;
    const loop = createLearningLoop({
      proposals: { artifacts: env.artifacts, digest },
      promotion: promotionPorts,
      retrieval: { artifacts: env.artifacts, digest, tokenizer: { id: 'char4', countTokens: t => Math.ceil(t.length / 4) } },
      revocation: {
        promotion: promotionPorts, monitorIssuer: env.monitorIssuer,
        signalInventory: () => ({ ok: true, value: currentSigRef ? [currentSigRef] : [] }),
        verifySignal: () => ({ ok: true, value: true }),
        policy: () => ({ ok: true, value: { minimums: { task_success: 0.8 }, maxAgeMs: 100, requireQuality: false } }),
        restoreEffect: rec => ({ ok: true, value: {
          protocol, effectId: `effect:${rec.promotionId}`, idempotencyKey: `idem:${rec.promotionId}`,
          binding: { sessionId: 'promotion-session', hostSessionId: env.context.hostSessionId, graph: { graphId: 'g', revision: 1, digest: hash('g') },
            nodeId: 'activation-node', attemptId: `att:${rec.promotionId}`, attemptOrdinal: 1, epoch: 1, baseDigest: env.context.baseDigest },
          authorityRef: 'host-grant', reservationRef: null,
          leases: [{ resourceId: 'assets', ownerClaimId: 'claim', epoch: 1, fencingToken: 1, expiresAt: 1000 }],
          inputRefs: rec.targetSnapshot ? [rec.targetSnapshot] : [], deadline: 900, kind: 'host.activate',
          payload: { context: null, toolName: null, argumentsRef: null, graphRef: null, targetIds: [],
            assetRef: rec.asset, previousSnapshot: rec.previous.snapshot, deliveryGuarantee: 'none' },
        } }),
      },
      area,
    });
    loop.onSessionInvalidated(ev => { invalidations.push(ev); });

    unwrap(await loop.initialize([
      { pointerId: 'pointer-0', version: 0, hostSessionId: env.context.hostSessionId, scope: env.scope, active: null, promoted: null, snapshot: baseSnap },
    ]));

    const traceBytes = [
      JSON.stringify({ type: 'tool-result', toolName: 'tsc-build', ok: false, errorCode: 'E_TSC', summary: 'cache key stale on edit' }),
      JSON.stringify({ type: 'tool-result', toolName: 'tsc-build', ok: true, summary: 'cache reset fixed build' }),
    ].join('\n') + '\n';
    const traceRef = env.artifact(traceBytes, 'VisibleTaskTrace');
    const mined = unwrap(await loop.mineAndStage({
      selections: [{
        ref: traceRef, expectation: { productKind: 'pre-source', schema: traceRef.schema, binding: null },
        scope: { projectId: 'proj', hostId: env.context.hostId, modelId: env.model.providerModel, taskId: env.context.taskId },
        grade: 'native-fixture', whyVisible: 'train failure trace',
      }],
      limits: defaultLimits,
      asset: { assetIdPrefix: 'loop', scope: env.scope, compatibility: env.compat(), createdAt: 20 },
      maxStage: 1,
    }));
    assert.equal(mined.stagedFiles.length, 1);
    assert.equal(mined.revisions.length, 1);
    const rev = mined.revisions[0];
    dynamicAsset = rev.candidate.asset;
    dynamicEval = env.makeEvaluation(rev);
    const candDecision = env.makeDecision('candidate', rev, dynamicEval);

    const activated = unwrap(await loop.validateAndPromote({
      requestId: 'loop-promote-1', pointerId: 'pointer-0', asset: rev.candidate.asset,
      candidateDecisionRef: candDecision, evaluationRef: dynamicEval.ref,
      ruleId: 'preauthorized', temporary: false, context: env.context,
      effect: rec => ({ ok: true, value: {
        protocol, effectId: `effect:${rec.promotionId}`, idempotencyKey: `idem:${rec.promotionId}`,
        binding: { sessionId: 'promotion-session', hostSessionId: env.context.hostSessionId, graph: { graphId: 'g', revision: 1, digest: hash('g') },
          nodeId: 'activation-node', attemptId: 'att-1', attemptOrdinal: 1, epoch: 1, baseDigest: env.context.baseDigest },
        authorityRef: 'host-grant', reservationRef: null,
        leases: [{ resourceId: 'assets', ownerClaimId: 'claim', epoch: 1, fencingToken: 1, expiresAt: 1000 }],
        inputRefs: [], deadline: 900, kind: 'host.activate',
        payload: { context: null, toolName: null, argumentsRef: null, graphRef: null, targetIds: [],
          assetRef: rec.asset, previousSnapshot: rec.previous.snapshot, deliveryGuarantee: 'none' },
      } }),
    }));
    assert.equal(activated.status, 'active');

    const { taskContract, baseInputs, window } = env.retrievalScaffold('resolve tsc-build cache failure');
    const ret = unwrap(loop.retrieve({
      context: env.context, taskContract, role: 'executor', baseInputs,
      autoHydrate: true, query: 'tsc-build E_TSC cache', window,
      budget: { maxAssets: 3, maxAddedTokens: 500 },
    }));
    assert.equal(ret.mode, 'candidate');
    assert.equal(ret.candidate.assets.length, 1);

    unwrap(loop.recordFeedback(ret, [{ asset: ret.candidate.assets[0], disposition: 'used', reason: 'cleared stale cache' }]));
    assert.equal(loop.feedback.get(rev.candidate.asset).usedCount, 1);

    const sig = { asset: rev.candidate.asset, context: env.context, source: 'dev', metric: 'task_success', value: 0.3, measuredAt: 20 };
    currentSigRef = env.artifact(canonical(sig), 'QualitySignal', { producer: env.monitorIssuer, partition: 'dev', visibility: 'private' });
    const revResult = unwrap(await loop.monitorAndRecover({
      requestId: 'loop-revoke-1', asset: rev.candidate.asset, context: env.context, ruleId: 'preauthorized', signalRefs: [currentSigRef],
    }));
    assert.equal(revResult.revoked, true);
    assert.equal(revResult.record.status, 'complete');
    assert.equal(invalidations.length, 1);
    assert.deepEqual(loop.ordinaryView(env.context).versions, []);

    const fallback = unwrap(loop.retrieve({
      context: env.context, taskContract, role: 'executor', baseInputs,
      requireActive: true, window, budget: { maxAssets: 3, maxAddedTokens: 500 },
    }));
    assert.equal(fallback.mode, 'base');
    assert.equal(fallback.fallbackReason, 'no-eligible-assets');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
