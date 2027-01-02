// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export interface GitEditorScope {
  cmd: string | undefined;
  subcmdIdx?: number;
  args: string[];
  ctx: ExecutionContext;
}

const NO_EDIT_BYPASS_FLAGS: ReadonlySet<string> = new Set([
  '--no-edit', '--no-commit', '-n', '--abort', '--continue', '--quit', '--skip',
]);
const MERGE_SKIP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-s', '--strategy', '-X', '--strategy-option', '--cleanup', '--into-name',
]);
const PULL_EXTRA_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o', '--server-option', '--depth', '--shallow-since', '--shallow-exclude',
  '--deepen', '--refmap', '--negotiation-tip', '--negotiation-restrict',
  '--negotiation-include', '--upload-pack',
]);
const EDIT_DESC_FLAG_LIST: readonly string[] = ['--edit-description'];
const NO_REBASE_FLAG: Readonly<{ isRebase: boolean; value: string | undefined }> = Object.freeze({
  isRebase: false,
  value: undefined,
});

function matchesEditDescFlag(arg: string): boolean {
  if (!arg.startsWith('--') || arg.includes('=') || arg.length < 3) return false;
  for (const flag of EDIT_DESC_FLAG_LIST) {
    if (arg === flag || flag.startsWith(arg)) return true;
  }
  return false;
}

const PULL_SHORT_VALUE_CHARS = new Set(['C', 'S', 'X', 's', 'o', 'j']);

export function parseGitRebaseFlag(arg: string): Readonly<{ isRebase: boolean; value: string | undefined }> {
  if (arg === '-r' || arg === '--rebase') return { isRebase: true, value: undefined };
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (flag.length >= 5 && '--rebase'.startsWith(flag)) {
      return { isRebase: true, value: eqIdx === -1 ? undefined : arg.slice(eqIdx + 1) };
    }
    return NO_REBASE_FLAG;
  }
  if (arg.startsWith('-') && arg.length > 2) {
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k] ?? '';
      if (ch === 'r') return { isRebase: true, value: undefined };
      if (PULL_SHORT_VALUE_CHARS.has(ch)) break;
    }
  }
  return NO_REBASE_FLAG;
}

export function isInteractiveRebaseFlag(arg: string): boolean {
  const { isRebase, value } = parseGitRebaseFlag(arg);
  return isRebase && value !== undefined && value.startsWith('i') && 'interactive'.startsWith(value);
}

export function hasFlagBeforeDoubleDash(args: readonly string[], pred: (arg: string) => boolean, startIdx = 0): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (pred(arg)) return true;
  }
  return false;
}

function insertNoEditFlag(args: string[], startIdx = 0): void {
  const ddIdx = args.indexOf('--', startIdx);
  if (ddIdx !== -1) args.splice(ddIdx, 0, '--no-edit');
  else args.push('--no-edit');
}

function analyzeMergeOrPullArgs(args: readonly string[], isPull: boolean, startIdx = 0): { needsNoEdit: boolean; ddIdx: number } {
  let ddIdx = -1;
  let usesRebase = false;
  let ffOnly = false;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') { ddIdx = i; break; }
    if (!arg.startsWith('-')) continue;
    if (arg === '-m' || arg === '--message' || (!isPull && (arg === '-F' || arg === '--file'))) {
      return { needsNoEdit: false, ddIdx: -1 };
    }
    if (MERGE_SKIP_VALUE_FLAGS.has(arg) || (isPull && PULL_EXTRA_VALUE_FLAGS.has(arg))) {
      if (args[i + 1] !== '--') i++;
      continue;
    }
    if (
      arg === '--no-edit' || arg === '--abort' || arg === '--continue' || arg === '--quit' ||
      arg.startsWith('-m') || arg.startsWith('--message=') ||
      (!isPull && (arg.startsWith('-F') || arg.startsWith('--file=')))
    ) {
      return { needsNoEdit: false, ddIdx: -1 };
    }
    if (arg === '--ff-only') { ffOnly = true; continue; }
    if (arg === '--no-ff' || arg === '--ff' || (!isPull && arg === '--no-f')) { ffOnly = false; continue; }
    if (isPull) {
      if (arg === '--no-rebase') { usesRebase = false; continue; }
      const parsedRebase = parseGitRebaseFlag(arg);
      if (parsedRebase.isRebase) {
        const lowVal = parsedRebase.value?.toLowerCase();
        usesRebase = lowVal !== 'false' && lowVal !== 'no' && lowVal !== 'off' && lowVal !== '0';
      }
    }
  }
  return { needsNoEdit: !usesRebase && !ffOnly, ddIdx };
}

// [BOUNDARY]: Skips `--no-edit` on `pull --rebase` (unless falsy) and `--ff-only`, handles `--no-f` merges, and exits on `branch --edit-description`.
export function applyEditorGitHeals(scope: GitEditorScope): void {
  const { cmd, subcmdIdx, args, ctx } = scope;
  const flagScanStart = subcmdIdx !== undefined && subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  if (cmd === 'merge' || cmd === 'pull') {
    const { needsNoEdit, ddIdx } = analyzeMergeOrPullArgs(args, cmd === 'pull', flagScanStart);
    if (!needsNoEdit) return;
    if (ddIdx !== -1) args.splice(ddIdx, 0, '--no-edit');
    else args.push('--no-edit');
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '--no-edit' into 'git ${cmd}' to prevent interactive editor prompt... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  if ((cmd === 'cherry-pick' || cmd === 'revert') && !hasFlagBeforeDoubleDash(args, (arg) => NO_EDIT_BYPASS_FLAGS.has(arg), flagScanStart)) {
    insertNoEditFlag(args, flagScanStart);
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'git ${cmd}' may open an interactive editor. Automatically injecting '--no-edit'... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  if (cmd === 'branch' && hasFlagBeforeDoubleDash(args, matchesEditDescFlag, flagScanStart)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git branch --edit-description' opens an interactive editor. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
}
