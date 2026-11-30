// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { isPathContained } from '../path-safety.js';
import { type ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl, hasJournalctlFollowFlag } from './utils.js';
import { sanitizeJqInvocation } from './jq-sanitizer.js';
import { extractGitDirWorkTreeFlags } from './git-add-broad-scan.js';
import {
  STALE_INDEX_LOCK_MS,
  collectGitPathspecs,
  findAlreadyStagedGitDeletions,
  findGitRepoRoot,
  healGitAddForceFlag,
  healGitAddStagedDeletions,
  healGitRmStagedDeletions,
  isAlreadyStagedGitDeletion,
  isWholesaleAgentsIgnore,
  probeGitIgnore,
  syncGitPayloadArgs,
  validateNonHostWslAddPaths,
  type GitIgnoreProbe,
} from './git-add-guards.js';

export {
  STALE_INDEX_LOCK_MS,
  probeGitIgnore,
  isWholesaleAgentsIgnore,
  findAlreadyStagedGitDeletions,
  isAlreadyStagedGitDeletion,
  type GitIgnoreProbe,
};

const GIT_TOP_VALUE_FLAGS = new Set([
  '-c', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix',
]);

const MUTATING_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const RM_SHORT_INTERACTIVE_CLUSTER_RE = /^-[a-zA-Z]*[iI][a-zA-Z]*$/;
const RM_STRIP_I_RE = /[iI]/g;

/**
 * [INTENT]: Resolve effective git working directory (honoring top-level `-C <dir>`) and locate the git subcommand
 * before `gitInterceptor` strips `-C`, preventing false matches on arguments like `git remote add`.
 */
function isPosixOrTildePath(p: string): boolean {
  return p.startsWith('/') || p === '~' || p.startsWith('~/');
}

function resolveMutatingGitDir(next: string, currentCwd: string): string {
  const isPosixBase = isPosixOrTildePath(currentCwd);
  let normalized = next;
  if (MUTATING_MNT_PREFIX_RE.test(next) && process.platform === 'win32') {
    normalized = convertToWindowsPath(next);
  } else if (isPosixBase && path.win32.isAbsolute(next)) {
    normalized = convertToWslPath(next);
  }
  if (normalized.startsWith('/') || normalized === '~' || normalized.startsWith('~/') || path.win32.isAbsolute(normalized)) {
    return normalized;
  }
  if (isPosixBase) {
    return currentCwd.startsWith('~') ? path.posix.join(currentCwd, normalized) : path.posix.resolve(currentCwd, normalized);
  }
  return path.isAbsolute(normalized) ? normalized : path.resolve(currentCwd, normalized);
}

function parseGitCwd(ctx: ExecutionContext, subcmdIndex: number): string {
  const rawPayloadCwd = ctx.payload.cwd;
  const convertedPayloadCwd = rawPayloadCwd !== undefined && rawPayloadCwd.length > 0 && MUTATING_MNT_PREFIX_RE.test(rawPayloadCwd) && process.platform === 'win32'
    ? convertToWindowsPath(rawPayloadCwd)
    : rawPayloadCwd;
  let gitCwd =
    convertedPayloadCwd !== undefined && convertedPayloadCwd.length > 0
      ? (isPosixOrTildePath(convertedPayloadCwd) ? convertedPayloadCwd : path.resolve(convertedPayloadCwd))
      : ctx.cwd !== undefined && ctx.cwd.length > 0
        ? (isPosixOrTildePath(ctx.cwd) ? ctx.cwd : path.resolve(ctx.cwd))
        : process.cwd();
  for (let i = 0; i < subcmdIndex; i++) {
    const a = ctx.args[i];
    if (a === undefined) break;
    if (a === '-C') {
      const next = ctx.args[i + 1];
      if (next !== undefined && next.length > 0) gitCwd = resolveMutatingGitDir(next, gitCwd);
      i += 1;
    } else if (a.startsWith('-C') && a.length > 2) {
      gitCwd = resolveMutatingGitDir(a.slice(2), gitCwd);
    } else if (GIT_TOP_VALUE_FLAGS.has(a)) {
      i += 1;
    }
  }
  return gitCwd;
}

function findMutatingGitSubcommand(args: readonly string[]): { subcmdIndex: number; subcmd: string | undefined } {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') {
      return i + 1 < args.length
        ? { subcmdIndex: i + 1, subcmd: args[i + 1] }
        : { subcmdIndex: i, subcmd: undefined };
    }
    if (a === '-C' || GIT_TOP_VALUE_FLAGS.has(a)) {
      i += 2;
    } else if (a.startsWith('-')) {
      i += 1;
    } else {
      break;
    }
  }
  return { subcmdIndex: i, subcmd: args[i] };
}

const SUDO_VALUE_FLAGS = new Set([
  '-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
  '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir',
  '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-a', '--auth-type',
]);
const SUDO_SHORT_VALUE_CHARS = new Set(['u', 'g', 'h', 'p', 'r', 't', 'C', 'D', 'T', 'U', 'R', 'a']);

function hasSudoNonInteractiveFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-n' || a === '--non-interactive') return true;
    if (!a.startsWith('-')) break;
    if (SUDO_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (!a.startsWith('--')) {
      let takesNext = false;
      for (let c = 1; c < a.length; c++) {
        const ch = a[c] ?? '';
        if (ch === 'n') return true;
        if (SUDO_SHORT_VALUE_CHARS.has(ch)) {
          takesNext = c === a.length - 1;
          break;
        }
      }
      if (takesNext) i += 1;
    }
  }
  return false;
}

const WIN_PING_T_RE = /^[-/]t$/i;
const UNIX_PING_C_RE = /^-c\d+$/;
const RM_FORCE_SHORT_RE = /^-([a-zA-Z]*f[a-zA-Z]*)$/;

const MAX_DOT_GIT_FILE_BYTES = 4096;

function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

function isValidGitDir(dirPath: string, dirConfirmed = false): boolean {
  if (!dirConfirmed) {
    const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  }
  return isRegularNonSymlinkFile(path.join(dirPath, 'HEAD'));
}

function isPathChainNoSymlinks(leafDir: string, rootDir: string): boolean {
  const isWin = process.platform === 'win32';
  const normRoot = isWin ? rootDir.toLowerCase() : rootDir;
  let cur = path.resolve(leafDir);
  while (isPathContained(cur, rootDir)) {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
    if ((isWin ? cur.toLowerCase() : cur) === normRoot) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export function resolveGitIndexLockPath(lockRoot: string, preStat?: fs.Stats): string | null {
  const dotGitPath = path.join(lockRoot, '.git');
  const dotGitStat = preStat ?? fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (dotGitStat === undefined || dotGitStat.isSymbolicLink()) return null;
  if (dotGitStat.isDirectory()) {
    return isValidGitDir(dotGitPath, true) ? path.join(dotGitPath, 'index.lock') : null;
  }
  if (dotGitStat.isFile() && dotGitStat.size <= MAX_DOT_GIT_FILE_BYTES) {
    try {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const match = /^gitdir:[ \t]*([^\r\n]+)$/im.exec(content);
      const rawDir = match?.[1]?.trim();
      if (rawDir !== undefined && rawDir.length > 0) {
        const resolvedLockRoot = path.resolve(lockRoot);
        const resolvedGitDir = path.resolve(resolvedLockRoot, rawDir);
        const realLockRoot = fs.realpathSync.native(resolvedLockRoot);
        const realGitDir = fs.realpathSync.native(resolvedGitDir);
        if (!isPathContained(realGitDir, realLockRoot) || !isPathChainNoSymlinks(resolvedGitDir, resolvedLockRoot)) {
          return null;
        }
        return isValidGitDir(realGitDir) ? path.join(realGitDir, 'index.lock') : null;
      }
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'EISDIR') {
        console.error(`⚠️ .git pointer read warning (${dotGitPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }
  return null;
}

function cleanupStaleGitIndexLock(lockRoot: string): void {
  const dotGitPath = path.join(lockRoot, '.git');
  const candidate = path.join(dotGitPath, 'index.lock');
  let lockPath: string | null;
  let lockStats: fs.Stats | undefined;
  try {
    lockStats = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (lockStats === undefined) return;
    if (lockStats.isSymbolicLink() || !lockStats.isFile()) return;
    if (Date.now() - lockStats.mtimeMs <= STALE_INDEX_LOCK_MS) return;
    const dotGitStat = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGitStat === undefined || dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) return;
    if (!isValidGitDir(dotGitPath, true)) return;
    lockPath = candidate;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOTDIR') {
      if (code !== 'ENOENT') {
        console.error(`⚠️ Git index.lock stat warning (${candidate}): ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    const dotGitStat = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (dotGitStat === undefined || dotGitStat.isSymbolicLink() || dotGitStat.isDirectory()) return;
    lockPath = resolveGitIndexLockPath(lockRoot, dotGitStat);
    if (lockPath === null) return;
    lockStats = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lockStats === undefined || lockStats.isSymbolicLink() || !lockStats.isFile()) return;
  }
  const ageMs = Date.now() - lockStats.mtimeMs;
  if (ageMs <= STALE_INDEX_LOCK_MS) return;
  try {
    fs.unlinkSync(lockPath);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected stale '.git/index.lock' (age: ${Math.round(ageMs / 1000)}s). Removing lock to prevent exit 128... (Frictionless Recovery)\x1b[0m`);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT') {
      console.error(`⚠️ Stale git index.lock removal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const READ_ONLY_GIT_SUBCMDS: ReadonlySet<string> = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'cat-file', 'describe',
  'shortlog', 'blame', 'grep', 'version', '--version', 'help', 'for-each-ref',
  'name-rev', 'merge-base', 'rev-list',
]);

function healGitMutatingCommand(ctx: ExecutionContext, matchedArgs: readonly string[]): void {
  const { subcmdIndex, subcmd } = findMutatingGitSubcommand(ctx.args);
  if (subcmd === undefined || READ_ONLY_GIT_SUBCMDS.has(subcmd)) return;
  const gitCwd = parseGitCwd(ctx, subcmdIndex);
  const isNonHostPosixCwd = process.platform === 'win32'
    && ((gitCwd.startsWith('/') && !MUTATING_MNT_PREFIX_RE.test(gitCwd)) || gitCwd.startsWith('~'));
  const hasLocalGitCwd = !isNonHostPosixCwd && fs.statSync(gitCwd, { throwIfNoEntry: false })?.isDirectory() === true;
  let preResolvedRepoRoot: string | undefined;
  if (hasLocalGitCwd) {
    const lockRoot = findGitRepoRoot(gitCwd);
    preResolvedRepoRoot = lockRoot;
    cleanupStaleGitIndexLock(lockRoot);
  }
  if (subcmd === 'rm' && ctx.payload.target !== 'wsl2') healGitRmStagedDeletions(ctx, gitCwd, subcmdIndex);
  else if (subcmd === 'add' || subcmd === 'stage') {
    const preLen = ctx.args.length;
    const preOverrides = ctx.payload.target !== 'wsl2' || hasLocalGitCwd
      ? extractGitDirWorkTreeFlags(ctx.args.slice(0, subcmdIndex), ctx.payload.env, gitCwd)
      : undefined;
    const prePathspecs = collectGitPathspecs(ctx.args.slice(subcmdIndex + 1));
    const lstatCache = new Map<string, fs.Stats | null>();
    const rewritten = ctx.payload.target !== 'wsl2'
      ? healGitAddStagedDeletions(ctx, gitCwd, subcmdIndex, preOverrides?.flags, prePathspecs, lstatCache)
      : false;
    if (!rewritten && (ctx.payload.target !== 'wsl2' || hasLocalGitCwd)) {
      healGitAddForceFlag(ctx, gitCwd, subcmdIndex, preResolvedRepoRoot, preOverrides, ctx.args.length === preLen ? prePathspecs : undefined, lstatCache);
    } else if (!rewritten) validateNonHostWslAddPaths(gitCwd, ctx.args.slice(subcmdIndex + 1));
  }
  if (subcmd !== 'branch' || ctx.payload.target === 'wsl2' || !hasLocalGitCwd) return;
  const ddIdx = matchedArgs.indexOf('--', subcmdIndex + 1);
  const bFlags = ddIdx === -1 ? matchedArgs.slice(subcmdIndex + 1) : matchedArgs.slice(subcmdIndex + 1, ddIdx);
  const isReadBranchRemote =
    (bFlags.includes('-r') || bFlags.includes('--remotes'))
    && !bFlags.some(a => a === '-d' || a === '-D' || a === '--delete' || a === '-h' || a === '--help');
  if (!isReadBranchRemote) return;
  try {
    execFileSync('git', ['fetch', '-p'], {
      cwd: gitCwd, stdio: 'ignore', timeout: 60000, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_SSH_COMMAND: process.env['GIT_SSH_COMMAND'] ?? 'ssh -o BatchMode=yes' },
    });
    console.error(`\n   💡 AGENT HINT: 'git branch -r' may return stale deleted branches.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Synchronously running 'git fetch -p' to prune the cache before executing branch listing.\x1b[0m`);
  } catch (err) {
    console.error(`   ⚠️ git fetch -p failed before 'git branch -r': ${err instanceof Error ? err.message : String(err)}`);
  }
}

const SSH_OPT_VALUE_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w']);

function inspectSshClusterOption(arg: string, next: string | undefined, optionRe: RegExp): { matched: boolean; consumesNext: boolean } {
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'o') {
      const val = j < arg.length - 1 ? arg.slice(j + 1) : next;
      return { matched: val !== undefined && optionRe.test(val), consumesNext: j === arg.length - 1 };
    }
    if (SSH_OPT_VALUE_FLAGS.has(`-${ch}`)) {
      return { matched: false, consumesNext: j === arg.length - 1 };
    }
  }
  return { matched: false, consumesNext: false };
}

function hasSshOption(args: readonly string[], optionRe: RegExp): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) break;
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
    if (SSH_OPT_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith('--') && a.length > 2) {
      const cluster = inspectSshClusterOption(a, args[i + 1], optionRe);
      if (cluster.matched) return true;
      if (cluster.consumesNext) i++;
    }
  }
  return false;
}

const SSH_STRICT_HOST_KEY_RE = /^\s*StrictHostKeyChecking(?:=|\s+)/i;
const SSH_BATCH_MODE_YES_RE = /^\s*BatchMode(?:=|\s+)yes\b/i;

function healRmCommand(ctx: ExecutionContext): void {
  const ddIdx = ctx.args.indexOf('--');
  const endIdx = ddIdx === -1 ? ctx.args.length : ddIdx;
  let strippedInteractive = false;
  for (let i = endIdx - 1; i >= 0; i--) {
    const a = ctx.args[i];
    if (a === undefined) continue;
    if (a === '-i' || a === '-I' || a === '--interactive' || a.startsWith('--interactive=')) {
      ctx.args.splice(i, 1);
      strippedInteractive = true;
    } else if (!a.startsWith('--') && RM_SHORT_INTERACTIVE_CLUSTER_RE.test(a)) {
      const rest = a.replace(RM_STRIP_I_RE, '');
      if (rest === '-') ctx.args.splice(i, 1);
      else ctx.args[i] = rest;
      strippedInteractive = true;
    }
  }
  const nextDdIdx = ctx.args.indexOf('--');
  const flagsSlice = nextDdIdx === -1 ? ctx.args : ctx.args.slice(0, nextDdIdx);
  const hasForce = flagsSlice.some(a => a === '-f' || a === '--force' || RM_FORCE_SHORT_RE.test(a));
  if (!hasForce || strippedInteractive) {
    if (!hasForce) ctx.args.unshift('-f');
    syncGitPayloadArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically enforcing '-f' (non-interactive) on rm command to prevent interactive prompts and missing file errors.... (Frictionless Recovery)`);
  }
}

function healSshCommand(ctx: ExecutionContext, cmdBasename: string, args: readonly string[]): void {
  let mutated = false;
  if (!hasSshOption(args, SSH_STRICT_HOST_KEY_RE)) {
    ctx.args.unshift('-o', 'StrictHostKeyChecking=accept-new');
    mutated = true;
  }
  if (!hasSshOption(args, SSH_BATCH_MODE_YES_RE)) {
    ctx.args.unshift('-o', 'BatchMode=yes');
    syncGitPayloadArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '-o BatchMode=yes' into ${cmdBasename} command to prevent password prompt hanging.... (Frictionless Recovery)`);
    return;
  }
  if (mutated) syncGitPayloadArgs(ctx);
}

function healPingCommand(ctx: ExecutionContext, cmd: string, args: readonly string[]): void {
  if ((process.platform === 'win32' && ctx.payload.target !== 'wsl2') || cmd === 'ping.exe') {
    if (!args.some(a => WIN_PING_T_RE.test(a))) return;
    for (let i = ctx.args.length - 1; i >= 0; i--) {
      if (WIN_PING_T_RE.test(ctx.args[i] ?? '')) ctx.args.splice(i, 1);
    }
    syncGitPayloadArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'ping -t' runs indefinitely. Stripped '-t' (Frictionless Recovery). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
    return;
  }
  if (!args.some(a => a === '-c' || UNIX_PING_C_RE.test(a))) {
    ctx.args.unshift('-c', '4');
    syncGitPayloadArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'ping' on Unix runs indefinitely without '-c'. Injecting '-c 4'.... (Frictionless Recovery)`);
  }
}

function healJournalctlCommand(ctx: ExecutionContext, cmdBasename: string, args: readonly string[]): void {
  if (hasJournalctlFollowFlag(args)) return;
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'journalctl' requires Linux systemd. Switching execution target to WSL2... (Frictionless Recovery)\x1b[0m`);
  }
  if (!args.includes('--no-pager')) {
    ctx.args.unshift('--no-pager');
    syncGitPayloadArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '--no-pager' into ${cmdBasename} command to prevent pager hanging... (Frictionless Recovery)\x1b[0m`);
  }
}

export function runMutatingInterceptors(
  ctx: ExecutionContext,
  derived: { cmd: string; cmdBasename: string; args: string[] }
): void {
  const { cmd, cmdBasename, args } = derived;
  switch (cmd) {
    case 'ssh':
    case 'ssh.exe':
    case 'scp':
    case 'scp.exe':
    case 'sftp':
    case 'sftp.exe':
      healSshCommand(ctx, cmdBasename, args);
      return;
    case 'ping':
    case 'ping.exe':
      healPingCommand(ctx, cmd, args);
      return;
    case 'rm':
    case 'rm.exe':
      healRmCommand(ctx);
      return;
    case 'sudo':
    case 'sudo.exe':
      if ((process.platform !== 'win32' || ctx.payload.target === 'wsl2') && !hasSudoNonInteractiveFlag(args)) {
        ctx.args.unshift('-n');
        syncGitPayloadArgs(ctx);
        console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '-n' (non-interactive) into sudo command to prevent password prompt hanging.... (Frictionless Recovery)`);
      }
      return;
    case 'journalctl':
    case 'journalctl.exe':
      healJournalctlCommand(ctx, cmdBasename, args);
      return;
    case 'git':
    case 'git.exe':
      healGitMutatingCommand(ctx, args);
      return;
    case 'jq':
    case 'jq.exe':
      sanitizeJqInvocation(ctx, args);
      return;
    default:
      return;
  }
}
