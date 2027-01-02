// @ts-nocheck
import path from 'node:path';
import { findPosixShellCAndBody } from '../argv/shell-cli-parsers.js';
import { WSL_SESSION_VALUE_FLAG_SET, isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag, isPwshInlineStopFlag, normalizePwshFlagToken, shouldSkipPwshValueOperand } from '../argv/tool-specs.js';
import { getPositionalArgs } from '../command-utils.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import type { ExecPayload } from '../schema.js';
import type { ExecutionContext } from './types.js';

export { findPosixShellCAndBody, isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag, isPwshInlineStopFlag };

export const EXACT_SHELL_CHARS: readonly string[] = ['|', '>', '<', '&&', '||', ';'];
export const EXACT_SHELL_CHAR_SET: ReadonlySet<string> = new Set(EXACT_SHELL_CHARS);

export const PATTERN_TOOLS: readonly string[] = [
  'grep', 'grep.exe', 'egrep', 'fgrep', 'rg', 'rg.exe', 'jq', 'jq.exe', 'yq', 'yq.exe',
  'sed', 'sed.exe', 'awk', 'gawk', 'find', 'find.exe', 'fd', 'fd.exe', 'fdfind', 'fdfind.exe',
  'node', 'node.exe', 'python', 'python.exe', 'python3', 'python3.exe', 'sqlite3', 'sqlite3.exe', 'tail', 'tail.exe', 'head', 'head.exe',
  'wc', 'wc.exe', 'sort', 'sort.exe', 'uniq', 'uniq.exe', 'tee', 'tee.exe',
];
export const PATTERN_TOOL_SET: ReadonlySet<string> = new Set(PATTERN_TOOLS);

export const SHELL_NAMES: readonly string[] = [
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
  'wsl', 'wsl.exe',
];
export const SHELL_NAME_SET: ReadonlySet<string> = new Set(SHELL_NAMES);

export const INLINE_FLAGS: readonly string[] = [
  '-c', '-command', '--command', '/c', '/r', '-ec', '-encodedcommand', '-en', '-e', '--eval', '--exec', '-execute', '--execute',
];
export const INLINE_PWSH_VERSION_VAL_RE = /^\d+(?:\.\d+)*$/;

export const INLINE_FLAG_SET: ReadonlySet<string> = new Set(INLINE_FLAGS);

/**
 * [INTENT]: Strip `.exe` (and optionally `.com`, e.g. `tree.com`) from WSL2-targeted POSIX/Windows tool
 * invocations and lowercase the basename so Linux resolves native ELF binaries without exit-126 / ENOENT.
 */
export function stripExeForWsl(ctx: ExecutionContext, stripCom = false): void {
  if (ctx.payload.target !== 'wsl2') return;
  const low = ctx.cmdBasename.toLowerCase();
  const extLen = low.endsWith('.exe') ? 4 : (stripCom && low.endsWith('.com') ? 4 : 0);
  if (extLen === 0) return;
  const stripped = low.slice(0, -extLen);
  ctx.cmdBasename = stripped;
  if (ctx.payload.type === 'command') {
    ctx.payload.command = stripped;
  }
}

export interface SystemCommandDerived {
  cmdBasename: string;
  payload: ExecPayload;
  args: string[];
  isCommand: boolean;
  embeddedArgs: string[];
  positionalArgs: string[];
  hasStdin: boolean;
  cmd: string;
  originalCmd: string;
  grepValidated?: boolean;
  invalidatePositionalArgs(): void;
}

export interface InlineCommand {
  hasInlineCmd: boolean;
  inlineFlag: string;
  innerCmdStr: string;
}

const FIRST_WS_RE = /\s/;

// [INTENT]: Basename of the first command token, so "curl https://example.com" is not classified as example.com,
// while preserving intact executable paths whose parent folders contain spaces (e.g. "C:\Program Files\...\pwsh.exe").
export function resolveOriginalCmd(payload: ExecPayload, cmd: string): string {
  if (!('command' in payload) || typeof payload.command !== 'string') return cmd;
  const cmdStr = payload.command.trim();
  const wsIdx = cmdStr.search(FIRST_WS_RE);
  if (wsIdx === -1) {
    const baseLower = path.posix.basename(cmdStr.replace(/\\/g, '/')).toLowerCase();
    return baseLower === cmd ? cmd : baseLower;
  }
  const baseLower = path.posix.basename(cmdStr.replace(/\\/g, '/')).toLowerCase();
  if (baseLower === cmd) return cmd;
  const firstToken = cmdStr.slice(0, wsIdx);
  return path.posix.basename(firstToken.replace(/\\/g, '/')).toLowerCase();
}

export function buildSystemCommandContext(ctx: ExecutionContext): SystemCommandDerived {
  const { cmdBasename, payload, args } = ctx;
  const cmd = cmdBasename.toLowerCase();
  const isCommand = payload.type === 'command';
  const payloadCmdTrim = 'command' in payload && typeof payload.command === 'string' ? payload.command.trim() : '';
  const hasSpace = FIRST_WS_RE.test(payloadCmdTrim);
  const isIntactExecutablePath = hasSpace
    && !payloadCmdTrim.toLowerCase().startsWith(`${cmd} `)
    && path.posix.basename(payloadCmdTrim.replace(/\\/g, '/')).toLowerCase() === cmd;
  const rawCmdStr = hasSpace && !isIntactExecutablePath
    ? payloadCmdTrim
    : cmdBasename.trim();
  const embeddedArgs = !isIntactExecutablePath && FIRST_WS_RE.test(rawCmdStr) ? rawCmdStr.split(/\s+/).slice(1) : [];
  const hasStdin = payload.stdin !== undefined && payload.stdin.length > 0;
  const originalCmd = isIntactExecutablePath
    ? cmd
    : (!hasSpace && payloadCmdTrim.toLowerCase() === cmd ? cmd : resolveOriginalCmd(payload, cmd));
  let cachedRawArgsRef = args;
  let cachedEmbeddedLen = embeddedArgs.length;
  let cachedCmdRef = cmdBasename;
  let cachedPosArgs: string[] | undefined;
  const derived: SystemCommandDerived = {
    cmdBasename,
    payload,
    args,
    isCommand,
    embeddedArgs,
    // [INVARIANT]: Cache invalidation checks `derived.args` by reference identity, so in-place `args` mutations must call `invalidatePositionalArgs()`.
    get positionalArgs(): string[] {
      const embLen = derived.embeddedArgs.length;
      if (cachedPosArgs === undefined || cachedRawArgsRef !== derived.args || cachedEmbeddedLen !== embLen || cachedCmdRef !== derived.cmdBasename) {
        cachedRawArgsRef = derived.args;
        cachedEmbeddedLen = embLen;
        cachedCmdRef = derived.cmdBasename;
        const activeCombined = embLen === 0
          ? derived.args
          : [...derived.embeddedArgs, ...derived.args];
        cachedPosArgs = getPositionalArgs(derived.cmdBasename, activeCombined);
      }
      return cachedPosArgs;
    },
    set positionalArgs(val: string[]) {
      cachedRawArgsRef = derived.args;
      cachedEmbeddedLen = derived.embeddedArgs.length;
      cachedCmdRef = derived.cmdBasename;
      cachedPosArgs = val;
    },
    invalidatePositionalArgs(): void {
      cachedPosArgs = undefined;
    },
    hasStdin,
    cmd,
    originalCmd,
  };
  return derived;
}

const WSL_VALUE_FLAGS = WSL_SESSION_VALUE_FLAG_SET;
const POSIX_SHELL_NAMES = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe']);
const PWSH_SHELL_NAMES = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);

function resolvePosixInlineCommand(args: readonly string[]): InlineCommand {
  const { flagIdx, bodyIdx, attachedBody } = findPosixShellCAndBody(args);
  if (flagIdx === -1) return { hasInlineCmd: false, inlineFlag: '', innerCmdStr: '' };
  const rawFlag = (args[flagIdx] ?? '').toLowerCase();
  const inlineFlag = rawFlag.startsWith('--command=') ? '--command' : rawFlag;
  let innerCmdStr = '';
  if (attachedBody !== undefined) {
    innerCmdStr = attachedBody;
  } else if (bodyIdx !== -1) {
    innerCmdStr = args[bodyIdx] ?? '';
  }
  return { hasInlineCmd: true, inlineFlag, innerCmdStr };
}

export function resolveInlineCommand(args: readonly string[], cmdBasename = ''): InlineCommand {
  const lowerCmd = cmdBasename.toLowerCase();
  if (POSIX_SHELL_NAMES.has(lowerCmd)) return resolvePosixInlineCommand(args);
  const isPwshShell = PWSH_SHELL_NAMES.has(lowerCmd);
  const isCmdShell = lowerCmd === 'cmd' || lowerCmd === 'cmd.exe';
  const isWslCmd = lowerCmd === 'wsl' || lowerCmd === 'wsl.exe';
  let inlineIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    if (low === '--') break;
    if (isWslCmd && WSL_VALUE_FLAGS.has(low)) { i++; continue; }
    if (isPwshShell) {
      const normLow = normalizePwshFlagToken(low);
      const colonIdx = normLow.indexOf(':');
      const pwshHead = colonIdx !== -1 ? normLow.slice(0, colonIdx) : normLow;
      if (pwshHead === '/?' || pwshHead === '-?') break;
      if (pwshHead.length >= 2 && '-version'.startsWith(pwshHead)) {
        const nextTok = colonIdx !== -1 ? normLow.slice(colonIdx + 1) : (args[i + 1] ?? '');
        if (colonIdx === -1 && INLINE_PWSH_VERSION_VAL_RE.test(nextTok)) i++;
        continue;
      }
      if (shouldSkipPwshValueOperand(pwshHead, colonIdx !== -1, args[i + 1])) { i++; continue; }
      if (isPwshFileFlag(pwshHead)) break;
      if (isPwshInlineStopFlag(pwshHead)) { inlineIdx = i; break; }
      if (!normLow.startsWith('-')) break;
      continue;
    }
    const cmdSwitchParsed = isCmdShell ? parseCmdExeSwitchArg(low) : null;
    const isMatch = isCmdShell
      ? (cmdSwitchParsed !== null && cmdSwitchParsed.kind === 'c')
      : (isWslCmd ? (low === '-e' || low === '--exec') : INLINE_FLAG_SET.has(low));
    if (isMatch) { inlineIdx = i; break; }
    if (!low.startsWith('-') && !(isCmdShell && low.startsWith('/'))) {
      break;
    }
  }
  if (inlineIdx === -1) {
    return { hasInlineCmd: false, inlineFlag: '', innerCmdStr: '' };
  }
  const flagArg = args[inlineIdx];
  const rawLower = flagArg !== undefined ? flagArg.toLowerCase() : '';
  const normPwshRaw = isPwshShell ? normalizePwshFlagToken(rawLower) : rawLower;
  const cmdSwitch = isCmdShell && flagArg !== undefined ? parseCmdExeSwitchArg(flagArg) : null;
  const delimIdx = isPwshShell ? normPwshRaw.indexOf(':') : -1;
  const inlineFlag = cmdSwitch !== null
    ? `/${rawLower.slice(0, rawLower.length - cmdSwitch.rest.length).replace(/^.*\/([cr])[:=]?$/, '$1')}`
    : (delimIdx !== -1 ? normPwshRaw.slice(0, delimIdx) : normPwshRaw);
  const inlineColonVal = cmdSwitch !== null
    ? cmdSwitch.rest
    : (delimIdx !== -1 && flagArg !== undefined ? flagArg.slice(delimIdx + 1) : '');
  let innerCmdStr = inlineColonVal;
  for (let i = inlineIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a !== undefined && a.length > 0) innerCmdStr = innerCmdStr.length === 0 ? a : `${innerCmdStr} ${a}`;
  }
  return {
    hasInlineCmd: true,
    inlineFlag,
    innerCmdStr,
  };
}
