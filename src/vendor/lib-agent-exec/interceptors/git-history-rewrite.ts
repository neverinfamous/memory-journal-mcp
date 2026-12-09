// @ts-nocheck
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertToWindowsPath } from '../path-convert.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { findEcosystemScript, safeLstatSync } from '../utils.js';
import {
  DOTS_ONLY_RE,
  HISTORY_ANY_VALUE_FLAG_SET,
  HISTORY_VALUE_FLAG_SET,
  REL_DOTDOT_PATH_RE,
  isGitLogLineRangeFlag,
  processHistoryArgs,
} from './git-history-args.js';
import { parseRewritableGitStatus, rewriteGitStatus } from './git-status-rewrite.js';
import type { ExecutionContext } from './types.js';

const HISTORY_DIR = path.dirname(fileURLToPath(import.meta.url));

const HISTORY_RANGE_CMD_SET: ReadonlySet<string> = new Set(['diff', 'log', 'show', 'shortlog']);

const FALLBACK_HISTORY_CANDIDATES: readonly string[] = [
  path.resolve(HISTORY_DIR, '../../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../get-git-history-json.ts'),
];
let cachedFallbackHistoryPath: string | null | undefined;
const HISTORY_SCRIPT_CACHE = new Map<string, { value: string | null; expiresAt: number }>();

function isRegularNonSymlinkFile(candidate: string): boolean {
  const stat = safeLstatSync(candidate);
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile();
}

function isValidEnvScriptPath(rawPath: string | undefined): string | null {
  const candidate = rawPath?.trim();
  if (candidate === undefined || candidate.length === 0) return null;
  if (hasUnsafeWin32PathSyntax(candidate)) return null;
  if (!candidate.endsWith('.ts') && !candidate.endsWith('.js')) return null;
  return isRegularNonSymlinkFile(candidate) ? candidate : null;
}

const HISTORY_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/;
const IS_WIN32 = process.platform === 'win32';

function toHostDir(dir: string): string {
  return IS_WIN32 && HISTORY_MNT_PATH_RE.test(dir) ? convertToWindowsPath(dir) : dir;
}

function normalizeWinKey(p: string): string {
  return IS_WIN32 ? path.resolve(p).toLowerCase() : p;
}

export function resolveHistoryScript(targetCwd: string, rawCwd: string, cwd: string): string | null {
  const envOverride = isValidEnvScriptPath(process.env['AGENT_EXEC_GIT_HISTORY_SCRIPT']);
  if (envOverride !== null) return envOverride;
  const bypass = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  let cacheKey = '';
  const now = bypass ? 0 : Date.now();
  if (!bypass) {
    const targetKey = normalizeWinKey(targetCwd);
    const rawKey = rawCwd === targetCwd ? targetKey : normalizeWinKey(rawCwd);
    const cwdKey = cwd === targetCwd ? targetKey : (cwd === rawCwd ? rawKey : normalizeWinKey(cwd));
    cacheKey = `${targetKey}\0${rawKey}\0${cwdKey}`;
    const hit = HISTORY_SCRIPT_CACHE.get(cacheKey);
    if (hit !== undefined && hit.expiresAt > now) return hit.value;
  }
  let resolved: string | null = null;
  const checked = new Set<string>();
  for (const dir of [targetCwd, rawCwd, cwd]) {
    if (dir.length === 0 || hasUnsafeWin32PathSyntax(dir)) continue;
    const dirKey = normalizeWinKey(dir);
    if (checked.has(dirKey)) continue;
    checked.add(dirKey);
    if ((resolved = findEcosystemScript(dir, 'get-git-history-json.ts')) !== null) break;
  }
  if (resolved === null) {
    if (!bypass && cachedFallbackHistoryPath !== undefined) {
      resolved = cachedFallbackHistoryPath;
    } else {
      for (const candidate of FALLBACK_HISTORY_CANDIDATES) {
        if (isRegularNonSymlinkFile(candidate)) { resolved = candidate; break; }
      }
      if (!bypass) cachedFallbackHistoryPath = resolved;
    }
  }
  if (!bypass) {
    if (HISTORY_SCRIPT_CACHE.size >= 64) HISTORY_SCRIPT_CACHE.clear();
    HISTORY_SCRIPT_CACHE.set(cacheKey, { value: resolved, expiresAt: now + 2000 });
  }
  return resolved;
}

const SEMVER_TAG_RE = /^v?\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:[~^]\d*|@\{[^}]+\})*$/i;
const HEAD_REV_SUFFIX_RE = /^HEAD(?:[~^]\d*|@\{[^}]+\})*$/;
const REMOTE_OR_REF_PREFIX_RE = /^(?:origin|upstream|refs\/(?:heads|tags|remotes))\//i;
const EXTENSIONLESS_REPO_DOC_RE = /^(?:Dockerfile|Makefile|Containerfile|Procfile|LICENSE|README|AUTHORS|NOTICE|Brewfile|Vagrantfile|Gemfile)$/i;
const WIN_DRIVE_COLON_RE = /^[a-zA-Z]:[\\/]/;

function isGitDotDotRange(argStr: string): boolean {
  return argStr.includes('..') && !REL_DOTDOT_PATH_RE.test(argStr) && !DOTS_ONLY_RE.test(argStr);
}
function resolvesAsGitRef(argStr: string, probeCwd: string | undefined): boolean {
  if (argStr.startsWith('-') || argStr.includes('\\') || probeCwd === undefined) return false;
  try {
    return spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${argStr}^{commit}`], { cwd: probeCwd, windowsHide: true, timeout: 3000 }).status === 0;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git rev-parse probe warning: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function isKnownGitPath(argStr: string, targetCwd: string, cwd: string, getProbeCwd: () => string | undefined): boolean {
  if (HEAD_REV_SUFFIX_RE.test(argStr)) return false;
  if (!hasUnsafeWin32PathSyntax(argStr)) {
    try {
      const p1 = path.resolve(targetCwd, argStr);
      if (!hasUnsafeWin32PathSyntax(targetCwd) && !hasUnsafeWin32PathSyntax(p1) && fs.existsSync(p1)) return true;
      if (normalizeWinKey(cwd) !== normalizeWinKey(targetCwd) && !hasUnsafeWin32PathSyntax(cwd)) {
        const p2 = path.resolve(cwd, argStr);
        if ((IS_WIN32 ? p2.toLowerCase() !== p1.toLowerCase() : p2 !== p1) && !hasUnsafeWin32PathSyntax(p2) && fs.existsSync(p2)) return true;
      }
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
        console.error(`⚠️ git path probe warning: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr)) return false;
  if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
    const probeCwd = getProbeCwd();
    if (probeCwd === undefined) return false;
    return !resolvesAsGitRef(argStr, probeCwd);
  }
  if (EXTENSIONLESS_REPO_DOC_RE.test(argStr)) return true;
  return false;
}

const CUSTOM_TREE_FLAGS: ReadonlySet<string> = new Set(['--git-dir', '--work-tree', '--namespace', '--bare']);

function hasCustomGitTreeFlags(args: readonly string[], subIdx: number): boolean {
  const limit = subIdx === -1 ? args.length : subIdx;
  for (let i = 0; i < limit; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (CUSTOM_TREE_FLAGS.has(arg) || arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || arg.startsWith('--namespace=')) return true;
    if (GLOBAL_VALUE_FLAGS.has(arg)) i += 1;
  }
  return false;
}

const NATIVE_GIT_DIFF_FLAGS: ReadonlySet<string> = new Set(['--cached', '--staged', '--quiet', '--exit-code', '--name-only', '--name-status']);

function cwdDiffers(targetCwd: string, explicitCwd: string | undefined): boolean {
  if (explicitCwd !== undefined) return true;
  const a = path.resolve(targetCwd);
  const b = process.cwd();
  return process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b;
}

function syncGitCommandPayload(ctx: ExecutionContext): void {
  if (ctx.payload.type !== 'command') return;
  ctx.payload.command = ctx.cmdBasename;
  ctx.payload.args = ctx.args;
}

function seedHistoryArgs(ctx: ExecutionContext, scriptToInvoke: string, targetCwd: string, explicitCwd: string | undefined): void {
  ctx.cmdBasename = 'bun';
  ctx.args = [scriptToInvoke];
  if (cwdDiffers(targetCwd, explicitCwd)) ctx.args.push('--cwd', targetCwd);
  syncGitCommandPayload(ctx);
}

const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '-C', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix',
]);

function findGitSubcommandIndex(args: readonly string[], cmd: string): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (GLOBAL_VALUE_FLAGS.has(arg)) { i += 1; continue; }
    if (arg.startsWith('-')) continue;
    if (arg === cmd) return i;
  }
  return -1;
}

function batchProbeGitRefs(candidates: readonly string[], probeCwd: string | undefined): Map<string, boolean> {
  const results = new Map<string, boolean>();
  if (candidates.length === 0 || probeCwd === undefined) return results;
  const batchable = Array.from(new Set(candidates.filter((c) => !/\s/.test(c))));
  if (batchable.length < 2) return results;
  try {
    const res = spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'cat-file', '--batch-check=%(objecttype)'], {
      cwd: probeCwd, input: batchable.map((c) => `${c}^{commit}\n`).join(''), encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      for (const c of batchable) results.set(c, false);
      return results;
    }
    const lines = res.stdout.split(/\r?\n/);
    for (let i = 0; i < batchable.length; i++) {
      const argStr = batchable[i];
      if (argStr !== undefined) results.set(argStr, lines[i] === 'commit');
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git cat-file batch probe warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  return results;
}

function injectDiffPathSeparator(
  ctx: ExecutionContext, cmd: string, knownPath: (value: string) => boolean, subcmdIdx = -1,
  prewarmKnownPaths?: (candidates: readonly string[]) => void, preDdIdx = -1,
): void {
  if ((cmd !== 'diff' && cmd !== 'show') || preDdIdx !== -1 || ctx.args.includes('--')) return;
  const cmdIdx = subcmdIdx !== -1 ? subcmdIdx : ctx.args.indexOf(cmd);
  const startIdx = cmdIdx !== -1 ? cmdIdx + 1 : 0;
  const posItems: Array<{ idx: number; arg: string }> = [];
  for (let i = startIdx; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (HISTORY_VALUE_FLAG_SET.has(arg)) { i++; continue; }
    if (!arg.startsWith('-')) posItems.push({ idx: i, arg });
  }
  if (posItems.length < 2) return;
  const rightmost = posItems[posItems.length - 1];
  if (rightmost === undefined || (rightmost.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(rightmost.arg)) || !knownPath(rightmost.arg)) {
    return;
  }
  if (prewarmKnownPaths !== undefined && posItems.length >= 3) {
    const prewarmCandidates: string[] = [];
    for (let i = posItems.length - 2; i >= 0; i--) {
      const item = posItems[i];
      if (item === undefined || (item.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(item.arg))) break;
      if (HEAD_REV_SUFFIX_RE.test(item.arg) || SEMVER_TAG_RE.test(item.arg) || REMOTE_OR_REF_PREFIX_RE.test(item.arg) || isGitDotDotRange(item.arg)) break;
      prewarmCandidates.push(item.arg);
    }
    if (prewarmCandidates.length >= 2) prewarmKnownPaths(prewarmCandidates);
  }
  let firstTrailingPathPos = posItems.length - 1;
  while (firstTrailingPathPos > 0) {
    const item = posItems[firstTrailingPathPos - 1];
    if (item === undefined || (item.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(item.arg)) || !knownPath(item.arg)) break;
    firstTrailingPathPos--;
  }
  if (firstTrailingPathPos === 0) return;
  const insertAt = posItems[firstTrailingPathPos]?.idx;
  if (insertAt === undefined) return;
  for (let i = insertAt + 1; i < ctx.args.length; i++) {
    if (ctx.args[i]?.startsWith('-')) return;
  }
  ctx.args.splice(insertAt, 0, '--');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Auto-injecting '--' before file path in 'git ${cmd}' to prevent ambiguous argument error... (Frictionless Recovery)`);
}

interface PrewarmCandidateResult {
  leaveNative: boolean;
  candidates: string[];
  pathCount: number;
  rangeCount: number;
  sawDotDotRange: boolean;
  ddIdx: number;
}

function findGitDoubleDashIndex(args: readonly string[], startIdx: number): number {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i;
    if (a.startsWith('-') && HISTORY_ANY_VALUE_FLAG_SET.has(a)) i += 1;
  }
  return -1;
}

function collectPrewarmHistoryCandidates(cmd: string, args: readonly string[], subIdx: number): PrewarmCandidateResult {
  const startIdx = subIdx === -1 ? 0 : subIdx + 1;
  const checkDiffOrShow = cmd === 'show' || cmd === 'diff';
  const checkLogL = cmd === 'log' && subIdx !== -1;
  const candidates: string[] = [];
  let pathCount = 0;
  let rangeCount = 0;
  let sawDotDotRange = false;
  let ddIdx = -1;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      ddIdx = i;
      if (args.length - (ddIdx + 1) > 1) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
      break;
    }
    if (cmd === 'diff' && NATIVE_GIT_DIFF_FLAGS.has(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    if (checkLogL && isGitLogLineRangeFlag(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    if (arg.startsWith('-')) {
      if (HISTORY_ANY_VALUE_FLAG_SET.has(arg)) i += 1;
      continue;
    }
    if (checkDiffOrShow && arg.includes(':') && !WIN_DRIVE_COLON_RE.test(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    if (REL_DOTDOT_PATH_RE.test(arg) || DOTS_ONLY_RE.test(arg)) {
      pathCount += 1;
      if (subIdx !== -1 && pathCount >= 2) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    } else if (arg.includes('..')) {
      rangeCount += 1;
      sawDotDotRange = true;
      if (rangeCount >= 2) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    } else {
      candidates.push(arg);
    }
    const maxTotal = cmd === 'diff' && !sawDotDotRange ? 3 : 2;
    if (subIdx !== -1 && pathCount + rangeCount + candidates.length > maxTotal) {
      return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
    }
  }
  return { leaveNative: false, candidates, pathCount, rangeCount, sawDotDotRange, ddIdx };
}

function shouldLeaveNativeCollected(cmd: string, subcmdIdx: number, collected: PrewarmCandidateResult, knownPath: (arg: string) => boolean): boolean {
  let { pathCount, rangeCount } = collected;
  const { sawDotDotRange } = collected;
  for (const arg of collected.candidates) {
    if (knownPath(arg)) {
      pathCount += 1;
      if (subcmdIdx !== -1 && pathCount >= 2) return true;
    } else {
      rangeCount += 1;
      if (rangeCount >= 2 && (cmd !== 'diff' || sawDotDotRange || rangeCount >= 3)) return true;
    }
  }
  return false;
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

function isExistingDir(dir: string): boolean {
  if (dir.length === 0 || dir.includes('\0') || hasUnsafeWin32PathSyntax(dir)) return false;
  try {
    return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ git cwd probe warning (${dir}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

function prewarmGitPathCache(
  candidates: readonly string[],
  knownPathCache: Map<string, boolean>,
  targetCwd: string,
  cwd: string,
  getProbeCwd: () => string | undefined,
): void {
  const needRefProbe: string[] = [];
  const seenProbe = new Set<string>();
  for (const argStr of candidates) {
    if (knownPathCache.has(argStr)) continue;
    if (HEAD_REV_SUFFIX_RE.test(argStr)) { knownPathCache.set(argStr, false); continue; }
    if (!hasUnsafeWin32PathSyntax(argStr)) {
      const p1 = path.resolve(targetCwd, argStr);
      if (!hasUnsafeWin32PathSyntax(targetCwd) && !hasUnsafeWin32PathSyntax(p1) && safeGitPathExists(p1)) { knownPathCache.set(argStr, true); continue; }
      if (normalizeWinKey(cwd) !== normalizeWinKey(targetCwd) && !hasUnsafeWin32PathSyntax(cwd)) {
        const p2 = path.resolve(cwd, argStr);
        if ((IS_WIN32 ? p2.toLowerCase() !== p1.toLowerCase() : p2 !== p1) && !hasUnsafeWin32PathSyntax(p2) && safeGitPathExists(p2)) { knownPathCache.set(argStr, true); continue; }
      }
    }
    if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr) || isGitDotDotRange(argStr)) { knownPathCache.set(argStr, false); continue; }
    if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
      if (argStr.startsWith('-') || argStr.includes('\\')) knownPathCache.set(argStr, true);
      else if (!seenProbe.has(argStr)) { seenProbe.add(argStr); needRefProbe.push(argStr); }
    } else {
      knownPathCache.set(argStr, EXTENSIONLESS_REPO_DOC_RE.test(argStr));
    }
  }
  if (needRefProbe.length === 1) {
    const single = needRefProbe[0];
    const probeCwd = getProbeCwd();
    if (single !== undefined) knownPathCache.set(single, probeCwd !== undefined && !resolvesAsGitRef(single, probeCwd));
  } else if (needRefProbe.length >= 2) {
    for (const [argStr, isRef] of batchProbeGitRefs(needRefProbe, getProbeCwd())) knownPathCache.set(argStr, !isRef);
  }
}

export function rewriteGitInspection(
  ctx: ExecutionContext, args: string[], cmd: string, targetCwd: string, rawCwd: string, explicitCwd: string | undefined, preSubcmdIdx?: number,
): void {
  if (cmd === 'diff' && args.includes('--no-index')) return;
  const subcmdIdx = preSubcmdIdx !== undefined && preSubcmdIdx !== -1 ? preSubcmdIdx : findGitSubcommandIndex(args, cmd);
  if (hasCustomGitTreeFlags(args, subcmdIdx)) return;
  const cwd = ctx.payload.cwd || ctx.cwd || process.cwd();
  if (cmd === 'status') {
    if (ctx.payload.target === 'wsl2') return;
    const parsedStatus = parseRewritableGitStatus(args, subcmdIdx);
    if (!parsedStatus.rewritable) return;
    const scriptCandidate = resolveHistoryScript(targetCwd, rawCwd, cwd);
    if (scriptCandidate !== null) rewriteGitStatus(ctx, args, subcmdIdx, scriptCandidate, targetCwd, explicitCwd, cwdDiffers, syncGitCommandPayload, parsedStatus);
    return;
  }
  const isWsl2 = ctx.payload.target === 'wsl2';
  let ddIdx = -1;
  if (isWsl2) {
    if (cmd !== 'diff' && cmd !== 'show') return;
    ddIdx = findGitDoubleDashIndex(args, subcmdIdx === -1 ? 0 : subcmdIdx + 1);
    if (ddIdx !== -1) return;
  }
  let probeCwdChecked = false;
  let probeCwdVal: string | undefined;
  const getProbeCwd = (): string | undefined => {
    if (probeCwdChecked) return probeCwdVal;
    probeCwdChecked = true;
    const hostTarget = toHostDir(targetCwd);
    const hostCwd = toHostDir(cwd);
    return (probeCwdVal = isExistingDir(hostTarget) ? hostTarget : (isExistingDir(hostCwd) ? hostCwd : undefined));
  };
  let knownPathCache: Map<string, boolean> | undefined;
  const getCache = (): Map<string, boolean> => (knownPathCache ??= new Map<string, boolean>());
  const knownPath = (argStr: string): boolean => {
    const cache = getCache();
    let resolved = cache.get(argStr);
    if (resolved === undefined) { resolved = isKnownGitPath(argStr, targetCwd, cwd, getProbeCwd); cache.set(argStr, resolved); }
    return resolved;
  };
  const prewarmKnownPaths = (candidates: readonly string[]): void => prewarmGitPathCache(candidates, getCache(), targetCwd, cwd, getProbeCwd);
  let leaveNative = isWsl2;
  if (!leaveNative && HISTORY_RANGE_CMD_SET.has(cmd)) {
    const collected = collectPrewarmHistoryCandidates(cmd, args, subcmdIdx);
    ddIdx = collected.ddIdx;
    leaveNative = collected.leaveNative;
    if (!leaveNative) {
      if (collected.candidates.length >= 2) prewarmKnownPaths(collected.candidates);
      leaveNative = shouldLeaveNativeCollected(cmd, subcmdIdx, collected, knownPath);
    }
  }
  if (leaveNative) { injectDiffPathSeparator(ctx, cmd, knownPath, subcmdIdx, prewarmKnownPaths, ddIdx); return; }
  const scriptCandidate = resolveHistoryScript(targetCwd, rawCwd, cwd);
  if (scriptCandidate === null) { injectDiffPathSeparator(ctx, cmd, knownPath, subcmdIdx, prewarmKnownPaths, ddIdx); return; }
  if (process.platform === 'win32') ctx.payload.target = 'windows';
  seedHistoryArgs(ctx, scriptCandidate, targetCwd, explicitCwd);
  const startIdx = subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  const forwarded = processHistoryArgs(ctx, args, cmd, knownPath, startIdx);
  if (cmd === 'diff' && forwarded.rangeArg === undefined) ctx.args.push('--uncommitted');
  if (forwarded.rangeArg !== undefined) ctx.args.push('--range', forwarded.rangeArg);
  if (forwarded.pathArg !== undefined) {
    if (forwarded.pathArg.startsWith('-')) ctx.args.push(`--path=${forwarded.pathArg}`);
    else ctx.args.push('--path', forwarded.pathArg);
  }
  syncGitCommandPayload(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git ${cmd}' to '${scriptCandidate}' to prevent text dumps... (Frictionless Recovery)`);
}
