/**
 * `ledger show | verify | recent | export` — the ledger read/export surface.
 *
 * DOMAIN: CLI handler (node `l2_cli`). `show`/`verify`/`recent` open the ledger read-only (0.3.0
 * only opens it read-only for those three actions, so `export` keeps the read-write open and the
 * "a missing ledger is created" behaviour). Exit code `1` when the chain fails verification.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EvoFenceError } from '../../errors.js';
import { repositoryRoot } from '../../git.js';
import { Ledger, ledgerPath, verifyBundle } from '../../ledger.js';
import { jsonDocument, repoRelativePath } from '../output.js';
import { openReadOnlyLedger, positional, stringOption, type CommandContext } from './context.js';

const READ_ONLY_ACTIONS = new Set(['show', 'verify', 'recent']);

async function withLedger<T>(context: CommandContext, action: string, run: (ledger: Ledger, root: string) => Promise<T> | T): Promise<T> {
  const root = await repositoryRoot(context.cwd);
  const file = ledgerPath(root);
  const ledger = READ_ONLY_ACTIONS.has(action) ? openReadOnlyLedger(file) : new Ledger(file);
  try {
    return await run(ledger, root);
  } finally {
    ledger.close();
  }
}

/** `ledger show [run-id]` — raw events (payloads included, exactly as 0.3.0 printed them). */
export async function commandLedgerShow(context: CommandContext): Promise<number> {
  return withLedger(context, 'show', (ledger) => {
    context.stdout(jsonDocument(ledger.events(positional(context, 0) ?? null)));
    return 0;
  });
}

/** `ledger verify` — integrity verification (hash chain, JSON payloads, generations & state). */
export async function commandLedgerVerify(context: CommandContext): Promise<number> {
  const bundle = stringOption(context, 'bundle');
  if (bundle !== undefined) {
    const content = await readFile(path.resolve(context.cwd, bundle), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new EvoFenceError('LEDGER_BUNDLE_INVALID_JSON', 'Ledger bundle must contain valid JSON.');
    }
    const result = verifyBundle(parsed as Parameters<typeof verifyBundle>[0]);
    context.stdout(jsonDocument(result));
    return result.valid ? 0 : 1;
  }

  return withLedger(context, 'verify', (ledger) => {
    const result = ledger.verifyIntegrity();
    context.stdout(jsonDocument(result));
    return result.valid ? 0 : 1;
  });
}

/** `ledger recent [limit]` — sanitized run summaries, newest first. */
export async function commandLedgerRecent(context: CommandContext): Promise<number> {
  return withLedger(context, 'recent', (ledger) => {
    const value = positional(context, 0);
    context.stdout(jsonDocument(ledger.recentRuns(value === undefined ? 10 : Number(value))));
    return 0;
  });
}

async function writeDefaultExport(root: string, payload: string): Promise<string> {
  const dateStamp = new Date().toISOString().slice(0, 10);
  const dir = path.join(root, '.evofence');
  await mkdir(dir, { recursive: true });
  for (let suffix = 0; ; suffix += 1) {
    const name = suffix === 0 ? `experiment-${dateStamp}.json` : `experiment-${dateStamp}-${suffix}.json`;
    const candidate = path.join(dir, name);
    try {
      await writeFile(candidate, payload, { flag: 'wx', mode: 0o600 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
}

/**
 * `ledger export [file]` — write the bundle to a NEW file (`wx`, mode 0600) and report the path.
 * Shared with `experiment export`, which only differs in the default filename (0.3.0).
 */
export async function exportLedger(context: CommandContext, value: string | undefined): Promise<number> {
  return withLedger(context, 'export', async (ledger, root) => {
    const payload = `${JSON.stringify(ledger.export(), null, 2)}\n`;
    let output: string;
    if (value === undefined) {
      output = await writeDefaultExport(root, payload);
    } else {
      output = path.resolve(context.cwd, value);
      await writeFile(output, payload, { flag: 'wx', mode: 0o600 });
    }
    const relative = repoRelativePath(root, output);
    if (context.json) context.stdout(jsonDocument({ exported: relative }));
    else context.stdout(`Experiment evidence exported to ${relative}\n`);
    return 0;
  });
}

/** `ledger export [file]`. */
export async function commandLedgerExport(context: CommandContext): Promise<number> {
  return exportLedger(context, positional(context, 0));
}
