// @ts-nocheck
import path from 'node:path';
import { ENV_ASSIGN_RE, POSIX_SHELL_BASE_SET, SYSTEM_WRAPPER_VALUE_FLAGS, readEnvSplitFlagValue } from '../argv/tool-specs.js';
import {
  classifyTasksetFlag,
  isWrapperConsumingShortCluster,
  resolveWrapperDoubleDashIndex,
} from '../argv/wrapper-helpers.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { POSIX_SHELL_CLUSTER_C_RE } from './repl-help-flags.js';
import { stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { parseShellProgram } from '../shell-ir/shell-parser.js';
import {
  decodeAnsiCString,
  findDoubleQuotedBacktickEnd,
  findPwshDoubleQuotedParenSubstEnd,
  unescapeDoubleQuotedInner,
} from '../shell-ir/shell-subst.js';
import {
  POSIX_SHELL_SPAN_OPTS,
  PWSH_SHELL_SPAN_OPTS,
  splitPwshUnquotedSegments,
  splitUnquotedShellSegments,
} from './repl-segment-splitter.js';

import {
  type HerestrPrefixTokens,
  type ShellSegmentToken,
  consumeAnsiCSingleQuoted,
  tokenizeHerestrPrefix,
  tokenizeShellSegment,
  tokenizeShellSegmentDetailed,
} from '../shell-ir/shell-segment-tokenizer.js';

export {
  POSIX_SHELL_SPAN_OPTS,
  PWSH_SHELL_SPAN_OPTS,
  splitPwshUnquotedSegments,
  splitUnquotedShellSegments,
  decodeAnsiCString,
  findDoubleQuotedBacktickEnd,
  findPwshDoubleQuotedParenSubstEnd,
  stripPwshLineContinuations,
  unescapeDoubleQuotedInner,
  consumeAnsiCSingleQuoted,
  tokenizeHerestrPrefix,
  tokenizeShellSegment,
  tokenizeShellSegmentDetailed,
  type HerestrPrefixTokens,
  type ShellSegmentToken,
};

const POSIX_O_CLUSTER_RE = /^[-+][a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const POSIX_SHELL_CLUSTER_S_RE = /^-[a-zA-Z]*s/;
const POSIX_STDIN_BARE_REDIR_RE = /^(?:\d+|&|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>?|>\||<>|<&|>&|<)$/;
const POSIX_STDIN_REDIR_RE = /^(?:\d+|&|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>?|>\||<>|<&|>&|<)/;
const POSIX_STDIN_PATH_SET: ReadonlySet<string> = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0', '/proc/thread-self/fd/0']);

function isPosixStdinDevicePath(tok: string): boolean {
  return tok.startsWith('/') && POSIX_STDIN_PATH_SET.has(path.posix.normalize(tok));
}

const RAW_HERESTR_FD_PREFIX_RE = /^(?:\d*|(?:[0-9]+|&)?(?:>>?|<>|<&|>&)\S*)$/;

export function resolveRawHerestrPrefix(
  rawSegPrefix: string,
): { checkToks: string[]; checkLimit: number; gluedPrefix: string } | null {
  const { tokens, endsWithUnescapedWs } = tokenizeHerestrPrefix(rawSegPrefix);
  const last = tokens[tokens.length - 1];
  if (last === undefined) return null;
  const hereIdx = last.hasUnquotedRedir ? last.text.indexOf('<<<') : -1;
  if (hereIdx !== -1) {
    if (!RAW_HERESTR_FD_PREFIX_RE.test(last.text.slice(0, hereIdx))) return null;
    const gluedPrefix = last.text.slice(hereIdx + 3);
    if (endsWithUnescapedWs && gluedPrefix.length > 0) return null;
    return { checkToks: tokens.map(t => t.text), checkLimit: tokens.length - 1, gluedPrefix };
  }
  if (!endsWithUnescapedWs && tokens.length >= 2) {
    const prev = tokens[tokens.length - 2];
    if (prev !== undefined && prev.hasUnquotedRedir) {
      const pIdx = prev.text.indexOf('<<<');
      if (pIdx !== -1 && pIdx === prev.text.length - 3 && RAW_HERESTR_FD_PREFIX_RE.test(prev.text.slice(0, pIdx)) && !last.hasUnquotedRedir) {
        return { checkToks: tokens.map(t => t.text), checkLimit: tokens.length - 2, gluedPrefix: last.text };
      }
    }
  }
  return null;
}

function consumeDoubleQuotedTail(
  text: string,
  openQuoteIdx: number,
  findDqEnd?: (body: string, openIdx: number) => number,
): { decoded: string; nextIdx: number } {
  if (findDqEnd !== undefined) {
    const endIdx = findDqEnd(text, openQuoteIdx);
    const innerEnd = endIdx > openQuoteIdx + 1 && text[endIdx - 1] === '"' ? endIdx - 1 : endIdx;
    return {
      decoded: unescapeDoubleQuotedInner(text.slice(openQuoteIdx + 1, innerEnd)),
      nextIdx: endIdx,
    };
  }
  let rawEnd = text.length;
  let esc = false;
  for (let i = openQuoteIdx + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { rawEnd = i; break; }
  }
  return {
    decoded: unescapeDoubleQuotedInner(text.slice(openQuoteIdx + 1, rawEnd)),
    nextIdx: rawEnd < text.length ? rawEnd + 1 : text.length,
  };
}

export interface HerestringTailScanners {
  readonly findDqEnd?: (body: string, openIdx: number) => number;
  readonly findParamEnd?: (body: string, contentStart: number) => number;
  readonly findParenEnd?: (body: string, contentStart: number) => number;
  readonly findBacktickEnd?: (body: string, contentStart: number) => number;
}

function isHerestrTailStopCode(c: number): boolean {
  return c === 32 || c === 9 || c === 13 || c === 10 || c === 11 || c === 12 || c === 59 || c === 124 || c === 38 || c === 40 || c === 41 || c === 123 || c === 125 || c === 60 || c === 62;
}

/** [INTENT]: Scan a quote-aware glued here-string word tail across adjacent quotes/escapes before command tokens. */
// [BOUNDARY]: `rest` is intentionally empty when `startOffset !== 0`; offset callers must slice from `restStart`.
export function scanGluedHerestringTail(
  segTail: string,
  scanners?: HerestringTailScanners,
  startOffset = 0,
): { decodedTail: string; rest: string; restStart: number; firstSpanEnd: number } {
  const parts: string[] = [];
  let plainStart = -1;
  let firstSpanEnd = -1;
  let i = startOffset;
  const flushPlain = (end: number): void => {
    if (plainStart !== -1 && end > plainStart) parts.push(segTail.slice(plainStart, end));
    plainStart = -1;
  };
  while (i < segTail.length) {
    const ch = segTail.charAt(i);
    if (ch === '$' && segTail[i + 1] === '{' && scanners?.findParamEnd !== undefined) {
      flushPlain(i);
      const end = scanners.findParamEnd(segTail, i + 2);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      parts.push(segTail.slice(i, nextIdx));
      i = nextIdx;
      continue;
    }
    if (ch === '$' && segTail[i + 1] === '(' && scanners?.findParenEnd !== undefined) {
      flushPlain(i);
      const end = scanners.findParenEnd(segTail, i + 2);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      parts.push(segTail.slice(i, nextIdx));
      i = nextIdx;
      continue;
    }
    if (ch === '`' && scanners?.findBacktickEnd !== undefined) {
      flushPlain(i);
      const end = scanners.findBacktickEnd(segTail, i + 1);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      parts.push(segTail.slice(i, nextIdx));
      i = nextIdx;
      continue;
    }
    if (isHerestrTailStopCode(segTail.charCodeAt(i))) break;
    if (ch === "'") {
      flushPlain(i);
      const closeIdx = segTail.indexOf("'", i + 1);
      const endIdx = closeIdx === -1 ? segTail.length : closeIdx;
      if (endIdx > i + 1) parts.push(segTail.slice(i + 1, endIdx));
      i = closeIdx === -1 ? segTail.length : closeIdx + 1;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '$' && segTail[i + 1] === "'") {
      flushPlain(i);
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(segTail, i + 2);
      parts.push(decoded);
      i = nextIdx + 1;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '"' || (ch === '$' && segTail[i + 1] === '"')) {
      flushPlain(i);
      const { decoded, nextIdx } = consumeDoubleQuotedTail(segTail, ch === '$' ? i + 1 : i, scanners?.findDqEnd);
      parts.push(decoded);
      i = nextIdx;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '\\') {
      flushPlain(i);
      if (i + 1 < segTail.length) parts.push(segTail.charAt(i + 1));
      i += 2;
      continue;
    }
    if (plainStart === -1) plainStart = i;
    i++;
  }
  flushPlain(i);
  const decodedTail = parts.length === 1 ? (parts[0] ?? '') : parts.join('');
  return { decodedTail, rest: startOffset === 0 ? segTail.slice(i) : '', restStart: i, firstSpanEnd };
}

const HEREDOC_SHELL_PREFILTER_RE = /\b(?:bash|sh|zsh|ash|dash)\b/i;

function isPosixShellHeredocTokens(tokens: readonly string[], depth = 0): boolean {
  if (depth >= 8) return false;
  let activeWrap = '';
  let skippedPos = false;
  let sawPid = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? '';
    if (activeWrap.length > 0) {
      if (t === '--') {
        i = resolveWrapperDoubleDashIndex(activeWrap, tokens, i, skippedPos, sawPid) - 1;
        activeWrap = '';
        continue;
      }
      if (activeWrap === 'env') {
        const split = readEnvSplitFlagValue(t, tokens[i + 1]);
        if (split !== null) {
          const combined = [...tokenizeEnvSplitString(split.value), ...tokens.slice(i + (split.consumesNext ? 2 : 1))];
          return isPosixShellHeredocTokens(['env', ...combined], depth + 1);
        }
      }
      if (t.startsWith('-')) {
        if (activeWrap === 'command' && (t === '-v' || t === '-V' || (!t.startsWith('--') && /[vV]/.test(t.slice(1))))) return false;
        const tsFlag = activeWrap === 'taskset' ? classifyTasksetFlag(t) : 'none';
        if (tsFlag === 'pid' || (activeWrap === 'chrt' && (t === '-p' || t === '--pid'))) sawPid = true;
        else if (tsFlag === 'cpu-attached') { skippedPos = true; continue; }
        const wrapTok = activeWrap === 'wsl' ? t.toLowerCase() : t;
        if ((!t.includes('=') && SYSTEM_WRAPPER_VALUE_FLAGS[activeWrap]?.has(wrapTok) === true) || isWrapperConsumingShortCluster(activeWrap, t)) i++;
        continue;
      }
      if (!skippedPos && (activeWrap === 'timeout' || activeWrap === 'chrt' || activeWrap === 'taskset') && (activeWrap === 'timeout' || !sawPid)) { skippedPos = true; continue; }
      if ((activeWrap === 'sudo' || activeWrap === 'env') && ENV_ASSIGN_RE.test(t)) continue;
      activeWrap = '';
    }
    if (ENV_ASSIGN_RE.test(t)) continue;
    const base = t.slice(Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\')) + 1).toLowerCase().replace(/\.exe$/, '');
    if (Object.hasOwn(SYSTEM_WRAPPER_VALUE_FLAGS, base) || base === 'command' || base === 'builtin') { activeWrap = base; skippedPos = false; sawPid = false; continue; }
    if (!POSIX_SHELL_BASE_SET.has(base)) return false;
    return isPosixShellStdinReaderArgs(tokens, i + 1);
  }
  return false;
}

// [INTENT]: True when a POSIX shell invocation reads commands from stdin (skips redirection tokens even after `--`; rejects `-c`/`--command`, `--help`/`--version`, and script operands unless `-s` is set or operand normalizes to a stdin device path).
export function isPosixShellStdinReaderArgs(args: readonly string[], startIdx = 0, endIdx = args.length): boolean {
  let readStdin = false;
  let endOfOptions = false;
  const start = startIdx < 0 ? 0 : startIdx;
  const limit = endIdx < args.length ? endIdx : args.length;
  for (let k = start; k < limit; k++) {
    const a = args[k] ?? '';
    if (a.includes('<') || a.includes('>')) {
      if (POSIX_STDIN_BARE_REDIR_RE.test(a)) { k++; continue; }
      if (POSIX_STDIN_REDIR_RE.test(a)) continue;
    }
    if (endOfOptions) return readStdin || isPosixStdinDevicePath(a);
    if (a === '--') { endOfOptions = true; continue; }
    if (a === '--help' || a === '--version') return false;
    if (a === '-o' || a === '+o' || a === '-O' || a === '+O' || a === '--rcfile' || a === '--init-file') { k++; continue; }
    if (a === '-c' || a === '--command' || a.startsWith('--command=') || POSIX_SHELL_CLUSTER_C_RE.test(a)) return false;
    if ((a.startsWith('-') || a.startsWith('+')) && !a.startsWith('--') && a.length >= 2) {
      if (POSIX_SHELL_CLUSTER_S_RE.test(a)) readStdin = true;
      if (POSIX_O_CLUSTER_RE.test(a)) k++;
      continue;
    }
    if (!a.startsWith('-') && !a.startsWith('+')) return readStdin || isPosixStdinDevicePath(a);
  }
  return true;
}

// [INTENT]: Unwraps system wrappers (incl. env -S), rejects command -v/-V and -c/--command, and honors -s to detect POSIX shell heredocs executing stdin.
export function isPosixShellHeredocHeader(header: string): boolean {
  if (!header.includes("'") && !header.includes('"') && !header.includes('\\') && !HEREDOC_SHELL_PREFILTER_RE.test(header)) {
    return false;
  }
  const ir = parseShellProgram(header, 'posix');
  const tokens = ir.segments[ir.segments.length - 1]?.argv ?? [];
  return isPosixShellHeredocTokens(tokens, 0);
}
