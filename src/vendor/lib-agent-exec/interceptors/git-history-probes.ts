// @ts-nocheck
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from '../path-convert.js';
import { buildEnvironment } from '../environment.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import { DOTS_ONLY_RE, REL_DOTDOT_PATH_RE, parseProxiedGitLogJsonRev } from './git-history-args.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';

export const HISTORY_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/;
export const IS_WIN32 = process.platform === 'win32';
export const WIN_DRIVE_COLON_RE = /^[a-zA-Z]:[\\/][^:]*$/;

const SEMVER_TAG_RE = /^v?\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:[~^]\d*|@\{[^}]+\})*$/i;
const HEAD_REV_SUFFIX_RE = /^HEAD(?:[~^]\d*|@\{[^}]+\})*$/;
const REMOTE_OR_REF_PREFIX_RE = /^(?:origin|upstream|refs\/(?:heads|tags|remotes))\//i;
const EXTENSIONLESS_REPO_DOC_RE = /^(?:Dockerfile|Makefile|Containerfile|Procfile|LICENSE|README|AUTHORS|NOTICE|Brewfile|Vagrantfile|Gemfile)$/i;
const FILE_EXT_PATH_RE = /(?:^|[\\/])[^\\/]+\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const WHITESPACE_RE = /\s/;
const HORIZONTAL_WS_SPLIT_RE = /[ \t]+/;
const LINE_SPLIT_RE = /\r?\n/;
const MAX_BATCH_PROBE = 256;
const MAX_SPLIT_GIT_PATHS = 64;

function hasControlChar(value: string, allowTab = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code < 32 && (!allowTab || code !== 9)) || code === 127) return true;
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
      console.error(`⚠️ git path probe warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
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
      console.error(`⚠️ git cwd probe warning (${sanitizeBannerToken(dir)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return false;
  }
}

// [BOUNDARY]: Probe git refs with -c core.fsmonitor=false and --end-of-options; return null fail-closed on probe errors so callers require strict false before treating args as paths.
function resolvesAsGitRef(argStr: string, probeCwd: string | undefined, payloadEnv?: Record<string, string | undefined>): boolean | null {
  if (argStr.startsWith('-') || argStr.includes('\\') || probeCwd === undefined) return false;
  if (hasControlChar(argStr)) return null;
  if (WHITESPACE_RE.test(argStr)) return false;
  try {
    const res = spawnSync(
      'git',
      ['--no-pager', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${argStr}^{commit}`],
      { cwd: probeCwd, env: buildEnvironment(payloadEnv), windowsHide: true, timeout: 3000 },
    );
    if (res.error !== undefined || res.status === null) return null;
    return res.status === 0;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git rev-parse probe warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return null;
  }
}

function batchProbeGitRefs(batchable: readonly string[], probeCwd: string, payloadEnv?: Record<string, string | undefined>): Map<string, boolean> | null {
  const results = new Map<string, boolean>();
  if (batchable.length < 2 || batchable.length > MAX_BATCH_PROBE) return null;
  try {
    const res = spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'cat-file', '--batch-check=%(objecttype)'], {
      cwd: probeCwd, env: buildEnvironment(payloadEnv), input: batchable.map((c) => `${c}^{commit}\n`).join(''), encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    if (res.error !== undefined || res.status === null) return null;
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      return null;
    }
    const lines = res.stdout.split(LINE_SPLIT_RE);
    if (lines.length < batchable.length) return null;
    for (let i = 0; i < batchable.length; i++) {
      const argStr = batchable[i];
      if (argStr !== undefined) results.set(argStr, lines[i] === 'commit');
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git cat-file batch probe warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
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
  argStr: string, hostTargetCwd: string, targetSafe: boolean, fallbackCwd: string | undefined, getProbeCwd: () => string | undefined, existingCache?: Map<string, boolean>, payloadEnv?: Record<string, string | undefined>,
): boolean {
  if (HEAD_REV_SUFFIX_RE.test(argStr)) return false;
  if (isExistingGitPath(argStr, hostTargetCwd, targetSafe, fallbackCwd, existingCache)) return true;
  if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr)) return false;
  if (isGitPathspecGlob(argStr)) return true;
  if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
    const probeCwd = getProbeCwd();
    if (probeCwd === undefined) return false;
    return resolvesAsGitRef(argStr, probeCwd, payloadEnv) === false;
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
  payloadEnv?: Record<string, string | undefined>,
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
      else if (argStr.startsWith('-') || argStr.includes('\\')) knownPathCache.set(argStr, getProbeCwd() !== undefined);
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
    if (single !== undefined) knownPathCache.set(single, resolvesAsGitRef(single, probeCwd, payloadEnv) === false);
  } else if (batchable.length >= 2) {
    const results = batchProbeGitRefs(batchable, probeCwd, payloadEnv);
    if (results === null) { for (const c of batchable) knownPathCache.set(c, false); }
    else { for (const [argStr, isRef] of results) knownPathCache.set(argStr, !isRef); }
  }
}

export function healProxiedGitLogJsonArgs(
  ctx: ExecutionContext,
  args: string[],
  subcmdIdx: number,
  cmd: string,
  syncGitCommandPayload: (ctx: ExecutionContext) => void,
  isSeparateValFlag: (arg: string, cmd: string) => boolean,
): void {
  const startIdx = subcmdIdx === -1 ? 0 : subcmdIdx + 1;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg.startsWith('-')) {
      if (isSeparateValFlag(arg, cmd)) i += 1;
      continue;
    }
    const parsed = parseProxiedGitLogJsonRev(arg);
    if (parsed.kind === 'none') continue;
    if (parsed.kind === 'sha') {
      args[i] = parsed.sha;
      syncGitCommandPayload(ctx);
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Extracted commit SHA '${parsed.sha}' from proxied 'git log' JSON output in 'git ${sanitizeBannerToken(cmd)}' (use 'git rev-parse HEAD' for bare SHAs)... (Frictionless Recovery)${ANSI_RESET}`);
      continue;
    }
    const countLabel = parsed.commitCount === null ? 'truncated/oversized' : `${String(parsed.commitCount)}-commit`;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Blocked proxied 'git log' JSON (${countLabel}) passed as a revision to 'git ${sanitizeBannerToken(cmd)}'. Use 'git rev-parse HEAD' (or pass a bare commit SHA) instead of interpolating 'git log'.${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
}

function trySplitJoinedGitPathArg(arg: string, existingPath: (value: string) => boolean): string[] | null {
  if (!arg.includes(' ') && !arg.includes('\t')) return null;
  if (hasControlChar(arg, true)) return null;
  const trimmed = arg.trim();
  if (trimmed.length === 0) return null;
  const parts = trimmed.split(HORIZONTAL_WS_SPLIT_RE, MAX_SPLIT_GIT_PATHS + 1);
  if (parts.length < 2 || parts.length > MAX_SPLIT_GIT_PATHS) return null;
  for (const part of parts) {
    if (
      part.length === 0 ||
      part.startsWith('-') ||
      (part.includes(':') && !WIN_DRIVE_COLON_RE.test(part)) ||
      isGitDotDotRange(part) ||
      hasUnsafeWin32PathSyntax(part)
    ) {
      return null;
    }
  }
  if (existingPath(arg)) return null;
  for (const part of parts) {
    if (!existingPath(part)) return null;
  }
  return parts;
}

/**
 * [INTENT]: Split a single whitespace-joined multi-path operand (e.g. `"src package.json pnpm-lock.yaml"`)
 * in `git log`/`git diff`/`git show` into individual path arguments when 100% of tokens exist on disk
 * in the resolved target repository, preserving literal filenames containing spaces.
 */
export function healJoinedGitPathArgs(
  ctx: ExecutionContext,
  args: string[],
  subcmdIdx: number,
  cmd: string,
  existingPath: (value: string) => boolean,
  syncGitCommandPayload: (ctx: ExecutionContext) => void,
  isSeparateValFlag: (arg: string, cmd: string) => boolean,
): boolean {
  const startIdx = subcmdIdx === -1 ? 0 : subcmdIdx + 1;
  let afterDoubleDash = false;
  let healed = false;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (isSeparateValFlag(arg, cmd)) i += 1;
      continue;
    }
    const parts = trySplitJoinedGitPathArg(arg, existingPath);
    if (parts === null) continue;
    args.splice(i, 1, ...parts);
    i += parts.length - 1;
    healed = true;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected ${String(parts.length)} space-separated paths in a single 'git ${sanitizeBannerToken(cmd)}' argument. Splitting into individual path arguments... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (healed) syncGitCommandPayload(ctx);
  return healed;
}

export function createHistoryPathProbes(targetCwd: string, cwd: string, isWsl2: boolean, explicitCwd: string | undefined, payloadEnv?: Record<string, string | undefined>): {
  knownPath: (argStr: string) => boolean;
  existingPath: (argStr: string) => boolean;
  prewarmKnownPaths: (candidates: readonly string[]) => void;
} {
  let cachedEnvInitialized = false;
  let hostTargetCwd = '';
  let hostCwd = '';
  let targetSafe = false;
  let allowCwdFallback = false;
  let fallbackCwd: string | undefined;
  const ensureHostEnv = (): void => {
    if (cachedEnvInitialized) return;
    cachedEnvInitialized = true;
    hostTargetCwd = toHostDir(targetCwd);
    hostCwd = toHostDir(cwd);
    targetSafe = !hasUnsafeWin32PathSyntax(hostTargetCwd);
    allowCwdFallback = !isWsl2 && explicitCwd === undefined;
    fallbackCwd = allowCwdFallback && normalizeWinKey(hostCwd) !== normalizeWinKey(hostTargetCwd) && !hasUnsafeWin32PathSyntax(hostCwd) ? hostCwd : undefined;
  };
  let probeCwdChecked = false;
  let probeCwdVal: string | undefined;
  const getProbeCwd = (): string | undefined => {
    if (probeCwdChecked) return probeCwdVal;
    probeCwdChecked = true;
    ensureHostEnv();
    return (probeCwdVal = isExistingDir(hostTargetCwd) ? hostTargetCwd : (allowCwdFallback && isExistingDir(hostCwd) ? hostCwd : undefined));
  };
  let knownPathCache: Map<string, boolean> | undefined;
  let existingPathCache: Map<string, boolean> | undefined;
  const getCache = (): Map<string, boolean> => (knownPathCache ??= new Map<string, boolean>());
  const getExistingCache = (): Map<string, boolean> => (existingPathCache ??= new Map<string, boolean>());
  const knownPath = (argStr: string): boolean => {
    const cache = getCache();
    let resolved = cache.get(argStr);
    if (resolved === undefined) { ensureHostEnv(); resolved = isKnownGitPath(argStr, hostTargetCwd, targetSafe, fallbackCwd, getProbeCwd, getExistingCache(), payloadEnv); cache.set(argStr, resolved); }
    return resolved;
  };
  const existingPath = (argStr: string): boolean => { ensureHostEnv(); return isExistingGitPath(argStr, hostTargetCwd, targetSafe, fallbackCwd, getExistingCache()); };
  const prewarmKnownPaths = (candidates: readonly string[]): void => {
    if (knownPathCache !== undefined && candidates.every((c) => knownPathCache?.has(c) === true)) return;
    ensureHostEnv();
    prewarmGitPathCache(candidates, getCache(), hostTargetCwd, targetSafe, fallbackCwd, getProbeCwd, getExistingCache(), payloadEnv);
  };
  return { knownPath, existingPath, prewarmKnownPaths };
}
