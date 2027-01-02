// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeBannerToken } from '../ansi.js';

export function tryRealpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Realpath probe warning (${sanitizeBannerToken(p)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return null;
  }
}

const PARENT_REALPATH_CACHE = new Map<string, { value: string | null; expiresAt: number }>();
const PARENT_REALPATH_CACHE_LIMIT = 64;
const PARENT_REALPATH_TTL_MS = 2000;

function tryRealpathCachedParent(parent: string, parentRealpathCache: Map<string, string | null>): string | null {
  const cachedLocal = parentRealpathCache.get(parent);
  if (cachedLocal !== undefined) return cachedLocal;
  const bypassCache = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const cacheKey = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const now = bypassCache ? 0 : performance.now();
  if (!bypassCache) {
    const hit = PARENT_REALPATH_CACHE.get(cacheKey);
    if (hit !== undefined && hit.expiresAt > now) {
      parentRealpathCache.set(parent, hit.value);
      return hit.value;
    }
  }
  const realParent = tryRealpath(parent);
  parentRealpathCache.set(parent, realParent);
  if (!bypassCache) {
    if (PARENT_REALPATH_CACHE.size >= PARENT_REALPATH_CACHE_LIMIT) PARENT_REALPATH_CACHE.clear();
    PARENT_REALPATH_CACHE.set(cacheKey, { value: realParent, expiresAt: now + PARENT_REALPATH_TTL_MS });
  }
  return realParent;
}

export function resolveAddRealpath(
  p: string,
  realpathCache: Map<string, string | null>,
  parentRealpathCache: Map<string, string | null>,
  lstatCache?: Map<string, fs.Stats | null>,
): string | null {
  const cached = realpathCache.get(p);
  if (cached !== undefined) return cached;
  let lst = lstatCache?.get(p);
  if (lst === undefined && lstatCache !== undefined) {
    try {
      lst = fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`⚠️ Lstat probe warning (${sanitizeBannerToken(p)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
      lst = null;
    }
    lstatCache.set(p, lst);
  }
  let resolved: string | null;
  if (lst === null) {
    resolved = null;
  // [INVARIANT]: Windows 8.3 short paths (~) and trailing separators (which dereference symlinked dirs in lstatSync) bypass the cached-parent fast path.
  } else if (lst !== undefined && !lst.isSymbolicLink() && !(p.length > 1 && (p.endsWith('/') || p.endsWith('\\'))) && !(process.platform === 'win32' && p.includes('~'))) {
    const realParent = tryRealpathCachedParent(path.dirname(p), parentRealpathCache);
    resolved = realParent !== null ? path.join(realParent, path.basename(p)) : tryRealpath(p);
  } else {
    resolved = tryRealpath(p);
  }
  realpathCache.set(p, resolved);
  return resolved;
}

const GIT_REPO_ROOT_CACHE = new Map<string, { root: string; expiresAt: number }>();
const GIT_REPO_ROOT_CACHE_LIMIT = 64;
const GIT_REPO_ROOT_TTL_MS = 2000;
const DOT_GIT_KIND_CACHE = new Map<string, { kind: 'dir' | 'file' | 'none'; expiresAt: number }>();

function shouldUseGitRootCache(): boolean {
  return process.env['BENCHMARK'] === 'true' || (process.env['NODE_ENV'] !== 'test' && process.env['BUN_ENV'] !== 'test');
}

function dotGitCacheKey(dotGitPath: string): string {
  return process.platform === 'win32' ? dotGitPath.toLowerCase() : dotGitPath;
}

export function getCachedDotGitKind(dotGitPath: string): 'dir' | 'file' | 'none' | undefined {
  if (!shouldUseGitRootCache()) return undefined;
  const key = dotGitCacheKey(dotGitPath);
  const entry = DOT_GIT_KIND_CACHE.get(key);
  if (entry === undefined) return undefined;
  if (performance.now() <= entry.expiresAt) return entry.kind;
  DOT_GIT_KIND_CACHE.delete(key);
  return undefined;
}

export function setCachedDotGitKind(dotGitPath: string, kind: 'dir' | 'file' | 'none'): void {
  if (!shouldUseGitRootCache()) return;
  const key = dotGitCacheKey(dotGitPath);
  if (DOT_GIT_KIND_CACHE.size >= GIT_REPO_ROOT_CACHE_LIMIT && !DOT_GIT_KIND_CACHE.has(key)) {
    const oldest = DOT_GIT_KIND_CACHE.keys().next().value;
    if (oldest !== undefined) DOT_GIT_KIND_CACHE.delete(oldest);
  }
  DOT_GIT_KIND_CACHE.set(key, { kind, expiresAt: performance.now() + GIT_REPO_ROOT_TTL_MS });
}

export function deleteCachedDotGitKind(dotGitPath: string): void {
  DOT_GIT_KIND_CACHE.delete(dotGitCacheKey(dotGitPath));
}

export function classifyDotGitKind(st: fs.Stats): 'dir' | 'file' | 'none' {
  if (st.isDirectory()) return 'dir';
  return st.isFile() ? 'file' : 'none';
}

export function safeLstatDotGit(dotGitPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ lstat probe warning (${sanitizeBannerToken(dotGitPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return undefined;
  }
}

export function findGitRepoRoot(startDir: string): string {
  const bypassCache = !shouldUseGitRootCache();
  const startResolved = path.resolve(startDir);
  const cacheKey = process.platform === 'win32' ? startResolved.toLowerCase() : startResolved;
  const now = bypassCache ? 0 : performance.now();
  if (!bypassCache) {
    const cached = GIT_REPO_ROOT_CACHE.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now) return cached.root;
  }
  let current = startResolved;
  let foundRoot = startResolved;
  while (true) {
    const dotGitPath = path.join(current, '.git');
    const st = safeLstatDotGit(dotGitPath);
    if (st !== undefined) {
      if (!st.isSymbolicLink()) setCachedDotGitKind(dotGitPath, classifyDotGitKind(st));
      foundRoot = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!bypassCache) {
    if (GIT_REPO_ROOT_CACHE.size >= GIT_REPO_ROOT_CACHE_LIMIT) GIT_REPO_ROOT_CACHE.clear();
    GIT_REPO_ROOT_CACHE.set(cacheKey, { root: foundRoot, expiresAt: now + GIT_REPO_ROOT_TTL_MS });
  }
  return foundRoot;
}
