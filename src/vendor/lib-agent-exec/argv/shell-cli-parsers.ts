// @ts-nocheck
/**
 * [INTENT]: Linear O(N) CLI option parsers for POSIX shells (`bash`/`sh`/`zsh`/`ash`/`dash`)
 * and PowerShell (`pwsh`/`powershell`), replacing nested regex lookaheads (`POSIX_PRE_C_FLAGS`,
 * `PWSH_PRE_C_FLAGS`, `IMPLICIT_PWSH_REGEX`).
 */
import { isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag, isPwshValueFlag } from './tool-specs.js';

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
const PWSH_VER_NUM_RE = /^\d+(?:\.\d+)*$/;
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

function stepPosixShortOption(a: string, i: number, args: readonly string[], state: PosixScanState): { done?: PosixShellParseInfo; advance: number } {
  const shortBody = a.slice(1);
  const isDash = a.charCodeAt(0) === 45;
  if (isDash && state.sawInlineC && shortBody.includes('c')) {
    return { done: buildPosixResult(state, a, args.slice(i + 1)), advance: 0 };
  }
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
    if (a === '--') {
      return buildPosixResult(state, state.sawInlineC ? args[i + 1] : undefined, state.sawInlineC ? args.slice(i + 2) : []);
    }
    const low = a.toLowerCase();
    if (low === '-command') {
      return buildPosixResult({ ...state, sawInlineC: false }, undefined, []);
    }
    if (low === '--interactive') { state.sawInteractive = true; continue; }
    if (low === '--command') {
      if (state.sawInlineC) return buildPosixResult(state, a, args.slice(i + 1));
      state.sawInlineC = true;
      continue;
    }
    if (low.startsWith('--command=')) {
      const body = state.sawInlineC ? a : a.slice('--command='.length);
      return buildPosixResult({ ...state, sawInlineC: true }, body, args.slice(i + 1));
    }
    if (low === '--rcfile' || low === '--init-file') { i += 1; continue; }
    if (low.startsWith('--')) continue;
    if (POSIX_OPT_ALPHA_RE.test(a)) {
      const step = stepPosixShortOption(a, i, args, state);
      if (step.done !== undefined) return step.done;
      i += step.advance;
      continue;
    }
    return buildPosixResult(state, state.sawInlineC ? a : undefined, state.sawInlineC ? args.slice(i + 1) : []);
  }

  return buildPosixResult(state, undefined, []);
}

function isKnownPwshBoolPrefix(head: string): boolean {
  if (PWSH_BOOL_FLAGS.has(head)) return true;
  if (!head.startsWith('-') || head.length < 4) return false;
  return '-nologo'.startsWith(head) || '-noprofile'.startsWith(head) || '-noninteractive'.startsWith(head);
}

/**
 * [INTENT]: Linearly classify a `pwsh` / `powershell` invocation's pre-command flags (`-NoExit`,
 * `-File`, `-Command`/`-EncodedCommand`, `-Help`/`-Version`, or implicit command positional).
 */
export function parsePwshShellInvocation(args: readonly string[]): PwshShellParseInfo {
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
        inlineBody: hasPost ? args.slice(i + 1).join(' ') : undefined,
      };
    }
    const low = raw.toLowerCase();
    if (low === '/c' || low === '/r' || low.startsWith('/c:') || low.startsWith('/r:') || low.startsWith('/c=') || low.startsWith('/r=')) {
      const attached = raw.length > 3 ? raw.slice(3) : undefined;
      const hasAttached = attached !== undefined && attached.length > 0;
      const tail = hasAttached ? [attached, ...args.slice(i + 1)] : args.slice(i + 1);
      return { hasNoExit, kind: 'inline-cmd', hasInlineOperand: hasAttached || i + 1 < args.length, inlineBody: tail.join(' ') };
    }
    const colonIdx = low.indexOf(':');
    const hasSlashInHead = low.startsWith('/') && (colonIdx !== -1 ? (low.includes('/', 1) && low.indexOf('/', 1) < colonIdx) : low.includes('/', 1));
    const normLow = low.startsWith('/') && low !== '/?' && !hasSlashInHead ? `-${low.slice(1)}` : low;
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
    if (isPwshFileFlag(head)) return { hasNoExit, kind: 'file', hasInlineOperand: false, inlineBody: undefined };
    if (isPwshEncodedCommandFlag(head)) {
      const hasOp = (colonVal !== undefined && colonVal.length > 0) || i + 1 < args.length;
      return { hasNoExit, kind: 'inline-cmd', hasInlineOperand: hasOp, inlineBody: undefined };
    }
    if (isPwshCommandFlag(head)) {
      const hasColon = colonVal !== undefined && colonVal.length > 0;
      const parts = hasColon ? [colonVal, ...args.slice(i + 1)] : args.slice(i + 1);
      return { hasNoExit, kind: 'inline-cmd', hasInlineOperand: hasColon || i + 1 < args.length, inlineBody: parts.join(' ') };
    }
    if (head.length >= 2 && '-version'.startsWith(head)) {
      if (colonVal !== undefined && PWSH_VER_NUM_RE.test(colonVal)) continue;
      if (colonVal === undefined && PWSH_VER_NUM_RE.test(args[i + 1] ?? '')) i += 1;
      else sawHelp = true;
      continue;
    }
    if (isPwshValueFlag(head)) {
      if (colonVal === undefined) i += 1;
      continue;
    }
    if (isKnownPwshBoolPrefix(head)) continue;
    return { hasNoExit, kind: 'implicit-cmd', hasInlineOperand: true, inlineBody: args.slice(i).join(' ') };
  }

  return { hasNoExit, kind: sawHelp ? 'help-or-version' : 'bare', hasInlineOperand: false, inlineBody: undefined };
}
