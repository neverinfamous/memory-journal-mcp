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
  '-n', '--max-count', '--skip', '--author', '--committer', '--grep', '--since', '--after',
  '--until', '--before', '-S', '--pickaxe', '-G', '--patch-search', '-L', '--format', '--pretty',
  '-U', '--diff-context', '--diff-filter',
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
  return arg === '--stat' || arg.startsWith('--stat=') || arg === '--numstat' || arg === '--shortstat';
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
): { rangeArg?: string; pathArg?: string } {
  let limit = cmd === 'show' ? '1' : '10';
  let hasExplicitLimit = false;
  let sawPatchFlag = false;
  let sawStatFlag = false;
  let sawDiffContextFlag = false;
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
      if (arg === '-p' || arg === '--patch' || arg === '-u') { sawPatchFlag = true; continue; }
      if (isGitStatFlag(arg)) { sawStatFlag = true; continue; }
      const consumed = consumePairedFlag(args, i, forwardedFlags);
      if (consumed !== undefined) {
        if (consumed.dest === '--diff-context') sawDiffContextFlag = true;
        i = consumed.nextIdx;
        continue;
      }
      if (arg === '--first-parent' || arg === '--all' || arg === '--reverse') { forwardedFlags.push(arg); continue; }
      if (HISTORY_VALUE_FLAG_SET.has(arg)) { i += 1; continue; }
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
  const wantPatch = sawPatchFlag || sawDiffContextFlag || (cmd === 'diff' && !sawStatFlag);
  const wantStats = !wantPatch && (sawStatFlag || cmd === 'show');
  if (wantStats) ctx.args.push('--stats');
  if (cmd !== 'diff' || hasExplicitLimit) ctx.args.push('--limit', limit);
  if (wantPatch) ctx.args.push('--include-patch');
  if (forwardedFlags.length > 0) ctx.args.push(...forwardedFlags);
  return { ...(rangeArg !== undefined ? { rangeArg } : {}), ...(pathArg !== undefined ? { pathArg } : {}) };
}
