// @ts-nocheck
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import { syncGitPayloadArgs } from './git-add-guards.js';
import { type ExecutionContext } from './types.js';

const SSH_OPT_VALUE_FLAGS = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w',
]);
// [INVARIANT]: OpenSSH `scp` assigns boolean semantics to `-B`, `-O`, `-R`, and `-p`, overriding SSH_OPT_VALUE_FLAGS.
const SCP_BOOL_FLAGS = new Set(['B', 'O', 'R', 'p']);

const SSH_STRICT_HOST_KEY_RE = /^\s*StrictHostKeyChecking(?:=|\s+)/i;
const SSH_BATCH_MODE_YES_RE = /^\s*BatchMode(?:=|\s+)yes\b/i;

function isSshValueFlag(ch: string, isSftp: boolean, isScpOrSftp: boolean, isScp: boolean): boolean {
  if (isScp && SCP_BOOL_FLAGS.has(ch)) return false;
  if (isScpOrSftp && ch === 'p') return false;
  return SSH_OPT_VALUE_FLAGS.has(`-${ch}`) || (isSftp && ch === 's');
}

function inspectSshClusterOption(
  arg: string,
  next: string | undefined,
  optionRe: RegExp,
  isSftp = false,
  isScpOrSftp = false,
  isScp = false,
): { matched: boolean; consumesNext: boolean } {
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'o') {
      const val = j < arg.length - 1 ? arg.slice(j + 1) : next;
      return { matched: val !== undefined && optionRe.test(val), consumesNext: j === arg.length - 1 };
    }
    if (isSshValueFlag(ch, isSftp, isScpOrSftp, isScp)) {
      return { matched: false, consumesNext: j === arg.length - 1 };
    }
  }
  return { matched: false, consumesNext: false };
}

function hasSshOption(
  args: readonly string[],
  optionRe: RegExp,
  isSftp = false,
  isScpOrSftp = false,
  isScp = false,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || !a.startsWith('-')) break;
    if (a === '-o') {
      const next = args[i + 1];
      if (next !== undefined && optionRe.test(next)) return true;
      i++;
      continue;
    }
    if (a.startsWith('-o') && a.length > 2) {
      if (optionRe.test(a.slice(2))) return true;
      continue;
    }
    if (a.length === 2 && isSshValueFlag(a[1] ?? '', isSftp, isScpOrSftp, isScp)) {
      i++;
      continue;
    }
    if (!a.startsWith('--') && a.length > 2) {
      const cluster = inspectSshClusterOption(a, args[i + 1], optionRe, isSftp, isScpOrSftp, isScp);
      if (cluster.matched) return true;
      if (cluster.consumesNext) i++;
    }
  }
  return false;
}

function hasScpBatchFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || !a.startsWith('-')) break;
    if (a === '-B') return true;
    if (a.startsWith('--') || a.length <= 2) {
      if (a.length === 2 && isSshValueFlag(a[1] ?? '', false, true, true)) i++;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j] ?? '';
      if (ch === 'B') return true;
      if (isSshValueFlag(ch, false, true, true)) {
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

// [SIDE-EFFECT]: Prepends non-interactive `-o StrictHostKeyChecking=accept-new` / `-o BatchMode=yes` flags for `ssh`/`scp`/`sftp` and syncs `payload.args`.
export function healSshCommand(ctx: ExecutionContext, cmdBasename: string, args: readonly string[]): void {
  const base = cmdBasename.toLowerCase().replace(/\.exe$/, '');
  const isSftp = base === 'sftp';
  const isScp = base === 'scp';
  const isScpOrSftp = isSftp || isScp;
  const injected: string[] = [];
  if (!hasSshOption(args, SSH_STRICT_HOST_KEY_RE, isSftp, isScpOrSftp, isScp)) {
    ctx.args.unshift('-o', 'StrictHostKeyChecking=accept-new');
    injected.push('-o StrictHostKeyChecking=accept-new');
  }
  if (!hasSshOption(args, SSH_BATCH_MODE_YES_RE, isSftp, isScpOrSftp, isScp) && !(isScp && hasScpBatchFlag(args))) {
    ctx.args.unshift('-o', 'BatchMode=yes');
    injected.unshift('-o BatchMode=yes');
  }
  if (injected.length > 0) {
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '${injected.join(' ')}' into ${sanitizeBannerToken(cmdBasename)} command to prevent interactive prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
  }
}
