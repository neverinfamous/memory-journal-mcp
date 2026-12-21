// @ts-nocheck
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from '../path-convert.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { sanitizeBannerToken } from '../ansi.js';
import { DOTS_ONLY_RE, REL_DOTDOT_PATH_RE } from './git-history-args.js';

export const HISTORY_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/;
export const IS_WIN32 = process.platform === 'win32';
export const WIN_DRIVE_COLON_RE = /^[a-zA-Z]:[\\/][^:]*$/;

const SEMVER_TAG_RE = /^v?\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:[~^]\d*|@\{[^}]+\})*$/i;
const HEAD_REV_SUFFIX_RE = /^HEAD(?:[~^]\d*|@\{[^}]+\})*$/;
const REMOTE_OR_REF_PREFIX_RE = /^(?:origin|upstream|refs\/(?:heads|tags|remotes))\//i;
const EXTENSIONLESS_REPO_DOC_RE = /^(?:Dockerfile|Makefile|Containerfile|Procfile|LICENSE|README|AUTHORS|NOTICE|Brewfile|Vagrantfile|Gemfile)$/i;
const FILE_EXT_PATH_RE = /(?:^|[\\/])[^\\/]+\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const WHITESPACE_RE = /\s/;
const LINE_SPLIT_RE = /\r?\n/;
const MAX_BATCH_PROBE = 256;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function toHostDir(dir: string): string {
  return IS_WIN32 && HISTORY_MNT_PATH_RE.test(dir) ? convertToWindowsPath(dir) : dir;
}

export function normalizeWinKey(p: string): string {
  return IS_WIN32 ? path.resolve(p).toLowerCase() : p;
}

export function isGitDotDotRange(argStr: string): boolean {
  return argStr.includes('..') && !REL_DOTDOT_PATH_RE.test(argStr) && !DOTS_ONLY_RE.test(argStr);
}

export function isNonPathSeparatorArg(argStr: string): boolean {
  return (argStr.includes(':') && !WIN_DRIVE_COLON_RE.test(argStr))
    || HEAD_REV_SUFFIX_RE.test(argStr) || SEMVER_TAG_RE.test(argStr)
    || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr);
}

function safeGitPathExists(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ git path probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

export function isExistingDir(dir: string): boolean {
  if (dir.length === 0 || dir.includes('\0') || hasUnsafeWin32PathSyntax(dir)) return false;
  try {
    return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ git cwd probe warning (${sanitizeBannerToken(dir)}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

// [BOUNDARY]: Probe git refs with -c core.fsmonitor=false and --end-of-options; return null fail-closed on probe errors so callers require strict false before treating args as paths.
function resolvesAsGitRef(argStr: string, probeCwd: string | undefined): boolean | null {
  if (argStr.startsWith('-') || argStr.includes('\\') || probeCwd === undefined) return false;
  if (hasControlChar(argStr)) return null;
  if (WHITESPACE_RE.test(argStr)) return false;
  try {
    const res = spawnSync(
      'git',
      ['--no-pager', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${argStr}^{commit}`],
      { cwd: probeCwd, windowsHide: true, timeout: 3000 },
    );
    if (res.error !== undefined || res.status === null) return null;
    return res.status === 0;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git rev-parse probe warning: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function batchProbeGitRefs(batchable: readonly string[], probeCwd: string): Map<string, boolean> | null {
  const results = new Map<string, boolean>();
  if (batchable.length < 2 || batchable.length > MAX_BATCH_PROBE) return null;
  try {
    const res = spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'cat-file', '--batch-check=%(objecttype)'], {
      cwd: probeCwd, input: batchable.map((c) => `${c}^{commit}\n`).join(''), encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    if (res.error !== undefined || res.status === null) return null;
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      for (const c of batchable) results.set(c, false);
      return results;
    }
    const lines = res.stdout.split(LINE_SPLIT_RE);
    if (lines.length < batchable.length) return null;
    for (let i = 0; i < batchable.length; i++) {
      const argStr = batchable[i];
      if (argStr !== undefined) results.set(argStr, lines[i] === 'commit');
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git cat-file batch probe warning: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  return results;
}

// [INVARIANT]: Git ref names forbid `*` and `?` (git-check-ref-format); exclude revision syntax
// (`:`, `@{`, `^{`) so bare pathspec globs like `*secret*` or `foo?.ts` are classified as paths.
function isGitPathspecGlob(argStr: string): boolean {
  if (!argStr.includes('*') && !argStr.includes('?')) return false;
  if (hasControlChar(argStr)) return false;
  return !argStr.includes(':') && !argStr.includes('@{') && !argStr.includes('^{');
}

export function isUnambiguousMissingGitPath(argStr: string): boolean {
  return argStr.includes('\\')
    || argStr.startsWith('./')
    || argStr.startsWith('../')
    || FILE_EXT_PATH_RE.test(argStr)
    || EXTENSIONLESS_REPO_DOC_RE.test(argStr)
    || isGitPathspecGlob(argStr);
}

export function isExistingGitPath(
  argStr: string, hostTargetCwd: string, targetSafe: boolean, fallbackCwd: string | undefined, existingCache?: Map<string, boolean>,
): boolean {
  if (argStr.length === 0 || hasUnsafeWin32PathSyntax(argStr)) return false;
  const cached = existingCache?.get(argStr);
  if (cached !== undefined) return cached;
  let exists = false;
  const p1 = targetSafe ? path.resolve(hostTargetCwd, argStr) : '';
  if (targetSafe && !hasUnsafeWin32PathSyntax(p1) && safeGitPathExists(p1)) {
    exists = true;
  } else if (fallbackCwd !== undefined) {
    const p2 = path.resolve(fallbackCwd, argStr);
    if ((!targetSafe || (IS_WIN32 ? p2.toLowerCase() !== p1.toLowerCase() : p2 !== p1)) && !hasUnsafeWin32PathSyntax(p2) && safeGitPathExists(p2)) {
      exists = true;
    }
  }
  existingCache?.set(argStr, exists);
  return exists;
}

export function isKnownGitPath(
  argStr: string, hostTargetCwd: string, targetSafe: boolean, fallbackCwd: string | undefined, getProbeCwd: () => string | undefined, existingCache?: Map<string, boolean>,
): boolean {
  if (HEAD_REV_SUFFIX_RE.test(argStr)) return false;
  if (isExistingGitPath(argStr, hostTargetCwd, targetSafe, fallbackCwd, existingCache)) return true;
  if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr)) return false;
  if (isGitPathspecGlob(argStr)) return true;
  if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
    const probeCwd = getProbeCwd();
    if (probeCwd === undefined) return false;
    return resolvesAsGitRef(argStr, probeCwd) === false;
  }
  if (EXTENSIONLESS_REPO_DOC_RE.test(argStr)) return true;
  return false;
}

export function prewarmGitPathCache(
  candidates: readonly string[],
  knownPathCache: Map<string, boolean>,
  hostTargetCwd: string,
  targetSafe: boolean,
  fallbackCwd: string | undefined,
  getProbeCwd: () => string | undefined,
  existingCache?: Map<string, boolean>,
): void {
  const needRefProbe: string[] = [];
  const seenProbe = new Set<string>();
  for (const argStr of candidates) {
    if (knownPathCache.has(argStr)) continue;
    if (HEAD_REV_SUFFIX_RE.test(argStr)) { knownPathCache.set(argStr, false); continue; }
    if (isExistingGitPath(argStr, hostTargetCwd, targetSafe, fallbackCwd, existingCache)) { knownPathCache.set(argStr, true); continue; }
    if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr)) { knownPathCache.set(argStr, false); continue; }
    if (isGitPathspecGlob(argStr)) { knownPathCache.set(argStr, true); continue; }
    if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
      if (hasControlChar(argStr)) knownPathCache.set(argStr, false);
      else if (argStr.startsWith('-') || argStr.includes('\\')) knownPathCache.set(argStr, true);
      else if (!seenProbe.has(argStr)) { seenProbe.add(argStr); needRefProbe.push(argStr); }
    } else {
      knownPathCache.set(argStr, EXTENSIONLESS_REPO_DOC_RE.test(argStr));
    }
  }
  if (needRefProbe.length === 0) return;
  const probeCwd = getProbeCwd();
  if (probeCwd === undefined) {
    for (const c of needRefProbe) knownPathCache.set(c, false);
    return;
  }
  const batchable: string[] = [];
  for (const c of needRefProbe) {
    if (WHITESPACE_RE.test(c)) knownPathCache.set(c, true);
    else if (batchable.length < MAX_BATCH_PROBE) batchable.push(c);
    else knownPathCache.set(c, false);
  }
  if (batchable.length === 1) {
    const single = batchable[0];
    if (single !== undefined) knownPathCache.set(single, resolvesAsGitRef(single, probeCwd) === false);
  } else if (batchable.length >= 2) {
    const results = batchProbeGitRefs(batchable, probeCwd);
    if (results === null) { for (const c of batchable) knownPathCache.set(c, false); }
    else { for (const [argStr, isRef] of results) knownPathCache.set(argStr, !isRef); }
  }
}
