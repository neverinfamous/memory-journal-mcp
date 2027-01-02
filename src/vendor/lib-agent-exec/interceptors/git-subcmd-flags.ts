// @ts-nocheck
import { assertValidGitConfigVal, extractCloneInlineConfig, stripWrappingQuotes } from './git-config-guards.js';
import { GIT_BOOLEAN_M_CMDS, isDangerousTransportOrExecArg } from './git-guards.js';

const GIT_SUBCMD_VALUE_FLAGS = new Set([
  '--message', '--file', '--grep', '--author', '--date',
  '--format', '--max-count', '--config',
  '--reuse-message', '--reedit-message', '--fixup',
  '--template', '--cleanup', '--trailer', '--pathspec-from-file',
  '-U', '--unified', '--inter-hunk-context',
  '--origin', '--push-option', '--server-option', '--prefix',
  '--reference', '--reference-if-able', '--separate-git-dir', '--filter', '--depth', '-j', '--jobs',
  '--shallow-since', '--shallow-exclude', '--negotiation-tip', '--refmap', '--sort',
  '--repo', '--bundle-uri', '--orphan', '--revision',
  '--strategy', '--strategy-option', '--onto', '--chmod',
  '--local-user', '--upload-pack', '--receive-pack', '--exec', '--exclude',
]);

// [INTENT]: Bucket long value flags by 3-char prefix (`--x`) for O(1) unambiguous prefix matching.
export function buildLongFlagPrefixBuckets(flags: Iterable<string>): ReadonlyMap<string, readonly string[]> {
  const buckets = new Map<string, string[]>();
  for (const flag of flags) {
    if (!flag.startsWith('--') || flag.length < 3) continue;
    const prefix = flag.slice(0, 3);
    const list = buckets.get(prefix);
    if (list !== undefined) list.push(flag);
    else buckets.set(prefix, [flag]);
  }
  return buckets;
}

const GIT_SUBCMD_LONG_VALUE_FLAG_BUCKETS = buildLongFlagPrefixBuckets(GIT_SUBCMD_VALUE_FLAGS);

export function isLongValueFlagPrefix(arg: string, buckets: ReadonlyMap<string, readonly string[]>): boolean {
  if (!arg.startsWith('--') || arg.includes('=') || arg.length < 3) return false;
  const bucket = buckets.get(arg.slice(0, 3));
  if (bucket === undefined) return false;
  for (const flag of bucket) {
    // [INVARIANT]: Require --inter- so --int/--inte are not misclassified as value-consuming instead of boolean --interactive.
    if (flag === '--inter-hunk-context' && !arg.startsWith('--inter-')) continue;
    if (flag.startsWith(arg)) return true;
  }
  return false;
}

function isScopedSubcmdShortValueChar(cmd: string, ch: string): boolean {
  switch (ch) {
    case 'm': return !GIT_BOOLEAN_M_CMDS.has(cmd);
    case 'F': return cmd === 'commit' || cmd === 'tag';
    case 'c': return cmd === 'commit';
    case 'C': return cmd === 'commit';
    case 'B': return cmd === 'checkout';
    case 'n': return cmd === 'log' || cmd === 'shortlog' || cmd === 'rev-list' || cmd === 'format-patch';
    case 'S':
    case 'G': return cmd === 'log' || cmd === 'diff' || cmd === 'show' || cmd === 'rev-list' || cmd === 'shortlog';
    case 'X': return cmd === 'merge' || cmd === 'pull' || cmd === 'rebase' || cmd === 'cherry-pick' || cmd === 'revert';
    case 't': return cmd === 'commit';
    case 's': return cmd === 'merge' || cmd === 'pull' || cmd === 'rebase';
    case 'o': return cmd === 'clone' || cmd === 'push' || cmd === 'fetch';
    case 'u': return cmd === 'tag';
    case 'b': return cmd === 'checkout' || cmd === 'clone' || cmd === 'worktree' || cmd === 'submodule';
    case 'x': return cmd === 'rebase';
    case 'e': return cmd === 'clean' || cmd === 'grep';
    case 'f': return cmd === 'config' || cmd === 'grep';
    case 'L': return cmd === 'log' || cmd === 'blame';
    default: return false;
  }
}

const SUBCMD_SHORT_ALPHA_RE = /^-[a-zA-Z]+$/;

function shortSubcmdClusterConsumesNext(cmd: string, arg: string): boolean {
  if (arg.startsWith('--') || !SUBCMD_SHORT_ALPHA_RE.test(arg)) return false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg[k] ?? '';
    if (ch === 'U' || ch === 'j' || isScopedSubcmdShortValueChar(cmd, ch)) {
      return k === arg.length - 1;
    }
  }
  return false;
}

function checkCloneInlineConfig(cmd: string, args: readonly string[], idx: number): { handled: boolean; nextIdx: number } {
  if (cmd !== 'clone') return { handled: false, nextIdx: idx };
  const cfg = extractCloneInlineConfig(args, idx);
  if (cfg === null) return { handled: false, nextIdx: idx };
  if (cfg.val !== undefined) assertValidGitConfigVal(cfg.val);
  return { handled: true, nextIdx: cfg.consumedNext ? idx + 1 : idx };
}

function subcmdFlagConsumesNext(cmd: string, a: string): boolean {
  // [INVARIANT]: --squash takes a commit arg only on commit (boolean on merge/pull), and --branch is boolean on status.
  const isCommitSquash = cmd === 'commit' && a.startsWith('--sq') && !a.includes('=') && '--squash'.startsWith(a);
  const isNonStatusBranch = cmd !== 'status' && a.startsWith('--br') && !a.includes('=') && '--branch'.startsWith(a);
  return isCommitSquash
    || isNonStatusBranch
    || GIT_SUBCMD_VALUE_FLAGS.has(a)
    || shortSubcmdClusterConsumesNext(cmd, a)
    || isLongValueFlagPrefix(a, GIT_SUBCMD_LONG_VALUE_FLAG_BUCKETS);
}

// [INTENT]: Strip misplaced `--no-pager` after a git subcommand (before `--`, skipping value-flag operands) so native git does not exit 129.
export function stripMisplacedSubcmdNoPager(cmd: string | undefined, subcmdIdx: number, args: string[]): boolean {
  if (cmd === undefined || subcmdIdx === -1) return false;
  let hasCandidate = false;
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const rawTok = args[j];
    if (rawTok === undefined) break;
    const a = stripWrappingQuotes(rawTok);
    if (a === '--') break;
    if (a === '--no-pager') { hasCandidate = true; break; }
  }
  if (!hasCandidate) return false;
  const isClone = cmd === 'clone';
  let removeMask: Uint8Array | null = null;
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const rawTok = args[j];
    if (rawTok === undefined) break;
    const a = stripWrappingQuotes(rawTok);
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    if (isClone) {
      const cloneCfg = extractCloneInlineConfig(args, j);
      if (cloneCfg !== null) { if (cloneCfg.consumedNext) j += 1; continue; }
    }
    if (a === '--no-pager') { (removeMask ??= new Uint8Array(args.length))[j] = 1; continue; }
    if (subcmdFlagConsumesNext(cmd, a)) j += 1;
  }
  if (removeMask === null) return false;
  let write = 0;
  for (let read = 0; read < args.length; read++) {
    if (removeMask[read] === 1) continue;
    const val = args[read];
    if (val !== undefined) args[write++] = val;
  }
  args.length = write;
  return true;
}

// [INTENT]: Detect subcommand `--help`/`-h` before `--` (excluding value-flag operands and dangerous exec flags) so help bypasses guards.
export function shouldSkipSubcmdHelp(cmd: string | undefined, subcmdIdx: number, args: readonly string[]): boolean {
  if (cmd === undefined || subcmdIdx === -1) return false;
  // [INVARIANT]: -h is a functional flag (not help) for grep (--no-filename), show-ref (--head), and ls-remote (--heads).
  const allowShortH = cmd !== 'grep' && cmd !== 'show-ref' && cmd !== 'ls-remote';
  let hasHelpCandidate = false;
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const rawTok = args[j];
    if (rawTok === undefined) break;
    const a = stripWrappingQuotes(rawTok);
    if (a === '--') break;
    if (a === '--help' || (allowShortH && a === '-h')) { hasHelpCandidate = true; break; }
  }
  if (!hasHelpCandidate) return false;
  let sawHelp = false;
  let hasDangerousExec = false;
  const isClone = cmd === 'clone';
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const rawTok = args[j];
    if (rawTok === undefined) break;
    const a = stripWrappingQuotes(rawTok);
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    if (isClone) {
      const cloneCfg = checkCloneInlineConfig(cmd, args, j);
      if (cloneCfg.handled) { j = cloneCfg.nextIdx; continue; }
    }
    if (isDangerousTransportOrExecArg(a, cmd)) hasDangerousExec = true;
    if (a === '--help' || (allowShortH && a === '-h')) sawHelp = true;
    if (subcmdFlagConsumesNext(cmd, a)) j += 1;
  }
  return sawHelp && !hasDangerousExec;
}
