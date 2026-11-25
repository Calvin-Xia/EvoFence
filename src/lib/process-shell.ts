/**
 * Cross-platform executable discovery and shell argument quoting helpers.
 *
 * Isolates Windows `cmd.exe` / `.cmd` / `.bat` escaping from `process.ts` so untrusted
 * commands never split `--extension <path with spaces>` or `TASK_POINTER` on whitespace
 * and cannot interpret metacharacters through batch `%*` re-parsing.
 */
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

function isFileSync(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function isExecutablePosixSync(target: string): boolean {
  try {
    accessSync(target, constants.X_OK);
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function unquoteOuter(command: string): string {
  if (command.length >= 2 && ((command.startsWith('"') && command.endsWith('"')) || (command.startsWith("'") && command.endsWith("'")))) {
    return command.slice(1, -1);
  }
  return command;
}

/** Resolve an executable name or path against `PATH` (and `PATHEXT` on Windows). */
export function resolveExecutableOnPath(command: string): string | null {
  if (!command) return null;
  const isWin = process.platform === 'win32';
  const target = isWin ? unquoteOuter(command) : command;
  if (!target) return null;
  const hasSep = target.includes('/') || (isWin && target.includes('\\'));
  if (!isWin) {
    if (hasSep) return isExecutablePosixSync(target) ? target : null;
    for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, target);
      if (isExecutablePosixSync(candidate)) return candidate;
    }
    return null;
  }
  const exts = path.extname(target)
    ? ['']
    : (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const dirs = hasSep ? [''] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const base = hasSep ? target : path.join(dir, target);
    for (const ext of exts) {
      const candidate = `${base}${ext}`;
      if (isFileSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Quote a single argument per MSDN `CommandLineToArgvW` rules. */
function quoteWinArgv(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[ \t\n\v"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function escapeWinCmdMeta(value: string): string {
  return value.replace(/([()%!^"<>&|])/g, '^$1');
}

function quoteWinShellCommand(command: string): string {
  if (command.length === 0) return '""';
  if (!/[\s&|<>()%!^]/.test(command)) return command;
  return `"${command.replace(/"/g, '')}"`;
}

function quotePosixShellArg(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface PreparedLaunch {
  readonly command: string;
  readonly args: string[];
  readonly shell: boolean;
}

/**
 * Determine whether `spawn` needs a shell (`.cmd`/`.bat` on Windows, or explicit `shell: true`)
 * and fold/quote arguments safely whenever `shell` is active.
 */
export function prepareProcessLaunch(command: string, args: string[], shell: boolean): PreparedLaunch {
  const isWin = process.platform === 'win32';
  const resolved = isWin ? (resolveExecutableOnPath(command) ?? command) : command;
  const isWinBatch = isWin && /\.(cmd|bat)$/i.test(resolved);
  const useShell = shell || isWinBatch;

  if (!useShell) {
    return { command: resolved, args, shell: false };
  }
  // `runTrustedCommand('cmd arg1 && ...')` passes a pre-formatted shell line with empty `args`.
  if (shell && args.length === 0 && !isWinBatch) {
    return { command, args: [], shell: true };
  }
  if (!isWin) {
    const line = [command, ...args].map(quotePosixShellArg).join(' ');
    return { command: line, args: [], shell: true };
  }
  const quotedCmd = quoteWinShellCommand(resolved);
  const escapedArgs = args.map((arg) => {
    const argvQuoted = quoteWinArgv(arg);
    if (!/[ \t\n\v()%!^"<>&|]/.test(argvQuoted)) return argvQuoted;
    const once = escapeWinCmdMeta(argvQuoted);
    return isWinBatch ? escapeWinCmdMeta(once) : once;
  });
  return {
    command: [quotedCmd, ...escapedArgs].join(' '),
    args: [],
    shell: true,
  };
}
