// @ts-nocheck
import { escapeUnixArg } from '../command-utils.js';
import {
  type ShellProgramIR,
  parseShellProgram,
} from '../shell-ir/shell-parser.js';
import { cloudCliInterceptor } from './cloud-cli-interceptor.js';
import { dockerInterceptor } from './docker-interceptor.js';
import {
  FIND_EXEC_ONLY_SET,
  FIND_NEWER_XY_RE,
  FIND_ONE_ARG_PREDICATES,
  healFindPrePrunePasses,
  injectFindDirectoryPruning,
  rewritePowerShellFindFilter,
} from './find-prune-healer.js';
import { gitInterceptor } from './git-interceptor.js';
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
import { exitBlockedInterceptor, getAgentExecReadmeUrl } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const FIND_CONTAINER_TARGET_SET: ReadonlySet<string> = new Set([
  'docker', 'docker.exe', 'docker.bat',
  'docker-compose', 'docker-compose.exe', 'docker-compose.bat',
  'podman', 'podman.exe', 'podman.bat',
  'podman-compose', 'podman-compose.exe', 'podman-compose.bat',
  'kubectl', 'kubectl.exe', 'kubectl.cmd', 'kubectl.bat',
]);

function runFindTargetInterceptors(targetCtx: ExecutionContext, targetBase: string, depth: number, isSynthetic = false): void {
  runMutatingInterceptors(targetCtx, { cmd: targetBase, cmdBasename: targetCtx.cmdBasename, args: targetCtx.args }, { isSynthetic });
  cloudCliInterceptor(targetCtx);
  packageManagerInterceptor(targetCtx);
  const normSearch = normalizeSearchPackageSpec(targetBase.replace(/\.(?:exe|cmd|bat)$/i, ''));
  if (targetBase === 'git' || targetBase === 'git.exe') {
    gitInterceptor(targetCtx);
    if (targetCtx.cmdBasename.toLowerCase().replace(/\.exe$/, '') !== 'git' && targetCtx.args.some(a => /(?:^|[/\\])commit(?:-journal)?\.[cm]?[jt]s$/i.test(a))) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git commit' cannot be invoked through 'find -exec'. Use the designated commit.ts wrapper directly.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
      exitBlockedInterceptor(1);
    }
  } else if (normSearch === 'rg' || normSearch === 'ripgrep') {
    handleRipgrepInterception(targetCtx, false);
  } else if (normSearch === 'fd' || normSearch === 'fdfind') {
    assertNoUnsafeFdExecFlags(targetCtx.args);
  } else if (FIND_CONTAINER_TARGET_SET.has(targetBase)) {
    dockerInterceptor(targetCtx);
  } else if (targetBase === 'find' || targetBase === 'find.exe') {
    if (depth >= 8) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Nested 'find -exec find' exceeded maximum inspection depth (8).\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
      exitBlockedInterceptor(1);
    }
    guardFindActions(targetCtx, depth + 1, isSynthetic);
  }
  const derived = buildSystemCommandContext(targetCtx);
  const inline = derived.isCommand && SHELL_NAME_SET.has(derived.originalCmd)
    ? resolveInlineCommand(derived.args, derived.cmdBasename)
    : undefined;
  runStructuralInterceptors(targetCtx, derived, inline, { isSynthetic });
}

// [SIDE-EFFECT]: Splices rewritten `subCtx.args`/`targetCtx.args` into `ctx.args` in place, returns `totalDelta` for `endIdx`, and may exit via `exitBlockedInterceptor(1)` on truncated/dynamic/empty targets or blocked target interceptors.
function dispatchFindExecTarget(
  ctx: ExecutionContext,
  subCwd: string,
  argStartIdx: number,
  execCmd: string,
  subArgs: string[],
  depth: number,
  isSynthetic = false,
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
      ...(ctx.payload.env !== undefined ? { env: ctx.payload.env } : {}),
      ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
    },
    cwd: subCwd,
  };
  const preSubLen = subArgs.length;
  guardDirectCommandMode(subCtx, depth > 0 || isSynthetic);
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
  if (unwrapped?.truncated === true || targetBase.includes('{}') || targetBase.length === 0) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Dynamic or overly nested 'find -exec' command target '${sanitizeBannerToken(execCmd)}' cannot be statically validated and is blocked for safety.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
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
          ...(ctx.payload.env !== undefined ? { env: ctx.payload.env } : {}),
          ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
        },
        cwd: subCwd,
      };
  const preTargetArgs = [...targetCtx.args];
  if (targetBase.includes(' ') || targetBase.includes('\t')) {
    guardShellBodySearchExecFlags(targetCtx.args.length > 0 ? `${targetBase} ${targetCtx.args.map((a) => escapeUnixArg(a)).join(' ')}` : targetBase);
  }
  runFindTargetInterceptors(targetCtx, targetBase, depth, isSynthetic);
  const outNoExt = targetCtx.cmdBasename.toLowerCase().replace(/\.exe$/, '');
  const tgtNoExt = targetBase.toLowerCase().replace(/\.exe$/, '');
  if (canSpliceInner && outNoExt === tgtNoExt && (targetCtx.args.length !== preTargetArgs.length || targetCtx.args.some((a, idx) => a !== preTargetArgs[idx]))) {
    ctx.args.splice(argStartIdx + innerOffset, origInnerLen, ...targetCtx.args);
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
    totalDelta += targetCtx.args.length - origInnerLen;
  }
  return totalDelta;
}

const FIND_EXEC_PLACEHOLDER_SET: ReadonlySet<string> = new Set(['{}', '', '""', "''"]);

// [INVARIANT]: -fprintf consumes 2 args, -exec/-execdir ends on ';' or '+' after FIND_EXEC_PLACEHOLDER_SET ('{}', '', '""', "''"), and -ok/-okdir are blocked as interactive hangs.
export function guardFindActions(ctx: ExecutionContext, depth = 0, isSynthetic = false): void {
  const { args } = ctx;
  const effectiveCwd = ctx.payload.cwd ?? ctx.cwd;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '-fprintf') { i += 2; continue; }
    if (FIND_ONE_ARG_PREDICATES.has(a) || FIND_NEWER_XY_RE.test(a)) { i += 1; continue; }
    if (a === '-ok' || a === '-okdir') {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'find ${sanitizeBannerToken(a)}' prompts interactively for confirmation on every match and will hang indefinitely.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
      exitBlockedInterceptor(1);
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
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Dynamic 'find ${sanitizeBannerToken(a)}' command target '${sanitizeBannerToken(execCmd)}' cannot be statically validated and is blocked for safety.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
        exitBlockedInterceptor(1);
      }
      if (execCmd !== undefined && execCmd !== ';' && execCmd !== '+') {
        const subArgs = args.slice(i + 2, endIdx);
        const subCwd = effectiveCwd ?? process.cwd();
        endIdx += dispatchFindExecTarget(ctx, subCwd, i + 2, execCmd, subArgs, depth, isSynthetic);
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

function shouldParseFindBody(text: string, isPwsh: boolean, lineContinuationsStripped = false): { hasDollarQuote: boolean; shouldParse: boolean } {
  const hasDollarQuote = !isPwsh && (text.includes("$'") || text.includes('$"'));
  if (hasDollarQuote || hasPotentialFindAction(text)) return { hasDollarQuote, shouldParse: true };
  const hasSplitCheck = text.includes('-') && (isPwsh ? text.includes('`') : (text.includes('$') || text.includes('\\')));
  const hasFastNormTrigger = hasSubstAbutOrLineCont(text, isPwsh, true)
    || (hasSplitCheck && hasSplitIdentifierToken(text, isPwsh, true) && hasPotentialFindAction(text.replace(isPwsh ? FIND_DEOBF_PWSH_RE : FIND_DEOBF_POSIX_RE, '')));
  if (!hasFastNormTrigger) return { hasDollarQuote: false, shouldParse: false };
  const contStripped = lineContinuationsStripped ? text : (isPwsh ? stripPwshLineContinuations(text) : stripPosixLineContinuations(text));
  const quickNorm = isPwsh ? stripPwshNonDelimBacktickEscapes(contStripped) : normalizePosixParamExpansions(contStripped);
  return { hasDollarQuote: false, shouldParse: hasPotentialFindAction(quickNorm) };
}

// [BOUNDARY]: Fast-path gates on `$'`/`$"` or action tokens, skips heredocs, and caps recursion at `irDepth >= 4`.
export function guardFindCommandsInShellBody(
  rawBody: string,
  ctx: ExecutionContext,
  depth: number,
  isPwsh = false,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
  lineContinuationsStripped = false,
): void {
  const gate = shouldParseFindBody(rawBody, isPwsh, lineContinuationsStripped);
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
          ...(ctx.payload.env !== undefined ? { env: ctx.payload.env } : {}),
          ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
        },
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      };
      guardFindActions(findCtx, depth, true);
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
  rewritePowerShellFindFilter(ctx);
  guardFindActions(ctx);
  if (healFindPrePrunePasses(ctx)) return;
  injectFindDirectoryPruning(ctx);
}
