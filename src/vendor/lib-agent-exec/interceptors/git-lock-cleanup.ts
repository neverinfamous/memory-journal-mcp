// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { hasUnsafeWin32PathSyntax, isPathContained, readSmallNoFollowFile } from '../path-safety.js';
import { deleteCachedDotGitKind, getCachedDotGitKind, setCachedDotGitKind } from './git-add-broad-scan.js';
import { STALE_INDEX_LOCK_MS } from './git-add-guards.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const MAX_DOT_GIT_FILE_BYTES = 4096;

function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

function isValidGitDir(dirPath: string, dirConfirmed = false): boolean {
  if (!dirConfirmed) {
    const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  }
  return isRegularNonSymlinkFile(path.join(dirPath, 'HEAD'));
}

function isPathChainNoSymlinks(leafDir: string, rootDir: string): boolean {
  const isWin = process.platform === 'win32';
  const normRoot = isWin ? rootDir.toLowerCase() : rootDir;
  let cur = path.resolve(leafDir);
  while (isPathContained(cur, rootDir)) {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
    if ((isWin ? cur.toLowerCase() : cur) === normRoot) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

// [BOUNDARY]: Validates .git pointer files (bounded no-follow read, lexical/symlink-free ancestors, realpath containment, non-symlink HEAD) before callers unlinkSync.
export function resolveGitIndexLockPath(lockRoot: string, preStat?: fs.Stats): string | null {
  if (lockRoot.length === 0 || lockRoot.includes('\0') || (process.platform === 'win32' && hasUnsafeWin32PathSyntax(lockRoot))) return null;
  const dotGitPath = path.join(lockRoot, '.git');
  const dotGitStat = preStat ?? fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (dotGitStat === undefined || dotGitStat.isSymbolicLink()) return null;
  if (dotGitStat.isDirectory()) {
    return isValidGitDir(dotGitPath, true) ? path.join(dotGitPath, 'index.lock') : null;
  }
  if (dotGitStat.isFile() && dotGitStat.size <= MAX_DOT_GIT_FILE_BYTES) {
    try {
      const content = readSmallNoFollowFile(dotGitPath, MAX_DOT_GIT_FILE_BYTES, true, dotGitStat);
      if (content === null) return null;
      const match = /^gitdir:[ \t]*([^\r\n]+)$/im.exec(content);
      const rawDir = match?.[1]?.trim();
      if (rawDir !== undefined && rawDir.length > 0) {
        if (hasUnsafeWin32PathSyntax(rawDir)) {
          return null;
        }
        const resolvedLockRoot = path.resolve(lockRoot);
        const resolvedGitDir = path.resolve(resolvedLockRoot, rawDir);
        if (!isPathContained(resolvedGitDir, resolvedLockRoot)) {
          return null;
        }
        if (!isPathChainNoSymlinks(resolvedGitDir, resolvedLockRoot)) {
          return null;
        }
        const realLockRoot = fs.realpathSync.native(resolvedLockRoot);
        const realGitDir = fs.realpathSync.native(resolvedGitDir);
        if (!isPathContained(realGitDir, realLockRoot)) {
          return null;
        }
        return isValidGitDir(realGitDir, true) ? path.join(realGitDir, 'index.lock') : null;
      }
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'EISDIR') {
        console.error(`⚠️ .git pointer read warning (${sanitizeBannerToken(dotGitPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
      return null;
    }
  }
  return null;
}

function resolveWorktreeIndexLock(
  lockRoot: string,
  dotGitPath: string,
  preStat?: fs.Stats,
): { lockPath: string; lockStats: fs.Stats } | null {
  try {
    const dotGitStat = preStat ?? fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGitStat === undefined || dotGitStat.isSymbolicLink() || dotGitStat.isDirectory()) return null;
    const resolvedPath = resolveGitIndexLockPath(lockRoot, dotGitStat);
    if (resolvedPath === null) return null;
    const resolvedStats = fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
    if (resolvedStats === undefined || resolvedStats.isSymbolicLink() || !resolvedStats.isFile()) return null;
    return { lockPath: resolvedPath, lockStats: resolvedStats };
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') {
      console.error(`⚠️ Worktree index.lock probe warning (${sanitizeBannerToken(dotGitPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return null;
  }
}

// [SIDE-EFFECT]: Unlinks non-symlink `.git/index.lock` (direct or validated worktree `.git` pointer) older than `STALE_INDEX_LOCK_MS`, rejecting unsafe Win32 paths.
export function cleanupStaleGitIndexLock(lockRoot: string): void {
  if (lockRoot.length === 0 || lockRoot.includes('\0') || (process.platform === 'win32' && hasUnsafeWin32PathSyntax(lockRoot))) return;
  const dotGitPath = path.join(lockRoot, '.git');
  const candidate = path.join(dotGitPath, 'index.lock');
  let lockPath: string | null;
  let lockStats: fs.Stats | undefined;
  try {
    lockStats = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (lockStats === undefined) {
      const cachedKind = getCachedDotGitKind(dotGitPath);
      if (cachedKind === 'dir' || cachedKind === 'none') return;
      let wt: { lockPath: string; lockStats: fs.Stats } | null = null;
      if (cachedKind === 'file') {
        wt = resolveWorktreeIndexLock(lockRoot, dotGitPath);
      } else {
        const dotGitStat = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
        if (dotGitStat === undefined) {
          setCachedDotGitKind(dotGitPath, 'none');
          return;
        }
        if (!dotGitStat.isSymbolicLink() && dotGitStat.isDirectory()) {
          setCachedDotGitKind(dotGitPath, 'dir');
          return;
        }
        if (!dotGitStat.isSymbolicLink() && dotGitStat.isFile()) {
          setCachedDotGitKind(dotGitPath, 'file');
          wt = resolveWorktreeIndexLock(lockRoot, dotGitPath, dotGitStat);
        }
      }
      if (wt === null) return;
      lockPath = wt.lockPath;
      lockStats = wt.lockStats;
    } else {
      if (lockStats.isSymbolicLink() || !lockStats.isFile()) return;
      if (Date.now() - lockStats.mtimeMs <= STALE_INDEX_LOCK_MS) return;
      const dotGitStat = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
      if (dotGitStat === undefined || dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) return;
      setCachedDotGitKind(dotGitPath, 'dir');
      if (!isValidGitDir(dotGitPath, true)) return;
      lockPath = candidate;
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOTDIR') {
      if (code !== 'ENOENT') {
        console.error(`⚠️ Git index.lock stat warning (${sanitizeBannerToken(candidate)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
      return;
    }
    // [INVARIANT]: ENOTDIR on `.git/index.lock` invalidates cached `'dir'` when replaced by a worktree `.git` file.
    deleteCachedDotGitKind(dotGitPath);
    const wt = resolveWorktreeIndexLock(lockRoot, dotGitPath);
    if (wt === null) return;
    lockPath = wt.lockPath;
    lockStats = wt.lockStats;
  }
  const ageMs = Date.now() - lockStats.mtimeMs;
  if (ageMs <= STALE_INDEX_LOCK_MS) return;
  try {
    fs.unlinkSync(lockPath);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected stale '${sanitizeBannerToken(lockPath)}' (age: ${Math.round(ageMs / 1000)}s). Removing lock to prevent exit 128... (Frictionless Recovery)${ANSI_RESET}`);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') {
      console.error(`⚠️ Stale git index.lock removal failed: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
  }
}
