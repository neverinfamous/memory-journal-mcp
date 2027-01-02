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
import { normalizePosixParamExpansions } from './shell-param-expand.js';
import { findAnsiCSingleQuoteClose } from './shell-escape-decode.js';
import { COMMENT_BOUNDARY_PREV_RE } from './shell-heredoc-spans.js';
import { scanPosixHeredocSpans, stripShellCommentsAndContinuations } from './shell-heredoc.js';
import {
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
  stripPwshNonDelimBacktickEscapes,
} from './shell-subst.js';

export type { ShellDialect, ShellNestedSource, ShellRedirOp, ShellSpan, ShellToken, ShellWordToken };
export { normalizePosixParamExpansions };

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

const POSIX_SPLIT_COMMENT_PREV_RE = COMMENT_BOUNDARY_PREV_RE;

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
  // [INVARIANT]: Lex `lexSource` (preserving pwsh backticks) and require `lexSource === commentStrippedBody` for `commentsStripped`/`mergedSpans` because POSIX param expansion shifts offsets and can expose new `#` comments.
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
  onTruncated?: () => void,
): ShellSegmentIR[] {
  const out: ShellSegmentIR[] = [];
  const visit = (ir: ShellProgramIR, depth: number): void => {
    for (const seg of ir.segments) out.push(seg);
    if (depth >= maxDepth) {
      if (ir.nestedSources.some(n => n.kind !== 'heredoc')) onTruncated?.();
      return;
    }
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
    if (!isPwsh) {
      const q = code.indexOf("'", k);
      return q === -1 ? code.length : q;
    }
    if (!isPwshSingleQuote(code[k])) { k++; continue; }
    if (isPwshSingleQuote(code[k + 1])) { k += 2; continue; }
    return k;
  }
  return code.length;
}
function skipCmdDoubleQuoteIR(code: string, start: number): number {
  let k = start + 1;
  while (k < code.length) {
    const q = code.indexOf('"', k);
    if (q === -1) return code.length;
    if (code.charCodeAt(q + 1) === 34) { k = q + 2; continue; }
    return q;
  }
  return code.length;
}

function isPwshCallAmpersandAt(code: string, ampIdx: number): boolean {
  let k = ampIdx - 1;
  while (k >= 0 && (code[k] === ' ' || code[k] === '\t')) k--;
  if (k < 0) return true;
  const c = code.charAt(k);
  return c === '|' || c === ';' || c === '\n' || c === '(' || c === '{' || c === '&';
}

function trySkipNonCodeAt(code: string, i: number, isPwsh: boolean, isCmd: boolean): number | null {
  const ch = code.charAt(i);
  if (isCmd && ch === '^') return i + ((code[i + 1] === '\r' && code[i + 2] === '\n') ? 2 : 1);
  if (!isCmd && ch === (isPwsh ? '`' : '\\')) return i + ((code[i + 1] === '\r' && code[i + 2] === '\n') ? 2 : 1);
  if (!isPwsh && !isCmd && ch === '$' && code[i + 1] === "'") return findAnsiCSingleQuoteClose(code, i + 2);
  if (isPwsh && ch === '@') {
    const hs = scanPwshHereString(code, i);
    if (hs !== null) return hs.endIdx - 1;
  }
  if (!isCmd && (isPwsh ? isPwshSingleQuote(ch) : ch === "'")) return skipSingleQuoteIR(code, i, isPwsh);
  if (isCmd && ch === '"') return skipCmdDoubleQuoteIR(code, i);
  if (!isCmd && ((isPwsh ? isPwshDoubleQuote(ch) : ch === '"') || (!isPwsh && ch === '$' && code[i + 1] === '"'))) {
    return findDoubleQuotedEndWithSubst(code, ch === '$' ? i + 1 : i, isPwsh) - 1;
  }
  if (!isPwsh && !isCmd && ch === '`') return findDoubleQuotedBacktickEnd(code, i + 1);
  if (!isCmd && (ch === '$' || (!isPwsh && (ch === '<' || ch === '>'))) && code[i + 1] === '(') {
    return findDoubleQuotedParenSubstEnd(code, i + 2, 0, isPwsh);
  }
  if (!isPwsh && !isCmd && ch === '$' && code[i + 1] === '{') return findDoubleQuotedParamSubstEnd(code, i + 2, 0, false);
  if (isPwsh && ch === '<' && code[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : code[i - 1])) {
    return findPwshBlockCommentEnd(code, i) - 1;
  }
  return null;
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
      if (heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
        const hd = heredocs[hdIdx++];
        if (hd !== undefined) { i = hd.end - 1; continue; }
      }
    }
    const skipped = trySkipNonCodeAt(code, i, isPwsh, isCmd);
    if (skipped !== null) { i = skipped; continue; }
    const ch = code.charAt(i);
    if (!isCmd && ch === '#' && (isPwsh
      ? isPwshCommentBoundaryChar(i === 0 ? undefined : code[i - 1])
      : (i === 0 || POSIX_SPLIT_COMMENT_PREV_RE.test(code[i - 1] ?? '')))) {
      const nl = code.indexOf('\n', i + 1);
      if (parenDepth > 0) { i = nl === -1 ? code.length : nl; continue; }
      return nl === -1 ? { firstSegment: code, remainder: '' } : { firstSegment: code.slice(0, nl), remainder: code.slice(nl) };
    }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth--; continue; }
    if (parenDepth > 0) continue;
    if ((ch === '|' && !(dialect === 'posix' && code[i - 1] === '>')) || (!isCmd && ch === ';') || ch === '\n') return { firstSegment: code.slice(0, i), remainder: code.slice(i) };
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
