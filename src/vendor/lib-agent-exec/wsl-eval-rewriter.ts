// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { ENV_ASSIGN_RE, SYSTEM_WRAPPER_CHAIN_SET } from './argv/tool-specs.js';
import { unwrapCommandWrapperChain } from './argv/wrapper-unwrapper.js';
import { convertToWslPath } from './command-utils.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { buildNonCodeSpans, findSpanContaining, isIndexInSpans } from './quote-spans.js';
import { scanPosixHeredocSpans } from './shell-ir/shell-heredoc.js';
import { parseShellProgram } from './shell-ir/shell-parser.js';
import { findDoubleQuotedBacktickEnd, findDoubleQuotedParenSubstEnd } from './shell-ir/shell-subst.js';

const SLASH_COMMENT_LINE_RE = /^(\s*)\/\/(.*)$/;
const WSL_WIN_BACKSLASH_PATH_RE = /\b([a-zA-Z]):\\[^\s"'`;&|)]*/g;
const WSL_WIN_FORWARD_PATH_RE = /(?<![${a-zA-Z0-9_:])\b([a-zA-Z]):\/+[^\s"'`;&|)]*/g;
const WSL_REL_BACKSLASH_RE = /(^|[\s"'`=])(?:\.{1,2}|[a-zA-Z0-9_.-]+)\\[a-zA-Z0-9_.\-\\/]+/g;
const ESCAPED_DOT_DASH_SEG_RE = /^[a-zA-Z0-9_-]+\\[.-][a-zA-Z0-9_.-]*$/;
const HAS_SLASH_COMMENT_LINE_RE = /^[ \t\v\f\r]*\/\//m;
const WSLPATH_PREFILTER_RE = /wslpath/i;
const MAX_WSLPATH_SUBST_DEPTH = 16;

function isWslpathSegment(argv: readonly string[]): boolean {
  let cmdIdx = 0;
  while (cmdIdx < argv.length && ENV_ASSIGN_RE.test(argv[cmdIdx] ?? '')) cmdIdx++;
  const rawCmd = argv[cmdIdx];
  if (rawCmd === undefined || rawCmd.length === 0) return false;
  const base = path.posix.basename(rawCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (base === 'wslpath') return true;
  if (!SYSTEM_WRAPPER_CHAIN_SET.has(base)) return false;
  let hasWslpathArg = false;
  for (let i = cmdIdx + 1; i < argv.length; i++) {
    const a = argv[i];
    if (a !== undefined && WSLPATH_PREFILTER_RE.test(a)) { hasWslpathArg = true; break; }
  }
  if (!hasWslpathArg) return false;
  const unwrapped = unwrapCommandWrapperChain(base, argv.slice(cmdIdx + 1), 'exec-only');
  return unwrapped.wasUnwrapped && unwrapped.cmdBasename.replace(/\.exe$/, '') === 'wslpath';
}

function scanWordTokenForWslpathSubst(
  raw: string,
  tokenStart: number,
  depth: number,
  out: { start: number; end: number }[],
): void {
  if (!WSLPATH_PREFILTER_RE.test(raw)) return;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && !inSingle) { i++; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (inSingle) continue;
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] !== '(') {
      const endIdx = findDoubleQuotedParenSubstEnd(raw, i + 2);
      if (endIdx > i + 2) {
        collectWslpathSpansRecursive(raw.slice(i + 2, endIdx), tokenStart + i + 2, depth + 1, out);
        i = endIdx;
      }
    } else if (ch === '`') {
      const endIdx = findDoubleQuotedBacktickEnd(raw, i + 1);
      if (endIdx > i + 1) {
        collectWslpathSpansRecursive(raw.slice(i + 1, endIdx), tokenStart + i + 1, depth + 1, out);
        i = endIdx;
      }
    }
  }
}

function collectWslpathSpansRecursive(
  source: string,
  baseOffset: number,
  depth: number,
  out: { start: number; end: number }[],
): void {
  if (depth > MAX_WSLPATH_SUBST_DEPTH || !WSLPATH_PREFILTER_RE.test(source)) return;
  const ir = parseShellProgram(source, 'posix', { lineContinuationsStripped: true, normalizeVariables: false });
  for (const seg of ir.segments) {
    if (isWslpathSegment(seg.argv)) {
      out.push({ start: baseOffset + seg.span.start, end: baseOffset + seg.span.end });
      continue;
    }
    for (const tok of seg.wordTokens) {
      scanWordTokenForWslpathSubst(tok.raw, baseOffset + tok.span.start, depth, out);
    }
    for (const redir of seg.redirections) {
      if (redir.target !== undefined) {
        scanWordTokenForWslpathSubst(redir.target.raw, baseOffset + redir.target.span.start, depth, out);
      }
    }
  }
}

function coalesceSortedSpans(spans: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const coalesced: { start: number; end: number }[] = [];
  for (const sp of spans) {
    const prev = coalesced[coalesced.length - 1];
    if (prev !== undefined && sp.start <= prev.end) {
      if (sp.end > prev.end) prev.end = sp.end;
    } else {
      coalesced.push({ start: sp.start, end: sp.end });
    }
  }
  return coalesced;
}

// [INTENT]: Collect sorted, disjoint character spans of `wslpath` invocations (including nested `$(wslpath ...)`
// substitutions and redirection targets) so WSL2 eval path rewriting never pre-converts Windows paths passed to `wslpath`.
function collectWslpathSpans(code: string): { start: number; end: number }[] {
  if (!WSLPATH_PREFILTER_RE.test(code)) return [];
  const spans: { start: number; end: number }[] = [];
  collectWslpathSpansRecursive(code, 0, 0, spans);
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return coalesceSortedSpans(spans);
}

// [INVARIANT]: Blank heredoc bodies (preserving newlines & offsets) via canonical scanPosixHeredocSpans
// before buildNonCodeSpans so quotes inside hyphenated or multi-heredoc blocks never skew span boundaries.
function maskPosixHeredocBodies(code: string, heredocs: readonly { start: number; end: number }[]): string {
  if (heredocs.length === 0) return code;
  let out = '';
  let last = 0;
  for (const hd of heredocs) {
    if (hd.start > last) out += code.slice(last, hd.start);
    out += code.slice(hd.start, hd.end).replace(/[^\n]/g, ' ');
    last = hd.end;
  }
  if (last < code.length) out += code.slice(last);
  return out;
}

function pushCoalescedSpan(merged: { start: number; end: number }[], sp: { start: number; end: number }): void {
  const prev = merged[merged.length - 1];
  if (prev !== undefined && sp.start <= prev.end) {
    if (sp.end > prev.end) prev.end = sp.end;
  } else {
    merged.push({ start: sp.start, end: sp.end });
  }
}

function mergeSortedSpans(
  a: readonly { start: number; end: number }[],
  b: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const merged: { start: number; end: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i];
    const right = b[j];
    if (left !== undefined && (right === undefined || left.start <= right.start)) {
      pushCoalescedSpan(merged, left);
      i++;
    } else if (right !== undefined) {
      pushCoalescedSpan(merged, right);
      j++;
    }
  }
  while (i < a.length) {
    const left = a[i++];
    if (left !== undefined) pushCoalescedSpan(merged, left);
  }
  while (j < b.length) {
    const right = b[j++];
    if (right !== undefined) pushCoalescedSpan(merged, right);
  }
  return merged;
}

function rewriteShCommentsOutsideHeredocsAndQuotes(code: string): string {
  if (!HAS_SLASH_COMMENT_LINE_RE.test(code)) return code;
  const heredocs = scanPosixHeredocSpans(code, { ignoreLeadingSlashComments: true });
  const maskedForSpans = maskPosixHeredocBodies(code, heredocs);
  const spans = buildNonCodeSpans(maskedForSpans, {
    includeHashComments: true,
    includeSlashComments: true,
    includeRegexLiterals: false,
    allowMultilineQuotes: true,
    noSingleQuoteEscape: true,
    respectOpenQuoteEscapes: true,
    ansiCSingleQuoteEscapes: true,
  });
  const lines = code.split('\n');
  let offset = 0;
  let hdIdx = 0;
  let changed = false;
  const rewrittenLines: string[] = [];

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    while (hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= lineStart) hdIdx++;
    const activeHd = heredocs[hdIdx];
    if (activeHd !== undefined && lineStart >= activeHd.start && lineStart < activeHd.end) {
      rewrittenLines.push(line);
      continue;
    }
    const trimmedMatch = line.match(SLASH_COMMENT_LINE_RE);
    if (trimmedMatch !== null) {
      const slashOffset = lineStart + (trimmedMatch[1]?.length ?? 0);
      const span = findSpanContaining(spans, slashOffset);
      if (span === undefined || (maskedForSpans[span.start] === '/' && maskedForSpans[span.start + 1] === '/')) {
        changed = true;
        rewrittenLines.push(`${trimmedMatch[1]}#${trimmedMatch[2]}`);
        continue;
      }
    }
    rewrittenLines.push(line);
  }
  return changed ? rewrittenLines.join('\n') : code;
}

// [INTENT]: Rewrite Windows absolute drive paths (outside comments and .sh wslpath calls), relative backslash paths (outside quotes, comments, heredocs, and .sh wslpath calls), and .sh C-style // comments (outside quotes and heredoc bodies) in WSL2 eval scripts.
export function rewriteWslEvalPathsAndComments(codeToExecute: string, ext: string, cwd: string): string {
  let code = codeToExecute.replace(/\r\n/g, '\n');
  const isShOrPy = ext === '.sh' || ext === '.py';
  const spanOpts = {
    includeHashComments: isShOrPy,
    includeSlashComments: !isShOrPy,
    includeRegexLiterals: ext === '.js' || ext === '.ts',
    allowMultilineQuotes: ext === '.sh',
    noSingleQuoteEscape: ext === '.sh',
    respectOpenQuoteEscapes: ext === '.sh',
    ansiCSingleQuoteEscapes: ext === '.sh',
  };
  let cachedHeredocs: ReturnType<typeof scanPosixHeredocSpans> | null = null;
  const getHeredocs = (): ReturnType<typeof scanPosixHeredocSpans> => {
    if (cachedHeredocs === null) {
      cachedHeredocs = ext === '.sh' ? scanPosixHeredocSpans(code, { ignoreLeadingSlashComments: true }) : [];
    }
    return cachedHeredocs;
  };
  let cachedSpans: ReturnType<typeof buildNonCodeSpans> | null = null;
  const getSpans = (): ReturnType<typeof buildNonCodeSpans> => {
    if (cachedSpans === null) {
      const heredocs = getHeredocs();
      const sourceForSpans = heredocs.length > 0 ? maskPosixHeredocBodies(code, heredocs) : code;
      cachedSpans = buildNonCodeSpans(sourceForSpans, spanOpts);
    }
    return cachedSpans;
  };
  let cachedWslpathSpans: { start: number; end: number }[] | null = null;
  const getWslpathSpans = (): { start: number; end: number }[] => {
    if (cachedWslpathSpans === null) {
      cachedWslpathSpans = ext === '.sh' ? collectWslpathSpans(code) : [];
    }
    return cachedWslpathSpans;
  };
  if (code.includes(':\\')) {
    const replaced = code.replace(WSL_WIN_BACKSLASH_PATH_RE, (m, _d: string, offset: number) => {
      const span = findSpanContaining(getSpans(), offset);
      if (span !== undefined && (code[span.start] === '#' || code[span.start] === '/')) return m;
      if (isIndexInSpans(getWslpathSpans(), offset)) return m;
      return convertToWslPath(m);
    });
    if (replaced !== code) { code = replaced; cachedSpans = null; cachedHeredocs = null; cachedWslpathSpans = null; }
  }
  if (code.includes(':/')) {
    const replaced = code.replace(WSL_WIN_FORWARD_PATH_RE, (m, _d: string, offset: number) => {
      const span = findSpanContaining(getSpans(), offset);
      if (span !== undefined && (code[span.start] === '#' || code[span.start] === '/')) return m;
      if (isIndexInSpans(getWslpathSpans(), offset)) return m;
      return convertToWslPath(m);
    });
    if (replaced !== code) { code = replaced; cachedSpans = null; cachedHeredocs = null; cachedWslpathSpans = null; }
  }
  if (code.includes('\\')) {
    let relSpans: { start: number; end: number }[] | null = null;
    // [INVARIANT]: Rewrite `seg\.ext`/`seg\-ext` tokens only when the resolved path exists on disk (4096-entry cache).
    // Check `offset + lead.length` (not match start `offset`) so a leading `\n` right before a heredoc body stays excluded.
    let dotDashExistsCache: Map<string, boolean> | undefined;
    code = code.replace(WSL_REL_BACKSLASH_RE, (m, lead: string, offset: number) => {
      if (relSpans === null) {
        const heredocs = getHeredocs();
        relSpans = heredocs.length > 0 ? mergeSortedSpans(getSpans(), heredocs) : getSpans();
        const wpSpans = getWslpathSpans();
        if (wpSpans.length > 0) relSpans = mergeSortedSpans(relSpans, wpSpans);
      }
      if (isIndexInSpans(relSpans, offset + lead.length)) return m;
      const core = m.slice(lead.length);
      if (ESCAPED_DOT_DASH_SEG_RE.test(core)) {
        dotDashExistsCache ??= new Map();
        let exists = dotDashExistsCache.get(core);
        if (exists === undefined) {
          if (dotDashExistsCache.size >= 4096) dotDashExistsCache.clear();
          exists = !(process.platform === 'win32' && hasUnsafeWin32PathSyntax(core)) && fs.existsSync(path.resolve(cwd, core));
          dotDashExistsCache.set(core, exists);
        }
        if (!exists) return m;
      }
      return m.replace(/\\/g, '/');
    });
  }
  return ext === '.sh' ? rewriteShCommentsOutsideHeredocsAndQuotes(code) : code;
}
