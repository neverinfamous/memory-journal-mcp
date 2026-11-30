// @ts-nocheck
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findEcosystemScript } from '../utils.js';
import { parseRewritableGitStatus, rewriteGitStatus } from './git-status-rewrite.js';
import type { ExecutionContext } from './types.js';

const HISTORY_DIR = path.dirname(fileURLToPath(import.meta.url));

interface FlagRule { names: readonly string[]; dest: string; equalsPrefix?: string; attachedPrefix?: string; }
const PAIRED_FLAGS: readonly FlagRule[] = [
  { names: ['-S'], dest: '--pickaxe', attachedPrefix: '-S' }, { names: ['-G'], dest: '--patch-search', attachedPrefix: '-G' },
  { names: ['--grep'], dest: '--grep', equalsPrefix: '--grep=' }, { names: ['--author'], dest: '--author', equalsPrefix: '--author=' },
  { names: ['--since'], dest: '--since', equalsPrefix: '--since=' }, { names: ['--after'], dest: '--since', equalsPrefix: '--after=' },
  { names: ['--until'], dest: '--until', equalsPrefix: '--until=' }, { names: ['--before'], dest: '--until', equalsPrefix: '--before=' },
  { names: ['--diff-filter'], dest: '--diff-filter', equalsPrefix: '--diff-filter=' },
  { names: ['-U', '--diff-context'], dest: '--diff-context', equalsPrefix: '--diff-context=', attachedPrefix: '-U' },
];
const VALUE_FLAG_SET: ReadonlySet<string> = new Set(['-n', '--max-count', '--skip', '--author', '--committer', '--grep', '--since', '--after', '--until', '--before', '-S', '--pickaxe', '-G', '--patch-search', '-L', '--format', '--pretty', '-U', '--diff-context', '--diff-filter']);
const PAIRED_FLAG_NAME_SET: ReadonlySet<string> = new Set(PAIRED_FLAGS.flatMap(rule => rule.names));
const ANY_VALUE_FLAG_SET: ReadonlySet<string> = new Set([...VALUE_FLAG_SET, ...PAIRED_FLAG_NAME_SET]);
const HISTORY_RANGE_CMD_SET: ReadonlySet<string> = new Set(['diff', 'log', 'show', 'shortlog']);

const FALLBACK_HISTORY_CANDIDATES: readonly string[] = [
  path.resolve(HISTORY_DIR, '../../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../lib-git-history/bin/get-git-history-json.ts'),
  path.resolve(HISTORY_DIR, '../../get-git-history-json.ts'),
];
let cachedFallbackHistoryPath: string | null | undefined;
const HISTORY_SCRIPT_CACHE = new Map<string, { value: string | null; expiresAt: number }>();

function isValidEnvScriptPath(rawPath: string | undefined): string | null {
  const candidate = rawPath?.trim();
  if (candidate === undefined || candidate.length === 0) return null;
  if (!candidate.endsWith('.ts') && !candidate.endsWith('.js')) return null;
  const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isSymbolicLink() && stat.isFile() ? candidate : null;
}

export function resolveHistoryScript(targetCwd: string, rawCwd: string, cwd: string): string | null {
  const envOverride = isValidEnvScriptPath(process.env['AGENT_EXEC_GIT_HISTORY_SCRIPT']);
  if (envOverride !== null) return envOverride;
  const bypass = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const cacheKey = `${targetCwd}\0${rawCwd}\0${cwd}`;
  const now = bypass ? 0 : Date.now();
  const hit = !bypass ? HISTORY_SCRIPT_CACHE.get(cacheKey) : undefined;
  if (hit !== undefined && hit.expiresAt > now) return hit.value;
  let resolved: string | null = null;
  const checked = new Set<string>();
  for (const dir of [targetCwd, rawCwd, cwd]) {
    if (checked.has(dir)) continue;
    checked.add(dir);
    if ((resolved = findEcosystemScript(dir, 'get-git-history-json.ts')) !== null) break;
  }
  if (resolved === null) {
    if (!bypass && cachedFallbackHistoryPath !== undefined) {
      resolved = cachedFallbackHistoryPath;
    } else {
      for (const candidate of FALLBACK_HISTORY_CANDIDATES) {
        if (fs.existsSync(candidate)) { resolved = candidate; break; }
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
const GIT_DIGITS_RE = /^\d+$/;
const GIT_N_ATTACHED_RE = /^-n(\d+)$/;
const GIT_MAX_COUNT_EQ_RE = /^--max-count=(\d+)$/;
const GIT_SHORT_COUNT_RE = /^-(\d+)$/;
const WIN_DRIVE_COLON_RE = /^[a-zA-Z]:[\\/]/;
const REL_DOTDOT_PATH_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const DOTS_ONLY_RE = /^\.\.?$/;
function resolvesAsGitRef(argStr: string, probeCwd: string | undefined): boolean {
  if (argStr.startsWith('-') || argStr.includes('\\') || probeCwd === undefined) return false;
  try {
    return spawnSync('git', ['rev-parse', '--verify', '--quiet', `${argStr}^{commit}`], { cwd: probeCwd, windowsHide: true, timeout: 3000 }).status === 0;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git rev-parse probe warning: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function isKnownGitPath(argStr: string, targetCwd: string, cwd: string, getProbeCwd: () => string | undefined): boolean {
  if (HEAD_REV_SUFFIX_RE.test(argStr)) return false;
  try {
    const p1 = path.resolve(targetCwd, argStr);
    if (fs.existsSync(p1)) return true;
    const p2 = path.resolve(cwd, argStr);
    if (p2 !== p1 && fs.existsSync(p2)) return true;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ git path probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr)) return false;
  if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
    return !resolvesAsGitRef(argStr, getProbeCwd());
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

function seedHistoryArgs(ctx: ExecutionContext, cmd: string, scriptToInvoke: string, targetCwd: string, explicitCwd: string | undefined): void {
  ctx.cmdBasename = 'bun';
  ctx.args = [scriptToInvoke];
  if (cwdDiffers(targetCwd, explicitCwd)) ctx.args.push('--cwd', targetCwd);
  if (cmd === 'show') ctx.args.push('--stats');
  if (cmd === 'diff') ctx.args.push('--stats', '--include-patch');
  syncGitCommandPayload(ctx);
}

const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);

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

function parseAttachedHistoryLimit(arg: string): string | undefined {
  if (arg.length < 2) return undefined;
  const c1 = arg.charCodeAt(1);
  if (c1 === 110) return GIT_N_ATTACHED_RE.exec(arg)?.[1];
  if (c1 >= 48 && c1 <= 57) return GIT_SHORT_COUNT_RE.exec(arg)?.[1];
  if (arg.startsWith('--max-count=')) return GIT_MAX_COUNT_EQ_RE.exec(arg)?.[1];
  return undefined;
}

function processHistoryArgs(
  ctx: ExecutionContext, args: string[], cmd: string, knownPath: (value: string) => boolean, startIdx: number,
): { rangeArg?: string; pathArg?: string } {
  let limit = cmd === 'show' ? '1' : '10';
  let hasExplicitLimit = false;
  let sawPatchFlag = ctx.args.includes('--include-patch');
  const forwardedFlags: string[] = [];
  let rangeArg: string | undefined;
  let pathArg: string | undefined;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      const remaining = args.slice(i + 1).filter((item) => item !== '--');
      if (remaining.length > 0) pathArg = remaining.join(' ');
      break;
    }
    if (arg.startsWith('-')) {
      if (arg === '-n' || arg === '--max-count') {
        const next = args[i + 1];
        if (next !== undefined && GIT_DIGITS_RE.test(next)) { limit = next; hasExplicitLimit = true; }
        i += 1;
        continue;
      }
      if (arg === '-p' || arg === '--patch') { sawPatchFlag = true; continue; }
      const consumed = consumePairedFlag(args, i, forwardedFlags);
      if (consumed !== undefined) { i = consumed; continue; }
      if (arg === '--first-parent' || arg === '--all' || arg === '--reverse') { forwardedFlags.push(arg); continue; }
      if (VALUE_FLAG_SET.has(arg)) { i += 1; continue; }
      const attached = parseAttachedHistoryLimit(arg);
      if (attached !== undefined) { limit = attached; hasExplicitLimit = true; }
      continue;
    }
    const kind = classifyPositional(arg, knownPath);
    if (kind === 'range') {
      if (rangeArg === undefined) rangeArg = arg;
      else if (cmd === 'diff' && !rangeArg.includes('..') && !arg.includes('..')) rangeArg = `${rangeArg}..${arg}`;
    } else if (kind === 'path') pathArg = arg;
  }
  if (cmd !== 'diff' || hasExplicitLimit) ctx.args.push('--limit', limit);
  if (sawPatchFlag && !ctx.args.includes('--include-patch')) ctx.args.push('--include-patch');
  if (forwardedFlags.length > 0) ctx.args.push(...forwardedFlags);
  return { ...(rangeArg !== undefined ? { rangeArg } : {}), ...(pathArg !== undefined ? { pathArg } : {}) };
}

const PAIRED_FLAG_BY_NAME: ReadonlyMap<string, FlagRule> = new Map(
  PAIRED_FLAGS.flatMap(rule => rule.names.map(name => [name, rule] as const)),
);
const PAIRED_FLAG_BY_EQ_KEY: ReadonlyMap<string, FlagRule> = new Map(
  PAIRED_FLAGS
    .filter((rule): rule is FlagRule & { equalsPrefix: string } => rule.equalsPrefix !== undefined)
    .map(rule => [rule.equalsPrefix.slice(0, -1), rule] as const),
);
const PAIRED_ATTACHED_RULES: readonly FlagRule[] = PAIRED_FLAGS.filter(rule => rule.attachedPrefix !== undefined);

function pushAttached(out: string[], arg: string, rule: FlagRule): boolean {
  const prefix = rule.attachedPrefix;
  if (prefix === undefined || !arg.startsWith(prefix) || arg.length <= prefix.length) return false;
  out.push(rule.dest, arg.slice(prefix.length));
  return true;
}

function consumePairedFlag(args: string[], index: number, out: string[]): number | undefined {
  const arg = args[index];
  if (arg === undefined || !arg.startsWith('-')) return undefined;
  const exactRule = PAIRED_FLAG_BY_NAME.get(arg);
  if (exactRule !== undefined) {
    const next = args[index + 1];
    if (next === undefined) return index;
    out.push(exactRule.dest, next);
    return index + 1;
  }
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      const eqRule = PAIRED_FLAG_BY_EQ_KEY.get(arg.slice(0, eqIdx));
      if (eqRule !== undefined) {
        out.push(eqRule.dest, arg.slice(eqIdx + 1));
        return index;
      }
    }
    return undefined;
  }
  for (const rule of PAIRED_ATTACHED_RULES) {
    if (pushAttached(out, arg, rule)) return index;
  }
  return undefined;
}

function classifyPositional(arg: string, knownPath: (value: string) => boolean): 'range' | 'path' | 'skip' {
  if (arg.startsWith('-')) return 'skip';
  if (REL_DOTDOT_PATH_RE.test(arg) || DOTS_ONLY_RE.test(arg)) return 'path';
  if (arg.includes('..')) return 'range';
  return knownPath(arg) ? 'path' : 'range';
}

function batchProbeGitRefs(candidates: readonly string[], probeCwd: string | undefined): Map<string, boolean> {
  const results = new Map<string, boolean>();
  if (candidates.length === 0 || probeCwd === undefined) return results;
  const batchable = candidates.filter((c) => !c.includes('\n') && !c.includes('\r'));
  if (batchable.length < 2) return results;
  try {
    const res = spawnSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
      cwd: probeCwd, input: batchable.map((c) => `${c}^{commit}\n`).join(''), encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      for (const c of batchable) results.set(c, false);
      return results;
    }
    const lines = res.stdout.split(/\r?\n/);
    for (let i = 0; i < batchable.length; i++) {
      const argStr = batchable[i];
      if (argStr !== undefined) results.set(argStr, (lines[i] ?? '').length > 0 && !(lines[i] ?? '').endsWith(' missing'));
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') console.error(`⚠️ git cat-file batch probe warning: ${err instanceof Error ? err.message : String(err)}`);
  }
  return results;
}

function injectDiffPathSeparator(
  ctx: ExecutionContext, cmd: string, knownPath: (value: string) => boolean, subcmdIdx = -1,
  prewarmKnownPaths?: (candidates: readonly string[]) => void,
): void {
  if ((cmd !== 'diff' && cmd !== 'show') || ctx.args.includes('--')) return;
  const cmdIdx = subcmdIdx !== -1 ? subcmdIdx : ctx.args.indexOf(cmd);
  const startIdx = cmdIdx !== -1 ? cmdIdx + 1 : 0;
  const posItems: Array<{ idx: number; arg: string }> = [];
  for (let i = startIdx; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (VALUE_FLAG_SET.has(arg)) { i++; continue; }
    if (!arg.startsWith('-')) posItems.push({ idx: i, arg });
  }
  if (posItems.length < 2) return;
  if (prewarmKnownPaths !== undefined) {
    const prewarmCandidates: string[] = [];
    for (let i = posItems.length - 1; i >= 0; i--) {
      const item = posItems[i];
      if (item === undefined || (item.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(item.arg))) break;
      prewarmCandidates.push(item.arg);
    }
    if (prewarmCandidates.length >= 2) prewarmKnownPaths(prewarmCandidates);
  }
  let firstTrailingPathPos = posItems.length;
  while (firstTrailingPathPos > 0) {
    const item = posItems[firstTrailingPathPos - 1];
    if (item === undefined || (item.arg.includes(':') && !WIN_DRIVE_COLON_RE.test(item.arg)) || !knownPath(item.arg)) break;
    firstTrailingPathPos--;
  }
  if (firstTrailingPathPos === posItems.length || firstTrailingPathPos === 0) return;
  const insertAt = posItems[firstTrailingPathPos]?.idx;
  if (insertAt === undefined) return;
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
}

function findGitDoubleDashIndex(args: readonly string[], startIdx: number): number {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i;
    if (a.startsWith('-') && ANY_VALUE_FLAG_SET.has(a)) i += 1;
  }
  return -1;
}

function collectPrewarmHistoryCandidates(cmd: string, args: readonly string[], subIdx: number, preDdIdx?: number): PrewarmCandidateResult {
  const startIdx = subIdx === -1 ? 0 : subIdx + 1;
  const ddIdx = preDdIdx !== undefined ? preDdIdx : findGitDoubleDashIndex(args, startIdx);
  const scanEnd = ddIdx === -1 ? args.length : ddIdx;
  if (ddIdx !== -1 && args.length - (ddIdx + 1) > 1) return { leaveNative: true, candidates: [], pathCount: 0, rangeCount: 0, sawDotDotRange: false };
  const checkDiffOrShow = cmd === 'show' || cmd === 'diff';
  const checkLogL = cmd === 'log' && subIdx !== -1;
  const candidates: string[] = [];
  let pathCount = 0;
  let rangeCount = 0;
  let sawDotDotRange = false;
  for (let i = startIdx; i < scanEnd; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (cmd === 'diff' && NATIVE_GIT_DIFF_FLAGS.has(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange };
    if (checkLogL && (arg === '-L' || arg.startsWith('-L'))) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange };
    if (arg.startsWith('-')) {
      if (ANY_VALUE_FLAG_SET.has(arg)) i += 1;
      continue;
    }
    if (checkDiffOrShow && arg.includes(':') && !WIN_DRIVE_COLON_RE.test(arg)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange };
    if (REL_DOTDOT_PATH_RE.test(arg) || DOTS_ONLY_RE.test(arg)) {
      pathCount += 1;
      if (subIdx !== -1 && pathCount >= 2) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange };
    } else if (arg.includes('..')) {
      rangeCount += 1;
      sawDotDotRange = true;
      if (rangeCount >= 2 && (cmd !== 'diff' || sawDotDotRange || rangeCount >= 3)) return { leaveNative: true, candidates: [], pathCount, rangeCount, sawDotDotRange };
    } else {
      candidates.push(arg);
    }
  }
  return { leaveNative: false, candidates, pathCount, rangeCount, sawDotDotRange };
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
  const ddIdx = findGitDoubleDashIndex(args, subcmdIdx === -1 ? 0 : subcmdIdx + 1);
  if (ctx.payload.target === 'wsl2' && ((cmd !== 'diff' && cmd !== 'show') || ddIdx !== -1)) return;
  let probeCwdChecked = false;
  let probeCwdVal: string | undefined;
  const getProbeCwd = (): string | undefined => {
    if (probeCwdChecked) return probeCwdVal;
    probeCwdChecked = true;
    return (probeCwdVal = fs.statSync(targetCwd, { throwIfNoEntry: false })?.isDirectory() === true ? targetCwd : (fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory() === true ? cwd : undefined));
  };
  const knownPathCache = new Map<string, boolean>();
  const knownPath = (argStr: string): boolean => {
    let resolved = knownPathCache.get(argStr);
    if (resolved === undefined) { resolved = isKnownGitPath(argStr, targetCwd, cwd, getProbeCwd); knownPathCache.set(argStr, resolved); }
    return resolved;
  };
  const prewarmKnownPaths = (candidates: readonly string[]): void => {
    const needRefProbe: string[] = [];
    for (const argStr of candidates) {
      if (knownPathCache.has(argStr)) continue;
      if (HEAD_REV_SUFFIX_RE.test(argStr)) { knownPathCache.set(argStr, false); continue; }
      const p1 = path.resolve(targetCwd, argStr);
      if (safeGitPathExists(p1)) { knownPathCache.set(argStr, true); continue; }
      const p2 = path.resolve(cwd, argStr);
      if (p2 !== p1 && safeGitPathExists(p2)) { knownPathCache.set(argStr, true); continue; }
      if (SEMVER_TAG_RE.test(argStr) || REMOTE_OR_REF_PREFIX_RE.test(argStr)) { knownPathCache.set(argStr, false); continue; }
      if (argStr.includes('/') || argStr.includes('\\') || argStr.includes('.')) {
        if (argStr.startsWith('-') || argStr.includes('\\')) knownPathCache.set(argStr, true);
        else needRefProbe.push(argStr);
      } else {
        knownPathCache.set(argStr, EXTENSIONLESS_REPO_DOC_RE.test(argStr));
      }
    }
    if (needRefProbe.length === 1) {
      const single = needRefProbe[0];
      if (single !== undefined) knownPathCache.set(single, !resolvesAsGitRef(single, getProbeCwd()));
    } else if (needRefProbe.length >= 2) {
      for (const [argStr, isRef] of batchProbeGitRefs(needRefProbe, getProbeCwd())) knownPathCache.set(argStr, !isRef);
    }
  };
  let leaveNative = ctx.payload.target === 'wsl2';
  if (!leaveNative && HISTORY_RANGE_CMD_SET.has(cmd)) {
    const collected = collectPrewarmHistoryCandidates(cmd, args, subcmdIdx, ddIdx);
    leaveNative = collected.leaveNative;
    if (!leaveNative) {
      if (collected.candidates.length >= 2) prewarmKnownPaths(collected.candidates);
      leaveNative = shouldLeaveNativeCollected(cmd, subcmdIdx, collected, knownPath);
    }
  }
  if (leaveNative) { injectDiffPathSeparator(ctx, cmd, knownPath, subcmdIdx, prewarmKnownPaths); return; }
  const scriptCandidate = resolveHistoryScript(targetCwd, rawCwd, cwd);
  if (scriptCandidate === null) { injectDiffPathSeparator(ctx, cmd, knownPath, subcmdIdx, prewarmKnownPaths); return; }
  if (process.platform === 'win32') ctx.payload.target = 'windows';
  seedHistoryArgs(ctx, cmd, scriptCandidate, targetCwd, explicitCwd);
  const startIdx = subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  const forwarded = processHistoryArgs(ctx, args, cmd, knownPath, startIdx);
  if (cmd === 'diff' && forwarded.rangeArg === undefined) ctx.args.push('--uncommitted');
  if (forwarded.rangeArg !== undefined) ctx.args.push('--range', forwarded.rangeArg);
  if (forwarded.pathArg !== undefined) ctx.args.push('--path', forwarded.pathArg);
  syncGitCommandPayload(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git ${cmd}' to '${scriptCandidate}' to prevent text dumps... (Frictionless Recovery)`);
}
