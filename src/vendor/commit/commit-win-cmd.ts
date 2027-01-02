// @ts-nocheck
// [INTENT]: Windows executable/shim discovery helper preferring native .exe before .cmd/.bat batch shims that require cmd.exe escaping.
// [BOUNDARY]: Rejects relative PATH/env directories via path.isAbsolute to prevent repo-local binary hijacking.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const CMD_META_RE = /[\s&|<>^()%!;,=\r\n]/;
const UNSAFE_WIN_ARG_RE = /["\0\r\n]/;
const TRAILING_BS_RE = /(\\+)$/;
const EDGE_QUOTES_RE = /^"|"$/g;
const WIN32_BIN_EXTS = ['.exe', '.cmd', '.bat'] as const;
const JOURNAL_CLI_TIMEOUT_MS = 60_000;

export function findGlobalStoreCli(findInNodeModules: (nmDir: string) => string | null): string | null {
  const appData = process.env['APPDATA'];
  if (appData !== undefined && appData.length > 0 && path.isAbsolute(appData)) {
    const appDataCli = findInNodeModules(path.join(appData, 'npm', 'node_modules'));
    if (appDataCli !== null) return appDataCli;
  }
  const pnpmHome = process.env['PNPM_HOME'];
  if (pnpmHome !== undefined && pnpmHome.length > 0 && path.isAbsolute(pnpmHome)) {
    for (const nm of [path.join(pnpmHome, 'global', '5', 'node_modules'), path.join(pnpmHome, 'node_modules')]) {
      const hit = findInNodeModules(nm);
      if (hit !== null) return hit;
    }
  }
  const localAppData = process.env['LOCALAPPDATA'];
  if (localAppData !== undefined && localAppData.length > 0 && path.isAbsolute(localAppData)) {
    const pnpmLocalCli = findInNodeModules(path.join(localAppData, 'pnpm', 'global', '5', 'node_modules'));
    if (pnpmLocalCli !== null) return pnpmLocalCli;
  }
  return null;
}

export function findPathEnvCli(findInNodeModules: (nmDir: string) => string | null): string | null {
  const rawPath = process.env['PATH'] ?? '';
  if (rawPath.length === 0) return null;
  const seen = new Set<string>();
  const probe = (nmDir: string): string | null => {
    const key = process.platform === 'win32' ? nmDir.toLowerCase() : nmDir;
    if (seen.has(key)) return null;
    seen.add(key);
    return findInNodeModules(nmDir);
  };
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(EDGE_QUOTES_RE, '');
    if (dir.length === 0 || !path.isAbsolute(dir)) continue;
    const parent = path.dirname(dir);
    const direct = probe(path.join(dir, 'node_modules'));
    if (direct !== null) return direct;
    const parentMod = probe(path.join(parent, 'node_modules'));
    if (parentMod !== null) return parentMod;
    const libMod = probe(path.join(parent, 'lib', 'node_modules'));
    if (libMod !== null) return libMod;
  }
  return null;
}

export function findWin32PathBinary(isRegularFile: (filePath: string) => boolean): string | null {
  if (process.platform !== 'win32') return null;
  const rawPath = process.env['PATH'] ?? '';
  if (rawPath.length === 0) return null;
  const seen = new Set<string>();
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(EDGE_QUOTES_RE, '');
    if (dir.length === 0 || !path.isAbsolute(dir)) continue;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of WIN32_BIN_EXTS) {
      const candidate = path.join(dir, `memory-journal-mcp${ext}`);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

function escapeCmdPercent(cmdLine: string, inQuotes: boolean): string {
  if (!inQuotes) return `${cmdLine}^%`;
  let bs = 0;
  while (bs < cmdLine.length && cmdLine[cmdLine.length - 1 - bs] === '\\') bs++;
  return `${cmdLine}${bs > 0 ? '\\'.repeat(bs) : ''}"^%"`;
}

// [INVARIANT]: cmd.exe expands %VAR% even inside quotes (escapeCmdPercent splits quotes + doubles trailing CRT backslashes), and /s /c strips the outer "..." wrapper.
// [INVARIANT]: Every character in [&|<>^();!] is included in CMD_META_RE, so unquoted tokens cannot contain cmd metacharacters.
export function buildWinCmdExeLine(command: string, cliArgs: readonly string[]): string {
  const tokens = [command, ...cliArgs];
  for (const raw of tokens) {
    if (UNSAFE_WIN_ARG_RE.test(raw)) {
      throw new Error('Unsafe quote or control character in Windows CLI argument.');
    }
  }
  const crtJoined = tokens.map((raw) => {
    if (raw.length === 0) return '""';
    if (!CMD_META_RE.test(raw)) return raw;
    return `"${raw.replace(TRAILING_BS_RE, '$1$1')}"`;
  }).join(' ');
  if (!crtJoined.includes('%')) {
    return `"${crtJoined}"`;
  }
  let cmdLine = '';
  let inQuotes = false;
  let spanStart = 0;
  for (let i = 0; i < crtJoined.length; i++) {
    const ch = crtJoined[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === '%') {
      cmdLine += crtJoined.slice(spanStart, i);
      cmdLine = escapeCmdPercent(cmdLine, inQuotes);
      spanStart = i + 1;
    }
  }
  if (spanStart < crtJoined.length) {
    cmdLine += crtJoined.slice(spanStart);
  }
  return `"${cmdLine}"`;
}

export function spawnJournalCliSubprocess(
  resolvedCli: { command: string; prefixArgs: string[] },
  journalFile: string,
  cwd: string,
  dryRunLinks?: boolean,
  effectiveConfig?: string
): void {
  const cliArgs = [
    ...resolvedCli.prefixArgs,
    'entry',
    'create',
    '--file',
    journalFile,
    ...(dryRunLinks === true ? ['--dry-run-links'] : []),
  ];
  let childEnv: NodeJS.ProcessEnv = process.env;
  // [BOUNDARY]: Delete PROJECT_REGISTRY (case-insensitively on win32) so explicit MEMORY_JOURNAL_CONFIG wins; route .cmd/.bat via cmd.exe /d /v:off /s /c + windowsVerbatimArguments (no shell: true or AutoRun/!VAR!).
  if (effectiveConfig !== undefined) {
    childEnv = { ...process.env };
    if (process.platform === 'win32') {
      for (const key of Object.keys(childEnv)) {
        if (/^(?:PROJECT_REGISTRY|MEMORY_JOURNAL_CONFIG)$/i.test(key)) {
          delete childEnv[key];
        }
      }
    } else {
      delete childEnv['PROJECT_REGISTRY'];
    }
    childEnv['MEMORY_JOURNAL_CONFIG'] = effectiveConfig;
  }
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedCli.command)) {
    const rawComSpec = process.env['ComSpec']?.trim();
    const rawSystemRoot = process.env['SystemRoot']?.trim();
    let cmdExe: string;
    if (rawComSpec !== undefined && path.isAbsolute(rawComSpec)) {
      cmdExe = rawComSpec;
    } else if (rawSystemRoot !== undefined && path.isAbsolute(rawSystemRoot)) {
      cmdExe = path.join(rawSystemRoot, 'System32', 'cmd.exe');
    } else {
      throw new Error('Cannot spawn Windows batch runner: neither ComSpec nor SystemRoot is an absolute path.');
    }
    const res = spawnSync(cmdExe, ['/d', '/v:off', '/s', '/c', buildWinCmdExeLine(resolvedCli.command, cliArgs)], {
      stdio: ['ignore', 'inherit', 'inherit'],
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: JOURNAL_CLI_TIMEOUT_MS,
      cwd,
      env: childEnv,
    });
    if (res.error !== undefined) throw res.error;
    if (res.status !== 0) throw new Error(`Windows batch runner exited with status ${String(res.status)}`);
    return;
  }
  execFileSync(resolvedCli.command, cliArgs, {
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: false,
    windowsHide: true,
    timeout: JOURNAL_CLI_TIMEOUT_MS,
    cwd,
    env: childEnv,
  });
}
