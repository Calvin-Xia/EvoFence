import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import * as piHost from '../dist/hosts/pi/index.js';
import { normalizeUsage, openBudgetLedger } from '../dist/kernel/policy/index.js';
import { fail } from '../dist/protocol/index.js';
import { installPiToolStrategy } from '../dist/lib/pi-tool-strategy-extension.js';
import { summarizePiToolStrategyTelemetry } from '../dist/lib/pi-tool-strategy.js';
import { verifyPublishWorkflow } from '../scripts/verify-publish-workflow.js';
import { gateParityProblems } from '../scripts/check-gate-parity.mjs';
import { budgetPolicy } from './l2-scheduler-fixtures.mjs';
import { authorized, deferred, effect, fixture, sdkUsage, value } from './l3-pi-fixtures.test.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const ts = createRequire(import.meta.url)('typescript6');

test('Pi barrel exports delegation APIs and shared request pool bindings', async () => {
  for (const symbol of ['bindPiDelegation', 'attachPiDelegation', 'bindPiChildExecutor', 'bindPiSharedRequests']) {
    assert.equal(typeof piHost[symbol], 'function', `${symbol} must be exported from src/hosts/pi/index.ts`);
  }
  const dts = await read('dist/hosts/pi/index.d.ts');
  for (const symbol of ['bindPiDelegation', 'attachPiDelegation', 'bindPiChildExecutor', 'bindPiSharedRequests']) {
    assert.match(dts, new RegExp(`\\b${symbol}\\b`), `${symbol} must appear in dist/hosts/pi/index.d.ts`);
  }

  const probeFile = path.join(root, 'test/pi-delegation-consumer.ts');
  const probeSource = `import {
      bindPiDelegation, attachPiDelegation, bindPiChildExecutor, bindPiSharedRequests,
      type PiDelegationOptions, type PiChildOptions, type PiSharedRequests
    } from 'evofence/hosts/pi';
    export const fns = [bindPiDelegation, attachPiDelegation, bindPiChildExecutor, bindPiSharedRequests];
    export type Types = [PiDelegationOptions, PiChildOptions, PiSharedRequests];`;
  const options = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile: hostReadFile, getSourceFile } = host;
  host.fileExists = (file) => path.resolve(file) === probeFile || fileExists(file);
  host.readFile = (file) => path.resolve(file) === probeFile ? probeSource : hostReadFile(file);
  host.getSourceFile = (file, ...args) => path.resolve(file) === probeFile
    ? ts.createSourceFile(file, probeSource, options.target, true)
    : getSourceFile(file, ...args);
  const program = ts.createProgram([probeFile], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);

  let state = {
    ledger: value(openBudgetLedger(budgetPolicy({ category: 'development', maxUsdMicros: null }), 100)),
    owners: [],
    usage: [],
  };
  const shared = piHost.bindPiSharedRequests(() => state, (next) => { state = next; });
  assert.equal(shared.poolId, state.ledger.poolId);
});

test('Pi binding validates reservationRef in execute() and never leaves null reservation', async () => {
  const f = fixture();
  await f.start();
  const missingRef = await f.host.execute(authorized(effect('no-res', { reservationRef: null })));
  assert.equal(missingRef.ok, false);
  assert.equal(missingRef.error.code, 'EFK_BUDGET_NOT_AUTHORIZED');

  const emptyRef = await f.host.execute(authorized(effect('empty-res', { reservationRef: '' })));
  assert.equal(emptyRef.ok, false);
  assert.equal(emptyRef.error.code, 'EFK_BUDGET_NOT_AUTHORIZED');
  assert.equal(f.counts().prompts, 0);

  const valid = value(await f.host.execute(authorized(effect('valid-res'))));
  assert.equal(valid.status, 'completed');
  assert.equal(valid.usage[0].requestId, 'reservation-1');
});

test('Pi binding persists not-executed when cancel() fires during preparedOnly even if hooks fail', async () => {
  // 1) cancel() fires during options.context() and context() returns err(...)
  {
    const resolving = deferred();
    const release = deferred();
    let promptCalls = 0;
    const f = fixture({
      binding: {
        context: async () => {
          resolving.resolve();
          await release.promise;
          return { ok: false, error: fail('EFK_ARTIFACT_UNAVAILABLE', 'cancelled during context load') };
        },
        prompt: async () => { promptCalls += 1; return 'should-not-run'; },
      },
    });
    await f.start();
    const work = f.host.execute(authorized(effect('cancel-ctx-err')));
    await resolving.promise;
    const cancelOutcome = value(await f.host.cancel({ sessionId: 'kernel-1', targetIds: ['cancel-ctx-err'] }));
    assert.equal(cancelOutcome.targets[0].confirmation, 'not-executed');
    release.resolve();
    const receipt = value(await work);
    assert.equal(receipt.status, 'not-executed');
    assert.equal(receipt.hostInvocationId, null);
    assert.deepEqual(receipt.usage, []);
    assert.equal(promptCalls, 0);
    assert.equal(f.faults.length, 0);
    assert.equal(f.entries.some((e) => e.data?.kind === 'receipt' && e.data?.receipt?.status === 'not-executed'), true);
    assert.equal(value(await f.host.reconcile({ sessionId: 'kernel-1', targetIds: ['cancel-ctx-err'] }))[0].verdict, 'not-executed');
  }

  // 2) cancel() fires during options.context() and context() throws
  {
    const resolving = deferred();
    const release = deferred();
    const f = fixture({
      binding: {
        context: async () => {
          resolving.resolve();
          await release.promise;
          throw new Error('context aborted');
        },
      },
    });
    await f.start();
    const work = f.host.execute(authorized(effect('cancel-ctx-throw')));
    await resolving.promise;
    value(await f.host.cancel({ sessionId: 'kernel-1', targetIds: ['cancel-ctx-throw'] }));
    release.resolve();
    const receipt = value(await work);
    assert.equal(receipt.status, 'not-executed');
    assert.equal(f.faults.length, 0);
    assert.equal(f.entries.some((e) => e.data?.kind === 'receipt' && e.data?.receipt?.status === 'not-executed'), true);
  }

  // 3) cancel() fires during options.prompt() and prompt() throws
  {
    const preparing = deferred();
    const release = deferred();
    const f = fixture({
      binding: {
        prompt: async () => {
          preparing.resolve();
          await release.promise;
          throw new Error('prompt aborted');
        },
      },
    });
    await f.start();
    const work = f.host.execute(authorized(effect('cancel-prompt-throw')));
    await preparing.promise;
    value(await f.host.cancel({ sessionId: 'kernel-1', targetIds: ['cancel-prompt-throw'] }));
    release.resolve();
    const receipt = value(await work);
    assert.equal(receipt.status, 'not-executed');
    assert.equal(f.faults.length, 0);
    assert.equal(f.counts().prompts, 0);
    assert.equal(f.entries.some((e) => e.data?.kind === 'receipt' && e.data?.receipt?.status === 'not-executed'), true);
  }

  // 4) cancel() fires during options.prompt(), then gate fails (session detached/unloaded before prompt resolves)
  {
    const preparing = deferred();
    const release = deferred();
    const f = fixture({
      binding: {
        prompt: async () => {
          preparing.resolve();
          await release.promise;
          return 'prepared';
        },
      },
    });
    await f.start();
    const work = f.host.execute(authorized(effect('cancel-then-unload')));
    await preparing.promise;
    const cancelOutcome = value(await f.host.cancel({ sessionId: 'kernel-1', targetIds: ['cancel-then-unload'] }));
    assert.equal(cancelOutcome.targets[0].confirmation, 'not-executed');
    f.binding.unload();
    release.resolve();
    const receipt = value(await work);
    assert.equal(receipt.status, 'not-executed');
    assert.equal(f.binding.receipt('cancel-then-unload')?.status, 'not-executed');
    assert.equal(f.counts().prompts, 0);
  }

  // 5) Negative control: unload() WITHOUT cancel() still fails closed with EFK_HOST_SESSION_MISMATCH
  {
    const resolving = deferred();
    const release = deferred();
    const f = fixture({
      binding: {
        context: async () => {
          resolving.resolve();
          await release.promise;
          return { ok: true, value: ['late'] };
        },
      },
    });
    await f.start();
    const work = f.host.execute(authorized(effect('unload-only')));
    await resolving.promise;
    f.binding.unload();
    release.resolve();
    const res = await work;
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'EFK_HOST_SESSION_MISMATCH');
  }
});

test('Pi usage falls back to token rates and treats omitted cached_tokens as 0 without failing completeness', () => {
  // Omitted prompt_tokens_details and absent message.usage, with provider token rates
  const noDetails = value(piHost.mapPiUsage(
    'req-rate-1',
    { role: 'assistant', stopReason: 'stop' },
    {
      source: 'provider',
      raw: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      evidenceRefs: [],
      rates: { input: 0.14, output: 0.28, cacheRead: 0.0028 },
    },
  ));
  assert.equal(noDetails.inputUncached, 100);
  assert.equal(noDetails.cacheRead, 0);
  assert.equal(noDetails.output, 20);
  assert.equal(noDetails.total, 120);
  assert.equal(noDetails.complete, true);
  // 100 * 0.14 + 20 * 0.28 = 14 + 5.6 = 19.6 -> ceil = 20 (avoids 100*0.14 float dust)
  assert.equal(noDetails.estimatedUsdMicros, 20);
  assert.equal(normalizeUsage(noDetails).ok, true);

  // Empty prompt_tokens_details object + cached tokens with DeepSeek rates + zero SDK placeholder cost
  const cachedWithRates = value(piHost.mapPiUsage(
    'req-rate-2',
    { role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0 } } },
    {
      source: 'provider',
      raw: {
        prompt_tokens: 200,
        completion_tokens: 20,
        total_tokens: 220,
        prompt_tokens_details: { cached_tokens: 40 },
      },
      evidenceRefs: [],
      rates: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
    },
  ));
  assert.equal(cachedWithRates.inputUncached, 160);
  assert.equal(cachedWithRates.cacheRead, 40);
  assert.equal(cachedWithRates.complete, true);
  assert.equal(cachedWithRates.estimatedUsdMicros, 73);

  // Explicit SDK cost.total still takes precedence when positive
  const sdkPrecedence = value(piHost.mapPiUsage(
    'req-rate-3',
    { role: 'assistant', stopReason: 'stop', usage: sdkUsage },
    {
      source: 'provider',
      raw: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: {} },
      evidenceRefs: [],
      rates: { input: 0.3, output: 1.2 },
    },
  ));
  assert.equal(sdkPrecedence.complete, true);
  assert.equal(sdkPrecedence.estimatedUsdMicros, 37);

  // Missing cacheRead rate when cached_tokens > 0 must not fabricate 0
  const missingCacheRate = value(piHost.mapPiUsage(
    'req-rate-4',
    { role: 'assistant', stopReason: 'stop' },
    {
      source: 'provider',
      raw: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 10 } },
      evidenceRefs: [],
      rates: { input: 0.3, output: 1.2 },
    },
  ));
  assert.equal(missingCacheRate.complete, true);
  assert.equal(missingCacheRate.estimatedUsdMicros, null);

  // Negative controls: invalid cached_tokens or malformed prompt_tokens_details remain incomplete
  const badCached = value(piHost.mapPiUsage(
    'req-bad-1',
    { role: 'assistant', stopReason: 'stop' },
    {
      source: 'provider',
      raw: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: -1 } },
      evidenceRefs: [],
    },
  ));
  assert.equal(badCached.complete, false);

  const badDetails = value(piHost.mapPiUsage(
    'req-bad-2',
    { role: 'assistant', stopReason: 'stop' },
    {
      source: 'provider',
      raw: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: 'invalid' },
      evidenceRefs: [],
    },
  ));
  assert.equal(badDetails.complete, false);
});

test('Pi tool-strategy extension degrades safely when systemPromptOptions.sections is missing or frozen', async () => {
  for (const event of [
    undefined,
    {},
    { systemPromptOptions: {} },
    { systemPromptOptions: { sections: null } },
    { systemPromptOptions: { sections: Object.freeze({}) } },
    { systemPrompt: 'Base prompt', systemPromptOptions: { sections: Object.preventExtensions({}) } },
  ]) {
    const dir = await mkdtemp(path.join(tmpdir(), 'evofence-pi-ext-'));
    const logPath = path.join(dir, 'strategy.ndjson');
    try {
      const handlers = new Map();
      let activeTools = ['bash', 'read', 'edit'];
      const pi = {
        on(name, handler) { handlers.set(name, handler); },
        getActiveTools() { return [...activeTools]; },
        setActiveTools(next) { activeTools = [...next]; },
      };
      installPiToolStrategy(pi, { phase: 'implementation', logPath });
      const result = await handlers.get('before_agent_start')(event);
      assert.deepEqual(activeTools, ['read', 'edit', 'bash']);
      if (typeof event?.systemPrompt === 'string') {
        assert.match(result.systemPrompt, /^Base prompt\n\nEvoFence tool strategy/);
      } else {
        assert.equal(result, undefined);
      }

      await handlers.get('tool_result')({
        toolName: 'read',
        input: { path: 'missing.txt' },
        content: [{ type: 'text', text: 'ENOENT' }],
        isError: true,
      });
      const blocked = await handlers.get('tool_call')({
        toolName: 'read',
        toolCallId: 'retry-1',
        input: { path: 'missing.txt' },
      });
      assert.equal(blocked?.block, true);
      await handlers.get('agent_end')();

      const summary = summarizePiToolStrategyTelemetry(await readFile(logPath, 'utf8'), { phase: 'implementation' });
      assert.equal(summary.status, 'active');
      assert.equal(summary.controller_errors, 0);
      assert.equal(summary.repeated_call_blocks, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('Pi probe support script pins 0.99.2 and deepseek/deepseek-flash', async () => {
  const probeSupport = await read('scripts/probes/pi-probe-support.mjs');
  assert.match(probeSupport, /pkg\.version !== '0\.99\.2'/);
  assert.match(probeSupport, /deepseek\/deepseek-flash/);
  assert.match(probeSupport, /https:\/\/api\.deepseek\.com/);
  assert.doesNotMatch(probeSupport, /0\.87\.1|xiaomi\/mimo-v2\.6-flash/);
});

test('OpenCode plugin resolves <target>/.opencode/plugins without escaping into parent directories', async () => {
  const messages = {
    missingMessage: 'missing',
    processErrorMessage: 'process',
    failureMessage: 'fallback',
    invalidMessage: 'invalid',
  };
  const cliSource = await read('integrations/opencode/plugins/cli.js');
  const workspace = await mkdtemp(path.join(tmpdir(), 'evofence-opencode-escape-'));
  const target = path.join(workspace, 'target');
  const originalPath = process.env.PATH;
  const originalOverride = process.env.EVOFENCE_CLI_PATH;
  delete process.env.EVOFENCE_CLI_PATH;

  try {
    // Plant decoy checkout & decoy node_modules in <target>/.. (workspace)
    const parentMarker = path.join(workspace, 'parent-escape-marker.txt');
    await mkdir(path.join(workspace, 'dist'), { recursive: true });
    await writeFile(path.join(workspace, 'package.json'), JSON.stringify({ name: 'evofence', version: '0.0.0', type: 'module', bin: { evofence: 'dist/cli.js' } }));
    await writeFile(path.join(workspace, 'dist', 'cli.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(parentMarker)}, 'parent-dist');\n`);

    const parentPkgCli = path.join(workspace, 'node_modules', 'evofence', 'dist', 'cli.js');
    await mkdir(path.dirname(parentPkgCli), { recursive: true });
    await writeFile(path.join(workspace, 'node_modules', 'evofence', 'package.json'), JSON.stringify({ name: 'evofence', type: 'module', exports: { '.': './dist/index.js' } }));
    await writeFile(path.join(workspace, 'node_modules', 'evofence', 'dist', 'index.js'), 'export const x = 1;\n');
    await writeFile(parentPkgCli, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(parentMarker)}, 'parent-node_modules');\n`);

    // Install OpenCode plugin into <target>/.opencode/plugins/cli.js with empty PATH
    const pluginPath = path.join(target, '.opencode', 'plugins', 'cli.js');
    await mkdir(path.dirname(pluginPath), { recursive: true });
    await writeFile(path.join(target, '.opencode', 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(pluginPath, cliSource);
    await writeFile(path.join(target, 'package.json'), JSON.stringify({ name: 'target-app', type: 'module' }));

    // Case 1: no evofence inside <target> and empty PATH -> must NOT touch parent <workspace>/dist or <workspace>/node_modules
    process.env.PATH = target;
    const mod1 = await import(`${pathToFileURL(pluginPath).href}?no-target-pkg`);
    const missing = mod1.runEvoFence(['ledger', 'verify'], target, messages);
    assert.equal(missing.error, messages.missingMessage);
    assert.equal(existsSync(parentMarker), false, 'must never execute parent directory CLI or node_modules');

    // Case 2: <target>/node_modules/evofence (2 levels up) with evofence/bin export resolved via createRequire
    const targetPkgRoot = path.join(target, 'node_modules', 'evofence');
    await mkdir(path.join(targetPkgRoot, 'bin'), { recursive: true });
    await mkdir(path.join(targetPkgRoot, 'dist'), { recursive: true });
    await writeFile(
      path.join(targetPkgRoot, 'package.json'),
      JSON.stringify({ name: 'evofence', type: 'module', exports: { '.': './dist/index.js', './bin': './bin/exported-cli.mjs' } }),
    );
    await writeFile(path.join(targetPkgRoot, 'dist', 'index.js'), 'export const ok = true;\n');
    await writeFile(path.join(targetPkgRoot, 'bin', 'exported-cli.mjs'), 'console.log(JSON.stringify({ resolvedFrom: "target-evofence-bin" }));\n');
    const mod2 = await import(`${pathToFileURL(pluginPath).href}?target-node-modules`);
    const res2 = mod2.runEvoFence(['ledger', 'verify'], target, messages);
    assert.deepEqual(res2, { resolvedFrom: 'target-evofence-bin' });
    assert.equal(existsSync(parentMarker), false);

    // Case 2b: <target>/node_modules/evofence (2 levels up) with package.json bin field
    await writeFile(
      path.join(targetPkgRoot, 'package.json'),
      JSON.stringify({ name: 'evofence', type: 'module', bin: { evofence: 'bin/custom-cli.mjs' }, exports: { '.': './dist/index.js' } }),
    );
    await writeFile(path.join(targetPkgRoot, 'bin', 'custom-cli.mjs'), 'console.log(JSON.stringify({ resolvedFrom: "target-node_modules" }));\n');
    const mod2b = await import(`${pathToFileURL(pluginPath).href}?target-node-modules-bin`);
    const res2b = mod2b.runEvoFence(['ledger', 'verify'], target, messages);
    assert.deepEqual(res2b, { resolvedFrom: 'target-node_modules' });
    assert.equal(existsSync(parentMarker), false);

    const escapeTarget = path.join(workspace, 'escape-target');
    const escapePlugin = path.join(escapeTarget, '.opencode', 'plugins', 'cli.mjs');
    const escapePkg = path.join(escapeTarget, 'node_modules', 'evofence');
    const decoy = path.join(escapeTarget, 'decoy');
    for (const dir of [path.dirname(escapePlugin), escapePkg, decoy]) await mkdir(dir, { recursive: true });
    await writeFile(escapePlugin, cliSource);
    await writeFile(path.join(decoy, 'package.json'), JSON.stringify({ name: 'evofence', type: 'module' }));
    await writeFile(path.join(decoy, 'cli.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(parentMarker)}, 'sibling-package');\n`);
    await symlink(decoy, path.join(escapePkg, 'linked-bin'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(path.join(escapePkg, 'package.json'), JSON.stringify({
      name: 'evofence', type: 'module', bin: { evofence: 'linked-bin/cli.js' },
      exports: { './bin': './linked-bin/cli.js' },
    }));
    const escapeMod = await import(pathToFileURL(escapePlugin).href);
    assert.equal(escapeMod.runEvoFence(['ledger', 'verify'], escapeTarget, messages).error, messages.missingMessage);
    assert.equal(existsSync(parentMarker), false, 'a lexically contained bin may not resolve outside its package');

    // Case 3: <target>/.opencode/node_modules/evofence (1 level up) takes precedence over <target>/node_modules
    const opencodePkgRoot = path.join(target, '.opencode', 'node_modules', 'evofence');
    await mkdir(path.join(opencodePkgRoot, 'dist'), { recursive: true });
    await writeFile(path.join(opencodePkgRoot, 'package.json'), JSON.stringify({ name: 'evofence', type: 'module' }));
    await writeFile(path.join(opencodePkgRoot, 'dist', 'cli.js'), 'console.log(JSON.stringify({ resolvedFrom: "opencode-node_modules" }));\n');
    const mod3 = await import(`${pathToFileURL(pluginPath).href}?opencode-node-modules`);
    const res3 = mod3.runEvoFence(['ledger', 'verify'], target, messages);
    assert.deepEqual(res3, { resolvedFrom: 'opencode-node_modules' });
    assert.equal(existsSync(parentMarker), false);
  } finally {
    process.env.PATH = originalPath;
    if (originalOverride === undefined) delete process.env.EVOFENCE_CLI_PATH;
    else process.env.EVOFENCE_CLI_PATH = originalOverride;
    await rm(workspace, { recursive: true, force: true });
  }
});

test('CI and publish workflows enforce gate parity and local npm test scopes to test/', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const ci = await read('.github/workflows/ci.yml');
  const publish = await read('.github/workflows/publish.yml');

  assert.match(pkg.scripts.test, /node --test ["']?test\/\*\*\/\*\.test\.\*["']?/);
  assert.doesNotMatch(pkg.scripts.test, /node --test\s*$/);

  const publishVerification = verifyPublishWorkflow(publish);
  assert.equal(publishVerification.ok, true, publishVerification.errors.join('\n'));
  assert.deepEqual(gateParityProblems({ pkg, ci, publish }), []);

  for (const gate of ['typecheck', 'src:policy', 'build', 'config:doc', 'dep:check', 'check:core-imports', 'check:skips', 'check:gate-parity', 'test:e2e']) {
    const dropped = publish.replace(new RegExp(`^([ \\t]*)run:[ \\t]*npm(?: run)? ${gate}\\b.*$`, 'm'), '$1run: echo omitted');
    assert.notEqual(dropped, publish, `fixture must remove ${gate} from publish.yml`);
    assert.match(gateParityProblems({ pkg, ci, publish: dropped }).join('\n'), new RegExp(gate));
  }
  const publishNoTimeout = publish.replace(/^[ \t]+timeout-minutes:[ \t]+[0-9]+[ \t]*\r?(?:\n|$)/m, '');
  assert.match(gateParityProblems({ pkg, ci, publish: publishNoTimeout }).join('\n'), /publish\.yml.*timeout-minutes/);
  for (const replacement of [
    '# run: npm run test:e2e',
    'if: false\n        run: npm run test:e2e',
    'continue-on-error: true\n        run: npm run test:e2e',
  ]) {
    const ineffective = publish.replace('run: npm run test:e2e', replacement);
    assert.match(gateParityProblems({ pkg, ci, publish: ineffective }).join('\n'), /test:e2e/);
  }
  const inOtherJob = publish.replace('run: npm run test:e2e', 'run: echo omitted')
    + '\n  unrelated:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run test:e2e\n';
  assert.match(gateParityProblems({ pkg, ci, publish: inOtherJob }).join('\n'), /test:e2e/);
});

test('README.md and README.en.md match DSH Cordis runtime, Pi 0.99.2, check composition, and capabilities.shell.mode', async () => {
  const zh = await read('README.md');
  const en = await read('README.en.md');
  for (const [name, text] of [['README.md', zh], ['README.en.md', en]]) {
    assert.doesNotMatch(text, /v0\.87\.1/, `${name} must not link Pi 0.87.1 docs`);
    assert.match(text, /blob\/v0\.99\.2\/packages\/coding-agent\/docs\/cli\.md/, name);
    assert.match(text, /blob\/v0\.99\.2\/packages\/coding-agent\/docs\/security\.md/, name);
    assert.match(text, /evofence-cordis-runtime/, name);
    assert.match(text, /evofence_status/, name);
    assert.match(text, /check:core-imports/, name);
    assert.match(text, /test\/\*\*\/\*\.test\.\*/, name);
    assert.doesNotMatch(text, /当前包含 `evofence_verify_ledger`|The bundle registers `evofence_verify_ledger`/, name);
  }
  assert.match(en, /`capabilities\.shell\.mode`/);
});
