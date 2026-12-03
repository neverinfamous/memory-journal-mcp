// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

const BUNDLE_CACHE_TTL_MS = 250;
const MAX_BUNDLE_CACHE_ENTRIES = 64;

interface CachedBundleEntry {
  expiresAt: number;
  compiledPath: string | null;
}

const compiledBundleCache = new Map<string, CachedBundleEntry>();
const rawCompiledBundleCache = new Map<string, CachedBundleEntry>();
const COMMIT_TS_SUFFIX_RE = /(?:^|[/\\])commit\.ts$/i;

function shouldUseBundleCache(): boolean {
  if (process.env['BENCHMARK'] === 'true') return true;
  return process.env['NODE_ENV'] !== 'test' && process.env['BUN_ENV'] !== 'test';
}

function readBoundedCacheEntry(cache: Map<string, CachedBundleEntry>, key: string): CachedBundleEntry | undefined {
  const cached = cache.get(key);
  if (cached === undefined) return undefined;
  if (performance.now() <= cached.expiresAt) return cached;
  cache.delete(key);
  return undefined;
}

function writeBoundedCacheEntry(cache: Map<string, CachedBundleEntry>, key: string, entry: CachedBundleEntry): void {
  if (cache.size >= MAX_BUNDLE_CACHE_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, entry);
}

function setCachedBundleResult(key: string, compiledPath: string | null, rawKey?: string): string | null {
  if (!shouldUseBundleCache()) return compiledPath;
  const entry: CachedBundleEntry = { expiresAt: performance.now() + BUNDLE_CACHE_TTL_MS, compiledPath };
  writeBoundedCacheEntry(compiledBundleCache, key, entry);
  if (rawKey !== undefined) writeBoundedCacheEntry(rawCompiledBundleCache, rawKey, entry);
  return compiledPath;
}

export function safeLstat(filePath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EINVAL' && code !== 'ENAMETOOLONG' && code !== 'EACCES') {
      console.error(`⚠️ Commit script lstat warning (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
}

export function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = safeLstat(filePath);
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

export function isNonSymlinkDir(dirPath: string): boolean {
  const st = safeLstat(dirPath);
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

export function tryRealpathNative(filePath: string): string | null {
  try {
    return fs.realpathSync.native(filePath);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Compiled commit script probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

export function isContainedInRealRoot(targetPath: string, realRoot: string): boolean {
  const realTarget = tryRealpathNative(targetPath);
  if (realTarget === null) return false;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isAbsentOrNonSymlinkDir(dirPath: string): boolean {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return st === undefined || (!st.isSymbolicLink() && st.isDirectory());
}

function hasNewerTsInDir(dirPath: string, targetMtimeMs: number, skipDirLstat = false): boolean {
  if (!skipDirLstat) {
    const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (dirStat === undefined) return false;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return true;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (hasNewerTsInDir(fullPath, targetMtimeMs, true)) return true;
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (st !== undefined && st.mtimeMs > targetMtimeMs) return true;
    }
  }
  return false;
}

function hasValidCommitBundleDirs(repoRoot: string, scriptDir: string, scriptsDir: string, sameScriptsDir: boolean): boolean {
  return (
    isNonSymlinkDir(path.join(repoRoot, 'dist')) &&
    isNonSymlinkDir(path.join(repoRoot, 'dist', 'vendor')) &&
    isNonSymlinkDir(path.join(repoRoot, 'dist', 'vendor', 'commit')) &&
    isNonSymlinkDir(scriptDir) &&
    isAbsentOrNonSymlinkDir(path.join(repoRoot, 'src')) &&
    isAbsentOrNonSymlinkDir(path.join(repoRoot, 'src', 'vendor')) &&
    (sameScriptsDir || isAbsentOrNonSymlinkDir(scriptsDir))
  );
}

/**
 * [INTENT]: Resolve a fresh precompiled `dist/vendor/commit/commit.js` bundle for `scripts/commit.ts`
 * so `pnpm [exec] tsx scripts/commit.ts` bypasses `pwsh` + `pnpm.cmd` + `tsx` compilation overhead.
 */
export function resolveFreshCompiledCommitBundle(
  rawScriptArg: string,
  projectDir: string
): string | null {
  if (!COMMIT_TS_SUFFIX_RE.test(rawScriptArg)) {
    return null;
  }
  const useCache = shouldUseBundleCache();
  const rawKey = useCache
    ? `${rawScriptArg}\0${path.isAbsolute(projectDir) ? projectDir : `${process.cwd()}\0${projectDir}`}`
    : undefined;
  if (rawKey !== undefined) {
    const rawHit = readBoundedCacheEntry(rawCompiledBundleCache, rawKey);
    if (rawHit !== undefined) return rawHit.compiledPath;
  }
  if (hasUnsafeWin32PathSyntax(rawScriptArg) || hasUnsafeWin32PathSyntax(projectDir)) {
    return null;
  }
  const resolvedProjectDir = path.resolve(projectDir);
  if (resolvedProjectDir !== projectDir && hasUnsafeWin32PathSyntax(resolvedProjectDir)) {
    return null;
  }
  const absScript = path.resolve(resolvedProjectDir, rawScriptArg);
  const scriptDir = path.dirname(absScript);
  const repoRoot = path.basename(scriptDir).toLowerCase() === 'scripts' ? path.dirname(scriptDir) : resolvedProjectDir;
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const normAbsScript = norm(absScript);
  const cacheKey = `${normAbsScript}\0${norm(repoRoot)}`;
  if (useCache) {
    const cached = readBoundedCacheEntry(compiledBundleCache, cacheKey);
    if (cached !== undefined) {
      if (rawKey !== undefined) writeBoundedCacheEntry(rawCompiledBundleCache, rawKey, cached);
      return cached.compiledPath;
    }
  }
  const scriptsCommit = path.join(repoRoot, 'scripts', 'commit.ts');
  const normScriptsCommit = norm(scriptsCommit);
  if (normAbsScript !== normScriptsCommit && normAbsScript !== norm(path.join(repoRoot, 'src', 'vendor', 'commit', 'commit.ts'))) {
    return setCachedBundleResult(cacheKey, null, rawKey);
  }
  const compiledPath = path.join(repoRoot, 'dist', 'vendor', 'commit', 'commit.js');
  try {
    const compiledStats = fs.lstatSync(compiledPath, { throwIfNoEntry: false });
    if (compiledStats === undefined || compiledStats.isSymbolicLink() || !compiledStats.isFile()) {
      return setCachedBundleResult(cacheKey, null, rawKey);
    }
    const compiledMtime = compiledStats.mtimeMs;
    const targetStats = fs.lstatSync(absScript, { throwIfNoEntry: false });
    if (targetStats === undefined || targetStats.isSymbolicLink() || !targetStats.isFile() || targetStats.mtimeMs > compiledMtime) {
      return setCachedBundleResult(cacheKey, null, rawKey);
    }
    const realRoot = tryRealpathNative(repoRoot);
    if (realRoot === null) return setCachedBundleResult(cacheKey, null, rawKey);
    const scriptsDir = path.join(repoRoot, 'scripts');
    if (!hasValidCommitBundleDirs(repoRoot, scriptDir, scriptsDir, norm(scriptDir) === norm(scriptsDir))) {
      return setCachedBundleResult(cacheKey, null, rawKey);
    }
    if (!isContainedInRealRoot(compiledPath, realRoot) || !isContainedInRealRoot(absScript, realRoot)) {
      return setCachedBundleResult(cacheKey, null, rawKey);
    }
    if (normAbsScript !== normScriptsCommit) {
      const scriptsCommitStats = fs.lstatSync(scriptsCommit, { throwIfNoEntry: false });
      if (scriptsCommitStats !== undefined && (scriptsCommitStats.isSymbolicLink() || scriptsCommitStats.mtimeMs > compiledMtime)) {
        return setCachedBundleResult(cacheKey, null, rawKey);
      }
    }
    if (hasNewerTsInDir(path.join(repoRoot, 'src', 'vendor', 'commit'), compiledMtime)) {
      return setCachedBundleResult(cacheKey, null, rawKey);
    }
    return setCachedBundleResult(cacheKey, compiledPath, rawKey);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Compiled commit script probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}
