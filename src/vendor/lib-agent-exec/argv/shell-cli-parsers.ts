// @ts-nocheck
/**
 * [INTENT]: Linear O(N) CLI option parsers for POSIX shells (`bash`/`sh`/`zsh`/`ash`/`dash`),
 * PowerShell (`pwsh`/`powershell`), and JS/Python short inline flags (`classifyJsInlineShortFlag`/`classifyShortInlineFlag`).
 */
import { parseShortOptionCluster } from './argv-scanner.js';
import { PWSH_VERSION_VALUE_RE, charSetFrom, isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag, isPwshValueFlag, normalizePwshFlagToken } from './tool-specs.js';

export interface PosixShellParseInfo {
  readonly sawInteractive: boolean;
  readonly sawInlineC: boolean;
  readonly sawStdinFlag: boolean;
  readonly inlineBody: string | undefined;
  readonly postCommandArgs: readonly string[];
}

export type PwshInvocationKind = 'inline-cmd' | 'file' | 'help-or-version' | 'implicit-cmd' | 'bare';

export interface PwshShellParseInfo {
  readonly hasNoExit: boolean;
  readonly kind: PwshInvocationKind;
  readonly hasInlineOperand: boolean;
  readonly inlineBody: string | undefined;
}

const POSIX_OPT_ALPHA_RE = /^[-+][a-zA-Z]+$/;
const PWSH_VER_NUM_RE = PWSH_VERSION_VALUE_RE;
const PWSH_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-nologo', '-nol', '-noprofile', '-nop', '-noninteractive', '-noni', '-mta', '-sta', '-login', '-l',
]);
const PWSH_HELP_FLAGS: ReadonlySet<string> = new Set([
  '-h', '-help', '--help', '-?', '/?', '--version',
]);

function countPosixOptionConsumers(shortBody: string): number {
  let count = 0;
  for (let k = 0; k < shortBody.length; k++) {
    const ch = shortBody.charAt(k);
    if (ch === 'o' || ch === 'O') count += 1;
  }
  return count;
}

interface PosixScanState {
  sawInteractive: boolean;
  sawInlineC: boolean;
  sawStdinFlag: boolean;
}

function buildPosixResult(state: PosixScanState, inlineBody: string | undefined, postCommandArgs: readonly string[]): PosixShellParseInfo {
  return {
    sawInteractive: state.sawInteractive,
    sawInlineC: state.sawInlineC,
    sawStdinFlag: state.sawStdinFlag,
    inlineBody,
    postCommandArgs,
  };
}

function stepPosixShortOption(a: string, _i: number, _args: readonly string[], state: PosixScanState): { advance: number } {
  const shortBody = a.slice(1);
  const isDash = a.charCodeAt(0) === 45;
  if (isDash && shortBody.includes('i')) state.sawInteractive = true;
  if (isDash && shortBody.includes('s')) state.sawStdinFlag = true;
  if (isDash && shortBody.includes('c')) state.sawInlineC = true;
  return { advance: countPosixOptionConsumers(shortBody) };
}

/**
 * [INTENT]: Linearly parse POSIX shell (`bash`/`sh`/`zsh`/`ash`/`dash`) options in O(N),
 * handling `-o`/`+o`/`-O`/`+O`, `--rcfile`/`--init-file`, `-co pipefail "cmd"`, `--command=...`,
 * and rejecting PowerShell-style single-dash `-command`.
 */
export function parsePosixShellInvocation(args: readonly string[]): PosixShellParseInfo {
  const state: PosixScanState = { sawInteractive: false, sawInlineC: false, sawStdinFlag: false };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--' || a === '-') {
      return buildPosixResult(state, state.sawInlineC ? args[i + 1] : undefined, state.sawInlineC ? args.slice(i + 2) : []);
    }
    const ch0 = a.charCodeAt(0);
    if (ch0 !== 45 && ch0 !== 43) {
      return buildPosixResult(state, state.sawInlineC ? a : undefined, state.sawInlineC ? args.slice(i + 1) : []);
    }
    const low = a.toLowerCase();
    if (low === '-command') {
      return buildPosixResult({ ...state, sawInlineC: false }, undefined, []);
    }
    if (low === '--interactive') { state.sawInteractive = true; continue; }
    if (low === '--command') {
      state.sawInlineC = true;
      continue;
    }
    if (low.startsWith('--command=')) {
      if (state.sawInlineC) continue;
      return buildPosixResult({ ...state, sawInlineC: true }, a.slice('--command='.length), args.slice(i + 1));
    }
    if (low === '--rcfile' || low === '--init-file') { i += 1; continue; }
    if (low.startsWith('--')) continue;
    if (POSIX_OPT_ALPHA_RE.test(a)) {
      const step = stepPosixShortOption(a, i, args, state);
      i += step.advance;
      continue;
    }
    return buildPosixResult(state, state.sawInlineC ? a : undefined, state.sawInlineC ? args.slice(i + 1) : []);
  }

  return buildPosixResult(state, undefined, []);
}

const JS_SHORT_INLINE_ALLOWED_NODE = new Set(['e', 'p', 'c', 'i']);
const JS_SHORT_INLINE_ALLOWED_OTHER = new Set(['e', 'p', 'i']);
const JS_SHORT_INLINE_NON_VAL_CHARS = new Set(['r', 'C', 'L', 'd', 'l', 'F', 'P']);
const PY_SHORT_INLINE_VAL_CHARS: ReadonlySet<string> = charSetFrom('c');
const PY_SHORT_INLINE_NON_VAL_CHARS: ReadonlySet<string> = charSetFrom('WXmQ');

export interface ClassifiedShortInline {
  readonly isInline: boolean;
  readonly isPrint: boolean;
  readonly attachedCode?: string;
  readonly attachedPrefix?: string;
}

/**
 * [INTENT]: Classify bundled JS runtime inline flags (`-e`, `-p`, `-pe`, `-ep`, `-ie`, and `-ce` for Node),
 * keeping `-c` excluded for `bun` (where `-c` means `--config`).
 */
export function classifyJsInlineShortFlag(lowerInterp: string, arg: string): { isInline: boolean; isPrint: boolean } | null {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return null;
  const allowed = lowerInterp === 'node' ? JS_SHORT_INLINE_ALLOWED_NODE : JS_SHORT_INLINE_ALLOWED_OTHER;
  let sawE = false;
  let sawP = false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (JS_SHORT_INLINE_NON_VAL_CHARS.has(ch) || !allowed.has(ch)) return null;
    if (ch === 'e') sawE = true;
    else if (ch === 'p') sawP = true;
  }
  return sawE || sawP ? { isInline: true, isPrint: sawP } : null;
}

/**
 * [INTENT]: Classify bundled short inline script flags for Python (`-uc`, `-c<code>`, `-uc<code>`) and JS runtimes.
 */
export function classifyShortInlineFlag(lowerInterp: string, arg: string): ClassifiedShortInline | null {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 3) return null;
  if (lowerInterp === 'python' || lowerInterp === 'python3') {
    const c = parseShortOptionCluster(arg, PY_SHORT_INLINE_VAL_CHARS);
    if (c === null || c.terminalChar !== 'c') return null;
    if (c.prefixFlags.some(f => PY_SHORT_INLINE_NON_VAL_CHARS.has(f))) return null;
    return {
      isInline: true,
      isPrint: false,
      ...(c.attachedValue !== undefined ? { attachedCode: c.attachedValue } : {}),
      ...(c.prefixFlags.length > 0 ? { attachedPrefix: `-${c.prefixFlags.join('')}` } : {}),
    };
  }
  if (lowerInterp === 'node' || lowerInterp === 'bun' || lowerInterp === 'tsx' || lowerInterp === 'ts-node') {
    return classifyJsInlineShortFlag(lowerInterp, arg);
  }
  return null;
}

export function isKnownPwshBoolPrefix(head: string): boolean {
  if (PWSH_BOOL_FLAGS.has(head)) return true;
  if (!head.startsWith('-') || head.length < 4) return false;
  return '-nologo'.startsWith(head) || '-noprofile'.startsWith(head) || '-noninteractive'.startsWith(head);
}

interface PwshShellParseDetailed extends PwshShellParseInfo {
  readonly inlineStartIdx: number;
}

/**
 * [INTENT]: Linearly classify a `pwsh` / `powershell` invocation's pre-command flags (`-NoExit`,
 * `-File`, `-Command`/`-EncodedCommand`, `cmd.exe`-style `/c`/`/r`, `-Help`/`-Version`, or implicit command positional).
 */
function parsePwshShellInvocationDetailed(args: readonly string[], includeBody = true): PwshShellParseDetailed {
  let hasNoExit = false;
  let sawHelp = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === undefined) continue;
    if (raw === '--') {
      const hasPost = i + 1 < args.length;
      return {
        hasNoExit,
        kind: hasPost ? 'implicit-cmd' : (sawHelp ? 'help-or-version' : 'bare'),
        hasInlineOperand: hasPost,
        inlineBody: hasPost && includeBody ? args.slice(i + 1).join(' ') : undefined,
        inlineStartIdx: hasPost ? i + 1 : -1,
      };
    }
    const ch0 = raw.charCodeAt(0);
    if (ch0 !== 45 && ch0 !== 47) {
      return { hasNoExit, kind: 'implicit-cmd', hasInlineOperand: true, inlineBody: includeBody ? args.slice(i).join(' ') : undefined, inlineStartIdx: i };
    }
    const low = raw.toLowerCase();
    if (low === '/c' || low === '/r' || low.startsWith('/c:') || low.startsWith('/r:') || low.startsWith('/c=') || low.startsWith('/r=')) {
      const attached = raw.length > 3 ? raw.slice(3) : undefined;
      const hasAttached = attached !== undefined && attached.length > 0;
      const hasOp = hasAttached || i + 1 < args.length;
      const body = !includeBody ? '' : (hasAttached ? [attached, ...args.slice(i + 1)] : args.slice(i + 1)).join(' ');
      return {
        hasNoExit,
        kind: 'inline-cmd',
        hasInlineOperand: hasOp,
        inlineBody: includeBody ? body : undefined,
        inlineStartIdx: hasAttached ? i : (i + 1 < args.length ? i + 1 : -1),
      };
    }
    const normLow = normalizePwshFlagToken(low);
    const colonIdx = normLow.indexOf(':');
    const head = colonIdx !== -1 ? normLow.slice(0, colonIdx) : normLow;
    const colonVal = colonIdx !== -1 ? raw.slice(colonIdx + 1) : undefined;

    if (head.length >= 4 && '-noexit'.startsWith(head)) {
      const lowVal = colonVal?.toLowerCase() ?? '';
      if (lowVal !== 'false' && lowVal !== '$false' && lowVal !== '0') hasNoExit = true;
      continue;
    }
    if (PWSH_HELP_FLAGS.has(head)) {
      sawHelp = true;
      continue;
    }
    if (isPwshFileFlag(head)) return { hasNoExit, kind: 'file', hasInlineOperand: false, inlineBody: undefined, inlineStartIdx: -1 };
    if (isPwshEncodedCommandFlag(head)) {
      const hasOp = (colonVal !== undefined && colonVal.length > 0) || i + 1 < args.length;
      return { hasNoExit, kind: 'inline-cmd', hasInlineOperand: hasOp, inlineBody: undefined, inlineStartIdx: -1 };
    }
    if (isPwshCommandFlag(head)) {
      const hasColon = colonVal !== undefined && colonVal.length > 0;
      const body = !includeBody ? '' : (hasColon ? [colonVal, ...args.slice(i + 1)] : args.slice(i + 1)).join(' ');
      return {
        hasNoExit,
        kind: 'inline-cmd',
        hasInlineOperand: hasColon || i + 1 < args.length,
        inlineBody: includeBody ? body : undefined,
        inlineStartIdx: hasColon ? i : (i + 1 < args.length ? i + 1 : -1),
      };
    }
    if (head.length >= 2 && '-version'.startsWith(head)) {
      if (colonVal !== undefined && PWSH_VER_NUM_RE.test(colonVal)) continue;
      if (colonVal === undefined && PWSH_VER_NUM_RE.test(args[i + 1] ?? '')) i += 1;
      else if (head !== '-v' || i === args.length - 1) sawHelp = true;
      continue;
    }
    if (isKnownPwshBoolPrefix(head)) continue;
    if (isPwshValueFlag(head)) { if (colonVal === undefined) i += 1; continue; }
    return { hasNoExit, kind: 'implicit-cmd', hasInlineOperand: true, inlineBody: includeBody ? args.slice(i).join(' ') : undefined, inlineStartIdx: i };
  }

  return { hasNoExit, kind: sawHelp ? 'help-or-version' : 'bare', hasInlineOperand: false, inlineBody: undefined, inlineStartIdx: -1 };
}

/** [INTENT]: Classify PowerShell CLI args (flags, inline script bodies, files, help/version, or bare REPL). */
export function parsePwshShellInvocation(args: readonly string[]): PwshShellParseInfo {
  const { hasNoExit, kind, hasInlineOperand, inlineBody } = parsePwshShellInvocationDetailed(args);
  return { hasNoExit, kind, hasInlineOperand, inlineBody };
}

// [INTENT]: Return arg index where inline `-Command` PowerShell script begins, or `-1`.
// Matches `-Command` and `cmd.exe`-style `/c`/`/r` operands; returns `-1` for `-EncodedCommand`.
export function findPwshInlineScriptStartIndexFromArgs(args: readonly string[]): number {
  const parsed = parsePwshShellInvocationDetailed(args, false);
  return parsed.kind === 'inline-cmd' ? parsed.inlineStartIdx : -1;
}

const INLINE_POSIX_O_CLUSTER_RE = /^[-+][a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const INLINE_SHORT_FLAG_ALPHA_RE = /^-[a-zA-Z]+$/;
const POSIX_REDIR_TARGETED_RE = /^(?:&>>?|(?:\d+|\{[a-zA-Z_]\w*\})?(?:<<<|<<-?|>>?\||<>|[<>]{1,2}&?))\S+$/;
const POSIX_REDIR_BARE_RE = /^(?:&>>?|(?:\d+|\{[a-zA-Z_]\w*\})?(?:<<<|<<-?|>>?\||<>|[<>]{1,2}&?))$/;

/** [INTENT]: Locate POSIX shell `-c` / `--command` flag and inline body start index (or attached `--command=<body>`). */
export function findPosixShellCAndBody(args: readonly string[], allowRedirs = false): { flagIdx: number; bodyIdx: number; attachedBody?: string } {
  let flagIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--' || a === '-') {
      return flagIdx !== -1
        ? { flagIdx, bodyIdx: i + 1 < args.length ? i + 1 : -1 }
        : { flagIdx: -1, bodyIdx: -1 };
    }
    if (a === '--rcfile' || a === '--init-file') {
      i++;
      continue;
    }
    if (a.toLowerCase() === '-command') {
      return { flagIdx: -1, bodyIdx: -1 };
    }
    if (!a.startsWith('--') && INLINE_POSIX_O_CLUSTER_RE.test(a)) {
      if (flagIdx === -1 && a.startsWith('-') && a.slice(1).includes('c')) flagIdx = i;
      i += countPosixOptionConsumers(a.slice(1));
      continue;
    }
    if (a.startsWith('--command=') && flagIdx === -1) {
      return { flagIdx: i, bodyIdx: -1, attachedBody: a.slice('--command='.length) };
    }
    if (a === '-c' || a === '--command' || (INLINE_SHORT_FLAG_ALPHA_RE.test(a) && a.includes('c'))) {
      if (flagIdx === -1) flagIdx = i;
      continue;
    }
    if (allowRedirs && !a.startsWith('<(') && !a.startsWith('>(')) {
      if (POSIX_REDIR_BARE_RE.test(a)) { i++; continue; }
      if (POSIX_REDIR_TARGETED_RE.test(a)) continue;
    }
    if (a.startsWith('--') || POSIX_OPT_ALPHA_RE.test(a)) continue;
    return flagIdx !== -1 ? { flagIdx, bodyIdx: i } : { flagIdx: -1, bodyIdx: -1 };
  }
  return { flagIdx, bodyIdx: -1 };
}
