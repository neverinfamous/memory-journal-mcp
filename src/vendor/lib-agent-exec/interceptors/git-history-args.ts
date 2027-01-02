// @ts-nocheck
import type { ExecutionContext } from './types.js';

interface FlagRule { names: readonly string[]; dest: string; equalsPrefix?: string; attachedPrefix?: string; }

const PAIRED_FLAGS: readonly FlagRule[] = [
  { names: ['-S'], dest: '--pickaxe', attachedPrefix: '-S' },
  { names: ['-G'], dest: '--patch-search', attachedPrefix: '-G' },
  { names: ['--grep'], dest: '--grep', equalsPrefix: '--grep=' },
  { names: ['--author'], dest: '--author', equalsPrefix: '--author=' },
  { names: ['--since'], dest: '--since', equalsPrefix: '--since=' },
  { names: ['--after'], dest: '--since', equalsPrefix: '--after=' },
  { names: ['--until'], dest: '--until', equalsPrefix: '--until=' },
  { names: ['--before'], dest: '--until', equalsPrefix: '--before=' },
  { names: ['--diff-filter'], dest: '--diff-filter', equalsPrefix: '--diff-filter=' },
  { names: ['-U', '--diff-context'], dest: '--diff-context', equalsPrefix: '--diff-context=', attachedPrefix: '-U' },
];

export const HISTORY_VALUE_FLAG_SET: ReadonlySet<string> = new Set([
  '-n', '--max-count', '--skip', '--author', '--committer', '--grep', '--grep-reflog',
  '--since', '--after', '--until', '--before', '-S', '--pickaxe', '-G', '--patch-search',
  '-L', '--format', '-U', '--diff-context', '--diff-filter',
  '--date', '--exclude', '--encoding', '-O', '--output', '--inter-hunk-context',
  '--pathspec-from-file', '--find-object', '--src-prefix', '--dst-prefix',
  '--line-prefix', '--diff-algorithm', '--decorate-refs', '--decorate-refs-exclude',
  '--min-parents', '--max-parents', '--word-diff-regex',
]);

const PAIRED_FLAG_NAME_SET: ReadonlySet<string> = new Set(PAIRED_FLAGS.flatMap(rule => rule.names));
export const HISTORY_ANY_VALUE_FLAG_SET: ReadonlySet<string> = new Set([...HISTORY_VALUE_FLAG_SET, ...PAIRED_FLAG_NAME_SET]);

const PAIRED_FLAG_BY_NAME: ReadonlyMap<string, FlagRule> = new Map(
  PAIRED_FLAGS.flatMap(rule => rule.names.map(name => [name, rule] as const)),
);
const PAIRED_FLAG_BY_EQ_KEY: ReadonlyMap<string, FlagRule> = new Map(
  PAIRED_FLAGS
    .filter((rule): rule is FlagRule & { equalsPrefix: string } => rule.equalsPrefix !== undefined)
    .map(rule => [rule.equalsPrefix.slice(0, -1), rule] as const),
);
const PAIRED_ATTACHED_RULES: readonly FlagRule[] = PAIRED_FLAGS.filter(rule => rule.attachedPrefix !== undefined);

const GIT_DIGITS_RE = /^\d+$/;
const GIT_N_ATTACHED_RE = /^-n(\d+)$/;
const GIT_MAX_COUNT_EQ_RE = /^--max-count=(\d+)$/;
const GIT_SHORT_COUNT_RE = /^-(\d+)$/;
export const REL_DOTDOT_PATH_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
export const DOTS_ONLY_RE = /^\.\.?$/;

function parseAttachedHistoryLimit(arg: string): string | undefined {
  if (arg.length < 2) return undefined;
  const c1 = arg.charCodeAt(1);
  if (c1 === 110) return GIT_N_ATTACHED_RE.exec(arg)?.[1];
  if (c1 >= 48 && c1 <= 57) return GIT_SHORT_COUNT_RE.exec(arg)?.[1];
  if (arg.startsWith('--max-count=')) return GIT_MAX_COUNT_EQ_RE.exec(arg)?.[1];
  return undefined;
}

function pushFlagValue(out: string[], dest: string, val: string): void {
  if (val.startsWith('-')) out.push(`${dest}=${val}`);
  else out.push(dest, val);
}

function pushAttached(out: string[], arg: string, rule: FlagRule): boolean {
  const prefix = rule.attachedPrefix;
  if (prefix === undefined || !arg.startsWith(prefix) || arg.length <= prefix.length) return false;
  pushFlagValue(out, rule.dest, arg.slice(prefix.length));
  return true;
}

function consumePairedFlag(args: string[], index: number, out: string[]): { nextIdx: number; dest: string } | undefined {
  const arg = args[index];
  if (arg === undefined || !arg.startsWith('-')) return undefined;
  const exactRule = PAIRED_FLAG_BY_NAME.get(arg);
  if (exactRule !== undefined) {
    const next = args[index + 1];
    if (next === undefined) return { nextIdx: index, dest: exactRule.dest };
    pushFlagValue(out, exactRule.dest, next);
    return { nextIdx: index + 1, dest: exactRule.dest };
  }
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      const eqRule = PAIRED_FLAG_BY_EQ_KEY.get(arg.slice(0, eqIdx));
      if (eqRule !== undefined) {
        pushFlagValue(out, eqRule.dest, arg.slice(eqIdx + 1));
        return { nextIdx: index, dest: eqRule.dest };
      }
    }
    return undefined;
  }
  for (const rule of PAIRED_ATTACHED_RULES) {
    if (pushAttached(out, arg, rule)) return { nextIdx: index, dest: rule.dest };
  }
  return undefined;
}

function classifyPositional(arg: string, knownPath: (value: string) => boolean): 'range' | 'path' | 'skip' {
  if (arg.startsWith('-')) return 'skip';
  if (REL_DOTDOT_PATH_RE.test(arg) || DOTS_ONLY_RE.test(arg)) return 'path';
  if (arg.includes('..')) return 'range';
  return knownPath(arg) ? 'path' : 'range';
}

function isGitStatFlag(arg: string): boolean {
  return arg === '--stat' || arg.startsWith('--stat=') || arg === '--numstat' || arg === '--shortstat'
    || arg === '--name-only' || arg === '--name-status';
}

const GIT_LOG_SEPARATE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--max-count', '--skip', '--author', '--committer', '--grep', '--grep-reflog',
  '--since', '--after', '--until', '--before', '-S', '--pickaxe', '-G', '--patch-search',
  '--format', '--diff-context', '--diff-filter', '--date', '--exclude', '--encoding',
  '-O', '--output', '--inter-hunk-context', '--pathspec-from-file', '--find-object',
  '--min-parents', '--max-parents',
]);
const GIT_BLAME_SEPARATE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-S', '--since', '--contents', '--date', '--ignore-rev', '--ignore-revs-file',
  '--encoding', '--reverse', '--diff-algorithm',
]);
const GIT_LOG_SPACE_RANGE_RE = /^([1-9]\d*)[ \t]+([+-]?[1-9]\d*):(.+)$/;
const GIT_BLAME_SPACE_RANGE_RE = /^([1-9]\d*)[ \t]+([+-]?[1-9]\d*)$/;

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export type GitShortValueMode = boolean | 'log' | 'diff' | 'blame';

function isGitShortValueCode(code: number, mode: GitShortValueMode): boolean {
  if (mode === true || mode === 'log') return code === 83 || code === 71 || code === 110 || code === 79 || code === 85;
  if (mode === 'diff') return code === 83 || code === 71 || code === 79 || code === 85;
  return code === 83;
}

function findGitShortLineRangeLIndex(arg: string, isLog: boolean): number {
  if (arg.length < 2 || arg.charCodeAt(0) !== 45 || arg.charCodeAt(1) === 45) return -1;
  for (let k = 1; k < arg.length; k++) {
    const code = arg.charCodeAt(k);
    if (code === 76) return k;
    if (isGitShortValueCode(code, isLog) || !isAsciiLetterCode(code)) return -1;
  }
  return -1;
}

function matchGitShortLineRangeFlag(arg: string, isLog: boolean): { prefix: string; attached: string } | null {
  const k = findGitShortLineRangeLIndex(arg, isLog);
  return k === -1 ? null : { prefix: arg.slice(0, k + 1), attached: arg.slice(k + 1) };
}

export function isGitLogLineRangeFlag(arg: string): boolean {
  return findGitShortLineRangeLIndex(arg, true) !== -1;
}

export function isSeparateGitLogLineRangeFlag(arg: string): boolean {
  return findGitShortLineRangeLIndex(arg, true) === arg.length - 1;
}

export function isClusteredGitShortValueFlag(arg: string, mode: GitShortValueMode): boolean {
  if (arg.length < 3 || arg.charCodeAt(0) !== 45 || arg.charCodeAt(1) === 45) return false;
  for (let k = 1; k < arg.length; k++) {
    const code = arg.charCodeAt(k);
    if (!isAsciiLetterCode(code)) return false;
    if (isGitShortValueCode(code, mode)) return k === arg.length - 1;
  }
  return false;
}

function healSingleGitLineRangeValue(raw: string, isLog: boolean): string | null {
  if (raw.length < 3) return null;
  const c0 = raw.charCodeAt(0);
  if (c0 < 49 || c0 > 57 || (!raw.includes(' ') && !raw.includes('\t'))) return null;
  if (isLog) {
    const m = GIT_LOG_SPACE_RANGE_RE.exec(raw);
    return m !== null && m[1] !== undefined && m[2] !== undefined && m[3] !== undefined
      ? `${m[1]},${m[2]}:${m[3]}`
      : null;
  }
  const m = GIT_BLAME_SPACE_RANGE_RE.exec(raw);
  return m !== null && m[1] !== undefined && m[2] !== undefined
    ? `${m[1]},${m[2]}`
    : null;
}

/**
 * [INTENT]: Restore PowerShell comma-to-space mangling in `git log -L <start>,<end>:<file>`
 * and `git blame -L <start>,<end>` arguments (e.g. `310 322:src/foo.ts` -> `310,322:src/foo.ts`).
 */
export function healGitLineRangeArgs(args: string[], cmd: string, subcmdIdx: number): boolean {
  if ((cmd !== 'log' && cmd !== 'blame') || subcmdIdx < 0) return false;
  const isLog = cmd === 'log';
  const valueFlags = isLog ? GIT_LOG_SEPARATE_VALUE_FLAGS : GIT_BLAME_SEPARATE_VALUE_FLAGS;
  let healed = false;
  for (let i = subcmdIdx + 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg.length < 2 || arg.charCodeAt(0) !== 45) continue;
    if (arg === '--') break;
    const rangeFlag = matchGitShortLineRangeFlag(arg, isLog);
    if (rangeFlag !== null && rangeFlag.attached.length > 0) {
      const fixed = healSingleGitLineRangeValue(rangeFlag.attached, isLog);
      if (fixed !== null) {
        args[i] = `${rangeFlag.prefix}${fixed}`;
        healed = true;
      }
      continue;
    }
    if (rangeFlag !== null) {
      const next = args[i + 1];
      if (next === undefined || next === '--') break;
      const fixed = healSingleGitLineRangeValue(next, isLog);
      if (fixed !== null) {
        args[i + 1] = fixed;
        healed = true;
      }
      i += 1;
      continue;
    }
    if ((valueFlags.has(arg) || isClusteredGitShortValueFlag(arg, isLog)) && args[i + 1] !== '--') {
      i += 1;
    }
  }
  return healed;
}

function applyClusteredBoolFlags(
  arg: string,
  endExclusive: number,
  state: { sawPatchFlag: boolean; sawFixedStrings: boolean },
): void {
  for (let j = 1; j < endExclusive; j++) {
    const ch = arg.charAt(j);
    if (ch === 'p' || ch === 'u') state.sawPatchFlag = true;
    else if (ch === 'F') state.sawFixedStrings = true;
    else if (ch === 'E' || ch === 'P') state.sawFixedStrings = false;
  }
}

function applyClusteredValueTail(
  args: string[],
  index: number,
  tailCh: string,
  attached: string,
  out: string[],
  state: { sawDiffContextFlag: boolean; limit: string; hasExplicitLimit: boolean },
): number {
  const val = attached.length > 0 ? attached : args[index + 1];
  if (tailCh === 'n') {
    if (val !== undefined && GIT_DIGITS_RE.test(val)) { state.limit = val; state.hasExplicitLimit = true; }
  } else if (tailCh === 'S' || tailCh === 'G' || tailCh === 'U') {
    const dest = tailCh === 'S' ? '--pickaxe' : (tailCh === 'G' ? '--patch-search' : '--diff-context');
    if (tailCh === 'U') state.sawDiffContextFlag = true;
    if (val !== undefined) pushFlagValue(out, dest, val);
  }
  return attached.length > 0 ? index : (index + 1 < args.length ? index + 1 : index);
}

function consumeClusteredHistoryShortFlag(
  args: string[],
  index: number,
  arg: string,
  cmd: string,
  out: string[],
  state: { sawPatchFlag: boolean; sawDiffContextFlag: boolean; sawFixedStrings: boolean; limit: string; hasExplicitLimit: boolean },
): number | undefined {
  if (arg.length < 3 || arg.charCodeAt(0) !== 45 || arg.charCodeAt(1) === 45) return undefined;
  const isLog = cmd === 'log' || cmd === 'shortlog';
  for (let k = 1; k < arg.length; k++) {
    const code = arg.charCodeAt(k);
    if (!isAsciiLetterCode(code)) return undefined;
    if (code === 83 || code === 71 || code === 85 || code === 79 || (isLog && code === 110)) {
      applyClusteredBoolFlags(arg, k, state);
      return applyClusteredValueTail(args, index, arg.charAt(k), arg.slice(k + 1), out, state);
    }
  }
  applyClusteredBoolFlags(arg, arg.length, state);
  return undefined;
}

function applyFixedStringsToGrepFlags(forwardedFlags: string[], grepFlagIndices: number[] | null): void {
  if (grepFlagIndices === null) return;
  for (const idx of grepFlagIndices) {
    const entry = forwardedFlags[idx];
    if (entry === '--grep') forwardedFlags[idx] = '--search';
    else if (entry !== undefined && entry.startsWith('--grep=')) {
      forwardedFlags[idx] = `--search=${entry.slice('--grep='.length)}`;
    }
  }
}

/**
 * [INTENT]: Translate git history/diff/show flags into mutually-exclusive `get-git-history-json.ts`
 * flags so `--stats` is never combined with `--include-patch` (which silently suppresses patches).
 */
export function processHistoryArgs(
  ctx: ExecutionContext,
  args: string[],
  cmd: string,
  knownPath: (value: string) => boolean,
  startIdx: number,
  hasDoubleDash = false,
): { rangeArg?: string; pathArg?: string } {
  const state = { limit: cmd === 'show' ? '1' : '10', hasExplicitLimit: false, sawPatchFlag: false, sawStatFlag: false, sawDiffContextFlag: false, sawFixedStrings: false };
  const forwardedFlags: string[] = [];
  let grepFlagIndices: number[] | null = null;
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
        if (next !== undefined && GIT_DIGITS_RE.test(next)) { state.limit = next; state.hasExplicitLimit = true; }
        i += 1;
        continue;
      }
      if (arg === '-p' || arg === '--patch' || arg === '-u') { state.sawPatchFlag = true; continue; }
      if (arg === '-F' || arg === '--fixed-strings') { state.sawFixedStrings = true; continue; }
      if (arg === '-E' || arg === '--extended-regexp' || arg === '--basic-regexp' || arg === '-P' || arg === '--perl-regexp') { state.sawFixedStrings = false; continue; }
      if (isGitStatFlag(arg)) { state.sawStatFlag = true; continue; }
      const beforeLen = forwardedFlags.length;
      const consumed = consumePairedFlag(args, i, forwardedFlags);
      if (consumed !== undefined) {
        if (consumed.dest === '--diff-context') state.sawDiffContextFlag = true;
        if (consumed.dest === '--grep' && forwardedFlags.length > beforeLen) { grepFlagIndices ??= []; grepFlagIndices.push(beforeLen); }
        i = consumed.nextIdx;
        continue;
      }
      const clusteredNextIdx = consumeClusteredHistoryShortFlag(args, i, arg, cmd, forwardedFlags, state);
      if (clusteredNextIdx !== undefined) { i = clusteredNextIdx; continue; }
      if (arg === '--first-parent' || arg === '--all' || arg === '--reverse') { forwardedFlags.push(arg); continue; }
      if (HISTORY_VALUE_FLAG_SET.has(arg)) { i += 1; continue; }
      const attached = parseAttachedHistoryLimit(arg);
      if (attached !== undefined) { state.limit = attached; state.hasExplicitLimit = true; }
      continue;
    }
    const kind = hasDoubleDash ? 'range' : classifyPositional(arg, knownPath);
    if (kind === 'range') {
      if (rangeArg === undefined) rangeArg = arg;
      else if (cmd === 'diff' && !rangeArg.includes('..') && !arg.includes('..')) rangeArg = `${rangeArg}..${arg}`;
    } else if (kind === 'path') pathArg = arg;
  }
  if (state.sawFixedStrings) applyFixedStringsToGrepFlags(forwardedFlags, grepFlagIndices);
  const wantPatch = state.sawPatchFlag || state.sawDiffContextFlag || (cmd === 'diff' && !state.sawStatFlag);
  const wantStats = !wantPatch && (state.sawStatFlag || cmd === 'show');
  if (wantStats) ctx.args.push('--stats');
  if (cmd !== 'diff' || state.hasExplicitLimit) ctx.args.push('--limit', state.limit);
  if (wantPatch) ctx.args.push('--include-patch');
  if (forwardedFlags.length > 0) ctx.args.push(...forwardedFlags);
  return { ...(rangeArg !== undefined ? { rangeArg } : {}), ...(pathArg !== undefined ? { pathArg } : {}) };
}

const MAX_PROXIED_GIT_JSON_CHARS = 262_144;
const PROXIED_GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

export type ProxiedGitLogJsonResult =
  | { kind: 'none' }
  | { kind: 'sha'; sha: string }
  | { kind: 'ambiguous'; commitCount: number | null };

/**
 * [INTENT]: Detect proxied `get-git-history-json` payloads accidentally interpolated as a git revision
 * (e.g. `git show $(git log -1)`). Recovers the bare SHA when exactly one commit is present;
 * otherwise flags the argument as ambiguous so callers get an actionable `git rev-parse HEAD` hint.
 */
export function parseProxiedGitLogJsonRev(rawArg: string): ProxiedGitLogJsonResult {
  // [INVARIANT]: Cheap literal prefilter runs before trimming or JSON.parse to keep normal git args zero-allocation.
  if (!rawArg.includes('"commits"')) return { kind: 'none' };
  const trimmed = rawArg.trim();
  if (!trimmed.startsWith('{')) return { kind: 'none' };
  if (trimmed.length > MAX_PROXIED_GIT_JSON_CHARS) {
    return trimmed.includes('"metadata"') ? { kind: 'ambiguous', commitCount: null } : { kind: 'none' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed.includes('"metadata"') ? { kind: 'ambiguous', commitCount: null } : { kind: 'none' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'none' };
  const commitsDesc = Object.getOwnPropertyDescriptor(parsed, 'commits');
  if (commitsDesc === undefined || !Array.isArray(commitsDesc.value)) return { kind: 'none' };
  const commits: readonly unknown[] = commitsDesc.value;
  if (commits.length === 1) {
    const first = commits[0];
    if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
      const shaDesc = Object.getOwnPropertyDescriptor(first, 'commit');
      if (shaDesc !== undefined && typeof shaDesc.value === 'string' && PROXIED_GIT_SHA_RE.test(shaDesc.value)) {
        return { kind: 'sha', sha: shaDesc.value };
      }
    }
  }
  return { kind: 'ambiguous', commitCount: commits.length };
}
