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
import { escapeWslRegexLineEndings } from './wsl-regex-wrapper.js';
import {
  SYSTEM_WRAPPER_CHAIN_SET,
  isPwshCommandFlag,
  isPwshEncodedCommandFlag,
  isPwshFileFlag,
  normalizePwshFlagToken,
  shouldSkipPwshValueOperand,
} from './argv/tool-specs.js';
import { unwrapCommandWrapperChain } from './argv/wrapper-unwrapper.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWslPath,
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

const BUILT_INS_SET: ReadonlySet<string> = new Set(BUILT_INS);
const SEARCH_BASENAMES = new Set(['grep', 'grep.exe', 'egrep', 'fgrep', 'rg', 'rg.exe']);
const WSL_PATTERN_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sed: new Set(['-e', '--expression']),
  awk: new Set(['-F', '--field-separator', '-v', '--assign', '-e', '--source']),
  gawk: new Set(['-F', '--field-separator', '-v', '--assign', '-e', '--source']),
  grep: new Set(['-e', '--regexp']),
  egrep: new Set(['-e', '--regexp']),
  fgrep: new Set(['-e', '--regexp']),
  rg: new Set(['-e', '--regexp', '-r', '--replace', '--glob', '--iglob', '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator']),
  find: new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex']),
};
const JQ_TWO_VALUE_EXEMPT_FLAGS = new Set(['--arg', '--argjson']);
const JQ_ONE_VALUE_EXEMPT_FLAGS = new Set(['--rawfile', '--slurpfile', '--argfile']);

const RG_PATTERN_SHORT_TAIL_CHARS: ReadonlySet<string> = new Set(['e', 'r', 'g']);

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();
const WSL_PATTERN_FLAG_SET: ReadonlySet<string> = new Set(['-e', '--regexp', '--expression', '--source']);
const PATTERN_FLAG_TOOL_SET: ReadonlySet<string> = new Set(['rg', 'grep', 'egrep', 'fgrep', 'sed', 'awk', 'gawk']);
// [INVARIANT]: `wslpath` is itself a Windows<->WSL path translator; pre-converting its Windows path
// operands to `/mnt/<drive>/...` causes `wslpath -u`/`-a` to emit doubled `/mnt/c/mnt/c/...` paths.
const WSL_ALL_ARGS_PATH_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['wslpath']);
const WSLPATH_PREFILTER_RE = /wslpath/i;

function findAllArgsPathExemptStart(baseNoExe: string, args: readonly string[]): number {
  if (WSL_ALL_ARGS_PATH_EXEMPT_TOOLS.has(baseNoExe)) return 0;
  if (!SYSTEM_WRAPPER_CHAIN_SET.has(baseNoExe) || args.length === 0) return -1;
  let firstMatchIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a !== undefined && WSLPATH_PREFILTER_RE.test(a)) { firstMatchIdx = i; break; }
  }
  if (firstMatchIdx === -1) return -1;
  const unwrapped = unwrapCommandWrapperChain(baseNoExe, [...args], 'exec-only');
  const innerBase = unwrapped.cmdBasename.replace(/\.exe$/, '');
  if (!unwrapped.wasUnwrapped || !WSL_ALL_ARGS_PATH_EXEMPT_TOOLS.has(innerBase)) return -1;
  const suffixStart = args.length - unwrapped.args.length;
  if (suffixStart >= 0 && unwrapped.args.every((tok, idx) => args[suffixStart + idx] === tok)) {
    return suffixStart;
  }
  return firstMatchIdx;
}

function hasAttachedPatternOrFileFlag(arg: string, isPatternFlagTool: boolean): boolean {
  if (isPatternFlagTool && ((arg.startsWith('-e') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--regexp=') || arg.startsWith('--expression=') || arg.startsWith('--source='))) return true;
  return (arg.startsWith('-f') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--file=') || arg.startsWith('--from-file=');
}

function collectWslPathExemptIndicesCore(base: string, cmd: string, args: readonly string[], precomputedPatternIdx?: number): ReadonlySet<number> {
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
        // [INVARIANT]: JQ_ONE_VALUE_EXEMPT_FLAGS still consumes two operands; exempt only operand 1 (var name), leaving operand 2 (file path) convertible.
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

/**
 * [INTENT]: Return arg indices exempt from Win-to-WSL path conversion (omitting `precomputedPatternIdx` enables positional pattern inference except for `find`).
 */
export function collectWslPathExemptIndices(cmd: string, args: readonly string[], precomputedPatternIdx?: number): ReadonlySet<number> {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const allExemptStart = findAllArgsPathExemptStart(base, args);
  if (allExemptStart !== -1) {
    if (allExemptStart >= args.length) return EMPTY_INDEX_SET;
    const allExempt = new Set<number>();
    for (let i = allExemptStart; i < args.length; i++) allExempt.add(i);
    return allExempt;
  }
  return collectWslPathExemptIndicesCore(base, cmd, args, precomputedPatternIdx);
}

const ATTACHED_REDIR_RE = /^([0-9]?>>?|[0-9]?<)(.+)$/;
const DECIMAL_VER_TARGET_RE = /^\d+\.\d+(?:\.\d+)*(?:-[A-Za-z0-9.]+)?$/;
const FD_REDIR_TARGET_RE = /^&(?:\d+|-)$/;

export function normalizeWslCommandArgs(cmd: string, args: string[], alreadyStrippedQuotes = false): { cmd: string; args: string[] } {
  const wslCmd = convertToWslPath(cmd);
  const baseCmd = path.basename(wslCmd).toLowerCase();
  const baseNoExe = baseCmd.endsWith('.exe') ? baseCmd.slice(0, -4) : baseCmd;
  const allExemptStart = findAllArgsPathExemptStart(baseNoExe, args);
  let hasConvertible = false;
  let hasOuterQuotes = false;
  let hasDoubleQuoted = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!hasConvertible && (allExemptStart === -1 || i < allExemptStart) && (a.includes(':') || a.includes('\\'))) hasConvertible = true;
    if (!alreadyStrippedQuotes) {
      if (!hasDoubleQuoted && a.startsWith('"')) { hasDoubleQuoted = true; hasOuterQuotes = true; }
      else if (!hasOuterQuotes && a.startsWith("'")) hasOuterQuotes = true;
    }
    if (hasConvertible && (alreadyStrippedQuotes || hasDoubleQuoted)) break;
  }
  if (allExemptStart === 0 && !hasOuterQuotes) {
    return { cmd: wslCmd, args };
  }
  const isSearchCmd = SEARCH_BASENAMES.has(baseCmd);
  const patternExprIdx = hasConvertible || isSearchCmd || hasOuterQuotes ? findPatternExprIndex(wslCmd, args) : -1;
  const exempt = hasConvertible && allExemptStart === -1 ? collectWslPathExemptIndicesCore(baseNoExe, wslCmd, args, patternExprIdx) : null;
  const searchLiteralExempt = !hasOuterQuotes ? null : collectSearchLiteralQuoteExemptIndices(wslCmd, args, patternExprIdx);
  const jqFilterExempt = hasDoubleQuoted && (baseNoExe === 'gh' || baseNoExe === 'jq') ? collectJqFilterQuoteExemptIndices(wslCmd, args) : null;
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
      if (hasConvertible && (allExemptStart === -1 || idx < allExemptStart) && exempt?.has(idx) !== true && (next.includes(':') || next.includes('\\'))) {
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
  '--delimiter', '-e', '--field-separator',
  '-m', '--message', '--msg', '-b', '--body', '--title',
]);
// [INVARIANT]: Single-letter flags that are booleans in common tools (`ls -t|-d|-F`) only take a value for these specific tools.
const SHELL_OP_VALUE_FLAGS_BY_TOOL: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['cut', new Set(['-d', '-f'])],
  ['paste', new Set(['-d'])],
  ['column', new Set(['-s', '-o'])],
  ['sort', new Set(['-t', '-k'])],
  ['awk', new Set(['-F', '-f'])],
  ['gawk', new Set(['-F', '-f'])],
  ['sed', new Set(['-f'])],
  ['grep', new Set(['-f'])],
  ['egrep', new Set(['-f'])],
  ['rg', new Set(['-f'])],
  ['gh', new Set(['-t'])],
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

function isShellWrapExemptArg(idx: number, trimmed: string, firstFindExecIdx: number, localArgs: readonly string[], exemptIndices: ReadonlySet<number>, localBase: string): boolean {
  if (exemptIndices.has(idx)) return true;
  const prev = idx > 0 ? localArgs[idx - 1] : undefined;
  const isValueFlag = prev !== undefined && (SHELL_OP_VALUE_FLAGS.has(prev) || SHELL_OP_VALUE_FLAGS_BY_TOOL.get(localBase)?.has(prev) === true);
  return isValueFlag || (firstFindExecIdx !== -1 && idx > firstFindExecIdx && trimmed === ';');
}

const SIMPLE_CMD_RE = /^[a-zA-Z0-9_.-]+$/;

export function wrapBuiltinOrShellCommand(localCmd: string, localArgs: string[], target: ExecPayload['target']): { cmd: string; args: string[] } {
  const localCmdLower = localCmd.toLowerCase();
  if (target !== 'wsl2' && !BUILT_INS_SET.has(localCmdLower)) return { cmd: localCmd, args: localArgs };
  const localBase = path.basename(localCmdLower).replace(/\.exe$/, '');
  if (findWslShellInlineScriptIndex(localCmd, localArgs) !== -1) return { cmd: localCmd, args: localArgs };
  const firstFindExecIdx = localBase === 'find' ? localArgs.findIndex(x => FIND_EXEC_FLAGS.has(x)) : -1;
  let cachedExemptIndices: ReadonlySet<number> | null = null;
  const getExemptIndices = (): ReadonlySet<number> => (cachedExemptIndices ??= collectWslPathExemptIndicesCore(localBase, localCmd, localArgs));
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
    return (SHELL_OPERATORS_SET.has(trimmed) || matchAttachedRedirection(trimmed) !== null) && !isShellWrapExemptArg(idx, trimmed, firstFindExecIdx, localArgs, getExemptIndices(), localBase);
  });
  if (!BUILT_INS_SET.has(localCmdLower) && !(target === 'wsl2' && (hasCmdMeta || hasArgMeta))) return { cmd: localCmd, args: localArgs };
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${sanitizeBannerToken(localCmd)}' is a shell built-in or contains shell metacharacters.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically routing through system shell to prevent execution failure...${ANSI_RESET}`);
  if (process.platform === 'win32' && target !== 'wsl2') return buildPwshWrapper(localCmd, localArgs);
  const exemptIndices = getExemptIndices();
  const renderedArgs = localArgs.map((a, idx) => {
    const trimmed = a.trim();
    const skipOp = isShellWrapExemptArg(idx, trimmed, firstFindExecIdx, localArgs, exemptIndices, localBase);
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
    const raw = args[i] ?? '';
    if (raw === '--') return -1;
    if (isCmdShell) {
      if (raw === '/k' || raw === '/K') return -1;
      if (raw === '/c' || raw === '/C') return i;
      continue;
    }
    if (!raw.startsWith('-') && !raw.startsWith('/')) return -1;
    const norm = normalizePwshFlagToken(raw.toLowerCase());
    if (!norm.startsWith('-')) return -1;
    const colonIdx = norm.indexOf(':');
    const head = colonIdx !== -1 ? norm.slice(0, colonIdx) : norm;
    if (shouldSkipPwshValueOperand(head, colonIdx !== -1, args[i + 1])) {
      i++;
      continue;
    }
    if (isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return -1;
    if (head === '-cwa' || (head.length >= 9 && '-commandwithargs'.startsWith(head))) return -1;
    if (isPwshCommandFlag(head)) return i;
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

function normalizeWslArgsPaths(args: string[], wslCmdBaseNoExe: string, skipArgPathNormalize: boolean): string[] {
  if (skipArgPathNormalize) return args;
  const allExemptStart = findAllArgsPathExemptStart(wslCmdBaseNoExe, args);
  if (allExemptStart === 0) return args;
  const inlineScriptIdx = findWslShellInlineScriptIndex(wslCmdBaseNoExe, args);
  let hasConvertibleArg = false;
  for (let i = 0; i < args.length; i++) {
    if (i === inlineScriptIdx || (allExemptStart !== -1 && i >= allExemptStart)) continue;
    const arg = args[i];
    if (arg !== undefined && (arg.includes(':') || arg.includes('\\'))) { hasConvertibleArg = true; break; }
  }
  if (!hasConvertibleArg) return args;
  const exempt = allExemptStart === -1 ? collectWslPathExemptIndicesCore(wslCmdBaseNoExe, wslCmdBaseNoExe, args) : null;
  let outArgs: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    if (i === inlineScriptIdx || (allExemptStart !== -1 && i >= allExemptStart)) continue;
    const arg = args[i];
    if (arg === undefined || exempt?.has(i) === true || (!arg.includes(':') && !arg.includes('\\'))) continue;
    const converted = convertToWslPath(arg);
    if (converted !== arg) {
      outArgs ??= [...args];
      outArgs[i] = converted;
    }
  }
  return outArgs ?? args;
}

// [INTENT]: Build final `wsl.exe --cd ... -e env` invocation with UUID injection, inner `env` sanitization, and `~/` subdir `cd`.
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
  let wslCmd = cmd;
  const hasWslCmdSep = wslCmd.includes('/') || wslCmd.includes('\\');
  const wslCmdBase = (hasWslCmdSep ? path.posix.basename(wslCmd.replace(/\\/g, '/')) : wslCmd).toLowerCase();
  const wslCmdBaseNoExe = wslCmdBase.endsWith('.exe') ? wslCmdBase.slice(0, -4) : wslCmdBase;
  let wslArgs = normalizeWslArgsPaths(args, wslCmdBaseNoExe, skipArgPathNormalize);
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
