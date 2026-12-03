// @ts-nocheck
import { convertToWslPath } from '../command-utils.js';
import {
  type ShellProgramIR,
  parseShellProgram,
} from '../shell-ir/shell-parser.js';
import { cloudCliInterceptor } from './cloud-cli-interceptor.js';
import { dockerInterceptor } from './docker-interceptor.js';
import { gitInterceptor } from './git-interceptor.js';
import { GREP_EXCLUDE_DIRS } from './grep-exclusions.js';
import { runMutatingInterceptors } from './mutating-interceptors.js';
import { packageManagerInterceptor } from './package-manager-interceptor.js';
import { guardDirectCommandMode } from './repl-command-guards.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from './repl-quote-decoder.js';
import { normalizePosixParamExpansions, stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { scanExtractedScriptBody } from './repl-script-scanner.js';
import { isWrapperOrPmCommand, unwrapShellWrapperChain } from './repl-tui-constants.js';
import { handleRipgrepInterception, unwrapShellSegmentTokens } from './ripgrep-interceptor.js';
import { assertNoUnsafeFdExecFlags, normalizeSearchPackageSpec } from './package-manager-tool-rewrites.js';
import { runStructuralInterceptors } from './structural-interceptors.js';
import { buildSystemCommandContext, resolveInlineCommand, SHELL_NAME_SET } from './system-command-context.js';
import { guardShellBodySearchExecFlags, hasSplitIdentifierToken, hasSubstAbutOrLineCont } from './system-eval-aliases.js';
import { type ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

const FIND_NAME_FLAG_SET: ReadonlySet<string> = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname']);
const FIND_ACTION_SET: ReadonlySet<string> = new Set([
  '-print', '-print0', '-printf', '-quit', '-exec', '-execdir', '-ok', '-okdir',
  '-delete', '-ls', '-fls', '-fprint', '-fprint0', '-fprintf',
]);
const FIND_EXEC_STOP_SET: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir', '--']);
const FIND_EXEC_ONLY_SET: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_FORMAT_PREV_SET: ReadonlySet<string> = new Set(['-printf', '-fprintf', '-fprint', '-fprint0', '-fls']);
const PS_FILTER_FLAG_SET: ReadonlySet<string> = new Set(['-filter', '-include']);
const PS_RECURSE_FLAG_SET: ReadonlySet<string> = new Set(['-recurse', '-r', '/s']);

const WIN_FIND_SWITCH_RE = /^\/(?:[sSbBwWpPqQcC4ivn?]|[aA](?::[dhrsalio-]+|(?:-?[dhrsalio]){1,3})?|[oO](?::[nesdg-]+|(?:-?[nesdg]){1,3})?)$/;

function findFindTargetPath(args: string[], filterIdx: number): string {
  for (let i = 0; i < args.length; i++) {
    if (i === filterIdx || i === filterIdx + 1) continue;
    const arg = args[i];
    if (arg !== undefined && !arg.startsWith('-') && !(arg.startsWith('/') && !arg.startsWith('/mnt/') && WIN_FIND_SWITCH_RE.test(arg))) {
      return convertToWslPath(arg);
    }
  }
  return '.';
}

function rewritePowerShellFindFilter(ctx: ExecutionContext): boolean {
  const execStopIdx = ctx.args.findIndex((arg) => FIND_EXEC_STOP_SET.has(arg));
  const scanArgs = execStopIdx === -1 ? ctx.args : ctx.args.slice(0, execStopIdx);
  const filterIdx = scanArgs.findIndex((arg) => PS_FILTER_FLAG_SET.has(arg.toLowerCase()));
  if (filterIdx === -1 || filterIdx + 1 >= scanArgs.length) return false;
  const pattern = scanArgs[filterIdx + 1];
  if (pattern === undefined) return false;
  const hasRecurse = scanArgs.some((arg) => PS_RECURSE_FLAG_SET.has(arg.toLowerCase()));
  const newArgs = [findFindTargetPath(scanArgs, filterIdx)];
  if (!hasRecurse) newArgs.push('-maxdepth', '1');
  newArgs.push('-name', pattern);
  ctx.args = newArgs;
  syncFindPayloadArgs(ctx);
  return !hasRecurse;
}

function syncFindPayloadArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

const FIND_TYPE_SPEC_RE = /^[bcdpflsD](?:,[bcdpflsD])*$/;
const FIND_OPT_LEVEL_RE = /^-O[0-3]?$/;
const FIND_OUTER_QUOTES_RE = /^['"`]|['"`]$/g;
const FIND_BSLASH_RE = /\\/g;
const FIND_WIN_DRIVE_PREFIX_RE = /^[a-zA-Z]:[\\/]/;
const FIND_PRUNE_SKIP_FLAGS: ReadonlySet<string> = new Set(['--help', '--version', '-prune', '-maxdepth', '-depth', '-delete']);

function stripFindTrailingWildcard(targetPath: string, banners: string[]): string {
  if (!targetPath.endsWith('/*') && !targetPath.endsWith('\\*')) return targetPath;
  banners.push(`\n   🛠️ AUTONOMOUS HEALING: Stripping trailing wildcard from find root path '${targetPath}' to prevent literal glob failure... (Frictionless Recovery)\x1b[0m`);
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

const FIND_PATH_PREDICATES = new Set(['-path', '-ipath', '-wholename', '-iwholename', '-name', '-iname']);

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

function healFindPrePrunePasses(ctx: ExecutionContext): boolean {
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
      } else if (i > execIdx + 1 && (arg === '' || arg === '""' || arg === "''")) {
        args[i] = '{}';
        mutated = true;
        hasEmptyExecArg = true;
      }
    }
    if (execOnlyIdx === -1 && arg === '-type' && i + 1 < args.length) {
      const typeVal = args[i + 1];
      if (typeVal === 'file') { args[i + 1] = 'f'; mutated = true; }
      else if (typeVal === 'dir' || typeVal === 'directory') { args[i + 1] = 'd'; mutated = true; }
      else if (typeVal !== undefined && !FIND_TYPE_SPEC_RE.test(typeVal)) {
        args[i] = '-name';
        mutated = true;
        healingBanners.push(`\n   🛠️ AUTONOMOUS HEALING: 'find -type ${typeVal}' is invalid. Rewriting to '-name ${typeVal}'... (Frictionless Recovery)\x1b[0m`);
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
    healingBanners.push(`\n   🛠️ AUTONOMOUS HEALING: Detected empty argument in 'find -exec' (PowerShell {} scriptblock conversion). Rewriting to '{}'... (Frictionless Recovery)\x1b[0m`);
  }
  if (missingNameIdx !== -1) {
    const pat = args[missingNameIdx];
    if (pat !== undefined) {
      args.splice(missingNameIdx, 1, '-name', pat);
      mutated = true;
      healingBanners.push(`\n   🛠️ AUTONOMOUS HEALING: Detected wildcard pattern '${pat}' without -name flag. Auto-injecting '-name' flag... (Frictionless Recovery)\x1b[0m`);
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
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Recursive find on mounted filesystem detected. Auto-injecting directory pruning for node_modules, .git, and cache dirs to prevent timeouts... (Frictionless Recovery)\x1b[0m`);
}

function injectFindDirectoryPruning(ctx: ExecutionContext): void {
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

const FIND_CONTAINER_TARGET_SET: ReadonlySet<string> = new Set([
  'docker', 'docker.exe', 'docker.bat',
  'docker-compose', 'docker-compose.exe', 'docker-compose.bat',
  'podman', 'podman.exe', 'podman.bat',
  'podman-compose', 'podman-compose.exe', 'podman-compose.bat',
  'kubectl', 'kubectl.exe',
]);

function runFindTargetInterceptors(targetCtx: ExecutionContext, targetBase: string, depth: number): void {
  runMutatingInterceptors(targetCtx, { cmd: targetBase, cmdBasename: targetCtx.cmdBasename, args: targetCtx.args });
  cloudCliInterceptor(targetCtx);
  packageManagerInterceptor(targetCtx);
  const normSearch = normalizeSearchPackageSpec(targetBase.replace(/\.(?:exe|cmd|bat)$/i, ''));
  if (targetBase === 'git' || targetBase === 'git.exe') {
    gitInterceptor(targetCtx);
    if (targetCtx.cmdBasename.toLowerCase().replace(/\.exe$/, '') !== 'git' && targetCtx.args.some(a => /(?:^|[/\\])commit(?:-journal)?\.[cm]?[jt]s$/i.test(a))) {
      console.error(`\n   💡 AGENT HINT: 'git commit' cannot be invoked through 'find -exec'. Use the designated commit.ts wrapper directly.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
      process.exit(1);
    }
  } else if (normSearch === 'rg' || normSearch === 'ripgrep') {
    handleRipgrepInterception(targetCtx, false);
  } else if (normSearch === 'fd' || normSearch === 'fdfind') {
    assertNoUnsafeFdExecFlags(targetCtx.args);
  } else if (FIND_CONTAINER_TARGET_SET.has(targetBase)) {
    dockerInterceptor(targetCtx);
  } else if (targetBase === 'find' || targetBase === 'find.exe') {
    if (depth >= 8) {
      console.error(`\n   💡 AGENT HINT: Nested 'find -exec find' exceeded maximum inspection depth (8).\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
      process.exit(1);
    }
    guardFindActions(targetCtx, depth + 1);
  }
  const derived = buildSystemCommandContext(targetCtx);
  const inline = derived.isCommand && SHELL_NAME_SET.has(derived.originalCmd)
    ? resolveInlineCommand(derived.args, derived.cmdBasename)
    : undefined;
  runStructuralInterceptors(targetCtx, derived, inline);
}

function dispatchFindExecTarget(
  ctx: ExecutionContext,
  subCwd: string,
  argStartIdx: number,
  execCmd: string,
  subArgs: string[],
  depth: number,
): number {
  const effectiveCwd = ctx.payload.cwd ?? ctx.cwd;
  const subBase = execCmd.replace(/^.*[/\\]/, '').toLowerCase();
  const subCtx: ExecutionContext = {
    cmdBasename: subBase,
    args: subArgs,
    envOverrides: ctx.envOverrides,
    payload: {
      type: 'command',
      command: execCmd,
      args: [...subArgs],
      ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
    },
    cwd: subCwd,
  };
  const preSubLen = subArgs.length;
  guardDirectCommandMode(subCtx, depth > 0);
  scanExtractedScriptBody(subCtx);
  let totalDelta = 0;
  if (subCtx.args.length !== preSubLen || subCtx.args.some((a, idx) => a !== ctx.args[argStartIdx + idx])) {
    ctx.args.splice(argStartIdx, preSubLen, ...subCtx.args);
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
    totalDelta += subCtx.args.length - preSubLen;
  }
  const unwrapped = isWrapperOrPmCommand(subBase, true)
    ? unwrapShellWrapperChain(subBase, subCtx.args, true)
    : undefined;
  const targetBase = unwrapped !== undefined ? unwrapped.cmdBasename : subBase;
  const isPassThrough = unwrapped === undefined || (!unwrapped.wasUnwrapped && targetBase === subBase);
  const innerOffset = unwrapped !== undefined ? subCtx.args.length - unwrapped.args.length : 0;
  const canSpliceInner = unwrapped === undefined || (innerOffset >= 0 && unwrapped.args.every((a, idx) => subCtx.args[innerOffset + idx] === a));
  const origInnerLen = unwrapped !== undefined ? unwrapped.args.length : subCtx.args.length;
  const targetCtx: ExecutionContext = isPassThrough
    ? subCtx
    : {
        cmdBasename: targetBase,
        args: unwrapped !== undefined ? [...unwrapped.args] : subCtx.args,
        envOverrides: ctx.envOverrides,
        payload: {
          type: 'command',
          command: targetBase,
          args: [...unwrapped.args],
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
        },
        cwd: subCwd,
      };
  const preTargetArgs = [...targetCtx.args];
  if (targetBase.includes(' ') || targetBase.includes('\t')) {
    guardShellBodySearchExecFlags(targetCtx.args.length > 0 ? `${targetBase} ${targetCtx.args.join(' ')}` : targetBase);
  }
  runFindTargetInterceptors(targetCtx, targetBase, depth);
  const outNoExt = targetCtx.cmdBasename.toLowerCase().replace(/\.exe$/, '');
  const tgtNoExt = targetBase.toLowerCase().replace(/\.exe$/, '');
  if (canSpliceInner && outNoExt === tgtNoExt && (targetCtx.args.length !== preTargetArgs.length || targetCtx.args.some((a, idx) => a !== preTargetArgs[idx]))) {
    ctx.args.splice(argStartIdx + innerOffset, origInnerLen, ...targetCtx.args);
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
    totalDelta += targetCtx.args.length - origInnerLen;
  }
  return totalDelta;
}

const FIND_NEWER_XY_RE = /^-newer[a-zA-Z]{2}$/;
const FIND_EXEC_PLACEHOLDER_SET: ReadonlySet<string> = new Set(['{}', '', '""', "''"]);
const FIND_ONE_ARG_PREDICATES: ReadonlySet<string> = new Set([
  ...FIND_NAME_FLAG_SET,
  '-printf', '-fprint', '-fprint0', '-fls',
  '-maxdepth', '-mindepth', '-type', '-xtype', '-perm', '-user', '-uid', '-group', '-gid',
  '-size', '-atime', '-amin', '-ctime', '-cmin', '-mtime', '-mmin', '-newer', '-anewer', '-cnewer',
  '-used', '-links', '-inum', '-samefile', '-fstype', '-regextype', '-D', '-O', '-context', '-files0-from', '-f',
]);

export function guardFindActions(ctx: ExecutionContext, depth = 0): void {
  const { args } = ctx;
  const effectiveCwd = ctx.payload.cwd ?? ctx.cwd;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '-fprintf') { i += 2; continue; }
    if (FIND_ONE_ARG_PREDICATES.has(a) || FIND_NEWER_XY_RE.test(a)) { i += 1; continue; }
    if (a === '-ok' || a === '-okdir') {
      console.error(`\n   💡 AGENT HINT: 'find ${a}' prompts interactively for confirmation on every match and will hang indefinitely.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
      process.exit(1);
    }
    if ((a === '-exec' || a === '-execdir') && i + 1 < args.length) {
      let endIdx = i + 1;
      while (
        endIdx < args.length
        && args[endIdx] !== ';'
        && !(args[endIdx] === '+' && endIdx > i + 1 && FIND_EXEC_PLACEHOLDER_SET.has(args[endIdx - 1] ?? ''))
      ) endIdx++;
      const execCmd = args[i + 1];
      if (execCmd !== undefined && (execCmd.includes('{}') || FIND_EXEC_PLACEHOLDER_SET.has(execCmd))) {
        console.error(`\n   💡 AGENT HINT: Dynamic 'find ${a}' command target '${execCmd}' cannot be statically validated and is blocked for safety.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
        process.exit(1);
      }
      if (execCmd !== undefined && execCmd !== ';' && execCmd !== '+') {
        const subArgs = args.slice(i + 2, endIdx);
        const subCwd = effectiveCwd ?? process.cwd();
        endIdx += dispatchFindExecTarget(ctx, subCwd, i + 2, execCmd, subArgs, depth);
      }
      i = endIdx;
    }
  }
}

const FIND_CMD_HEAD_FAST_RE = /\bf['"\\]*i['"\\]*n['"\\]*d(?:\.exe)?\b/i;
const FIND_ACT_FLAG_FAST_RE = /-['"\\]*(?:o['"\\]*k(?:['"\\]*d['"\\]*i['"\\]*r)?|e['"\\]*x['"\\]*e['"\\]*c(?:['"\\]*d['"\\]*i['"\\]*r)?)\b/i;
const FIND_DEOBF_POSIX_RE = /['"\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;
const FIND_DEOBF_PWSH_RE = /['"`\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;

const FIND_ARGV_TOKEN_RE = /(?:^|[/\\])find(?:\.exe)?$/i;

function hasPotentialFindAction(text: string): boolean {
  return FIND_CMD_HEAD_FAST_RE.test(text) && FIND_ACT_FLAG_FAST_RE.test(text);
}

function shouldParseFindBody(text: string, isPwsh: boolean): { hasDollarQuote: boolean; shouldParse: boolean } {
  const hasDollarQuote = !isPwsh && (text.includes("$'") || text.includes('$"'));
  if (hasDollarQuote || hasPotentialFindAction(text)) return { hasDollarQuote, shouldParse: true };
  const hasSplitCheck = isPwsh ? text.includes('`') : (text.includes('$') || text.includes('\\'));
  const hasFastNormTrigger = hasSubstAbutOrLineCont(text, isPwsh, true)
    || (hasSplitCheck && hasSplitIdentifierToken(text, isPwsh, true) && hasPotentialFindAction(text.replace(isPwsh ? FIND_DEOBF_PWSH_RE : FIND_DEOBF_POSIX_RE, '')));
  if (!hasFastNormTrigger) return { hasDollarQuote: false, shouldParse: false };
  const quickNorm = isPwsh
    ? stripPwshNonDelimBacktickEscapes(stripPwshLineContinuations(text))
    : normalizePosixParamExpansions(stripPosixLineContinuations(text));
  return { hasDollarQuote: false, shouldParse: hasPotentialFindAction(quickNorm) };
}

export function guardFindCommandsInShellBody(
  rawBody: string,
  ctx: ExecutionContext,
  depth: number,
  _spans?: readonly { start: number; end: number }[],
  isPwsh = false,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
): void {
  const gate = shouldParseFindBody(rawBody, isPwsh);
  if (!gate.shouldParse) return;
  const ir = typeof irOrProvider === 'function' ? irOrProvider() : (irOrProvider ?? parseShellProgram(rawBody, isPwsh ? 'pwsh' : 'posix'));
  if (!gate.hasDollarQuote && !hasPotentialFindAction(ir.normalizedBody)) return;
  const effectiveCwd = ctx.payload.cwd ?? ctx.cwd;
  const visitIr = (curIr: ShellProgramIR, irDepth: number): void => {
    const curPwsh = curIr.dialect === 'pwsh';
    for (const seg of curIr.segments) {
      if (seg.argv.length < 2) continue;
      if (!FIND_CMD_HEAD_FAST_RE.test(seg.rawText) && !seg.argv.some(a => FIND_ARGV_TOKEN_RE.test(a))) continue;
      if (!FIND_ACT_FLAG_FAST_RE.test(seg.rawText) && !seg.argv.some(a => FIND_EXEC_ONLY_SET.has(a.toLowerCase()))) continue;
      const unwrapped = unwrapShellSegmentTokens(seg.argv, curPwsh);
      if (unwrapped === null || unwrapped.base !== 'find') continue;
      const findArgs = unwrapped.args;
      const findCtx: ExecutionContext = {
        cmdBasename: 'find',
        args: findArgs,
        envOverrides: ctx.envOverrides,
        payload: {
          type: 'command',
          command: 'find',
          args: findArgs,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
        },
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      };
      guardFindActions(findCtx, depth);
    }
    if (irDepth >= 4) return;
    for (const nested of curIr.nestedSources) {
      if (nested.kind !== 'heredoc' && shouldParseFindBody(nested.code, nested.dialect === 'pwsh').shouldParse) {
        visitIr(parseShellProgram(nested.code, nested.dialect), irDepth + 1);
      }
    }
  };
  visitIr(ir, 0);
}

export function handleFindInterception(ctx: ExecutionContext): void {
  if (rewritePowerShellFindFilter(ctx)) return;
  guardFindActions(ctx);
  if (healFindPrePrunePasses(ctx)) return;
  injectFindDirectoryPruning(ctx);
}
