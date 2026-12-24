// @ts-nocheck
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const CMD_META_RE = /[\s&|<>^()%!;,=\r\n]/;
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
    const dir = rawDir.trim().replace(/^"|"$/g, '');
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
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => d.length > 0 && path.isAbsolute(d));
  for (const dir of dirs) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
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
export function buildWinCmdExeLine(command: string, cliArgs: readonly string[]): string {
  const tokens = [command, ...cliArgs];
  for (const raw of tokens) {
    if (raw.includes('"') || raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
      throw new Error('Unsafe quote or control character in Windows CLI argument.');
    }
  }
  const crtJoined = tokens.map((raw) => {
    if (raw.length === 0) return '""';
    if (!CMD_META_RE.test(raw)) return raw;
    return `"${raw.replace(/(\\+)$/, '$1$1')}"`;
  }).join(' ');
  let cmdLine = '';
  let inQuotes = false;
  for (let i = 0; i < crtJoined.length; i++) {
    const ch = crtJoined[i] ?? '';
    if (ch === '"') { inQuotes = !inQuotes; cmdLine += ch; }
    else if (ch === '%') { cmdLine = escapeCmdPercent(cmdLine, inQuotes); }
    else if (!inQuotes && /[&|<>^();!]/.test(ch)) { cmdLine += `^${ch}`; }
    else { cmdLine += ch; }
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
  // [BOUNDARY]: Delete PROJECT_REGISTRY so explicit MEMORY_JOURNAL_CONFIG wins; route .cmd/.bat via cmd.exe /d /v:off /s /c + windowsVerbatimArguments (no shell: true or AutoRun/!VAR!).
  if (effectiveConfig !== undefined) {
    childEnv = { ...process.env, MEMORY_JOURNAL_CONFIG: effectiveConfig };
    delete childEnv['PROJECT_REGISTRY'];
  }
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedCli.command)) {
    const rawComSpec = process.env['ComSpec']?.trim();
    const cmdExe = rawComSpec !== undefined && rawComSpec.length > 0 ? rawComSpec : 'cmd.exe';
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
