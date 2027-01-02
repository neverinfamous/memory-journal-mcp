// @ts-nocheck
import { type ShellSegmentToken, tokenizeShellSegmentDetailed } from './repl-ansi-c-decoder.js';
import {
  ENV_ASSIGN_RE,
  SHELL_BODY_BARE_REDIR_RE,
  SHELL_BODY_CONTROL_PREFIXES,
  SHELL_BODY_REDIR_RE,
  expandAttachedWrapperTokens,
  isWrapperConsumingShortCluster,
  normalizeShellCmdToken,
} from './repl-shell-quote-utils.js';
import { isWrapperOrPmCommand, unwrapShellWrapperChain } from './repl-tui-constants.js';

const SEGMENT_DIR_PREFIX_RE = /^.*[/\\]/;
const RG_WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat)$/;
const CMD_PRINT_ONLY_RE = /[vV]/;
const EXEC_BOOL_CLUSTER_RE = /^-[cl]+$/;
const EXEC_ARGV0_NEXT_RE = /^-[cl]*a$/;
const EXEC_ARGV0_ATTACHED_RE = /^-[cl]*a.+$/;
const TIME_VALUE_FLAGS = new Set(['-o', '-f', '--output', '--format']);
const TIME_BOOL_OR_ATTACHED_RE = /^(?:-[apqv]+|--(?:append|portability|quiet|verbose)|--(?:output|format)=.*|-[apqv]*[of].+)$/;
const UNQUOTED_REDIR_PREFIX_RE = /^(?:[0-9]+|&)?(?:>>(?!\()|>(?!\()|<>|<&|>&|<<<?|<(?!\())/;

function advanceCommandBuiltins(toks: readonly string[], startIdx: number, lowTok: string, isPwsh: boolean): number | null {
  let idx = startIdx + 1;
  if (lowTok === 'command') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (!opt.startsWith('-') || opt === '-') break;
      if (opt === '-v' || opt === '-V' || (!opt.startsWith('--') && CMD_PRINT_ONLY_RE.test(opt.slice(1)))) return null;
      idx++;
    }
    return idx;
  }
  if (lowTok === 'time') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (TIME_VALUE_FLAGS.has(opt) || isWrapperConsumingShortCluster('time', opt)) { idx += 2; continue; }
      if (TIME_BOOL_OR_ATTACHED_RE.test(opt)) { idx++; continue; }
      break;
    }
    return idx;
  }
  if (lowTok === 'exec') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (EXEC_BOOL_CLUSTER_RE.test(opt) || EXEC_ARGV0_ATTACHED_RE.test(opt)) { idx++; continue; }
      if (EXEC_ARGV0_NEXT_RE.test(opt)) { idx += 2; continue; }
      break;
    }
    return idx;
  }
  while (idx < toks.length) {
    const raw = toks[idx] ?? '';
    const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
    if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
    if (opt === '--') idx++;
    break;
  }
  return idx;
}

function skipSegmentLeadingPrefixes(toks: readonly string[], isPwsh: boolean): { idx: number; sawEval: boolean } | null {
  let idx = 0;
  let sawEval = false;
  while (idx < toks.length) {
    const raw = toks[idx] ?? '';
    const normTok = isPwsh ? raw : normalizeShellCmdToken(raw);
    const lowTok = normTok.toLowerCase();
    if (lowTok === 'command' || lowTok === 'builtin' || lowTok === 'eval' || lowTok === 'time' || lowTok === 'exec') {
      if (lowTok === 'eval') sawEval = true;
      const nextIdx = advanceCommandBuiltins(toks, idx, lowTok, isPwsh);
      if (nextIdx === null) return null;
      idx = nextIdx;
      continue;
    }
    if (SHELL_BODY_CONTROL_PREFIXES.has(lowTok) || SHELL_BODY_REDIR_RE.test(normTok) || ENV_ASSIGN_RE.test(normTok)) {
      idx++;
      if (SHELL_BODY_BARE_REDIR_RE.test(normTok)) idx++;
      continue;
    }
    break;
  }
  return { idx, sawEval };
}

export function stripUnquotedRedirTokens(tokens: readonly ShellSegmentToken[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.hasUnquotedRedir && UNQUOTED_REDIR_PREFIX_RE.test(tok.text)) {
      if (SHELL_BODY_BARE_REDIR_RE.test(tok.text)) i++;
      continue;
    }
    cleaned.push(tok.text);
  }
  return cleaned;
}

/** [INTENT]: Strip leading prefixes/assigns and unwrap wrapper chains (incl. env -S) from pre-tokenized segment argv. */
export function unwrapShellSegmentTokens(
  rawTokens: readonly string[],
  isPwsh = false,
  includePm: boolean | 'exec-only' = true,
): { base: string; args: string[]; evalJoinedBody?: string } | null {
  let curToks: readonly string[] = expandAttachedWrapperTokens(rawTokens);
  let evalJoinedBody: string | undefined;
  for (let pass = 0; pass < 8; pass++) {
    const leadRes = skipSegmentLeadingPrefixes(curToks, isPwsh);
    if (leadRes === null) return null;
    if (leadRes.sawEval && evalJoinedBody === undefined) {
      evalJoinedBody = curToks.slice(leadRes.idx).join(' ');
    }
    const startIdx = leadRes.idx;
    const headTok = curToks[startIdx];
    if (headTok === undefined) return null;
    if (isPwsh && headTok === '.' && startIdx + 1 < curToks.length) {
      curToks = expandAttachedWrapperTokens(curToks.slice(startIdx + 1));
      continue;
    }
    const headBase = (isPwsh ? headTok : normalizeShellCmdToken(headTok)).replace(SEGMENT_DIR_PREFIX_RE, '').toLowerCase();
    const isWrapper = isWrapperOrPmCommand(headBase, includePm !== false);
    const unwrapped = isWrapper ? unwrapShellWrapperChain(headBase, curToks.slice(startIdx + 1), includePm) : null;
    const rawNextBase = unwrapped !== null
      ? (isPwsh ? unwrapped.cmdBasename : normalizeShellCmdToken(unwrapped.cmdBasename)).replace(SEGMENT_DIR_PREFIX_RE, '').toLowerCase()
      : headBase;
    const nextBase = rawNextBase.includes('.') ? rawNextBase.replace(RG_WIN_EXEC_EXT_RE, '') : rawNextBase;
    if (SHELL_BODY_CONTROL_PREFIXES.has(nextBase) || nextBase === 'eval' || nextBase === 'time' || nextBase === 'exec') {
      curToks = expandAttachedWrapperTokens([nextBase, ...(unwrapped !== null ? unwrapped.args : curToks.slice(startIdx + 1))]);
      continue;
    }
    const args = unwrapped !== null ? [...unwrapped.args] : curToks.slice(startIdx + 1);
    return evalJoinedBody !== undefined ? { base: nextBase, args, evalJoinedBody } : { base: nextBase, args };
  }
  return null;
}

/** [INTENT]: Tokenize, strip unquoted redirections and leading prefixes/assigns, and unwrap wrapper chains (incl. env -S). */
export function unwrapShellSegmentCommand(seg: string, isPwsh = false, includePm: boolean | 'exec-only' = true): { base: string; args: string[] } | null {
  return unwrapShellSegmentTokens(stripUnquotedRedirTokens(tokenizeShellSegmentDetailed(seg, isPwsh)), isPwsh, includePm);
}
