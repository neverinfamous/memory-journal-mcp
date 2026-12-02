// @ts-nocheck
import { convertToWslPath } from '../command-utils.js';
import { cloudCliInterceptor } from './cloud-cli-interceptor.js';
import { dockerInterceptor } from './docker-interceptor.js';
import { gitInterceptor } from './git-interceptor.js';
import { GREP_EXCLUDE_DIRS } from './grep-exclusions.js';
import { runMutatingInterceptors } from './mutating-interceptors.js';
import { packageManagerInterceptor } from './package-manager-interceptor.js';
import { guardDirectCommandMode } from './repl-command-guards.js';
import { normalizePosixParamExpansions } from './repl-runtime-parsers.js';
import { scanExtractedScriptBody } from './repl-script-scanner.js';
import { expandAttachedWrapperTokens, findUnwrappedBodyCmdIndex, normalizeShellCmdToken, splitUnquotedShellSegments, tokenizeShellSegment, unwrapShellWrapperChain } from './repl-tui-constants.js';
import { handleRipgrepInterception } from './ripgrep-interceptor.js';
import { runStructuralInterceptors } from './structural-interceptors.js';
import { buildSystemCommandContext, resolveInlineCommand, SHELL_NAME_SET } from './system-command-context.js';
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
      if (arg === ';' || arg === '\\;' || (arg === '+' && i > execIdx + 1 && args[i - 1] === '{}')) {
        execIdx = -1;
      } else if (arg === '' || arg === '""' || arg === "''") {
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
  if (targetBase === 'git' || targetBase === 'git.exe') {
    gitInterceptor(targetCtx);
    if (targetCtx.cmdBasename.toLowerCase().replace(/\.exe$/, '') !== 'git' && targetCtx.args.some(a => /(?:^|[/\\])commit(?:-journal)?\.[cm]?[jt]s$/i.test(a))) {
      console.error(`\n   💡 AGENT HINT: 'git commit' cannot be invoked through 'find -exec'. Use the designated commit.ts wrapper directly.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
      process.exit(1);
    }
  } else if (targetBase === 'rg' || targetBase === 'rg.exe') {
    handleRipgrepInterception(targetCtx, false);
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
  guardDirectCommandMode(subCtx);
  scanExtractedScriptBody(subCtx);
  let totalDelta = 0;
  if (subCtx.args.length !== preSubLen || subCtx.args.some((a, idx) => a !== ctx.args[argStartIdx + idx])) {
    ctx.args.splice(argStartIdx, preSubLen, ...subCtx.args);
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
    totalDelta += subCtx.args.length - preSubLen;
  }
  const unwrapped = unwrapShellWrapperChain(subBase, subCtx.args, true);
  const targetBase = unwrapped.cmdBasename;
  const innerOffset = subCtx.args.length - unwrapped.args.length;
  const canSpliceInner = innerOffset >= 0 && unwrapped.args.every((a, idx) => subCtx.args[innerOffset + idx] === a);
  const origInnerLen = unwrapped.args.length;
  const targetCtx: ExecutionContext = !unwrapped.wasUnwrapped && targetBase === subBase
    ? subCtx
    : {
        cmdBasename: targetBase,
        args: [...unwrapped.args],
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
const FIND_ONE_ARG_PREDICATES: ReadonlySet<string> = new Set([
  ...FIND_NAME_FLAG_SET,
  '-printf', '-fprint', '-fprint0', '-fls',
  '-maxdepth', '-mindepth', '-type', '-xtype', '-perm', '-user', '-uid', '-group', '-gid',
  '-size', '-atime', '-amin', '-ctime', '-cmin', '-mtime', '-mmin', '-newer', '-anewer', '-cnewer',
  '-used', '-links', '-inum', '-samefile', '-fstype', '-regextype', '-D', '-O', '-context', '-files0-from', '-f',
]);

function guardFindActions(ctx: ExecutionContext, depth = 0): void {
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
        && args[endIdx] !== '\\;'
        && !(args[endIdx] === '+' && endIdx > i + 1 && args[endIdx - 1] === '{}')
      ) endIdx++;
      const execCmd = args[i + 1];
      if (execCmd !== undefined && execCmd !== ';' && execCmd !== '\\;' && execCmd !== '+' && !execCmd.includes('{}')) {
        const subArgs = args.slice(i + 2, endIdx);
        const subCwd = effectiveCwd ?? process.cwd();
        endIdx += dispatchFindExecTarget(ctx, subCwd, i + 2, execCmd, subArgs, depth);
      }
      i = endIdx;
    }
  }
}

const FIND_CMD_HEAD_FAST_RE = /\bf['"\\]{0,4}i['"\\]{0,4}n['"\\]{0,4}d(?:\.exe)?\b/i;
const FIND_ACT_FLAG_FAST_RE = /-['"\\]{0,4}(?:o['"\\]{0,4}k(?:['"\\]{0,4}d['"\\]{0,4}i['"\\]{0,4}r)?|e['"\\]{0,4}x['"\\]{0,4}e['"\\]{0,4}c(?:['"\\]{0,4}d['"\\]{0,4}i['"\\]{0,4}r)?)\b/i;

function hasPotentialFindAction(text: string): boolean {
  return FIND_CMD_HEAD_FAST_RE.test(text) && FIND_ACT_FLAG_FAST_RE.test(text);
}

function stripFindCommentSpans(rawBody: string, spans?: readonly { start: number; end: number }[]): string {
  if (spans === undefined || spans.length === 0) return rawBody;
  let out = '';
  let last = 0;
  for (const s of spans) {
    if (rawBody[s.start] !== '#') continue;
    out += rawBody.slice(last, s.start) + ' '.repeat(s.end - s.start);
    last = s.end;
  }
  return last === 0 ? rawBody : out + rawBody.slice(last);
}

export function guardFindCommandsInShellBody(
  rawBody: string,
  ctx: ExecutionContext,
  depth: number,
  spans?: readonly { start: number; end: number }[],
): void {
  const hasAnsiC = rawBody.includes("$'");
  if (!hasAnsiC && !hasPotentialFindAction(rawBody) && (!rawBody.includes('${') || !hasPotentialFindAction(normalizePosixParamExpansions(rawBody)))) return;
  const cleanBody = normalizePosixParamExpansions(stripFindCommentSpans(rawBody, spans));
  if (!hasAnsiC && !hasPotentialFindAction(cleanBody)) return;
  const effectiveCwd = ctx.payload.cwd ?? ctx.cwd;
  for (const seg of splitUnquotedShellSegments(cleanBody)) {
    if (!seg.includes("$'") && !hasPotentialFindAction(seg)) continue;
    const rawToks = expandAttachedWrapperTokens(tokenizeShellSegment(seg));
    const cmdIdx = findUnwrappedBodyCmdIndex(rawToks);
    const rawCmd = rawToks[cmdIdx];
    if (rawCmd === undefined) continue;
    const cleanCmd = normalizeShellCmdToken(rawCmd).replace(/^.*[/\\]/, '').toLowerCase().replace(/\.exe$/, '');
    if (cleanCmd !== 'find') continue;
    const findArgs = rawToks.slice(cmdIdx + 1);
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
}

export function handleFindInterception(ctx: ExecutionContext): void {
  if (rewritePowerShellFindFilter(ctx)) return;
  guardFindActions(ctx);
  if (healFindPrePrunePasses(ctx)) return;
  injectFindDirectoryPruning(ctx);
}
