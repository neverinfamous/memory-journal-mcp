// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';
import { rewriteGitCommit } from './git-commit-rewrite.js';
import { applyEditorGitHeals, hasFlagBeforeDoubleDash, isInteractiveRebaseFlag } from './git-editor-guards.js';
import { rewriteGitInspection } from './git-history-rewrite.js';
import { assertValidGitConfigVal, extractCloneInlineConfig } from './git-config-guards.js';
import { ANSI_RESET, ANSI_WARN, logWarn, sanitizeBannerToken } from '../ansi.js';

export { applyEditorGitHeals };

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
  'add', 'stage', 'commit', 'merge', 'pull', 'tag', 'notes', 'config', 'rebase', 'cherry-pick', 'revert',
]);
const EDITOR_CAPABLE_SHORT_E_SUBCMDS: ReadonlySet<string> = new Set([
  'add', 'stage', 'commit', 'merge', 'tag', 'config', 'cherry-pick', 'revert',
]);
const STASH_VALUE_FLAGS: ReadonlySet<string> = new Set(['-m', '--message', '-c']);
const GIT_INSPECT_CMDS: ReadonlySet<string> = new Set(['log', 'shortlog', 'show', 'diff', 'status']);
const PATCH_MODE_CMDS: ReadonlySet<string> = new Set(['add', 'stage', 'checkout', 'reset', 'stash', 'restore']);

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '-c', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix',
]);
const EXEC_SUBCMD_SET: ReadonlySet<string> = new Set(['push', 'archive', 'rebase', 'fetch-pack', 'send-pack']);
const TRANSPORT_EXTRA_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o', '--origin', '--server-option', '-b', '--branch', '-j', '--jobs', '--depth', '--reference', '--reference-if-able',
  '--separate-git-dir', '--filter', '--shallow-since', '--shallow-exclude', '--negotiation-tip', '--refmap', '--sort',
  '--repo', '--bundle-uri',
]);
const CLONE_INLINE_VAL_RE = /[obcj]/;
const REBASE_INLINE_VAL_RE = /[SsXC]/;
const GIT_GUARD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m', '--message', '-F', '--file', '-am', '-C', '-c', '--author', '--date',
  '--template', '--cleanup', '--trailer', '--fixup', '--reuse-message', '--reedit-message',
]);
const GIT_GUARD_LONG_VALUE_FLAGS: readonly string[] = [
  '--message', '--file', '--author', '--date', '--template', '--cleanup',
  '--trailer', '--fixup', '--reuse-message', '--reedit-message',
];
const GIT_GUARD_LONG_VALUE_BY_PREFIX3: ReadonlyMap<string, readonly string[]> = (() => {
  const m = new Map<string, string[]>();
  for (const f of GIT_GUARD_LONG_VALUE_FLAGS) {
    const k = f.slice(0, 3);
    const list = m.get(k);
    if (list !== undefined) list.push(f);
    else m.set(k, [f]);
  }
  return m;
})();
const UNIFIED_FLAG_LIST: readonly string[] = ['--unified'];
const SQUASH_FLAG_LIST: readonly string[] = ['--squash'];
const SHORT_FLAG_RE_BY_CHARS: Readonly<Record<string, RegExp>> = {
  e: /^-[a-zA-Z]*e[a-zA-Z]*$/,
  i: /^-[a-zA-Z]*i[a-zA-Z]*$/,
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
    const minLen = minPrefixLenOverride ?? 3;
    if (arg.length >= minLen && flag.startsWith(arg)) return true;
  }
  return false;
}

const MESSAGE_FLAG_LIST: readonly string[] = ['--message'];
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
    (expectedCmd === 'grep' && (arg === '-e' || arg === '-f')) ||
    ((expectedCmd === 'log' || expectedCmd === 'shortlog' || expectedCmd === 'diff' || expectedCmd === 'show') && (arg === '-S' || arg === '-G' || arg === '--grep')) ||
    (expectedCmd === 'clean' && arg === '-e') ||
    (expectedCmd === 'config' && arg === '-f') ||
    (expectedCmd === 'commit' && (
      arg === '-U' ||
      matchesLongFlagOrPrefix(arg, SQUASH_FLAG_LIST, 5) ||
      matchesLongFlagOrPrefix(arg, UNIFIED_FLAG_LIST, 5) ||
      (arg.startsWith('--inter-') && '--inter-hunk-context'.startsWith(arg))
    ))
  ) {
    return true;
  }
  if (!arg.startsWith('--') || arg.length < 5 || arg.includes('=')) return false;
  const bucket = GIT_GUARD_LONG_VALUE_BY_PREFIX3.get(arg.slice(0, 3));
  return bucket !== undefined && matchesLongFlagOrPrefix(arg, bucket, 5);
}

function findGitSubcmdFlagStart(args: readonly string[], expectedCmd?: string): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') {
      return i + 1 < args.length && (expectedCmd === undefined || args[i + 1] === expectedCmd) ? i + 2 : 0;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (expectedCmd === undefined || a === expectedCmd) return i + 1;
    break;
  }
  return 0;
}

export const GIT_BOOLEAN_M_CMDS: ReadonlySet<string> = new Set([
  'checkout', 'restore', 'rebase', 'reset', 'add', 'stage', 'fetch', 'branch', 'log', 'remote', 'show', 'diff',
]);
const INLINE_VAL_RE_BY_CMD = new Map<string, RegExp>([
  ['rebase', /[sXC]/],
  ['merge', /[mFsX]/],
  ['pull', /[sXo]/],
  ['checkout', /[bB]/],
  ['restore', /s/],
  ['cherry-pick', /[mFX]/],
  ['revert', /[mFX]/],
  ['grep', /[ef]/],
  ['log', /[SGnOU]/],
  ['shortlog', /[SGnOU]/],
  ['diff', /[SGOU]/],
  ['show', /[SGOU]/],
  ['clean', /e/],
  ['config', /f/],
  ['tag', /[mFu]/],
  ['commit', /[mFCctU]/],
]);
const INLINE_OPT_VAL_RE_BY_CMD = new Map<string, RegExp>([
  ['rebase', /S/],
  ['merge', /S/],
  ['pull', /[Sj]/],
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

const TAG_LONG_ANNO_LIST: readonly string[] = ['--annotate', '--sign', '--local-user'];

function isTagAnnoLongFlag(arg: string): boolean {
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  return matchesLongFlagOrPrefix(head, TAG_LONG_ANNO_LIST, 3);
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
    if (a === '-u' || isTagAnnoLongFlag(a)) {
      needsMsg = true;
    } else if (!a.startsWith('--') && a.startsWith('-') && TAG_ANNO_SHORT_CLUSTER_RE.test(a)) {
      needsMsg = true;
    }
    const localUserPrefix = a.startsWith('--l') && !a.includes('=') && '--local-user'.startsWith(a);
    if (GIT_GUARD_VALUE_FLAGS.has(a) || a === '-t' || a === '-u' || localUserPrefix) i += 1;
  }
  return needsMsg;
}

const UPLOAD_PACK_SUBCMDS: ReadonlySet<string> = new Set(['clone', 'fetch', 'fetch-pack', 'ls-remote', 'pull', 'archive']);
const RECEIVE_PACK_SUBCMDS: ReadonlySet<string> = new Set(['push', 'send-pack']);

// [INVARIANT]: Enforces Git parse_options minimum unambiguous long prefixes (--u/--upl, --rec/--rece) and stops short-cluster scan at inline value chars.
export function isDangerousTransportOrExecArg(arg: string, cmd: string): boolean {
  if (!arg.startsWith('-')) return false;
  if (arg.startsWith('--')) {
    const c2 = arg.charCodeAt(2);
    if (c2 !== 117 && c2 !== 114 && c2 !== 101) return false;
    const eqIdx = arg.indexOf('=');
    const flagPart = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (c2 === 117) {
      const uploadMin = UPLOAD_PACK_SUBCMDS.has(cmd) ? '--u' : '--upl';
      return flagPart.startsWith(uploadMin) && '--upload-pack'.startsWith(flagPart);
    }
    if (c2 === 114) {
      const receiveMin = RECEIVE_PACK_SUBCMDS.has(cmd) ? '--rec' : '--rece';
      return flagPart.startsWith(receiveMin) && '--receive-pack'.startsWith(flagPart);
    }
    return EXEC_SUBCMD_SET.has(cmd) && '--exec'.startsWith(flagPart);
  }
  if (arg.length <= 1) return false;
  if (cmd === 'rebase') {
    const cut = arg.search(REBASE_INLINE_VAL_RE);
    const cluster = cut === -1 ? arg : arg.slice(0, cut);
    return cluster.includes('x');
  }
  if (cmd === 'clone') {
    const cut = arg.search(CLONE_INLINE_VAL_RE);
    const cluster = cut === -1 ? arg : arg.slice(0, cut);
    return cluster.includes('u');
  }
  if (cmd === 'ls-remote') {
    const cut = arg.indexOf('o');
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
): { hasEdit: boolean; hasInteractive: boolean; hasPatch: boolean; consumesNext: boolean } | null {
  const inlineValRe = INLINE_VAL_RE_BY_CMD.get(cmd);
  const reqValIdx = inlineValRe !== undefined
    ? a.search(inlineValRe)
    : (booleanM ? a.indexOf('F') : a.search(cmd === 'clone' ? CLONE_INLINE_VAL_RE : INLINE_DEFAULT_MF_RE));
  const optValRe = INLINE_OPT_VAL_RE_BY_CMD.get(cmd);
  const optValIdx = optValRe !== undefined ? a.search(optValRe) : -1;
  const optWins = optValIdx !== -1 && (reqValIdx === -1 || optValIdx < reqValIdx);
  const cutIdx = optWins ? optValIdx : reqValIdx;
  const consumesNext = !optWins && reqValIdx === a.length - 1;
  if (!checkShortE && !checkInteractive && !checkPatch) {
    return consumesNext ? { hasEdit: false, hasInteractive: false, hasPatch: false, consumesNext: true } : null;
  }
  const shortCluster = cutIdx === -1 ? a : a.slice(0, cutIdx);
  if (shortCluster.length <= 1) {
    return consumesNext ? { hasEdit: false, hasInteractive: false, hasPatch: false, consumesNext: true } : null;
  }
  const hasEdit = checkShortE && SHORT_FLAG_RE_BY_CHARS['e']?.test(shortCluster) === true;
  const hasInteractive = checkInteractive && SHORT_FLAG_RE_BY_CHARS['i']?.test(shortCluster) === true;
  const hasPatch = checkPatch && SHORT_FLAG_RE_BY_CHARS['p']?.test(shortCluster) === true;
  if (!hasEdit && !hasInteractive && !hasPatch && !consumesNext) return null;
  return { hasEdit, hasInteractive, hasPatch, consumesNext };
}

export function scanGitSubcmdFlags(cmd: string | undefined, args: readonly string[], preSubcmdIdx?: number): GitSubcmdFlagScan {
  if (cmd === undefined) return { hasEdit: false, hasInteractive: false, hasPatch: false };
  const startIdx = preSubcmdIdx !== undefined && preSubcmdIdx !== -1 ? preSubcmdIdx + 1 : findGitSubcmdFlagStart(args, cmd);
  const booleanM = GIT_BOOLEAN_M_CMDS.has(cmd);
  const checkEdit = EDITOR_CAPABLE_GIT_SUBCMDS.has(cmd);
  const checkShortE = EDITOR_CAPABLE_SHORT_E_SUBCMDS.has(cmd);
  const checkInteractive = cmd === 'clean' || cmd === 'add' || cmd === 'stage' || cmd === 'rebase' || cmd === 'pull';
  const checkPatch = PATCH_MODE_CMDS.has(cmd);
  const scan: GitSubcmdFlagScan = { hasEdit: false, hasInteractive: false, hasPatch: false };
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (cmd === 'clone') {
      const cfg = extractCloneInlineConfig(args, i);
      if (cfg !== null) {
        if (cfg.val !== undefined) assertValidGitConfigVal(cfg.val);
        if (cfg.consumedNext) i++;
        continue;
      }
    }
    if (isGitGuardValueFlag(a, booleanM, cmd)) { i++; continue; }
    if (TRANSPORT_EXTRA_VALUE_FLAGS.has(a) && !(cmd === 'commit' && a === '-o') && !(cmd === 'ls-remote' && a === '-b') && !(cmd === 'pull' && (a === '-j' || a === '--jobs'))) { i++; continue; }
    if (scan.dangerousArg === undefined && isDangerousTransportOrExecArg(a, cmd)) scan.dangerousArg = a;
    if (a.startsWith('--')) {
      if (checkEdit && matchesLongFlagOrPrefix(a, EDIT_LONG_FLAG_LIST)) scan.hasEdit = true;
      if (checkEdit && cmd === 'rebase' && a.startsWith('--ed') && '--edit-todo'.startsWith(a)) scan.hasEdit = true;
      if (checkInteractive && matchesLongFlagOrPrefix(a, INTERACTIVE_FLAG_LIST)) scan.hasInteractive = true;
      if (checkPatch && matchesLongFlagOrPrefix(a, PATCH_FLAG_LIST)) scan.hasPatch = true;
      continue;
    }
    if (checkShortE && a === '-e') scan.hasEdit = true;
    const sc = scanShortClusterGitFlags(a, cmd, booleanM, checkShortE, checkInteractive, checkPatch);
    if (sc !== null) {
      if (sc.hasEdit) scan.hasEdit = true;
      if (sc.hasInteractive) scan.hasInteractive = true;
      if (sc.hasPatch) scan.hasPatch = true;
      if (sc.consumesNext) i++;
    }
  }
  return scan;
}

// [SIDE-EFFECT]: Memoizes `scope._scannedFlags`, hard-blocks unsafe/interactive commands, and delegates commit/inspection rewrites.
export function applyEarlyGitGuards(scope: GitScope): boolean {
  const { cmd, subcmdIdx, args, ctx, targetCwd, rawCwd, explicitCwd } = scope;
  const scanned = scanGitSubcmdFlags(cmd, args, subcmdIdx);
  scope._scannedFlags = scanned;
  if (scanned.dangerousArg !== undefined && cmd !== undefined) {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Blocked unsafe inline git '${sanitizeBannerToken(cmd)}' command-execution option '${sanitizeBannerToken(scanned.dangerousArg)}'.${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
  if (cmd === 'difftool' || cmd === 'mergetool') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${cmd}' launches interactive UI tools and will hang.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`);
    logWarn(`   Please use standard 'git diff' or 'git merge' instead.`);
    exitBlockedInterceptor(1);
  }
  if (scanned.hasEdit) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${cmd} -e / --edit' requires an interactive editor and will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    exitBlockedInterceptor(1);
  }
  if (cmd === 'bisect') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git bisect' requires interactive input at each step and will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    exitBlockedInterceptor(1);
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

// [INVARIANT]: `git stash show -p|--name-only|...` keeps the requested output format; only a bare `stash show` defaults to `--stat`.
const STASH_SHOW_FORWARD_FLAGS: ReadonlySet<string> = new Set(['-p', '--patch', '--stat', '--name-only', '--name-status', '--numstat', '--shortstat']);

// [SIDE-EFFECT]: Rewrites `git stash show` to `git diff <ref>` (forwarding `-p`/`--name-only`/... or defaulting to `--stat`) and blocks interactive subcommands via `exitBlockedInterceptor(1)`.
export function applyInteractiveGitBlocks(scope: GitScope): boolean {
  const { cmd, subcmdIdx, args, ctx } = scope;
  if (cmd === 'stash') {
    const stash = getStashSubaction(args, subcmdIdx);
    if (stash.action === 'show') {
      const globalPrefix = stash.stashSubIdx > 0 ? args.slice(0, stash.stashSubIdx) : [];
      const prefix = globalPrefix.includes('--no-pager') ? globalPrefix : [...globalPrefix, '--no-pager'];
      const forwarded = args.slice(stash.stashSubIdx + 1).filter((a) => STASH_SHOW_FORWARD_FLAGS.has(a));
      const shownFlags = forwarded.length > 0 ? forwarded : ['--stat'];
      ctx.args = [...prefix, 'diff', stash.ref, ...shownFlags];
      if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git stash show' to non-interactive 'git diff ${sanitizeBannerToken(stash.ref)} ${shownFlags.join(' ')}'... (Frictionless Recovery)${ANSI_RESET}`);
      return true;
    }
  }
  if (cmd === 'tag' && tagNeedsAnnotationMessage(args, subcmdIdx)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git tag -a / -s / -u' requires an interactive editor without '-m' or '-F'. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  const scanned = scope._scannedFlags ?? scanGitSubcmdFlags(cmd, args, subcmdIdx);
  if ((cmd === 'clean' || cmd === 'add' || cmd === 'stage') && scanned.hasInteractive) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${cmd} -i' is interactive and will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this is blocked.`);
    exitBlockedInterceptor(1);
  }
  if (cmd !== undefined && PATCH_MODE_CMDS.has(cmd) && scanned.hasPatch) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${cmd} -p' (patch selection) is highly interactive and will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this is blocked. Do not use patch mode for this command.`);
    exitBlockedInterceptor(1);
  }
  const flagScanStart = subcmdIdx !== undefined && subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  if (
    (cmd === 'rebase' || cmd === 'pull') &&
    (scanned.hasInteractive || hasFlagBeforeDoubleDash(args, isInteractiveRebaseFlag, flagScanStart))
  ) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${cmd}' with interactive mode requires an interactive editor and will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this is blocked. Use non-interactive ${cmd} or specific commands.`);
    exitBlockedInterceptor(1);
  }
  return false;
}

export type { GitScope };
