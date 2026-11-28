// @ts-nocheck
import path from 'node:path';
import { buildNonCodeSpans } from '../quote-spans.js';
import { guardContainerCommandsInShellBody } from './docker-interceptor.js';
import { guardFindCommandsInShellBody } from './find-interceptor.js';
import { DOCKER_GLOBAL_VALUE_FLAGS as BASE_DOCKER_GLOBAL_FLAGS, consumesNextDockerGlobalFlag, extractKubectlContainerTarget } from './docker-lifecycle-guards.js';
import { absorbsNextDockerShortValue, DOCKER_VALUE_FLAGS } from './docker-tty-repl-guard.js';
import {
  NODE_INSPECT_SUBCMD_REGEX, REPL_FAST_REGEX, SHELL_BODY_BLOCK_RULES, SHELL_BODY_WRAPPER_VALUE_FLAGS, TUI_FAST_REGEX,
  appendSegmentChunk, collectSshPositionals, expandAttachedWrapperTokens, extractSshBodiesFromShellBody, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody, findInteractiveDbOrSshInBody, findPmWrappedWatchInBody, findPwshCommandIndex,
  findUnwrappedBodyCmdIndex, hasPreDashSuCommand, isAsciiWs, isDoasInteractiveFlag, isEnvSplitCommandPrefix, isSuOrEnvCommandPrefix, isSudoInteractiveFlag, isWrapperConsumingShortCluster, matchInteractiveFlagInBody, parseEnvSplitShortFlag, parseSuCommandShortFlag, wrapperBase,
} from './repl-tui-constants.js';
import { collectUnquotedHerestringBodies, extractGluedHerestringPrefix, extractPreCmdHerestringBody, normalizePosixParamExpansions, stripPwshBacktickEscapes } from './repl-runtime-parsers.js';
import {
  appendEvalPart, decodeAnsiCString, decodeShellQuoteSpan, extractDoubleQuotedCommandSubstitutions, flushPendingNested, isUnescapedDollarSuffix, makeSpaces, normalizeShellCmdToken, quoteArgvToken, readTrailingShellWord, scanLastPlainSegmentDelim, segmentHasEvalWrapper, shouldUnwrapQuotedFlagOrSubcmd, tokenizeShellSegment, unwrapSegmentPrefixes,
} from './repl-shell-quote-utils.js';
import { findPosixShellCAndBody, isPwshCommandFlag } from './system-command-context.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript, readCachedScriptFile } from './system-shell-routing.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';
const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
const CODE_INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py']);
const CODE_FILE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;
const DQ_ESCAPE_META_RE = /([\\"$`])/g;
type CodeSpan = { start: number; end: number };
function isShellHeadWrapperPrefixTokens(tokens: readonly string[], endsWithWs: boolean, cachedCmdIdx: number): boolean {
  if (tokens.length > 0 && !endsWithWs) return false;
  if (tokens.length === 0) return true;
  if (cachedCmdIdx >= 0 && cachedCmdIdx < tokens.length) return false;
  return findUnwrappedBodyCmdIndex(tokens, '__CMD__') >= tokens.length;
}
const DOCKER_CONTAINER_CMDS: ReadonlySet<string> = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl']);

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

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[], isPwsh = false): { sanitized: string; dbSanitized: string; nestedBodies: string[]; pwshNested: ReadonlySet<number>; spans: readonly CodeSpan[] } {
  const spans = precomputedSpans ?? buildNonCodeSpans(body, { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false, noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: !isPwsh, pwshQuoteMode: isPwsh });
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], pwshNested: new Set(), spans };
  const sanitizedParts: string[] = [];
  let dbParts: string[] | null = null;
  const segTokens: string[] = [];
  let segEndsWithWs = true, segActive = true, segCmdIdx = -1, segHeadBase = '', segIsEval = false, gluedNestedOpen = false, last = 0, evalParts: string[] | null = null;
  const nestedBodies: string[] = [], pwshNested = new Set<number>();
  const trackSeg = (chunk: string): void => {
    const wasActive = segActive;
    const res = appendSegmentChunk(chunk, segTokens, segEndsWithWs, segActive);
    segEndsWithWs = res.endsWithWs; segActive = res.active; segCmdIdx = res.cmdIdx;
    if (segHeadBase.length === 0 && res.cmdIdx >= 0) segHeadBase = wrapperBase(segTokens[res.cmdIdx] ?? '').replace(/\.(?:exe|cmd)$/, '');
    if (wasActive && !segIsEval) segIsEval = segmentHasEvalWrapper(segTokens, res.cmdIdx);
  };
  for (const span of spans) {
    const plainChunk = body.slice(last, span.start), quote = body[span.start], blank = makeSpaces(span.end - span.start);
    if (quote === '#') {
      sanitizedParts.push(plainChunk, blank); dbParts?.push(plainChunk, blank);
      if (!sanitizedOnly) evalParts = flushPendingNested(evalParts, gluedNestedOpen, plainChunk, nestedBodies, false).evalParts;
      segTokens.length = 0; segEndsWithWs = true; segActive = true; segCmdIdx = -1; segHeadBase = ''; segIsEval = false; gluedNestedOpen = false; last = span.end; continue;
    }
    const hasDollar = (quote === "'" || quote === '"') && isUnescapedDollarSuffix(plainChunk);
    const effPlain = hasDollar ? plainChunk.slice(0, -1) : plainChunk, isAnsiC = quote === "'" && hasDollar, effStart = hasDollar ? span.start - 1 : span.start;
    sanitizedParts.push(effPlain); dbParts?.push(effPlain);
    const delimIdx = scanLastPlainSegmentDelim(body, last, effStart);
    if (!sanitizedOnly && (delimIdx !== -1 || gluedNestedOpen)) {
      const f = flushPendingNested(evalParts, gluedNestedOpen, delimIdx !== -1 ? body.slice(last, delimIdx) : effPlain, nestedBodies, delimIdx === -1);
      evalParts = delimIdx !== -1 ? f.evalParts : evalParts; gluedNestedOpen = f.gluedNestedOpen;
    }
    if (delimIdx !== -1) { segTokens.length = 0; segEndsWithWs = true; segActive = true; segCmdIdx = -1; segHeadBase = ''; segIsEval = false; }
    if (delimIdx !== effStart - 1) trackSeg(isPwsh ? (delimIdx !== -1 ? body.slice(delimIdx + 1, effStart) : effPlain) : normalizePosixParamExpansions(delimIdx !== -1 ? body.slice(delimIdx + 1, effStart) : effPlain));
    const hasClosed = span.end - span.start >= 2 && body[span.end - 1] === quote;
    const rawInner = body.slice(span.start + 1, hasClosed ? span.end - 1 : body.length), isSingleOrDouble = quote === '"' || quote === "'";
    const candInner = isSingleOrDouble && isAnsiC ? decodeAnsiCString(rawInner) : rawInner;
    const isPmQuotedFlag = isSingleOrDouble && PM_WRAPPER_BASE_SET.has(segHeadBase) && (candInner.startsWith('-') || candInner.startsWith('+')) && shouldUnwrapQuotedFlagOrSubcmd(segActive, segHeadBase, candInner);
    const isDirectNested = !isPmQuotedFlag && isSingleOrDouble && segActive && (!sanitizedOnly || segEndsWithWs) && isNestedPosixShellCPrefixTokens(segTokens, segCmdIdx);
    const gluedPrefix = !isDirectNested && isSingleOrDouble && segActive && !sanitizedOnly && !gluedNestedOpen && !segEndsWithWs ? ((segTokens.length >= 2 && isNestedPosixShellCPrefixTokens(segTokens.slice(0, -1), -1) ? (segTokens[segTokens.length - 1] ?? '') : null) ?? extractGluedHerestringPrefix(segTokens, (t, i) => isNestedPosixShellCPrefixTokens(t, i))) : null;
    const preHereBody = !isDirectNested && gluedPrefix === null && isSingleOrDouble && segActive && !sanitizedOnly && !gluedNestedOpen ? extractPreCmdHerestringBody(segTokens, body.slice(span.end), decodeShellQuoteSpan(quote ?? '', isAnsiC, rawInner)) : null;
    if (isSingleOrDouble && (segIsEval || evalParts !== null) && !sanitizedOnly) {
      if (quote === '"') nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
      evalParts = appendEvalPart(evalParts, `${evalParts !== null ? effPlain : (delimIdx !== -1 ? body.slice(delimIdx + 1, effStart) : effPlain)}${decodeShellQuoteSpan(quote ?? '', isAnsiC, rawInner)}`, '');
      sanitizedParts.push(blank); dbParts?.push(blank);
    } else if (isSingleOrDouble && gluedNestedOpen && !sanitizedOnly) {
      nestedBodies[nestedBodies.length - 1] += decodeShellQuoteSpan(quote ?? '', isAnsiC, rawInner);
      sanitizedParts.push(blank); dbParts?.push(blank);
    } else if (isDirectNested || gluedPrefix !== null || preHereBody !== null) {
      if (!sanitizedOnly && preHereBody !== null) nestedBodies.push(preHereBody);
      else if (!sanitizedOnly && (segHeadBase === 'ssh' || PM_WRAPPER_BASE_SET.has(segHeadBase))) { nestedBodies.push(...(quote === '"' ? extractDoubleQuotedCommandSubstitutions(rawInner) : [])); evalParts = [`${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote ?? '', isAnsiC, rawInner)}`]; }
      else if (!sanitizedOnly) { if (segHeadBase === 'pwsh' || segHeadBase === 'powershell') pwshNested.add(nestedBodies.length); nestedBodies.push(`${gluedPrefix === null && isEnvSplitCommandPrefix(segTokens, segTokens[segTokens.length - 1]) ? 'env ' : ''}${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote ?? '', isAnsiC, rawInner)}`); gluedNestedOpen = true; }
      if (!sanitizedOnly) { dbParts ??= sanitizedParts.slice(); dbParts.push(effStart > 0 && body[effStart - 1] !== undefined && !isAsciiWs(body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ '); }
      sanitizedParts.push(blank); segEndsWithWs = true;
    } else if (isSingleOrDouble && !candInner.includes('\n') && !candInner.includes('\r') && ((segActive && isHeadWrapperOrGluedQuote(segTokens, segEndsWithWs, segCmdIdx)) || shouldUnwrapQuotedFlagOrSubcmd(segActive, segHeadBase, candInner, !segEndsWithWs && segTokens.length > 0 ? (segTokens[segTokens.length - 1] ?? '') : '', readTrailingShellWord(body, span.end)))) {
      if (!sanitizedOnly && quote === '"') nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
      const lead = !segEndsWithWs && segTokens.length > 0 ? '' : ' ', nextChar = span.end < body.length ? body[span.end] : undefined;
      const gluedAfter = nextChar !== undefined && !isAsciiWs(body.charCodeAt(span.end)) && !';\n&|{}()`'.includes(nextChar);
      const safeWord = candInner.length > 0 ? candInner.replace(/[ \t]+/g, '_') : (lead === ' ' && !gluedAfter ? '__empty__' : '');
      const unwrapped = `${lead}${safeWord}${gluedAfter ? '' : ' '}`;
      sanitizedParts.push(unwrapped); dbParts?.push(unwrapped); trackSeg(unwrapped);
    } else {
      if (!sanitizedOnly) {
        if (quote === '`' && rawInner.trim().length > 0) nestedBodies.push(rawInner);
        else if (quote === '"') nestedBodies.push(...extractDoubleQuotedCommandSubstitutions(rawInner));
        if (quote === '`' || (isSingleOrDouble && !(segEndsWithWs && PWSH_LAST_TOK_RE.test(segTokens[segTokens.length - 1] ?? '')))) {
          const glue = effStart > 0 && body[effStart - 1] !== undefined && !isAsciiWs(body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ';
          dbParts ??= sanitizedParts.slice(); dbParts.push(glue); trackSeg(glue);
        } else dbParts?.push(blank);
      }
      sanitizedParts.push(blank);
    }
    last = span.end;
  }
  const rest = body.slice(last);
  if (!sanitizedOnly) flushPendingNested(evalParts, gluedNestedOpen, rest, nestedBodies, false);
  sanitizedParts.push(rest); dbParts?.push(rest);
  const sanitized = sanitizedParts.join('');
  return { sanitized, dbSanitized: sanitizedOnly ? '' : (dbParts === null ? sanitized : dbParts.join('')), nestedBodies, pwshNested, spans };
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

function unwrapBalancedOuterQuotes(text: string): string {
  const q = text[0];
  if (text.length < 2 || (q !== '"' && q !== "'") || text[text.length - 1] !== q) return text;
  let escape = false;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (q === '"' && ch === '\\') { escape = true; continue; }
    if (ch === q) return i === text.length - 1 ? text.slice(1, -1).trim() : text;
  }
  return text;
}

const WIN_SHELL_BASE_SET: ReadonlySet<string> = new Set(['pwsh', 'powershell', 'cmd']);
const WATCH_AND_SHELL_FAST_RE = /(?:--(?:watch|hot)|\b(?:watch|tail|journalctl|logs|nodemon|ts-node-dev|pm2|repl|pause|deno|pwsh|powershell|bash|sh|cmd|wsl|get-credential|show-command|out-gridview|read-host|promptforchoice)\b)/i;

const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...BASE_DOCKER_GLOBAL_FLAGS, '-f', '--file', '-p', '--project-name',
  '--project-directory', '--env-file', '--profile', '--progress', '--ansi', '--parallel', '--wait-timeout',
]);

function findDockerRunExecIndex(cmdArgs: readonly string[]): number {
  for (let i = 0; i < cmdArgs.length; i++) {
    const a = cmdArgs[i];
    if (a === undefined || a === '--') break;
    if (a === 'run' || a === 'exec') return i;
    if (!a.startsWith('-')) {
      if (a === 'compose' || a === 'container') continue;
      break;
    }
    if (consumesNextDockerGlobalFlag(a, BASE_DOCKER_GLOBAL_FLAGS) || (!a.includes('=') && DOCKER_GLOBAL_VALUE_FLAGS.has(a))) i++;
  }
  return -1;
}

function extractContainerShellTail(containerCmd: string | null, containerCmdArgs: string[]): { body: string; isPwsh: boolean } | null {
  if (containerCmd === null) return null;
  const baseCmd = path.posix.basename(containerCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (POSIX_SHELL_BASE_SET.has(baseCmd)) {
    const { bodyIdx } = findPosixShellCAndBody(containerCmdArgs);
    return bodyIdx !== -1 && containerCmdArgs[bodyIdx] !== undefined ? { body: containerCmdArgs[bodyIdx], isPwsh: false } : null;
  }
  if (WIN_SHELL_BASE_SET.has(baseCmd)) {
    const cIdx = containerCmdArgs.findIndex(a => (baseCmd === 'cmd' ? /^\/c(?:$|[=:])/i.test(a) : isPwshCommandFlag((a.toLowerCase().split(':')[0] ?? a.toLowerCase()))));
    if (cIdx !== -1) {
      const first = containerCmdArgs[cIdx] ?? '';
      const tail = baseCmd !== 'cmd' && first.includes(':') ? [first.slice(first.indexOf(':') + 1), ...containerCmdArgs.slice(cIdx + 1)] : containerCmdArgs.slice(cIdx + 1);
      if (tail.length > 0) return { body: unwrapBalancedOuterQuotes(tail.join(' ').trim()), isPwsh: baseCmd !== 'cmd' };
    }
  }
  return { body: joinArgvPreservingQuotes([containerCmd, ...containerCmdArgs]), isPwsh: false };
}

function extractDockerContainerBody(cmdArgs: readonly string[], isKubectl = false): { body: string; isPwsh: boolean } | null {
  if (isKubectl) { const tgt = extractKubectlContainerTarget(cmdArgs); return tgt === null ? null : extractContainerShellTail(tgt.containerCmd, tgt.containerCmdArgs); }
  const runExecIdx = findDockerRunExecIndex(cmdArgs);
  if (runExecIdx === -1) return null;
  let skipNextValue = false, capturedEntrypoint: string | null = null, expectingEntrypointVal = false, pastDoubleDash = false, containerName: string | null = null, containerCmd: string | null = null;
  const containerCmdArgs: string[] = [];
  for (let i = runExecIdx + 1; i < cmdArgs.length; i++) {
    const arg = cmdArgs[i];
    if (arg === undefined) continue;
    if (expectingEntrypointVal) { expectingEntrypointVal = false; if (arg.trim().length > 0) capturedEntrypoint = arg; continue; }
    if (skipNextValue) { skipNextValue = false; continue; }
    if (!pastDoubleDash && containerCmd === null && arg === '--') { pastDoubleDash = true; continue; }
    if (!pastDoubleDash && (arg === '-T' || arg === '--no-TTY')) continue;
    if (!pastDoubleDash && containerName === null && arg.startsWith('-')) {
      if (arg === '--entrypoint') expectingEntrypointVal = true;
      else if (arg.startsWith('--entrypoint=')) { const v = arg.slice('--entrypoint='.length).trim(); if (v.length > 0) capturedEntrypoint = arg.slice('--entrypoint='.length); }
      else if (!arg.includes('=') && (DOCKER_VALUE_FLAG_SET.has(arg) || absorbsNextDockerShortValue(arg))) skipNextValue = true;
      continue;
    }
    if (containerName === null) { containerName = arg; if (capturedEntrypoint !== null) containerCmd = capturedEntrypoint; continue; }
    if (containerCmd === null) { containerCmd = arg; continue; }
    containerCmdArgs.push(arg);
  }
  return extractContainerShellTail(containerCmd, containerCmdArgs);
}

const PM_WRAPPER_VALUE_FLAGS = new Set([
  '-C', '--dir', '--cwd', '--prefix', '--filter', '-F', '-p', '--package', '--userconfig', '-w', '--workspace', '--registry', '--cache', '--loglevel', '--globalconfig', '--store-dir', '--reporter', '--mutex', '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type', '--config',
]);

const POSIX_SHELL_EXT_RE = /\.(?:exe|cmd|bat)$/;
const CMD_SLASH_C_RE = /^(?:\/[^\s;|&/]+)*\/[cr](?:[=:]?(.*))$/i;
const CMD_ATTACHED_SWITCH_FAST_RE = /\bcmd(?:\.exe)?\s[^\n;|&]*\/[cr][^\s;|&]/i;

const WSL_WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
const POSIX_SHELL_BASE_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const PM_WRAPPER_BASE_SET: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'yarn', 'pnpm', 'npm', 'bun']);
const PM_DELEGATE_SUBS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);

function joinArgvPreservingQuotes(rawTokens: readonly string[]): string {
  const tokens = expandAttachedWrapperTokens(rawTokens);
  const out: string[] = [];
  const shellStartIdx = findUnwrappedBodyCmdIndex(tokens);
  let posixBodyIdx = shellStartIdx > 0 && isSuOrEnvCommandPrefix(tokens.slice(0, shellStartIdx), tokens[shellStartIdx - 1]) ? shellStartIdx : -1;
  let winBodyStartIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (i === posixBodyIdx) {
      out.push(tok.includes("'") ? `"${tok.replace(DQ_ESCAPE_META_RE, '\\$1')}"` : `'${tok}'`);
      posixBodyIdx = -1;
      continue;
    }
    if (winBodyStartIdx !== -1 && i >= winBodyStartIdx) { out.push(tok); continue; }
    if (i === shellStartIdx && posixBodyIdx === -1 && winBodyStartIdx === -1) {
      const base = path.basename(tok).toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
      if (POSIX_SHELL_BASE_SET.has(base)) {
        const { bodyIdx } = findPosixShellCAndBody(tokens.slice(i + 1));
        if (bodyIdx !== -1) posixBodyIdx = i + 1 + bodyIdx;
      } else if (base === 'pwsh' || base === 'powershell') {
        const { cmdIdx } = findPwshCommandIndex(tokens.slice(i + 1));
        if (cmdIdx !== -1) winBodyStartIdx = (tokens[i + 1 + cmdIdx] ?? '').includes(':') ? i + 1 + cmdIdx : i + 2 + cmdIdx;
      } else if (base === 'cmd') {
        const cOff = tokens.slice(i + 1).findIndex(a => CMD_SLASH_C_RE.test(a));
        if (cOff !== -1 && tokens.slice(i + 1, i + 1 + cOff).every(a => a.startsWith('/'))) {
          winBodyStartIdx = (tokens[i + 1 + cOff] ?? '').length > 2 ? i + 1 + cOff : i + 1 + cOff + 1;
        }
      }
    }
    out.push(quoteArgvToken(tok));
  }
  return out.join(' ');
}

function extractWrapperScriptBody(baseNoExt: string, args: readonly string[]): string | null {
  if (baseNoExt === 'vitest' || baseNoExt === 'jest') return `${baseNoExt} ${joinArgvPreservingQuotes(args)}`.trim();
  if (baseNoExt === 'wsl') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) continue;
      const low = a.toLowerCase();
      if (low === '--' || low === '-e' || low === '--exec') return i + 1 < args.length ? joinArgvPreservingQuotes(args.slice(i + 1)) : null;
      if (WSL_WRAPPER_VALUE_FLAGS.has(low)) { i++; continue; }
      if (!a.startsWith('-')) return joinArgvPreservingQuotes(args.slice(i));
    }
    return null;
  }
  if (PM_WRAPPER_BASE_SET.has(baseNoExt)) {
    let sawDelegateSub = !(baseNoExt === 'pnpm' || baseNoExt === 'npm' || baseNoExt === 'bun');
    let skippedYarnSub = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) continue;
      if (a === '--') return i + 1 < args.length ? joinArgvPreservingQuotes(args.slice(i + 1)) : null;
      const acceptsCallFlag = baseNoExt === 'npx' || baseNoExt === 'bunx' || (baseNoExt === 'npm' && sawDelegateSub);
      if (acceptsCallFlag) {
        if (a === '-c' || a === '--call' || a === '--call=' || a === '-c=') return i + 1 < args.length ? (args[i + 1] ?? null) : null;
        if (a.startsWith('--call=')) return a.slice('--call='.length);
        if (a.startsWith('-c=')) return a.slice(3);
        if (!a.startsWith('--') && /^-[a-bd-oq-zA-Z]*c$/.test(a)) return i + 1 < args.length ? (args[i + 1] ?? null) : null;
        if (!a.startsWith('--') && /^-[a-bd-oq-zA-Z]*c(.+)$/.test(a)) return a.slice(a.indexOf('c') + 1);
      } else if (a === '-c') {
        i++;
        continue;
      }
      if (PM_WRAPPER_VALUE_FLAGS.has(a) || (!a.startsWith('--') && /^-[a-bd-oq-zA-Z]*p$/.test(a))) { i++; continue; }
      if (a.startsWith('-')) continue;
      const low = a.toLowerCase();
      if (!sawDelegateSub) {
        if (low === 'test') return `${baseNoExt} ${joinArgvPreservingQuotes(args.slice(i))}`;
        if (PM_DELEGATE_SUBS.has(low)) { sawDelegateSub = true; continue; }
        return null;
      }
      if (baseNoExt === 'yarn' && !skippedYarnSub && PM_DELEGATE_SUBS.has(low)) { skippedYarnSub = true; continue; }
      return low === 'test' ? `${baseNoExt} ${joinArgvPreservingQuotes(args.slice(i))}` : joinArgvPreservingQuotes(args.slice(i));
    }
    return null;
  }
  if (!Object.hasOwn(SHELL_BODY_WRAPPER_VALUE_FLAGS, baseNoExt)) return null;
  const valueFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[baseNoExt];
  let skippedWrapperPositional = false;
  let sawSuHelp = false;
  let sawPidFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const skipDdPos = (baseNoExt === 'timeout' || ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && !sawPidFlag)) && !skippedWrapperPositional ? 2 : 1;
    if (a === '--') return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : (i + skipDdPos < args.length ? joinArgvPreservingQuotes(args.slice(i + skipDdPos)) : null);
    if (baseNoExt === 'su') {
      if (a === '--help' || a === '--version' || a === '-h' || a === '-V') sawSuHelp = true;
      if (a === '--command' && i + 1 < args.length) return args[i + 1] ?? null;
      if (a.startsWith('--command=')) return a.slice('--command='.length);
      const suFlag = parseSuCommandShortFlag(a);
      if (suFlag !== null) return suFlag.attached.length > 0 ? suFlag.attached : (i + 1 < args.length ? args[i + 1] ?? null : null);
    }
    if (baseNoExt === 'env') {
      const envFlag = parseEnvSplitShortFlag(a);
      const takesNext = a === '--split-string' || (envFlag !== null && envFlag.attached.length === 0);
      const splitVal = takesNext ? (args[i + 1] ?? null) : (a.startsWith('--split-string=') ? a.slice(15) : (envFlag !== null ? envFlag.attached : null));
      if (splitVal !== null) return ['env', splitVal, ...(i + (takesNext ? 2 : 1) < args.length ? [joinArgvPreservingQuotes(args.slice(i + (takesNext ? 2 : 1)))] : [])].join(' ');
    }
    if ((baseNoExt === 'sudo' && isSudoInteractiveFlag(a)) || (baseNoExt === 'doas' && isDoasInteractiveFlag(a))) return 'bash';
    if ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && (a === '-p' || a === '--pid')) sawPidFlag = true;
    if ((valueFlags !== undefined && valueFlags.has(a)) || isWrapperConsumingShortCluster(baseNoExt, a)) { i++; continue; }
    if (a.startsWith('-') || a.includes('=')) continue;
    if (!skippedWrapperPositional && (baseNoExt === 'timeout' || (baseNoExt === 'su' && hasPreDashSuCommand(args, false, i + 1)) || ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && !sawPidFlag))) { skippedWrapperPositional = true; continue; }
    return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : joinArgvPreservingQuotes(args.slice(i));
  }
  return baseNoExt === 'su' && !sawSuHelp ? 'bash' : null;
}

export function extractRawScriptBody(ctx: ExecutionContext): string | null {
  const { payload, cmdBasename, args } = ctx;
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script' && !payload.templateOverride) return readCachedScriptFile(payload, ctx.cwd);
  return extractDirectCommandBody(cmdBasename, args);
}

function extractDirectCommandBody(cmdBasename: string, args: readonly string[]): string | null {
  const baseNoExt = cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
  if (baseNoExt === 'pwsh' || baseNoExt === 'powershell') {
    const { cmdIdx: idx } = findPwshCommandIndex(args);
    if (idx === -1) return null;
    const tok = args[idx] ?? '';
    const colonBody = tok.includes(':') ? tok.slice(tok.indexOf(':') + 1) : '';
    const parts = colonBody.length > 0 ? [colonBody, ...args.slice(idx + 1)] : args.slice(idx + 1);
    return parts.length > 0 ? unwrapBalancedOuterQuotes(parts.join(' ').trim()) : null;
  }
  if (POSIX_SHELL_BASE_SET.has(baseNoExt)) {
    const { bodyIdx } = findPosixShellCAndBody(args);
    return bodyIdx !== -1 ? (args[bodyIdx] ?? null) : null;
  }
  if (baseNoExt === 'cmd') {
    const idx = args.findIndex(a => CMD_SLASH_C_RE.test(a));
    if (idx === -1) return null;
    const m = CMD_SLASH_C_RE.exec(args[idx] ?? '');
    const tail = m?.[1] ?? '';
    const parts = tail.length > 0 ? [tail, ...args.slice(idx + 1)] : args.slice(idx + 1);
    return parts.filter(p => p.length > 0).length > 0 ? parts.join(' ').trim() : null;
  }
  if (baseNoExt === 'ssh') { const pos = collectSshPositionals(args, 'ssh'); return pos.length >= 2 ? pos.slice(1).join(' ') : null; }
  return DOCKER_CONTAINER_CMDS.has(baseNoExt) ? (extractDockerContainerBody(args, baseNoExt === 'kubectl')?.body ?? null) : extractWrapperScriptBody(baseNoExt, args);
}

const INTERACTIVE_FLAG_FAST_RE = /(?:(?:^|[\s;|&(])-[a-zA-Z]*i|--interactive|--inspect|--debug[_-]port|\bpdb\b)/i;
const NODE_INSPECT_FAST_RE = /\binspect\b/i;

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false): string | null {
  const interactive = (INTERACTIVE_FLAG_FAST_RE.test(body) ? matchInteractiveFlagInBody(body) : null)
    ?? (NODE_INSPECT_FAST_RE.test(body) ? NODE_INSPECT_SUBCMD_REGEX.exec(body) : null);
  if (interactive !== null) return (interactive[3] ?? interactive[4] ?? 'repl-app').toLowerCase();
  return (skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl');
}

function blockScriptPattern(hint: string, detail?: string): never { console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`); if (detail !== undefined) console.error(`   ${detail}`); console.error(`   Please use standard terminal commands instead.`); process.exit(1); }

function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0, isPwsh = false): void {
  const { sanitized: rawSan, dbSanitized: rawDbSan, nestedBodies, pwshNested, spans } = inspectShellQuoteSpans(rawBody, false, undefined, isPwsh);
  const [sanitized, dbSanitized] = isPwsh ? [stripPwshBacktickEscapes(rawSan), stripPwshBacktickEscapes(rawDbSan)] : [normalizePosixParamExpansions(rawSan), normalizePosixParamExpansions(rawDbSan)];
  const body = unwrapSegmentPrefixes(sanitized, findUnwrappedBodyCmdIndex, isPwsh);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh));
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const checkTui = TUI_FAST_REGEX.test(body) || (dbSanitized !== sanitized && TUI_FAST_REGEX.test(getUnwrappedDb())) || CMD_ATTACHED_SWITCH_FAST_RE.test(body);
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
  const dbOrSshCmd = findInteractiveDbOrSshInBody(dbSanitized.includes('\\') ? getUnwrappedDb() : dbSanitized); if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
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
    for (const sub of [...extractSshBodiesFromShellBody(body), ...collectUnquotedHerestringBodies(body)]) scanShellBody(ctx, sub, label, depth + 1);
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
