// @ts-nocheck
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { resolveRawHerestrPrefix } from './repl-ansi-c-decoder.js';
import { scanGluedHerestringTail } from './repl-quote-decoder.js';
import {
  classifyTasksetFlag,
  isWrapperConsumingShortCluster,
  parseEnvSplitShortFlag,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
} from './repl-shell-quote-utils.js';
import { findPosixShellCAndBody } from './system-command-context.js';

const POSIX_HERE_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const ENV_ASSIGN_TOK_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PRE_CMD_HERESTR_TOK_RE = /^(?:\d*|[A-Za-z_][A-Za-z0-9_]*=[\s\S]*|(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<)[\s\S]*)$/;
const HERESTR_FD_PREFIX_RE = /^(?:\d*|(?:[0-9]+|&)?(?:>>?|<>|<&|>&)\S*)$/;
const HERESTR_NON_HERE_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<)/;
const HERESTR_BARE_REDIR_TOK_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)$/;
const HERESTR_DIGITS_RE = /^\d+$/;

export interface PreHereCacheEntry {
  readonly isShellNoC: boolean;
  readonly wordEnd: number;
}
const HERE_WRAP_VAL_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-a', '--auth-type']),
  doas: new Set(['-u', '-C']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  time: new Set(['-o', '--output', '-f', '--format']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  chrt: new Set(['-p', '-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline']),
  exec: new Set(['-a']),
};
const HERE_POS_ARG_WRAPPERS: ReadonlySet<string> = new Set(['timeout', 'chrt', 'taskset']);
const HERE_EXTRA_WRAPPERS: ReadonlySet<string> = new Set(['command', 'builtin', 'nohup', 'setsid', 'taskset']);
const HERE_BS_ESC_RE = /\\(.)/g;
const HERE_QUOTES_RE = /['"]/g;

export function extractPosixHerestringTail(seg: string, head: string, hasCBody: boolean): string | null {
  if (hasCBody) return null;
  const hereIdx = seg.lastIndexOf('<<<');
  if (hereIdx === -1) return null;
  const cleanHead = head.split(/[<>]/, 1)[0] ?? '';
  const firstTok = (seg.slice(0, hereIdx).trimEnd().split(/\s+/)[0] ?? '').split(/[<>]/, 1)[0] ?? '';
  const slash = Math.max(firstTok.lastIndexOf('/'), firstTok.lastIndexOf('\\'));
  const fBase = (slash >= 0 ? firstTok.slice(slash + 1) : firstTok).toLowerCase().replace(/\.exe$/, '');
  if (!POSIX_HERE_SHELLS.has(cleanHead) && !POSIX_HERE_SHELLS.has(fBase)) return null;
  const tail = seg.slice(hereIdx + 3).trimStart();
  return tail.length > 0 ? tail : null;
}

function normalizeHerestrTok(tok: string): string {
  return tok.replace(HERE_BS_ESC_RE, '$1').replace(HERE_QUOTES_RE, '');
}

function isSubstLikePrefixTok(t: string): boolean {
  return (t.startsWith('$(') && t.endsWith(')')) || (t.startsWith('`') && t.length >= 2 && t.endsWith('`'));
}

function tryUnwrapEnvSplitHerestr(normToks: readonly string[], i: number, depth: number): boolean | null {
  const t = normToks[i] ?? '';
  const splitOpt = t === '--split-string' || t.startsWith('--split-string=') ? null : parseEnvSplitShortFlag(t);
  const splitVal = t.startsWith('--split-string=')
    ? t.slice('--split-string='.length)
    : (t === '--split-string' ? normToks[i + 1] : (splitOpt !== null ? (splitOpt.attached.length > 0 ? splitOpt.attached : normToks[i + 1]) : undefined));
  if (splitVal === undefined) return null;
  const consumesNext = t === '--split-string' || splitOpt?.attached.length === 0;
  const combined = [...tokenizeEnvSplitString(splitVal), ...normToks.slice(i + (consumesNext ? 2 : 1))];
  const k = skipLeadingEnvOptionsAndAssigns(combined);
  return k < combined.length && startsWithPosixShellNoC(combined.slice(k), depth + 1);
}

function startsWithPosixShellNoC(toks: readonly string[], depth = 0): boolean {
  if (depth >= 8) return false;
  const normToks = toks.map(normalizeHerestrTok);
  let i = 0;
  let activeWrap = '';
  let skippedPos = false;
  let sawPid = false;
  while (i < normToks.length) {
    const t = normToks[i] ?? '';
    if (activeWrap.length > 0) {
      if (t === '--') { i = resolveWrapperDoubleDashIndex(activeWrap, normToks, i, skippedPos, sawPid); activeWrap = ''; continue; }
      if (activeWrap === 'env') {
        const splitRes = tryUnwrapEnvSplitHerestr(normToks, i, depth);
        if (splitRes !== null) return splitRes;
      }
      if (t.startsWith('-')) {
        const tsFlag = activeWrap === 'taskset' ? classifyTasksetFlag(t) : 'none';
        if (tsFlag === 'pid' || (activeWrap === 'chrt' && (t === '-p' || t === '--pid'))) sawPid = true;
        else if (tsFlag === 'cpu-attached') { skippedPos = true; i++; continue; }
        i += (!t.includes('=') && HERE_WRAP_VAL_FLAGS[activeWrap]?.has(t) === true) || isWrapperConsumingShortCluster(activeWrap, t) ? 2 : 1;
        continue;
      }
      if (!skippedPos && HERE_POS_ARG_WRAPPERS.has(activeWrap) && (activeWrap === 'timeout' || !sawPid)) { skippedPos = true; i++; continue; }
      if ((activeWrap === 'sudo' || activeWrap === 'env') && ENV_ASSIGN_TOK_RE.test(t)) { i++; continue; }
      activeWrap = '';
    }
    if (ENV_ASSIGN_TOK_RE.test(t) || isSubstLikePrefixTok(t)) { i++; continue; }
    const slash = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
    const base = (slash >= 0 ? t.slice(slash + 1) : t).toLowerCase().replace(/\.exe$/, '');
    if (Object.hasOwn(HERE_WRAP_VAL_FLAGS, base) || HERE_EXTRA_WRAPPERS.has(base)) {
      activeWrap = base;
      skippedPos = false;
      sawPid = false;
      i++;
      continue;
    }
    return POSIX_HERE_SHELLS.has(base) && findPosixShellCAndBody(normToks.slice(i + 1), true).flagIdx === -1;
  }
  return false;
}

function areValidPreCmdHerestrTokens(tokens: readonly string[], limit = tokens.length): boolean {
  for (let i = 0; i < limit; i++) {
    const tok = tokens[i] ?? '';
    if (!PRE_CMD_HERESTR_TOK_RE.test(tok)) return false;
    if (HERESTR_BARE_REDIR_TOK_RE.test(tok)) i++;
  }
  return true;
}

function sliceFirstHerestrCommandLineEnd(text: string, startIdx = 0): number {
  let quote = '';
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote.length > 0) {
      if (esc) { esc = false; continue; }
      if (quote === '"' && ch === '\\') { esc = true; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '&' && (text[i + 1] === '>' || text[i - 1] === '>' || text[i - 1] === '<')) continue;
    if (ch === '|' && text[i - 1] === '>') continue;
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') return i;
  }
  return text.length;
}

function collectChainedHerestrOffsets(
  source: string,
  startIdx: number,
  endIdx: number,
): Array<{ offset: number; firstSpanEnd: number; wordEnd: number }> {
  const offsets: Array<{ offset: number; firstSpanEnd: number; wordEnd: number }> = [];
  let i = startIdx;
  while (i < endIdx) {
    while (i < endIdx && (source.charCodeAt(i) === 32 || source.charCodeAt(i) === 9)) i++;
    if (i >= endIdx) break;
    let tokEnd = i;
    while (tokEnd < endIdx) {
      const c = source.charCodeAt(tokEnd);
      if (c === 32 || c === 9 || c === 34 || c === 39 || c === 92 || c === 36 || c === 96) break;
      tokEnd++;
    }
    const tok = source.slice(i, tokEnd);
    const herePos = tok.indexOf('<<<');
    if (herePos !== -1 && herePos === tok.length - 3 && HERESTR_FD_PREFIX_RE.test(tok.slice(0, herePos))) {
      let opIdx = tokEnd;
      while (opIdx < endIdx && (source.charCodeAt(opIdx) === 32 || source.charCodeAt(opIdx) === 9)) opIdx++;
      if (opIdx >= endIdx) break;
      const tail = scanGluedHerestringTail(source, opIdx);
      offsets.push({ offset: tail.restStart, firstSpanEnd: tail.firstSpanEnd, wordEnd: tail.restStart });
      i = tail.restStart;
      continue;
    }
    if (tok.length === 0 || (!ENV_ASSIGN_TOK_RE.test(tok) && !HERESTR_NON_HERE_REDIR_RE.test(tok) && !HERESTR_DIGITS_RE.test(tok))) break;
    const stopChar = tokEnd < endIdx ? source.charCodeAt(tokEnd) : -1;
    if (stopChar === 34 || stopChar === 39 || stopChar === 92 || stopChar === 36 || stopChar === 96) {
      i = scanGluedHerestringTail(source, tokEnd).restStart;
      continue;
    }
    if (HERESTR_BARE_REDIR_TOK_RE.test(tok)) {
      let opIdx = tokEnd;
      while (opIdx < endIdx && (source.charCodeAt(opIdx) === 32 || source.charCodeAt(opIdx) === 9)) opIdx++;
      if (opIdx >= endIdx) break;
      i = scanGluedHerestringTail(source, opIdx).restStart;
      continue;
    }
    i = tokEnd;
  }
  return offsets;
}

export function slicePreHereRawPrefix(
  body: string,
  segStart: number,
  effStart: number,
  lastHereHint?: number,
): string | undefined {
  const lastHere = lastHereHint !== undefined ? lastHereHint : body.lastIndexOf('<<<', effStart - 1);
  if (lastHere < segStart) return undefined;
  let i = lastHere + 3;
  while (i < effStart && (body.charCodeAt(i) === 32 || body.charCodeAt(i) === 9)) i++;
  let sawWord = false;
  let paren = 0;
  while (i < effStart) {
    const c = body.charCodeAt(i);
    if (c === 92) { i += 2; sawWord = true; continue; }
    if (c === 40) { paren++; sawWord = true; i++; continue; }
    if (c === 41 && paren > 0) { paren--; i++; continue; }
    if (paren === 0 && (c === 32 || c === 9)) { if (sawWord) return undefined; }
    else sawWord = true;
    i++;
  }
  return body.slice(segStart, effStart);
}

export function extractPreCmdHerestringBody(
  segTokens: readonly string[],
  bodyAfterSpan: string | (() => string),
  decodedInner: string,
  rawSegPrefix?: string,
  bodyOffset = 0,
  preHereCache?: Map<number, PreHereCacheEntry>,
  outWordEnd?: { value: number },
): string | null {
  const cached = bodyOffset > 0 && preHereCache !== undefined ? preHereCache.get(bodyOffset) : undefined;
  if (cached !== undefined) {
    if (outWordEnd !== undefined) outWordEnd.value = cached.wordEnd;
    if (!cached.isShellNoC) return null;
    let cachedGlued = '';
    if (rawSegPrefix !== undefined) {
      const lh = rawSegPrefix.lastIndexOf('<<<');
      cachedGlued = lh !== -1 ? rawSegPrefix.slice(lh + 3).trimStart() : '';
    } else if (segTokens.length > 0) {
      const lastTok = segTokens[segTokens.length - 1] ?? '';
      const hereIdx = lastTok.indexOf('<<<');
      if (hereIdx !== -1) cachedGlued = lastTok.slice(hereIdx + 3);
      else if (segTokens.length >= 2 && (segTokens[segTokens.length - 2]?.endsWith('<<<') ?? false)) cachedGlued = lastTok;
    }
    const source = typeof bodyAfterSpan === 'function' ? bodyAfterSpan() : bodyAfterSpan;
    const { decodedTail } = scanGluedHerestringTail(source, bodyOffset);
    return `${cachedGlued}${decodedInner}${decodedTail}`;
  }
  const resolved = rawSegPrefix !== undefined ? resolveRawHerestrPrefix(rawSegPrefix) : null;
  if (rawSegPrefix !== undefined && resolved === null) return null;
  const checkToks = resolved?.checkToks ?? segTokens;
  let checkLimit = resolved?.checkLimit ?? segTokens.length - 1;
  let gluedPrefix = resolved?.gluedPrefix ?? '';
  if (resolved === null) {
    if (segTokens.length === 0) return null;
    const lastTok = segTokens[segTokens.length - 1] ?? '';
    let hereIdx = lastTok.indexOf('<<<');
    if (hereIdx !== -1) {
      if (!HERESTR_FD_PREFIX_RE.test(lastTok.slice(0, hereIdx))) return null;
      gluedPrefix = lastTok.slice(hereIdx + 3);
    } else if (segTokens.length >= 2) {
      const prevTok = segTokens[segTokens.length - 2] ?? '';
      hereIdx = prevTok.indexOf('<<<');
      if (hereIdx === -1 || hereIdx !== prevTok.length - 3 || !HERESTR_FD_PREFIX_RE.test(prevTok.slice(0, hereIdx))) return null;
      checkLimit = segTokens.length - 2;
      gluedPrefix = lastTok;
    } else return null;
  }
  if (!areValidPreCmdHerestrTokens(checkToks, checkLimit)) return null;
  const afterSource = typeof bodyAfterSpan === 'function' ? bodyAfterSpan() : bodyAfterSpan;
  const { decodedTail, rest, restStart } = scanGluedHerestringTail(afterSource, bodyOffset);
  if (outWordEnd !== undefined) outWordEnd.value = restStart;
  const cmdStart = bodyOffset > 0 ? restStart : 0;
  const lineTarget = bodyOffset > 0 ? afterSource : rest;
  const cmdEnd = sliceFirstHerestrCommandLineEnd(lineTarget, cmdStart);
  const cmdLine = lineTarget.slice(cmdStart, cmdEnd);
  const firstSeg = parseShellProgram(cmdLine, 'posix').segments[0];
  const isShellNoC = firstSeg !== undefined && startsWithPosixShellNoC(firstSeg.argv);
  if (bodyOffset > 0 && preHereCache !== undefined) {
    preHereCache.set(bodyOffset, { isShellNoC, wordEnd: restStart });
    if (cmdLine.includes('<<<')) {
      for (const entry of collectChainedHerestrOffsets(afterSource, cmdStart, cmdEnd)) {
        const val: PreHereCacheEntry = { isShellNoC, wordEnd: entry.wordEnd };
        preHereCache.set(entry.offset, val);
        if (entry.firstSpanEnd > 0 && entry.firstSpanEnd !== entry.offset) preHereCache.set(entry.firstSpanEnd, val);
      }
    }
  }
  return isShellNoC ? `${gluedPrefix}${decodedInner}${decodedTail}` : null;
}

export function collectUnquotedHerestringBodies(
  body: string,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
): string[] {
  if (!body.includes('<<<')) return [];
  const ir = typeof irOrProvider === 'function'
    ? irOrProvider()
    : (irOrProvider ?? parseShellProgram(body, 'posix'));
  const out: string[] = [];
  for (const seg of ir.segments) {
    const decoded: string[] = [];
    for (const redir of seg.redirections) {
      if (redir.op === '<<<' && redir.target !== undefined && redir.target.decoded.length > 0) {
        decoded.push(redir.target.decoded);
      }
    }
    if (decoded.length > 0 && startsWithPosixShellNoC(seg.argv)) {
      out.push(...decoded);
    }
  }
  return out;
}
