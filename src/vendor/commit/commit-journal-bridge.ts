// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  getDefaultConfigPath,
  normalizeRegistryPath,
  readMemoryJournalRegistry,
  readMemoryJournalRegistryWithDir,
  readNormalizedMemoryJournalRegistry,
  type NormalizedRegistryEntry,
  type ProjectRegistry,
  type ProjectRegistryEntry,
} from './commit-journal-config.js';
import { isRegularNonSymlinkFile, readBoundedFdUtf8, redactSensitiveText, tryRealpath } from './commit-security.js';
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
  type NormalizedRegistryEntry, type ProjectRegistry, type ProjectRegistryEntry,
};

const packageJsonNameSchema = z.object({
  name: z.string().optional(),
});

const MEMORY_JOURNAL_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  'memory-journal-mcp',
  '@neverinfamous/memory-journal-mcp',
]);

interface CachedPackageCheck {
  mtimeMs: number;
  size: number;
  isMemoryJournal: boolean;
}

interface CachedTrustedCli {
  cliMtimeMs: number;
  cliSize: number;
  distMtimeMs: number;
  pkgMtimeMs: number;
  trusted: boolean;
}

interface CachedRealpath {
  mtimeMs: number;
  ino: number;
  realPath: string;
}

const MAX_PKG_CACHE_ENTRIES = 32;
const MAX_PACKAGE_JSON_BYTES = 1 * 1024 * 1024;
const packageDirCache = new Map<string, CachedPackageCheck>();
const trustedCliCache = new Map<string, CachedTrustedCli>();
const dirRealpathCache = new Map<string, CachedRealpath>();

const MEMORY_JOURNAL_CLI_SEGMENTS: readonly (readonly string[])[] = [
  ['memory-journal-mcp', 'dist', 'cli.js'],
  ['@neverinfamous', 'memory-journal-mcp', 'dist', 'cli.js'],
];

function isNonSymlinkDir(dirPath: string): boolean {
  const stats = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return stats !== undefined && !stats.isSymbolicLink() && stats.isDirectory();
}

// [INVARIANT]: pkgDir permits symlinks (pnpm/npm global store links) while cliPath/dist forbid them; symlinked pkgDir bypasses trustedCliCache to prevent symlink-retarget cache poisoning while still enforcing isContainedInRealDir.
function isTrustedPackageCli(cliPath: string, pkgDir: string): boolean {
  const cliStat = fs.lstatSync(cliPath, { throwIfNoEntry: false });
  if (cliStat === undefined || cliStat.isSymbolicLink() || !cliStat.isFile()) return false;
  const distStat = fs.lstatSync(path.dirname(cliPath), { throwIfNoEntry: false });
  if (distStat === undefined || distStat.isSymbolicLink() || !distStat.isDirectory()) return false;
  const pkgStat = fs.lstatSync(pkgDir, { throwIfNoEntry: false });
  if (pkgStat === undefined) return false;
  if (!isMemoryJournalPackageDir(pkgDir)) return false;

  const cacheKey = `${pkgDir}\0${cliPath}`;
  if (!pkgStat.isSymbolicLink()) {
    const hit = trustedCliCache.get(cacheKey);
    if (
      hit !== undefined &&
      hit.cliMtimeMs === cliStat.mtimeMs &&
      hit.cliSize === cliStat.size &&
      hit.distMtimeMs === distStat.mtimeMs &&
      hit.pkgMtimeMs === pkgStat.mtimeMs
    ) {
      return hit.trusted;
    }
  }
  const trusted = isContainedInRealDir(cliPath, pkgDir);
  if (!pkgStat.isSymbolicLink()) {
    if (trustedCliCache.size >= MAX_PKG_CACHE_ENTRIES && !trustedCliCache.has(cacheKey)) {
      const oldest = trustedCliCache.keys().next().value;
      if (oldest !== undefined) trustedCliCache.delete(oldest);
    }
    trustedCliCache.set(cacheKey, {
      cliMtimeMs: cliStat.mtimeMs,
      cliSize: cliStat.size,
      distMtimeMs: distStat.mtimeMs,
      pkgMtimeMs: pkgStat.mtimeMs,
      trusted,
    });
  }
  return trusted;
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
    const rawContent = readBoundedFdUtf8(pkgPath, stats, MAX_PACKAGE_JSON_BYTES);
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

/**
 * [INTENT]: Trusted-first CLI resolver prioritizing `projectRegistry['memory-journal-mcp']`,
 * vendored self-package roots, global stores, and absolute `PATH` binaries ahead of `cwd`/sibling
 * probing to block untrusted repo hijacking.
 */
export function resolveMemoryJournalCli(
  cwd: string,
  configPath?: string
): { command: string; prefixArgs: string[] } {
  const registryCli = resolveRegistryMemoryJournalCli(configPath);
  if (registryCli !== null) return { command: 'node', prefixArgs: [registryCli] };
  const selfCli = resolveSelfPackagedCli();
  if (selfCli !== null) return { command: 'node', prefixArgs: [selfCli] };
  const globalCli = findGlobalStoreCli(findCliInNodeModules);
  if (globalCli !== null) return { command: 'node', prefixArgs: [globalCli] };
  const pathCli = findPathEnvCli(findCliInNodeModules);
  if (pathCli !== null) return { command: 'node', prefixArgs: [pathCli] };
  const winBin = findWin32PathBinary(isRegularNonSymlinkFile);
  if (winBin !== null) return { command: winBin, prefixArgs: [] };
  const localCli = path.join(cwd, 'dist', 'cli.js');
  if (isTrustedPackageCli(localCli, cwd)) return { command: 'node', prefixArgs: [localCli] };
  // [BOUNDARY]: Block sibling ../memory-journal-mcp hijacking when cwd is a direct child of shared os.tmpdir().
  if (!isDirectChildOfSystemTmp(cwd)) {
    const siblingMjDir = path.resolve(cwd, '..', 'memory-journal-mcp');
    const siblingCli = path.join(siblingMjDir, 'dist', 'cli.js');
    if (isTrustedPackageCli(siblingCli, siblingMjDir)) return { command: 'node', prefixArgs: [siblingCli] };
  }
  return { command: 'memory-journal-mcp', prefixArgs: [] };
}

export function resolveCachedDirRealpath(dirPath: string): string | null {
  const abs = path.resolve(dirPath);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st === undefined) {
    dirRealpathCache.delete(abs);
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.ino <= 0) {
    dirRealpathCache.delete(abs);
    return tryRealpath(abs);
  }
  const hit = dirRealpathCache.get(abs);
  if (hit !== undefined && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) {
    return hit.realPath;
  }
  const realPath = tryRealpath(abs);
  if (realPath === null) {
    dirRealpathCache.delete(abs);
    return null;
  }
  if (dirRealpathCache.size >= MAX_PKG_CACHE_ENTRIES && !dirRealpathCache.has(abs)) {
    const oldest = dirRealpathCache.keys().next().value;
    if (oldest !== undefined) dirRealpathCache.delete(oldest);
  }
  dirRealpathCache.set(abs, { mtimeMs: st.mtimeMs, ino: st.ino, realPath });
  return realPath;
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

// [BOUNDARY][INVARIANT]: Dynamic import() requires non-symlink intermediate dirs (dist/cli/commands), verified memory-journal package ownership, and triple realpath containment.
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
  const trimmedConfig = configPath?.trim();
  const hasExplicitConfig = trimmedConfig !== undefined && trimmedConfig.length > 0;
  const resolvedConfigPath = hasExplicitConfig ? path.resolve(trimmedConfig) : undefined;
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
    spawnJournalCliSubprocess(resolvedCli, journalFile, cwd, dryRunLinks, effectiveConfig);
  }
}
