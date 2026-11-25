import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testLoaderArgs } from '../scripts/probes/loader-support.mjs';
import { exportLegacy, readHistoricalImport } from '../dist/storage/legacy/index.js';
import { createSqliteEventStore } from '../dist/storage/index.js';
import { openSqliteDatabase } from '../dist/storage/sqlite-driver.js';
import { stringify } from 'yaml';

import { decode } from '../dist/protocol/index.js';
import {
  applyGraphPatch,
  compileGraph,
  decide,
  exhaustedBound,
  settleIteration,
} from '../dist/kernel/graph/index.js';
import {
  budgetSnapshot,
  deriveAuthority,
  decide as policyDecide,
  negotiate,
  openBudgetLedger,
  reserve,
  settle,
} from '../dist/kernel/policy/index.js';
import {
  advanceFairness,
  classifyClaim,
  emptyFairness,
  findClaim,
  joinGate,
  liveAttemptClaims,
} from '../dist/kernel/scheduler/index.js';
import { feedbackFor } from '../dist/kernel/evaluation/index.js';
import { canonical as storeCanonical, emptyReplayState, replay } from '../dist/kernel/store/index.js';
import { createSessionService, planRound, reduce } from '../dist/runtime/session/index.js';
import { createRuntimeTaskEvaluator } from '../dist/runtime/session/evaluation.js';
import { grantCovers, grantIsLive, verifyEffect } from '../dist/runtime/host-port/index.js';
import {
  createMemoryArtifactStore,
  createMemoryEventStore,
  createSqliteStorage,
} from '../dist/storage/index.js';
import {
  createFilesystemWorkspaceDriver,
  createGitWorkspaceDriver,
  createWorkspaceProvider,
  initializeFilesystemWorkspace,
} from '../dist/workspace/index.js';
import { git } from '../dist/workspace/git.js';
import { schemaFor } from '../dist/workspace/artifacts.js';
import { createSPBridge, renderLossReport } from '../dist/bridges/super-plumber/index.js';

import {
  AUTHORITY,
  PROTOCOL,
  binding as graphBinding,
  edge as graphEdge,
  graph as graphSpec,
  loop as graphLoop,
  node as graphNode,
  predicate as graphPredicate,
} from './l2-graph-fixtures.mjs';
import {
  artifact as policyArtifact,
  budgetPolicy,
  degradation as policyDegradation,
  grant as policyGrant,
  manifest as policyManifest,
  observation as policyObservation,
  requirement as policyRequirement,
  scope as policyScope,
  task as policyTask,
} from './l2-policy-fixtures.js';
import { compiled as compiledScheduler, edge as schedEdge, graph as schedGraph, node as schedNode } from './l2-scheduler-fixtures.mjs';
import {
  contract as evalContract,
  fixture as evalFixture,
  issuer as evalIssuer,
  registration as evalRegistration,
  schema as evalSchema,
} from './l3-eval-fixtures.test.js';
import { harness as runtimeHarness, node as rtNode, graph as rtGraph, usage, value as unwrap } from './l2-runtime-support.test.js';
import { text as wsText } from './l3-workspace-support.test.js';
import { fixture as spFixture, witnesses as spWitnesses } from './l5-sp-bridge-fixture.test.js';

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes, 'utf8').digest('hex')}`;
const digestPort = { digest: sha };

test('I08 baseline is shrunk to zero', () => {
  const baseline = JSON.parse(readFileSync(new URL('../scripts/core-imports-baseline.json', import.meta.url), 'utf8'));
  assert.deepEqual(baseline.diagnostics, []);
});

test('protocol: nested protocol mismatches return EFK_PROTOCOL_UNSUPPORTED and canonical() handles undefined/non-finite numbers identically', () => {
  const validArtifact = policyArtifact('art-1');
  const badRef = { ...validArtifact, protocol: { namespace: 'evofence.runtime/1', schemaVersion: '9.9.9' } };
  const badAssetRef = {
    protocol: { namespace: 'evofence.assets/1', schemaVersion: '9.9.9' },
    assetId: 'asset-1',
    revision: 1,
    digest: sha('asset'),
    scope: policyScope(),
    qualificationRef: null,
  };
  const baseEffect = {
    protocol: PROTOCOL,
    effectId: 'eff-1',
    idempotencyKey: 'idem-1',
    binding: graphBinding('n1'),
    authorityRef: 'grant-1',
    reservationRef: 'r-1',
    leases: [],
    inputRefs: [badRef],
    deadline: 5000,
    kind: 'host.agent',
    payload: {
      context: { inputRefs: [], maxTokens: 32, preserveHostResources: true, isolation: 'current' },
      toolName: null, argumentsRef: null, graphRef: null,
      targetIds: [], assetRef: null, previousSnapshot: null, deliveryGuarantee: 'none',
    },
  };
  const nestedRuntimeErr = decode('Effect', baseEffect);
  assert.equal(nestedRuntimeErr.ok, false);
  assert.equal(nestedRuntimeErr.error.code, 'EFK_PROTOCOL_UNSUPPORTED');

  const nestedAssetErr = decode('Effect', {
    ...baseEffect,
    kind: 'host.activate',
    inputRefs: [],
    payload: { ...baseEffect.payload, context: null, assetRef: badAssetRef, previousSnapshot: validArtifact },
  });
  assert.equal(nestedAssetErr.ok, false);
  assert.equal(nestedAssetErr.error.code, 'EFK_PROTOCOL_UNSUPPORTED');

  const sample = { b: undefined, a: 1, arr: [undefined, NaN, Infinity, -Infinity, 2] };
  assert.equal(storeCanonical(sample), '{"a":1,"arr":[null,null,null,null,2]}');
  assert.equal(storeCanonical({ a: 1 }), storeCanonical({ a: 1, extra: undefined }));
  const dupWithUndefined = decode('Effect', {
    ...baseEffect,
    inputRefs: [validArtifact, { ...validArtifact, extra: undefined }],
  });
  assert.equal(dupWithUndefined.ok, false);

  const baseDecision = {
    protocol: PROTOCOL,
    decisionId: 'dec-1',
    kind: 'task',
    inputs: [validArtifact],
    contractRef: { taskId: 'task-1', version: 1, digest: sha('c') },
    taskEvidenceRef: validArtifact,
    evaluationReceiptRef: null,
    activationReceiptRef: null,
    evaluatorVersion: 'eval/1',
    evaluationProtocolRef: null,
    outcome: 'completed',
    reasons: [],
    evidenceRefs: [],
    feedbackVisibility: 'internal',
    issuer: { actorId: 'eval-1', kind: 'evaluator', identityRef: null },
    capabilityJudgement: null,
  };
  assert.equal(decode('DecisionRecord', baseDecision).ok, true);
  assert.equal(decode('DecisionRecord', { ...baseDecision, evaluationReceiptRef: validArtifact }).ok, false);
  assert.equal(decode('EdgeSpec', graphEdge('e1', 'route', 'a', 'b', {
    when: graphPredicate('true'),
    maxAttempts: 2,
  })).ok, false);
  assert.equal(decode('Predicate', graphPredicate('all', 'outcome', null, [graphPredicate('true')])).ok, false);
});

test('kernel graph: decideUpstream cover, resolved reason, loop maxDepth, and patch protection of settled/non-data edges', () => {
  const coverSpec = graphSpec({
    nodes: [graphNode('n1', 'agent'), graphNode('n2', 'agent', { terminal: true }), graphNode('n3', 'agent', { terminal: true })],
    typedEdges: [
      graphEdge('dep', 'dependency', 'n1', 'n2'),
      graphEdge('fb', 'fallback', 'n1', 'n3', { when: graphPredicate('eq', 'self.failed', true), maxAttempts: 1 }),
    ],
  });
  const compiled = compileGraph(coverSpec);
  assert.equal(compiled.ok, true);
  const up = decide(compiled.graph, {
    kind: 'upstream',
    nodeId: 'n2',
    upstreamId: 'n1',
    upstreamState: 'failed',
    nodeState: 'pending',
  });
  assert.equal(up.rule, 'B1');
  assert.equal(up.nodeState, 'waiting');

  const out = decide(compiled.graph, {
    kind: 'outcome',
    nodeId: 'n2',
    state: 'verifying',
    outcome: { ok: true, reason: 'post-check-failed', decision: 'failed' },
  });
  assert.equal(out.nodeState, 'failed');
  assert.equal(out.reason, 'post-check-failed');

  const loop = graphLoop({ bodyNodeIds: ['n1'], maxIterations: 5, maxDepth: 2 });
  const p1 = settleIteration({ iterations: 0, wallClockMs: 0, tokens: 0, usdMicros: 0, depth: 1 }, { wallClockMs: 10, tokens: 5, usdMicros: 1 });
  assert.equal(exhaustedBound(loop, p1), null);
  assert.equal(exhaustedBound(loop, { ...p1, depth: 2 }), 'maxDepth');

  const lockedSpec = graphSpec({
    nodes: [graphNode('n1', 'agent', { terminal: true }), graphNode('n2', 'agent', { terminal: true })],
    typedEdges: [graphEdge('dep-1', 'dependency', 'n1', 'n2')],
  });
  const baseCompiled = compileGraph(lockedSpec);
  assert.equal(baseCompiled.ok, true);
  const patchSettledNode = {
    protocol: PROTOCOL,
    graphId: baseCompiled.graph.graphId,
    expectedRevision: 1,
    adds: [],
    changes: [graphNode('n1', 'agent', { terminal: false })],
    removals: [],
    typedEdges: lockedSpec.typedEdges,
    abandonedBranches: [],
    authorityRef: 'grant-1',
    reason: 'attempting to alter settled node',
  };
  const settledCtx = {
    authority: AUTHORITY,
    evidenceNodeIds: ['n1'],
    priorAbandonedNodeIds: [],
    activeNodes: [{ nodeId: 'n2', state: 'leased' }],
  };
  const settledRes = applyGraphPatch(baseCompiled.graph, patchSettledNode, settledCtx);
  assert.equal(settledRes.ok, false);
  assert.equal(settledRes.error.code, 'EFK_GRAPH_EVIDENCE_REMOVAL');

  const patchDropDepEdge = {
    protocol: PROTOCOL,
    graphId: baseCompiled.graph.graphId,
    expectedRevision: 1,
    adds: [],
    changes: [],
    removals: [],
    typedEdges: [],
    abandonedBranches: [],
    authorityRef: 'grant-1',
    reason: 'dropping dependency edge on active node',
  };
  const edgeRes = applyGraphPatch(baseCompiled.graph, patchDropDepEdge, {
    authority: AUTHORITY,
    evidenceNodeIds: [],
    priorAbandonedNodeIds: [],
    activeNodes: [{ nodeId: 'n2', state: 'running' }],
  });
  assert.equal(edgeRes.ok, false);
  assert.equal(edgeRes.error.code, 'EFK_GRAPH_ACTIVE_NODE_MUTATION');
});

test('kernel scheduler, policy, evaluation, and projection fixes', () => {
  const g = compiledScheduler(schedGraph({
    nodes: [schedNode('a'), schedNode('b'), schedNode('j', { kind: 'join', requiredBranches: ['a', 'b'], terminal: true })],
    typedEdges: [schedEdge('e1', 'dependency', 'a', 'j'), schedEdge('e2', 'dependency', 'b', 'j')],
    requiredJoins: ['j'],
  }));
  const missingJoinFacts = joinGate(g, 'j', { states: new Map(), artifacts: new Map(), holders: new Map(), seq: 0 });
  assert.equal(missingJoinFacts.ok, false);
  assert.equal(missingJoinFacts.error.code, 'EFK_INVARIANT_VIOLATION');

  const claim = { claimId: 'c-1', binding: graphBinding('n1', 'g-sched', 2), claimedAt: 100 };
  const emptyLeases = { grants: [], nextFencingToken: 1 };
  assert.equal(findClaim([claim], 'n1', 1, 1), undefined);
  assert.equal(findClaim([claim], 'n1', 2, 2), undefined);
  assert.equal(findClaim([claim], 'n1', 2, 1)?.claimId, 'c-1');
  assert.equal(classifyClaim({ ...claim, noLeaseDeadline: 5001 }, emptyLeases, 5000, false), 'live');
  assert.equal(classifyClaim({ ...claim, noLeaseDeadline: 5000 }, emptyLeases, 5000, false), 'claim-expired');
  assert.equal(classifyClaim(claim, emptyLeases, 5000, true), 'claim-without-lease');
  const gClaim = compiledScheduler(schedGraph({ nodes: [schedNode('n1', { terminal: true })] }));
  const frontierClaim = [{ nodeId: 'n1', kind: 'agent', state: 'leased', readiness: { state: 'ready', binding: null }, disposition: 'claimed' }];
  const liveClaim = { ...claim, noLeaseDeadline: 5001, binding: { ...claim.binding, epoch: 1 } };
  assert.equal(liveAttemptClaims(frontierClaim, { revision: 1, claims: [liveClaim], leases: emptyLeases }, 5000, gClaim).length, 1);

  const f1 = advanceFairness(emptyFairness(), ['n1'], ['n2'], ['n2']);
  assert.equal(f1.dispatches.n1, 1);
  assert.equal(f1.deferStreak.n2, 1);

  const root = policyGrant({ maxDelegationDepth: 0 });
  const badDepth = deriveAuthority({ now: 100, revokedEpoch: 0, root, parent: root, task: policyScope(), node: { nodeId: 'n1', scope: policyScope(), capabilities: [] } });
  assert.equal(badDepth.ok, false);
  assert.equal(badDepth.error.code, 'EFK_AUTHORITY_DENIED');

  const okRoot = policyGrant({ grantId: 'root-g', maxDelegationDepth: 2, revocationEpoch: 5 });
  const revokedParent = policyGrant({ grantId: 'parent-g', parentGrantRef: 'root-g', revocationEpoch: 1 });
  const revAuth = deriveAuthority({ now: 100, revokedEpoch: 2, root: okRoot, parent: revokedParent, task: policyScope(), node: { nodeId: 'n1', scope: policyScope(), capabilities: [] } });
  assert.equal(revAuth.ok, false);
  assert.equal(revAuth.error.code, 'EFK_GRANT_REVOKED');

  const ledger = openBudgetLedger(budgetPolicy({ maxRequests: 5, maxUsdMicros: 400 }), 80);
  assert.equal(ledger.ok, true);
  const res1 = reserve(ledger.value, { requestId: 'r1', role: 'worker', parentRequestId: null });
  assert.equal(res1.error, null);
  const settled1 = settle(res1.ledger, { requestId: 'r1', micros: 350, complete: true, digest: sha('u1') });
  assert.equal(settled1.error, null);
  const snap1 = budgetSnapshot(settled1.ledger);
  assert.equal(snap1.remainingMicros, 50);
  assert.equal(snap1.exhausted, true);

  const osDenied = policyDecide({
    policy: { policyId: 'p1', evolutionMode: 'optional', evolutionCapabilities: [], requireTrustDomain: 'os-sandbox', requireCompleteUsage: false },
    authority: { ok: true, value: { scope: policyScope({ trustDomain: 'os-sandbox' }), capabilities: [], nodeIds: ['n1'], maxDelegationDepth: 1, expiresAt: null, trustDomain: 'os-sandbox' } },
    negotiation: { ok: true, value: { status: 'executable', taskDigest: sha('t'), manifestDigest: sha('m'), satisfied: [], gaps: [], selectedAlternatives: [], approvalRefs: [] } },
    budget: { snapshot: snap1, error: null },
    usage: { complete: true, missingRequestIds: [] },
    manifest: policyManifest({ isolation: { status: 'absent', coverage: [], evidenceRefs: [] } }),
  });
  assert.equal(osDenied.disposition, 'deny');

  const degNeg = negotiate({
    task: policyTask({
      requiredGuarantees: [policyRequirement({ capability: 'cap', mode: 'degradable', alternativeIds: ['alt-1'] })],
      degradations: [policyDegradation({
        alternativeId: 'alt-1',
        replacesCapability: 'cap',
        requirements: [policyRequirement({ capability: 'alt-cap' })],
        approvalRef: policyArtifact('appr-1', 'Approval'),
      })],
    }),
    manifest: policyManifest({ capabilities: { 'alt-cap': policyObservation() } }),
    approvals: [{ alternativeId: 'alt-1', approvalRef: policyArtifact('appr-other', 'Approval') }],
  });
  assert.equal(degNeg.ok, true);
  assert.equal(degNeg.value.status, 'needs-degradation');

  const evalRes = unwrap(evalFixture().evaluate());
  const partitionedEval = {
    ...evalRes,
    decision: {
      ...evalRes.decision,
      taskEvidenceRef: { ...evalRes.decision.taskEvidenceRef, partition: 'held-out', visibility: 'internal' },
    },
  };
  const fb = unwrap(feedbackFor(partitionedEval, 'author'));
  assert.equal(fb.outcome, 'unknown');
  assert.ok(fb.withheld >= 1);

  assert.equal(replay([{
    protocol: PROTOCOL, eventId: 'e-ch', sequence: 0, sessionId: 's1', revision: 1, epoch: 2,
    causedBy: 'cmd', type: 'session.epoch-changed', visibility: 'internal',
    payload: { binding: null, objectRef: null, before: null, after: null, effectId: null, decisionId: null, changedIds: [], error: null },
  }]).ok, false);
  assert.equal(replay([], emptyReplayState('s1', 1), 1).ok, true);
});

test('runtime: single admission denial skips node without aborting siblings, degrade sets evolution=disabled, cancel handles null reservationRef, verifyEffect checks epoch/scope/leases', async () => {
  const spec = rtGraph({ nodes: [rtNode('nA', { terminal: true }), rtNode('nB', { terminal: true })] });
  const h = runtimeHarness({ spec });
  const baseInspect = h.ports.policy.inspect;
  let mode = 'split';
  h.ports.policy.inspect = (seed, node, binding, now) => {
    const admitted = baseInspect(seed, node, binding, now);
    if (mode === 'split' && node.nodeId === 'nA') {
      return { ...admitted, authority: { ok: false, error: { code: 'EFK_AUTHORITY_DENIED', message: 'nA denied', refs: ['nA'], visibility: 'internal', retry: 'never' } } };
    }
    if (mode === 'degrade') {
      return {
        ...admitted,
        policy: { ...admitted.policy, evolutionMode: 'optional', evolutionCapabilities: ['evo-cap'] },
        negotiation: { ok: true, value: { status: 'unsupported', taskDigest: seed.graphRef.digest, manifestDigest: seed.graphRef.digest,
          satisfied: [], gaps: [{ capability: 'evo-cap', required: 'verified', actual: 'absent', reason: 'absent' }], selectedAlternatives: [], approvalRefs: [] } },
      };
    }
    return admitted;
  };
  const batch = unwrap(planRound(h.read(), h.seed, { ...h.ports, now: 1000 }, {
    nA: h.ports.policy.inspect(h.seed, spec.nodes[0], h.round(h.read()).effects[0]?.binding ?? { sessionId: h.seed.sessionId, hostSessionId: null, graph: h.seed.graphRef, nodeId: 'nA', attemptId: 'a1', attemptOrdinal: 1, epoch: 1, baseDigest: null }, 1000),
    nB: h.ports.policy.inspect(h.seed, spec.nodes[1], { sessionId: h.seed.sessionId, hostSessionId: null, graph: h.seed.graphRef, nodeId: 'nB', attemptId: 'a1', attemptOrdinal: 1, epoch: 1, baseDigest: null }, 1000),
  }, 'round-split'));
  assert.deepEqual(batch.effects.map(e => e.binding.nodeId), ['nB']);

  mode = 'degrade';
  unwrap(await h.step());
  assert.equal(h.read().evolution, 'disabled');
  const reopened = createSessionService({ ...h.ports });
  assert.equal(unwrap(reopened.open(h.seed)).evolution, 'disabled');

  const hNullRes = runtimeHarness({ spec: rtGraph({ nodes: [rtNode('nA', { terminal: true })] }) });
  const timerSeed = {
    ...hNullRes.seed,
    sessionId: 's-timer',
    operations: {
      nA: {
        kind: 'timer.wait',
        inputRefs: [],
        payload: { context: null, toolName: null, argumentsRef: null, graphRef: null, targetIds: ['timer-nA'], assetRef: null, previousSnapshot: null, deliveryGuarantee: 'none' },
      },
    },
  };
  const timerSvc = createSessionService({ ...hNullRes.ports });
  const cancelTargetSvc = createSessionService({
    ...hNullRes.ports,
    host: {
      ...hNullRes.ports.host,
      execute: async (auth) => ({
        ok: true,
        value: {
          protocol: PROTOCOL,
          receiptId: `r:${auth.effect.effectId}`,
          effectId: auth.effect.effectId,
          hostInvocationId: null,
          binding: auth.effect.binding,
          status: auth.effect.kind === 'host.cancel' ? 'cancelled' : 'unknown',
          artifactRefs: [],
          usage: [],
          observability: auth.effect.kind === 'host.cancel' ? ['ack'] : [],
          error: null,
        },
      }),
      cancel: async ({ targetIds }) => ({ ok: true, value: { status: 'cancelled', targets: targetIds.map(id => ({ targetId: id, confirmation: 'native-ack', observability: ['ack'] })), error: null } }),
    },
  });
  assert.equal(typeof timerSvc.open, 'function');
  unwrap(cancelTargetSvc.create({ ...timerSeed, epoch: 1, protocol: PROTOCOL }));
  unwrap(await cancelTargetSvc.step('s-timer'));
  const cancelRep = unwrap(await cancelTargetSvc.cancel('s-timer', { commandId: 'cancel-timer', expectedRevision: unwrap(cancelTargetSvc.read('s-timer')).revision, reason: 'stop' }));
  assert.equal(cancelRep.status, 'cancelled');
  assert.equal(unwrap(cancelTargetSvc.read('s-timer')).nodeStates[0].state, 'cancelled');

  const hNotExec = runtimeHarness();
  hNotExec.script.outcomes[hNotExec.effectId('nA')] = 'not-executed';
  unwrap(await hNotExec.step());
  assert.equal(hNotExec.read().nodeStates[0].state, 'pending');

  const g = h.seed.grants[0];
  assert.equal(grantIsLive(g, 1000, 1), false);
  assert.equal(grantCovers(g, g.scope, 1000, 1), false);
  const eff = {
    protocol: PROTOCOL, effectId: 'eff-v', idempotencyKey: 'idem-v',
    binding: { sessionId: 's', hostSessionId: null, graph: h.seed.graphRef, nodeId: 'nA', attemptId: 'a1', attemptOrdinal: 1, epoch: 2, baseDigest: null },
    authorityRef: g.grantId, reservationRef: 'r1',
    leases: [{ resourceId: 'res-1', ownerClaimId: 'c1', epoch: 1, fencingToken: 1, expiresAt: 5000 }],
    inputRefs: [], deadline: 5000, kind: 'host.agent',
    payload: { context: { inputRefs: [], maxTokens: 32, preserveHostResources: true, isolation: 'current' },
      toolName: null, argumentsRef: null, graphRef: null, targetIds: [], assetRef: null, previousSnapshot: null, deliveryGuarantee: 'none' },
  };
  assert.equal(verifyEffect(eff, { grants: [g], now: 1000, currentEpoch: 1 }).error.code, 'EFK_AUTHORITY_DENIED');
  assert.equal(verifyEffect(eff, { grants: [g], now: 1000 }).error.code, 'EFK_LEASE_STALE');

  const evaluator = createRuntimeTaskEvaluator({
    task: evalContract(),
    registration: evalRegistration(),
    artifacts: h.artifacts,
    clock: h.ports.clock,
    digest: digestPort,
    observations: async () => ({ ok: true, value: [] }),
  });
  assert.equal(typeof evaluator.evaluateTask, 'function');
  assert.equal(reduce(h.read(), h.read().events[0]).ok, false);
});

test('storage: durable SQLite EventStore/ArtifactStore/SnapshotStore persist across restart & store-recovery validates decode/epoch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'efk-sqlite-test-'));
  let storage1, storage2;
  try {
    const dbFile = path.join(dir, 'store.sqlite');
    storage1 = createSqliteStorage({ filename: dbFile, digest: digestPort });
    unwrap(storage1.events.createSession({ sessionId: 's-sql', epoch: 1, protocol: PROTOCOL }));
    unwrap(storage1.events.append({
      sessionId: 's-sql',
      requestId: 'req-1',
      expectedRevision: 0,
      epoch: 1,
      events: [{
        protocol: PROTOCOL, eventId: 'ev-1', sessionId: 's-sql', epoch: 1, causedBy: 'req-1',
        type: 'session.paused', visibility: 'internal',
        payload: { binding: null, objectRef: null, before: null, after: null, effectId: null, decisionId: null, changedIds: [], error: null },
      }],
      effects: [],
      receipts: [],
    }));
    const artBytes = '{"hello":"sqlite"}';
    const artRef = { ...policyArtifact('art-sql'), digest: sha(artBytes) };
    unwrap(storage1.artifacts.put(artRef, artBytes));
    const proj1 = unwrap(storage1.events.replay('s-sql'));
    const snapProj = {
      sessionId: proj1.sessionId,
      revision: proj1.revision,
      epoch: proj1.epoch,
      lastSequence: proj1.lastSequence,
      dispatchMode: proj1.dispatchMode,
      nodeStates: proj1.nodeStates,
    };
    unwrap(storage1.snapshots.save({ sessionId: 's-sql', revision: proj1.revision, epoch: proj1.epoch, sequence: proj1.lastSequence, schemaVersion: PROTOCOL.schemaVersion, projection: snapProj }));
    storage1.close();
    storage1 = undefined;

    storage2 = createSqliteStorage({ filename: dbFile, digest: digestPort });
    const proj2 = unwrap(storage2.events.replay('s-sql'));
    assert.equal(proj2.dispatchMode, 'paused');
    assert.equal(unwrap(storage2.artifacts.get(artRef)), artBytes);
    assert.equal(unwrap(storage2.snapshots.recover('s-sql', unwrap(storage2.events.exportSession('s-sql')).events)).usedSnapshot, true);
    storage2.close();
    storage2 = undefined;

    const mem = createMemoryEventStore({ digest: digestPort });
    const badExport = {
      sessionId: 's-bad',
      epoch: 2,
      protocol: PROTOCOL,
      revision: 1,
      events: [{
        protocol: PROTOCOL, eventId: 'ep-1', sequence: 0, sessionId: 's-bad', revision: 1, epoch: 2, causedBy: 'cmd',
        type: 'session.epoch-changed', visibility: 'internal',
        payload: { binding: null, objectRef: null, before: null, after: null, effectId: null, decisionId: null, changedIds: [], error: null },
      }],
      effects: [],
      receipts: [],
      requests: [],
    };
    assert.equal(mem.restoreSession(badExport).error.code, 'EFK_INVARIANT_VIOLATION');
  } finally {
    try { storage1?.close(); } catch { /* ignore cleanup close */ }
    try { storage2?.close(); } catch { /* ignore cleanup close */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('SQLite publishes a racing revision only from the connection that commits it', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'efk-sqlite-race-'));
  const filename = path.join(dir, 'journal.db');
  const dbA = openSqliteDatabase(filename);
  const b = createSqliteEventStore({ filename, digest: digestPort });
  t.after(() => {
    dbA.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const payload = { binding: null, objectRef: null, before: null, after: null,
    effectId: null, decisionId: null, changedIds: [], error: null };
  const request = (sessionId, requestId) => ({
    sessionId, requestId, expectedRevision: 0, epoch: 1, effects: [], receipts: [],
    events: [{ protocol: PROTOCOL, eventId: requestId, sessionId, epoch: 1, causedBy: requestId,
      type: 'session.paused', visibility: 'internal', payload }],
  });
  let race = () => {};
  const a = createSqliteEventStore({ db: dbA, digest: { digest(bytes) { race(); return sha(bytes); } } });
  const create = id => unwrap(a.createSession({ sessionId: id, epoch: 1, protocol: PROTOCOL }));

  create('race');
  race = () => {
    race = () => {};
    unwrap(b.append(request('race', 'winner')));
  };
  const conflict = a.append(request('race', 'rolled-back'));
  assert.equal(conflict.error.code, 'EFK_REVISION_CONFLICT');
  const committed = unwrap(b.exportSession('race'));
  assert.deepEqual(committed.events.map(event => event.eventId), ['winner']);
  assert.deepEqual(unwrap(a.exportSession('race')), committed);
  assert.deepEqual(unwrap(a.outbox('race')), unwrap(b.outbox('race')));

  create('outer-rollback');
  assert.throws(dbA.transaction(() => {
    unwrap(a.append(request('outer-rollback', 'savepoint')));
    assert.equal(unwrap(a.exportSession('outer-rollback')).events[0].eventId, 'savepoint');
    throw new Error('rollback caller transaction');
  }), /rollback caller transaction/);
  unwrap(b.append(request('outer-rollback', 'after-rollback')));
  assert.deepEqual(unwrap(a.exportSession('outer-rollback')), unwrap(b.exportSession('outer-rollback')));
});

test('workspace & bridge: SessionService composes with WorkspaceProvider, git prepare leaves zero leaked worktrees, Windows stage executable mode keeps zero false diffs, bridge handles brackets and ancestor symlinks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'efk-ws-fix-'));
  try {
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    await git(repo, ['init', '--initial-branch=seed']);
    await git(repo, ['config', 'core.autocrlf', 'false']);
    writeFileSync(path.join(repo, 'script.sh'), '#!/bin/sh\necho hi\n');
    writeFileSync(path.join(repo, 'a.txt'), 'base-a\n');
    await git(repo, ['add', '--all']);
    await git(repo, ['update-index', '--chmod=+x', 'script.sh']);
    const tree = (await git(repo, ['write-tree'])).trim();
    const commit = (await git(repo, ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-m', 'init'])).trim();
    await git(repo, ['update-ref', 'refs/heads/integration', commit]);

    const driver = await createGitWorkspaceDriver({
      repository: repo, integrationRef: 'refs/heads/integration', workspaceId: 'ws-1', identity: { name: 'T', email: 't@example.invalid' },
    });
    const store = createMemoryEventStore({ digest: digestPort });
    const artifacts = createMemoryArtifactStore({ digest: digestPort });
    const provider = createWorkspaceProvider({
      driver, store, artifacts, digest: digestPort, clock: { now: () => 1000 },
      resourcePaths: { all: ['a.txt', 'script.sh'] },
    });
    const base = unwrap(await provider.base());
    const baseSpec = schedGraph({
      nodes: [schedNode('nA', {
        terminal: true,
        outputSchemas: [schemaFor('WorkspaceApplication', digestPort)],
        resources: { exclusive: [driver.resourceId], shared: [] },
      })],
      resourcePolicy: [{ resourceId: driver.resourceId, mode: 'exclusive', maxHolders: 1 }],
    });
    const spec = { ...baseSpec, taskContractRef: { taskId: 'task-ws', version: 1, digest: sha('task-ws') } };
    const graphPlan = compiledScheduler(spec);
    const graphRef = { graphId: spec.graphId, revision: spec.revision, digest: sha(storeCanonical(spec)) };
    const grant = {
      grantId: 'g-ws', rootAuthorityRef: 'root-ws',
      scope: {
        workspaceRef: { protocol: PROTOCOL, id: base.workspaceId, digest: base.digest, producer: { actorId: 'host', kind: 'host-adapter', identityRef: null },
          binding: null, schema: { name: 'WorkspaceSnapshot', version: '1.1.0', digest: sha('ws') }, location: `ws:${base.revision}`, visibility: 'internal', expiresAt: null, partition: 'not-evaluation' },
        readResources: ['all', driver.resourceId], writeResources: ['all', driver.resourceId], artifactScopes: [], trustDomain: 'same-user',
      },
      budget: budgetPolicy({ maxRequests: 5, maxConcurrentRequests: 2 }),
      issuedEpoch: 1, expiresAt: 10000, remainingDepth: 1, maxConcurrency: 2, revocationEpoch: 0, revoked: false,
    };
    const stage = unwrap(await provider.stage({
      base, grant, binding: { sessionId: 's-ws', hostSessionId: null, graph: graphRef, nodeId: 'nA', attemptId: 'node0:a1:e1', attemptOrdinal: 1, epoch: 1, baseDigest: base.digest },
    }));
    assert.deepEqual(unwrap(await provider.diff(stage)), []);

    unwrap(await provider.write(stage, { path: 'a.txt', file: wsText('next-a\n') }));
    const patchRef = unwrap(await provider.seal(stage));

    const seed = {
      sessionId: 's-ws',
      graph: graphPlan,
      graphRef,
      policy: grant.budget,
      reservePerRequest: 100,
      grants: [grant],
      operations: {
        nA: {
          kind: 'host.tool', inputRefs: [patchRef],
          payload: { context: null, toolName: 'workspace.apply', argumentsRef: patchRef, graphRef: null, targetIds: [], assetRef: null, previousSnapshot: null, deliveryGuarantee: 'none' },
        },
      },
    };
    const rootGrant = policyGrant({ grantId: 'root-ws', sessionId: 's-ws', scope: grant.scope, capabilities: ['host.tool'], nodeIds: ['nA'] });
    const issuer = evalIssuer;
    const service = createSessionService({
      store, artifacts, digest: digestPort, clock: { now: () => 1000 }, leaseTtlMs: 5000, effectTtlMs: 5000, maxConcurrentAgents: 1, depth: 0, maxDepth: 2,
      host: {
        observe: async () => ({ ok: true, value: { host: 'ws', idle: true, capabilities: {}, cancellation: { status: 'verified', coverage: [], evidenceRefs: [] }, recovery: { status: 'verified', coverage: [], evidenceRefs: [] }, isolation: { status: 'partial', coverage: [], evidenceRefs: [] }, boardOwners: [] } }),
        execute: async (authorized) => {
          const out = await provider.apply(authorized, authorized.effect.payload.argumentsRef);
          if (!out.ok) return out;
          return { ok: true, value: out.value.receipt };
        },
        cancel: async () => ({ ok: true, value: { status: 'cancelled', targets: [], error: null } }),
        reconcile: async () => ({ ok: true, value: [] }),
        context: async () => ({ ok: true, value: { isolation: 'current', preservedHostResources: true, injectedRefs: [] } }),
        usage: async () => ({ ok: true, value: { effectId: 'x', usage: [], complete: true } }),
      },
      policy: {
        inspect: (_s, n) => ({
          policy: { policyId: 'p', evolutionMode: 'optional', evolutionCapabilities: [], requireTrustDomain: 'same-user', requireCompleteUsage: false },
          authority: deriveAuthority({ now: 1000, revokedEpoch: 0, root: rootGrant, parent: rootGrant, task: grant.scope, node: { nodeId: n.nodeId, scope: grant.scope, capabilities: ['host.tool'] } }),
          negotiation: { ok: true, value: { status: 'executable', taskDigest: seed.graphRef.digest, manifestDigest: seed.graphRef.digest, satisfied: [], gaps: [], selectedAlternatives: [], approvalRefs: [] } },
        }),
        resume: () => ({ ok: true, value: undefined }),
      },
      evaluator: {
        issuer,
        evaluateTask: async (_s, st, receipt) => {
          const rRef = st.events.find(e => e.type === 'receipt.applied' && e.payload.objectRef.id === receipt.receiptId).payload.objectRef;
          const evRef = { protocol: PROTOCOL, id: 'ev-ws', digest: sha('{"ok":true}'), producer: issuer, binding: receipt.binding, schema: evalSchema('TaskEvidenceReport'), location: 'test:ev-ws', visibility: 'internal', expiresAt: null, partition: 'not-evaluation' };
          const repBytes = storeCanonical({ contractRef: spec.taskContractRef, binding: receipt.binding, privateTestsPassed: true, requiredOutcomesMet: true, branchReport: [], artifactRefs: receipt.artifactRefs, actualDiffRef: null, runStatus: 'completed', usageComplete: true, privacyChecked: true });
          const realEvRef = { ...evRef, digest: sha(repBytes) };
          unwrap(artifacts.put(realEvRef, repBytes));
          return { ok: true, value: { protocol: PROTOCOL, decisionId: 'dec-ws', kind: 'task', inputs: [rRef], contractRef: spec.taskContractRef, taskEvidenceRef: realEvRef, evaluationReceiptRef: null, activationReceiptRef: null, evaluatorVersion: '1', evaluationProtocolRef: null, outcome: 'completed', reasons: ['ok'], evidenceRefs: [realEvRef], feedbackVisibility: 'internal', issuer, capabilityJudgement: null } };
        },
      },
    });
    unwrap(service.create({ ...seed, epoch: 1, protocol: PROTOCOL }));
    unwrap(await service.step(seed.sessionId));
    const afterStep = unwrap(service.read(seed.sessionId));
    assert.equal(afterStep.nodeStates[0].state, 'verifying');
    const stepEffectId = Object.keys(afterStep.effects)[0];
    unwrap(await service.evaluate(seed.sessionId, stepEffectId));
    assert.equal(unwrap(service.read(seed.sessionId)).nodeStates[0].state, 'succeeded');
    assert.equal((await driver.files(await driver.current()))['a.txt'].content, 'next-a\n');

    const worktreeList = await git(repo, ['worktree', 'list', '--porcelain']);
    assert.equal(worktreeList.split('\n').filter(l => l.includes('app-')).length, 0);

    const fsRoot = path.join(dir, 'fs-ws');
    await initializeFilesystemWorkspace(fsRoot, 'fs-1', { 'hello.txt': wsText('hi\n') });
    const fsDriver = await createFilesystemWorkspaceDriver(fsRoot, 'fs-1');
    assert.equal((await fsDriver.current()).workspaceId, 'fs-1');

    const spDir = path.join(dir, 'sp');
    const targetDir = path.join(spDir, 'real');
    const linkParent = path.join(spDir, 'alias-root');
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
    const { delivery, bindings } = spFixture();
    const { bridge } = spWitnesses();
    writeFileSync(path.join(targetDir, '.gitignore'), '*.py[cod]\n[Bb]uild/\n');
    writeFileSync(path.join(targetDir, 'snap.yaml'), stringify(delivery));
    const viaAncestorLink = path.join(linkParent, 'snap.yaml');
    const childScopeDir = path.join(linkParent, 'sub');
    mkdirSync(path.join(targetDir, 'sub'));
    writeFileSync(path.join(targetDir, 'sub', 'snap.yaml'), stringify(delivery));
    assert.equal(bridge.importFile(path.join(childScopeDir, 'snap.yaml'), { root: childScopeDir }, bindings).ok, true);
    assert.equal(bridge.importFile(viaAncestorLink, { root: linkParent }, bindings).error.code, 'EFK_AUTHORITY_DENIED');

    const dynamicReport = renderLossReport({
      metrics: { evidenceLevel: 'live-ci', unresolvedUsd: 0, totalUsd: 100, preregisteredEnvelopeUsd: 12.5 },
    });
    assert.ok(dynamicReport.includes('Evidence: live-ci.'));
    assert.ok(dynamicReport.includes('0 / 100 USD remain unresolved; preregistered envelope 12.500000 USD.'));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runtime fairness, evaluator privacyChecked negative control, and legacy EPERM copy fallback', async () => {
  const twoNodeSpec = rtGraph({ nodes: [rtNode('nA', { terminal: true }), rtNode('nB', { terminal: true })] });
  const fh = runtimeHarness({ spec: twoNodeSpec, budget: { maxRequests: 4, maxConcurrentRequests: 1 } });
  fh.script.usage[fh.effectId('nA')] = [usage(fh.requestId('nA'))];
  const svc = createSessionService({ ...fh.ports, maxConcurrentAgents: 1 });
  unwrap(svc.open(fh.seed));
  unwrap(await svc.step(fh.seed.sessionId));
  assert.equal(unwrap(svc.read(fh.seed.sessionId)).scheduler.fairness.dispatches.nA, 1);
  unwrap(await svc.evaluate(fh.seed.sessionId, fh.effectId('nA')));
  unwrap(await svc.step(fh.seed.sessionId));
  assert.equal(unwrap(svc.read(fh.seed.sessionId)).scheduler.fairness.dispatches.nB, 1);

  const hf = runtimeHarness({ evaluateOutcome: 'failed' });
  unwrap(await hf.step());
  unwrap(await hf.service.evaluate(hf.seed.sessionId, hf.effectId('nA')));
  assert.equal(hf.read().nodeStates[0].state, 'failed');
  assert.equal(hf.read().budget.reservations.length, 1);

  const privTask = evalContract();
  const privTaskContractRef = { taskId: privTask.taskId, version: privTask.version, digest: sha(storeCanonical(privTask)) };
  const hPriv = runtimeHarness({ spec: rtGraph({ nodes: [rtNode('nA', { terminal: true })], taskContractRef: privTaskContractRef }) });
  unwrap(await hPriv.step());
  const privState = hPriv.read();
  const privReceipt = privState.receipts[Object.keys(privState.receipts)[0]];
  const heldRef = { ...policyArtifact('priv-held'), binding: privReceipt.binding, digest: sha(storeCanonical({ ok: true })), partition: 'held-out' };
  unwrap(hPriv.artifacts.put(heldRef, storeCanonical({ ok: true })));
  const privEval = createRuntimeTaskEvaluator({
    task: privTask,
    registration: evalRegistration(),
    artifacts: hPriv.artifacts,
    clock: hPriv.ports.clock,
    digest: digestPort,
    observations: async () => ({ ok: true, value: [] }),
  });
  const privDecision = unwrap(await privEval.evaluateTask(hPriv.seed, privState, { ...privReceipt, artifactRefs: [heldRef] }));
  const privReport = JSON.parse(unwrap(hPriv.artifacts.get(privDecision.taskEvidenceRef)));
  assert.equal(privReport.privacyChecked, false);
  assert.equal(privDecision.outcome, 'unknown');
  assert.ok(privDecision.reasons.includes('privacy-not-checked'));

  const dir = mkdtempSync(path.join(tmpdir(), 'efk-legacy-eperm-'));
  try {
    const srcDir = path.join(dir, 'src'), archDir = path.join(dir, 'arch');
    mkdirSync(srcDir); mkdirSync(archDir);
    const srcFile = path.join(srcDir, 'config.yaml');
    writeFileSync(srcFile, 'version: 1\n');
    const bundle = unwrap(exportLegacy(srcFile, 'config-yaml-v1'));
    const input = path.join(dir, 'bundle.json'), loader = path.join(dir, 'eperm-loader.mjs');
    writeFileSync(input, JSON.stringify(bundle));
    writeFileSync(loader, `export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (!url.endsWith('/dist/storage/legacy/importer.js')) return result;
      const source = String(result.source).replace('linkSync(staging, file);',
        'const err = new Error("EPERM sandbox"); err.code = "EPERM"; throw err;');
      return { ...result, source };
    }`);
    const root = fileURLToPath(new URL('../', import.meta.url));
    const script = `import { readFileSync } from 'node:fs';
      import { importLegacy } from './dist/storage/legacy/importer.js';
      const res = importLegacy(JSON.parse(readFileSync(process.argv[1], 'utf8')), process.argv[2], 500);
      if (!res.ok || res.value.disposition !== 'imported') { console.error(res); process.exit(2); }`;
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [...testLoaderArgs(loader), '--input-type=module', '-e', script, input, archDir], {
      cwd: root, env, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    const dup = spawnSync(process.execPath, [...testLoaderArgs(loader), '--input-type=module', '-e',
      `import { readFileSync } from 'node:fs'; import { importLegacy } from './dist/storage/legacy/importer.js';
       const r = importLegacy(JSON.parse(readFileSync(process.argv[1], 'utf8')), process.argv[2], 501);
       if (!r.ok || r.value.disposition !== 'duplicate') process.exit(3);`, input, archDir], {
      cwd: root, env, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(dup.status, 0, dup.stdout + dup.stderr);
    assert.equal(typeof readHistoricalImport, 'function');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
