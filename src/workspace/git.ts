/** Git is optional infrastructure. The integration ref, not a mutable checkout, is the atomic read surface. */
import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { promisify } from 'node:util';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonical } from '../kernel/store/identity.js';
import { storeFail, storeOk } from '../kernel/store/contracts.js';
import { fileAt, validPath } from '../runtime/workspace/rules.js';
import { WorkspaceIOError, exists, writeText } from './io.js';
import type { WorkspaceBase, WorkspaceFiles } from '../runtime/workspace/types.js';
import type { WorkspaceDriver, WorkspaceOptions } from './types.js';

const run = promisify(execFile);
const hash = (bytes: string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * Environment for every git child: an explicit allow-list, never the whole `process.env`.
 *
 * The driver only runs local plumbing (`rev-parse`, `ls-tree`, `cat-file`, `hash-object`,
 * `update-index`, `write-tree`, `commit-tree`, `update-ref`, `worktree`), sets the commit identity
 * with `-c user.name` / `-c user.email`, disables hooks and signing, and hashes blobs with
 * `--no-filters`. It therefore needs no tokens, no credential helper and no CI secrets — passing
 * the parent environment through handed all of them to the child for no benefit (audit finding
 * G19). `HOME` / `USERPROFILE` stay because Git reads its global config from there (line-ending,
 * long-path and fsmonitor settings are behaviour, not credentials); `PATH` stays because the
 * executable is resolved through it.
 */
const GIT_ENV_ALLOW = [
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SystemRoot', 'SystemDrive', 'TEMP', 'TMP',
] as const;

/** The allow-listed environment described above, with interactive prompting always disabled. */
export function gitEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_ENV_ALLOW) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  return env;
}

export async function git(repository: string, args: readonly string[]): Promise<string> {
  const result = await run('git', ['-C', repository, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: gitEnvironment() });
  return result.stdout;
}
export interface GitWorkspaceOptions {
  readonly repository: string;
  readonly integrationRef: string;
  readonly workspaceId: string;
  readonly identity: { readonly name: string; readonly email: string };
}
export async function createGitWorkspaceDriver(options: GitWorkspaceOptions): Promise<WorkspaceDriver> {
  const { repository, integrationRef, workspaceId, identity } = options;
  await git(repository, ['check-ref-format', integrationRef]);
  if (!integrationRef.startsWith('refs/heads/')) throw new WorkspaceIOError('EFK_SCHEMA_INVALID', 'integration must be an explicit branch ref');
  const worktrees = await git(repository, ['worktree', 'list', '--porcelain']);
  if (worktrees.split('\n').includes(`branch ${integrationRef}`)) {
    throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', 'integration ref must not be checked out; consume snapshots through WorkspacePort');
  }
  const common = (await git(repository, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  // Every provider of the same integration ref shares this lock, even through another worktree.
  const controlDir = path.join(common, 'evofence-workspace', hash(integrationRef).slice(7));
  await mkdir(path.join(controlDir, 'stages'), { recursive: true });
  const emptyHooks = path.join(controlDir, 'empty-hooks');
  await mkdir(emptyHooks, { recursive: true });
  const readTree = async (revision: string): Promise<WorkspaceFiles> => {
    const listing = await run('git', ['-C', repository, '-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', revision], {
      encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, env: gitEnvironment(),
    });
    if (!isUtf8(listing.stdout)) throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', 'Git tree contains non-UTF-8 file paths');
    const result: Record<string, { content: string; executable: boolean }> = Object.create(null);
    for (const row of listing.stdout.toString('utf8').split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t');
      if (tab <= 0) throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', 'malformed Git tree listing entry');
      const [mode, kind, oid] = row.slice(0, tab).split(' '), name = row.slice(tab + 1);
      if (!validPath(name) || kind !== 'blob' || !['100644', '100755'].includes(mode)) {
        throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', `Git snapshot contains unsupported path/mode ${name}`);
      }
      const blob = await run('git', ['-C', repository, 'cat-file', 'blob', oid], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, env: gitEnvironment() });
      if (!isUtf8(blob.stdout) || blob.stdout.includes(0)) {
        throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', 'Git workspace supports UTF-8 text only');
      }
      result[name] = { content: blob.stdout.toString('utf8'), executable: mode === '100755' };
    }
    const names = Object.keys(result);
    if (new Set(names.map(p => p.toLowerCase())).size !== names.length) throw new WorkspaceIOError('EFK_CAPABILITY_UNSUPPORTED', 'Git tree contains case aliases');
    return { ...result };
  };
  const files = async (base: WorkspaceBase): Promise<WorkspaceFiles> => {
    if (base.workspaceId !== workspaceId) throw new WorkspaceIOError('EFK_ARTIFACT_BINDING_MISMATCH', 'foreign Git workspace base');
    const result = await readTree(base.revision);
    if (hash(canonical(result)) !== base.digest) throw new WorkspaceIOError('EFK_ARTIFACT_DIGEST_MISMATCH', 'Git base content digest mismatch');
    return result;
  };
  const fromRevision = async (revision: string): Promise<WorkspaceBase> => {
    const result = await readTree(revision);
    return { workspaceId, revision, digest: hash(canonical(result)), isolation: 'git-worktree', osSandbox: false };
  };
  const cleanupWorktree = async (root: string): Promise<void> => {
    try { await git(repository, ['worktree', 'remove', '--force', root]); }
    catch { /* remove stale worktree directory directly below */ }
    if (await exists(root)) await rm(root, { recursive: true, force: true });
    await git(repository, ['worktree', 'prune']).catch(() => undefined);
  };
  const stage = async (base: WorkspaceBase, id: string): Promise<string> => {
    const root = path.join(controlDir, 'stages', id);
    if (await exists(root)) await cleanupWorktree(root);
    await git(repository, ['-c', `core.hooksPath=${emptyHooks}`, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.symlinks=false',
      'worktree', 'add', '--detach', root, base.revision]);
    return root;
  };
  const current = async () => fromRevision((await git(repository, ['rev-parse', '--verify', integrationRef])).trim());
  return {
    workspaceId, resourceId: workspaceId, controlDir,
    current, files, stage,
    async prepare(before: WorkspaceBase, target: WorkspaceFiles, id: string, checkpoint: WorkspaceOptions['checkpoint']) {
      // Keep Git's per-worktree metadata paths below its Windows path limit; the full key stays in the host record.
      const root = await stage(before, `app-${id.slice(0, 24)}`);
      try {
        const old = await files(before);
        const deletions = Object.keys(old).filter(p => !Object.hasOwn(target, p)).sort();
        const updates = Object.keys(target).sort();
        for (const name of deletions) {
          await writeText(root, name, null);
          await checkpoint?.('candidate-file');
        }
        for (const name of updates) {
          await writeText(root, name, fileAt(target, name));
          await checkpoint?.('candidate-file');
        }
        // Build exact blobs without repository clean filters, hooks or line-ending conversions.
        for (const name of deletions) await git(root, ['update-index', '--force-remove', '--', name]);
        for (const [name, file] of Object.entries(target)) {
          const blob = (await git(root, ['hash-object', '-w', '--no-filters', '--', path.join(root, name)])).trim();
          await git(root, ['update-index', '--add', '--cacheinfo', file.executable ? '100755' : '100644', blob, name]);
        }
        const tree = (await git(root, ['write-tree'])).trim();
        const revision = (await git(root, ['-c', 'commit.gpgSign=false', '-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`,
          'commit-tree', tree, '-p', before.revision, '-m', `Workspace transaction ${id}`])).trim();
        const after = await fromRevision(revision);
        if (after.digest !== hash(canonical(target))) throw new WorkspaceIOError('EFK_ARTIFACT_DIGEST_MISMATCH', 'Git filters altered candidate bytes; nothing published');
        return after;
      } finally {
        await cleanupWorktree(root);
      }
    },
    async publish(before, after) {
      try { await git(repository, ['-c', `core.hooksPath=${emptyHooks}`, 'update-ref', integrationRef, after.revision, before.revision]); return storeOk(undefined); }
      catch (error) {
        // Ref CAS contention is a business conflict; unrelated Git failures stay visible.
        const observed = await current();
        if (observed.revision !== before.revision) return storeFail('EFK_REVISION_CONFLICT', 'integration ref moved; rebase/replan required');
        throw error;
      }
    },
  };
}
