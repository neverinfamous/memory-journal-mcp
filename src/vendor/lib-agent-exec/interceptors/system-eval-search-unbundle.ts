// @ts-nocheck
import { FLAGS_WITH_ARG_BY_TOOL, RG_VALUE_FLAGS, inspectCombinedShortFlag } from '../command-utils.js';
import { ENV_ASSIGN_RE, SYSTEM_WRAPPER_VALUE_FLAGS, normalizeToolBasename } from '../argv/tool-specs.js';
import type { ShellWordToken } from '../shell-ir/shell-parser.js';
import type { ExecPayload } from '../schema.js';
import { SHELL_BODY_CONTROL_PREFIXES, isWrapperConsumingShortCluster } from './repl-shell-quote-utils.js';
import { isKnownSearchLongFlagForTool } from './search-flag-unpack.js';
import { getCachedPayloadShellIr, isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript } from './system-shell-routing.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;

const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);
const GREP_VALUE_FLAG_SET: ReadonlySet<string> = new Set(FLAGS_WITH_ARG_BY_TOOL['grep'] ?? []);
const SEARCH_TOOL_FAST_RE = /\b(?:rg|ripgrep|grep|egrep|fgrep)\b/i;
const SEARCH_TOOL_BASES: ReadonlySet<string> = new Set(['rg', 'ripgrep', 'grep', 'egrep', 'fgrep']);
const POS_ARG_WRAPPER_SET: ReadonlySet<string> = new Set(['timeout', 'chrt', 'taskset']);
const BUNDLED_FLAG_TOK_STICKY_RE = /-[a-zA-Z0-9_-]+(?:\s+\d+(?=\s+\S))?/y;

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
      if (takesVal && wsInTok === -1) break;
    } else {
      if (!/^-[a-zA-Z0-9]+$/.test(flagHead)) break;
      const shortInfo = inspectCombinedShortFlag(isRg ? 'rg' : 'grep', flagHead, shortValFlags);
      if (shortInfo.hasAttachedValue || (shortInfo.takesSeparateValue && wsInTok === -1)) break;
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
    const base = low.replace(/\.exe$/, '');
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

  const ir = getCachedPayloadShellIr(payload, code, false, true, false);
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
