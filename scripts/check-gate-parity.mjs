/**
 * Gate-parity guard (audit G10).
 *
 * `.github/workflows/ci.yml` and `.github/workflows/publish.yml` hand-replicate the project gates
 * instead of calling `npm run check`, so each gate reports its own failure. Dropping a script from
 * `package.json#scripts.check`, or dropping a shared CI/publish step, would otherwise weaken a
 * workflow silently. This guard reads `package.json`, `ci.yml`, and `publish.yml` and asserts:
 *
 *   1. every script inside `check`, plus the shared workflow gates (`build`, `config:doc`,
 *      `check:skips`, `check:gate-parity`, `test:e2e`), is executed by both workflows;
 *   2. both workflows declare a job `timeout-minutes` (`node --test` has no default timeout, so a
 *      hung test otherwise holds a runner until GitHub's six-hour default).
 *
 * It is not part of `check` (it audits CI/publish, not the source tree); both workflows run it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** `npm run a && npm run b && npm test` -> ['a', 'b', 'test']. */
export function scriptsIn(command) {
  return String(command)
    .split('&&')
    .map((part) => part.trim())
    .map((part) => /^npm (?:run )?([\w:-]+)$/.exec(part))
    .filter((match) => match !== null)
    .map((match) => match[1]);
}

/** Names of the npm scripts a workflow executes through `run: npm ...`. */
export function workflowScripts(workflowText) {
  const found = new Set();
  for (const match of workflowText.matchAll(/run:\s*npm (?:run )?([\w:-]+)/g)) found.add(match[1]);
  for (const match of workflowText.matchAll(/run:\s*(npm (?:run )?[\w:-]+)/g)) found.add(scriptsIn(match[1])[0]);
  return found;
}

export const SHARED_WORKFLOW_GATES = ['build', 'config:doc', 'check:skips', 'check:gate-parity', 'test:e2e'];

/**
 * Problems found, as human-readable lines. An empty array means the composition is in parity.
 * The inputs are parameters so the negative controls in `test/audit-2026-10-07-fixes.test.js`
 * and `test/pi-opencode-ci-fixes.test.js` can mutate them.
 */
export function gateParityProblems({ pkg, ci, publish }) {
  const problems = [];
  const checkScripts = scriptsIn(pkg?.scripts?.check ?? '');
  if (checkScripts.length === 0) problems.push('package.json#scripts.check does not name any npm script');
  const requiredScripts = [...new Set([...checkScripts, ...SHARED_WORKFLOW_GATES])];
  for (const [file, workflow] of [['ci.yml', ci], ['publish.yml', publish]]) {
    const runs = workflowScripts(workflow ?? '');
    for (const name of requiredScripts) {
      if (!runs.has(name)) {
        const source = checkScripts.includes(name) ? 'check' : 'CI/publish gate';
        problems.push(`${source} runs "${name}" but .github/workflows/${file} never executes it`);
      }
    }
    if (!/timeout-minutes:\s*\d+/m.test(workflow ?? '')) {
      problems.push(`.github/workflows/${file} declares no job timeout-minutes`);
    }
  }
  return problems;
}

function main() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const read = (name) => readFileSync(path.join(root, name), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const problems = gateParityProblems({
    pkg,
    ci: read('.github/workflows/ci.yml'),
    publish: read('.github/workflows/publish.yml'),
  });
  const checkScripts = scriptsIn(pkg.scripts.check);
  process.stdout.write(`gate parity: check = ${checkScripts.join(' + ')}; ${problems.length} problem(s)\n`);
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`- ${problem}\n`);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
