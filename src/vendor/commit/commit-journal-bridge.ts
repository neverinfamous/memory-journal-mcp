// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getDefaultConfigPath,
  normalizeRegistryPath,
  readMemoryJournalRegistry,
  readMemoryJournalRegistryWithDir,
  readNormalizedMemoryJournalRegistry,
  resolveConfigPathSelection,
  type NormalizedRegistryEntry,
  type ProjectRegistry,
  type ProjectRegistryEntry,
} from './commit-journal-config.js';
import {
  findCliInNodeModules,
  isMemoryJournalPackageDir,
  isNonSymlinkDir,
  isPathWithinRealDir,
  isTrustedPackageCli,
  resolveCachedDirRealpath,
} from './commit-journal-trust.js';
import { isRegularNonSymlinkFile, redactSensitiveText, tryRealpath } from './commit-security.js';
import {
  buildWinCmdExeLine,
  findGlobalStoreCli,
  findPathEnvCli,
  findWin32PathBinary,
  spawnJournalCliSubprocess,
} from './commit-win-cmd.js';

export {
  buildWinCmdExeLine,
  getDefaultConfigPath, normalizeRegistryPath, readMemoryJournalRegistry, readNormalizedMemoryJournalRegistry,
  resolveCachedDirRealpath,
  type NormalizedRegistryEntry, type ProjectRegistry, type ProjectRegistryEntry,
};

interface CachedResolvedCli {
  cliPath: string;
  pkgDir: string;
}

const MAX_CLI_CACHE_ENTRIES = 16;
const resolvedCliCache = new Map<string, CachedResolvedCli>();

function resolveRegistryMemoryJournalCli(configPath?: string): string | null {
  const resolved = readMemoryJournalRegistryWithDir(configPath);
  const mjEntry =
    resolved !== undefined && Object.hasOwn(resolved.registry, 'memory-journal-mcp')
      ? resolved.registry['memory-journal-mcp']
      : undefined;
  if (resolved === undefined || mjEntry === undefined) {
    return null;
  }
  const mjDir = path.resolve(resolved.configDir, mjEntry.path);
  const cliPath = path.join(mjDir, 'dist', 'cli.js');
  return isTrustedPackageCli(cliPath, mjDir) ? cliPath : null;
}

// [BOUNDARY]: Vendored layout depth contract — <pkgDir>/{dist,src}/vendor/commit/ resolves ../../cli.js for built vendoring or <pkgDir>/dist/cli.js for source vendoring.
function resolveSelfPackagedCli(): string | null {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const selfBase = path.basename(selfDir).toLowerCase();
  const parentBase = path.basename(path.dirname(selfDir)).toLowerCase();
  if (selfBase !== 'commit' || parentBase !== 'vendor') {
    return null;
  }
  const pkgDir = path.resolve(selfDir, '..', '..', '..');
  const candidates = [
    path.resolve(selfDir, '..', '..', 'cli.js'),
    path.resolve(pkgDir, 'dist', 'cli.js'),
  ];
  for (const cliPath of candidates) {
    if (isTrustedPackageCli(cliPath, pkgDir)) {
      return cliPath;
    }
  }
  return null;
}

function isSameFoldedPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isDirectChildOfSystemTmp(cwd: string): boolean {
  const parentDir = path.resolve(cwd, '..');
  const tmpDir = path.resolve(os.tmpdir());
  if (isSameFoldedPath(parentDir, tmpDir)) return true;
  const realParent = tryRealpath(parentDir);
  const realTmp = tryRealpath(tmpDir);
  return realParent !== null && realTmp !== null && isSameFoldedPath(realParent, realTmp);
}

function buildCliCacheKey(cwd: string, configPath?: string): string {
  const trimmedCfg = configPath?.trim();
  const normalizedCfg = trimmedCfg !== undefined && trimmedCfg.length > 0 ? path.resolve(trimmedCfg) : '';
  return [
    path.resolve(cwd),
    normalizedCfg,
    process.env['PATH'] ?? '',
    process.env['MEMORY_JOURNAL_CONFIG'] ?? '',
    process.env['PROJECT_REGISTRY'] ?? '',
    process.env['APPDATA'] ?? '',
    process.env['PNPM_HOME'] ?? '',
    process.env['LOCALAPPDATA'] ?? '',
  ].join('\0');
}

function cacheResolvedNodeCli(key: string, cliPath: string): { command: string; prefixArgs: string[] } {
  const pkgDir = path.dirname(path.dirname(cliPath));
  const pkgStat = fs.lstatSync(pkgDir, { throwIfNoEntry: false });
  if (pkgStat !== undefined && !pkgStat.isSymbolicLink() && pkgStat.isDirectory()) {
    if (resolvedCliCache.size >= MAX_CLI_CACHE_ENTRIES && !resolvedCliCache.has(key)) {
      const oldest = resolvedCliCache.keys().next().value;
      if (oldest !== undefined) resolvedCliCache.delete(oldest);
    }
    resolvedCliCache.set(key, { cliPath, pkgDir });
  }
  return { command: 'node', prefixArgs: [cliPath] };
}

/**
 * [INTENT]: Trusted-first CLI resolver prioritizing `projectRegistry['memory-journal-mcp']`,
 * vendored self-package roots, global stores, and absolute `PATH` binaries ahead of `cwd`/sibling
 * probing to block untrusted repo hijacking.
 */
export function resolveMemoryJournalCli(
  cwd: string,
  configPath?: string
): { command: string; prefixArgs: string[] } {
  // [INVARIANT]: Check registry config first so in-place config edits never shadow behind resolvedCliCache.
  const registryCli = resolveRegistryMemoryJournalCli(configPath);
  if (registryCli !== null) return { command: 'node', prefixArgs: [registryCli] };
  const cacheKey = buildCliCacheKey(cwd, configPath);
  const cached = resolvedCliCache.get(cacheKey);
  if (cached !== undefined) {
    if (isTrustedPackageCli(cached.cliPath, cached.pkgDir)) {
      return { command: 'node', prefixArgs: [cached.cliPath] };
    }
    resolvedCliCache.delete(cacheKey);
  }
  const selfCli = resolveSelfPackagedCli();
  if (selfCli !== null) return cacheResolvedNodeCli(cacheKey, selfCli);
  const globalCli = findGlobalStoreCli(findCliInNodeModules);
  if (globalCli !== null) return cacheResolvedNodeCli(cacheKey, globalCli);
  const pathCli = findPathEnvCli(findCliInNodeModules);
  if (pathCli !== null) return cacheResolvedNodeCli(cacheKey, pathCli);
  const winBin = findWin32PathBinary(isRegularNonSymlinkFile);
  if (winBin !== null) return { command: winBin, prefixArgs: [] };
  const localCli = path.join(cwd, 'dist', 'cli.js');
  if (isTrustedPackageCli(localCli, cwd)) return cacheResolvedNodeCli(cacheKey, localCli);
  // [BOUNDARY]: Block sibling ../memory-journal-mcp hijacking when cwd is a direct child of shared os.tmpdir().
  if (!isDirectChildOfSystemTmp(cwd)) {
    const siblingMjDir = path.resolve(cwd, '..', 'memory-journal-mcp');
    const siblingCli = path.join(siblingMjDir, 'dist', 'cli.js');
    if (isTrustedPackageCli(siblingCli, siblingMjDir)) return cacheResolvedNodeCli(cacheKey, siblingCli);
  }
  return { command: 'memory-journal-mcp', prefixArgs: [] };
}

// [BOUNDARY]: Dynamic import() requires non-symlink intermediate dirs (dist/cli/commands), verified memory-journal package ownership, and triple realpath containment.
function resolveInProcessCommandModule(
  resolvedCli: { command: string; prefixArgs: string[] },
  scriptFilename: string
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
  const candidate = path.join(commandsDir, scriptFilename);
  if (!isRegularNonSymlinkFile(candidate) || !isNonSymlinkDir(cliDir) || !isNonSymlinkDir(commandsDir)) {
    return null;
  }
  const realPkgDir = resolveCachedDirRealpath(pkgDir);
  const realDistDir = resolveCachedDirRealpath(distDir);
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

export function resolveInProcessEntryModule(
  resolvedCli: { command: string; prefixArgs: string[] }
): string | null {
  return resolveInProcessCommandModule(resolvedCli, 'entry.js');
}

export function resolveInProcessAuditTrustModule(
  resolvedCli: { command: string; prefixArgs: string[] }
): string | null {
  return resolveInProcessCommandModule(resolvedCli, 'audit-trust.js');
}

export function resolveInProcessCommitRemapModule(
  resolvedCli: { command: string; prefixArgs: string[] }
): string | null {
  return resolveInProcessCommandModule(resolvedCli, 'commit-remap.js');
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
  const configSelection = resolveConfigPathSelection(configPath);
  if (configSelection.status === 'invalid') {
    throw new Error(`Unsafe memory-journal config path: ${configSelection.message}`);
  }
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
  // [SIDE-EFFECT]: Non-reentrant process-global chdir/env/exitCode mutation held across await createInProcess; delete PROJECT_REGISTRY so explicit configPath wins.
  const prevCwd = process.cwd();
  const prevExitCode = process.exitCode;
  const resolvedConfigPath = configSelection.status === 'ok' ? configSelection.path : undefined;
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
  if (resolvedConfigPath !== undefined) {
    process.env['MEMORY_JOURNAL_CONFIG'] = resolvedConfigPath;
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
    if (resolvedConfigPath !== undefined) {
      if (prevConfigEnv !== undefined) process.env['MEMORY_JOURNAL_CONFIG'] = prevConfigEnv;
      else delete process.env['MEMORY_JOURNAL_CONFIG'];
      if (prevRegistryEnv !== undefined) process.env['PROJECT_REGISTRY'] = prevRegistryEnv;
      else delete process.env['PROJECT_REGISTRY'];
    }
    if (shouldChdir) {
      try {
        process.chdir(prevCwd);
      } catch (err: unknown) {
        console.warn(
          `⚠️ Failed to restore working directory after in-process journal write: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
        );
      }
    }
  }
}

export async function persistJournalEntryFile(
  journalFile: string,
  cwd: string,
  dryRunLinks?: boolean,
  configPath?: string
): Promise<void> {
  const configSelection = resolveConfigPathSelection(configPath);
  if (configSelection.status === 'invalid') {
    throw new Error(`Unsafe memory-journal config path: ${configSelection.message}`);
  }
  const effectiveConfig = configSelection.status === 'ok' ? configSelection.path : undefined;
  const resolvedCli = resolveMemoryJournalCli(cwd, effectiveConfig);
  const inProcessModule = typeof process.versions['bun'] === 'undefined' ? resolveInProcessEntryModule(resolvedCli) : null;
  const ranInProcess =
    inProcessModule !== null
      ? await tryCreateJournalEntryInProcess(inProcessModule, journalFile, cwd, dryRunLinks, effectiveConfig)
      : false;
  // [INVARIANT]: Subprocess fallback runs only when in-process loading is unavailable (Bun runtime or import/export unavailable), never re-running after createInProcess executes to prevent duplicate journal entries.
  if (!ranInProcess) {
    spawnJournalCliSubprocess(resolvedCli, journalFile, cwd, dryRunLinks, effectiveConfig);
  }
}
