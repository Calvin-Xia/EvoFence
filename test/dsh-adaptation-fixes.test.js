import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createSqliteEventStore } from '../dist/storage/index.js';
import {
  DSH_HOST_VERSION,
  DSH_HOST_RANGE,
  isSupportedDshVersion,
  createDshBinding,
  createDefaultDshComposition,
} from '../dist/hosts/dsh/index.js';
import {
  name as pluginName,
  inject as pluginInject,
  apply as pluginApply,
} from '../integrations/deepseek-harness/index.js';
import {
  resolvePackageRoot,
  provenance,
  inspectInstallation,
  versionFailure,
  root as repoRoot,
} from '../scripts/probes/dsh-probe-support.mjs';
import {
  PROTOCOL,
  graph,
  node,
  harness,
} from './l2-runtime-support.test.js';

function createMockHarness(options = {}) {
  const listeners = new Map();
  const registeredTools = new Map();
  const restrictedHistory = [];
  const guardHandlers = [];
  const toolHandlers = new Map(Object.entries(options.tools ?? {}));
  const agentMap = new Map();
  const disposers = [];
  let projDef = null;
  const projStates = new WeakMap();

  const on = (eventName, fn) => {
    const arr = listeners.get(eventName) ?? [];
    arr.push(fn);
    listeners.set(eventName, arr);
    return () => {
      const cur = listeners.get(eventName) ?? [];
      listeners.set(eventName, cur.filter(item => item !== fn));
    };
  };

  const emitEvent = async (eventName, ...args) => {
    const arr = (listeners.get(eventName) ?? []).slice();
    for (const fn of arr) await fn(...args);
  };

  const runWaterfall = async (eventName, arg, base) => {
    const arr = (listeners.get(eventName) ?? []).slice();
    let idx = 0;
    const next = async () => {
      if (idx >= arr.length) return base(arg);
      const fn = arr[idx++];
      return await fn(arg, next);
    };
    return await next();
  };

  const executeNativeTool = async exec => {
    const pre = await runWaterfall(
      'tools/pre-execute',
      exec,
      async () => options.basePreTool ?? { kind: 'allow' },
    );
    let result;
    if (pre.kind !== 'allow') {
      result = {
        isError: true,
        error: { message: pre.kind === 'deny' || pre.kind === 'ask' ? pre.reason : pre.kind },
      };
    } else {
      let blockedReason;
      for (const guardFn of guardHandlers) {
        blockedReason = guardFn(exec);
        if (typeof blockedReason === 'string' && blockedReason.length > 0) break;
      }
      if (blockedReason) {
        result = { isError: true, error: { message: blockedReason } };
      } else {
        result = await runWaterfall('tools/execute', exec, async e => {
          const def = registeredTools.get(e.name);
          if (def) {
            try {
              const value = await def.execute(e.arguments, e);
              return { isError: false, value };
            } catch (err) {
              return { isError: true, error: { message: err instanceof Error ? err.message : String(err) } };
            }
          }
          const custom = toolHandlers.get(e.name);
          if (custom) {
            try {
              const value = await custom(e.arguments, e);
              return { isError: false, value };
            } catch (err) {
              return { isError: true, error: { message: err instanceof Error ? err.message : String(err) } };
            }
          }
          return { isError: false, value: { ok: true } };
        });
      }
    }
    if (!options.skipResultHook) {
      await emitEvent('tools/result', exec, result);
    }
    return result;
  };

  const ctx = {
    on,
    effect(fn) {
      const cleanup = fn();
      disposers.push(cleanup);
      return cleanup;
    },
    agents: {
      get: id => agentMap.get(id),
      list: () => [...agentMap.values()],
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => { registeredTools.delete(def.name); };
      },
      async execute({ agent, signal, calls }) {
        const results = [];
        for (const { id, name, arguments: raw } of calls) {
          const result = await executeNativeTool({ agent, signal, callId: id, name, arguments: JSON.parse(raw) });
          results.push({ callId: id, result });
        }
        return { results };
      },
      ...(options.omitGuard ? {} : {
        guard(fn) {
          guardHandlers.push(fn);
          return () => {
            const idx = guardHandlers.indexOf(fn);
            if (idx >= 0) guardHandlers.splice(idx, 1);
          };
        },
      }),
    },
    sessionProjections: options.sessionProjections ?? {
      register(def) {
        projDef = def;
        return () => { projDef = null; };
      },
      snapshot(session) {
        const raw = projStates.get(session);
        if (!raw || !projDef) return { values: {} };
        return { values: { [projDef.key]: projDef.wire.view(raw) } };
      },
    },
  };

  if ('getRuntime' in options) {
    ctx.get = key => (key === 'evofenceRuntime' ? options.getRuntime : undefined);
  }
  if ('evofenceRuntimeProp' in options) {
    ctx.evofenceRuntime = options.evofenceRuntimeProp;
  }

  function pushEvent(agent, rawEvent) {
    const events = agent._events;
    const event = { seq: events.length + 1, data: {}, ...rawEvent };
    events.push(event);
    if (projDef) {
      const prev = projStates.get(agent.session) ?? projDef.init({ id: agent.session.id });
      projStates.set(agent.session, projDef.apply(prev, event));
    }
    void emitEvent('session/event', agent.session, event);
    return event;
  }

  function createMockAgent(sessionId, initialEvents = [], initialState = null) {
    const events = initialEvents.map((e, i) => ({ seq: i + 1, data: {}, ...e }));
    let idlePromise = Promise.resolve();
    let resolveIdle = null;
    const inboxNextTurn = [];
    const inboxNextStep = [];
    const session = {
      id: sessionId,
      snapshotEvents: () => events.slice(),
    };
    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      options: { maxTokens: 256, provider: 'mock', model: 'mock-model' },
      _events: events,
      inbox: {
        nextTurn: inboxNextTurn,
        nextStep: inboxNextStep,
        remove(messageId) {
          let removed = false;
          for (const bucket of [inboxNextTurn, inboxNextStep]) {
            const idx = bucket.findIndex(item => item.id === messageId || item.source?.messageId === messageId);
            if (idx >= 0) {
              bucket.splice(idx, 1);
              removed = true;
            }
          }
          return removed;
        },
      },
      ctx: options.omitAgentRestrict ? {} : {
        tools: {
          restrict(filter) {
            restrictedHistory.push(filter);
            return () => {};
          },
        },
      },
      followup(message) {
        agent.status = 'running';
        idlePromise = new Promise(resolve => { resolveIdle = resolve; });
        void (async () => {
          try {
            pushEvent(agent, { type: 'user/message', data: { message } });
            const pre = await runWaterfall(
              'agent/pre-step',
              { agent, messages: [message], turn: 1, step: 1 },
              async p => ({ kind: 'enter', messages: p.messages, startsRequestSeries: true }),
            );
            if (pre.kind !== 'enter') return;
            await runWaterfall('agent/request', { agent, turn: 1 }, async () => agent.options);
            if (options.onFollowup) {
              await options.onFollowup({ agent, message, pushEvent, executeNativeTool, runWaterfall, registeredTools });
            } else {
              pushEvent(agent, {
                type: 'assistant/message',
                data: {
                  usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 },
                },
              });
            }
          } finally {
            agent.status = 'idle';
            await emitEvent('agent/status', { agent, status: 'idle' });
            resolveIdle?.();
          }
        })();
      },
      whenIdle: () => idlePromise,
      cancel(cause, opts) {
        agent.cancelled = { cause, opts };
        agent.status = 'idle';
        resolveIdle?.();
      },
      _beginRunning() {
        agent.status = 'running';
        idlePromise = new Promise(resolve => { resolveIdle = resolve; });
      },
      _finishRunning() {
        agent.status = 'idle';
        resolveIdle?.();
      },
    };
    agentMap.set(sessionId, agent);
    if (initialState !== null) {
      projStates.set(session, initialState);
    } else if (projDef) {
      let st = projDef.init({ id: sessionId });
      for (const ev of events) st = projDef.apply(st, ev);
      projStates.set(session, st);
    }
    return { agent, session, inboxNextTurn, inboxNextStep };
  }

  return {
    ctx,
    on,
    emitEvent,
    runWaterfall,
    executeNativeTool,
    registeredTools,
    restrictedHistory,
    guardHandlers,
    projStates,
    createMockAgent,
    pushEvent,
    dispose() {
      for (const d of disposers) d?.();
    },
  };
}

let nextTestSessionId = 1;

function makeSeededComposition(overrides = {}) {
  const { nodes, sessionId: customSessionId, sessionFor, budget, store, ...compOverrides } = overrides;
  const h = harness({ spec: graph({ nodes: nodes ?? [node('nA', { terminal: true })] }), budget });
  const sessionId = customSessionId ?? `dsh-fix-sess-${nextTestSessionId++}`;
  const seeded = {
    ...h.seed,
    sessionId,
    epoch: 1,
    protocol: PROTOCOL,
    grants: h.seed.grants,
  };
  const comp = createDefaultDshComposition({
    ports: {
      store: store ?? h.ports.store,
      artifacts: h.ports.artifacts,
      policy: h.ports.policy,
      evaluator: h.ports.evaluator,
      digest: h.ports.digest,
      clock: h.ports.clock,
    },
    sessionFor: sessionFor ?? (() => seeded),
    ...compOverrides,
  });
  return { h: { ...h, seed: seeded }, composition: comp };
}

test('createDefaultDshComposition builds lightweight in-memory composition without SQLite', async () => {
  const require = createRequire(import.meta.url);
  const comp = createDefaultDshComposition();
  assert.equal(comp.version, DSH_HOST_VERSION);
  assert.equal(typeof comp.ports.store.createSession, 'function');
  assert.equal(typeof comp.ports.artifacts.put, 'function');
  assert.equal(typeof comp.ports.policy.inspect, 'function');
  assert.equal(typeof comp.ports.evaluator.evaluateTask, 'function');
  assert.equal(typeof comp.helpers.message, 'function');
  assert.equal(typeof comp.helpers.defineTool, 'function');
  assert.equal(typeof comp.helpers.projectionSchema, 'object');
  assert.ok(comp.helpers.projectionSchema);
  const loadedSqlite = Object.keys(require.cache).filter(key => key.includes('better-sqlite3'));
  assert.equal(loadedSqlite.length, 0);

  const msg = comp.helpers.message('hello');
  assert.equal(msg.role, 'user');
  assert.equal(msg.content[0].text, 'hello');

  const h = harness({ spec: graph({ nodes: [node('nA', { terminal: true })] }) });
  const inspection = comp.ports.policy.inspect(h.seed, h.seed.graph.spec.nodes[0], h.seed.operations.nA.payload, 100);
  assert.equal(inspection.authority.ok, true);
  const deniedNoGrant = comp.ports.policy.inspect({ ...h.seed, grants: [] }, h.seed.graph.spec.nodes[0], h.seed.operations.nA.payload, 100);
  assert.equal(deniedNoGrant.authority.ok, false);
  assert.equal(deniedNoGrant.authority.error.code, 'EFK_AUTHORITY_DENIED');
  const resumedMatch = comp.ports.policy.resume(h.seed, {}, {
    commandId: 'r1',
    expectedRevision: 1,
    epoch: 2,
    manifestRef: { ...h.seed.graphRef },
  });
  assert.equal(resumedMatch.ok, true);
});

test('deepseek-harness plugin entrypoint requires evofenceRuntime and validates supplied runtimes', async () => {
  assert.equal(pluginName, 'evofence-cordis-runtime');
  assert.deepEqual(pluginInject, ['tools', 'agents', 'sessionProjections', 'evofenceRuntime']);

  const noRuntime = createMockHarness();
  assert.throws(() => pluginApply(noRuntime.ctx), /requires an evofenceRuntime service/);

  const mock = createMockHarness({ getRuntime: createDefaultDshComposition() });
  const binding = pluginApply(mock.ctx);
  assert.equal(typeof binding.attach, 'function');
  assert.equal(typeof binding.status, 'function');
  assert.equal(typeof binding.dispose, 'function');
  binding.dispose();

  const mockNull = createMockHarness({ getRuntime: null });
  assert.throws(() => pluginApply(mockNull.ctx), /valid DshComposition/);

  const mockBadVersion = createMockHarness({ getRuntime: { ...createDefaultDshComposition(), version: '0.2.0-rc.2' } });
  assert.throws(() => pluginApply(mockBadVersion.ctx), { message: `DSH bundle requires ${DSH_HOST_RANGE}` });

  const { h, composition: customComp } = makeSeededComposition();
  const mockValid = createMockHarness({ getRuntime: customComp });
  const customBinding = pluginApply(mockValid.ctx);
  const { agent } = mockValid.createMockAgent(h.seed.sessionId);
  assert.equal(customBinding.attach(agent, 'start').ok, true);
  assert.equal(customBinding.session(agent.id).value.agent, agent);
  customBinding.dispose();

  const pluginDir = path.join(repoRoot, 'integrations/deepseek-harness');
  const indexSrc = fs.readFileSync(path.join(pluginDir, 'index.js'), 'utf8');
  assert.match(indexSrc, /evofence\/hosts\/dsh/);
  const patchYml = fs.readFileSync(path.join(pluginDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patchYml, /id:\s*evofence-cordis-runtime/);
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=24.9.0');
  assert.equal(pkg.engines?.dsh, DSH_HOST_RANGE);
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), []);
});

test('dsh-probe-support resolves cross-platform package roots and reports the host version range', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evofence-dsh-probe-'));
  try {
    const winPkg = path.join(tmp, 'win-appdata', 'npm', 'node_modules', '@deepseek-ai', 'dsh');
    fs.mkdirSync(winPkg, { recursive: true });
    fs.writeFileSync(path.join(winPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_HOST_VERSION }));

    const resolvedWin = resolvePackageRoot(
      { APPDATA: path.join(tmp, 'win-appdata') },
      'win32',
      tmp,
    );
    assert.equal(resolvedWin, path.resolve(winPkg));

    const linuxPkg = path.join(tmp, 'linux-prefix', 'lib', 'node_modules', '@deepseek-ai', 'dsh');
    fs.mkdirSync(linuxPkg, { recursive: true });
    fs.writeFileSync(path.join(linuxPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_HOST_VERSION }));

    const resolvedLinux = resolvePackageRoot(
      { npm_config_prefix: path.join(tmp, 'linux-prefix') },
      'linux',
      tmp,
    );
    assert.equal(resolvedLinux, path.resolve(linuxPkg));

    const overrideDir = path.join(tmp, 'override-dsh');
    assert.equal(
      resolvePackageRoot({ EVOFENCE_DSH_PACKAGE_ROOT: overrideDir }, 'linux', tmp),
      path.resolve(overrideDir),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const prov = provenance();
  assert.equal(prov.integrationGap.compatibleWithDeclaredHostRange, true);
  assert.ok(Array.isArray(prov.drift.missingEvidenceFiles));
  assert.ok(!prov.drift.missingEvidenceFiles.some(file => String(file).includes('undefined')));

  const inst = inspectInstallation();
  if (inst.available) {
    const req = createRequire(path.join(inst.packageRoot, 'package.json'));
    const cordisMod = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href);
    const Context = cordisMod.Context ?? cordisMod.default;
    const ctx = new Context();
    const tools = new Set();
    ctx.provide('tools', {
      register: definition => {
        tools.add(definition.name);
        return () => tools.delete(definition.name);
      },
      preExecute: () => () => {},
      async execute() { return { results: [] }; },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('agents', { list: () => [], get: () => undefined, on: () => () => {} });
    ctx.provide('sessionProjections', { register: () => () => {}, snapshot: () => ({ values: {} }) });
    ctx.provide('evofenceRuntime', createDefaultDshComposition());
    const plugin = await import(pathToFileURL(path.join(repoRoot, 'integrations/deepseek-harness/index.js')).href);
    const cordisBinding = ctx.plugin(plugin);
    await cordisBinding.await();
    assert.ok(tools.has('evofence_status'));
    assert.equal(tools.size, 6);
    await cordisBinding.dispose();
    assert.equal(tools.size, 0);
  }
});

test('Cordis bundle and native discovery enforce the inclusive DSH host floor', () => {
  assert.equal(DSH_HOST_RANGE, '>=0.2.2-rc.5');
  for (const [version, admitted] of [
    ['0.2.0-rc.2', false], ['0.2.1', false], ['0.2.2-rc', false], ['0.2.2-rc.4', false],
    ['0.2.2-rc.05', false], ['0.2.2-rc.5', true], ['0.2.2-rc.5+build.1', true],
    ['0.2.2-rc.6', true], ['0.2.2', true], ['0.2.3', true], ['0.2.3-alpha.2', true],
    ['1.0.0-rc.1', true], ['0.3', false], ['latest', false],
  ]) {
    assert.equal(isSupportedDshVersion(version), admitted, version);
    assert.equal(versionFailure({ available: true, version, packages: [{ version }] }, { version }),
      admitted ? null : 'DSH_VERSION_MISMATCH', version);
    const mock = createMockHarness({ getRuntime: createDefaultDshComposition({ version }) });
    if (admitted) pluginApply(mock.ctx).dispose();
    else assert.throws(() => pluginApply(mock.ctx), { message: `DSH bundle requires ${DSH_HOST_RANGE}` });
  }
  assert.throws(() => pluginApply(createMockHarness({ omitGuard: true, getRuntime: createDefaultDshComposition() }).ctx),
    /requires native agents, guarded tools/);
});

test('tools.guard tolerates earlier tools/pre-execute denial and restricts admin controls only', async () => {
  const { h, composition } = makeSeededComposition();
  const mock = createMockHarness({
    async onFollowup({ agent, pushEvent, executeNativeTool }) {
      pushEvent(agent, { type: 'tool/call', data: { callId: 'call-pre-denied' } });
      await executeNativeTool({
        callId: 'call-pre-denied',
        name: 'host_echo',
        arguments: { x: 1 },
        agent,
        signal: new AbortController().signal,
      });
      pushEvent(agent, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      });
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });

  mock.on('tools/pre-execute', async () => ({ kind: 'cancel' }));
  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);
  const attached = binding.attach(agent, 'start');
  assert.equal(attached.ok, true);

  assert.equal(mock.restrictedHistory.length, 1);
  assert.deepEqual(mock.restrictedHistory[0], {
    deny: [
      'evofence_pause',
      'evofence_resume',
      'evofence_reconcile',
      'evofence_evaluate',
    ],
  });
  assert.equal(mock.guardHandlers.length, 1);

  const stepRes = await binding.step(h.seed.sessionId);
  assert.equal(stepRes.ok, true);
  assert.equal(binding.status(h.seed.sessionId).value.health, 'active');

  const s = binding.session(h.seed.sessionId).value;
  const state = s.runtime.read(h.seed.sessionId).value;
  assert.equal(Object.values(state.receipts)[0].status, 'completed');
  binding.dispose();
  assert.equal(mock.guardHandlers.length, 0);
  assert.equal(mock.registeredTools.size, 0);
});

test('control tools are withheld from sessions this binding does not own', async () => {
  const { h, composition } = makeSeededComposition();
  const mock = createMockHarness();
  const binding = createDshBinding(mock.ctx, composition);
  const seeded = mock.createMockAgent(h.seed.sessionId);
  const ordinary = mock.createMockAgent('dsh-fix-ordinary-session');

  assert.equal(mock.registeredTools.size, 6);
  assert.equal(mock.restrictedHistory.length, 0);

  // The seed names another session, so this one stays ungoverned: ordinary work continues, but
  // the control surface must not appear in its schemas.
  assert.equal(binding.attach(ordinary.agent, 'start').ok, false);
  assert.deepEqual(mock.restrictedHistory[0], {
    deny: ['evofence_status', 'evofence_continue', 'evofence_pause', 'evofence_resume', 'evofence_reconcile', 'evofence_evaluate'],
  });

  // A governed session keeps status/continue executable (including direct native dispatch
  // outside a model step) and withholds only the admin four.
  assert.equal(binding.attach(seeded.agent, 'start').ok, true);
  assert.deepEqual(mock.restrictedHistory[1], {
    deny: ['evofence_pause', 'evofence_resume', 'evofence_reconcile', 'evofence_evaluate'],
  });
  assert.equal(mock.restrictedHistory.length, 2);

  binding.dispose();
  assert.equal(mock.registeredTools.size, 0);
});

test('a transient attach failure retries on idle and then binds', async () => {
  let ready = false;
  let seed;
  const { h, composition } = makeSeededComposition({
    sessionFor: agent => (ready && seed !== undefined)
      ? { ...seed, sessionId: agent.id }
      : { ...(seed ?? {}), sessionId: `pending-${agent.id}` },
  });
  seed = h.seed;
  const mock = createMockHarness();
  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);

  const failed = binding.attach(agent, 'start');
  assert.equal(failed.ok, false);
  assert.equal(mock.restrictedHistory.length, 1, 'a failed attach shields the session');
  assert.equal(mock.restrictedHistory[0].deny.length, 6);

  ready = true;
  await mock.emitEvent('agent/status', { agent, status: 'idle' });
  assert.equal(binding.session(agent.id).ok, true, 'the idle retry binds the same agent');
  assert.deepEqual(mock.restrictedHistory.length, 2);
  assert.deepEqual(mock.restrictedHistory[1], {
    deny: ['evofence_pause', 'evofence_resume', 'evofence_reconcile', 'evofence_evaluate'],
  });
  binding.dispose();
});

test('a session the composition refuses is not retried on idle', async () => {
  const { h, composition } = makeSeededComposition({ sessionFor: () => null });
  const mock = createMockHarness();
  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);

  assert.equal(binding.attach(agent, 'start').ok, false);
  const before = mock.restrictedHistory.length;
  await mock.emitEvent('agent/status', { agent, status: 'idle' });
  await mock.emitEvent('agent/status', { agent, status: 'idle' });
  assert.equal(binding.session(agent.id).ok, false);
  assert.equal(mock.restrictedHistory.length, before, 'a refused session is never probed again');
  binding.dispose();
});

test('a failed session projection registration is observable, not silent', async () => {
  const observed = [];
  const { h, composition } = makeSeededComposition({ onObservation: observation => observed.push(observation) });
  const failingRegistration = () => {
    const disposer = () => {};
    return Object.assign(disposer, {
      then: (onFulfilled, onRejected) => Promise.reject(new Error('register failed')).then(onFulfilled, onRejected),
    });
  };
  const mock = createMockHarness({
    sessionProjections: { register: failingRegistration, snapshot: () => ({ values: {} }) },
  });
  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);
  assert.equal(binding.attach(agent, 'start').ok, true);

  const deadline = Date.now() + 1000;
  while (!observed.some(o => o.type === 'projection/register-failed') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert(observed.some(o => o.type === 'projection/register-failed' && o.isError === true),
    'a rejected view registration reaches the bound session as an observation');
  binding.dispose();
});

test('DSH tool guard preserves EvoFence denial when an outer policy returns allow', async () => {
  let bodyCalls = 0;
  let policyCalls = 0;
  let result;
  const { h, composition } = makeSeededComposition({
    async allowTool() {
      policyCalls++;
      return { ok: false, error: { code: 'EFK_AUTHORITY_DENIED' } };
    },
  });
  const mock = createMockHarness({
    tools: { counter() { bodyCalls++; } },
    async onFollowup({ agent, pushEvent, executeNativeTool }) {
      pushEvent(agent, { type: 'tool/call', data: { callId: 'counter-call' } });
      result = await executeNativeTool({
        agent, callId: 'counter-call', name: 'counter', arguments: {}, signal: new AbortController().signal,
      });
      pushEvent(agent, { type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });
  mock.on('tools/pre-execute', async (_exec, next) => {
    await next();
    return { kind: 'allow' };
  });
  const binding = createDshBinding(mock.ctx, composition);
  assert.ok(binding.attach(mock.createMockAgent(h.seed.sessionId).agent, 'start').ok);
  assert.ok((await binding.step(h.seed.sessionId)).ok);
  assert.equal(policyCalls, 1);
  assert.equal(bodyCalls, 0);
  assert.equal(result.isError, true);
  assert.equal(binding.status(h.seed.sessionId).value.health, 'active');
  binding.dispose();
});

test('evofence_continue works mid-turn during active host.agent execution and cleans up jobs', async () => {
  let activeTurnContinuationResult = null;
  let duplicateContinuationResult = null;
  let turnCount = 0;
  const observed = [];
  const { h, composition } = makeSeededComposition({
    nodes: [node('nA', { terminal: true }), node('nB', { terminal: true })],
    onObservation: observation => observed.push(observation),
  });

  const mock = createMockHarness({
    async onFollowup({ agent, pushEvent, executeNativeTool }) {
      turnCount += 1;
      if (turnCount === 1) {
        pushEvent(agent, { type: 'tool/call', data: { callId: 'call-cont-1' } });
        activeTurnContinuationResult = await executeNativeTool({
          callId: 'call-cont-1',
          name: 'evofence_continue',
          arguments: {},
          agent,
          signal: new AbortController().signal,
        });
        pushEvent(agent, { type: 'tool/call', data: { callId: 'call-cont-2' } });
        duplicateContinuationResult = await executeNativeTool({
          callId: 'call-cont-2',
          name: 'evofence_continue',
          arguments: {},
          agent,
          signal: new AbortController().signal,
        });
      }
      pushEvent(agent, {
        type: 'assistant/message',
        data: { turn: turnCount, step: 1, usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 } },
      });
      pushEvent(agent, { type: 'turn/end', data: { turn: turnCount, reason: { kind: 'completed' } } });
    },
  });

  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);
  assert.equal(binding.attach(agent, 'start').ok, true);

  const step1 = await binding.step(h.seed.sessionId);
  assert.equal(step1.ok, true);
  assert.equal(activeTurnContinuationResult.isError, false);
  assert.deepEqual(JSON.parse(activeTurnContinuationResult.value), { ok: true });
  assert.equal(duplicateContinuationResult.isError, false);
  const dupParsed = JSON.parse(duplicateContinuationResult.value);
  assert.equal(dupParsed.ok, false);
  assert.equal(dupParsed.error.code, 'EFK_REVISION_CONFLICT');

  const deadline = Date.now() + 2000;
  while (turnCount < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(turnCount, 2);
  while (!observed.some(o => o.type === 'continue/settled') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert(observed.some(o => o.type === 'continue/settled' && o.isError === false),
    'the queued continuation reports its own settlement');
  assert.equal(binding.status(h.seed.sessionId).value.health, 'active');

  const s = binding.session(h.seed.sessionId).value;
  const receipts = Object.values(s.runtime.read(h.seed.sessionId).value.receipts);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].status, 'completed');
  assert.equal(receipts[1].status, 'completed');
  await binding.evaluate(h.seed.sessionId, receipts[0].effectId);
  await binding.evaluate(h.seed.sessionId, receipts[1].effectId);
  binding.dispose();
});

test('DSH admits one model request and a tool continuation', async () => {
  const defaultCase = makeSeededComposition();
  let defaultSecondDecision = null;
  const mockDefault = createMockHarness({
    async onFollowup({ agent, pushEvent, executeNativeTool, runWaterfall }) {
      pushEvent(agent, { type: 'tool/call', data: { callId: 'call-1' } });
      await executeNativeTool({
        callId: 'call-1',
        name: 'host_echo',
        arguments: { n: 1 },
        agent,
        signal: new AbortController().signal,
      });
      pushEvent(agent, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      });
      defaultSecondDecision = await runWaterfall(
        'agent/pre-step',
        { agent, messages: [], turn: 1, step: 2 },
        async p => ({ kind: 'enter', messages: p.messages, startsRequestSeries: true }),
      );
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });
  const b1 = createDshBinding(mockDefault.ctx, defaultCase.composition);
  assert.equal(b1.attach(mockDefault.createMockAgent(defaultCase.h.seed.sessionId).agent, 'start').ok, true);
  const r1 = await b1.step(defaultCase.h.seed.sessionId);
  assert.equal(r1.ok, true);
  assert.equal(defaultSecondDecision.kind, 'reject');
  const s1 = b1.session(defaultCase.h.seed.sessionId).value;
  const receipt1 = Object.values(s1.runtime.read(defaultCase.h.seed.sessionId).value.receipts)[0];
  assert.equal(receipt1.status, 'unknown');
  assert.equal(b1.status(defaultCase.h.seed.sessionId).value.health, 'degraded');
  b1.dispose();

  const multiCase = makeSeededComposition({
    budget: { maxRequests: 1, maxConcurrentRequests: 1 },
  });
  let providerCalls = 0;
  let secondDecision;
  const mockMulti = createMockHarness({
    async onFollowup({ agent, pushEvent, executeNativeTool, runWaterfall }) {
      providerCalls++;
      pushEvent(agent, { type: 'tool/call', data: { callId: 'call-m1' } });
      await executeNativeTool({
        callId: 'call-m1',
        name: 'host_echo',
        arguments: { n: 1 },
        agent,
        signal: new AbortController().signal,
      });
      pushEvent(agent, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
      });
      secondDecision = await runWaterfall(
        'agent/pre-step',
        { agent, messages: [], turn: 1, step: 2 },
        async p => ({ kind: 'enter', messages: p.messages, startsRequestSeries: true }),
      );
      if (secondDecision.kind === 'enter') providerCalls++;
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });
  const b2 = createDshBinding(mockMulti.ctx, multiCase.composition);
  assert.equal(b2.attach(mockMulti.createMockAgent(multiCase.h.seed.sessionId).agent, 'start').ok, true);
  const r2 = await b2.step(multiCase.h.seed.sessionId);
  assert.equal(r2.ok, true);
  const s2 = b2.session(multiCase.h.seed.sessionId).value;
  const effId = Object.keys(s2.runtime.read(multiCase.h.seed.sessionId).value.effects)[0];
  const rec2 = Object.values(s2.runtime.read(multiCase.h.seed.sessionId).value.receipts)[0];
  assert.equal(secondDecision.kind, 'reject');
  assert.equal(providerCalls, 1);
  assert.equal(rec2.status, 'unknown');
  assert.equal(rec2.usage.length, 1);
  assert.equal(rec2.usage[0].inputUncached, 20);
  assert.equal(rec2.usage[0].total, 30);
  const report = await s2.host.usage({ effectId: effId, requestIds: [] });
  assert.equal(report.ok, true);
  assert.equal(report.value.usage.length, 1);
  b2.dispose();
});

test('a continuation queued by a replaced native agent cannot step its successor with the same id', async () => {
  const { h, composition } = makeSeededComposition();
  const mock = createMockHarness();
  const binding = createDshBinding(mock.ctx, composition);
  const first = mock.createMockAgent(h.seed.sessionId).agent;
  assert.ok(binding.attach(first, 'start').ok);
  first._beginRunning();
  assert.ok(binding.continue(first.id).ok);
  const second = mock.createMockAgent(first.id).agent;
  assert.ok(binding.attach(second, 'resume').ok);
  first._finishRunning();
  const settled = await binding.settle(first.id);
  assert.equal(settled.error.code, 'EFK_HOST_SESSION_MISMATCH');
  assert.deepEqual(second.session.snapshotEvents(), []);
  assert.equal(binding.status(first.id).value.health, 'active');
  binding.dispose();
});

test('resume recovery restores receipts, usages, dispatched, and boardLinks without board conflict', async t => {
  const { h, composition } = makeSeededComposition();
  const mock1 = createMockHarness({
    async onFollowup({ agent, pushEvent, executeNativeTool }) {
      pushEvent(agent, { type: 'tool/call', data: { callId: 'call-rec' } });
      await executeNativeTool({
        callId: 'call-rec',
        name: 'host_echo',
        arguments: { ok: true },
        agent,
        signal: new AbortController().signal,
      });
      pushEvent(agent, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 } },
      });
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });

  const b1 = createDshBinding(mock1.ctx, composition);
  const { agent: agent1 } = mock1.createMockAgent(h.seed.sessionId);
  assert.equal(b1.attach(agent1, 'start').ok, true);
  assert.equal((await b1.step(h.seed.sessionId)).ok, true);
  const s1 = b1.session(h.seed.sessionId).value;
  const stateBefore = s1.runtime.read(h.seed.sessionId).value;
  const effId = Object.keys(stateBefore.effects)[0];
  const eff1 = stateBefore.effects[effId];
  const link = {
    taskId: 'task-1',
    nodeId: 'nA',
    attemptId: eff1.binding.attemptId,
    ownerClaimId: 'claim-1',
    ownerSessionId: h.seed.sessionId,
  };
  assert.equal(b1.projectBoard(h.seed.sessionId, link).ok, true);
  mock1.pushEvent(agent1, { type: 'user/message', data: { message: 'sync-snapshot' } });
  assert.equal(mock1.projStates.get(agent1.session).recovery, undefined, 'projection is reducer-owned');
  const savedEvents = agent1.session.snapshotEvents();
  s1.runtime.close(h.seed.sessionId);
  b1.dispose();

  const mock2 = createMockHarness();
  const b2 = createDshBinding(mock2.ctx, composition);
  const { agent: agent2 } = mock2.createMockAgent(h.seed.sessionId, savedEvents);
  const reattached = b2.attach(agent2, 'resume');
  assert.equal(reattached.ok, true);

  const s2 = b2.session(h.seed.sessionId).value;
  assert.equal(s2.receipts.has(effId), true);
  assert.equal(s2.usages.has(effId), true);
  assert.equal(s2.dispatched.size > 0, true);
  assert.equal(s2.boardLinks.get('task-1')?.ownerClaimId, 'claim-1');

  const rec = await s2.host.reconcile({ sessionId: h.seed.sessionId, targetIds: [effId] });
  assert.equal(rec.ok, true);
  assert.equal(rec.value[0].verdict, 'resolved');
  assert.equal(rec.value[0].receipt.status, 'completed');
  const usg = await s2.host.usage({ effectId: effId, requestIds: [] });
  assert.equal(usg.ok, true);
  assert.equal(usg.value.usage[0].total, 60);
  b2.dispose();

  // Also verify active-claim team/task boardLinks survive reopen and pass observe() without EFK_HOST_BOARD_AUTHORITY_CONFLICT
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ef-dsh-recovery-'));
  const filename = path.join(temp, 'd.db');
  const digest = makeSeededComposition().composition.ports.digest;
  let storeB = createSqliteEventStore({ filename, digest });
  t.after(() => { storeB?.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const { h: hB, composition: compB } = makeSeededComposition({ store: storeB });
  const mockB1 = createMockHarness({
    async onFollowup({ agent, pushEvent }) {
      pushEvent(agent, { type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      // Omit turn/end so effect stays unknown and kernel claim remains active across resume
    },
  });
  const bb1 = createDshBinding(mockB1.ctx, compB);
  const { agent: aB1 } = mockB1.createMockAgent(hB.seed.sessionId);
  assert.equal(bb1.attach(aB1, 'start').ok, true);
  assert.equal((await bb1.step(hB.seed.sessionId)).ok, true);
  const sb1 = bb1.session(hB.seed.sessionId).value;
  const activeClaim = sb1.runtime.read(hB.seed.sessionId).value.scheduler.claims[0];
  assert.ok(activeClaim);
  assert.equal(bb1.projectBoard(hB.seed.sessionId, {
    taskId: 'task-active',
    nodeId: activeClaim.binding.nodeId,
    attemptId: activeClaim.binding.attemptId,
    ownerClaimId: activeClaim.claimId,
    ownerSessionId: hB.seed.sessionId,
  }).ok, true);
  mockB1.pushEvent(aB1, { type: 'team/task', data: { task: { id: 'task-active', status: 'in_progress', ownerId: hB.seed.sessionId } } });
  const eventsB = aB1.session.snapshotEvents();
  sb1.runtime.close(hB.seed.sessionId);
  bb1.dispose();
  storeB.close();
  const program = `
    import { createSqliteEventStore } from ${JSON.stringify(new URL('../dist/storage/index.js', import.meta.url).href)};
    import {createHash} from 'node:crypto';
    const digest = {digest: bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')};
    const db = createSqliteEventStore({filename: process.argv[1], digest});
    try {
      const metadata = db.sessionMetadata.read(process.argv[2], 'evofence-dsh-recovery-v1').value;
      process.stdout.write(JSON.stringify(JSON.parse(metadata).boardLinks['task-active']));
    } finally { db.close(); }
  `;
  const reopened = spawnSync(process.execPath, ['--input-type=module', '-e', program, filename, hB.seed.sessionId], { encoding: 'utf8' });
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(JSON.parse(reopened.stdout).ownerClaimId, activeClaim.claimId);

  storeB = createSqliteEventStore({ filename, digest });
  const mockB2 = createMockHarness();
  const bb2 = createDshBinding(mockB2.ctx, { ...compB, ports: { ...compB.ports, store: storeB } });
  const { agent: aB2 } = mockB2.createMockAgent(hB.seed.sessionId, eventsB);
  assert.equal(bb2.attach(aB2, 'resume').ok, true);
  const sb2 = bb2.session(hB.seed.sessionId).value;
  const obs = await sb2.host.observe(hB.seed.sessionId);
  assert.equal(obs.ok, true);
  assert.equal(obs.value.boardOwners.length, 1);
  assert.equal(obs.value.boardOwners[0].ownerClaimId, activeClaim.claimId);
  bb2.dispose();
});

test('port stores failed Receipt on invocationUsage conflict and wires AbortSignal to host.cancel for host.tool', async () => {
  const { h, composition } = makeSeededComposition();
  const mock = createMockHarness({
    async onFollowup({ agent, pushEvent }) {
      pushEvent(agent, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 999 },
        },
      });
      pushEvent(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });

  const binding = createDshBinding(mock.ctx, composition);
  const { agent } = mock.createMockAgent(h.seed.sessionId);
  assert.equal(binding.attach(agent, 'start').ok, true);
  const s = binding.session(h.seed.sessionId).value;

  const badUsageStep = await binding.step(h.seed.sessionId);
  assert.equal(badUsageStep.ok, true);
  const storedReceipt = [...s.receipts.values()][0];
  assert.ok(storedReceipt);
  assert.equal(storedReceipt.status, 'unknown');
  assert.equal(storedReceipt.error.code, 'EFK_USAGE_CONFLICT');
  binding.dispose();

  // Separate test for cancellable AbortSignal in host.tool wired to host.cancel
  let signalFromTool = null;
  const hTool = harness({
    spec: graph({ nodes: [node('t1', { terminal: true })] }),
  });
  const argsRef = hTool.persist('tool-args-1', 'NodeContext', {});
  const toolSessId = `dsh-fix-sess-${nextTestSessionId++}`;
  const toolSeed = { ...hTool.seed, sessionId: toolSessId, epoch: 1, protocol: PROTOCOL };
  const toolComp = createDefaultDshComposition({
    ports: {
      store: hTool.ports.store,
      artifacts: hTool.ports.artifacts,
      policy: hTool.ports.policy,
      evaluator: hTool.ports.evaluator,
      digest: hTool.ports.digest,
      clock: hTool.ports.clock,
    },
    sessionFor: () => toolSeed,
  });
  const cancelCtx = createMockHarness({
    tools: {
      slow_tool(_args, exec) {
        signalFromTool = exec.signal;
        return new Promise(resolve => {
          exec.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
        });
      },
    },
  });
  const cb = createDshBinding(cancelCtx.ctx, toolComp);
  const { agent: ca } = cancelCtx.createMockAgent(toolSessId);
  assert.equal(cb.attach(ca, 'start').ok, true);
  const cs = cb.session(toolSessId).value;
  const execEffect = {
    protocol: PROTOCOL,
    effectId: 'eff-cancel-1',
    authorityRef: toolSeed.grants[0].grantId,
    kind: 'host.tool',
    binding: {
      sessionId: toolSessId,
      hostSessionId: null,
      graph: { digest: toolSeed.graphRef.digest, graphId: toolSeed.graph.spec.graphId, revision: toolSeed.graph.spec.revision },
      nodeId: 't1',
      attemptId: 'node0:a1:e1',
      attemptOrdinal: 1,
      epoch: 1,
      baseDigest: null,
    },
    payload: {
      argumentsRef: argsRef,
      assetRef: null,
      context: null,
      deliveryGuarantee: 'none',
      graphRef: null,
      previousSnapshot: null,
      targetIds: [],
      toolName: 'slow_tool',
    },
    inputRefs: [],
    leases: [],
    reservationRef: 'node0:a1:e1',
    deadline: hTool.ports.clock.now() + 5000,
    idempotencyKey: 'idem-cancel-1',
  };
  const pendingExec = cs.host.execute({
    effect: execEffect,
    grant: toolSeed.grants[0],
    demands: [],
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  const cancelled = await cs.host.cancel({ sessionId: toolSessId, targetIds: [execEffect.effectId] });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.targets[0].observability.includes('native-tool-signal-aborted'), true);
  await pendingExec;
  assert.ok(signalFromTool);
  assert.equal(signalFromTool.aborted, true);
  cb.dispose();
});
