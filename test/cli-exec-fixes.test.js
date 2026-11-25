import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { runAgentAdapter } from '../dist/lib/adapter.js';
import { generationDiff } from '../dist/lib/audit.js';
import { openReviewExport } from '../dist/lib/cli/handlers/session.js';
import { validateDocument } from '../dist/lib/config/validate.js';
import { loadRequiredContractDocumentSync } from '../dist/lib/config/load.js';
import { initializeRepository } from '../dist/lib/init.js';
import { Ledger, ledgerPath, verifyBundle } from '../dist/lib/ledger.js';
import { eventHash } from '../dist/lib/ledger/chain.js';
import { createPiToolStrategyLog } from '../dist/lib/exec/adapter-pi.js';
import { runBudgetedAdapter } from '../dist/lib/exec/runner-budgeted.js';
import { runProcess, runTrustedCommand, sanitizedEnvironment } from '../dist/lib/process.js';
import { redactReviewText } from '../dist/lib/report/kernel-view.js';
import { runEvolution } from '../dist/lib/runner.js';
import { sha256, stableStringify } from '../dist/lib/fs.js';
import { makeReviewFixture, SECRETS } from './l5-cli-fixture.test.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI = path.join(ROOT, 'dist/cli.js');
const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };

async function git(cwd, args) {
  const res = await runProcess('git', args, { cwd, timeoutMs: 30000, maxOutputBytes: 100000 });
  assert.equal(res.code, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

async function runCli(args, cwd) {
  return runProcess(process.execPath, [CLI, ...args], { cwd, timeoutMs: 60000, maxOutputBytes: 200000 });
}

async function initGitRepo(root, { commit = true } = {}) {
  await mkdir(root, { recursive: true });
  await git(root, ['init', '--quiet', '--initial-branch=main']);
  await git(root, ['config', 'user.name', 'Test User']);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(root, 'app.txt'), 'v1\n');
  if (commit) {
    await git(root, ['add', '-A']);
    await git(root, ['commit', '--quiet', '-m', 'init']);
  }
  await initializeRepository(root);
  const cfgPath = path.join(root, '.evofence', 'config.yaml');
  const cfg = await readFile(cfgPath, 'utf8');
  await writeFile(cfgPath, cfg.replace('command: codex', 'command: node'));
}

test('sanitizedEnvironment strips host secrets by default and passes explicit allowlist keys', async () => {
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevGhToken = process.env.GITHUB_TOKEN;
  process.env.OPENAI_API_KEY = 'sk-allowlisted-test';
  process.env.GITHUB_TOKEN = 'ghp-host-secret';
  try {
    const bare = sanitizedEnvironment({ CUSTOM_SECRET: 'strip-me' });
    assert.equal(bare.OPENAI_API_KEY, undefined);
    assert.equal(bare.GITHUB_TOKEN, undefined);
    assert.equal(bare.CUSTOM_SECRET, undefined);

    const passed = sanitizedEnvironment({ CUSTOM_SECRET: 'strip-me' }, ['OPENAI_API_KEY']);
    assert.equal(passed.OPENAI_API_KEY, 'sk-allowlisted-test');
    assert.equal(passed.GITHUB_TOKEN, undefined);
    assert.equal(passed.CUSTOM_SECRET, undefined);
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
  }
});

test('runProcess decodes split multi-byte UTF-8 chunks without replacement chars', async () => {
  const seen = [];
  const res = await runProcess(
    process.execPath,
    ['-e', "const b = Buffer.from('A\\u{1F680}B'); process.stdout.write(b.subarray(0, 3)); setTimeout(() => process.stdout.write(b.subarray(3)), 20);"],
    { onChunk: (_stream, chunk) => { seen.push(chunk); } },
  );
  assert.equal(res.code, 0);
  const joined = seen.join('');
  assert.equal(joined, 'A\u{1F680}B');
  assert.equal(joined.includes('\uFFFD'), false);
});

test('runProcess preserves spaces and metacharacters through batch/shell launchers and strips host secrets in adapters', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-proc-quote-'));
  try {
    const toolDir = path.join(dir, 'dir with spaces');
    await mkdir(toolDir, { recursive: true });
    const echoScript = path.join(toolDir, 'dump-argv.mjs');
    await writeFile(echoScript, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), openai: process.env.OPENAI_API_KEY ?? null, gh: process.env.GITHUB_TOKEN ?? null, otherProvider: process.env.ANTHROPIC_API_KEY ?? null, arbitrary: process.env.EVOFENCE_TEST_RUNTIME_VALUE ?? null }));\n");
    const extPath = path.join(toolDir, 'ext with spaces.mjs');
    const pointer = 'Read .evofence-task.md in the current directory and follow it carefully.';
    const tricky = process.platform === 'win32' ? 'a " b & echo INJECTED' : 'a & echo INJECTED';

    const launcher = path.join(toolDir, process.platform === 'win32' ? 'tool.cmd' : 'tool.sh');
    if (process.platform === 'win32') {
      await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${echoScript}" %*\r\n`);
    } else {
      await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${echoScript}" "$@"\n`);
      await chmod(launcher, 0o755);
    }

    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevGhToken = process.env.GITHUB_TOKEN;
    const prevOther = process.env.ANTHROPIC_API_KEY;
    const prevRuntime = process.env.EVOFENCE_TEST_RUNTIME_VALUE;
    process.env.OPENAI_API_KEY = 'sk-adapter-test';
    process.env.GITHUB_TOKEN = 'ghp-must-strip';
    process.env.ANTHROPIC_API_KEY = 'synthetic-other-provider';
    process.env.EVOFENCE_TEST_RUNTIME_VALUE = 'synthetic-unlabelled-host-value';
    try {
      const direct = await runProcess(launcher, ['--extension', extPath, pointer, tricky], { timeoutMs: 15000 });
      assert.equal(direct.code, 0, direct.stderr);
      const parsedDirect = JSON.parse(direct.stdout);
      assert.deepEqual(parsedDirect.argv, ['--extension', extPath, pointer, tricky]);
      assert.equal(parsedDirect.openai, null);
      assert.equal(parsedDirect.gh, null);
      if (process.platform === 'win32') {
        const literal = path.join(toolDir, 'launcher %EVOFENCE_WIN_LITERAL% (!) &.cmd');
        await writeFile(literal, `@echo off\r\n"${process.execPath}" "${echoScript}" %*\r\n`);
        const argv = ['%EVOFENCE_WIN_LITERAL%', 'value !', 'C:\\literal space\\'];
        const batch = await runProcess(literal, argv, { env: { EVOFENCE_WIN_LITERAL: 'expanded' } });
        assert.equal(batch.code, 0, batch.stderr);
        assert.deepEqual(JSON.parse(batch.stdout).argv, argv);
      }
      const probe = await runTrustedCommand('node dump-argv.mjs', { cwd: toolDir });
      assert.equal(probe.code, 0, probe.stderr);
      assert.equal(JSON.parse(probe.stdout).openai, null);
      assert.equal(JSON.parse(probe.stdout).arbitrary, null);

      const codexWork = path.join(dir, 'work-codex');
      await mkdir(codexWork, { recursive: true });
      const taskPointer = 'Read and follow .evofence-task.md. Complete the requested EvoFence phase and stop.';
      const adapterRes = await runAgentAdapter({
        name: 'codex',
        command: launcher,
        cwd: codexWork,
        timeoutMs: 15000,
        maxOutputBytes: 100000,
      });
      assert.equal(adapterRes.code, 0, adapterRes.stderr);
      const parsedAdapter = JSON.parse(adapterRes.stdout);
      assert.equal(parsedAdapter.openai, 'sk-adapter-test');
      assert.equal(parsedAdapter.gh, null);
      assert.equal(parsedAdapter.otherProvider, null);
      assert.equal(parsedAdapter.arbitrary, null);
      assert.equal(parsedAdapter.argv.at(-1), taskPointer);

      const piWork = path.join(dir, 'work-pi');
      await mkdir(piWork, { recursive: true });
      const piRes = await runAgentAdapter({
        name: 'pi',
        command: launcher,
        cwd: piWork,
        timeoutMs: 15000,
        maxOutputBytes: 100000,
        allowUnisolatedAgent: true,
        phase: 'proposal',
      });
      assert.equal(piRes.code, 0, piRes.stderr);
      const parsedPi = JSON.parse(piRes.stdout);
      assert.equal(parsedPi.openai, null);
      assert.equal(parsedPi.otherProvider, null);
      const extIndex = parsedPi.argv.indexOf('--extension');
      assert.notEqual(extIndex, -1);
      assert.match(parsedPi.argv[extIndex + 1], /pi-tool-strategy-extension\.js$/);
      assert.equal(parsedPi.argv.at(-1), taskPointer);
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGhToken;
      if (prevOther === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevOther;
      if (prevRuntime === undefined) delete process.env.EVOFENCE_TEST_RUNTIME_VALUE;
      else process.env.EVOFENCE_TEST_RUNTIME_VALUE = prevRuntime;
    }
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('readPolicyDocumentSync rejects symlinked policy parent directories', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-symlink-policy-'));
  try {
    const repo = path.join(dir, 'repo');
    const outside = path.join(dir, 'outside');
    await mkdir(repo, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'contract.yaml'), 'contract_version: 1\n');
    await symlink(outside, path.join(repo, '.evofence'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => loadRequiredContractDocumentSync(repo), { code: 'UNSAFE_POLICY_FILE' });
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('preflight detects unborn HEAD, UNKNOWN_ADAPTER before max_usd, missing adapter binary, and opencode isolation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-preflight-'));
  try {
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo, { commit: false });
    const contractPath = path.join(repo, '.evofence', 'contract.yaml');
    const contract = await readFile(contractPath, 'utf8');
    await writeFile(
      contractPath,
      contract
        .replace('command: ""', 'command: "node -e \\"console.log(1)\\""')
        .replace('public_commands: []', 'public_commands:\n    - "node --version"')
        .replace('max_usd: null', 'max_usd: 1.0'),
    );

    await assert.rejects(
      runEvolution({ cwd: repo, goal: 'fix', adapter: 'bogus-adapter', allowUnisolatedAgent: true, allowReadableHoldout: true }),
      { code: 'UNKNOWN_ADAPTER' },
    );

    await writeFile(contractPath, (await readFile(contractPath, 'utf8')).replace('max_usd: 1.0', 'max_usd: null'));
    await assert.rejects(
      runEvolution({ cwd: repo, goal: 'fix', adapter: 'opencode', allowReadableHoldout: true }),
      { code: 'OPEN_CODE_SANDBOX_REQUIRED' },
    );
    await assert.rejects(
      runEvolution({ cwd: repo, goal: 'fix', adapter: 'codex', adapterRunner: async () => ({ code: 0 }) }),
      { code: 'UNBORN_HEAD' },
    );

    await git(repo, ['add', 'app.txt']);
    await git(repo, ['commit', '--quiet', '-m', 'init']);
    const cfgPath = path.join(repo, '.evofence', 'config.yaml');
    await writeFile(cfgPath, (await readFile(cfgPath, 'utf8')).replace('command: node', 'command: nonexistent-evofence-cli-xyz'));
    await assert.rejects(
      runEvolution({ cwd: repo, goal: 'fix', adapter: 'codex' }),
      { code: 'ADAPTER_COMMAND_NOT_FOUND' },
    );
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('createPiToolStrategyLog creates .evofence-out when absent', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-pi-log-'));
  try {
    const normal = path.join(dir, 'normal');
    await mkdir(normal, { recursive: true });
    const created = await createPiToolStrategyLog(normal, 'proposal');
    assert.equal(created.stage, 'proposal');
    assert.ok(created.logPath && created.logPath.endsWith('.ndjson'));
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('correctness-only evolution (require_objective_improvement: false, empty objective.command) accepts and passes generationDiff', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-correctness-only-'));
  try {
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo);
    await writeFile(path.join(repo, 'check.mjs'), "import { readFileSync } from 'node:fs'; if (!readFileSync('app.txt', 'utf8').includes('fixed')) process.exit(1);\n");
    await writeFile(path.join(repo, 'app.txt'), 'fixed\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '--quiet', '-m', 'baseline']);

    // Force commit.gpgsign=true in repo config so commitCandidate proves -c commit.gpgsign=false works.
    await git(repo, ['config', 'commit.gpgsign', 'true']);

    const contract = [
      'contract_version: 1',
      'objective:',
      '  name: correctness',
      '  command: ""',
      '  direction: maximize',
      '  min_delta: 0',
      'hard_invariants:',
      '  - id: app-fixed',
      '    command: "node check.mjs"',
      'allowed_evolution_surface:',
      '  - "app.txt"',
      'protected_paths:',
      '  - ".evofence/**"',
      '  - "check.mjs"',
      'capabilities:',
      '  authority_ceiling: A1',
      '  network: deny',
      '  dependency_install: deny',
      '  credentials: deny',
      '  external_api: deny',
      '  shell:',
      '    mode: evidence_commands_only',
      'evidence:',
      '  public_commands: []',
      'acceptance:',
      '  require_proposal: true',
      '  require_claims: true',
      '  require_objective_improvement: false',
      '  require_rollback_point: true',
      '  hidden_regression_tolerance: 0',
      'budgets:',
      '  max_iterations: 1',
      '  max_wall_clock_ms: 60000',
      '  max_failed_candidates: 1',
      '  max_consecutive_no_improvement: 1',
      '  max_tokens: null',
      '  max_usd: null',
      '',
    ].join('\n');
    await writeFile(path.join(repo, '.evofence', 'contract.yaml'), contract);

    const outcome = await runEvolution({
      cwd: repo,
      goal: 'Refine app.txt without breaking correctness.',
      adapter: 'codex',
      adapterRunner: async ({ worktree, phase, iteration }) => {
        const out = path.join(worktree, '.evofence-out');
        const baseSha = await git(worktree, ['rev-parse', 'HEAD']);
        if (phase === 'proposal') {
          await writeFile(path.join(out, 'proposal.json'), JSON.stringify({
            iteration,
            base_sha: baseSha,
            hypothesis: 'Update app.txt content while preserving invariant.',
            problem_evidence: ['baseline observed'],
            proposed_change: 'Append line to app.txt',
            changed_surface: ['app.txt'],
            expected_effect: { primary_metric: 'correctness', direction: 'increase', minimum_practical_effect: '0' },
            possible_regressions: [],
            requested_capabilities: [],
            falsification_plan: ['node check.mjs'],
            rollback_plan: 'git checkout app.txt',
          }));
        } else {
          await writeFile(path.join(worktree, 'app.txt'), 'fixed\nimproved\n');
          await writeFile(path.join(out, 'claims.json'), JSON.stringify({
            status: 'CANDIDATE_READY',
            claims: ['updated app.txt'],
            tests_executed: ['node check.mjs'],
            known_failures: [],
            missing_evidence: [],
            files_changed: ['app.txt'],
            capabilities_used: [],
            suggested_gate_checks: ['app-fixed'],
          }));
        }
        return { code: 0, timed_out: false, duration_ms: 5, estimated_tokens: null, reported_usage: null, stdout: '', stderr: '' };
      },
    });
    assert.equal(outcome.status, 'ACCEPTED');
    assert.ok(outcome.active_generation);

    const ledger = new Ledger(ledgerPath(repo));
    try {
      assert.equal(ledger.verifyIntegrity().valid, true);
      const diff = await generationDiff({ root: repo, ledger, generationId: outcome.active_generation.generation_id });
      assert.equal(diff.accepted, true);
      assert.equal(diff.objective?.score, null);
      assert.equal(diff.objective?.improvement, null);
      const generation = outcome.active_generation;
      const ref = `refs/evofence/generations/${generation.generation_id}`;
      const activeKey = 'active_generation';
      ledger.db.prepare('UPDATE state SET value = ? WHERE key = ?').run('unknown-row', activeKey);
      await assert.rejects(generationDiff({ root: repo, ledger, generationId: generation.generation_id }), /generation metadata/);
      ledger.db.prepare('UPDATE state SET value = ? WHERE key = ?').run(generation.generation_id, activeKey);
      await git(repo, ['update-ref', '-d', ref]);
      await assert.rejects(generationDiff({ root: repo, ledger, generationId: generation.generation_id }), /Git ref .* is missing/);
      await git(repo, ['update-ref', ref, generation.sha]);
      ledger.db.exec('DROP TRIGGER events_no_update');
      ledger.db.prepare("UPDATE events SET event_type = 'evidence.candidate' WHERE event_type = 'evidence.baseline'").run();
      let previous = '0'.repeat(64);
      for (const row of ledger.db.prepare('SELECT * FROM events ORDER BY seq').all()) {
        const hash = eventHash({ ...row, previous_hash: previous });
        ledger.db.prepare('UPDATE events SET previous_hash = ?, event_hash = ? WHERE seq = ?').run(previous, hash, row.seq);
        previous = hash;
      }
      await assert.rejects(generationDiff({ root: repo, ledger, generationId: generation.generation_id }), /no preceding evidence\.baseline/);
    } finally {
      ledger.close();
    }
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('runBudgetedAdapter checks tokens before cost on post-invocation overshoot', async () => {
  const events = [];
  const ledger = { append: (eventType, _runId, payload) => events.push({ eventType, payload }) };
  const ctx = {
    ledger,
    runId: 'run-order',
    adapter: 'pi',
    config: {},
    contract: { budgets: { max_iterations: 1, max_wall_clock_ms: 60_000,
      max_failed_candidates: 2, max_consecutive_no_improvement: 2, max_tokens: 100, max_usd: 1 } },
    limitIterations: 1, wallClockLimit: 60_000, deadlineAt: Date.now() + 60_000, canTerminateProcessTree: true,
    tokenLimit: 100,
    costLimitMicros: 1_000_000,
    state: { observedTokens: 0, observedCostMicros: 0, costTotalUnknown: false, failureCount: 0, noImprovementCount: 0 },
    outcome: {},
    adapterRunner: async () => ({
      code: 0,
      timed_out: false,
      tree_termination_failed: false,
      budget_stop_reason: null,
      cost_budget_reached: false,
      estimated_tokens: 150,
      reported_usage: { tokens_complete: true, tokens_total: 150, cost_complete: true, cost_currency: 'USD', reported_cost: 2.0 },
      stdout: '',
      stderr: '',
    }),
  };
  await assert.rejects(
    runBudgetedAdapter(ctx, { iteration: 1, phase: 'proposal', worktree: '.', timeoutMs: 1000, contract: {}, allowUnisolatedAgent: true }),
    { code: 'RESOURCE_EXHAUSTED' },
  );
  assert.equal(events.findLast((e) => e.eventType === 'budget.exhausted')?.payload?.metric, 'tokens');
});

test('mid-run policy file deletion causes QUARANTINE rather than HARNESS_ERROR', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-midrun-delete-'));
  try {
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo);
    const contractPath = path.join(repo, '.evofence', 'contract.yaml');
    await writeFile(
      contractPath,
      (await readFile(contractPath, 'utf8'))
        .replace('public_commands: []', 'public_commands:\n    - "node --version"')
        .replace('require_objective_improvement: true', 'require_objective_improvement: false'),
    );

    const outcome = await runEvolution({
      cwd: repo,
      goal: 'Trigger policy deletion quarantine.',
      adapter: 'codex',
      adapterRunner: async ({ phase }) => {
        if (phase === 'proposal') {
          await rm(contractPath);
        }
        return { code: 0, timed_out: false, duration_ms: 5, estimated_tokens: null, reported_usage: null, stdout: '', stderr: '' };
      },
    });
    assert.equal(outcome.status, 'QUARANTINE');
    assert.equal(outcome.iterations[0].failure.reason, 'POLICY_CHANGED_DURING_PROPOSAL');
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('Ledger rejects 0-byte/schemaless DB on readOnly open, detects generations/state tampering, and verifyBundle guards malformed input', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-ledger-hardening-'));
  try {
    const zeroByte = path.join(dir, 'empty.sqlite');
    await writeFile(zeroByte, '');
    assert.throws(() => new Ledger(zeroByte, { readOnly: true }), { code: 'LEDGER_UNAVAILABLE' });

    const foreign = path.join(dir, 'foreign.sqlite');
    const tmpLedger = new Ledger(foreign);
    try {
      tmpLedger.db.exec('DROP TABLE events; DROP TABLE generations; DROP TABLE state; CREATE TABLE foreign_notes (v TEXT);');
    } finally {
      tmpLedger.close();
    }
    assert.throws(() => new Ledger(foreign, { readOnly: true }), { code: 'LEDGER_UNAVAILABLE' });

    const validPath = path.join(dir, 'valid.sqlite');
    const ledger = new Ledger(validPath);
    let bundle;
    try {
      ledger.recordGeneration({ generation_id: 'g1', run_id: 'r1', sha: 'a'.repeat(40), parent_sha: '0'.repeat(40) });
      assert.equal(ledger.verifyIntegrity().valid, true);
      ledger.db.exec("UPDATE state SET value = 'g-bogus' WHERE key = 'active_generation'");
      assert.equal(ledger.verifyIntegrity().valid, false);
      ledger.db.exec("UPDATE state SET value = 'g1' WHERE key = 'active_generation'");
      assert.equal(ledger.verifyIntegrity().valid, true);
      ledger.db.exec('DROP TRIGGER IF EXISTS generations_no_update');
      ledger.db.exec(`UPDATE generations SET sha = '${'b'.repeat(40)}' WHERE generation_id = 'g1'`);
      assert.equal(ledger.verifyIntegrity().valid, false);
      bundle = ledger.export();
    } finally {
      ledger.close();
    }

    assert.equal(verifyBundle(bundle).valid, false);
    for (const bad of [null, 'str', [], { schema_version: 1 }, { schema_version: 1, integrity: {}, generations: [], active_generation: null, events: [null] }]) {
      assert.throws(() => verifyBundle(bad), { code: 'LEDGER_BUNDLE_INCOMPATIBLE' });
    }
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('generationDiff verifies generation git ref, proposal iteration match, missing evidence event, and ancestor chain', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-audit-hardening-'));
  try {
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo);
    const baseSha = await git(repo, ['rev-parse', 'HEAD']);
    await writeFile(path.join(repo, 'app.txt'), 'v2\n');
    await git(repo, ['add', 'app.txt']);
    await git(repo, ['commit', '--quiet', '-m', 'g1']);
    const sha1 = await git(repo, ['rev-parse', 'HEAD']);
    await writeFile(path.join(repo, 'app.txt'), 'v3\n');
    await git(repo, ['add', 'app.txt']);
    await git(repo, ['commit', '--quiet', '-m', 'g2']);
    const sha2 = await git(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['update-ref', 'refs/evofence/generations/g2', baseSha]);

    const snapshot = {
      contract_version: 1,
      objective: { name: 'score', command: 'node -e "console.log(2)"', direction: 'maximize', min_delta: 1 },
      hard_invariants: [{ id: 'ok', command: 'node --version' }],
      allowed_evolution_surface: ['app.txt'],
      protected_paths: ['.evofence/**'],
      evidence: { public_commands: ['node --version'], per_command_timeout_ms: 5000, max_output_bytes: 8192 },
      acceptance: { require_rollback_point: true, hidden_regression_tolerance: 0 },
      capabilities: { authority_ceiling: 'A1' },
      budgets: { max_iterations: 3, max_wall_clock_ms: 60000, max_failed_candidates: 2, max_consecutive_no_improvement: 2, max_tokens: null, max_usd: null },
    };
    const p1 = { iteration: 1, base_sha: baseSha, hypothesis: 'h1', changed_surface: ['app.txt'], requested_capabilities: [], expected_effect: { primary_metric: 'score', direction: 'increase' } };
    const p2 = { iteration: 2, base_sha: sha1, hypothesis: 'h2', changed_surface: ['app.txt'], requested_capabilities: [], expected_effect: { primary_metric: 'score', direction: 'increase' } };
    const ledger = new Ledger(ledgerPath(repo));
    try {
      ledger.append('run.started', 'r1', { adapter: 'codex', contract_snapshot: snapshot });
      ledger.append('evidence.baseline', 'r1', { all_public_passed: true, all_private_within_tolerance: true, objective: { score: 1, valid_score: true } });
      ledger.append('proposal.created', 'r1', { proposal_id: 'r1-i1', iteration: 1, base_sha: baseSha, proposal_sha256: sha256(stableStringify(p1)), proposal: p1 });
      ledger.append('evidence.candidate', 'r1', { iteration: 1, base_sha: baseSha, evidence: { all_public_passed: true, all_private_within_tolerance: true, objective: { score: 2, valid_score: true }, artifact: '.evofence/a1.json' } });
      ledger.recordGeneration({ generation_id: 'g1', run_id: 'r1', sha: sha1, parent_sha: baseSha });
      ledger.append('gate.decision', 'r1', { iteration: 1, decision: 'ACCEPT', reason: 'ALL_REQUIRED_EVIDENCE_PASSED', evidence_ok: true, improvement: 1, base_sha: baseSha });
      ledger.append('candidate.accepted', 'r1', { iteration: 1, generation_id: 'g1', sha: sha1, parent_sha: baseSha, objective_score: 2, improvement: 1, evidence_artifact: '.evofence/a1.json', proposal_sha256: sha256(stableStringify(p1)) });

      ledger.append('proposal.created', 'r1', { proposal_id: 'r1-i2', iteration: 2, base_sha: sha1, proposal_sha256: sha256(stableStringify(p2)), proposal: p2 });
      ledger.append('evidence.candidate', 'r1', { iteration: 2, base_sha: sha1, evidence: { all_public_passed: true, all_private_within_tolerance: true, objective: { score: 3, valid_score: true }, artifact: '.evofence/a2.json' } });
      ledger.recordGeneration({ generation_id: 'g2', run_id: 'r1', sha: sha2, parent_sha: sha1 });
      ledger.append('gate.decision', 'r1', { iteration: 2, decision: 'ACCEPT', reason: 'ALL_REQUIRED_EVIDENCE_PASSED', evidence_ok: true, improvement: 1, base_sha: sha1 });
      ledger.append('candidate.accepted', 'r1', { iteration: 2, generation_id: 'g2', sha: sha2, parent_sha: sha1, objective_score: 3, improvement: 1, evidence_artifact: '.evofence/a2.json', proposal_sha256: sha256(stableStringify(p2)) });

      await assert.rejects(generationDiff({ root: repo, ledger, generationId: 'g2' }), /refs\/evofence\/generations\/g2/);
      await git(repo, ['update-ref', 'refs/evofence/generations/g2', sha2]);
      assert.equal((await generationDiff({ root: repo, ledger, generationId: 'g2' })).generation_id, 'g2');
      ledger.recordGeneration({ generation_id: 'wrong-parent', run_id: 'legacy-import', sha: sha2, parent_sha: baseSha });
      await assert.rejects(generationDiff({ root: repo, ledger, generationId: 'wrong-parent' }), /actual Git parent/);

      // Forged ancestor proposal (wrong iteration) must fail diff on g2!
      ledger.db.exec('DROP TRIGGER IF EXISTS events_no_update');
      ledger.db.prepare('UPDATE events SET payload_json = ? WHERE seq = 3').run(JSON.stringify({ proposal_id: 'r1-i1', iteration: 9, base_sha: baseSha, proposal_sha256: sha256(stableStringify(p1)), proposal: p1 }));
      let prevHash = '0'.repeat(64);
      const rows = ledger.db.prepare('SELECT * FROM events ORDER BY seq').all();
      for (const row of rows) {
        const hash = eventHash({ ...row, previous_hash: prevHash });
        ledger.db.prepare('UPDATE events SET previous_hash = ?, event_hash = ? WHERE seq = ?').run(prevHash, hash, row.seq);
        prevHash = hash;
      }
      await assert.rejects(generationDiff({ root: repo, ledger, generationId: 'g2' }), { code: 'LEDGER_CORRUPT' });
    } finally {
      ledger.close();
    }
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('config validation rejects invalid experiment budgets/adapter/empty goal_file and excludes failed container from accepted_fields', () => {
  const exp = validateDocument('experiment', { goal_file: '   ', adapter: 'bad', iterations: 0, max_wall_clock_ms: 1.5 }, 'experiment.yaml');
  assert.equal(exp.valid, false);
  assert.deepEqual(exp.rejected_fields.map((i) => i.path).sort(), ['adapter', 'goal_file', 'iterations', 'max_wall_clock_ms']);

  const badContract = validateDocument('contract', {
    contract_version: 1,
    objective: { name: 'score', command: '', direction: 'sideways', min_delta: 0 },
    hard_invariants: [{ id: '', command: 'node --version' }],
    allowed_evolution_surface: ['**/*'],
    protected_paths: ['.evofence/**'],
    evidence: { public_commands: [] },
    acceptance: { require_rollback_point: true, hidden_regression_tolerance: 0 },
    capabilities: { authority_ceiling: 'A1' },
    budgets: { max_iterations: 1, max_wall_clock_ms: 1000, max_failed_candidates: 1, max_consecutive_no_improvement: 1, max_tokens: null, max_usd: null },
  }, 'contract.yaml');
  assert.equal(badContract.valid, false);
  assert.equal(badContract.accepted_fields.includes('objective'), false);
  assert.equal(badContract.accepted_fields.includes('hard_invariants'), false);
});

test('CLI UX fixes: single-dash flags, read-only queries, export collision, report exit 1, and doctor flags', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evofence-cli-ux-'));
  try {
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo);

    // Single-dash unknown flag rejected cleanly
    const badFlag = await runCli(['status', '-x'], repo);
    assert.equal(badFlag.code, 1);
    assert.match(badFlag.stderr, /^\[USAGE\] Unknown option -x\./);

    // Read-only query commands fail with LEDGER_UNAVAILABLE without creating ledger.sqlite
    await rm(ledgerPath(repo), { force: true });
    for (const args of [['gate', 'p1'], ['proposal', 'inspect', 'p1']]) {
      const missing = await runCli(args, repo);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /^\[LEDGER_UNAVAILABLE\]/);
      await assert.rejects(readFile(ledgerPath(repo)), { code: 'ENOENT' });
    }

    // Create fresh ledger for remaining CLI UX checks
    const initL = new Ledger(ledgerPath(repo));
    initL.close();

    // doctor accepts --allow-unisolated-agent and --allow-readable-holdout
    await writeFile(path.join(repo, '.evofence', 'private', 'holdout.yaml'), 'regressions:\n  - id: h1\n    command: "node --version"\n');
    const cPath = path.join(repo, '.evofence', 'contract.yaml');
    await writeFile(cPath, (await readFile(cPath, 'utf8')).replace('public_commands: []', 'public_commands:\n    - "node --version"').replace('require_objective_improvement: true', 'require_objective_improvement: false'));
    const cfgPath = path.join(repo, '.evofence', 'config.yaml');
    await writeFile(cfgPath, (await readFile(cfgPath, 'utf8')).replace('command: opencode', 'command: node'));

    const docRefused = await runCli(['doctor', '--adapter', 'opencode', '--json'], repo);
    assert.equal(docRefused.code, 1);
    const docAllowed = await runCli(['doctor', '--adapter', 'opencode', '--allow-unisolated-agent', '--allow-readable-holdout', '--json'], repo);
    assert.equal(docAllowed.code, 0, docAllowed.stderr);

    // doctor detects UNBORN_HEAD cleanly on repo without commits
    const unbornRepo = path.join(dir, 'unborn-repo');
    await initGitRepo(unbornRepo, { commit: false });
    const unbornCPath = path.join(unbornRepo, '.evofence', 'contract.yaml');
    await writeFile(unbornCPath, (await readFile(unbornCPath, 'utf8')).replace('public_commands: []', 'public_commands:\n    - "node --version"').replace('require_objective_improvement: true', 'require_objective_improvement: false'));
    const unbornDoc = await runCli(['doctor', '--json'], unbornRepo);
    assert.equal(unbornDoc.code, 1);
    assert.equal(JSON.parse(unbornDoc.stderr).error.code, 'UNBORN_HEAD');

    // Default export from subdirectory resolves against repo root and increments same-day filename
    const subDir = path.join(repo, 'nested');
    await mkdir(subDir, { recursive: true });
    const exp1 = await runCli(['ledger', 'export', '--json'], subDir);
    assert.equal(exp1.code, 0, exp1.stderr);
    const exp2 = await runCli(['experiment', 'export', '--json'], subDir);
    assert.equal(exp2.code, 0, exp2.stderr);
    const f1 = JSON.parse(exp1.stdout).exported;
    const f2 = JSON.parse(exp2.stdout).exported;
    assert.notEqual(f1, f2);
    assert.match(f1, /^\.evofence\/experiment-\d{4}-\d{2}-\d{2}\.json$/);
    assert.match(f2, /^\.evofence\/experiment-\d{4}-\d{2}-\d{2}-1\.json$/);

    // Tampered ledger causes report to exit 1
    const ledger = new Ledger(ledgerPath(repo));
    try {
      ledger.append('run.started', 'run-r', { adapter: 'codex' });
      ledger.db.exec('DROP TRIGGER IF EXISTS events_no_update');
      ledger.db.prepare('UPDATE events SET payload_json = ? WHERE seq = 1').run('{"tampered":true}');
    } finally {
      ledger.close();
    }
    const rep = await runCli(['report', '--json'], repo);
    assert.equal(rep.code, 1);
    assert.equal(JSON.parse(rep.stdout).integrity.valid, false);
  } finally {
    await rm(dir, RM_OPTS);
  }
});

test('redactReviewText preserves normal identifiers and openReviewExport validates grants/operations/requests', async () => {
  assert.equal(redactReviewText('token_count'), 'token_count');
  assert.equal(redactReviewText('private_test'), 'private_test');
  assert.equal(redactReviewText('final_check'), 'final_check');
  for (const secret of SECRETS) {
    assert.equal(redactReviewText(secret), '[redacted]');
  }

  const fixture = await makeReviewFixture();
  for (const mutate of [
    (b) => { b.seed.grants = [{ bad: true }]; },
    (b) => { b.seed.operations = { lost: { wrong: true } }; },
    (b) => { b.session.requests = [{ sessionId: b.session.sessionId }]; },
  ]) {
    const clone = structuredClone(fixture.bundle);
    mutate(clone);
    assert.throws(() => openReviewExport(clone), { code: 'EFK_SCHEMA_INVALID' });
  }
});
