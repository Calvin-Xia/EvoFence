/** Build first. Optional argument is a second compiled dist/ directory for comparison. */
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, ledgerPath } from '../dist/lib/ledger.js';
import { fixture, registration } from '../test/l3-eval-fixtures.test.js';

async function load(directory) {
  const root = pathToFileURL(directory + '/');
  return {
    cli: fileURLToPath(new URL('cli.js', root)),
    ...await import(new URL('lib/report.js', root)),
    ...await import(new URL('kernel/evaluation/index.js', root)),
  };
}

const current = await load('dist');
const previous = process.argv[2] && await load(process.argv[2]);

async function measure(label, operation) {
  const candidates = previous ? [previous, current] : [current];
  const samples = candidates.map(() => []);
  const expected = await operation(current);
  for (const candidate of candidates) assert.deepStrictEqual(await operation(candidate), expected);
  for (let i = 0; i < 5; i++) {
    for (const [j, candidate] of candidates.entries()) {
      const start = performance.now();
      const result = await operation(candidate);
      samples[j].push(performance.now() - start);
      assert.deepStrictEqual(result, expected);
    }
  }
  const times = samples.map(s => s.sort((a, b) => a - b)[2]);
  console.log(label, times.map(t => t.toFixed(2) + ' ms').join(' -> '),
    previous ? (times[0] / times[1]).toFixed(1) + 'x' : '');
}

function snapshot(rounds) {
  const events = [];
  const add = (event_type, payload) => events.push({ seq: events.length + 1, run_id: 'run', event_type, payload });
  add('run.started', { adapter: 'pi', requested_iterations: rounds });
  for (let i = 1; i <= rounds; i++) {
    add('adapter.finished', { iteration: i, reported_usage: {
      tokens_complete: true, tokens_total: 100, cost_complete: true, cost_currency: 'USD', reported_cost: 0.001,
    } });
    add('budget.tokens.observed', { observed_total: i * 100 });
    add('budget.usd.observed', { observed_total_usd_micros: i * 1000 });
  }
  add('run.finished', { iterations: rounds });
  return { integrity: { valid: true, events: events.length }, events, generations: [] };
}

console.log(process.version, process.platform, process.arch, 'median of 5, in-memory unless marked CLI');
for (const rounds of [10, 10000]) {
  const data = snapshot(rounds);
  await measure('budget ' + rounds, api => api.buildBudgetForecast(data));
  await measure('report ' + rounds, async api => {
    const report = await api.buildEvolutionReport({ root: '.', ledger: { readSnapshot: () => data } });
    assert.equal(report.budgets.tokens_total, rounds * 100);
    assert.equal(report.budgets.usd_total, rounds / 1000);
    const { generated_at, ledger: { read_at, ...ledger }, ...fields } = report;
    return { ...fields, ledger };
  });
}
for (const count of [0, 400]) {
  const f = fixture();
  for (let i = 0; i < count; i++) f.report.artifactRefs.push(f.put('extra-' + i, 'Deliverable', 'result-' + i));
  const reg = registration();
  await measure('evaluate ' + (count + 4), api => {
    const result = api.createTaskEvaluator(reg, f.context).evaluateReport(f.task, f.report);
    assert.equal(result.value?.decision.outcome, 'completed');
    return result;
  });
}
// Include process start, Git discovery, SQLite read, full chain verification and JSON output.
// Populate once outside of timing, then run both binaries against the same read-only ledger.
const cwd = mkdtempSync(join(tmpdir(), 'evofence-review-'));
try {
  execFileSync('git', ['init', '--quiet'], { cwd });
  mkdirSync(join(cwd, '.evofence'));
  const ledger = new Ledger(ledgerPath(cwd));
  try {
    const { events } = snapshot(10000);
    ledger.db.transaction(() => {
      for (const event of events) ledger.append(event.event_type, event.run_id, event.payload);
    })();
  } finally {
    ledger.close();
  }
  await measure('CLI budget 10000', api => {
    const json = execFileSync(process.execPath, [api.cli, 'budget', '--json'], { cwd, encoding: 'utf8' });
    const forecast = JSON.parse(json);
    assert.equal(forecast.tokens.used, 1000000);
    assert.equal(forecast.usd.used, 10);
    return forecast;
  });
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
