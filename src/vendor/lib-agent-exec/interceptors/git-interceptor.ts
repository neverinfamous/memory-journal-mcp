// @ts-nocheck
import path from 'node:path';
import { convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { type ExecutionContext } from './types.js';
import {
  assertValidGitConfigVal,
  extractCloneInlineConfig,
  isBenignNoPagerConfigVal,
  sanitizeGitDiagLabel,
  stripWrappingQuotes,
} from './git-config-guards.js';
import { GIT_BOOLEAN_M_CMDS, applyEarlyGitGuards, applyEditorGitHeals, applyInteractiveGitBlocks, isDangerousTransportOrExecArg } from './git-guards.js';
import { syncGitPayloadArgs } from './git-add-guards.js';
import { healGitLineRangeArgs } from './git-history-args.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export { assertValidGitConfigVal, extractCloneInlineConfig };

const GIT_VALUE_FLAGS = new Set([
  '-c',
  '--attr-source',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
]);

const GIT_SUBCMD_VALUE_FLAGS = new Set([
  '--message', '-G', '-F', '--file', '--grep', '--author', '--date',
  '--format', '--pretty', '--max-count', '-c', '--config', '-B',
  '-C', '--reuse-message', '--reedit-message', '--fixup',
  '--template', '--cleanup', '--trailer', '--pathspec-from-file',
  '-U', '--unified', '--inter-hunk-context',
  '--origin', '--push-option', '--server-option', '--prefix', '--branch',
  '--reference', '--reference-if-able', '--separate-git-dir', '--filter', '--depth', '-j', '--jobs',
  '--shallow-since', '--shallow-exclude', '--negotiation-tip', '--refmap', '--sort',
  '--repo', '--bundle-uri', '--orphan', '--revision',
  '--strategy', '-X', '--strategy-option', '--onto', '--chmod',
  '--local-user', '--upload-pack', '--receive-pack', '--exec', '--exclude',
]);

function buildLongFlagPrefixBuckets(flags: Iterable<string>): ReadonlyMap<string, readonly string[]> {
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
const GIT_TOP_LONG_VALUE_FLAG_BUCKETS = buildLongFlagPrefixBuckets(GIT_VALUE_FLAGS);

function isLongValueFlagPrefix(arg: string, buckets: ReadonlyMap<string, readonly string[]>): boolean {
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

const SUBCMD_SHORT_VALUE_CLUSTER_RE = /^-[a-zA-Z]*[FCcUjX]$/;

function isScopedSubcmdShortValueChar(cmd: string, ch: string): boolean {
  switch (ch) {
    case 'm': return !GIT_BOOLEAN_M_CMDS.has(cmd);
    case 'n': return cmd === 'log' || cmd === 'shortlog' || cmd === 'rev-list' || cmd === 'format-patch';
    case 'S': return cmd === 'log' || cmd === 'diff' || cmd === 'show' || cmd === 'rev-list';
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
function hasAnyNonFlagGitToken(args: readonly string[], skipIdx: number): boolean {
  for (let i = 0; i < args.length; i++) {
    if (i === skipIdx) continue;
    const tok = stripWrappingQuotes(args[i] ?? '');
    if (tok === '--') return i + 1 < args.length;
    if (tok === '-C' || GIT_VALUE_FLAGS.has(tok) || isLongValueFlagPrefix(tok, GIT_TOP_LONG_VALUE_FLAG_BUCKETS)) { i += 1; continue; }
    if (tok.length > 0 && !tok.startsWith('-')) return true;
  }
  return false;
}

interface BenignNoPagerSpan {
  start: number;
  deleteCount: number;
}

interface GitPrefixScan {
  skipHelp: boolean;
  hasCFlag: boolean;
  hasNoPager: boolean;
  benignNoPagerSpans: BenignNoPagerSpan[] | undefined;
  cmd: string | undefined;
  subcmdIdx: number;
  beforeDoubleDash: boolean;
}

function checkCloneInlineConfig(cmd: string, args: readonly string[], idx: number): { handled: boolean; nextIdx: number } {
  if (cmd !== 'clone') return { handled: false, nextIdx: idx };
  const cfg = extractCloneInlineConfig(args, idx);
  if (cfg === null) return { handled: false, nextIdx: idx };
  if (cfg.val !== undefined) assertValidGitConfigVal(cfg.val);
  return { handled: true, nextIdx: cfg.consumedNext ? idx + 1 : idx };
}

const SUBCMD_SHORT_ALPHA_RE = /^-[a-zA-Z]+$/;

function shouldSkipSubcmdHelp(cmd: string | undefined, subcmdIdx: number, args: readonly string[]): boolean {
  if (cmd === undefined || subcmdIdx === -1) return false;
  const allowShortH = cmd !== 'grep' && cmd !== 'show-ref' && cmd !== 'ls-remote';
  let hasHelpCandidate = false;
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const a = args[j];
    if (a === undefined || a === '--') break;
    if (a === '--help' || (allowShortH && a === '-h')) { hasHelpCandidate = true; break; }
  }
  if (!hasHelpCandidate) return false;
  let sawHelp = false;
  let hasDangerousExec = false;
  const isClone = cmd === 'clone';
  for (let j = subcmdIdx + 1; j < args.length; j++) {
    const a = args[j];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (isClone) {
      const cloneCfg = checkCloneInlineConfig(cmd, args, j);
      if (cloneCfg.handled) { j = cloneCfg.nextIdx; continue; }
    }
    if (isDangerousTransportOrExecArg(a, cmd)) hasDangerousExec = true;
    if (a === '--help' || (allowShortH && a === '-h')) sawHelp = true;
    const isScopedShortVal = !a.startsWith('--') && SUBCMD_SHORT_ALPHA_RE.test(a) && isScopedSubcmdShortValueChar(cmd, a[a.length - 1] ?? '');
    const isCommitSquash = cmd === 'commit' && a.startsWith('--squ') && !a.includes('=') && '--squash'.startsWith(a);
    if (isScopedShortVal || isCommitSquash || GIT_SUBCMD_VALUE_FLAGS.has(a) || (!a.startsWith('--') && SUBCMD_SHORT_VALUE_CLUSTER_RE.test(a)) || isLongValueFlagPrefix(a, GIT_SUBCMD_LONG_VALUE_FLAG_BUCKETS)) {
      j += 1;
    }
  }
  return sawHelp && !hasDangerousExec;
}

function scanGitPrefixAndHelp(args: readonly string[]): GitPrefixScan {
  let hasTopHelp = false;
  let hasCFlag = false;
  let hasNoPager = false;
  let hasNonFlagCache: boolean | undefined;
  let benignNoPagerSpans: BenignNoPagerSpan[] | undefined;
  let cmd: string | undefined;
  let subcmdIdx = -1;
  let beforeDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const rawTok = args[i];
    if (rawTok === undefined) break;
    const a = stripWrappingQuotes(rawTok);
    if (a === '--') {
      if (i + 1 < args.length) { cmd = args[i + 1]; subcmdIdx = i + 1; }
      break;
    }
    // [INVARIANT]: Bare `git --exec-path` (no subcommand) prints the path safely; `--exec-path=<dir>` or subcommand overrides are blocked.
    if (a.startsWith('--exec-path=') || (a === '--exec-path' && (hasNonFlagCache ??= hasAnyNonFlagGitToken(args, i)))) {
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Blocked unsafe git '${sanitizeGitDiagLabel(a)}' binary-directory override.${ANSI_RESET}`);
      process.exit(1);
    }
    if (rawTok === '-C' || (rawTok.startsWith('-C') && rawTok.length > 2)) hasCFlag = true;
    if (rawTok === '--no-pager') hasNoPager = true;
    if (a === '--help' || a === '-h') hasTopHelp = true;
    if (a === '-c') {
      const val = args[i + 1];
      if (val !== undefined) {
        if (isBenignNoPagerConfigVal(val)) (benignNoPagerSpans ??= []).push({ start: i, deleteCount: 2 });
        else assertValidGitConfigVal(val);
      }
      i += 2;
      continue;
    }
    if (a === '--config-env' || (a.startsWith('--con') && !a.includes('=') && '--config-env'.startsWith(a))) {
      const val = args[i + 1];
      if (val !== undefined) assertValidGitConfigVal(val, true);
      i += 2;
      continue;
    }
    if (a.startsWith('-c') && a.length > 2) {
      const val = a.slice(2);
      if (isBenignNoPagerConfigVal(val)) (benignNoPagerSpans ??= []).push({ start: i, deleteCount: 1 });
      else assertValidGitConfigVal(val);
      i += 1;
      continue;
    }
    if (a.startsWith('--config-env=')) { assertValidGitConfigVal(a.slice('--config-env='.length), true); i += 1; continue; }
    if (rawTok === '-C' || a === '-C' || GIT_VALUE_FLAGS.has(a) || GIT_VALUE_FLAGS.has(rawTok) || isLongValueFlagPrefix(a, GIT_TOP_LONG_VALUE_FLAG_BUCKETS)) {
      i += 2;
      continue;
    }
    if (!a.startsWith('-')) {
      cmd = rawTok;
      subcmdIdx = i;
      beforeDoubleDash = true;
      break;
    }
    i += 1;
  }
  const skipHelp = hasTopHelp || shouldSkipSubcmdHelp(cmd, subcmdIdx, args);
  return { skipHelp, hasCFlag, hasNoPager, benignNoPagerSpans, cmd, subcmdIdx, beforeDoubleDash };
}

function stripBenignNoPagerSpans(args: string[], spans: readonly BenignNoPagerSpan[]): number {
  if (spans.length === 1) {
    const only = spans[0];
    if (only === undefined) return 0;
    args.splice(only.start, only.deleteCount);
    return only.deleteCount;
  }
  let writeIdx = 0;
  let spanIdx = 0;
  let removed = 0;
  for (let readIdx = 0; readIdx < args.length; ) {
    const span = spans[spanIdx];
    if (span !== undefined && readIdx === span.start) {
      readIdx += span.deleteCount;
      removed += span.deleteCount;
      spanIdx += 1;
      continue;
    }
    const item = args[readIdx];
    if (item !== undefined) args[writeIdx] = item;
    writeIdx += 1;
    readIdx += 1;
  }
  args.length = writeIdx;
  return removed;
}

const GIT_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function resolveGitCDir(nextPath: string, currentCwd: string, usePosix: boolean): string {
  if (nextPath === '~' || nextPath.startsWith('~/')) return nextPath;
  const hostPath = !usePosix && process.platform === 'win32' && GIT_MNT_PATH_RE.test(nextPath)
    ? convertToWindowsPath(nextPath)
    : (usePosix && path.win32.isAbsolute(nextPath) ? convertToWslPath(nextPath) : (usePosix ? nextPath.replace(/\\/g, '/') : nextPath));
  if (currentCwd === '~' || currentCwd.startsWith('~/')) {
    return hostPath.startsWith('/') ? hostPath : path.posix.join(currentCwd, hostPath);
  }
  const resolvedCurrent = usePosix && path.win32.isAbsolute(currentCwd)
    ? convertToWslPath(currentCwd)
    : currentCwd;
  const baseImpl = usePosix || resolvedCurrent.startsWith('/') ? path.posix : path;
  const nextImpl = hostPath.startsWith('/') ? path.posix : baseImpl;
  return nextImpl.isAbsolute(hostPath) ? hostPath : baseImpl.resolve(resolvedCurrent, hostPath);
}

function applyGitCFlags(args: string[], initialCwd: string, usePosix: boolean): { targetCwd: string; explicitCwd: string | undefined } {
  let targetCwd = initialCwd;
  let explicitCwd: string | undefined;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-C') {
      const nextPath = args[i + 1];
      if (nextPath !== undefined && nextPath.length > 0) {
        targetCwd = resolveGitCDir(nextPath, targetCwd, usePosix);
        explicitCwd = targetCwd;
        args.splice(i, 2);
        continue;
      }
      i += nextPath !== undefined ? 2 : 1;
    } else if (a.startsWith('-C') && a.length > 2) {
      const candidate = a.slice(2);
      if (candidate.length > 0) {
        targetCwd = resolveGitCDir(candidate, targetCwd, usePosix);
        explicitCwd = targetCwd;
        args.splice(i, 1);
        continue;
      }
      i++;
    } else if (GIT_VALUE_FLAGS.has(a)) {
      i += 2;
    } else if (a.startsWith('-')) {
      i++;
    } else {
      break;
    }
  }
  return { targetCwd, explicitCwd };
}

function findGitSubcommand(args: readonly string[]): { cmd: string | undefined; subcmdIdx: number; beforeDoubleDash: boolean } {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') {
      i++;
      return i < args.length ? { cmd: args[i], subcmdIdx: i, beforeDoubleDash: false } : { cmd: undefined, subcmdIdx: -1, beforeDoubleDash: false };
    }
    if (a === '-C' || GIT_VALUE_FLAGS.has(a)) { i += 2; continue; }
    if (a.startsWith('-')) { i++; continue; }
    return { cmd: a, subcmdIdx: i, beforeDoubleDash: true };
  }
  return { cmd: undefined, subcmdIdx: -1, beforeDoubleDash: false };
}

function hasGlobalGitFlag(args: readonly string[], targetFlag: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === targetFlag) return true;
    if (a === '-C' || GIT_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return false;
}

export function gitInterceptor(ctx: ExecutionContext): void {
  const { cmdBasename, args, payload } = ctx;
  const cmdLower = cmdBasename.toLowerCase();
  if ((cmdLower !== 'git' && cmdLower !== 'git.exe') || payload.type !== 'command') return;
  const prefix = scanGitPrefixAndHelp(args);
  // [INVARIANT]: Return early on --help/-h BEFORE stripping benign -c core.pager=cat so help invocations retain non-interactive paging.
  if (prefix.skipHelp) return;
  let removedNoPagerTokens = 0;
  if (prefix.benignNoPagerSpans !== undefined) {
    removedNoPagerTokens = stripBenignNoPagerSpans(args, prefix.benignNoPagerSpans);
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripping redundant '-c core.pager' (non-interactive paging is already enforced). Proceeding seamlessly... (Frictionless Recovery)${ANSI_RESET}`);
  }

  const baseCwdCandidate = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? ctx.payload.cwd
    : (typeof ctx.cwd === 'string' && ctx.cwd.length > 0 ? ctx.cwd : undefined);
  const isPosixWslCwd = payload.target === 'wsl2'
    && baseCwdCandidate !== undefined
    && (baseCwdCandidate.startsWith('/') || baseCwdCandidate.startsWith('~'));
  const rawCwd = baseCwdCandidate !== undefined
    ? (isPosixWslCwd
      ? baseCwdCandidate
      : path.resolve(process.platform === 'win32' && GIT_MNT_PATH_RE.test(baseCwdCandidate)
        ? convertToWindowsPath(baseCwdCandidate)
        : baseCwdCandidate))
    : process.cwd();
  const { targetCwd, explicitCwd } = prefix.hasCFlag
    ? applyGitCFlags(args, rawCwd, payload.target === 'wsl2')
    : { targetCwd: rawCwd, explicitCwd: undefined };

  if (explicitCwd !== undefined) {
    ctx.payload.cwd = targetCwd;
  }

  const { cmd: gitSubCmd, subcmdIdx } = prefix.hasCFlag
    ? findGitSubcommand(args)
    : { cmd: prefix.cmd, subcmdIdx: prefix.subcmdIdx !== -1 ? prefix.subcmdIdx - removedNoPagerTokens : -1 };
  if (
    (gitSubCmd === 'log' || gitSubCmd === 'blame')
    && subcmdIdx !== -1
    && healGitLineRangeArgs(args, gitSubCmd, subcmdIdx)
  ) {
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing PowerShell space-separated 'git ${gitSubCmd} -L' line range to comma-separated syntax... (Frictionless Recovery)${ANSI_RESET}`);
  }
  const scope = { cmd: gitSubCmd, ...(subcmdIdx !== -1 ? { subcmdIdx } : {}), args, ctx, targetCwd, rawCwd, explicitCwd };
  // [INVARIANT]: applyEarlyGitGuards must precede --no-pager injection (rewrites may switch cmdBasename to bun); unshifting --no-pager must increment scope.subcmdIdx.
  const earlyHandled = applyEarlyGitGuards(scope);
  const stillGitLower = ctx.cmdBasename.toLowerCase();
  const stillGit = stillGitLower === 'git' || stillGitLower === 'git.exe';
  if (stillGit) {
    const hasNoPager = !earlyHandled && !prefix.hasCFlag ? prefix.hasNoPager : hasGlobalGitFlag(ctx.args, '--no-pager');
    if (!hasNoPager) {
      ctx.args.unshift('--no-pager');
      if (scope.subcmdIdx !== undefined && scope.subcmdIdx !== -1) scope.subcmdIdx += 1;
      syncGitPayloadArgs(ctx);
    } else if (explicitCwd !== undefined) {
      syncGitPayloadArgs(ctx);
    }
  }
  if (earlyHandled) return;
  if (applyInteractiveGitBlocks(scope)) return;
  applyEditorGitHeals(scope);
}

