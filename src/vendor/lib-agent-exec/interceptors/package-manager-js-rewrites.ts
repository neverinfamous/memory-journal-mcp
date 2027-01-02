// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { PM_RUNNER_DIR_FLAGS, PM_SHORT_BOOL_CHARS, getPmShortValueChars, normalizeToolBasename } from '../argv/tool-specs.js';
import { WSL_MNT_DRIVE_RE, convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { lookupCachedPackageScript } from '../command-env-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { hasPreDashArg } from './package-manager-system-flags.js';
import { type ExecutionContext } from './types.js';
import { isPmArgConsumingNext, scanPkgPositionals } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const LOCKFILE_DIR_FLAGS = PM_RUNNER_DIR_FLAGS;
const LOCKFILE_DIR_EQ_RE = /^(?:--dir|--cwd|--prefix|-C)=(.+)$/;
const INTERACTIVE_STRIP_SUBCMDS = new Set([
  'update', 'up', 'upgrade', 'outdated', 'init',
  'add', 'install', 'i', 'remove', 'rm', 'uninstall',
]);
const STOP_STRIP_TOKENS = new Set(['--', 'exec', 'dlx', 'x', 'run']);

function resolveTargetProjectDir(baseDir: string, nextDir: string): string {
  const isPosixBase = baseDir.startsWith('/') || baseDir === '~' || baseDir.startsWith('~/');
  const normalizedNext = isPosixBase && path.win32.isAbsolute(nextDir)
    ? convertToWslPath(nextDir)
    : nextDir;
  if (normalizedNext === '~' || normalizedNext.startsWith('~/') || normalizedNext.startsWith('/')) return normalizedNext;
  const posixNext = normalizedNext.replace(/\\/g, '/');
  if (baseDir === '~' || baseDir.startsWith('~/')) {
    const joined = path.posix.join(baseDir, posixNext);
    // [INVARIANT]: Preserve the '~' anchor when '..' climbs above home so host fs checks never probe relative to proxy cwd.
    if (joined === '~' || joined.startsWith('~/')) return joined;
    return joined === '.' ? '~/..' : `~/../${joined}`;
  }
  if (baseDir.startsWith('/')) return path.posix.resolve(baseDir, posixNext);
  return path.resolve(baseDir, normalizedNext);
}

// [INVARIANT]: Keyed by ctx.payload object identity; shallow-cloning ctx.payload instead of mutating in place breaks downstream wrapper unwrapping.
export const pmExecRewrittenToBunPayloads = new WeakSet<object>();

export function resolvePackageProjectDir(args: readonly string[], defaultDir: string, cmdOrBase = 'pnpm'): string {
  const pmBase = normalizeToolBasename(cmdOrBase);
  const shortChars = getPmShortValueChars(pmBase);
  let resolvedDir = defaultDir;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) break;
    if (a.includes('=')) {
      const eqMatch = a.match(LOCKFILE_DIR_EQ_RE);
      if (eqMatch?.[1] !== undefined) {
        resolvedDir = resolveTargetProjectDir(resolvedDir, eqMatch[1]);
      }
      continue;
    }
    if (a.startsWith('-C') && a.length > 2) {
      resolvedDir = resolveTargetProjectDir(resolvedDir, a.slice(2));
      continue;
    }
    if (LOCKFILE_DIR_FLAGS.has(a) && i + 1 < args.length) {
      const nextVal = args[i + 1];
      i++;
      if (nextVal !== undefined && nextVal.length > 0) {
        resolvedDir = resolveTargetProjectDir(resolvedDir, nextVal);
      }
      continue;
    }
    const cluster = !a.startsWith('--') ? parseShortOptionCluster(a, shortChars, PM_SHORT_BOOL_CHARS) : null;
    if (cluster !== null && cluster.terminalChar === 'C') {
      const nextDir = cluster.attachedValue ?? (i + 1 < args.length ? args[++i] : undefined);
      if (nextDir !== undefined && nextDir.length > 0) resolvedDir = resolveTargetProjectDir(resolvedDir, nextDir);
      continue;
    }
    if (isPmArgConsumingNext(pmBase, a, { allowShortCall: true, excludeDirFlags: true, allowBareC: true })) {
      i++;
      continue;
    }
  }
  return resolvedDir;
}

function rewriteClusteredCFlag(args: string[], i: number, shortChars: ReadonlySet<string>): number {
  const a = args[i];
  if (a === undefined || !a.startsWith('-') || a.startsWith('--') || a.length <= 2) return 0;
  const cluster = parseShortOptionCluster(a, shortChars, PM_SHORT_BOOL_CHARS);
  if (cluster === null || cluster.terminalChar !== 'C') return 0;
  const cwdTok = cluster.attachedValue !== undefined ? `--cwd=${cluster.attachedValue}` : '--cwd';
  if (cluster.prefixFlags.length === 0) { args[i] = cwdTok; return 0; }
  args.splice(i, 1, `-${cluster.prefixFlags.join('')}`, cwdTok);
  return 1;
}

function translateToBunArgs(
  args: string[],
  subCmd: string | undefined,
  firstPosIdx: number,
  isNpm: boolean,
  isYarn: boolean,
): { posMutated: boolean; firstPosIdx: number } {
  const shortChars = getPmShortValueChars(isNpm ? 'npm' : isYarn ? 'yarn' : 'pnpm');
  let flagScanLimit = firstPosIdx === -1 ? args.length : firstPosIdx;
  let posIdx = firstPosIdx;
  for (let i = 0; i < flagScanLimit; i++) {
    const a = args[i];
    if (a === '--dir' || a === '--prefix' || a === '-C') args[i] = '--cwd';
    else if (a?.startsWith('--dir=')) args[i] = `--cwd=${a.slice('--dir='.length)}`;
    else if (a?.startsWith('--prefix=')) args[i] = `--cwd=${a.slice('--prefix='.length)}`;
    else if (a?.startsWith('-C=')) args[i] = `--cwd=${a.slice('-C='.length)}`;
    else if (a !== undefined && a.startsWith('-C') && a.length > 2) args[i] = `--cwd=${a.slice(2)}`;
    else {
      const added = rewriteClusteredCFlag(args, i, shortChars);
      i += added;
      flagScanLimit += added;
      if (posIdx !== -1) posIdx += added;
    }
  }
  let posMutated = false;
  if (subCmd === 'dlx' && posIdx !== -1) { args[posIdx] = 'x'; posMutated = true; }
  else if (subCmd === 'exec' && posIdx !== -1) { args[posIdx] = 'run'; posMutated = true; }
  // [INVARIANT]: `<pm> test` runs `scripts.test`; bare `bun test` would invoke Bun's built-in runner and drop the script's flags/runner.
  else if (subCmd === 'test' && posIdx !== -1) { args.splice(posIdx, 1, 'run', 'test'); posMutated = true; }
  if (isNpm && subCmd === 'uninstall' && posIdx !== -1) { args[posIdx] = 'remove'; posMutated = true; }
  if (isNpm && subCmd === 'ci' && posIdx !== -1) {
    args[posIdx] = 'install';
    posMutated = true;
    const ddIdx = args.indexOf('--');
    const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
    if (!preDd.includes('--frozen-lockfile')) {
      if (ddIdx !== -1) args.splice(ddIdx, 0, '--frozen-lockfile');
      else args.push('--frozen-lockfile');
    }
  }
  if (isYarn && !subCmd && args.length === 0) { args.push('install'); posMutated = true; }
  return { posMutated, firstPosIdx: posIdx };
}

function platformPmBinary(base: 'pnpm' | 'bun', target: ExecutionContext['payload']['target']): string {
  if (process.platform === 'win32' && target !== 'wsl2') {
    return base === 'bun' ? 'bun.exe' : 'pnpm';
  }
  return base;
}

function normalizeCwdFlagForPnpm(args: string[], firstPosIdx: number): void {
  const scanLimit = firstPosIdx === -1 ? args.length : firstPosIdx;
  for (let i = 0; i < scanLimit; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--cwd') args[i] = '--dir';
    else if (a.startsWith('--cwd=')) args[i] = `--dir=${a.slice('--cwd='.length)}`;
  }
}

const PNPM_COMPAT_SUBCMD_SET: ReadonlySet<string> = new Set(['run', 'test', 'start']);
const YARN_ADD_RM_SET: ReadonlySet<string> = new Set(['add', 'remove']);
const PNPM_BOOTSTRAP_SPEC_RE = /^pnpm@\d+\.\d+\.\d+$/;

/**
 * [INTENT]: Keep `npm install|i|add -g pnpm@<exact.semver>` on npm across both pnpm and bun rewrite branches.
 * [INVARIANT]: pnpm's post-install native binary link only runs under npm; rewriting to pnpm/bun breaks Windows installs.
 */
function isPnpmBootstrapInstall(args: readonly string[], nonFlagArgs: readonly string[]): boolean {
  const sub = nonFlagArgs[0];
  return (
    (sub === 'install' || sub === 'i' || sub === 'add') &&
    nonFlagArgs.length === 2 &&
    PNPM_BOOTSTRAP_SPEC_RE.test(nonFlagArgs[1] ?? '') &&
    args.some((a) => a === '-g' || a === '--global')
  );
}

const NPM_WORKSPACE_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(['C', 'w']);

function hasNpmWorkspaceFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-w' || a === '--workspace' || a.startsWith('--workspace=') || a === '-ws' || a === '--workspaces') return true;
    if (a.startsWith('-') && !a.startsWith('--') && a.length > 1) {
      const parsed = parseShortOptionCluster(a, NPM_WORKSPACE_SHORT_VALUE_FLAGS);
      if (parsed !== null && (parsed.prefixFlags.includes('w') || parsed.terminalChar === 'w')) return true;
    }
    if (isPmArgConsumingNext('npm', a)) i++;
  }
  return false;
}

const DIR_FLAG_NAMES: ReadonlySet<string> = new Set(['--prefix', '--dir', '--cwd', '-C']);

/** [INTENT]: True when a project-dir flag follows the subcommand (`npm run build --prefix sub`); rewrites only translate the pre-subcommand position, so these must stay on the original PM. */
function hasTrailingDirFlag(args: readonly string[], firstPosIdx: number): boolean {
  if (firstPosIdx === -1) return false;
  for (let i = firstPosIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (DIR_FLAG_NAMES.has(a) || a.startsWith('--prefix=') || a.startsWith('--dir=') || a.startsWith('--cwd=') || (a.startsWith('-C') && a.length > 2 && !a.startsWith('--'))) return true;
  }
  return false;
}

function applyNpmOrYarnToPnpm(
  args: string[],
  nonFlagArgs: readonly string[],
  firstPosIdx: number,
  isNpm: boolean,
  isYarn: boolean,
): boolean {
  const subCmd = nonFlagArgs[0];
  let converted = false;
  if (hasTrailingDirFlag(args, firstPosIdx)) return false;
  if (isNpm && (isPnpmBootstrapInstall(args, nonFlagArgs) || hasNpmWorkspaceFlag(args))) return false;
  if (isNpm) {
    if (subCmd === 'install' && nonFlagArgs.length === 1) converted = true;
    else if (subCmd === 'install' && nonFlagArgs.length > 1 && firstPosIdx !== -1) { args[firstPosIdx] = 'add'; converted = true; }
    else if (subCmd === 'uninstall' && nonFlagArgs.length > 1 && firstPosIdx !== -1) { args[firstPosIdx] = 'remove'; converted = true; }
    else if (subCmd !== undefined && PNPM_COMPAT_SUBCMD_SET.has(subCmd)) converted = true;
    else if (subCmd === 'ci' && firstPosIdx !== -1) {
      args[firstPosIdx] = 'install';
      const ddIdx = args.indexOf('--');
      const end = ddIdx === -1 ? args.length : ddIdx;
      if (!hasPreDashArg(args, end, '--frozen-lockfile')) args.splice(end, 0, '--frozen-lockfile');
      converted = true;
    }
  } else if (isYarn) {
    if (!subCmd && args.length === 0) { args.push('install'); converted = true; }
    else if (subCmd !== undefined && YARN_ADD_RM_SET.has(subCmd) && nonFlagArgs.length > 1) converted = true;
  }
  if (converted) normalizeCwdFlagForPnpm(args, firstPosIdx);
  return converted;
}

const INTERACTIVE_SHORT_I_RE = /^-[a-hj-zA-Z]*i[a-zA-Z]*$/;

function toHostFsPath(p: string): string {
  return process.platform === 'win32' && WSL_MNT_DRIVE_RE.test(p) ? convertToWindowsPath(p) : p;
}

const BUN_LOCK_CACHE_TTL_MS = 2000;
const MAX_BUN_LOCK_CACHE_SIZE = 64;
const BUN_LOCK_CACHE = new Map<string, { value: boolean; ts: number }>();

function isBunLockProject(hostEffectiveDir: string): boolean {
  if (process.platform === 'win32' && ((hostEffectiveDir.startsWith('/') && !WSL_MNT_DRIVE_RE.test(hostEffectiveDir)) || hostEffectiveDir === '~' || hostEffectiveDir.startsWith('~/'))) return false;
  if (hasUnsafeWin32PathSyntax(hostEffectiveDir)) return false;
  const bypassCache = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const cacheKey = process.platform === 'win32' ? hostEffectiveDir.toLowerCase() : hostEffectiveDir;
  if (!bypassCache) {
    const hit = BUN_LOCK_CACHE.get(cacheKey);
    if (hit !== undefined && Date.now() - hit.ts < BUN_LOCK_CACHE_TTL_MS) return hit.value;
  }
  // [INVARIANT]: Detect both modern text lockfile ('bun.lock') and legacy binary lockfile ('bun.lockb').
  const value = fs.existsSync(path.join(hostEffectiveDir, 'bun.lock')) || fs.existsSync(path.join(hostEffectiveDir, 'bun.lockb'));
  if (!bypassCache) {
    if (BUN_LOCK_CACHE.size >= MAX_BUN_LOCK_CACHE_SIZE) BUN_LOCK_CACHE.clear();
    BUN_LOCK_CACHE.set(cacheKey, { value, ts: Date.now() });
  }
  return value;
}

const BUN_UNSUPPORTED_PM_SUBCMDS: ReadonlySet<string> = new Set([
  'config', 'store', 'env', 'setup', 'server', 'doctor', 'root', 'prefix',
  'licenses', 'whoami', 'login', 'logout', 'token', 'access', 'owner', 'team',
  'ping', 'search', 'view', 'info', 'help',
]);
const BUN_REWRITE_KNOWN_SUBCMDS: ReadonlySet<string> = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'ci', 'run', 'test', 'start',
  'exec', 'x', 'dlx', 'update', 'up', 'upgrade', 'outdated', 'audit', 'link', 'unlink',
  'build', 'publish', 'pack', 'pm', 'patch', 'create', 'init', 'dedupe', 'why', 'list', 'ls',
]);

function shouldRewritePmToBun(subCmd: string | undefined, isYarn: boolean, argsLen: number, hostEffectiveDir: string): boolean {
  if (subCmd === undefined) return isYarn && argsLen === 0;
  const low = subCmd.toLowerCase();
  if (BUN_UNSUPPORTED_PM_SUBCMDS.has(low)) return false;
  if (BUN_REWRITE_KNOWN_SUBCMDS.has(low)) return true;
  return lookupCachedPackageScript(hostEffectiveDir, subCmd).length > 0;
}

const PNPM_SHELL_MODE_REWRITE_FLAGS: ReadonlySet<string> = new Set(['-c', '-s', '--shell-mode', '--shell-mode=true']);

// [INTENT]: Keep pnpm shell-mode invocations off the bun rewrite path so replTuiInterceptor inspects the shell body; -c/-s only trigger after exec/dlx.
function hasPnpmShellModeArg(args: readonly string[], firstPosIdx: number, subCmd: string | undefined): boolean {
  const preLimit = firstPosIdx === -1 ? args.length : firstPosIdx;
  for (let i = 0; i < preLimit; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (isPmArgConsumingNext('pnpm', a, { allowShortCall: false, allowBareC: false })) { i++; continue; }
    if (a === '--shell-mode' || a === '--shell-mode=true') return true;
  }
  const subLow = subCmd?.toLowerCase();
  if (firstPosIdx === -1 || (subLow !== 'exec' && subLow !== 'dlx')) return false;
  for (let i = firstPosIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (isPmArgConsumingNext('pnpm', a, { allowShortCall: false, allowBareC: false })) { i++; continue; }
    if (PNPM_SHELL_MODE_REWRITE_FLAGS.has(a)) return true;
    if (!a.startsWith('-')) return false;
  }
  return false;
}

// [SIDE-EFFECT]: Mutates args, ctx.cmdBasename, and ctx.payload.command/args in place; records ctx.payload in pmExecRewrittenToBunPayloads and logs healing banners to stderr.
export function rewriteJsPackageManager(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  projectDir: string,
  preResolvedHostDir?: string,
  preNonFlagArgs?: readonly string[],
  preFirstPosIdx?: number,
): { cmdBasename: string; isYarn: boolean; isPnpm: boolean; hostEffectiveDir: string; nonFlagArgs: readonly string[]; firstPosIdx: number; argsMutated: boolean } {
  const hostEffectiveDir = preResolvedHostDir ?? toHostFsPath(resolvePackageProjectDir(args, projectDir, cmdBasename));
  const isNpm = cmdBasename.startsWith('npm');
  const isYarn = cmdBasename.startsWith('yarn');
  const isPnpm = cmdBasename.startsWith('pnpm');
  if (!isNpm && !isYarn && !isPnpm) {
    return {
      cmdBasename,
      isYarn: false,
      isPnpm: false,
      hostEffectiveDir,
      nonFlagArgs: preNonFlagArgs ?? [],
      firstPosIdx: preFirstPosIdx ?? -1,
      argsMutated: false,
    };
  }
  const isBunProject = isBunLockProject(hostEffectiveDir);

  let nextCmd = cmdBasename;
  const scanned = (preNonFlagArgs !== undefined && preFirstPosIdx !== undefined)
    ? { nonFlagArgs: preNonFlagArgs, firstPosIdx: preFirstPosIdx }
    : scanPkgPositionals(args, false, cmdBasename);
  const { nonFlagArgs, firstPosIdx } = scanned;
  const subCmd = nonFlagArgs[0];

  let argsMutated = false;
  let effectiveFirstPosIdx = firstPosIdx;
  if (!isBunProject && (isNpm || isYarn)) {
    if (applyNpmOrYarnToPnpm(args, nonFlagArgs, firstPosIdx, isNpm, isYarn)) {
      argsMutated = true;
      nextCmd = platformPmBinary('pnpm', ctx.payload.target);
      ctx.cmdBasename = nextCmd;
      if ('command' in ctx.payload) {
        ctx.payload.command = nextCmd;
        ctx.payload.args = args;
      }
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting '${sanitizeBannerToken(`${cmdBasename} ${subCmd ?? ''}`.trim())}' to pnpm... (Frictionless Recovery)${ANSI_RESET}`);
    }
  } else if (
    isBunProject
    && (isNpm || isYarn || isPnpm)
    && !(isNpm && (isPnpmBootstrapInstall(args, nonFlagArgs) || hasNpmWorkspaceFlag(args)))
    && !hasTrailingDirFlag(args, firstPosIdx)
    && !(isPnpm && hasPnpmShellModeArg(args, firstPosIdx, subCmd))
    && shouldRewritePmToBun(subCmd, isYarn, args.length, hostEffectiveDir)
  ) {
    const translated = translateToBunArgs(args, subCmd, firstPosIdx, isNpm, isYarn);
    argsMutated = translated.posMutated;
    effectiveFirstPosIdx = translated.firstPosIdx;
    if (subCmd === 'exec' || subCmd === 'x' || subCmd === 'dlx') {
      pmExecRewrittenToBunPayloads.add(ctx.payload);
    }
    nextCmd = platformPmBinary('bun', ctx.payload.target);
    ctx.cmdBasename = nextCmd;
    if ('command' in ctx.payload) {
      ctx.payload.command = nextCmd;
      ctx.payload.args = args;
    }
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Bun project detected. Transparently rewriting '${sanitizeBannerToken(`${cmdBasename} ${subCmd ?? ''}`.trim())}' to bun... (Frictionless Recovery)${ANSI_RESET}`);
  }

  return { cmdBasename: nextCmd, isYarn, isPnpm, hostEffectiveDir, nonFlagArgs, firstPosIdx: effectiveFirstPosIdx, argsMutated };
}

const PKG_SHORT_VALUE_CHARS = new Set(['C', 'F', 'c']);

function stripInteractiveArg(arg: string, isYarnOrPnpm: boolean): string | null {
  if (arg === '--interactive') return null;
  if (arg.startsWith('--interactive=')) {
    const lowVal = arg.slice('--interactive='.length).toLowerCase();
    return lowVal !== 'false' && lowVal !== '0' ? null : arg;
  }
  if (!isYarnOrPnpm || arg.startsWith('--') || !arg.startsWith('-')) return arg;
  if (arg === '-i') return null;
  if (!INTERACTIVE_SHORT_I_RE.test(arg)) return arg;
  let kept = '';
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (PKG_SHORT_VALUE_CHARS.has(ch)) {
      kept += arg.slice(i);
      break;
    }
    if (ch !== 'i') kept += ch;
  }
  return kept.length > 0 ? `-${kept}` : null;
}

// [SIDE-EFFECT]: Mutates args (and ctx.payload.args when ctx is a command payload) in place and emits a stderr healing banner.
export function stripScopedInteractiveFlags(
  args: string[],
  cmdBasename: string,
  isYarnOrPnpm: boolean,
  ctx?: ExecutionContext,
  preNonFlagArgs?: readonly string[],
): void {
  const nonFlagArgs = preNonFlagArgs ?? scanPkgPositionals(args, false, cmdBasename).nonFlagArgs;
  const subCmd = nonFlagArgs[0]?.toLowerCase() ?? '';
  if (!INTERACTIVE_STRIP_SUBCMDS.has(subCmd)) return;

  const pmBase = normalizeToolBasename(cmdBasename);
  let stopIdx = args.length;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i] ?? '';
    if (raw === '--') {
      stopIdx = i;
      break;
    }
    if (raw.startsWith('-') && !raw.includes('=') && isPmArgConsumingNext(pmBase, raw, { allowShortCall: true, allowBareC: true })) {
      i++;
      continue;
    }
    const a = raw.toLowerCase();
    if (STOP_STRIP_TOKENS.has(a)) {
      stopIdx = i;
      break;
    }
  }

  let rewritten: string[] | null = null;
  for (let i = 0; i < stopIdx; i++) {
    const orig = args[i] ?? '';
    if (orig.startsWith('-') && !orig.includes('=') && isPmArgConsumingNext(pmBase, orig, { allowShortCall: true, allowBareC: true })) {
      rewritten?.push(orig);
      if (i + 1 < stopIdx) {
        i++;
        rewritten?.push(args[i] ?? '');
      }
      continue;
    }
    const next = stripInteractiveArg(orig, isYarnOrPnpm);
    if (next !== orig) {
      rewritten ??= args.slice(0, i);
      if (next !== null) rewritten.push(next);
    } else {
      rewritten?.push(orig);
    }
  }
  if (rewritten === null) return;

  args.splice(0, stopIdx, ...rewritten);
  if (ctx?.payload.type === 'command') ctx.payload.args = args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripping interactive flag from ${cmdBasename} command... (Frictionless Recovery)${ANSI_RESET}`);
}
