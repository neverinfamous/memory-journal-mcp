// @ts-nocheck
import { parseShellProgram } from '../shell-ir/shell-parser.js';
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
const HERESTR_BARE_REDIR_TOK_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)$/;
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

export function extractPreCmdHerestringBody(
  segTokens: readonly string[],
  bodyAfterSpan: string,
  decodedInner: string,
  rawSegPrefix?: string,
): string | null {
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
  const { decodedTail, rest } = scanGluedHerestringTail(bodyAfterSpan);
  const firstSeg = parseShellProgram(rest, 'posix').segments[0];
  return firstSeg !== undefined && startsWithPosixShellNoC(firstSeg.argv)
    ? `${gluedPrefix}${decodedInner}${decodedTail}`
    : null;
}

export function collectUnquotedHerestringBodies(body: string): string[] {
  if (!body.includes('<<<')) return [];
  const ir = parseShellProgram(body, 'posix');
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
