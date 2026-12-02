// @ts-nocheck
import { RG_VALUE_FLAGS as RG_VALUE_FLAGS_LIST, inspectCombinedShortFlag } from '../command-utils.js';
import { type ExecutionContext } from './types.js';

export const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set<string>(RG_VALUE_FLAGS_LIST);

function isRgSeparateValueFlag(arg: string): boolean {
  return inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET).takesSeparateValue;
}

export const KNOWN_RG_LONG_FLAGS = new Set([
  '--auto-hybrid-regex', '--binary', '--block-buffered', '--byte-offset', '--case-sensitive',
  '--color', '--colors', '--column', '--context-separator', '--count', '--count-matches',
  '--crlf', '--debug', '--dfa-size-limit', '--engine', '--field-context-separator',
  '--field-match-separator', '--files', '--files-with-matches', '--files-without-match',
  '--fixed-strings', '--follow', '--generate', '--heading', '--hidden', '--hostname-bin',
  '--hyperlink-format', '--iglob', '--ignore-case', '--ignore-file-case-insensitive',
  '--include-zero', '--invert-match', '--json', '--line-buffered', '--line-number',
  '--line-regexp', '--max-columns-preview', '--mmap', '--multiline', '--multiline-dotall',
  '--no-auto-hybrid-regex', '--no-binary', '--no-block-buffered', '--no-byte-offset',
  '--no-column', '--no-config', '--no-context-separator', '--no-crlf',
  '--no-encoding', '--no-filename', '--no-fixed-strings', '--no-follow', '--no-heading',
  '--no-hidden', '--no-ignore', '--no-ignore-dot', '--no-ignore-exclude',
  '--no-ignore-files', '--no-ignore-global', '--no-ignore-messages', '--no-ignore-parent',
  '--no-ignore-vcs', '--no-line-buffered', '--no-line-number', '--no-max-columns-preview',
  '--no-messages', '--no-mmap', '--no-multiline', '--no-multiline-dotall', '--no-pcre2',
  '--no-pcre2-unicode', '--no-pre', '--no-require-git', '--no-search-zip', '--no-smart-case',
  '--no-sort-files', '--no-stats', '--no-text', '--no-trim', '--no-unicode', '--null',
  '--null-data', '--one-file-system', '--only-matching', '--passthru', '--path-separator',
  '--pcre2', '--pcre2-unicode', '--pcre2-version', '--pre', '--pre-glob', '--pretty',
  '--quiet', '--regex-size-limit', '--require-git', '--search-zip', '--smart-case',
  '--sort', '--sort-files', '--sortr', '--stats', '--stop-on-nonmatch', '--text',
  '--trace', '--trim', '--type-add', '--type-clear', '--type-list', '--unrestricted',
  '--vimgrep', '--with-filename', '--word-regexp',
]);

const RG_SINGLE_HYPHEN_META_RE = /[|()[\]^$+{}]/;
const RG_SINGLE_HYPHEN_ESC_RE = /\\[bBwWdDsS]/;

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
  return arg.length > 2 && !RG_VALUE_FLAG_SET.has(arg) && (RG_SINGLE_HYPHEN_META_RE.test(arg) || RG_SINGLE_HYPHEN_ESC_RE.test(arg));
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
      && !RG_VALUE_FLAG_SET.has(unquoted) && (RG_SINGLE_HYPHEN_META_RE.test(unquoted) || RG_SINGLE_HYPHEN_ESC_RE.test(unquoted));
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
  if (unquotedPat.startsWith('\\-')) ctx.args[candidateIdx] = unquotedPat.slice(1);
  else if (unquotedPat.startsWith('-')) ctx.args[candidateIdx] = unquotedPat;
  else return;
  const hasTrailingFlag = ctx.args.slice(candidateIdx + 1).some(a => a.startsWith('-'));
  const sep = hasTrailingFlag ? '-e' : '--';
  ctx.args.splice(candidateIdx, 0, sep);
  if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected hyphen-prefixed search pattern in 'rg'. Injecting '${sep}' separator to prevent flag parsing errors... (Frictionless Recovery)\x1b[0m`);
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
