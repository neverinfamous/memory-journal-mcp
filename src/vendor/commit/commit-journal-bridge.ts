// @ts-nocheck
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  getDefaultConfigPath, normalizeRegistryPath, readMemoryJournalRegistry, readNormalizedMemoryJournalRegistry,
  type NormalizedRegistryEntry, type ProjectRegistry, type ProjectRegistryEntry,
} from './commit-journal-config.js';
import { redactSensitiveText } from './commit-security.js';

export {
  getDefaultConfigPath, normalizeRegistryPath, readMemoryJournalRegistry, readNormalizedMemoryJournalRegistry,
  type NormalizedRegistryEntry, type ProjectRegistry, type ProjectRegistryEntry,
};

const packageJsonNameSchema = z.object({
  name: z.string().optional(),
});

const MEMORY_JOURNAL_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  'memory-journal-mcp',
  '@neverinfamous/memory-journal-mcp',
]);

function isRegularNonSymlinkFile(filePath: string): boolean {
  const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stats !== undefined && !stats.isSymbolicLink() && stats.isFile();
}

interface CachedPackageCheck {
  mtimeMs: number;
  size: number;
  isMemoryJournal: boolean;
}

const MAX_PKG_CACHE_ENTRIES = 32;
const MAX_PACKAGE_JSON_BYTES = 1 * 1024 * 1024;
const packageDirCache = new Map<string, CachedPackageCheck>();

const MEMORY_JOURNAL_CLI_SEGMENTS: readonly (readonly string[])[] = [
  ['memory-journal-mcp', 'dist', 'cli.js'],
  ['@neverinfamous', 'memory-journal-mcp', 'dist', 'cli.js'],
];

function isNonSymlinkDir(dirPath: string): boolean {
  const stats = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return stats !== undefined && !stats.isSymbolicLink() && stats.isDirectory();
}

function isTrustedPackageCli(cliPath: string, pkgDir: string): boolean {
  return (
    isRegularNonSymlinkFile(cliPath) &&
    isNonSymlinkDir(path.dirname(cliPath)) &&
    isMemoryJournalPackageDir(pkgDir) &&
    isContainedInRealDir(cliPath, pkgDir)
  );
}

function findCliInNodeModules(nodeModulesDir: string): string | null {
  for (const segments of MEMORY_JOURNAL_CLI_SEGMENTS) {
    const candidate = path.join(nodeModulesDir, ...segments);
    const pkgDir = path.dirname(path.dirname(candidate));
    if (isTrustedPackageCli(candidate, pkgDir)) {
      return candidate;
    }
  }
  return null;
}

function isMemoryJournalPackageDir(dirPath: string): boolean {
  const pkgPath = path.join(dirPath, 'package.json');
  const stats = fs.lstatSync(pkgPath, { throwIfNoEntry: false });
  if (stats === undefined || stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_PACKAGE_JSON_BYTES) {
    packageDirCache.delete(pkgPath);
    return false;
  }
  const cached = packageDirCache.get(pkgPath);
  if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.isMemoryJournal;
  }
  let isMemoryJournal: boolean;
  try {
    const rawContent = fs.readFileSync(pkgPath, 'utf-8');
    const cleanContent = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
    const parsedJson: unknown = JSON.parse(cleanContent);
    const parsedPkg = packageJsonNameSchema.safeParse(parsedJson);
    isMemoryJournal =
      parsedPkg.success &&
      parsedPkg.data.name !== undefined &&
      MEMORY_JOURNAL_PACKAGE_NAMES.has(parsedPkg.data.name);
  } catch {
    packageDirCache.delete(pkgPath);
    return false;
  }
  if (packageDirCache.size >= MAX_PKG_CACHE_ENTRIES && !packageDirCache.has(pkgPath)) {
    const oldestKey = packageDirCache.keys().next().value;
    if (oldestKey !== undefined) packageDirCache.delete(oldestKey);
  }
  packageDirCache.set(pkgPath, { mtimeMs: stats.mtimeMs, size: stats.size, isMemoryJournal });
  return isMemoryJournal;
}

function resolveRegistryMemoryJournalCli(configPath?: string): string | null {
  const registry = readMemoryJournalRegistry(configPath);
  const mjEntry =
    registry !== undefined && Object.hasOwn(registry, 'memory-journal-mcp')
      ? registry['memory-journal-mcp']
      : undefined;
  if (mjEntry === undefined) {
    return null;
  }
  const mjDir = path.resolve(mjEntry.path);
  const cliPath = path.join(mjDir, 'dist', 'cli.js');
  return isTrustedPackageCli(cliPath, mjDir) ? cliPath : null;
}

function resolveSelfPackagedCli(): string | null {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    { pkgDir: path.resolve(selfDir, '..', '..', '..'), cliPath: path.resolve(selfDir, '..', '..', 'cli.js') },
    { pkgDir: path.resolve(selfDir, '..', '..', '..'), cliPath: path.resolve(selfDir, '..', '..', '..', 'dist', 'cli.js') },
  ];
  for (const c of candidates) {
    if (isTrustedPackageCli(c.cliPath, c.pkgDir)) {
      return c.cliPath;
    }
  }
  return null;
}

function findCliInGlobalStores(): string | null {
  const appData = process.env['APPDATA'];
  if (appData !== undefined && appData.length > 0 && path.isAbsolute(appData)) {
    const appDataCli = findCliInNodeModules(path.join(appData, 'npm', 'node_modules'));
    if (appDataCli !== null) return appDataCli;
  }
  const pnpmHome = process.env['PNPM_HOME'];
  if (pnpmHome !== undefined && pnpmHome.length > 0 && path.isAbsolute(pnpmHome)) {
    for (const nm of [path.join(pnpmHome, 'global', '5', 'node_modules'), path.join(pnpmHome, 'node_modules')]) {
      const hit = findCliInNodeModules(nm);
      if (hit !== null) return hit;
    }
  }
  const localAppData = process.env['LOCALAPPDATA'];
  if (localAppData !== undefined && localAppData.length > 0 && path.isAbsolute(localAppData)) {
    const pnpmLocalCli = findCliInNodeModules(path.join(localAppData, 'pnpm', 'global', '5', 'node_modules'));
    if (pnpmLocalCli !== null) return pnpmLocalCli;
  }
  return null;
}

function resolvePathEnvMemoryJournalCli(): string | null {
  const rawPath = process.env['PATH'] ?? '';
  if (rawPath.length === 0) return null;
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (dir.length === 0 || !path.isAbsolute(dir)) continue;
    const parent = path.dirname(dir);
    const direct = findCliInNodeModules(path.join(dir, 'node_modules'));
    if (direct !== null) return direct;
    const parentMod = findCliInNodeModules(path.join(parent, 'node_modules'));
    if (parentMod !== null) return parentMod;
    const libMod = findCliInNodeModules(path.join(parent, 'lib', 'node_modules'));
    if (libMod !== null) return libMod;
  }
  return null;
}

function resolveWin32PathBinary(): string | null {
  if (process.platform !== 'win32') return null;
  const rawPath = process.env['PATH'] ?? '';
  if (rawPath.length === 0) return null;
  const dirs = rawPath.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter((d) => d.length > 0 && path.isAbsolute(d));
  for (const dir of dirs) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const candidate = path.join(dir, `memory-journal-mcp${ext}`);
      if (isRegularNonSymlinkFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * [INTENT]: Trusted-first CLI resolver prioritizing `projectRegistry['memory-journal-mcp']` and
 * vendored self-package roots ahead of `cwd`/sibling/global-store/absolute-`PATH` probing to block untrusted repo hijacking.
 */
export function resolveMemoryJournalCli(
  cwd: string,
  configPath?: string
): { command: string; prefixArgs: string[] } {
  const registryCli = resolveRegistryMemoryJournalCli(configPath);
  if (registryCli !== null) {
    return { command: 'node', prefixArgs: [registryCli] };
  }

  const selfCli = resolveSelfPackagedCli();
  if (selfCli !== null) {
    return { command: 'node', prefixArgs: [selfCli] };
  }

  const localCli = path.join(cwd, 'dist', 'cli.js');
  if (isTrustedPackageCli(localCli, cwd)) {
    return { command: 'node', prefixArgs: [localCli] };
  }

  const siblingMjDir = path.resolve(cwd, '..', 'memory-journal-mcp');
  const siblingCli = path.join(siblingMjDir, 'dist', 'cli.js');
  if (isTrustedPackageCli(siblingCli, siblingMjDir)) {
    return { command: 'node', prefixArgs: [siblingCli] };
  }

  const globalCli = findCliInGlobalStores();
  if (globalCli !== null) {
    return { command: 'node', prefixArgs: [globalCli] };
  }

  const pathCli = resolvePathEnvMemoryJournalCli();
  if (pathCli !== null) {
    return { command: 'node', prefixArgs: [pathCli] };
  }

  const winBin = resolveWin32PathBinary();
  if (winBin !== null) {
    return { command: winBin, prefixArgs: [] };
  }

  return { command: 'memory-journal-mcp', prefixArgs: [] };
}

function tryRealpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function isPathWithinRealDir(realTarget: string, realBase: string): boolean {
  const foldBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
  const foldTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(foldBase, foldTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isContainedInRealDir(targetPath: string, baseDir: string): boolean {
  const realBase = tryRealpath(baseDir);
  const realTarget = tryRealpath(targetPath);
  if (realBase === null || realTarget === null) return false;
  return isPathWithinRealDir(realTarget, realBase);
}

export function resolveInProcessEntryModule(
  resolvedCli: { command: string; prefixArgs: string[] }
): string | null {
  if (resolvedCli.command !== 'node' || resolvedCli.prefixArgs.length !== 1) {
    return null;
  }
  const cliScriptPath = resolvedCli.prefixArgs[0];
  if (cliScriptPath === undefined || cliScriptPath.length === 0) {
    return null;
  }
  const distDir = path.dirname(cliScriptPath);
  const pkgDir = path.dirname(distDir);
  if (
    !isRegularNonSymlinkFile(cliScriptPath) ||
    !isNonSymlinkDir(distDir) ||
    !isMemoryJournalPackageDir(pkgDir)
  ) {
    return null;
  }
  const cliDir = path.join(distDir, 'cli');
  const commandsDir = path.join(cliDir, 'commands');
  const candidate = path.join(commandsDir, 'entry.js');
  if (!isRegularNonSymlinkFile(candidate) || !isNonSymlinkDir(cliDir) || !isNonSymlinkDir(commandsDir)) {
    return null;
  }
  const realPkgDir = tryRealpath(pkgDir);
  const realDistDir = tryRealpath(distDir);
  const realCandidate = tryRealpath(candidate);
  if (realPkgDir === null || realDistDir === null || realCandidate === null) {
    return null;
  }
  return isPathWithinRealDir(realDistDir, realPkgDir) &&
    isPathWithinRealDir(realCandidate, realDistDir) &&
    isPathWithinRealDir(realCandidate, realPkgDir)
    ? candidate
    : null;
}

type InProcessEntryCreator = (options: {
  file: string;
  dryRunLinks?: boolean | undefined;
}) => Promise<number>;

function isInProcessEntryCreator(val: unknown): val is InProcessEntryCreator {
  return typeof val === 'function';
}

function getInProcessEntryCreator(mod: unknown): InProcessEntryCreator | null {
  if (typeof mod !== 'object' || mod === null || !('createEntryFromFileInProcess' in mod)) {
    return null;
  }
  const candidate = mod.createEntryFromFileInProcess;
  return isInProcessEntryCreator(candidate) ? candidate : null;
}

export async function tryCreateJournalEntryInProcess(
  entryModulePath: string,
  journalFile: string,
  cwd: string,
  dryRunLinks?: boolean,
  configPath?: string
): Promise<boolean> {
  // [INVARIANT]: Never import Node's native SQLCipher/sqlite-vec addon inside Bun runtime.
  if (typeof process.versions['bun'] !== 'undefined') {
    return false;
  }
  if (!isRegularNonSymlinkFile(entryModulePath)) {
    return false;
  }
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(entryModulePath).href);
  } catch (err: unknown) {
    console.warn(
      `⚠️ In-process entry module load failed (${path.basename(entryModulePath)}); falling back to CLI subprocess: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
    );
    return false;
  }
  const createInProcess = getInProcessEntryCreator(mod);
  if (createInProcess === null) {
    return false;
  }
  const prevCwd = process.cwd();
  const prevExitCode = process.exitCode;
  const trimmedConfig = configPath?.trim();
  const hasExplicitConfig = trimmedConfig !== undefined && trimmedConfig.length > 0;
  const prevConfigEnv = process.env['MEMORY_JOURNAL_CONFIG'];
  const prevRegistryEnv = process.env['PROJECT_REGISTRY'];
  const targetCwd = path.resolve(cwd);
  const resolvedPrevCwd = path.resolve(prevCwd);
  const sameCwd =
    process.platform === 'win32'
      ? resolvedPrevCwd.toLowerCase() === targetCwd.toLowerCase()
      : resolvedPrevCwd === targetCwd;
  const targetStats = fs.statSync(targetCwd, { throwIfNoEntry: false });
  const shouldChdir = targetStats !== undefined && targetStats.isDirectory() && !sameCwd;
  if (shouldChdir) {
    process.chdir(targetCwd);
  }
  if (hasExplicitConfig) {
    process.env['MEMORY_JOURNAL_CONFIG'] = path.resolve(trimmedConfig);
    delete process.env['PROJECT_REGISTRY'];
  }
  try {
    const exitCode = await createInProcess({
      file: journalFile,
      ...(dryRunLinks === true ? { dryRunLinks: true } : {}),
    });
    if (exitCode !== 0) {
      throw new Error(`In-process entry create exited with code ${String(exitCode)}`);
    }
    return true;
  } finally {
    process.exitCode = prevExitCode;
    if (hasExplicitConfig) {
      if (prevConfigEnv !== undefined) process.env['MEMORY_JOURNAL_CONFIG'] = prevConfigEnv;
      else delete process.env['MEMORY_JOURNAL_CONFIG'];
      if (prevRegistryEnv !== undefined) process.env['PROJECT_REGISTRY'] = prevRegistryEnv;
      else delete process.env['PROJECT_REGISTRY'];
    }
    if (shouldChdir) {
      try {
        process.chdir(prevCwd);
      } catch {
        // Ignore restore failure if directory was removed
      }
    }
  }
}

const CMD_META_RE = /[\s&|<>^()%!;,=\r\n]/;

function escapeCmdPercent(cmdLine: string, inQuotes: boolean): string {
  if (!inQuotes) return `${cmdLine}^%`;
  let bs = 0;
  while (bs < cmdLine.length && cmdLine[cmdLine.length - 1 - bs] === '\\') bs++;
  return `${cmdLine}${bs > 0 ? '\\'.repeat(bs) : ''}"^%"`;
}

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

export async function persistJournalEntryFile(
  journalFile: string,
  cwd: string,
  dryRunLinks?: boolean,
  configPath?: string
): Promise<void> {
  const trimmedConfig = configPath?.trim();
  const effectiveConfig = trimmedConfig !== undefined && trimmedConfig.length > 0 ? path.resolve(trimmedConfig) : undefined;
  const resolvedCli = resolveMemoryJournalCli(cwd, effectiveConfig);
  const inProcessModule = typeof process.versions['bun'] === 'undefined' ? resolveInProcessEntryModule(resolvedCli) : null;
  const ranInProcess =
    inProcessModule !== null
      ? await tryCreateJournalEntryInProcess(inProcessModule, journalFile, cwd, dryRunLinks, effectiveConfig)
      : false;
  if (!ranInProcess) {
    const cliArgs = [...resolvedCli.prefixArgs, 'entry', 'create', '--file', journalFile, ...(dryRunLinks === true ? ['--dry-run-links'] : [])];
    let childEnv: NodeJS.ProcessEnv = process.env;
    if (effectiveConfig !== undefined) {
      childEnv = { ...process.env, MEMORY_JOURNAL_CONFIG: effectiveConfig };
      delete childEnv['PROJECT_REGISTRY'];
    }
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedCli.command)) {
      const rawComSpec = process.env['ComSpec']?.trim();
      const cmdExe = rawComSpec !== undefined && rawComSpec.length > 0 ? rawComSpec : 'cmd.exe';
      const res = spawnSync(cmdExe, ['/d', '/v:off', '/s', '/c', buildWinCmdExeLine(resolvedCli.command, cliArgs)], {
        stdio: 'inherit', shell: false, windowsVerbatimArguments: true, windowsHide: true, cwd, env: childEnv,
      });
      if (res.error !== undefined) throw res.error;
      if (res.status !== 0) throw new Error(`Windows batch runner exited with status ${String(res.status)}`);
      return;
    }
    execFileSync(resolvedCli.command, cliArgs, { stdio: 'inherit', shell: false, windowsHide: true, cwd, env: childEnv });
  }
}
