/**
 * `evofence doctor` — read-only presentation of the run preflight judgement.
 *
 * DOMAIN: CLI handler (node `l2_doctor_align`). The checks call the same loaders and judgement
 * functions as `run`; this handler only turns their original errors into the stable view.
 */
import type { EvoFenceConfig, EvoFenceContract } from '../../../types/index.js';
import { EvoFenceError } from '../../errors.js';
import { adapterCommand } from '../../adapter.js';
import { loadPrivateHoldout } from '../../contract.js';
import { loadRequiredConfigDocumentSync, loadRequiredContractDocumentSync } from '../../config/index.js';
import { ledgerPath } from '../../ledger.js';
import { requireEvidenceConfigured } from '../../policy.js';
import { canTerminateProcessTree, resolveExecutableOnPath } from '../../process.js';
import { assertGitVersionAtLeast, hasHeadCommit, repositoryRoot } from '../../git.js';
import {
  checkAdapterIsolation,
  checkAdapterName,
  checkClaudeTokenBudget,
  checkCostBudget,
  checkHoldoutExposure,
  checkProcessTree,
  type PreflightRefusal,
} from '../../exec/preflight-policy.js';
import { ensurePrivateIgnored } from '../../exec/runner-candidate.js';
import { jsonDocument, type Write } from '../output.js';
import { booleanOption, openReadOnlyLedger, stringOption, type CommandContext } from './context.js';
import { attemptHoldoutAutoFix, type DoctorAction, type HoldoutFix } from './doctor-fix.js';

export type { DoctorAction };

export interface DoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: 'ok' | 'refused';
  readonly code: string | null;
  readonly remediation: string;
  readonly action?: DoctorAction;
}

const NO_ACTION = 'No action required.';
const POLICY_REMEDIATION = 'Fix the reported contract.yaml or config.yaml problem, then rerun doctor.';
const EVIDENCE_REMEDIATION = 'Add a hard invariant or public evidence command, or configure objective.command when improvement is required.';
const HOLDOUT_REMEDIATION = 'Keep .evofence/private/holdout.yaml excluded from Git; pass --allow-readable-holdout only if you accept possible oracle exposure, or use a container or VM with restricted mounts.';
const ADAPTER_REMEDIATION = 'Set the incompatible budget to null, choose a compatible adapter, ensure its CLI binary is on PATH, or pass the required isolation opt-in.';
const PROCESS_REMEDIATION = 'Use a host that can terminate the agent process tree, or remove the live token/USD budget.';
const LEDGER_REMEDIATION = 'Restore or repair the ledger, ensure Git >= 2.42 and an initial commit exist, then rerun doctor.';

interface DoctorOptions {
  readonly allowUnisolatedAgent: boolean;
  readonly allowReadableHoldout: boolean;
}

type CheckAction = () => void | null | PreflightRefusal | Promise<void | null | PreflightRefusal>;

async function presentCheck(
  id: string,
  label: string,
  remediation: string,
  action: CheckAction,
): Promise<DoctorCheck> {
  try {
    const refusal = await action();
    if (refusal) {
      return { id, label, status: 'refused', code: refusal.code, remediation };
    }
    return { id, label, status: 'ok', code: null, remediation: NO_ACTION };
  } catch (error) {
    if (!(error instanceof EvoFenceError)) throw error;
    return { id, label, status: 'refused', code: error.code, remediation };
  }
}

async function doctorChecksOnce(root: string, adapter: string, options: DoctorOptions): Promise<DoctorCheck[]> {
  let contract: EvoFenceContract | null = null;
  let config: EvoFenceConfig | null = null;
  let costLimitMicros: number | null = null;
  const contractForCheck = (): EvoFenceContract => {
    if (contract === null) contract = loadRequiredContractDocumentSync(root);
    return contract;
  };
  const configForCheck = (): EvoFenceConfig => {
    if (config === null) config = loadRequiredConfigDocumentSync(root);
    return config;
  };

  const checks: DoctorCheck[] = [];
  checks.push(await presentCheck('contract-config', 'Contract and config loading', POLICY_REMEDIATION, () => {
    contract = loadRequiredContractDocumentSync(root);
    config = loadRequiredConfigDocumentSync(root);
  }));
  checks.push(await presentCheck('evidence-config', 'Evidence configuration', EVIDENCE_REMEDIATION, () => {
    requireEvidenceConfigured(contractForCheck());
  }));
  checks.push(await presentCheck('holdout-exposure', 'Private holdout exposure', HOLDOUT_REMEDIATION, async () => {
    const holdout = await loadPrivateHoldout(root);
    const exposureRefusal = checkHoldoutExposure(holdout.length, options.allowReadableHoldout);
    if (exposureRefusal) return exposureRefusal;
    await ensurePrivateIgnored(root);
  }));
  const budgetCheck = await presentCheck('budget-adapter', 'Budget and adapter compatibility', ADAPTER_REMEDIATION, () => {
    const adapterRefusal = checkAdapterName(adapter);
    if (adapterRefusal) return adapterRefusal;
    const policy = contractForCheck();
    const costPolicy = checkCostBudget(policy.budgets.max_usd, adapter);
    costLimitMicros = costPolicy.costLimitMicros;
    if (costPolicy.refusal) return costPolicy.refusal;
    const isolationRefusal = checkAdapterIsolation(adapter, options.allowUnisolatedAgent, 'preflight');
    if (isolationRefusal) return isolationRefusal;
    const claudeRefusal = checkClaudeTokenBudget(adapter, policy.budgets.max_tokens);
    if (claudeRefusal) return claudeRefusal;
    const command = adapterCommand(configForCheck(), adapter);
    if (!resolveExecutableOnPath(command)) {
      return {
        code: 'ADAPTER_COMMAND_NOT_FOUND',
        message: `Adapter "${adapter}" command was not found on PATH: ${command}`,
      };
    }
    return null;
  });
  checks.push(budgetCheck);
  // `run` stops at the first adapter/budget refusal. Do not report a dependent process-tree
  // refusal for a configuration that can never reach that check; the shared policy still owns
  // both judgements, and this keeps doctor/run's first blocking code aligned on every host.
  if (budgetCheck.status === 'ok') {
    checks.push(await presentCheck('process-tree', 'Process-tree termination capability', PROCESS_REMEDIATION, async () => {
      return checkProcessTree(
        contractForCheck().budgets.max_tokens,
        costLimitMicros,
        adapter,
        await canTerminateProcessTree(),
      );
    }));
  }
  checks.push(await presentCheck('ledger-integrity', 'Ledger integrity', LEDGER_REMEDIATION, async () => {
    const ledger = openReadOnlyLedger(ledgerPath(root));
    let activeGeneration = null;
    try {
      const integrity = ledger.verifyIntegrity();
      if (!integrity.valid) throw new EvoFenceError('LEDGER_CORRUPT', `SQLite ledger integrity verification failed at event ${integrity.sequence}.`);
      activeGeneration = ledger.activeGeneration();
    } finally {
      ledger.close();
    }
    await assertGitVersionAtLeast(root, 2, 42, 'EvoFence worktrees and attribute-pinned audit diffs');
    if (!activeGeneration && !(await hasHeadCommit(root))) {
      throw new EvoFenceError('UNBORN_HEAD', 'Repository has no commits yet (unborn HEAD). Create an initial commit before running EvoFence.');
    }
  }));
  return checks;
}

async function doctorChecks(root: string, adapter: string, fix: boolean, options: DoctorOptions): Promise<DoctorCheck[]> {
  const initial = await doctorChecksOnce(root, adapter, options);
  if (!fix) return initial;

  const actions = new Map<string, { action: DoctorAction; rollback?: () => Promise<void> }>();
  let recheck = false;
  for (const check of initial) {
    if (check.status === 'ok') {
      actions.set(check.id, { action: { status: 'not-needed', message: NO_ACTION } });
      continue;
    }
    if (check.id === 'holdout-exposure' && check.code === 'HOLDOUT_NOT_IGNORED') {
      const result = await attemptHoldoutAutoFix(root);
      if ('rollback' in result) {
        actions.set(check.id, result as HoldoutFix);
        recheck = true;
      } else {
        actions.set(check.id, { action: result });
      }
      continue;
    }
    actions.set(check.id, {
      action: {
        status: 'unfixable',
        message: `No safe automatic fix for ${check.code!}.`,
        original_code: check.code!,
      },
    });
  }

  const observed = recheck ? await doctorChecksOnce(root, adapter, options) : initial;
  const observedHoldout = observed.find((check) => check.id === 'holdout-exposure');
  const fixedHoldout = actions.get('holdout-exposure');
  if (observedHoldout?.status === 'refused' && fixedHoldout?.action.status === 'fixed' && fixedHoldout.rollback) {
    let restoreFailure = '';
    try {
      await fixedHoldout.rollback();
    } catch (restoreError) {
      const message = restoreError instanceof Error ? restoreError.message : String(restoreError);
      restoreFailure = ` Restore failed: ${message}`;
    }
    actions.set('holdout-exposure', {
      action: {
        status: 'unfixable',
        message: `Automatic fix did not pass recheck: ${observedHoldout.code!}.${restoreFailure}`,
        original_code: 'HOLDOUT_NOT_IGNORED',
      },
    });
  }
  return observed.map((check) => {
    const entry = actions.get(check.id);
    if (!entry) return check;
    const action = entry.action;
    if (action.status === 'unfixable') {
      return { ...check, status: 'refused', code: 'DOCTOR_UNFIXABLE', action };
    }
    if (action.status === 'fixed' && check.status === 'refused') {
      return {
        ...check,
        status: 'refused',
        code: 'DOCTOR_UNFIXABLE',
        action: {
          status: 'unfixable',
          message: `Automatic fix did not pass recheck: ${check.code!}.`,
          original_code: check.code!,
        },
      };
    }
    return { ...check, action };
  });
}

export function renderDoctor(checks: readonly DoctorCheck[], json: boolean, stdout: Write): number {
  if (json) {
    const refused = checks.filter((check) => check.status === 'refused');
    if (refused.length > 0) {
      throw new EvoFenceError(refused[0].code!, 'Doctor preflight refused.', { checks });
    }
    stdout(jsonDocument({ checks }));
  } else {
    for (const check of checks) {
      const code = check.code === null ? '' : ` (${check.code})`;
      const remediation = check.status === 'refused' ? ` — ${check.remediation}` : '';
      const action = check.action ? ` — ${check.action.message}` : '';
      stdout(`${check.status.toUpperCase()} ${check.id}: ${check.label}${code}${remediation}${action}\n`);
    }
  }
  return checks.some((check) => check.status === 'refused') ? 1 : 0;
}

export async function commandDoctor(context: CommandContext): Promise<number> {
  const root = await repositoryRoot(context.cwd);
  const adapter = stringOption(context, 'adapter') ?? 'codex';
  const options: DoctorOptions = {
    allowUnisolatedAgent: booleanOption(context, 'allow_unisolated_agent'),
    allowReadableHoldout: booleanOption(context, 'allow_readable_holdout'),
  };
  return renderDoctor(
    await doctorChecks(root, adapter, booleanOption(context, 'fix'), options),
    context.json,
    context.stdout,
  );
}
