// @ts-nocheck
import path from 'node:path';
import { buildNonCodeSpans } from '../quote-spans.js';
import { guardContainerCommandsInShellBody } from './docker-interceptor.js';
import { guardFindCommandsInShellBody } from './find-interceptor.js';
import {
  CMD_ATTACHED_SWITCH_FAST_RE, DOCKER_CONTAINER_CMDS, PM_WRAPPER_BASE_SET, POSIX_SHELL_EXT_RE,
  extractDockerContainerBody, extractRawScriptBody, extractWrapperScriptBody,
} from './repl-body-extractors.js';
import {
  NODE_INSPECT_SUBCMD_REGEX, REPL_FAST_REGEX, SHELL_BODY_BLOCK_RULES, TUI_FAST_REGEX, WATCH_AND_SHELL_FAST_RE,
  appendSegmentChunk, collectSshPositionals, extractSshBodiesFromShellBody, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody,
  findInteractiveDbOrSshInBody, findPmWrappedWatchInBody, findPwshCommandIndex, findUnwrappedBodyCmdIndex, isAsciiWs,
  isEnvSplitCommandPrefix, isSuOrEnvCommandPrefix, matchInteractiveFlagInBody, tokenizeShellSegment, wrapperBase,
} from './repl-tui-constants.js';
import { collectUnquotedHerestringBodies, extractGluedHerestringPrefix, extractPreCmdHerestringBody, normalizePosixParamExpansions, stripPwshBacktickEscapes } from './repl-runtime-parsers.js';
import {
  appendEvalPart, decodeAnsiCString, decodeShellQuoteSpan, extractDoubleQuotedCommandSubstitutions, flushPendingNested, isQuotedFlagHeadCmd, isUnescapedDollarSuffix, makeSpaces, normalizeShellCmdToken, readTrailingShellWord, scanLastPlainSegmentDelim, segmentHasEvalWrapper, shouldUnwrapQuotedFlagOrSubcmd, unwrapSegmentPrefixes,
} from './repl-shell-quote-utils.js';
import { findPosixShellCAndBody, isPwshCommandFlag } from './system-command-context.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript, readCachedScriptFile } from './system-shell-routing.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

export { extractRawScriptBody };

const EMPTY_NUM_SET: ReadonlySet<number> = new Set();

const CODE_INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py']);
const CODE_FILE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;
type CodeSpan = { start: number; end: number };
function isShellHeadWrapperPrefixTokens(tokens: readonly string[], endsWithWs: boolean, cachedCmdIdx: number): boolean {
  if (tokens.length > 0 && !endsWithWs) return false;
  if (tokens.length === 0) return true;
  if (cachedCmdIdx >= 0 && cachedCmdIdx < tokens.length) return false;
  return findUnwrappedBodyCmdIndex(tokens, '__CMD__') >= tokens.length;
}

function isHeadWrapperOrGluedQuote(segTokens: readonly string[], segEndsWithWs: boolean, segCmdIdx: number): boolean {
  if (isShellHeadWrapperPrefixTokens(segTokens, segEndsWithWs, segCmdIdx)) return true;
  return !segEndsWithWs && segTokens.length > 0 && findUnwrappedBodyCmdIndex(segTokens.slice(0, -1)) === segTokens.length - 1;
}

function isNestedPosixShellCPrefixTokens(rawTokens: readonly string[], cachedCmdIdx: number, depth = 0): boolean {
  if (rawTokens.length === 0) return false;
  const tokens = rawTokens.some(t => t.includes('\\')) ? rawTokens.map(normalizeShellCmdToken) : rawTokens;
  const cmdIdx = cachedCmdIdx >= 0 ? cachedCmdIdx : findUnwrappedBodyCmdIndex(tokens);
  const rawCmd = tokens[cmdIdx];
  if (rawCmd === undefined) {
    const lastTok = tokens[tokens.length - 1];
    return isSuOrEnvCommandPrefix(tokens, lastTok)
      || tokens.some((t, idx) => wrapperBase(t) === 'eval' && (idx === tokens.length - 1 || tokens[idx + 1] === '--'));
  }
  const noQuotes = rawCmd.replace(/^['"]|['"]$/g, ''), rPos = noQuotes.search(/[<>]/);
  const cleanCmd = rPos > 0 ? noQuotes.slice(0, rPos) : noQuotes;
  const base = path.posix.basename(cleanCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (DOCKER_CONTAINER_CMDS.has(base)) return extractDockerContainerBody([...tokens.slice(cmdIdx + 1), '__BODY__'], base === 'kubectl')?.body === '__BODY__';
  if (PM_WRAPPER_BASE_SET.has(base)) {
    const extracted = extractWrapperScriptBody(base, [...tokens.slice(cmdIdx + 1), '__BODY__']);
    if (extracted === '__BODY__') return true;
    if (depth < 4 && extracted !== null && extracted.includes('__BODY__')) {
      const innerToks = tokenizeShellSegment(extracted);
      if (innerToks[innerToks.length - 1] === '__BODY__') return isNestedPosixShellCPrefixTokens(innerToks.slice(0, -1), -1, depth + 1);
    }
    return false;
  }
  if (base === 'cmd') {
    const remaining = tokens.slice(cmdIdx + 1);
    return remaining.length > 0 && /^(?:\/[^\s;|&/]+)*\/[cr]$/i.test(remaining[remaining.length - 1] ?? '') && remaining.slice(0, -1).every(t => /^\/[^\s;|&]+$/.test(t));
  }
  if (base === 'pwsh' || base === 'powershell') {
    const remaining = tokens.slice(cmdIdx + 1);
    const { cmdIdx: pwshIdx } = findPwshCommandIndex([...remaining, '__BODY__']);
    if (pwshIdx === -1 || pwshIdx !== remaining.length - 1) return false;
    const low = (remaining[pwshIdx] ?? '').toLowerCase();
    return isPwshCommandFlag(low.endsWith(':') ? low.slice(0, -1) : low);
  }
  if (base === 'ssh') {
    const pos = collectSshPositionals(tokens.slice(cmdIdx + 1), 'ssh');
    return pos.length === 1 || (pos.length >= 2 && depth < 4 && isNestedPosixShellCPrefixTokens(pos.slice(1), -1, depth + 1));
  }
  const lastTok = tokens[tokens.length - 1] ?? '', rawHerePre = lastTok.endsWith('<<<') ? lastTok.slice(0, -3) : '', hereRPos = rawHerePre.search(/[<>]/);
  const hereHead = cmdIdx === tokens.length - 1 && lastTok.endsWith('<<<') ? wrapperBase(hereRPos > 0 ? rawHerePre.slice(0, hereRPos) : rawHerePre).replace(/\.(?:exe|cmd)$/, '') : '';
  const effBase = hereHead.length > 0 ? hereHead : base;
  if (effBase !== 'bash' && effBase !== 'sh' && effBase !== 'zsh' && effBase !== 'ash' && effBase !== 'dash') return false;
  const remaining = tokens.slice(cmdIdx + 1);
  if (hereHead.length > 0 || ((remaining[remaining.length - 1] ?? '').endsWith('<<<') && findPosixShellCAndBody(remaining.slice(0, -1)).flagIdx === -1)) return true;
  const { flagIdx, bodyIdx } = findPosixShellCAndBody([...remaining, '__BODY__']);
  return flagIdx !== -1 && bodyIdx === remaining.length;
}

interface SpanScanCtx {
  readonly body: string;
  readonly sanitizedOnly: boolean;
  readonly isPwsh: boolean;
  readonly sanitizedParts: string[];
  dbParts: string[] | null;
  readonly segTokens: string[];
  segEndsWithWs: boolean;
  segActive: boolean;
  segCmdIdx: number;
  segHeadBase: string;
  segIsEval: boolean;
  gluedNestedOpen: boolean;
  last: number;
  evalParts: string[] | null;
  readonly nestedBodies: string[];
  pwshNested: Set<number> | null;
}

function resetSpanSegmentState(ctx: SpanScanCtx): void {
  ctx.segTokens.length = 0;
  ctx.segEndsWithWs = true;
  ctx.segActive = true;
  ctx.segCmdIdx = -1;
  ctx.segHeadBase = '';
  ctx.segIsEval = false;
}

function trackSpanSegment(ctx: SpanScanCtx, chunk: string): void {
  const wasActive = ctx.segActive;
  const res = appendSegmentChunk(chunk, ctx.segTokens, ctx.segEndsWithWs, ctx.segActive);
  ctx.segEndsWithWs = res.endsWithWs;
  ctx.segActive = res.active;
  ctx.segCmdIdx = res.cmdIdx;
  if (ctx.segHeadBase.length === 0 && res.cmdIdx >= 0) ctx.segHeadBase = wrapperBase(ctx.segTokens[res.cmdIdx] ?? '').replace(/\.(?:exe|cmd)$/, '');
  if (wasActive && !ctx.segIsEval) ctx.segIsEval = segmentHasEvalWrapper(ctx.segTokens, res.cmdIdx);
}

function emitNestedSpanMatch(
  ctx: SpanScanCtx,
  quote: string,
  isAnsiC: boolean,
  rawInner: string,
  effStart: number,
  blank: string,
  gluedPrefix: string | null,
  preHereBody: string | null,
): void {
  if (!ctx.sanitizedOnly) {
    if (preHereBody !== null) ctx.nestedBodies.push(preHereBody);
    else if (ctx.segHeadBase === 'ssh' || PM_WRAPPER_BASE_SET.has(ctx.segHeadBase)) {
      if (quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) ctx.nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
      ctx.evalParts = [`${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote, isAnsiC, rawInner)}`];
    } else {
      if (ctx.segHeadBase === 'pwsh' || ctx.segHeadBase === 'powershell') (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
      const envPrefix = gluedPrefix === null && isEnvSplitCommandPrefix(ctx.segTokens, ctx.segTokens[ctx.segTokens.length - 1]) ? 'env ' : '';
      ctx.nestedBodies.push(`${envPrefix}${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote, isAnsiC, rawInner)}`);
      ctx.gluedNestedOpen = true;
    }
    ctx.dbParts ??= ctx.sanitizedParts.slice();
    const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
    ctx.dbParts.push(prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ');
  }
  ctx.sanitizedParts.push(blank);
  ctx.segEndsWithWs = true;
}

function emitPlainQuotedSpan(
  ctx: SpanScanCtx,
  span: CodeSpan,
  quote: string,
  isSingleOrDouble: boolean,
  rawInner: string,
  candInner: string,
  effStart: number,
  blank: string,
): void {
  const canUnwrap = isSingleOrDouble
    && !candInner.includes('\n')
    && !candInner.includes('\r')
    && (
      (ctx.segActive && isHeadWrapperOrGluedQuote(ctx.segTokens, ctx.segEndsWithWs, ctx.segCmdIdx))
      || ((ctx.segActive || isQuotedFlagHeadCmd(ctx.segHeadBase)) && shouldUnwrapQuotedFlagOrSubcmd(
        ctx.segActive,
        ctx.segHeadBase,
        candInner,
        !ctx.segEndsWithWs && ctx.segTokens.length > 0 ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : '',
        readTrailingShellWord(ctx.body, span.end),
      ))
    );
  if (canUnwrap) {
    if (!ctx.sanitizedOnly && quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) ctx.nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
    const lead = !ctx.segEndsWithWs && ctx.segTokens.length > 0 ? '' : ' ';
    const nextChar = span.end < ctx.body.length ? ctx.body[span.end] : undefined;
    const gluedAfter = nextChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(span.end)) && !';\n&|{}()`'.includes(nextChar);
    const safeWord = candInner.length > 0 ? candInner.replace(/[ \t]+/g, '_') : (lead === ' ' && !gluedAfter ? '__empty__' : '');
    const unwrapped = `${lead}${safeWord}${gluedAfter ? '' : ' '}`;
    ctx.sanitizedParts.push(unwrapped);
    ctx.dbParts?.push(unwrapped);
    trackSpanSegment(ctx, unwrapped);
    return;
  }
  if (!ctx.sanitizedOnly) {
    if (quote === '`' && rawInner.trim().length > 0) ctx.nestedBodies.push(rawInner);
    else if (quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) ctx.nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
    const needsArgGlue = quote === '`' || (isSingleOrDouble && !(ctx.segEndsWithWs && PWSH_LAST_TOK_RE.test(ctx.segTokens[ctx.segTokens.length - 1] ?? '')));
    if (needsArgGlue) {
      const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
      const glue = prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ';
      ctx.dbParts ??= ctx.sanitizedParts.slice();
      ctx.dbParts.push(glue);
      trackSpanSegment(ctx, glue);
    } else {
      ctx.dbParts?.push(blank);
    }
  }
  ctx.sanitizedParts.push(blank);
}

function stepQuoteSpan(ctx: SpanScanCtx, span: CodeSpan): void {
  const plainChunk = ctx.body.slice(ctx.last, span.start);
  const quote = ctx.body[span.start] ?? '';
  const blank = makeSpaces(span.end - span.start);
  if (quote === '#') {
    ctx.sanitizedParts.push(plainChunk, blank);
    ctx.dbParts?.push(plainChunk, blank);
    if (!ctx.sanitizedOnly) ctx.evalParts = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, plainChunk, ctx.nestedBodies, false).evalParts;
    resetSpanSegmentState(ctx);
    ctx.gluedNestedOpen = false;
    ctx.last = span.end;
    return;
  }
  const hasDollar = (quote === "'" || quote === '"') && isUnescapedDollarSuffix(plainChunk);
  const effPlain = hasDollar ? plainChunk.slice(0, -1) : plainChunk;
  const isAnsiC = quote === "'" && hasDollar;
  const effStart = hasDollar ? span.start - 1 : span.start;
  ctx.sanitizedParts.push(effPlain);
  ctx.dbParts?.push(effPlain);
  const delimIdx = scanLastPlainSegmentDelim(ctx.body, ctx.last, effStart);
  if (!ctx.sanitizedOnly && (delimIdx !== -1 || ctx.gluedNestedOpen)) {
    const f = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, delimIdx !== -1 ? ctx.body.slice(ctx.last, delimIdx) : effPlain, ctx.nestedBodies, delimIdx === -1);
    if (delimIdx !== -1) ctx.evalParts = f.evalParts;
    ctx.gluedNestedOpen = f.gluedNestedOpen;
  }
  if (delimIdx !== -1) resetSpanSegmentState(ctx);
  if (delimIdx !== effStart - 1) {
    const segSlice = delimIdx !== -1 ? ctx.body.slice(delimIdx + 1, effStart) : effPlain;
    trackSpanSegment(ctx, ctx.isPwsh ? segSlice : normalizePosixParamExpansions(segSlice));
  }
  const hasClosed = span.end - span.start >= 2 && ctx.body[span.end - 1] === quote;
  const rawInner = ctx.body.slice(span.start + 1, hasClosed ? span.end - 1 : ctx.body.length);
  const isSingleOrDouble = quote === '"' || quote === "'";
  const candInner = isSingleOrDouble && isAnsiC ? decodeAnsiCString(rawInner) : rawInner;
  const isPmQuotedFlag = isSingleOrDouble && PM_WRAPPER_BASE_SET.has(ctx.segHeadBase) && (candInner.startsWith('-') || candInner.startsWith('+')) && shouldUnwrapQuotedFlagOrSubcmd(ctx.segActive, ctx.segHeadBase, candInner);
  const isDirectNested = !isPmQuotedFlag && isSingleOrDouble && ctx.segActive && (!ctx.sanitizedOnly || ctx.segEndsWithWs) && isNestedPosixShellCPrefixTokens(ctx.segTokens, ctx.segCmdIdx);
  const checkGluedPrefix = !isDirectNested && isSingleOrDouble && ctx.segActive && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && !ctx.segEndsWithWs;
  const gluedPrefix = checkGluedPrefix
    ? ((ctx.segTokens.length >= 2 && isNestedPosixShellCPrefixTokens(ctx.segTokens.slice(0, -1), -1) ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : null) ?? extractGluedHerestringPrefix(ctx.segTokens, (t, i) => isNestedPosixShellCPrefixTokens(t, i)))
    : null;
  const lastSegTok = ctx.segTokens[ctx.segTokens.length - 1] ?? '';
  const mayHavePreHere = lastSegTok.includes('<<<')
    || (ctx.segTokens.length >= 2 && (ctx.segTokens[ctx.segTokens.length - 2]?.endsWith('<<<') ?? false));
  const preHereBody = !isDirectNested && gluedPrefix === null && isSingleOrDouble && ctx.segActive && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && mayHavePreHere
    ? extractPreCmdHerestringBody(ctx.segTokens, ctx.body.slice(span.end), decodeShellQuoteSpan(quote, isAnsiC, rawInner))
    : null;

  if (isSingleOrDouble && (ctx.segIsEval || ctx.evalParts !== null) && !ctx.sanitizedOnly) {
    if (quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) ctx.nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
    const prefixPart = ctx.evalParts !== null ? effPlain : (delimIdx !== -1 ? ctx.body.slice(delimIdx + 1, effStart) : effPlain);
    ctx.evalParts = appendEvalPart(ctx.evalParts, `${prefixPart}${decodeShellQuoteSpan(quote, isAnsiC, rawInner)}`, '');
    ctx.sanitizedParts.push(blank);
    ctx.dbParts?.push(blank);
  } else if (isSingleOrDouble && ctx.gluedNestedOpen && !ctx.sanitizedOnly) {
    ctx.nestedBodies[ctx.nestedBodies.length - 1] += decodeShellQuoteSpan(quote, isAnsiC, rawInner);
    ctx.sanitizedParts.push(blank);
    ctx.dbParts?.push(blank);
  } else if (isDirectNested || gluedPrefix !== null || preHereBody !== null) {
    emitNestedSpanMatch(ctx, quote, isAnsiC, rawInner, effStart, blank, gluedPrefix, preHereBody);
  } else {
    emitPlainQuotedSpan(ctx, span, quote, isSingleOrDouble, rawInner, candInner, effStart, blank);
  }
  ctx.last = span.end;
}

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[], isPwsh = false): { sanitized: string; dbSanitized: string; nestedBodies: string[]; pwshNested: ReadonlySet<number>; spans: readonly CodeSpan[] } {
  const spans = precomputedSpans ?? buildNonCodeSpans(body, { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false, noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: !isPwsh, pwshQuoteMode: isPwsh });
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], pwshNested: EMPTY_NUM_SET, spans };
  const ctx: SpanScanCtx = {
    body,
    sanitizedOnly,
    isPwsh,
    sanitizedParts: [],
    dbParts: null,
    segTokens: [],
    segEndsWithWs: true,
    segActive: true,
    segCmdIdx: -1,
    segHeadBase: '',
    segIsEval: false,
    gluedNestedOpen: false,
    last: 0,
    evalParts: null,
    nestedBodies: [],
    pwshNested: null,
  };
  for (const span of spans) stepQuoteSpan(ctx, span);
  const rest = body.slice(ctx.last);
  if (!sanitizedOnly) flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, rest, ctx.nestedBodies, false);
  ctx.sanitizedParts.push(rest);
  ctx.dbParts?.push(rest);
  const sanitized = ctx.sanitizedParts.join('');
  return {
    sanitized,
    dbSanitized: sanitizedOnly ? '' : (ctx.dbParts === null ? sanitized : ctx.dbParts.join('')),
    nestedBodies: ctx.nestedBodies,
    pwshNested: ctx.pwshNested ?? EMPTY_NUM_SET,
    spans,
  };
}

export function stripCommentAndQuoteSpansForShellScan(body: string, isPwsh = false): string { return inspectShellQuoteSpans(body, true, undefined, isPwsh).sanitized; }

const SHELL_INTERPRETER_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'ps1', 'bat']);
const SHELL_SCRIPT_EXTS: ReadonlySet<string> = new Set(['.sh', '.bash', '.zsh', '.ash', '.dash', '.ps1', '.bat', '.cmd']);

function resolvePayloadInterpAndExt(payload: ExecutionContext['payload']): { baseInterp: string; scriptExt: string } {
  if (payload.type !== 'eval' && payload.type !== 'script') return { baseInterp: '', scriptExt: '' };
  return {
    baseInterp: path.basename((payload.interpreter ?? '').toLowerCase()).replace(/\.(?:exe|cmd|bat)$/i, ''),
    scriptExt: payload.type === 'script' ? path.extname(payload.scriptPath).toLowerCase() : '',
  };
}

function isKnownNonShellPayload(payload: ExecutionContext['payload'], evalInterpreterDefaulted = false, meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type === 'eval' && evalInterpreterDefaulted) return false;
  if (payload.type === 'eval' || payload.type === 'script') {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (baseInterp.length > 0 && CODE_INTERPRETERS.has(baseInterp)) return true;
    return payload.type === 'script' && CODE_FILE_EXTS.has(scriptExt);
  }
  return false;
}

function isNonShellCodeBody(payload: ExecutionContext['payload'], rawBody: string, evalInterpreterDefaulted = false, precomputedSpans?: readonly CodeSpan[], meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type !== 'eval' && payload.type !== 'script') return false;
  if (!(payload.type === 'eval' && evalInterpreterDefaulted)) {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (SHELL_INTERPRETER_SET.has(baseInterp)) return false;
    if (payload.type === 'script' && SHELL_SCRIPT_EXTS.has(scriptExt)) return false;
  }
  return !isCachedShellCommandScript(payload, rawBody) && (isCachedJsOrTsCode(payload, rawBody, precomputedSpans) || isCachedPythonCode(payload, rawBody));
}

const INTERACTIVE_FLAG_FAST_RE = /(?:(?:^|[\s;|&(])-[a-zA-Z]*i|--interactive|--inspect|--debug[_-]port|(?:-[a-zA-Z]*m|\b)pdb\b)/i;
const NODE_INSPECT_FAST_RE = /\binspect\b/i;

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false): string | null {
  const interactive = (INTERACTIVE_FLAG_FAST_RE.test(body) ? matchInteractiveFlagInBody(body) : null)
    ?? (NODE_INSPECT_FAST_RE.test(body) ? NODE_INSPECT_SUBCMD_REGEX.exec(body) : null);
  if (interactive !== null) return (interactive[3] ?? interactive[4] ?? 'repl-app').toLowerCase();
  return (skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl');
}

function blockScriptPattern(hint: string, detail?: string): never { console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`); if (detail !== undefined) console.error(`   ${detail}`); console.error(`   Please use standard terminal commands instead.`); process.exit(1); }

const SSH_SCAN_HINT_RE = /ssh/i;

function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0, isPwsh = false): void {
  const { sanitized: rawSan, dbSanitized: rawDbSan, nestedBodies, pwshNested, spans } = inspectShellQuoteSpans(rawBody, false, undefined, isPwsh);
  const [sanitized, dbSanitized] = isPwsh ? [stripPwshBacktickEscapes(rawSan), stripPwshBacktickEscapes(rawDbSan)] : [normalizePosixParamExpansions(rawSan), normalizePosixParamExpansions(rawDbSan)];
  const body = unwrapSegmentPrefixes(sanitized, findUnwrappedBodyCmdIndex, isPwsh);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh));
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const checkTui = TUI_FAST_REGEX.test(body)
    || (dbSanitized !== sanitized && (body !== sanitized || getUnwrappedDb() !== dbSanitized) && TUI_FAST_REGEX.test(getUnwrappedDb()))
    || CMD_ATTACHED_SWITCH_FAST_RE.test(body);
  const hasSingleCmdStdin = depth === 0 && ctx.payload.type === 'command' && typeof ctx.payload.stdin === 'string' && ctx.payload.stdin.length > 0 && !/[;\n&|]/.test(body);
  const checkRepl = REPL_FAST_REGEX.test(dbSanitized) || (dbSanitized.includes('\\') && REPL_FAST_REGEX.test(getUnwrappedDb()));
  const canFuseBare = checkTui && checkRepl && !hasSingleCmdStdin && dbSanitized === sanitized;
  let fusedReplCmd: string | null = null;
  if (canFuseBare) {
    const fused = findBlockedTuiAndReplInBody(body, true, true);
    if (fused.tuiCmd !== null) blockInteractive(fused.tuiCmd);
    fusedReplCmd = fused.replCmd;
  } else if (checkTui) { const tuiCmd = findBlockedTuiOrReplInBody(getUnwrappedDb(), 'tui'); if (tuiCmd !== null) blockInteractive(tuiCmd); }
  const replCmd = checkRepl ? (findBlockedReplName(getUnwrappedDb(), hasSingleCmdStdin, canFuseBare) ?? fusedReplCmd) : null; if (replCmd !== null) blockInteractive(replCmd);
  const dbOrSshCmd = findInteractiveDbOrSshInBody(dbSanitized)
    ?? (dbSanitized.includes('\\') ? findInteractiveDbOrSshInBody(getUnwrappedDb()) : null);
  if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
  const pmWatch = findPmWrappedWatchInBody(getUnwrappedDb()); if (pmWatch !== null) blockScriptPattern(`You passed '${pmWatch}' inside ${label}.`, 'Continuous watch commands will hang indefinitely.');
  const isWslTarget = ctx.payload.target === 'wsl2';
  const watchBody = dbSanitized !== sanitized || dbSanitized.includes('\\') ? getUnwrappedDb() : body;
  if (WATCH_AND_SHELL_FAST_RE.test(watchBody)) {
    for (const rule of SHELL_BODY_BLOCK_RULES) {
      if (rule.nonWslOnly === true && isWslTarget) continue;
      if ((rule.fastRe === undefined || rule.fastRe.test(watchBody)) && rule.re.test(watchBody)) blockScriptPattern(rule.hint.replace('{label}', label), rule.detail);
    }
  }
  if (depth < 3) {
    for (let i = 0; i < nestedBodies.length; i++) scanShellBody(ctx, nestedBodies[i] ?? '', label, depth + 1, pwshNested.has(i));
    if (SSH_SCAN_HINT_RE.test(body)) {
      for (const sub of extractSshBodiesFromShellBody(body)) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (body.includes('<<<')) {
      for (const sub of collectUnquotedHerestringBodies(body)) scanShellBody(ctx, sub, label, depth + 1);
    }
    guardFindCommandsInShellBody(rawBody, ctx, depth + 1, spans);
  }
  guardContainerCommandsInShellBody(rawBody, spans, hasSingleCmdStdin, (b, segArgs) => {
    const inner = extractDockerContainerBody(segArgs, b === 'kubectl'); if (inner !== null && depth < 3) scanShellBody(ctx, inner.body, label, depth + 1, inner.isPwsh);
  });
}
export function scanExtractedScriptBody(ctx: ExecutionContext): void {
  const hasScriptOverride = ctx.payload.type === 'script' && Boolean(ctx.payload.templateOverride);
  const meta = (ctx.payload.type === 'eval' || (ctx.payload.type === 'script' && !hasScriptOverride)) ? resolvePayloadInterpAndExt(ctx.payload) : undefined;
  if (meta !== undefined && isKnownNonShellPayload(ctx.payload, ctx.evalInterpreterDefaulted, meta)) return;
  let rawBody = extractRawScriptBody(ctx);
  let fallbackMeta = meta;
  if (rawBody === null && hasScriptOverride && ctx.payload.type === 'script') {
    fallbackMeta = resolvePayloadInterpAndExt(ctx.payload);
    if (!isKnownNonShellPayload(ctx.payload, ctx.evalInterpreterDefaulted, fallbackMeta)) rawBody = readCachedScriptFile(ctx.payload, ctx.cwd);
  }
  if (rawBody !== null && (fallbackMeta === undefined || !isNonShellCodeBody(ctx.payload, rawBody, ctx.evalInterpreterDefaulted, undefined, fallbackMeta))) {
    const baseCmd = ctx.payload.type === 'command' ? ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '') : '';
    const isPwsh = (fallbackMeta !== undefined && (fallbackMeta.baseInterp === 'pwsh' || fallbackMeta.baseInterp === 'powershell' || fallbackMeta.scriptExt === '.ps1')) || baseCmd === 'pwsh' || baseCmd === 'powershell' || (DOCKER_CONTAINER_CMDS.has(baseCmd) && ctx.payload.type === 'command' && extractDockerContainerBody(ctx.args, baseCmd === 'kubectl')?.isPwsh === true);
    scanShellBody(ctx, rawBody, ctx.payload.type === 'eval' ? 'an eval payload' : 'an inline script', 0, isPwsh);
  }
}
