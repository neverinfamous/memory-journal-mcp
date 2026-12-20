// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import {
  collectArgJsonValueIndices,
  collectJqFilterQuoteExemptIndices,
  collectSearchLiteralQuoteExemptIndices,
  findWslShellInlineScriptIndex,
  stripRedundantArgQuotes,
} from './arg-quote-stripper.js';
import { hasBalancedWrappingQuotes } from './regex-healer.js';
import { BUILT_INS } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { isWslEnvCommand, sanitizeInnerWslEnvArgs } from './wsl-env-sanitizer.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWslPath,
  sanitizeWslRegex,
  findPatternExprIndex,
  inspectCombinedShortFlag,
  appendWslEnvArgs,
  buildPwshWrapper,
  escapeUnixArg,
  isPwsh,
  isCmd,
} from './command-utils.js';
import type { ExecPayload } from './schema.js';

export { collectArgJsonValueIndices, findWslShellInlineScriptIndex, stripRedundantArgQuotes };

const GREP_BASENAMES = new Set(['grep', 'grep.exe']);
const BUILT_INS_SET: ReadonlySet<string> = new Set(BUILT_INS);
const SEARCH_BASENAMES = new Set(['grep', 'grep.exe', 'egrep', 'fgrep', 'rg', 'rg.exe']);
const WSL_PATTERN_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sed: new Set(['-e', '--expression']),
  awk: new Set(['-F', '--field-separator', '-v', '--assign', '-e', '--source']),
  gawk: new Set(['-F', '--field-separator', '-v', '--assign', '-e', '--source']),
  grep: new Set(['-e', '--regexp']),
  egrep: new Set(['-e', '--regexp']),
  fgrep: new Set(['-e', '--regexp']),
  rg: new Set(['-e', '--regexp', '-r', '--replace', '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator']),
  find: new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex']),
};
const JQ_TWO_VALUE_EXEMPT_FLAGS = new Set(['--arg', '--argjson']);
const JQ_ONE_VALUE_EXEMPT_FLAGS = new Set(['--rawfile', '--slurpfile', '--argfile']);

const RG_PATTERN_SHORT_TAIL_CHARS: ReadonlySet<string> = new Set(['e', 'r', 'g']);
const GREP_MATCHER_FLAGS: ReadonlySet<string> = new Set([
  '-E', '--extended-regexp', '-G', '--basic-regexp', '-P', '--perl-regexp', '-F', '--fixed-strings',
]);
const GREP_SHORT_MATCHER_CLUSTER_RE = /^-[a-zA-DH-OQ-Z]*[EGPF][a-zA-Z]*$/;

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();
const WSL_PATTERN_FLAG_SET: ReadonlySet<string> = new Set(['-e', '--regexp', '--expression', '--source']);
const PATTERN_FLAG_TOOL_SET: ReadonlySet<string> = new Set(['rg', 'grep', 'egrep', 'fgrep', 'sed', 'awk', 'gawk']);

function hasAttachedPatternOrFileFlag(arg: string, isPatternFlagTool: boolean): boolean {
  if (isPatternFlagTool && ((arg.startsWith('-e') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--regexp=') || arg.startsWith('--expression=') || arg.startsWith('--source='))) return true;
  return (arg.startsWith('-f') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--file=') || arg.startsWith('--from-file=');
}

export function collectWslPathExemptIndices(cmd: string, args: readonly string[], precomputedPatternIdx?: number): ReadonlySet<number> {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(WSL_PATTERN_VALUE_FLAGS, base) ? WSL_PATTERN_VALUE_FLAGS[base] : undefined;
  const isJq = base === 'jq' || base === 'yq';
  if (valueFlags === undefined && !isJq) {
    const patternIdx = precomputedPatternIdx !== undefined ? precomputedPatternIdx : findPatternExprIndex(cmd, args);
    return patternIdx !== -1 ? new Set([patternIdx]) : EMPTY_INDEX_SET;
  }
  const inferPattern = precomputedPatternIdx === undefined && base !== 'find';
  const isPatternFlagTool = PATTERN_FLAG_TOOL_SET.has(base);
  let exempt: Set<number> | null = precomputedPatternIdx !== undefined && precomputedPatternIdx !== -1 ? new Set([precomputedPatternIdx]) : null;
  const toolValueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let seenDoubleDash = false, foundPattern = !inferPattern, patternSuppliedByFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!seenDoubleDash && a === '--') { seenDoubleDash = true; if (foundPattern || patternSuppliedByFlag) break; continue; }
    if (!seenDoubleDash) {
      if (isJq && (JQ_TWO_VALUE_EXEMPT_FLAGS.has(a) || JQ_ONE_VALUE_EXEMPT_FLAGS.has(a))) {
        exempt ??= new Set();
        if (i + 1 < args.length) exempt.add(i + 1);
        if (JQ_TWO_VALUE_EXEMPT_FLAGS.has(a) && i + 2 < args.length) exempt.add(i + 2);
        i += 2; continue;
      }
      if (inferPattern && hasAttachedPatternOrFileFlag(a, isPatternFlagTool)) { patternSuppliedByFlag = true; continue; }
      const shortInfo = inspectCombinedShortFlag(base, a, toolValueFlags);
      if (inferPattern && isPatternFlagTool && ((WSL_PATTERN_FLAG_SET.has(a) && i + 1 < args.length) || (shortInfo.tailChar === 'e' && shortInfo.takesSeparateValue && i + 1 < args.length))) foundPattern = true;
      else if (inferPattern && shortInfo.hasAttachedValue && (shortInfo.tailChar === 'f' || (isPatternFlagTool && shortInfo.tailChar === 'e'))) { patternSuppliedByFlag = true; continue; }
      const tailFlag = shortInfo.shortPrefix.length === 2 ? a : (shortInfo.tailChar.length > 0 ? `-${shortInfo.tailChar}` : '');
      const isPatternValue = (valueFlags !== undefined && (valueFlags.has(a) || (shortInfo.takesSeparateValue && tailFlag.length > 0 && valueFlags.has(tailFlag)))) || (base === 'rg' && shortInfo.takesSeparateValue && RG_PATTERN_SHORT_TAIL_CHARS.has(shortInfo.tailChar));
      if (isPatternValue && i + 1 < args.length) { (exempt ??= new Set()).add(i + 1); i += 1; continue; }
      if (shortInfo.takesSeparateValue && i + 1 < args.length) { if (inferPattern && (a === '-f' || a === '--file' || a === '--from-file' || shortInfo.tailChar === 'f')) patternSuppliedByFlag = true; i += 1; continue; }
      if (inferPattern && base === 'rg' && a === '--files') { patternSuppliedByFlag = true; continue; }
      if (a.startsWith('-')) continue;
    }
    if (inferPattern && !patternSuppliedByFlag && !foundPattern) { foundPattern = true; (exempt ??= new Set()).add(i); }
    if (seenDoubleDash) break;
  }
  return exempt ?? EMPTY_INDEX_SET;
}

function hasOddTrailingBackslashes(pattern: string): boolean {
  if (!pattern.endsWith('$')) return false;
  let slashes = 0;
  for (let i = pattern.length - 2; i >= 0 && pattern[i] === '\\'; i--) slashes += 1;
  return slashes % 2 === 1;
}

interface SearchMatcherFlags {
  hasFixedStrings: boolean;
  hasBasicRegexp: boolean;
  hasPcre2: boolean;
  hasAnyExplicitGrepMatcher: boolean;
}

function scanSearchMatcherFlags(cmd: string, args: readonly string[]): SearchMatcherFlags {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let hasFixedStrings = false;
  let hasBasicRegexp = false;
  let hasPcre2 = false;
  let hasAnyExplicitGrepMatcher = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (GREP_MATCHER_FLAGS.has(a)) hasAnyExplicitGrepMatcher = true;
    if (a === '-F' || a === '--fixed-strings') hasFixedStrings = true;
    else if (a === '-G' || a === '--basic-regexp') hasBasicRegexp = true;
    else if (a === '-P' || a === '--pcre2' || a === '--perl-regexp') hasPcre2 = true;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const head = shortInfo.shortPrefix;
    if (head.length > 1 && GREP_SHORT_MATCHER_CLUSTER_RE.test(head)) {
      hasAnyExplicitGrepMatcher = true;
      if (head.includes('F')) hasFixedStrings = true;
      if (head.includes('G')) hasBasicRegexp = true;
      if (head.includes('P')) hasPcre2 = true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  return { hasFixedStrings, hasBasicRegexp, hasPcre2, hasAnyExplicitGrepMatcher };
}

function switchGrepMatcherToPcre2(cmd: string, args: string[]): boolean {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let switched = false;
  let hasPcre2 = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const head = shortInfo.shortPrefix;
    if (a === '-P' || a === '--perl-regexp' || (head.length > 1 && GREP_SHORT_MATCHER_CLUSTER_RE.test(head) && head.includes('P'))) {
      hasPcre2 = true;
    } else if (a === '-E' || a === '--extended-regexp') {
      args[i] = '-P';
      switched = true;
    } else if (head.length > 1 && GREP_SHORT_MATCHER_CLUSTER_RE.test(head) && head.includes('E')) {
      args[i] = head.replaceAll('E', 'P') + a.slice(head.length);
      switched = true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  if (!switched && !hasPcre2) {
    args.unshift('-P');
    return true;
  }
  return false;
}

function escapeWslRegexLineEndings(localCmd: string, localArgs: string[], patternIdx: number): { cmd: string; args: string[]; mutated: boolean } {
  const base = path.basename(localCmd).toLowerCase();
  if (patternIdx === -1 || base === 'fgrep') return { cmd: localCmd, args: localArgs, mutated: false };
  const matcherFlags = scanSearchMatcherFlags(localCmd, localArgs);
  if (matcherFlags.hasFixedStrings) return { cmd: localCmd, args: localArgs, mutated: false };
  const isGrepBase = GREP_BASENAMES.has(base);
  const isBasicRegexp = matcherFlags.hasBasicRegexp;
  if (isGrepBase && isBasicRegexp) {
    return { cmd: localCmd, args: localArgs, mutated: false };
  }
  const originalPattern = localArgs[patternIdx];
  if (originalPattern === undefined) return { cmd: localCmd, args: localArgs, mutated: false };
  const pcre2 = matcherFlags.hasPcre2;
  let updatedPattern = sanitizeWslRegex(originalPattern, { pcre2 });
  let nextArgs: string[] | null = null;
  if (updatedPattern !== originalPattern) {
    nextArgs = [...localArgs];
    nextArgs[patternIdx] = updatedPattern;
  }

  let activeIdx = patternIdx;
  if (updatedPattern !== originalPattern && isGrepBase && !matcherFlags.hasAnyExplicitGrepMatcher) {
    nextArgs ??= [...localArgs];
    nextArgs.unshift('-E');
    activeIdx += 1;
  }

  updatedPattern = (nextArgs ?? localArgs)[activeIdx] ?? updatedPattern;
  if (!updatedPattern.endsWith('$') || hasOddTrailingBackslashes(updatedPattern)) {
    return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
  }

  const isEgrep = base === 'egrep' || base === 'egrep.exe';
  const isGrepOrEgrep = isGrepBase || isEgrep;
  const isRg = base === 'rg' || base === 'rg.exe';
  let resolvedCmd = localCmd;
  if (isGrepOrEgrep) {
    if (isBasicRegexp) return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
    nextArgs ??= [...localArgs];
    if (switchGrepMatcherToPcre2(localCmd, nextArgs)) {
      activeIdx += 1;
    }
    if (isEgrep) resolvedCmd = 'grep';
  } else if (isRg && !pcre2) {
    // [INVARIANT]: Never rewrite ripgrep `-E` (--encoding) into `-P`; prepend `-P` cleanly instead.
    nextArgs ??= [...localArgs];
    nextArgs.unshift('-P');
    activeIdx += 1;
  }
  const current = (nextArgs ?? localArgs)[activeIdx];
  if (current !== undefined) {
    nextArgs ??= [...localArgs];
    nextArgs[activeIdx] = current.replace(/\$$/, () => '\\r?$');
  }
  return { cmd: resolvedCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
}

const ATTACHED_REDIR_RE = /^([0-9]?>>?|[0-9]?<)(.+)$/;
const DECIMAL_VER_TARGET_RE = /^\d+\.\d+(?:\.\d+)*(?:-[A-Za-z0-9.]+)?$/;
const FD_REDIR_TARGET_RE = /^&(?:\d+|-)$/;

export function normalizeWslCommandArgs(cmd: string, args: string[], alreadyStrippedQuotes = false): { cmd: string; args: string[] } {
  const wslCmd = convertToWslPath(cmd);
  const baseCmd = path.basename(wslCmd).toLowerCase();
  const baseNoExe = baseCmd.endsWith('.exe') ? baseCmd.slice(0, -4) : baseCmd;
  let hasConvertible = false;
  let hasOuterQuotes = false;
  for (const a of args) {
    if (!hasConvertible && (a.includes(':') || a.includes('\\'))) hasConvertible = true;
    if (!alreadyStrippedQuotes && !hasOuterQuotes && (a.startsWith("'") || a.startsWith('"'))) hasOuterQuotes = true;
    if (hasConvertible && (alreadyStrippedQuotes || hasOuterQuotes)) break;
  }
  const isSearchCmd = SEARCH_BASENAMES.has(baseCmd);
  const patternExprIdx = hasConvertible || isSearchCmd || hasOuterQuotes ? findPatternExprIndex(wslCmd, args) : -1;
  const exempt = hasConvertible ? collectWslPathExemptIndices(wslCmd, args, patternExprIdx) : null;
  const searchLiteralExempt = !hasOuterQuotes
    ? null
    : collectSearchLiteralQuoteExemptIndices(wslCmd, args, patternExprIdx);
  const jqFilterExempt = !hasOuterQuotes ? null : collectJqFilterQuoteExemptIndices(wslCmd, args);
  const argJsonValues = baseNoExe === 'jq' || baseNoExe === 'yq' ? collectArgJsonValueIndices(wslCmd, args) : null;
  const inlineScriptIdx = findWslShellInlineScriptIndex(baseNoExe, args);

  let outArgs: string[] | null = null;
  for (let idx = 0; idx < args.length; idx++) {
    const a = args[idx];
    if (a === undefined) continue;
    let next = a;
    if (!((inlineScriptIdx !== -1 && idx === inlineScriptIdx) || argJsonValues?.has(idx) === true || searchLiteralExempt?.has(idx) === true)) {
      if (
        !alreadyStrippedQuotes && (
          (next.startsWith('"') && jqFilterExempt?.has(idx) !== true && hasBalancedWrappingQuotes(next, '"')) ||
          (next.startsWith("'") && hasBalancedWrappingQuotes(next, "'"))
        )
      ) {
        next = next.slice(1, -1);
      }
      if (exempt?.has(idx) !== true && (next.includes(':') || next.includes('\\'))) {
        next = convertToWslPath(next);
      }
    }
    if (next !== a) {
      outArgs ??= [...args];
      outArgs[idx] = next;
    }
  }

  let finalCmd = wslCmd;
  if (baseCmd === 'diff' || baseCmd === 'diff.exe') {
    const activeArgs = outArgs ?? args;
    if (!activeArgs.includes('--strip-trailing-cr')) {
      outArgs ??= [...args];
      outArgs.unshift('--strip-trailing-cr');
    }
  } else if (isSearchCmd) {
    const escaped = escapeWslRegexLineEndings(wslCmd, outArgs ?? args, patternExprIdx);
    finalCmd = escaped.cmd;
    if (escaped.mutated) outArgs = escaped.args;
  }

  return { cmd: finalCmd, args: outArgs ?? args };
}

const SHELL_OPERATORS = ['&&', '||', '|', '|&', '>', '>>', '<', '<<', '<<<', ';', '2>', '1>', '2>&1', '&'];
const SHELL_OPERATORS_SET = new Set(SHELL_OPERATORS);
const SHELL_OP_VALUE_FLAGS = new Set([
  '-d', '--delimiter', '-e', '-f', '-F', '-t', '--field-separator',
  '-m', '--message', '--msg', '-b', '--body', '--title',
]);

const HARD_SHELL_META_RE = /[|&;<>$`{}\r\n]/;
const ROOTED_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/])/;
const PAREN_SHELL_META_RE = /[()]/;

function matchAttachedRedirection(trimmed: string): RegExpMatchArray | null {
  if (!trimmed.includes('>') && !trimmed.includes('<')) return null;
  const m = trimmed.match(ATTACHED_REDIR_RE);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const target = m[2];
  if (target.startsWith('=') || target.startsWith('<') || target.startsWith('>') || target.includes('>')) return null;
  if ((m[1] === '>' || m[1] === '<') && DECIMAL_VER_TARGET_RE.test(target)) return null;
  return m;
}

const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function isShellWrapExemptArg(idx: number, trimmed: string, firstFindExecIdx: number, localArgs: readonly string[], exemptIndices: ReadonlySet<number>): boolean {
  if (exemptIndices.has(idx)) return true;
  const prev = idx > 0 ? localArgs[idx - 1] : undefined;
  return (prev !== undefined && SHELL_OP_VALUE_FLAGS.has(prev)) || (firstFindExecIdx !== -1 && idx > firstFindExecIdx && trimmed === ';');
}

const SIMPLE_CMD_RE = /^[a-zA-Z0-9_.-]+$/;

export function wrapBuiltinOrShellCommand(localCmd: string, localArgs: string[], target: ExecPayload['target']): { cmd: string; args: string[] } {
  const localCmdLower = localCmd.toLowerCase();
  if (target !== 'wsl2' && !BUILT_INS_SET.has(localCmdLower)) return { cmd: localCmd, args: localArgs };
  const localBase = path.basename(localCmdLower).replace(/\.exe$/, '');
  if (findWslShellInlineScriptIndex(localCmd, localArgs) !== -1) return { cmd: localCmd, args: localArgs };
  const firstFindExecIdx = localBase === 'find' ? localArgs.findIndex(x => FIND_EXEC_FLAGS.has(x)) : -1;
  let cachedExemptIndices: ReadonlySet<number> | null = null;
  const getExemptIndices = (): ReadonlySet<number> => (cachedExemptIndices ??= collectWslPathExemptIndices(localCmd, localArgs));
  let hasCmdMeta = false;
  if (!SIMPLE_CMD_RE.test(localCmd)) {
    const hasHardShellMeta = HARD_SHELL_META_RE.test(localCmd);
    const isRootedPath = ROOTED_PATH_RE.test(localCmd);
    const hasParenCmdMeta = PAREN_SHELL_META_RE.test(localCmd) && !(isRootedPath && !hasHardShellMeta);
    const isPlainSpacedPath = localCmd.includes(' ') && !hasHardShellMeta && !hasParenCmdMeta && (isRootedPath || (!(process.platform === 'win32' && hasUnsafeWin32PathSyntax(localCmd)) && fs.existsSync(localCmd)));
    hasCmdMeta = hasHardShellMeta || hasParenCmdMeta || (localCmd.includes(' ') && !isPlainSpacedPath);
  }
  const hasArgMeta = localArgs.some((a, idx) => {
    const trimmed = (a.length > 0 && a.charCodeAt(0) > 32 && a.charCodeAt(a.length - 1) > 32) ? a : a.trim();
    return (SHELL_OPERATORS_SET.has(trimmed) || matchAttachedRedirection(trimmed) !== null) && !isShellWrapExemptArg(idx, trimmed, firstFindExecIdx, localArgs, getExemptIndices());
  });
  if (!BUILT_INS_SET.has(localCmdLower) && !(target === 'wsl2' && (hasCmdMeta || hasArgMeta))) return { cmd: localCmd, args: localArgs };
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${sanitizeBannerToken(localCmd)}' is a shell built-in or contains shell metacharacters.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically routing through system shell to prevent execution failure...${ANSI_RESET}`);
  if (process.platform === 'win32' && target !== 'wsl2') return buildPwshWrapper(localCmd, localArgs);
  const exemptIndices = getExemptIndices();
  const renderedArgs = localArgs.map((a, idx) => {
    const trimmed = a.trim();
    const skipOp = isShellWrapExemptArg(idx, trimmed, firstFindExecIdx, localArgs, exemptIndices);
    if (!skipOp && SHELL_OPERATORS_SET.has(trimmed)) return trimmed;
    const redir = !skipOp ? matchAttachedRedirection(trimmed) : null;
    if (redir?.[1] !== undefined && redir[2] !== undefined) return FD_REDIR_TARGET_RE.test(redir[2]) ? trimmed : `${redir[1]}${escapeUnixArg(redir[2], false)}`;
    return escapeUnixArg(a, false);
  });
  return { cmd: 'sh', args: ['-c', [hasCmdMeta ? localCmd : escapeUnixArg(localCmd, false), ...renderedArgs].join(' ')] };
}

function findEmbeddedShellInlineIdx(cmdBase: string, args: readonly string[]): number {
  const isCmdShell = isCmd(cmdBase);
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    if (low === '--') return -1;
    if (isCmdShell) {
      if (low === '/k') return -1;
      if (low === '/c') return i;
      continue;
    }
    const head = low.includes(':') ? low.slice(0, low.indexOf(':')) : low;
    if (head === '-file' || head === '-f' || head === '-encodedcommand' || head === '-ec' || head === '-en') return -1;
    if (head === '-c' || head === '-command') return i;
  }
  return -1;
}

function wrapTildeScriptArgs(wslCmd: string, wslArgs: readonly string[], payload: ExecPayload, tempScriptPath: string | null): string[] {
  const tildeScriptPath = payload.type === 'script' && tempScriptPath === null && payload.scriptPath.startsWith('~/') ? payload.scriptPath : undefined;
  const tildeScriptIdx = tildeScriptPath !== undefined ? wslArgs.indexOf(tildeScriptPath) : -1;
  if (tildeScriptPath === undefined || tildeScriptIdx === -1) return [wslCmd, ...wslArgs];
  if (tildeScriptIdx === 0) return ['sh', '-c', 'c="$1"; s="$HOME/$2"; shift 2; exec "$c" "$s" "$@"', '_', wslCmd, tildeScriptPath.slice(2), ...wslArgs.slice(1)];
  return [
    'sh', '-c', 'n="$1"; m="$2"; s="$HOME/$3"; shift 3; while [ "$n" -gt 0 ]; do set -- "$@" "$1"; shift; n=$((n - 1)); done; set -- "$@" "$s"; while [ "$m" -gt 0 ]; do set -- "$@" "$1"; shift; m=$((m - 1)); done; exec "$@"',
    '_', String(tildeScriptIdx + 1), String(wslArgs.length - tildeScriptIdx - 1), tildeScriptPath.slice(2), wslCmd, ...wslArgs.slice(0, tildeScriptIdx), ...wslArgs.slice(tildeScriptIdx + 1),
  ];
}

const WSL_WIN_DRIVE_RE = /[a-zA-Z]:[/\\]/;

const WSL_EDGE_QUOTES_RE = /^['"]|['"]$/g;

function rewriteWslShellEntrypoint(
  wslCmdIn: string,
  wslArgsIn: string[],
  hasWslCmdSep: boolean,
  wslCmdBase: string,
  payload: ExecPayload,
  tempScriptPath: string | null,
): { cmd: string; args: string[] } {
  if (wslCmdIn.includes(':') && WSL_WIN_DRIVE_RE.test(wslCmdIn)) {
    return { cmd: convertToWslPath(wslCmdIn), args: wslArgsIn };
  }
  if (wslCmdBase === 'python' || wslCmdBase === 'python.exe') {
    const pyCmd = hasWslCmdSep ? `${wslCmdIn.slice(0, wslCmdIn.length - wslCmdBase.length)}python3` : 'python3';
    return { cmd: pyCmd, args: wslArgsIn };
  }
  if (!isPwsh(wslCmdBase) && !isCmd(wslCmdBase)) {
    return { cmd: wslCmdIn, args: wslArgsIn };
  }
  if (tempScriptPath !== null && tempScriptPath.length > 0) {
    const trailingScriptArgs = (payload.type === 'script' || payload.type === 'eval') && Array.isArray(payload.args)
      ? payload.args.map(a => convertToWslPath(a)) : [];
    return { cmd: 'bash', args: [convertToWslPath(tempScriptPath), ...trailingScriptArgs] };
  }
  const inlineIdx = findEmbeddedShellInlineIdx(wslCmdBase, wslArgsIn);
  if (inlineIdx === -1) return { cmd: wslCmdIn, args: wslArgsIn };
  const flagTok = wslArgsIn[inlineIdx] ?? '';
  const colonIdx = flagTok.indexOf(':');
  const inlinePart = colonIdx !== -1 ? flagTok.slice(colonIdx + 1) : '';
  const restPart = wslArgsIn.slice(inlineIdx + 1).join(' ');
  const script = inlinePart.length > 0 ? (restPart.length > 0 ? `${inlinePart} ${restPart}` : inlinePart) : restPart;
  return script.length > 0 ? { cmd: 'bash', args: ['-c', script] } : { cmd: wslCmdIn, args: wslArgsIn };
}

export function wrapFinalWslCommand(
  cmd: string,
  args: string[],
  payload: ExecPayload,
  cwd: string,
  envOverrides: Record<string, string>,
  tempScriptPath: string | null,
  skipArgPathNormalize = false,
): { cmd: string; args: string[] } {
  const trimmedPayloadCwd = payload.cwd === undefined ? undefined : (payload.cwd === cwd && path.isAbsolute(cwd) && cwd[0] !== '/' && cwd[0] !== '~' ? cwd : payload.cwd.trim().replace(WSL_EDGE_QUOTES_RE, '').trim());
  const isPosixInternalCwd = trimmedPayloadCwd !== undefined && (trimmedPayloadCwd.startsWith('/') || trimmedPayloadCwd.startsWith('~'));
  const isTildePrefix = isPosixInternalCwd && trimmedPayloadCwd.startsWith('~/');
  const tildeSubdirRel = isTildePrefix ? trimmedPayloadCwd.replace(/^~\/+/, '') : '';
  const isTildeSubdir = tildeSubdirRel.length > 0;
  const wslCwd = isTildePrefix
    ? '~'
    : (isPosixInternalCwd ? (trimmedPayloadCwd ?? cwd) : convertToWslPath(trimmedPayloadCwd !== undefined && trimmedPayloadCwd.length > 0 ? (trimmedPayloadCwd === cwd && path.isAbsolute(cwd) ? cwd : path.resolve(cwd, trimmedPayloadCwd)) : cwd));
  let wslArgs = args;
  let wslCmd = cmd;
  const hasWslCmdSep = wslCmd.includes('/') || wslCmd.includes('\\');
  const wslCmdBase = (hasWslCmdSep ? path.posix.basename(wslCmd.replace(/\\/g, '/')) : wslCmd).toLowerCase();
  const wslCmdBaseNoExe = wslCmdBase.endsWith('.exe') ? wslCmdBase.slice(0, -4) : wslCmdBase;
  const inlineScriptIdx = findWslShellInlineScriptIndex(wslCmdBaseNoExe, args);
  let hasConvertibleArg = false;
  let outArgs: string[] | null = null;
  if (!skipArgPathNormalize) {
    for (let i = inlineScriptIdx + 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === undefined || (!arg.includes(':') && !arg.includes('\\'))) continue;
      hasConvertibleArg = true;
      break;
    }
  }
  if (hasConvertibleArg) {
    const exempt = collectWslPathExemptIndices(wslCmdBaseNoExe, args);
    for (let i = inlineScriptIdx + 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === undefined || exempt.has(i) || (!arg.includes(':') && !arg.includes('\\'))) continue;
      const converted = convertToWslPath(arg);
      if (converted !== arg) {
        outArgs ??= [...args];
        outArgs[i] = converted;
      }
    }
    if (outArgs !== null) wslArgs = outArgs;
  }
  ({ cmd: wslCmd, args: wslArgs } = rewriteWslShellEntrypoint(wslCmd, wslArgs, hasWslCmdSep, wslCmdBase, payload, tempScriptPath));

  const isTildeScript = payload.type === 'script' && tempScriptPath === null && payload.scriptPath.startsWith('~/');
  // [INVARIANT]: Keep the tilde-subdir 'sh -c' literal identical to WSL_TILDE_SH_SCRIPT in process-manager.ts or WSL2 process-group reaping silently breaks.
  const finalArgs: string[] = isTildeSubdir
    ? ['--cd', wslCwd, '-e', 'sh', '-c', 'cd -- "$1" && shift && exec "$@"', '_', tildeSubdirRel, 'env']
    : ['--cd', wslCwd, '-e', 'env'];
  const envStartIdx = finalArgs.length;
  appendWslEnvArgs(finalArgs, payload.env, envOverrides);
  const uuidPair = finalArgs[envStartIdx];
  let effCmd = wslCmd;
  let effArgs = wslArgs;
  if (uuidPair !== undefined && !wslCmd.includes('=') && isWslEnvCommand(wslCmd)) {
    const sanitized = sanitizeInnerWslEnvArgs([wslCmd, ...wslArgs], uuidPair);
    effCmd = sanitized[0] ?? wslCmd;
    effArgs = sanitized.slice(1);
  }
  const innerArgs = isTildeScript ? wrapTildeScriptArgs(effCmd, effArgs, payload, tempScriptPath) : null;
  if (innerArgs !== null) finalArgs.push(...innerArgs);
  else if (effCmd.includes('=')) finalArgs.push('sh', '-c', 'exec "$@"', '_', effCmd, ...effArgs);
  else finalArgs.push(effCmd, ...effArgs);
  return { cmd: 'wsl.exe', args: finalArgs };
}
