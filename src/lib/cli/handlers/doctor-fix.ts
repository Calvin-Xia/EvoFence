/**
 * Safe, idempotent `.gitignore` remediation helper for `evofence doctor --fix`.
 *
 * Kept separate from `doctor.ts` so the handler module stays well within the 350-line policy.
 */
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EvoFenceError } from '../../errors.js';
import { ensurePrivateIgnored } from '../../exec/runner-candidate.js';

export interface DoctorAction {
  readonly status: 'fixed' | 'not-needed' | 'unfixable';
  readonly message: string;
  readonly original_code?: string;
}

export interface HoldoutFix {
  readonly action: DoctorAction;
  readonly rollback: () => Promise<void>;
}

const HOLDOUT_IGNORE_ENTRY = '.evofence/private/holdout.yaml';
type IgnoreFileStat = Awaited<ReturnType<typeof lstat>>;

export async function addHoldoutIgnoreEntry(root: string): Promise<HoldoutFix> {
  const file = path.join(root, '.gitignore');
  const lstatIfPresent = async (): Promise<IgnoreFileStat | null> => {
    try {
      return await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const assertSafeTarget = (info: IgnoreFileStat): void => {
    if (!info.isFile()) {
      throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot safely update ${file}: it is not a regular file.`);
    }
    if (info.nlink !== 1) {
      throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot safely update ${file}: it has multiple hard links.`);
    }
  };
  const sameIdentity = (left: IgnoreFileStat, right: IgnoreFileStat): boolean => left.dev === right.dev && left.ino === right.ino;
  let before: IgnoreFileStat | null;
  try {
    before = await lstatIfPresent();
    if (before !== null) assertSafeTarget(before);
  } catch (error) {
    if (error instanceof EvoFenceError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot inspect ${file}: ${message}`);
  }

  try {
    const contents = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const prefix = contents.length === 0 || contents.endsWith('\n') || contents.endsWith('\r') ? '' : '\n';

    const after = await lstatIfPresent();
    if (before === null) {
      if (after !== null) throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot safely update ${file}: its identity changed while it was inspected.`);
    } else {
      if (after === null || !sameIdentity(before, after)) {
        throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot safely update ${file}: its identity changed while it was inspected.`);
      }
      assertSafeTarget(after);
    }
    await writeFile(file, `${contents}${prefix}${HOLDOUT_IGNORE_ENTRY}\n`, { encoding: 'utf8', flag: before === null ? 'wx' : 'w' });
    const written = await lstatIfPresent();
    if (written === null || (before !== null && !sameIdentity(before, written))) {
      throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot safely update ${file}: its identity changed after it was written.`);
    }
    assertSafeTarget(written);
    return {
      action: {
        status: 'fixed',
        message: `Added ${HOLDOUT_IGNORE_ENTRY} to .gitignore; rechecked Git ignore status.`,
        original_code: 'HOLDOUT_NOT_IGNORED',
      },
      rollback: async () => {
        const current = await lstatIfPresent();
        if (current === null || !sameIdentity(written, current)) {
          throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot restore ${file}: its identity changed after the fix.`);
        }
        assertSafeTarget(current);
        if (before === null) await rm(file);
        else await writeFile(file, contents, { encoding: 'utf8', flag: 'w' });
      },
    };
  } catch (error) {
    if (error instanceof EvoFenceError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new EvoFenceError('DOCTOR_UNFIXABLE', `Cannot update ${file}: ${message}`);
  }
}

export async function attemptHoldoutAutoFix(root: string): Promise<HoldoutFix | DoctorAction> {
  let fix: HoldoutFix | null = null;
  try {
    fix = await addHoldoutIgnoreEntry(root);
    await ensurePrivateIgnored(root);
    return fix;
  } catch (error) {
    let restoreFailure = '';
    if (fix !== null) {
      try {
        await fix.rollback();
      } catch (restoreError) {
        const message = restoreError instanceof Error ? restoreError.message : String(restoreError);
        restoreFailure = ` Restore failed: ${message}`;
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'unfixable',
      message: `Automatic fix failed: ${message}.${restoreFailure}`,
      original_code: 'HOLDOUT_NOT_IGNORED',
    };
  }
}
