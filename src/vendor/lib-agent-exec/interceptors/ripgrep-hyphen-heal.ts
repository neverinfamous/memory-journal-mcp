// @ts-nocheck
import { KNOWN_RG_LONG_FLAGS, RG_VALUE_FLAG_SET } from '../argv/tool-specs.js';
import { hasSearchFixedStringsFlag, inspectCombinedShortFlag } from '../command-utils.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export { KNOWN_RG_LONG_FLAGS, RG_VALUE_FLAG_SET };

const RG_SHORT_PREFIX_RE = /^-[a-zA-Z0-9]+$/;

function isRgSeparateValueFlag(arg: string): boolean {
  const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
  return info.takesSeparateValue && (arg.startsWith('--') || RG_SHORT_PREFIX_RE.test(info.shortPrefix));
}

const RG_SINGLE_HYPHEN_META_RE = /[|()[\]^$+{}]/;
const RG_SINGLE_HYPHEN_ESC_RE = /\\[bBwWdDsS]/;

function isRgAttachedValueShortFlag(arg: string): boolean {
  const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
  if (!info.hasAttachedValue || !RG_SHORT_PREFIX_RE.test(info.shortPrefix)) return false;
  // [INVARIANT]: `-r$1` is a valid `--replace` operand, whereas `-rn\b|-R\b` (alternation `|` or regex word/class escape) is a hyphen-prefixed regex pattern.
  if (info.tailChar === 'r' && (arg.includes('|') || RG_SINGLE_HYPHEN_ESC_RE.test(arg))) return false;
  return true;
}

export function unquoteRgArg(arg: string): string {
  if (arg.length < 2) return arg;
  const first = arg.charCodeAt(0);
  if ((first === 34 || first === 39) && arg.charCodeAt(arg.length - 1) === first && !arg.includes('\n') && !arg.includes('\r')) {
    return arg.slice(1, -1);
  }
  return arg;
}

export function isRgHyphenCandidateFlag(arg: string): boolean {
  if (arg.startsWith('--')) {
    if (arg.length <= 2) return false;
    const eqIdx = arg.indexOf('=');
    const baseFlag = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
    return !RG_VALUE_FLAG_SET.has(baseFlag) && !KNOWN_RG_LONG_FLAGS.has(baseFlag);
  }
  return (
    arg.length > 2
    && !RG_VALUE_FLAG_SET.has(arg)
    && !isRgAttachedValueShortFlag(arg)
    && (RG_SINGLE_HYPHEN_META_RE.test(arg) || RG_SINGLE_HYPHEN_ESC_RE.test(arg))
  );
}

function listNonFlagArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === undefined) continue;
    if (arg === '--') { result.push(...args.slice(idx + 1)); break; }
    if (isRgSeparateValueFlag(arg)) { idx++; continue; }
    if (!arg.startsWith('-')) result.push(arg);
  }
  return result;
}

function scanForHyphenPatternIndex(args: readonly string[], getAreAllNonFlagPathsOrEmpty: () => boolean): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg.startsWith('-') && isRgSeparateValueFlag(arg)) { i++; continue; }
    const unquoted = (arg.startsWith('"') || arg.startsWith("'")) ? unquoteRgArg(arg) : arg;
    if (unquoted !== arg && unquoted.startsWith('-')) return i;
    const isLong = unquoted.startsWith('--');
    let isUnknownLongFlag = false;
    if (isLong && unquoted.length > 2) {
      const eqIdx = unquoted.indexOf('=');
      const baseFlag = (eqIdx === -1 ? unquoted : unquoted.slice(0, eqIdx)).toLowerCase();
      isUnknownLongFlag = !RG_VALUE_FLAG_SET.has(baseFlag) && !KNOWN_RG_LONG_FLAGS.has(baseFlag);
    }
    const isSingleHyphenRegex = !isLong && unquoted.startsWith('-') && unquoted.length > 2
      && !RG_VALUE_FLAG_SET.has(unquoted)
      && !isRgAttachedValueShortFlag(unquoted)
      && (RG_SINGLE_HYPHEN_META_RE.test(unquoted) || RG_SINGLE_HYPHEN_ESC_RE.test(unquoted));
    if (unquoted.startsWith('\\-') || ((isUnknownLongFlag || isSingleHyphenRegex) && getAreAllNonFlagPathsOrEmpty())) return i;
  }
  return -1;
}

function resolveHyphenCandidate(
  ctx: ExecutionContext,
  patternIdx: number,
  isPathLike: (arg: string) => boolean,
): number {
  const current = patternIdx !== -1 ? ctx.args[patternIdx] : undefined;
  const currentUnquoted = current !== undefined ? unquoteRgArg(current) : '';
  if (patternIdx !== -1 && currentUnquoted.startsWith('-')) return patternIdx;
  let cachedPathCheck: boolean | undefined;
  const getAreAllNonFlagPathsOrEmpty = (): boolean => {
    if (cachedPathCheck === undefined) {
      const nonFlagArgs = listNonFlagArgs(ctx.args);
      cachedPathCheck = nonFlagArgs.length === 0 || nonFlagArgs.every(isPathLike);
    }
    return cachedPathCheck;
  };
  return scanForHyphenPatternIndex(ctx.args, getAreAllNonFlagPathsOrEmpty);
}

function applyRipgrepHyphenSeparator(ctx: ExecutionContext, candidateIdx: number): void {
  if (candidateIdx === -1) return;
  const rawPat = ctx.args[candidateIdx];
  if (rawPat === undefined) return;
  const unquotedPat = unquoteRgArg(rawPat);
  // [INVARIANT]: Under `-F` a leading `\-` is a literal backslash, not an escaped hyphen; stripping it would change the searched string.
  if (unquotedPat.startsWith('\\-') && hasSearchFixedStringsFlag('rg', ctx.args)) return;
  if (unquotedPat.startsWith('\\-')) ctx.args[candidateIdx] = unquotedPat.slice(1);
  else if (unquotedPat.startsWith('-')) ctx.args[candidateIdx] = unquotedPat;
  else return;
  const hasTrailingFlag = ctx.args.slice(candidateIdx + 1).some(a => a.startsWith('-'));
  const hasPrecedingPositional = listNonFlagArgs(ctx.args.slice(0, candidateIdx)).length > 0;
  const sep = hasTrailingFlag || hasPrecedingPositional ? '-e' : '--';
  ctx.args.splice(candidateIdx, 0, sep);
  if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected hyphen-prefixed search pattern in 'rg'. Injecting '${sep}' separator to prevent flag parsing errors... (Frictionless Recovery)${ANSI_RESET}`);
}

export function healRipgrepHyphenPatterns(
  ctx: ExecutionContext,
  hasPatternFlag: boolean,
  hasHelpOrVersion: boolean,
  hasDoubleDash: boolean,
  hasHyphenCandidate: boolean,
  patternIdx: number,
  isPathLike: (arg: string) => boolean,
): void {
  if (hasHelpOrVersion || hasPatternFlag || hasDoubleDash || !hasHyphenCandidate) return;
  applyRipgrepHyphenSeparator(ctx, resolveHyphenCandidate(ctx, patternIdx, isPathLike));
}
