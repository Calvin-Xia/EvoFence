import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

function readPackageMetadata(packageRoot) {
  const packageJson = path.join(packageRoot, 'package.json');
  if (!existsSync(packageJson)) return null;
  try {
    const metadata = JSON.parse(readFileSync(packageJson, 'utf8'));
    return metadata && typeof metadata === 'object' && metadata.name === 'evofence' ? metadata : null;
  } catch {
    return null;
  }
}

function isWithinDirectory(parentDir, childPath) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function realFileWithin(root, candidate) {
  try {
    const actual = realpathSync.native(candidate);
    return isWithinDirectory(root, actual) && statSync(actual).isFile() ? actual : null;
  } catch {
    return null;
  }
}

function canonicalPackageRoot(packageRoot, boundary) {
  try {
    const actualRoot = realpathSync.native(packageRoot);
    return isWithinDirectory(realpathSync.native(boundary), actualRoot)
      && realFileWithin(actualRoot, path.join(actualRoot, 'package.json')) ? actualRoot : null;
  } catch {
    return null;
  }
}

function packageCli(packageRoot, boundary) {
  const actualRoot = canonicalPackageRoot(packageRoot, boundary);
  const metadata = actualRoot === null ? null : readPackageMetadata(actualRoot);
  if (!metadata) return null;
  const binTarget = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.evofence;
  const candidates = [binTarget, 'dist/cli.js'].filter(value => typeof value === 'string' && value.length > 0);
  for (const relative of candidates) {
    const target = path.resolve(actualRoot, relative);
    if (!isWithinDirectory(actualRoot, target)) continue;
    const cli = realFileWithin(actualRoot, target);
    if (cli !== null) return cli;
  }
  return null;
}

function isEvoFenceCheckoutDir(dir) {
  const metadata = readPackageMetadata(dir);
  if (!metadata) return false;
  return path.resolve(dir, 'integrations', 'opencode', 'plugins') === path.resolve(import.meta.dirname);
}

function resolveFromNodePackage(baseDir) {
  const packageRoot = canonicalPackageRoot(path.join(baseDir, 'node_modules', 'evofence'), baseDir);
  if (packageRoot === null || !readPackageMetadata(packageRoot)) return null;
  try {
    const requireFromBase = createRequire(path.join(baseDir, '__opencode_evofence_probe__.cjs'));
    return realFileWithin(packageRoot, requireFromBase.resolve('evofence/bin'));
  } catch {
    return null;
  }
}

function resolvePluginLocalCli() {
  const pluginParent = path.resolve(import.meta.dirname, '..');
  const checkoutRoot = path.resolve(import.meta.dirname, '../../..');
  if (isEvoFenceCheckoutDir(checkoutRoot)) {
    const checkoutCli = realFileWithin(realpathSync.native(checkoutRoot), path.join(checkoutRoot, 'dist', 'cli.js'));
    if (checkoutCli) return checkoutCli;
    const checkoutPkgCli = packageCli(path.join(checkoutRoot, 'node_modules', 'evofence'), checkoutRoot);
    if (checkoutPkgCli) return checkoutPkgCli;
  }

  const targetRoot = path.basename(pluginParent) === '.opencode'
    ? path.resolve(pluginParent, '..')
    : pluginParent;
  for (const root of new Set([pluginParent, targetRoot])) {
    const cli = packageCli(path.join(root, 'node_modules', 'evofence'), root);
    if (cli) return cli;
  }

  return resolveFromNodePackage(pluginParent)
    ?? (targetRoot !== pluginParent ? resolveFromNodePackage(targetRoot) : null);
}

/**
 * Resolution order: explicit `EVOFENCE_CLI_PATH`, plugin-local/checkout build without escaping
 * the enclosing project root, then PATH.
 *
 * Audit finding G13: the inspected repository's `node_modules/evofence` (via `cwd`) and arbitrary
 * `<target>/dist/cli.js` files are deliberately **not** consulted. Resolving out of `cwd` or
 * climbing above `<target>` executes code outside the plugin's trust boundary.
 */
function resolveCliInvocation() {
  const override = process.env.EVOFENCE_CLI_PATH;
  if (override) return { command: process.execPath, prefix: [path.resolve(override)] };

  const localCli = resolvePluginLocalCli();
  if (localCli) return { command: process.execPath, prefix: [localCli] };
  if (process.platform !== 'win32') return { command: 'evofence', prefix: [] };

  const lookup = spawnSync('where.exe', ['evofence'], { encoding: 'utf8', windowsHide: true });
  const paths = lookup.stdout?.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) ?? [];
  const commandPath = paths.find((value) => value.toLowerCase().endsWith('.exe'))
    ?? paths.find((value) => value.toLowerCase().endsWith('.cmd'))
    ?? paths[0];
  if (commandPath?.toLowerCase().endsWith('.cmd')) {
    const directory = path.dirname(commandPath);
    const cliPath = [
      packageCli(path.resolve(directory, 'node_modules', 'evofence'), directory),
      packageCli(path.resolve(directory, '..', 'evofence'), path.dirname(directory)),
    ].find(Boolean);
    if (cliPath) return { command: process.execPath, prefix: [cliPath] };
  }
  return { command: commandPath ?? 'evofence', prefix: [] };
}

export function parseCliFailure(stderr, fallbackMessage) {
  const text = typeof stderr === 'string' ? stderr.trim() : '';
  if (text.length > 0) {
    try {
      const payload = JSON.parse(text);
      const error = payload?.error;
      if (payload !== null && typeof payload === 'object' && error !== null && typeof error === 'object'
        && (typeof error.code === 'string' || error.code === null) && typeof error.message === 'string') {
        const projected = { code: error.code, message: error.message };
        if (error.details !== undefined) projected.details = error.details;
        return { error: projected };
      }
    } catch {
      // Fall through to the stable integration-level fallback below.
    }
  }
  return { error: fallbackMessage };
}

function parseBundleVerificationFailure(stdout) {
  try {
    const payload = JSON.parse(stdout);
    return payload?.valid === false ? payload : null;
  } catch {
    return null;
  }
}

export function parseCliResult(result, messages, expectsBundleVerification) {
  if (result.error?.code === 'ENOENT') return { error: messages.missingMessage };
  if (result.error) return { error: messages.processErrorMessage };
  if (result.status !== 0) {
    if (expectsBundleVerification) {
      const verification = parseBundleVerificationFailure(result.stdout);
      if (verification) return verification;
    }
    return parseCliFailure(result.stderr, messages.failureMessage);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { error: messages.invalidMessage };
  }
}

export function runEvoFence(args, cwd, messages) {
  const cliArgs = args.includes('--json') ? args : [...args, '--json'];
  const invocation = resolveCliInvocation();
  const result = spawnSync(invocation.command, [...invocation.prefix, ...cliArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1_000_000,
    timeout: 15_000,
    windowsHide: true,
  });
  const expectsBundleVerification = args[0] === 'ledger'
    && args[1] === 'verify'
    && args.some((arg) => arg === '--bundle' || arg.startsWith('--bundle='));
  return parseCliResult(result, messages, expectsBundleVerification);
}
