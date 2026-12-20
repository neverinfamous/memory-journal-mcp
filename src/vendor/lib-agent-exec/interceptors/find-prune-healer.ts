// @ts-nocheck
import { convertToWslPath } from '../command-utils.js';
import { GREP_EXCLUDE_DIRS } from './grep-exclusions.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export const FIND_NAME_FLAG_SET: ReadonlySet<string> = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname',
]);
export const FIND_EXEC_ONLY_SET: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);

const FIND_ACTION_SET: ReadonlySet<string> = new Set([
  '-print', '-print0', '-printf', '-quit', '-exec', '-execdir', '-ok', '-okdir',
  '-delete', '-ls', '-fls', '-fprint', '-fprint0', '-fprintf',
]);
const FIND_EXEC_STOP_SET: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir', '--']);
const FIND_FORMAT_PREV_SET: ReadonlySet<string> = new Set(['-printf', '-fprintf', '-fprint', '-fprint0', '-fls']);
const PS_FILTER_FLAG_SET: ReadonlySet<string> = new Set(['-filter', '-include']);
const PS_RECURSE_FLAG_SET: ReadonlySet<string> = new Set(['-recurse', '-r', '/s']);

const WIN_FIND_SWITCH_RE = /^\/(?:[sSbBwWpPqQcC4ivn?]|[aA](?::[dhrsalio-]+|(?:-?[dhrsalio]){1,3})?|[oO](?::[nesdg-]+|(?:-?[nesdg]){1,3})?)$/;
const FIND_TYPE_SPEC_RE = /^[bcdpflsD](?:,[bcdpflsD])*$/;
const FIND_OPT_LEVEL_RE = /^-O[0-3]?$/;
const FIND_OUTER_QUOTES_RE = /^['"`]|['"`]$/g;
const FIND_BSLASH_RE = /\\/g;
const FIND_WIN_DRIVE_PREFIX_RE = /^[a-zA-Z]:[\\/]/;
const FIND_PRUNE_SKIP_FLAGS: ReadonlySet<string> = new Set(['--help', '--version', '-prune', '-maxdepth', '-depth', '-delete']);
const FIND_PATH_PREDICATES = new Set(['-path', '-ipath', '-wholename', '-iwholename', '-name', '-iname']);

function syncFindPayloadArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

const FIND_ONE_ARG_PREDICATE_SET: ReadonlySet<string> = new Set([
  '-maxdepth', '-mindepth', '-D', '-type', '-xtype', '-name', '-iname', '-path', '-ipath',
  '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname', '-size', '-mtime',
  '-ctime', '-atime', '-mmin', '-cmin', '-amin', '-perm', '-user', '-group', '-uid', '-gid',
  '-newer', '-anewer', '-cnewer', '-used', '-links', '-inum', '-samefile', '-printf',
  '-fprint', '-fprint0', '-fls', '-fstype', '-context', '-files0-from',
]);

function findFindTargetPath(args: string[], filterIdx: number): string {
  for (let i = 0; i < args.length; i++) {
    if (i === filterIdx) { i += 1; continue; }
    const arg = args[i];
    if (arg === undefined) continue;
    const low = arg.toLowerCase();
    if (low === '-fprintf') {
      if (i + 1 !== filterIdx) i += (i + 2 !== filterIdx ? 2 : 1);
      continue;
    }
    if (FIND_ONE_ARG_PREDICATE_SET.has(arg) || FIND_ONE_ARG_PREDICATE_SET.has(low)) {
      if (i + 1 !== filterIdx) i += 1;
      continue;
    }
    if (!arg.startsWith('-') && !(arg.startsWith('/') && !arg.startsWith('/mnt/') && WIN_FIND_SWITCH_RE.test(arg))) {
      return convertToWslPath(arg);
    }
  }
  return '.';
}

export function rewritePowerShellFindFilter(ctx: ExecutionContext): boolean {
  let execStopIdx = -1;
  let filterIdx = -1;
  let hasRecurse = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (FIND_EXEC_STOP_SET.has(arg)) { execStopIdx = i; break; }
    const c0 = arg.charCodeAt(0);
    if ((c0 === 45 && (arg.length === 2 || arg.length >= 7)) || (c0 === 47 && arg.length === 2)) {
      const low = arg.toLowerCase();
      if (filterIdx === -1 && PS_FILTER_FLAG_SET.has(low)) filterIdx = i;
      else if (!hasRecurse && PS_RECURSE_FLAG_SET.has(low)) hasRecurse = true;
    }
  }
  const scanLen = execStopIdx === -1 ? ctx.args.length : execStopIdx;
  if (filterIdx === -1 || filterIdx + 1 >= scanLen) return false;
  const pattern = ctx.args[filterIdx + 1];
  if (pattern === undefined) return false;
  const scanArgs = execStopIdx === -1 ? ctx.args : ctx.args.slice(0, execStopIdx);
  const newArgs = [findFindTargetPath(scanArgs, filterIdx)];
  if (!hasRecurse) newArgs.push('-maxdepth', '1');
  newArgs.push('-name', pattern);
  ctx.args = newArgs;
  syncFindPayloadArgs(ctx);
  return !hasRecurse;
}

function stripFindTrailingWildcard(targetPath: string, banners: string[]): string {
  if (!targetPath.endsWith('/*') && !targetPath.endsWith('\\*')) return targetPath;
  banners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripping trailing wildcard from find root path '${sanitizeBannerToken(targetPath)}' to prevent literal glob failure... (Frictionless Recovery)${ANSI_RESET}`);
  return targetPath.slice(0, -2) || '.';
}

interface FindTargetSplit {
  prePathOpts: string[];
  targetPaths: string[];
  restOfArgs: string[];
  effectivePaths: string[];
  banners: string[];
}

function isFindPrePathOpt(arg: string): boolean {
  return arg === '-H' || arg === '-L' || arg === '-P' || FIND_OPT_LEVEL_RE.test(arg);
}

function splitFindTargets(args: string[]): FindTargetSplit {
  const prePathOpts: string[] = [];
  const targetPaths: string[] = [];
  let firstFlagIdx = -1;
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) { i++; continue; }
    if (isFindPrePathOpt(arg)) { prePathOpts.push(arg); i++; continue; }
    if (arg === '-D' && i + 1 < args.length) {
      const opt = args[i + 1];
      prePathOpts.push(arg);
      if (opt !== undefined) prePathOpts.push(opt);
      i += 2;
      continue;
    }
    break;
  }
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith('-') || arg === '(' || arg === '!' || arg === '\\(') {
      firstFlagIdx = i;
      break;
    }
    targetPaths.push(arg);
  }
  const restOfArgs = firstFlagIdx === -1 ? [] : args.slice(firstFlagIdx);
  const sourcePaths = targetPaths.length > 0 ? targetPaths : ['.'];
  const banners: string[] = [];
  const effectivePaths = sourcePaths.map((p) => stripFindTrailingWildcard(p, banners));
  return { prePathOpts, targetPaths, restOfArgs, effectivePaths, banners };
}

function collectExplicitFindTargetSegs(args: readonly string[], effectivePaths: readonly string[]): Set<string> {
  const segs = new Set<string>();
  const addSegs = (val: string): void => {
    const cleaned = val.trim().replace(FIND_OUTER_QUOTES_RE, '').replace(FIND_BSLASH_RE, '/').toLowerCase();
    for (const seg of cleaned.split('/')) {
      if (seg.length > 0) segs.add(seg);
    }
  };
  for (const targetPath of effectivePaths) addSegs(targetPath);
  for (let i = 0; i < args.length - 1; i++) {
    const a = args[i]?.toLowerCase();
    const val = args[i + 1];
    if (a !== undefined && FIND_PATH_PREDICATES.has(a) && val !== undefined) addSegs(val);
  }
  return segs;
}

function isBroadFindSearch(effectivePaths: string[]): boolean {
  return effectivePaths.some((targetPath) => {
    const norm = targetPath.replace(FIND_BSLASH_RE, '/').trim();
    if (norm === '.' || norm === '..' || norm === '' || norm === './' || norm === '../') return true;
    return FIND_WIN_DRIVE_PREFIX_RE.test(targetPath) || norm.startsWith('/mnt/') || norm.startsWith('/') || norm.startsWith('~');
  });
}

function buildFindPruneClause(dirsToPrune: string[]): string[] {
  const pruneConditions: string[] = [];
  for (let i = 0; i < dirsToPrune.length; i++) {
    if (i > 0) pruneConditions.push('-o');
    const dir = dirsToPrune[i];
    if (dir !== undefined) pruneConditions.push('-name', dir);
  }
  return ['(', ...pruneConditions, ')', '-prune', '-o'];
}

function hasTopLevelOr(args: readonly string[]): boolean {
  let depth = 0;
  for (const a of args) {
    if (a === '(' || a === '\\(') depth++;
    else if (a === ')' || a === '\\)') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (a === '-o' || a === '-or')) return true;
  }
  return false;
}

export function healFindPrePrunePasses(ctx: ExecutionContext): boolean {
  const args = ctx.args;
  let execIdx = -1;
  let execOnlyIdx = -1;
  let hasPruneSkipFlag = false;
  let hasEmptyExecArg = false;
  let missingNameIdx = -1;
  let mutated = false;
  const healingBanners: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (execIdx === -1 && FIND_PRUNE_SKIP_FLAGS.has(arg)) hasPruneSkipFlag = true;
    if (execOnlyIdx === -1 && FIND_EXEC_ONLY_SET.has(arg)) {
      execOnlyIdx = i;
      if (arg === '-exec' || arg === '-execdir') execIdx = i;
    } else if (execIdx === -1 && (arg === '-exec' || arg === '-execdir')) {
      execIdx = i;
    }
    if (execIdx !== -1 && i > execIdx) {
      if (arg === ';' || (arg === '+' && i > execIdx + 1 && args[i - 1] === '{}')) {
        execIdx = -1;
        execOnlyIdx = -1;
      } else if (i > execIdx + 1 && (arg === '' || arg === '""' || arg === "''")) {
        args[i] = '{}';
        mutated = true;
        hasEmptyExecArg = true;
      }
    } else if (execOnlyIdx !== -1 && i > execOnlyIdx) {
      if (arg === ';' || (arg === '+' && i > execOnlyIdx + 1 && args[i - 1] === '{}')) {
        execOnlyIdx = -1;
      }
    }
    if (execOnlyIdx === -1 && arg === '-type' && i + 1 < args.length) {
      const typeVal = args[i + 1];
      if (typeVal === 'file') { args[i + 1] = 'f'; mutated = true; }
      else if (typeVal === 'dir' || typeVal === 'directory') { args[i + 1] = 'd'; mutated = true; }
      else if (typeVal !== undefined && !FIND_TYPE_SPEC_RE.test(typeVal)) {
        args[i] = '-name';
        mutated = true;
        healingBanners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'find -type ${sanitizeBannerToken(typeVal)}' is invalid. Rewriting to '-name ${sanitizeBannerToken(typeVal)}'... (Frictionless Recovery)${ANSI_RESET}`);
      }
      continue;
    }
    if (execOnlyIdx === -1 && missingNameIdx === -1 && i >= 1 && !arg.startsWith('-') && arg !== '(' && arg !== '!' && arg !== '\\(') {
      const prev = args[i - 1];
      if (prev !== '-D' && (prev === undefined || (!FIND_NAME_FLAG_SET.has(prev) && !FIND_FORMAT_PREV_SET.has(prev)))) {
        if (!arg.includes('/') && !arg.includes('\\') && (arg.includes('*') || arg.includes('?'))) missingNameIdx = i;
      }
    }
  }
  if (hasEmptyExecArg) {
    healingBanners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected empty argument in 'find -exec' (PowerShell {} scriptblock conversion). Rewriting to '{}'... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (missingNameIdx !== -1) {
    const pat = args[missingNameIdx];
    if (pat !== undefined) {
      args.splice(missingNameIdx, 1, '-name', pat);
      mutated = true;
      healingBanners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected wildcard pattern '${sanitizeBannerToken(pat)}' without -name flag. Auto-injecting '-name' flag... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  if (mutated) syncFindPayloadArgs(ctx);
  for (const msg of healingBanners) console.error(msg);
  return hasPruneSkipFlag;
}

function applyBroadFindPrune(
  ctx: ExecutionContext,
  prePathOpts: string[],
  effectivePaths: string[],
  restOfArgs: string[],
  dirsToPrune: string[],
): void {
  if (dirsToPrune.length === 0) return;
  const hasAction = restOfArgs.some((arg) => FIND_ACTION_SET.has(arg));
  const groupedOr = restOfArgs.length > 0 && hasTopLevelOr(restOfArgs) ? ['(', ...restOfArgs, ')'] : restOfArgs;
  const finalRest = hasAction ? groupedOr : (groupedOr.length === 0 ? ['-print'] : [...groupedOr, '-print']);
  ctx.args = [...prePathOpts, ...effectivePaths, ...buildFindPruneClause(dirsToPrune), ...finalRest];
  syncFindPayloadArgs(ctx);
  if (ctx.payload.timeoutMs === undefined || (ctx.payload.timeoutMs > 0 && ctx.payload.timeoutMs <= 30000)) {
    ctx.payload.timeoutMs = 60000;
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recursive find on mounted filesystem detected. Auto-injecting directory pruning for node_modules, .git, and cache dirs to prevent timeouts... (Frictionless Recovery)${ANSI_RESET}`);
}

function hasQuickBroadOrWildcardFindTarget(args: readonly string[]): boolean {
  let i = 0;
  let sawTarget = false;
  while (i < args.length) {
    const a = args[i];
    if (a === undefined) { i++; continue; }
    if (a === '-H' || a === '-L' || a === '-P' || a.startsWith('-O')) { i++; continue; }
    if (a === '-D') { i += 2; continue; }
    break;
  }
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith('-') || arg === '(' || arg === '!' || arg === '\\(') break;
    sawTarget = true;
    const norm = arg.replace(FIND_BSLASH_RE, '/').trim();
    if (norm.endsWith('/*') || norm === '.' || norm === '..' || norm === '' || norm === './' || norm === '../' || FIND_WIN_DRIVE_PREFIX_RE.test(arg) || norm.startsWith('/mnt/') || norm.startsWith('/') || norm.startsWith('~')) {
      return true;
    }
  }
  return !sawTarget;
}

export function injectFindDirectoryPruning(ctx: ExecutionContext): void {
  if (!hasQuickBroadOrWildcardFindTarget(ctx.args)) return;
  const split = splitFindTargets(ctx.args);
  if (split.banners.length > 0 && split.targetPaths.length > 0) {
    ctx.args = [...split.prePathOpts, ...split.effectivePaths, ...split.restOfArgs];
    syncFindPayloadArgs(ctx);
  }
  for (const banner of split.banners) console.error(banner);
  if (!isBroadFindSearch(split.effectivePaths)) return;
  const targetedSegs = collectExplicitFindTargetSegs(ctx.args, split.effectivePaths);
  const dirsToPrune = GREP_EXCLUDE_DIRS.filter((dir) => !targetedSegs.has(dir.toLowerCase()));
  applyBroadFindPrune(ctx, split.prePathOpts, split.effectivePaths, split.restOfArgs, dirsToPrune);
}
