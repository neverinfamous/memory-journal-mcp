// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import type { ExecutionContext } from './types.js';
import { rewriteGitCommit } from './git-commit-rewrite.js';
import { rewriteGitInspection } from './git-history-rewrite.js';

interface GitSubcmdFlagScan {
  dangerousArg?: string;
  hasEdit: boolean;
  hasInteractive: boolean;
  hasPatch: boolean;
}

interface GitScope {
  cmd: string | undefined;
  subcmdIdx?: number;
  args: string[];
  ctx: ExecutionContext;
  targetCwd: string;
  rawCwd: string;
  explicitCwd: string | undefined;
  _scannedFlags?: GitSubcmdFlagScan;
}

const EDITOR_CAPABLE_GIT_SUBCMDS: ReadonlySet<string> = new Set([
  'add', 'commit', 'merge', 'tag', 'notes', 'config', 'rebase', 'cherry-pick', 'revert',
]);
const EDITOR_CAPABLE_SHORT_E_SUBCMDS: ReadonlySet<string> = new Set([
  'add', 'commit', 'merge', 'tag', 'config', 'cherry-pick', 'revert',
]);
const STASH_VALUE_FLAGS: ReadonlySet<string> = new Set(['-m', '--message', '-c']);
const GIT_INSPECT_CMDS: ReadonlySet<string> = new Set(['log', 'shortlog', 'show', 'diff', 'status']);
const PATCH_MODE_CMDS: ReadonlySet<string> = new Set(['add', 'checkout', 'reset', 'stash', 'restore']);
const NO_EDIT_BYPASS_FLAGS: ReadonlySet<string> = new Set(['--no-edit', '--no-commit', '-n', '--abort', '--continue', '--quit', '--skip']);

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '-c', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix',
]);
const EXEC_SUBCMD_SET: ReadonlySet<string> = new Set(['push', 'archive', 'rebase']);
const TRANSPORT_EXTRA_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o', '--origin', '--server-option', '-b', '--branch', '-j', '--jobs', '--depth', '--reference', '--separate-git-dir', '--filter',
]);
const CLONE_INLINE_VAL_RE = /[obcj]/;
const GIT_GUARD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m', '--message', '-F', '--file', '-am', '-C', '-c', '--author', '--date',
  '--template', '--cleanup', '--trailer', '--fixup', '--squash', '--reuse-message', '--reedit-message',
]);
const GIT_GUARD_LONG_VALUE_FLAGS: readonly string[] = [
  '--message', '--file', '--author', '--date', '--template', '--cleanup',
  '--trailer', '--fixup', '--squash', '--reuse-message', '--reedit-message',
];
const UNIFIED_FLAG_LIST: readonly string[] = ['--unified'];
const SHORT_FLAG_RE_BY_CHARS: Readonly<Record<string, RegExp>> = {
  e: /^-[a-zA-Z]*e[a-zA-Z]*$/,
  i: /^-[a-zA-Z]*i[a-zA-Z]*$/,
  a: /^-[a-zA-Z]*a[a-zA-Z]*$/,
  p: /^-[a-zA-Z]*p[a-zA-Z]*$/,
};

const EDIT_LONG_FLAG_LIST: readonly string[] = ['-e', '--edit'];
const INTERACTIVE_FLAG_LIST: readonly string[] = ['--interactive'];
const PATCH_FLAG_LIST: readonly string[] = ['--patch'];

function matchesLongFlagOrPrefix(arg: string, longFlags: readonly string[], minPrefixLenOverride?: number): boolean {
  if (!arg.startsWith('--') || arg.includes('=')) {
    return longFlags === EDIT_LONG_FLAG_LIST && arg === '-e';
  }
  for (const flag of longFlags) {
    if (!flag.startsWith('--')) continue;
    if (arg === flag) return true;
    const minLen = minPrefixLenOverride ?? (flag.length <= 6 ? 4 : 5);
    if (arg.length >= minLen && flag.startsWith(arg)) return true;
  }
  return false;
}

const MESSAGE_FLAG_LIST: readonly string[] = ['--message'];
const INLINE_F_RE = /F/;
const INLINE_DEFAULT_MF_RE = /[mF]/;
const STASH_REF_EXACT_RE = /^stash@\{\d+\}$/;
const DIGITS_ONLY_RE = /^\d+$/;
const TAG_ANNO_VALUE_CLUSTER_RE = /^-[a-tv-zA-Z]*[mF]/;
const TAG_ANNO_SHORT_CLUSTER_RE = /^-[a-zA-Z]*[asu]/;

function isGitGuardValueFlag(arg: string, booleanM: boolean, expectedCmd?: string): boolean {
  if (booleanM && (arg === '-m' || arg === '-am' || matchesLongFlagOrPrefix(arg, MESSAGE_FLAG_LIST, 5))) return false;
  if (
    GIT_GUARD_VALUE_FLAGS.has(arg) ||
    (arg === '-t' && (expectedCmd === 'commit' || expectedCmd === 'tag')) ||
    (expectedCmd === 'commit' && (
      arg === '-U' ||
      matchesLongFlagOrPrefix(arg, UNIFIED_FLAG_LIST, 5) ||
      (arg.startsWith('--inter-') && '--inter-hunk-context'.startsWith(arg))
    ))
  ) {
    return true;
  }
  return matchesLongFlagOrPrefix(arg, GIT_GUARD_LONG_VALUE_FLAGS, 5);
}

function findGitSubcmdFlagStart(args: readonly string[], expectedCmd?: string): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (expectedCmd === undefined || a === expectedCmd) return i + 1;
    break;
  }
  return 0;
}

const GIT_BOOLEAN_M_CMDS: ReadonlySet<string> = new Set(['checkout', 'restore', 'rebase', 'reset', 'add']);
const INLINE_VAL_RE_BY_CMD = new Map<string, RegExp>([
  ['merge', /[mFs]/],
  ['tag', /[mFu]/],
  ['commit', /[mFCctU]/],
]);
const INLINE_OPT_VAL_RE_BY_CMD = new Map<string, RegExp>([
  ['merge', /S/],
  ['commit', /[Su]/],
]);

function getStashSubaction(args: readonly string[], preSubcmdIdx?: number): { action: string | undefined; ref: string; stashSubIdx: number } {
  const stashStart = preSubcmdIdx !== undefined && preSubcmdIdx !== -1 ? preSubcmdIdx + 1 : findGitSubcmdFlagStart(args, 'stash');
  if (stashStart === 0) return { action: undefined, ref: 'stash@{0}', stashSubIdx: -1 };
  let action: string | undefined;
  let ref = 'stash@{0}';
  for (let i = stashStart; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (STASH_VALUE_FLAGS.has(a)) { i += 1; continue; }
    if (a.startsWith('-')) continue;
    if (action === undefined) {
      action = a;
      continue;
    }
    if (STASH_REF_EXACT_RE.test(a)) {
      ref = a;
      break;
    }
    if (DIGITS_ONLY_RE.test(a)) {
      ref = `stash@{${a}}`;
      break;
    }
  }
  return { action, ref, stashSubIdx: stashStart - 1 };
}

function tagNeedsAnnotationMessage(args: readonly string[], subcmdIdx?: number): boolean {
  const startIdx = subcmdIdx !== undefined && subcmdIdx !== -1 ? subcmdIdx + 1 : findGitSubcmdFlagStart(args, 'tag');
  let needsMsg = false;
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (
      a === '-m' || a.startsWith('--message=') || a === '--message' ||
      a === '-F' || a.startsWith('--file=') || a === '--file' ||
      (!a.startsWith('--') && TAG_ANNO_VALUE_CLUSTER_RE.test(a))
    ) {
      return false;
    }
    if (a === '--annotate' || a === '--sign' || a === '-u' || a === '--local-user' || a.startsWith('--local-user=')) {
      needsMsg = true;
    } else if (!a.startsWith('--') && a.startsWith('-') && TAG_ANNO_SHORT_CLUSTER_RE.test(a)) {
      needsMsg = true;
    }
    if (GIT_GUARD_VALUE_FLAGS.has(a) || a === '-t' || a === '-u' || a === '--local-user') i += 1;
  }
  return needsMsg;
}

function isDangerousTransportOrExecArg(arg: string, cmd: string): boolean {
  if (arg.startsWith('--upload-p') && ('--upload-pack'.startsWith(arg) || arg.startsWith('--upload-pack='))) return true;
  if (arg.startsWith('--receive-p') && ('--receive-pack'.startsWith(arg) || arg.startsWith('--receive-pack='))) return true;
  if (EXEC_SUBCMD_SET.has(cmd) && (arg === '--exec' || arg.startsWith('--exec='))) return true;
  if (cmd === 'rebase' && !arg.startsWith('--') && arg.length > 1) {
    return arg.includes('x');
  }
  if (cmd === 'clone' && !arg.startsWith('--') && arg.length > 1) {
    const cut = arg.search(CLONE_INLINE_VAL_RE);
    const cluster = cut === -1 ? arg : arg.slice(0, cut);
    return cluster.includes('u');
  }
  return false;
}

function scanShortClusterGitFlags(
  a: string,
  cmd: string,
  booleanM: boolean,
  checkShortE: boolean,
  checkInteractive: boolean,
  checkPatch: boolean,
): { hasEdit: boolean; hasInteractive: boolean; hasPatch: boolean; consumesNext: boolean } {
  const reqValIdx = a.search(booleanM ? INLINE_F_RE : (INLINE_VAL_RE_BY_CMD.get(cmd) ?? (cmd === 'clone' ? CLONE_INLINE_VAL_RE : INLINE_DEFAULT_MF_RE)));
  const optValRe = booleanM ? undefined : INLINE_OPT_VAL_RE_BY_CMD.get(cmd);
  const optValIdx = optValRe !== undefined ? a.search(optValRe) : -1;
  const optWins = optValIdx !== -1 && (reqValIdx === -1 || optValIdx < reqValIdx);
  const cutIdx = optWins ? optValIdx : reqValIdx;
  const shortCluster = cutIdx === -1 ? a : a.slice(0, cutIdx);
  const consumesNext = !optWins && reqValIdx === a.length - 1;
  if (shortCluster.length <= 1) return { hasEdit: false, hasInteractive: false, hasPatch: false, consumesNext };
  return {
    hasEdit: checkShortE && SHORT_FLAG_RE_BY_CHARS['e']?.test(shortCluster) === true,
    hasInteractive: checkInteractive && SHORT_FLAG_RE_BY_CHARS['i']?.test(shortCluster) === true,
    hasPatch: checkPatch && SHORT_FLAG_RE_BY_CHARS['p']?.test(shortCluster) === true,
    consumesNext,
  };
}

function scanGitSubcmdFlags(cmd: string | undefined, args: readonly string[], preSubcmdIdx?: number): GitSubcmdFlagScan {
  if (cmd === undefined) return { hasEdit: false, hasInteractive: false, hasPatch: false };
  const startIdx = preSubcmdIdx !== undefined && preSubcmdIdx !== -1 ? preSubcmdIdx + 1 : findGitSubcmdFlagStart(args, cmd);
  const booleanM = GIT_BOOLEAN_M_CMDS.has(cmd);
  const checkEdit = EDITOR_CAPABLE_GIT_SUBCMDS.has(cmd);
  const checkShortE = EDITOR_CAPABLE_SHORT_E_SUBCMDS.has(cmd);
  const checkInteractive = cmd === 'clean' || cmd === 'add' || cmd === 'rebase' || cmd === 'pull';
  const checkPatch = PATCH_MODE_CMDS.has(cmd);
  const scan: GitSubcmdFlagScan = { hasEdit: false, hasInteractive: false, hasPatch: false };
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (isGitGuardValueFlag(a, booleanM, cmd)) { i++; continue; }
    if (TRANSPORT_EXTRA_VALUE_FLAGS.has(a)) { i++; continue; }
    if (scan.dangerousArg === undefined && isDangerousTransportOrExecArg(a, cmd)) scan.dangerousArg = a;
    if (a.startsWith('--')) {
      if (checkEdit && matchesLongFlagOrPrefix(a, EDIT_LONG_FLAG_LIST)) scan.hasEdit = true;
      if (checkInteractive && matchesLongFlagOrPrefix(a, INTERACTIVE_FLAG_LIST)) scan.hasInteractive = true;
      if (checkPatch && matchesLongFlagOrPrefix(a, PATCH_FLAG_LIST)) scan.hasPatch = true;
      continue;
    }
    if (checkEdit && a === '-e') scan.hasEdit = true;
    const sc = scanShortClusterGitFlags(a, cmd, booleanM, checkShortE, checkInteractive, checkPatch);
    if (sc.hasEdit) scan.hasEdit = true;
    if (sc.hasInteractive) scan.hasInteractive = true;
    if (sc.hasPatch) scan.hasPatch = true;
    if (sc.consumesNext) i++;
  }
  return scan;
}

export function applyEarlyGitGuards(scope: GitScope): boolean {
  const { cmd, subcmdIdx, args, ctx, targetCwd, rawCwd, explicitCwd } = scope;
  const scanned = scanGitSubcmdFlags(cmd, args, subcmdIdx);
  scope._scannedFlags = scanned;
  if (scanned.dangerousArg !== undefined && cmd !== undefined) {
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Blocked unsafe git '${cmd}' command-execution option '${scanned.dangerousArg}'.`);
    process.exit(1);
  }
  if (cmd === 'difftool' || cmd === 'mergetool') {
    console.error(`\n   💡 AGENT HINT: 'git ${cmd}' launches interactive UI tools and will hang.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`);
    console.error(`   Please use standard 'git diff' or 'git merge' instead.`);
    process.exit(1);
  }
  if (scanned.hasEdit) {
    console.error(`\n   💡 AGENT HINT: 'git ${cmd} -e / --edit' requires an interactive editor and will hang indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    process.exit(1);
  }
  if (cmd === 'bisect') {
    console.error(`\n   💡 AGENT HINT: 'git bisect' requires interactive input at each step and will hang indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    process.exit(1);
  }
  if (cmd === 'commit') {
    rewriteGitCommit(ctx, args, targetCwd, rawCwd, explicitCwd);
    return true;
  }
  if (cmd !== undefined && GIT_INSPECT_CMDS.has(cmd)) {
    rewriteGitInspection(ctx, args, cmd, targetCwd, rawCwd, explicitCwd, subcmdIdx);
    return true;
  }
  return false;
}

export function applyInteractiveGitBlocks(scope: GitScope): boolean {
  const { cmd, subcmdIdx, args, ctx } = scope;
  if (cmd === 'stash') {
    const stash = getStashSubaction(args, subcmdIdx);
    if (stash.action === 'show') {
      const globalPrefix = stash.stashSubIdx > 0 ? args.slice(0, stash.stashSubIdx) : [];
      const prefix = globalPrefix.includes('--no-pager') ? globalPrefix : [...globalPrefix, '--no-pager'];
      ctx.args = [...prefix, 'diff', stash.ref, '--stat'];
      if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
      console.error(`\n   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git stash show' to non-interactive 'git diff ${stash.ref} --stat'... (Frictionless Recovery)`);
      return true;
    }
  }
  if (cmd === 'tag' && tagNeedsAnnotationMessage(args, subcmdIdx)) {
    console.error(`\n   💡 AGENT HINT: 'git tag -a / -s / -u' requires an interactive editor without '-m' or '-F'. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  const scanned = scope._scannedFlags ?? scanGitSubcmdFlags(cmd, args, subcmdIdx);
  if ((cmd === 'clean' || cmd === 'add') && scanned.hasInteractive) {
    console.error(`\n   💡 AGENT HINT: 'git ${cmd} -i' is interactive and will hang indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    process.exit(1);
  }
  if (cmd !== undefined && PATCH_MODE_CMDS.has(cmd) && scanned.hasPatch) {
    console.error(`\n   💡 AGENT HINT: 'git ${cmd} -p' (patch selection) is highly interactive and will hang indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this is blocked. Do not use patch mode for this command.`);
    process.exit(1);
  }
  if (
    (cmd === 'rebase' || cmd === 'pull') &&
    (scanned.hasInteractive || hasFlagBeforeDoubleDash(args, (arg) => arg.startsWith('--rebase=i') && '--rebase=interactive'.startsWith(arg)))
  ) {
    console.error(`\n   💡 AGENT HINT: 'git ${cmd}' with interactive mode requires an interactive editor and will hang indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this is blocked. Use non-interactive ${cmd} or specific commands.`);
    process.exit(1);
  }
  return false;
}

function hasFlagBeforeDoubleDash(args: readonly string[], pred: (arg: string) => boolean): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (pred(arg)) return true;
  }
  return false;
}

function insertNoEditFlag(args: string[]): void {
  const ddIdx = args.indexOf('--');
  if (ddIdx !== -1) args.splice(ddIdx, 0, '--no-edit');
  else args.push('--no-edit');
}

function analyzeMergeOrPullArgs(args: readonly string[], isPull: boolean): { needsNoEdit: boolean; ddIdx: number } {
  let ddIdx = -1;
  let skipNoEdit = false;
  let usesRebase = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') { ddIdx = i; break; }
    if (
      arg === '--no-edit' || arg === '--abort' || arg === '--continue' || arg === '--quit' ||
      arg === '-m' || arg.startsWith('-m') || arg === '--message' || arg.startsWith('--message=')
    ) {
      skipNoEdit = true;
    }
    if (isPull && (arg === '-r' || arg === '--rebase' || (arg.startsWith('--rebase=') && arg !== '--rebase=false'))) {
      usesRebase = true;
    }
  }
  return { needsNoEdit: !skipNoEdit && !usesRebase, ddIdx };
}

const EDIT_DESC_FLAG_LIST: readonly string[] = ['--edit-description'];

export function applyEditorGitHeals(scope: GitScope): void {
  const { cmd, args, ctx } = scope;
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  if (cmd === 'merge' || cmd === 'pull') {
    const { needsNoEdit, ddIdx } = analyzeMergeOrPullArgs(args, cmd === 'pull');
    if (!needsNoEdit) return;
    if (ddIdx !== -1) args.splice(ddIdx, 0, '--no-edit');
    else args.push('--no-edit');
    syncArgs();
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '--no-edit' into 'git ${cmd}' to prevent interactive editor prompt... (Frictionless Recovery)`);
    return;
  }
  if ((cmd === 'cherry-pick' || cmd === 'revert') && !hasFlagBeforeDoubleDash(args, (arg) => NO_EDIT_BYPASS_FLAGS.has(arg))) {
    insertNoEditFlag(args);
    syncArgs();
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'git ${cmd}' may open an interactive editor. Automatically injecting '--no-edit'.... (Frictionless Recovery)`);
    return;
  }
  if (cmd === 'branch' && hasFlagBeforeDoubleDash(args, (arg) => matchesLongFlagOrPrefix(arg, EDIT_DESC_FLAG_LIST, 4))) {
    console.error(`\n   💡 AGENT HINT: 'git branch --edit-description' opens an interactive editor. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
}

export type { GitScope };
