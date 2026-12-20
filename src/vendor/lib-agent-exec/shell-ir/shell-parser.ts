// @ts-nocheck
/**
 * [INTENT]: Command-level Shell IR parser consuming `lexShell` tokens into structured
 * `ShellSegmentIR[]` commands, parsed redirections, pipeline stdin flags, and nested substitutions.
 */
import {
  type ShellDialect,
  type ShellNestedSource,
  type ShellRedirOp,
  type ShellSpan,
  type ShellToken,
  type ShellWordToken,
  lexShell,
} from './shell-lexer.js';
import {
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
  stripPwshNonDelimBacktickEscapes,
} from './shell-subst.js';
import { type PosixHeredocSpan, scanPosixHeredocSpans, stripShellCommentsAndContinuations } from './shell-heredoc.js';

export type { ShellDialect, ShellNestedSource, ShellRedirOp, ShellSpan, ShellToken, ShellWordToken };

export interface ShellRedirectionIR {
  readonly fd: string;
  readonly op: ShellRedirOp;
  readonly rawOp: string;
  readonly target?: ShellWordToken;
  readonly readsStdin: boolean;
}

export interface ShellSegmentIR {
  readonly rawText: string;
  readonly argv: readonly string[];
  readonly rawArgv: readonly string[];
  readonly wordTokens: readonly ShellWordToken[];
  readonly redirections: readonly ShellRedirectionIR[];
  readonly hasUpstreamPipeStdin: boolean;
  readonly hasStdinRedirection: boolean;
  readonly span: ShellSpan;
}

export interface ShellParseOptions {
  readonly lineContinuationsStripped?: boolean;
  readonly normalizeVariables?: boolean;
}

export interface ShellProgramIR {
  readonly dialect: ShellDialect;
  readonly commentStrippedBody: string;
  readonly normalizedBody: string;
  readonly nonCodeSpans: readonly ShellSpan[];
  readonly segments: readonly ShellSegmentIR[];
  readonly nestedSources: readonly ShellNestedSource[];
}

const STDIN_REDIR_OPS: ReadonlySet<ShellRedirOp> = new Set(['<', '<<<', '<<', '<<-', '<&', '<>']);
const IFS_PARAM_RE = /^IFS(?=$|[:}\-+?=])/;
const PARAM_FALLBACK_RE = /^(?:!?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?|\d+|[@*?#$!-]):?([-+=?])([\s\S]*)$/;
const ALT_WORD_CHAR_RE = /[A-Za-z0-9_-]/;
const POSIX_IDENT_START_RE = /[A-Za-z_]/;
const POSIX_IDENT_CHAR_RE = /[A-Za-z0-9_]/;
const POSIX_GLUED_SPECIAL_RE = /^[@*!1-9]$/;
const POSIX_WORD_BOUND_RE = /^[\s;|&()`<>]$/;

function skipAnsiCSingleQuote(text: string, idx: number): number {
  let k = idx;
  while (k < text.length) {
    if (text[k] === '\\') { k += 2; continue; }
    if (text[k] === "'") return k;
    k++;
  }
  return text.length - 1;
}

function skipSingleQuote(text: string, idx: number): number {
  let k = idx + 1;
  while (k < text.length && text[k] !== "'") k++;
  return k < text.length ? k : text.length - 1;
}

function buildParamSubstCloseMapInto(
  text: string,
  startIdx: number,
  endIdx: number,
  map: Map<number, number>,
  depth: number,
): void {
  const stack: Array<{ paramStart: number; braceDepth: number }> = [];
  for (let i = startIdx; i < endIdx; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && text[i + 1] === "'") { i = skipAnsiCSingleQuote(text, i + 2); continue; }
    if (ch === "'") { i = skipSingleQuote(text, i); continue; }
    if (ch === '"') { i = findDoubleQuotedEndWithSubst(text, i, false) - 1; continue; }
    if (ch === '`') { i = findDoubleQuotedBacktickEnd(text, i + 1); continue; }
    if (ch === '$' && text[i + 1] === '(') {
      const parenEnd = findDoubleQuotedParenSubstEnd(text, i + 2, 0, false);
      if (depth < 8) buildParamSubstCloseMapInto(text, i + 2, Math.min(parenEnd, endIdx), map, depth + 1);
      i = parenEnd;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') { stack.push({ paramStart: i + 2, braceDepth: 0 }); i++; continue; }
    const top = stack[stack.length - 1];
    if (top === undefined) continue;
    if (ch === '{') { top.braceDepth++; continue; }
    if (ch !== '}') continue;
    if (top.braceDepth > 0) { top.braceDepth--; continue; }
    map.set(top.paramStart, i);
    stack.pop();
  }
}

function buildParamSubstCloseMap(text: string, startIdx: number): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  buildParamSubstCloseMapInto(text, startIdx, text.length, map, 0);
  return map;
}

function expandDollarAt(
  text: string,
  i: number,
  depth: number,
  dropGluedPlus = false,
  unclosedCache?: { map?: ReadonlyMap<number, number> },
): { endIdx: number; replacement: string } | null {
  if (text[i + 1] === '(') {
    let j = i + 2;
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
    if (text[j] === ')') return { endIdx: j + 1, replacement: '' };
  }
  if (text[i + 1] === '{') {
    const startPos = i + 2;
    let closeIdx: number;
    if (unclosedCache?.map !== undefined) {
      const mapped = unclosedCache.map.get(startPos);
      if (mapped === undefined) return null;
      closeIdx = mapped;
    } else {
      closeIdx = findDoubleQuotedParamSubstEnd(text, startPos, depth, false);
      if (closeIdx >= text.length) {
        if (unclosedCache !== undefined) unclosedCache.map = buildParamSubstCloseMap(text, startPos);
        return null;
      }
    }
    const j = closeIdx + 1;
    const inner = text.slice(i + 2, closeIdx);
    const isIfs = IFS_PARAM_RE.test(inner);
    const fbMatch = !isIfs ? PARAM_FALLBACK_RE.exec(inner) : null;
    let replacement = '';
    if (isIfs) {
      replacement = ' ';
    } else if (fbMatch !== null && fbMatch[2] !== undefined) {
      const fbArg = fbMatch[2];
      const isGlued = (i > 0 && !POSIX_WORD_BOUND_RE.test(text[i - 1] ?? ''))
        || (j < text.length && !POSIX_WORD_BOUND_RE.test(text[j] ?? ''));
      replacement = fbMatch[1] === '+' && isGlued && (!ALT_WORD_CHAR_RE.test(fbArg) || dropGluedPlus)
        ? ''
        : normalizePosixParamExpansions(fbArg, depth + 1, dropGluedPlus);
    } else if (inner.includes('$(') || inner.includes('`')) {
      replacement = ` ${normalizePosixParamExpansions(inner, depth + 1, dropGluedPlus)} `;
    }
    return { endIdx: j, replacement };
  }
  if (text.startsWith('IFS', i + 1) && !POSIX_IDENT_CHAR_RE.test(text[i + 4] ?? '')) {
    return { endIdx: i + 4, replacement: ' ' };
  }
  if (POSIX_GLUED_SPECIAL_RE.test(text[i + 1] ?? '')) {
    const prevCh = i > 0 ? (text[i - 1] ?? '') : '';
    const nextCh = text[i + 2] ?? '';
    if ((prevCh.length > 0 && !POSIX_WORD_BOUND_RE.test(prevCh)) || (nextCh.length > 0 && !POSIX_WORD_BOUND_RE.test(nextCh))) {
      return { endIdx: i + 2, replacement: '' };
    }
  }
  if (POSIX_IDENT_START_RE.test(text[i + 1] ?? '')) {
    let end = i + 2;
    while (end < text.length && POSIX_IDENT_CHAR_RE.test(text[end] ?? '')) end++;
    const prevCh = i > 0 ? (text[i - 1] ?? '') : '';
    const nextCh = text[end] ?? '';
    if ((prevCh.length > 0 && !POSIX_WORD_BOUND_RE.test(prevCh)) || (nextCh.length > 0 && !POSIX_WORD_BOUND_RE.test(nextCh))) {
      const identLower = prevCh === ':' && (nextCh.length === 0 || POSIX_WORD_BOUND_RE.test(nextCh))
        ? text.slice(i + 1, end).toLowerCase()
        : '';
      if (identLower === 'false' || identLower === 'true') return null;
      return { endIdx: end, replacement: '' };
    }
  }
  return null;
}

/** [INTENT]: Normalize unquoted POSIX ${VAR}, $IFS, glued param expansions, and empty backticks for body scanners. */
export function normalizePosixParamExpansions(
  text: string,
  depth = 0,
  dropGluedPlus = false,
  precomputedHeredocs?: readonly PosixHeredocSpan[],
): string {
  if (depth >= 4 || (!text.includes('$') && !text.includes('`'))) return text;
  const heredocs = depth === 0 ? (precomputedHeredocs ?? scanPosixHeredocSpans(text)) : [];
  let hdIdx = 0;
  let out = '';
  let last = 0;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  const unclosedCache: { map?: ReadonlyMap<number, number> } = {};
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote.length > 0) {
      if (esc) { esc = false; continue; }
      if ((quote === '"' || inAnsiC) && ch === '\\') { esc = true; continue; }
      if (ch === quote) { quote = ''; inAnsiC = false; }
      continue;
    }
    while (hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    if (heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
      const hd = heredocs[hdIdx++];
      if (hd !== undefined) { i = hd.end - 1; continue; }
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '$' && text[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
    if (ch === "'" ) { quote = "'"; inAnsiC = false; continue; }
    if (ch === '"' || (ch === '$' && text[i + 1] === '"')) {
      i = findDoubleQuotedEndWithSubst(text, ch === '$' ? i + 1 : i, false) - 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
      if (text[j] === '`') { out += text.slice(last, i); last = j + 1; i = j; }
      continue;
    }
    if (ch !== '$') continue;
    const expanded = expandDollarAt(text, i, depth, dropGluedPlus, unclosedCache);
    if (expanded === null) continue;
    out += `${text.slice(last, i)}${expanded.replacement}`;
    last = expanded.endIdx;
    i = expanded.endIdx - 1;
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}

interface SegmentAccumulator {
  wordTokens: ShellWordToken[];
  redirections: ShellRedirectionIR[];
  segStart: number;
  segEnd: number;
  hasUpstreamPipeStdin: boolean;
  hasStdinRedirection: boolean;
}

function createAccumulator(hasUpstreamPipeStdin: boolean): SegmentAccumulator {
  return { wordTokens: [], redirections: [], segStart: -1, segEnd: -1, hasUpstreamPipeStdin, hasStdinRedirection: false };
}

function flushSegment(source: string, acc: SegmentAccumulator, out: ShellSegmentIR[]): void {
  if (acc.wordTokens.length === 0 && acc.redirections.length === 0) return;
  const start = acc.segStart >= 0 ? acc.segStart : 0;
  const end = acc.segEnd >= start ? acc.segEnd : start;
  const len = acc.wordTokens.length;
  const argv: string[] = new Array<string>(len);
  const rawArgv: string[] = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const w = acc.wordTokens[i];
    if (w !== undefined) { argv[i] = w.decoded; rawArgv[i] = w.raw; }
  }
  out.push({
    rawText: source.slice(start, end).trim(),
    argv,
    rawArgv,
    wordTokens: acc.wordTokens,
    redirections: acc.redirections,
    hasUpstreamPipeStdin: acc.hasUpstreamPipeStdin,
    hasStdinRedirection: acc.hasStdinRedirection,
    span: { start, end },
  });
}

function assembleSegments(source: string, tokens: readonly ShellToken[]): ShellSegmentIR[] {
  const segments: ShellSegmentIR[] = [];
  let acc = createAccumulator(false);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) break;
    switch (tok.kind) {
      case 'word': {
        if (acc.segStart === -1) acc.segStart = tok.span.start;
        acc.segEnd = tok.span.end;
        acc.wordTokens.push(tok);
        i++;
        break;
      }
      case 'redir': {
        if (acc.segStart === -1) acc.segStart = tok.span.start;
        const nextTok = tokens[i + 1];
        const target = nextTok?.kind === 'word' ? nextTok : undefined;
        acc.segEnd = target !== undefined ? target.span.end : tok.span.end;
        const readsStdin = STDIN_REDIR_OPS.has(tok.op) && (tok.fd === '' || tok.fd === '0');
        if (readsStdin) acc.hasStdinRedirection = true;
        acc.redirections.push({
          fd: tok.fd,
          op: tok.op,
          rawOp: tok.rawOp,
          ...(target !== undefined ? { target } : {}),
          readsStdin,
        });
        i += target !== undefined ? 2 : 1;
        break;
      }
      case 'operator': {
        flushSegment(source, acc, segments);
        acc = createAccumulator(tok.op === '|' || tok.op === '|&');
        i++;
        break;
      }
      case 'group': {
        flushSegment(source, acc, segments);
        const inheritPipe = tok.brace === '(' || tok.brace === '{' ? acc.hasUpstreamPipeStdin : false;
        acc = createAccumulator(inheritPipe);
        i++;
        break;
      }
    }
  }
  flushSegment(source, acc, segments);
  return segments;
}

/** [INTENT]: Parse a shell body into a structured `ShellProgramIR` in one unified preprocessing + lexing pipeline. */
export function parseShellProgram(
  rawBody: string,
  dialect: ShellDialect = 'posix',
  options?: ShellParseOptions,
): ShellProgramIR {
  const normalizeVars = options?.normalizeVariables !== false;
  const { clean: commentStrippedBody, commentSpans, heredocs } = stripShellCommentsAndContinuations(
    rawBody,
    dialect,
    options?.lineContinuationsStripped === true,
  );
  const lexSource = dialect === 'posix' && normalizeVars
    ? normalizePosixParamExpansions(commentStrippedBody, 0, false, heredocs)
    : commentStrippedBody;
  const normalizedBody = dialect === 'pwsh' && normalizeVars
    ? stripPwshNonDelimBacktickEscapes(commentStrippedBody)
    : lexSource;
  const lexed = lexShell(lexSource, dialect, {
    lineContinuationsStripped: true,
    commentsStripped: lexSource === commentStrippedBody,
  });
  const mergedSpans = commentSpans.length === 0 || lexSource !== commentStrippedBody
    ? lexed.nonCodeSpans
    : [...commentSpans, ...lexed.nonCodeSpans].sort((a, b) => a.start - b.start);
  return {
    dialect,
    commentStrippedBody,
    normalizedBody,
    nonCodeSpans: mergedSpans,
    segments: assembleSegments(lexed.normalizedSource, lexed.tokens),
    nestedSources: lexed.nestedSources,
  };
}

/** [INTENT]: Collect outer segments plus nested command/process/backtick substitution segments up to `maxDepth`. */
export function collectProgramSegmentsRecursive(
  rawBody: string,
  dialect: ShellDialect = 'posix',
  options?: ShellParseOptions,
  precomputedIr?: ShellProgramIR,
  maxDepth = 5,
): ShellSegmentIR[] {
  const out: ShellSegmentIR[] = [];
  const visit = (ir: ShellProgramIR, depth: number): void => {
    for (const seg of ir.segments) out.push(seg);
    if (depth >= maxDepth) return;
    for (const nested of ir.nestedSources) {
      if (nested.kind === 'heredoc') continue;
      visit(parseShellProgram(nested.code, nested.dialect, options), depth + 1);
    }
  };
  visit(precomputedIr ?? parseShellProgram(rawBody, dialect, options), 0);
  return out;
}

function skipSingleQuoteIR(code: string, start: number, isPwsh: boolean): number {
  let k = start + 1;
  while (k < code.length) {
    if (isPwsh && code[k] === "'" && code[k + 1] === "'") { k += 2; continue; }
    if (code[k] === "'") break;
    k++;
  }
  return k;
}

function skipCmdDoubleQuoteIR(code: string, start: number): number {
  let k = start + 1;
  while (k < code.length) {
    if (code[k] === '"') {
      if (code[k + 1] === '"') { k += 2; continue; }
      break;
    }
    k++;
  }
  return k;
}

function isPwshCallAmpersandAt(code: string, ampIdx: number): boolean {
  let k = ampIdx - 1;
  while (k >= 0 && (code[k] === ' ' || code[k] === '\t')) k--;
  if (k < 0) return true;
  const c = code.charAt(k);
  return c === '|' || c === ';' || c === '\n' || c === '(' || c === '{' || c === '&';
}

/**
 * [INTENT]: Split a shell snippet at the first top-level unquoted pipeline, chain, or newline operator,
 * accurately respecting `$'...'` ANSI-C quotes, `"$(...)"` nested double quotes, `<(...)`, and `&>` / `<&` redirections.
 */
export function splitFirstShellSegmentIR(
  code: string,
  dialect: ShellDialect = 'posix',
): { firstSegment: string; remainder: string } {
  const isPwsh = dialect === 'pwsh';
  const isCmd = dialect === 'cmd';
  const heredocs = dialect === 'posix' ? scanPosixHeredocSpans(code) : [];
  let hdIdx = 0;
  let parenDepth = 0;
  for (let i = 0; i < code.length; i++) {
    if (dialect === 'posix') {
      while (hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    }
    if (dialect === 'posix' && heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
      const hd = heredocs[hdIdx++];
      if (hd !== undefined) { i = hd.end - 1; continue; }
    }
    const ch = code.charAt(i);
    if (isCmd && ch === '^') { i++; continue; }
    if (!isCmd && ch === (isPwsh ? '`' : '\\')) { i++; continue; }
    if (!isPwsh && !isCmd && ch === '$' && code[i + 1] === "'") {
      let k = i + 2;
      while (k < code.length && code[k] !== "'") k += code[k] === '\\' ? 2 : 1;
      i = k;
      continue;
    }
    if (!isCmd && ch === "'") {
      i = skipSingleQuoteIR(code, i, isPwsh);
      continue;
    }
    if (isCmd && ch === '"') {
      i = skipCmdDoubleQuoteIR(code, i);
      continue;
    }
    if (!isCmd && (ch === '"' || (!isPwsh && ch === '$' && code[i + 1] === '"'))) {
      i = findDoubleQuotedEndWithSubst(code, ch === '$' ? i + 1 : i, isPwsh) - 1;
      continue;
    }
    if (!isPwsh && !isCmd && ch === '`') { i = findDoubleQuotedBacktickEnd(code, i + 1); continue; }
    if (!isCmd && (ch === '$' || (!isPwsh && (ch === '<' || ch === '>'))) && code[i + 1] === '(') {
      i = findDoubleQuotedParenSubstEnd(code, i + 2, 0, isPwsh);
      continue;
    }
    if (!isPwsh && !isCmd && ch === '$' && code[i + 1] === '{') {
      i = findDoubleQuotedParamSubstEnd(code, i + 2, 0, false);
      continue;
    }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth--; continue; }
    if (parenDepth > 0) continue;
    if (isPwsh && ch === '<' && code[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : code[i - 1])) {
      i = findPwshBlockCommentEnd(code, i) - 1;
      continue;
    }
    if (!isCmd && ch === '#' && (isPwsh
      ? isPwshCommentBoundaryChar(i === 0 ? undefined : code[i - 1])
      : (i === 0 || /[\s;(|&\n]/.test(code[i - 1] ?? '')))) {
      const nl = code.indexOf('\n', i + 1);
      return nl === -1 ? { firstSegment: code, remainder: '' } : { firstSegment: code.slice(0, nl), remainder: code.slice(nl) };
    }
    if (ch === '|' || (!isCmd && ch === ';') || ch === '\n') return { firstSegment: code.slice(0, i), remainder: code.slice(i) };
    if (ch === '&') {
      const prev = code[i - 1];
      const next = code[i + 1];
      if (next === '&' || (prev !== '>' && prev !== '<' && next !== '>' && !(isPwsh && isPwshCallAmpersandAt(code, i)))) {
        return { firstSegment: code.slice(0, i), remainder: code.slice(i) };
      }
    }
  }
  return { firstSegment: code, remainder: '' };
}
