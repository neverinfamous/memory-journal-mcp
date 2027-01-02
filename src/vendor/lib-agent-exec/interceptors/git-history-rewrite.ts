// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { findEcosystemScript, safeLstatSync } from '../utils.js';
import {
  DOTS_ONLY_RE,
  HISTORY_ANY_VALUE_FLAG_SET,
  REL_DOTDOT_PATH_RE,
  isClusteredGitShortValueFlag,
  isGitLogLineRangeFlag,
  isSeparateGitLogLineRangeFlag,
  processHistoryArgs,
} from './git-history-args.js';
import {
  HISTORY_MNT_PATH_RE,
  IS_WIN32,
  WIN_DRIVE_COLON_RE,
  createHistoryPathProbes,
  healJoinedGitPathArgs,
  healProxiedGitLogJsonArgs,
  isNonPathSeparatorArg,
  isUnambiguousMissingGitPath,
  normalizeWinKey,
} from './git-history-probes.js';
import { parseRewritableGitStatus, rewriteGitStatus } from './git-status-rewrite.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const HISTORY_DIR = path.dirname(fileURLToPath(import.meta.url));

const HISTORY_RANGE_CMD_SET: ReadonlySet<string> = new Set(['diff', 'log', 'show', 'shortlog']);
const PATH_SEP_CMD_SET: ReadonlySet<string> = new Set(['diff', 'show', 'log']);

const FALLBACK_HISTORY_DIST_CANDIDATES: readonly string[] = [
  path.resolve(HISTORY_DIR, '../../../lib-git-history/dist/get-git-history-json.js'),
  path.resolve(HISTORY_DIR, '../../lib-git-history/dist/get-git-history-json.js'),
  path.resolve(HISTORY_DIR, '../../get-git-history-json.js'),
];
const FALLBACK_HISTORY_SRC_CANDIDATES: readonly string[] = [
  path.resolve(HISTORY_DIR, '../../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../get-git-history-json.ts'),
];
let cachedFallbackHistoryPath: { useSource: boolean; value: string | null; expiresAt: number } | undefined;
const HISTORY_SCRIPT_CACHE = new Map<string, { value: string | null; expiresAt: number }>();

function isGitHistoryUseSource(): boolean {
  const raw = process.env['GIT_HISTORY_USE_SOURCE']?.trim();
  return raw !== undefined && raw.length > 0 && raw !== '0';
}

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

export function resolveHistoryScript(targetCwd: string, rawCwd: string, cwd: string): string | null {
  const rawOverride = process.env['AGENT_EXEC_GIT_HISTORY_SCRIPT']?.trim() ?? '';
  const useSource = isGitHistoryUseSource();
  const bypass = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  let cacheKey = '';
  const now = bypass ? 0 : Date.now();
  if (!bypass) {
    const targetKey = normalizeWinKey(targetCwd);
    const rawKey = rawCwd === targetCwd ? targetKey : normalizeWinKey(rawCwd);
    const cwdKey = cwd === targetCwd ? targetKey : (cwd === rawCwd ? rawKey : normalizeWinKey(cwd));
    cacheKey = `${targetKey}\0${rawKey}\0${cwdKey}\0${rawOverride}\0${useSource ? '1' : '0'}`;
    const hit = HISTORY_SCRIPT_CACHE.get(cacheKey);
    if (hit !== undefined && hit.expiresAt > now) return hit.value;
  }
  const envOverride = rawOverride.length > 0 ? isValidEnvScriptPath(rawOverride) : null;
  if (envOverride !== null) {
    if (!bypass) {
      if (HISTORY_SCRIPT_CACHE.size >= 64) HISTORY_SCRIPT_CACHE.clear();
      HISTORY_SCRIPT_CACHE.set(cacheKey, { value: envOverride, expiresAt: now + 2000 });
    }
    return envOverride;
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
    if (!bypass && cachedFallbackHistoryPath !== undefined && cachedFallbackHistoryPath.useSource === useSource && cachedFallbackHistoryPath.expiresAt > now) {
      resolved = cachedFallbackHistoryPath.value;
    } else {
      const candidates = useSource ? FALLBACK_HISTORY_SRC_CANDIDATES : [...FALLBACK_HISTORY_DIST_CANDIDATES, ...FALLBACK_HISTORY_SRC_CANDIDATES];
      for (const candidate of candidates) {
        if (isRegularNonSymlinkFile(candidate)) { resolved = candidate; break; }
      }
      if (!bypass) cachedFallbackHistoryPath = { useSource, value: resolved, expiresAt: now + 2000 };
    }
  }
  if (!bypass) {
    if (HISTORY_SCRIPT_CACHE.size >= 64) HISTORY_SCRIPT_CACHE.clear();
    HISTORY_SCRIPT_CACHE.set(cacheKey, { value: resolved, expiresAt: now + 2000 });
  }
  return resolved;
}

const MAX_PREWARM_WINDOW = 16;

function isSeparateValueFlag(arg: string, cmd: string): boolean {
  const mode = (cmd === 'log' || cmd === 'shortlog') ? 'log' : ((cmd === 'diff' || cmd === 'show') ? 'diff' : 'blame');
  return HISTORY_ANY_VALUE_FLAG_SET.has(arg)
    || (cmd === 'log' && isSeparateGitLogLineRangeFlag(arg))
    || isClusteredGitShortValueFlag(arg, mode);
}

const CUSTOM_TREE_FLAGS: ReadonlySet<string> = new Set(['--git-dir', '--work-tree', '--namespace', '--bare']);

function isWorktreeConfigOverride(val: string): boolean {
  const eq = val.indexOf('=');
  return eq > 0 && val.slice(0, eq).trim().toLowerCase() === 'core.worktree';
}

function hasCustomGitTreeFlags(args: readonly string[], subIdx: number): boolean {
  const limit = subIdx === -1 ? args.length : subIdx;
  for (let i = 0; i < limit; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (CUSTOM_TREE_FLAGS.has(arg) || arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || arg.startsWith('--namespace=')) return true;
    const next = args[i + 1];
    if (arg === '-c' && next !== undefined && isWorktreeConfigOverride(next)) return true;
    if (arg.startsWith('-c') && arg.length > 2 && isWorktreeConfigOverride(arg.slice(2))) return true;
    if (arg === '--config-env' && next !== undefined && isWorktreeConfigOverride(next)) return true;
    if (arg.startsWith('--config-env=') && isWorktreeConfigOverride(arg.slice(13))) return true;
    if (GLOBAL_VALUE_FLAGS.has(arg)) i += 1;
  }
  return false;
}

const NATIVE_GIT_DIFF_FLAGS: ReadonlySet<string> = new Set([
  '--cached', '--staged', '--quiet', '--exit-code', '--name-only', '--name-status',
  // [INVARIANT]: Flags that change exit-code or output format cannot be expressed by the history-JSON rewrite.
  '--check', '--raw', '--summary', '--word-diff', '--ignore-all-space', '--ignore-space-change', '--ignore-space-at-eol', '--ignore-blank-lines', '-w', '-b',
]);
// [INVARIANT]: get-git-history-json.ts defaults to --no-merges and has no merges-only or parent-count filter;
// rewriting `git log --merges` or parent-count flags would silently invert the query semantics.
const NATIVE_GIT_LOG_FLAGS: ReadonlySet<string> = new Set(['--merges', '--min-parents', '--max-parents', '--no-min-parents', '--no-max-parents']);

function isNativeGitLogFlag(arg: string): boolean {
  return NATIVE_GIT_LOG_FLAGS.has(arg) || arg.startsWith('--min-parents=') || arg.startsWith('--max-parents=');
}
const DIFF_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['S', 'G', 'O', 'U', 'l', 'X', 'M', 'C', 'B', 'D']);

function hasNativeDiffShortCluster(arg: string): boolean {
  if (arg.length <= 2 || !arg.startsWith('-') || arg.startsWith('--')) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg.charAt(i);
    if (ch === 'w' || ch === 'b') return true;
    if (DIFF_SHORT_VALUE_CHARS.has(ch) || !/[A-Za-z]/.test(ch)) return false;
  }
  return false;
}

function isNativeGitDiffFlag(arg: string): boolean {
  return (
    NATIVE_GIT_DIFF_FLAGS.has(arg) ||
    arg.startsWith('--word-diff=') ||
    arg === '--word-diff-regex' ||
    arg.startsWith('--word-diff-regex=') ||
    hasNativeDiffShortCluster(arg)
  );
}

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
  '-c', '-C', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix',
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

function prewarmBackwardWindow(
  posItems: readonly { idx: number; arg: string }[], endPos: number, prewarmKnownPaths: (candidates: readonly string[]) => void,
): void {
  const batch: string[] = [];
  for (let i = endPos; i >= 0 && batch.length < MAX_PREWARM_WINDOW; i--) {
    const item = posItems[i];
    if (item === undefined || isNonPathSeparatorArg(item.arg)) break;
    batch.push(item.arg);
  }
  if (batch.length >= 2) prewarmKnownPaths(batch);
}

function injectDiffPathSeparator(
  ctx: ExecutionContext, cmd: string, knownPath: (value: string) => boolean,
  existingPath: (value: string) => boolean, subcmdIdx = -1,
  prewarmKnownPaths?: (candidates: readonly string[]) => void, preDdIdx = -1,
): void {
  if (!PATH_SEP_CMD_SET.has(cmd) || preDdIdx !== -1) return;
  const cmdIdx = subcmdIdx !== -1 ? subcmdIdx : ctx.args.indexOf(cmd);
  const startIdx = cmdIdx !== -1 ? cmdIdx + 1 : 0;
  const posItems: Array<{ idx: number; arg: string }> = [];
  let lastFlagIdx = -1;
  for (let i = startIdx; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (arg === '--') return;
    if (!arg.startsWith('-')) { posItems.push({ idx: i, arg }); continue; }
    lastFlagIdx = i;
    if (isSeparateValueFlag(arg, cmd)) i++;
  }
  if (posItems.length === 0) return;
  const rightmost = posItems[posItems.length - 1];
  if (rightmost === undefined || lastFlagIdx > rightmost.idx || (rightmost.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(rightmost.arg))) {
    return;
  }
  if (prewarmKnownPaths !== undefined && posItems.length >= 2) prewarmBackwardWindow(posItems, posItems.length - 1, prewarmKnownPaths);
  if (!knownPath(rightmost.arg)) return;
  let firstTrailingPathPos = posItems.length - 1;
  let prewarmedFloor = Math.max(0, posItems.length - MAX_PREWARM_WINDOW);
  while (firstTrailingPathPos > 0) {
    const prevPos = firstTrailingPathPos - 1;
    const item = posItems[prevPos];
    if (item === undefined || (item.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(item.arg))) break;
    if (prewarmKnownPaths !== undefined && prevPos < prewarmedFloor) {
      prewarmBackwardWindow(posItems, prevPos, prewarmKnownPaths);
      prewarmedFloor = Math.max(0, prevPos - MAX_PREWARM_WINDOW + 1);
    }
    if (!knownPath(item.arg)) break;
    firstTrailingPathPos--;
  }
  const insertAt = posItems[firstTrailingPathPos]?.idx;
  if (insertAt === undefined || lastFlagIdx > insertAt) return;
  if (firstTrailingPathPos === 0) {
    if (cmd === 'show') return;
    // [INVARIANT]: Even without a preceding revision, `git log`/`git diff` fail with
    // `fatal: ambiguous argument` on deleted/moved paths absent from the working tree unless `--` precedes them.
    // Require positive path evidence so bare slash-separated branch typos (e.g. `feat/typo`) still fail loudly.
    let hasMissingWorktreePath = false;
    let hasPositivePathEvidence = false;
    for (const item of posItems) {
      if (existingPath(item.arg)) {
        hasPositivePathEvidence = true;
      } else {
        hasMissingWorktreePath = true;
        if (isUnambiguousMissingGitPath(item.arg)) hasPositivePathEvidence = true;
      }
      if (hasMissingWorktreePath && hasPositivePathEvidence) break;
    }
    if (!hasMissingWorktreePath || !hasPositivePathEvidence) return;
  }
  ctx.args.splice(insertAt, 0, '--');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '--' before file path in 'git ${sanitizeBannerToken(cmd)}' to prevent ambiguous argument error... (Frictionless Recovery)${ANSI_RESET}`);
}

interface PrewarmCandidateResult {
  leaveNative: boolean;
  candidates: string[];
  pathCount: number;
  rangeCount: number;
  sawDotDotRange: boolean;
  ddIdx: number;
}

function findGitDoubleDashIndex(args: readonly string[], startIdx: number, cmd: string): number {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i;
    if (a.startsWith('-') && isSeparateValueFlag(a, cmd)) i += 1;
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
    if (arg.startsWith('-')) {
      if (cmd === 'diff' && isNativeGitDiffFlag(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
      if ((cmd === 'log' || cmd === 'shortlog') && isNativeGitLogFlag(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
      if (checkLogL && isGitLogLineRangeFlag(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange, ddIdx };
      if (isSeparateValueFlag(arg, cmd)) i += 1;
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
  if (cmd === 'diff' && rangeCount === 1 && !sawDotDotRange) return true;
  return false;
}

// [BOUNDARY]: Passes through `--no-index`, custom tree flags, WSL2 status, and non-rewritable options; may set `target='windows'`.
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
  if (PATH_SEP_CMD_SET.has(cmd)) healProxiedGitLogJsonArgs(ctx, args, subcmdIdx, cmd, syncGitCommandPayload, isSeparateValueFlag);
  const isWsl2 = ctx.payload.target === 'wsl2';
  let ddIdx = -1;
  if (isWsl2) {
    if (!PATH_SEP_CMD_SET.has(cmd) || (IS_WIN32 && ((targetCwd.startsWith('/') && !HISTORY_MNT_PATH_RE.test(targetCwd)) || targetCwd === '~' || targetCwd.startsWith('~/')))) return;
    ddIdx = findGitDoubleDashIndex(args, subcmdIdx === -1 ? 0 : subcmdIdx + 1, cmd);
    if (ddIdx !== -1) {
      let hasWsAfterDd = false;
      for (let i = ddIdx + 1; i < args.length; i++) {
        const a = args[i];
        if (a !== undefined && (a.includes(' ') || a.includes('\t'))) { hasWsAfterDd = true; break; }
      }
      if (!hasWsAfterDd) return;
    }
  }
  const { knownPath, existingPath, prewarmKnownPaths } = createHistoryPathProbes(targetCwd, cwd, isWsl2, explicitCwd, ctx.payload.env);
  if (PATH_SEP_CMD_SET.has(cmd)) {
    healJoinedGitPathArgs(ctx, args, subcmdIdx, cmd, existingPath, syncGitCommandPayload, isSeparateValueFlag);
  }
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
  if (leaveNative) { injectDiffPathSeparator(ctx, cmd, knownPath, existingPath, subcmdIdx, prewarmKnownPaths, ddIdx); return; }
  const scriptCandidate = resolveHistoryScript(targetCwd, rawCwd, cwd);
  if (scriptCandidate === null) { injectDiffPathSeparator(ctx, cmd, knownPath, existingPath, subcmdIdx, prewarmKnownPaths, ddIdx); return; }
  if (process.platform === 'win32') ctx.payload.target = 'windows';
  seedHistoryArgs(ctx, scriptCandidate, targetCwd, explicitCwd);
  const startIdx = subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  const forwarded = processHistoryArgs(ctx, args, cmd, knownPath, startIdx, ddIdx !== -1);
  if (cmd === 'diff' && forwarded.rangeArg === undefined) ctx.args.push('--uncommitted');
  if (forwarded.rangeArg !== undefined) ctx.args.push('--range', forwarded.rangeArg);
  if (forwarded.pathArg !== undefined) {
    if (forwarded.pathArg.startsWith('-')) ctx.args.push(`--path=${forwarded.pathArg}`);
    else ctx.args.push('--path', forwarded.pathArg);
  }
  syncGitCommandPayload(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git ${sanitizeBannerToken(cmd)}' to '${sanitizeBannerToken(scriptCandidate)}' to prevent text dumps... (Frictionless Recovery)${ANSI_RESET}`);
}
