// @ts-nocheck
import { FLAGS_WITH_ARG_BY_TOOL, RG_VALUE_FLAGS, inspectCombinedShortFlag } from '../command-utils.js';
import { ENV_ASSIGN_RE, SYSTEM_WRAPPER_VALUE_FLAGS, normalizeToolBasename } from '../argv/tool-specs.js';
import type { ShellWordToken } from '../shell-ir/shell-parser.js';
import type { ExecPayload } from '../schema.js';
import { SHELL_BODY_CONTROL_PREFIXES, isWrapperConsumingShortCluster } from './repl-shell-quote-utils.js';
import { isKnownSearchLongFlagForTool, isKnownSearchShortFlagClusterForTool } from './search-flag-unpack.js';
import { getCachedPayloadShellIr, isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript } from './system-shell-routing.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;

const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);
const GREP_VALUE_FLAG_SET: ReadonlySet<string> = new Set(FLAGS_WITH_ARG_BY_TOOL['grep'] ?? []);
const SEARCH_TOOL_FAST_RE = /\b(?:rg|ripgrep|grep|egrep|fgrep)\b/i;
const SEARCH_TOOL_BASES: ReadonlySet<string> = new Set(['rg', 'ripgrep', 'grep', 'egrep', 'fgrep']);
const POS_ARG_WRAPPER_SET: ReadonlySet<string> = new Set(['timeout', 'chrt', 'taskset']);
const BUNDLED_FLAG_TOK_STICKY_RE = /-[a-zA-Z0-9_-]+(?:\s+\d+(?=\s+\S))?/y;
const NUMERIC_SEARCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-A', '-B', '-C', '-m', '--after-context', '--before-context', '--context', '--max-count',
  '-M', '--max-columns', '--max-depth', '--max-filesize', '-j', '--threads',
]);

function splitBundledFlagsAndPattern(inner: string, isRg: boolean): { flags: string; pattern: string } | null {
  const shortValFlags = isRg ? RG_VALUE_FLAG_SET : GREP_VALUE_FLAG_SET;
  let pos = 0;
  let flagsEnd = -1;
  while (pos < inner.length) {
    BUNDLED_FLAG_TOK_STICKY_RE.lastIndex = pos;
    const tokMatch = BUNDLED_FLAG_TOK_STICKY_RE.exec(inner);
    if (tokMatch === null) break;
    const tok = tokMatch[0];
    const wsInTok = tok.search(/\s/);
    const flagHead = wsInTok === -1 ? tok : tok.slice(0, wsInTok);
    let takesVal: boolean;
    if (flagHead.startsWith('--')) {
      const lowHead = flagHead.toLowerCase();
      if (!isKnownSearchLongFlagForTool(lowHead, isRg)) break;
      takesVal = shortValFlags.has(lowHead);
      if (takesVal && (wsInTok === -1 || !NUMERIC_SEARCH_VALUE_FLAGS.has(lowHead))) break;
    } else {
      if (!/^-[a-zA-Z0-9]+$/.test(flagHead)) break;
      if (!isKnownSearchShortFlagClusterForTool(flagHead, isRg)) break;
      const shortInfo = inspectCombinedShortFlag(isRg ? 'rg' : 'grep', flagHead, shortValFlags);
      if (shortInfo.hasAttachedValue || (shortInfo.takesSeparateValue && wsInTok === -1)) break;
      if (shortInfo.takesSeparateValue && !NUMERIC_SEARCH_VALUE_FLAGS.has(`-${flagHead.charAt(flagHead.length - 1)}`)) break;
      takesVal = shortInfo.takesSeparateValue;
    }
    const nextPos = pos + (takesVal ? tok.length : flagHead.length);
    let wsEnd = nextPos;
    while (wsEnd < inner.length && /\s/.test(inner[wsEnd] ?? '')) wsEnd++;
    if (wsEnd === nextPos || wsEnd >= inner.length) break;
    flagsEnd = nextPos;
    pos = wsEnd;
  }
  if (flagsEnd === -1) return null;
  const pattern = inner.slice(flagsEnd).trimStart();
  return pattern.length > 0 && !pattern.startsWith('-') ? { flags: inner.slice(0, flagsEnd), pattern } : null;
}

function findSegmentCommandHeadIndex(wordTokens: readonly ShellWordToken[]): number {
  let idx = 0;
  let activeWrap = '';
  let skippedPos = false;
  while (idx < wordTokens.length) {
    const tok = wordTokens[idx];
    if (tok === undefined) break;
    const decoded = tok.decoded;
    const low = decoded.toLowerCase();
    if (activeWrap.length > 0) {
      if (decoded === '--') { activeWrap = ''; idx++; continue; }
      if (decoded.startsWith('-')) {
        const wrapFlags = SYSTEM_WRAPPER_VALUE_FLAGS[activeWrap];
        const consumesNext = (!decoded.includes('=') && wrapFlags?.has(activeWrap === 'wsl' ? low : decoded) === true)
          || isWrapperConsumingShortCluster(activeWrap, decoded);
        idx += consumesNext ? 2 : 1;
        continue;
      }
      if (!skippedPos && POS_ARG_WRAPPER_SET.has(activeWrap)) { skippedPos = true; idx++; continue; }
      if ((activeWrap === 'sudo' || activeWrap === 'env') && ENV_ASSIGN_RE.test(decoded)) { idx++; continue; }
      activeWrap = '';
    }
    if (ENV_ASSIGN_RE.test(decoded) || SHELL_BODY_CONTROL_PREFIXES.has(low)) { idx++; continue; }
    const base = normalizeToolBasename(decoded);
    if (Object.hasOwn(SYSTEM_WRAPPER_VALUE_FLAGS, base)) {
      activeWrap = base;
      skippedPos = false;
      idx++;
      continue;
    }
    return idx;
  }
  return -1;
}

/**
 * [INTENT]: Unbundle quoted leading search flags (e.g. `rg "-i pattern"` -> `rg -i "pattern"`)
 * only at true command-head positions resolved via `parseShellProgram` so literal arguments to other commands stay intact.
 */
export function unbundleQuotedSearchFlags(payload: EvalPayload): void {
  const code = payload.code;
  if (!SEARCH_TOOL_FAST_RE.test(code) || (!code.includes('"-') && !code.includes("'-"))) return;
  if (!isCachedShellCommandScript(payload, code) && (isCachedJsOrTsCode(payload, code) || isCachedPythonCode(payload, code))) return;

  const evalInterp = normalizeToolBasename(payload.interpreter ?? '');
  const isPwsh = evalInterp === 'pwsh' || evalInterp === 'powershell';
  const ir = getCachedPayloadShellIr(payload, code, isPwsh, true, false);
  const splices: Array<{ start: number; end: number; replacement: string }> = [];

  for (const seg of ir.segments) {
    const headIdx = findSegmentCommandHeadIndex(seg.wordTokens);
    if (headIdx === -1) continue;
    const cmdTok = seg.wordTokens[headIdx];
    const argTok = seg.wordTokens[headIdx + 1];
    if (cmdTok === undefined || argTok === undefined) continue;
    const lowerTool = normalizeToolBasename(cmdTok.decoded);
    if (!SEARCH_TOOL_BASES.has(lowerTool)) continue;
    if (argTok.quoteKind !== 'single' && argTok.quoteKind !== 'double') continue;
    const q = argTok.raw[0];
    if ((q !== '"' && q !== "'") || argTok.raw.length < 3 || argTok.raw[argTok.raw.length - 1] !== q) continue;
    const rawInner = argTok.raw.slice(1, -1);
    if (!rawInner.startsWith('-') || rawInner.includes('\r') || rawInner.includes('\n')) continue;
    const isRg = lowerTool === 'rg' || lowerTool === 'ripgrep';
    const parsed = splitBundledFlagsAndPattern(rawInner, isRg);
    if (parsed === null) continue;
    splices.push({
      start: argTok.span.start,
      end: argTok.span.end,
      replacement: `${parsed.flags} ${q}${parsed.pattern}${q}`,
    });
  }

  if (splices.length === 0) return;
  let updated = '';
  let last = 0;
  for (const sp of splices) {
    if (sp.start < last || sp.end > code.length) continue;
    updated += code.slice(last, sp.start) + sp.replacement;
    last = sp.end;
  }
  payload.code = `${updated}${code.slice(last)}`;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected bundled search flags and pattern inside quotes in eval code. Unbundling flags... (Frictionless Recovery)${ANSI_RESET}`);
}

function findStrictQuotedEnd(input: string, openIdx: number, quote: string): number {
  let i = openIdx + 1;
  while (i < input.length) {
    const inner = input[i];
    if (inner === '\\' && quote !== "'" && i + 1 < input.length) { i += 2; continue; }
    if (inner === quote) return i + 1;
    i++;
  }
  return -1;
}

function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

/**
 * [INTENT]: Escape-aware quote-strict shell segment tokenizer so \" and nested quotes never lose delimiters across rewrites.
 */
export function tokenizeShellSpansStrict(input: string): Array<{ raw: string; start: number; end: number }> | null {
  const spans: Array<{ raw: string; start: number; end: number }> = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && isAsciiWs(input.charCodeAt(i))) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !isAsciiWs(input.charCodeAt(i))) {
      const ch = input[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const end = findStrictQuotedEnd(input, i, ch);
        if (end === -1) return null;
        i = end;
        continue;
      }
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      i++;
    }
    spans.push({ raw: input.slice(start, i), start, end: i });
  }
  return spans;
}

export function shellTokens(rest: string): string[] | null {
  const spans = tokenizeShellSpansStrict(rest);
  return spans !== null ? spans.map(s => s.raw) : null;
}

export function rebuildSegmentWithTokenReplacement(segment: string, tokenIdx: number, replacement: string): string {
  const spans = tokenizeShellSpansStrict(segment);
  if (spans === null) return segment;
  const outParts: string[] = [];
  let lastEnd = 0;
  for (let idx = 0; idx < spans.length; idx++) {
    const span = spans[idx];
    if (span === undefined) continue;
    const gap = segment.slice(lastEnd, span.start);
    if (idx === tokenIdx) {
      if (replacement.length > 0) outParts.push(gap, replacement);
    } else {
      const needSpace = outParts.length > 0 && gap.length === 0 && lastEnd > 0;
      outParts.push(needSpace ? ' ' : gap, span.raw);
    }
    lastEnd = span.end;
  }
  const tail = segment.slice(lastEnd).trimEnd();
  if (tail.length > 0) outParts.push(tail);
  return outParts.join('').trim();
}

export function isRedirectionToken(token: string): boolean {
  return /^(?:\d*>>?|\d*<|<&|>&|&>>?)/.test(token);
}

export function stripTokenQuotes(token: string): string {
  if (token.length < 2) return token;
  const first = token.charCodeAt(0);
  const last = token.charCodeAt(token.length - 1);
  if (first === last && (first === 39 || first === 34 || first === 96)) {
    return token.slice(1, -1);
  }
  return token;
}
