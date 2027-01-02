// @ts-nocheck
/**
 * [INTENT]: Pure package-ownership, symlink-free `dist/cli.js` trust verification, and
 * bounded realpath containment helpers for the Memory Journal MCP bridge.
 * [BOUNDARY]: Depends only on Node built-ins, `zod`, and `./commit-security.js`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedFdUtf8, tryRealpath } from './commit-security.js';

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

export function isNonSymlinkDir(dirPath: string): boolean {
  const stats = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return stats !== undefined && !stats.isSymbolicLink() && stats.isDirectory();
}

export function isMemoryJournalPackageDir(dirPath: string): boolean {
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

export function isPathWithinRealDir(realTarget: string, realBase: string): boolean {
  const foldBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
  const foldTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(foldBase, foldTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isContainedInRealDir(targetPath: string, baseDir: string): boolean {
  const realBase = tryRealpath(baseDir);
  const realTarget = tryRealpath(targetPath);
  if (realBase === null || realTarget === null) return false;
  return isPathWithinRealDir(realTarget, realBase);
}

// [INVARIANT]: pkgDir permits symlinks (pnpm/npm global store links) while cliPath/dist forbid them; symlinked pkgDir bypasses trustedCliCache to prevent symlink-retarget cache poisoning while still enforcing isContainedInRealDir.
export function isTrustedPackageCli(cliPath: string, pkgDir: string): boolean {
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

export function findCliInNodeModules(nodeModulesDir: string): string | null {
  for (const segments of MEMORY_JOURNAL_CLI_SEGMENTS) {
    const candidate = path.join(nodeModulesDir, ...segments);
    const pkgDir = path.dirname(path.dirname(candidate));
    if (isTrustedPackageCli(candidate, pkgDir)) {
      return candidate;
    }
  }
  return null;
}

export function resolveCachedDirRealpath(dirPath: string): string | null {
  const abs = path.resolve(dirPath);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st === undefined) {
    dirRealpathCache.delete(abs);
    return null;
  }
  // [INVARIANT]: Bypass dirRealpathCache for symlinks (retargetable without stat change) and ino <= 0 (virtual/network filesystems where (mtimeMs, ino) cannot reliably detect directory replacement).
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
