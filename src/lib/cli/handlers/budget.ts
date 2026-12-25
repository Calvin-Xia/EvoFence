/** `evofence budget` — deterministic, read-only ledger budget forecast. */
import { EvoFenceError } from '../../errors.js';
import { repositoryRoot } from '../../git.js';
import { ledgerPath } from '../../ledger.js';
import { buildBudgetForecast, formatBudgetForecast } from '../../report.js';
import { jsonDocument } from '../output.js';
import { openReadOnlyLedger, stringOption, type CommandContext } from './context.js';

export async function commandBudget(context: CommandContext): Promise<number> {
  const adapter = stringOption(context, 'adapter');
  const last = stringOption(context, 'last');
  if (adapter !== undefined && !adapter.trim()) throw new EvoFenceError('USAGE', '--adapter requires a nonempty name.');
  if (last !== undefined && (!/^[1-9]\d*$/.test(last) || !Number.isSafeInteger(Number(last)))) {
    throw new EvoFenceError('USAGE', '--last requires a positive safe integer.');
  }
  const root = await repositoryRoot(context.cwd);
  const ledger = openReadOnlyLedger(ledgerPath(root));
  try {
    let snapshot;
    try {
      snapshot = ledger.readSnapshot();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new EvoFenceError('LEDGER_UNAVAILABLE', `Cannot parse the ledger at ${ledgerPath(root)}.`);
      }
      throw error;
    }
    if (!snapshot.integrity.valid) {
      throw new EvoFenceError('LEDGER_CORRUPT', `SQLite ledger hash chain failed at event ${snapshot.integrity.sequence}.`);
    }
    const forecast = buildBudgetForecast(snapshot, { adapter, last: last === undefined ? undefined : Number(last) });
    context.stdout(context.json ? jsonDocument(forecast) : formatBudgetForecast(forecast));
    return 0;
  } finally {
    ledger.close();
  }
}
