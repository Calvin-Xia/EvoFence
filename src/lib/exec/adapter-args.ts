/**
 * Exec domain · adapter argv construction.
 *
 * Extracted verbatim from the 0.3.0 `src/lib/adapter.js` (argv builders, the shared task
 * pointer, and Claude's USD-budget formatter). The public entry `src/lib/adapter.ts`
 * re-exports `claudeCodeArgs` / `piArgs` so the domain boundary is unchanged.
 */
import { convertUsd } from '../gate/budget.js';
import { EvoFenceError } from './errors.js';

export const TASK_POINTER = 'Read and follow .evofence-task.md. Complete the requested EvoFence phase and stop.';

export function codexArgs({ cwd: _cwd, model }: { cwd?: string; model?: string | null }): string[] {
  const args = ['--ask-for-approval', 'never', 'exec', '--sandbox', 'workspace-write', '--json', '--cd', '.', TASK_POINTER];
  if (model) args.splice(args.length - 1, 0, '--model', model);
  return args;
}

export function openCodeArgs({ model, agent }: { model?: string | null; agent?: string | null }): string[] {
  const args = ['run', '--dir', '.', '--format', 'json'];
  if (model) args.push('--model', model);
  if (agent) args.push('--agent', agent);
  args.push(TASK_POINTER);
  return args;
}

/** Claude diagnostics are part of the adapter contract. */
export function usdToMicros(value: number, rounding: 'floor' | 'ceil' = 'floor'): number {
  return convertUsd(value, rounding, {
    invalid: 'Claude USD budget must be a finite, non-negative number.',
    decimal: 'Claude USD budget could not be represented as a decimal amount.',
    range: 'Claude USD amount exceeds EvoFence safe accounting range.',
  });
}

export function formatUsdBudget(value: number): string {
  const micros = usdToMicros(value);
  if (micros < 1) {
    throw new EvoFenceError('INVALID_BUDGET', 'Claude USD budget must be at least $0.000001.');
  }
  const whole = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

export function claudeCodeArgs({ model, agent, maxBudgetUsd = null }: { model?: string | null; agent?: string | null; maxBudgetUsd?: number | null }): string[] {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'auto',
    '--permission-prompts', 'none',
  ];
  if (model) args.push('--model', model);
  if (agent) args.push('--agent', agent);
  if (maxBudgetUsd !== null) args.push('--max-budget-usd', formatUsdBudget(maxBudgetUsd));
  args.push(TASK_POINTER);
  return args;
}

export function piArgs({ model, extensionPath = null }: { model?: string | null; extensionPath?: string | null }): string[] {
  const args = [
    '--mode', 'json',
    '--no-session',
    '--no-approve',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
  ];
  if (extensionPath) args.push('--extension', extensionPath);
  if (model) args.push('--model', model);
  args.push(TASK_POINTER);
  return args;
}
