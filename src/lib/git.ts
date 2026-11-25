import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EvoFenceError, invariant } from './exec/errors.js';
import { runProcess } from './process.js';
import type { EnvironmentValues } from './process.js';
import { assertInside, sha256 } from './fs.js';
import type { WorktreeMetadataSnapshot } from '../types/index.js';

const CANDIDATE_PATHSPEC = ['.', ':!.evofence-out', ':!.evofence-out/**', ':!.evofence-task.md'];

/** Options for {@link runGit}; `env` is merged onto the sanitized environment. */
export interface GitOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: EnvironmentValues;
}

export async function runGit(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  const result = await runProcess('git', args, { cwd, timeoutMs: options.timeoutMs ?? 30000, maxOutputBytes: options.maxOutputBytes ?? 10_000_000, env: options.env ?? {} });
  if (result.code !== 0) {
    throw new EvoFenceError('GIT_COMMAND_FAILED', `git ${args.join(' ')} failed${result.timed_out ? ' (timed out)' : ''}: ${result.stderr.trim() || result.stdout.trim()}`, { args, code: result.code, timed_out: result.timed_out });
  }
  return result.stdout;
}

export function gitVersionAtLeast(versionOutput: string, major: number, minor: number): boolean {
  const match = /^git version (\d+)\.(\d+)/.exec(String(versionOutput).trim());
  if (!match) return false;
  const foundMajor = Number(match[1]);
  const foundMinor = Number(match[2]);
  return foundMajor > major || (foundMajor === major && foundMinor >= minor);
}

export function requireGitVersion(versionOutput: string, major: number, minor: number, feature: string): void {
  if (!gitVersionAtLeast(versionOutput, major, minor)) {
    throw new EvoFenceError('GIT_VERSION_UNSUPPORTED', `Git ${major}.${minor} or newer is required for ${feature} (found "${String(versionOutput).trim()}").`);
  }
}

export async function assertGitVersionAtLeast(root: string, major: number, minor: number, feature: string): Promise<void> {
  requireGitVersion(await runGit(root, ['--version']), major, minor, feature);
}

export async function repositoryRoot(cwd: string): Promise<string> {
  const root = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim();
  return path.resolve(root);
}

export async function headSha(root: string): Promise<string> {
  return (await runGit(root, ['rev-parse', 'HEAD'])).trim();
}

export async function createWorktree(root: string, baseSha: string, worktreePath: string): Promise<string> {
  await runGit(root, ['worktree', 'add', '--detach', worktreePath, baseSha], { timeoutMs: 120000 });
  const actualRoot = await repositoryRoot(worktreePath);
  const [canonicalExpected, canonicalActual] = [realpathSync.native(worktreePath), realpathSync.native(actualRoot)];
  invariant(path.relative(canonicalExpected, canonicalActual) === '', 'WORKTREE_MISMATCH', 'Git created a worktree at an unexpected path.', { expected: canonicalExpected, actual: canonicalActual });
  return worktreePath;
}

export async function worktreeMetadataSnapshot(worktreePath: string): Promise<WorktreeMetadataSnapshot> {
  const pointer = path.join(worktreePath, '.git');
  const info = await lstat(pointer);
  invariant(info.isFile() && !info.isSymbolicLink(), 'WORKTREE_METADATA_CHANGED', 'Candidate worktree .git pointer is not a regular file.');
  const contents = await readFile(pointer);
  return { path: pointer, contents, sha256: sha256(contents) };
}

export async function restoreWorktreeMetadata(worktreePath: string, snapshot: WorktreeMetadataSnapshot): Promise<void> {
  assertInside(worktreePath, snapshot.path);
  const current = await lstat(snapshot.path).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (current?.isDirectory() && !current.isSymbolicLink()) await rm(snapshot.path, { recursive: true, force: true });
  else if (current) await rm(snapshot.path, { force: true });
  await writeFile(snapshot.path, snapshot.contents, { flag: 'wx', mode: 0o600 });
}

export async function worktreeMetadataMatches(worktreePath: string, snapshot: WorktreeMetadataSnapshot): Promise<boolean> {
  try {
    const current = await worktreeMetadataSnapshot(worktreePath);
    return current.sha256 === snapshot.sha256;
  } catch {
    return false;
  }
}

export async function removeWorktree(root: string, worktreePath: string): Promise<void> {
  const result = await runProcess('git', ['worktree', 'remove', '--force', worktreePath], { cwd: root, timeoutMs: 60000, maxOutputBytes: 100000 });
  if (result.code !== 0 && !result.stderr.includes('not a working tree')) {
    throw new EvoFenceError('WORKTREE_REMOVE_FAILED', result.stderr.trim() || `Unable to remove worktree ${worktreePath}.`);
  }
}

export async function changedPaths(root: string, baseSha: string): Promise<string[]> {
  const diff = await runGit(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseSha]);
  const untracked = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set(`${diff}\0${untracked}`.split('\0').filter(Boolean).map((name) => name.replaceAll('\\', '/')))];
}

export async function changedPathsBetween(root: string, baseSha: string, targetSha: string): Promise<string[]> {
  const diff = await runGit(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseSha, targetSha]);
  return [...new Set(diff.split('\0').filter(Boolean).map((name) => name.replaceAll('\\', '/')))];
}

export async function diffHash(root: string, baseSha: string, targetSha: string | null = null, options: { env?: EnvironmentValues } = {}): Promise<string> {
  const args = ['diff', '--no-ext-diff', '--no-renames', '--binary', baseSha];
  if (targetSha) {
    args.push(targetSha);
  } else {
    const intent = await runProcess('git', ['add', '--intent-to-add', '--', ...CANDIDATE_PATHSPEC], { cwd: root, timeoutMs: 60000, maxOutputBytes: 100000 });
    if (intent.code !== 0) throw new EvoFenceError('GIT_STAGE_FAILED', intent.stderr.trim() || 'Unable to include new candidate files in the diff hash.');
    args.push('--', ...CANDIDATE_PATHSPEC);
  }
  const diff = await runGit(root, args, { maxOutputBytes: 50_000_000, env: options.env });
  return sha256(diff);
}

export async function commitCandidate(root: string, baseSha: string, generationId: string): Promise<string> {
  const stage = await runProcess('git', ['add', '-A', '--', ...CANDIDATE_PATHSPEC], { cwd: root, timeoutMs: 60000, maxOutputBytes: 100000 });
  if (stage.code !== 0) throw new EvoFenceError('GIT_STAGE_FAILED', stage.stderr.trim());
  const staged = await runProcess('git', ['diff', '--cached', '--quiet'], { cwd: root, timeoutMs: 30000, maxOutputBytes: 100000 });
  if (staged.code === 0) throw new EvoFenceError('NO_CHANGE', 'Candidate contains no accepted project changes.');
  if (staged.code !== 1) throw new EvoFenceError('GIT_DIFF_FAILED', staged.stderr.trim() || 'Could not inspect staged candidate changes.');
  const message = `evofence: accept generation ${generationId}`;
  const commit = await runProcess(
    'git',
    ['-c', 'user.name=EvoFence', '-c', 'user.email=evofence@users.noreply.github.com', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message],
    { cwd: root, timeoutMs: 120000, maxOutputBytes: 500000 },
  );
  if (commit.code !== 0) throw new EvoFenceError('GIT_COMMIT_FAILED', commit.stderr.trim() || commit.stdout.trim());
  return headSha(root);
}

export async function pinGeneration(root: string, generationId: string, sha: string): Promise<void> {
  await runGit(root, ['update-ref', `refs/evofence/generations/${generationId}`, sha]);
  await runGit(root, ['update-ref', 'refs/evofence/active', sha]);
}

export async function setActiveGenerationRef(root: string, sha: string): Promise<void> {
  await runGit(root, ['update-ref', 'refs/evofence/active', sha]);
}

export function createRunId(): string {
  return `run-${new Date().toISOString().replaceAll(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
}

export async function openTreeCount(root: string): Promise<number> {
  const porcelain = await runGit(root, ['worktree', 'list', '--porcelain']);
  return porcelain.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

/** Return true if `HEAD` resolves to an existing commit (false on unborn branches). */
export async function hasHeadCommit(root: string): Promise<boolean> {
  try {
    const res = await runProcess('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, timeoutMs: 30000, maxOutputBytes: 10000 });
    return res.code === 0 && res.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** Resolve a Git ref to its SHA if present, or `null` when absent. */
export async function resolveRef(root: string, ref: string): Promise<string | null> {
  try {
    const res = await runProcess('git', ['rev-parse', '--verify', ref], { cwd: root, timeoutMs: 30000, maxOutputBytes: 10000 });
    if (res.code !== 0) return null;
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/** Remove stale administrative worktree entries left behind by abrupt exits. */
export async function pruneWorktrees(root: string): Promise<void> {
  await runGit(root, ['worktree', 'prune'], { timeoutMs: 30000 });
}

/** Parse the local Git version tuple (`[major, minor, patch]`), or `null` if unavailable. */
export async function gitVersion(cwd?: string): Promise<[number, number, number] | null> {
  try {
    const res = await runProcess('git', ['--version'], { cwd, timeoutMs: 10000, maxOutputBytes: 4096 });
    if (res.code !== 0) return null;
    const match = /\b(\d+)\.(\d+)(?:\.(\d+))?/.exec(res.stdout);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')];
  } catch {
    return null;
  }
}

export async function detachedWorktreeAt(root: string, commit: string, worktreePath: string): Promise<string> {
  return createWorktree(root, commit, worktreePath);
}
