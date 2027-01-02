// @ts-nocheck
import { hasPipedDbPasswordPrompt } from './repl-body-parsers.js';
import {
  findWrappedJsDebuggerTarget,
  getReplBlockReason,
  hasJsPreDoubleDashInteractiveFlag,
  hasPerlDebuggerFlag,
  hasWrappedNonJsInteractiveFlag,
} from './repl-command-classifiers.js';
import {
  DB_CLIENTS, DEBUGGABLE_JS_CLI_SET, JS_RUNTIME_CLI_SET,
  PYTHON_CLI_SET, isHelpOrVersion, stripWinCmdExt,
} from './repl-help-flags.js';
import { stripNonSshInteractiveFlags } from './repl-interactive-stripper.js';
import {
  BODY_PM_WRAPPERS, REPL_COMMANDS, TUI_COMMANDS,
  hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg, isTuiNonInteractiveForm,
  isWrapperOrPmCommand, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { checkPriorityWatchAndShellGuards, encodeInlinePwshInvocation } from './repl-watch-pwsh-guards.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

export { isHelpOrVersion };

const REPL_COMMAND_SET: ReadonlySet<string> = new Set(REPL_COMMANDS);
const TUI_COMMAND_SET: ReadonlySet<string> = new Set(TUI_COMMANDS);

// [SIDE-EFFECT]: Routes fatal exit through scoped `onSilentExit` (`CliExitError`) when active, else `process.exit(1)`.
function blockExecution(hint: string, details: readonly string[] = []): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  for (const line of details) logWarn(`   ${line}`);
  exitBlockedInterceptor(1);
}


const JS_DEBUGGER_FAST_RE = /inspect|debug[_-]port/i;

function checkDirectOrWrappedJsDebugger(
  cmdBasename: string,
  args: readonly string[],
  targetCmd: string,
  targetArgs: readonly string[],
  isDirectCommand: boolean,
  isDirectTarget: boolean,
  isPmBase: boolean,
): void {
  let debuggedCmd: string | null = null;
  if (isDirectCommand && (!isDirectTarget || isPmBase)) {
    if (args.some((a) => JS_DEBUGGER_FAST_RE.test(a))) {
      debuggedCmd = findWrappedJsDebuggerTarget(cmdBasename, args);
    }
  }
  if (debuggedCmd === null && DEBUGGABLE_JS_CLI_SET.has(targetCmd)) {
    if (targetArgs.some((a) => JS_DEBUGGER_FAST_RE.test(a))) {
      const mode = targetCmd.startsWith('deno') ? 'deno' : (targetCmd.startsWith('bun') ? 'bun' : 'none');
      if (hasNodeDebuggerArg(targetArgs, targetCmd.startsWith('node'), mode)) debuggedCmd = targetCmd;
    }
  }
  if (debuggedCmd !== null) {
    blockExecution(`You attempted to start ${debuggedCmd} with a debugging flag.`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
}

export function guardDirectCommandMode(ctx: ExecutionContext, isSyntheticShellBody = false): void {
  checkPriorityWatchAndShellGuards(ctx);
  const { cmdBasename, args, payload } = ctx;
  const unwrapped = payload.type === 'command' && isWrapperOrPmCommand(cmdBasename, true)
    ? unwrapShellWrapperChain(cmdBasename, args, true)
    : undefined;
  if (unwrapped?.truncated === true) {
    blockExecution(`Command wrapper chain exceeded maximum unwrapping depth (16).`, [`Simplify nested wrapper invocations before running.`]);
  }
  const targetCmd = unwrapped !== undefined ? unwrapped.cmdBasename : cmdBasename.toLowerCase();
  const targetArgs: string[] = unwrapped !== undefined && unwrapped.wasUnwrapped ? [...unwrapped.args] : args;
  const isDirectTarget = unwrapped === undefined || (!unwrapped.wasUnwrapped && targetCmd === cmdBasename.toLowerCase());
  if (!isDirectTarget) checkPriorityWatchAndShellGuards({ ...ctx, cmdBasename: targetCmd, args: targetArgs });

  if (TUI_COMMAND_SET.has(targetCmd) && !isTuiNonInteractiveForm(targetCmd.replace(/\.exe$/, ''), targetArgs)) {
    blockExecution(`You attempted to start an interactive TUI application (${targetCmd}).`, [
      `Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`,
      `Please use standard terminal commands (e.g. cat, grep, list_dir, view_file) instead.`,
    ]);
  }
  const checkCommandOrOverride = payload.type === 'command' || (payload.type === 'script' && payload.templateOverride !== undefined);
  const isPmBase = BODY_PM_WRAPPERS.has(stripWinCmdExt(targetCmd));
  if (checkCommandOrOverride && (!isDirectTarget || DEBUGGABLE_JS_CLI_SET.has(targetCmd) || isPmBase)) {
    checkDirectOrWrappedJsDebugger(cmdBasename, args, targetCmd, targetArgs, payload.type === 'command', isDirectTarget, isPmBase);
  }
  if (checkCommandOrOverride && PYTHON_CLI_SET.has(targetCmd) && hasPythonPdbArg(targetArgs)) {
    blockExecution(`You attempted to start Python with a debugger (-m pdb).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  if (checkCommandOrOverride && (targetCmd === 'perl' || targetCmd === 'perl.exe' || targetCmd === 'perl.cmd') && !isHelpOrVersion(targetCmd, targetArgs) && hasPerlDebuggerFlag(targetArgs)) {
    blockExecution(`You attempted to start ${targetCmd} with interactive debugger flag (-d).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  if (
    checkCommandOrOverride
    && DB_CLIENTS.has(targetCmd)
    && !isHelpOrVersion(targetCmd, targetArgs)
    && hasPipedDbPasswordPrompt(targetCmd.replace(/\.(?:exe|cmd)$/, ''), targetArgs)
  ) {
    blockExecution(`You attempted to start ${targetCmd} with an interactive prompt/debugger/shell flag.`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  const isReplCmd = REPL_COMMAND_SET.has(targetCmd);
  if (checkCommandOrOverride && (targetCmd === 'lua' || targetCmd === 'lua.exe') && hasLuaInteractiveFlag(targetArgs)) {
    blockExecution(`You attempted to start ${targetCmd} with interactive flag (-i/--interactive).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  const canStripDirectPhp = isDirectTarget && !isSyntheticShellBody && !(payload.stdin !== undefined && payload.stdin.length > 0);
  if (checkCommandOrOverride && !canStripDirectPhp && (targetCmd === 'php' || targetCmd === 'php.exe') && !isHelpOrVersion(targetCmd, targetArgs) && hasWrappedNonJsInteractiveFlag(targetCmd, targetArgs)) {
    blockExecution(`You attempted to start ${targetCmd} with interactive flag (-a/--interactive).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  if (!checkCommandOrOverride || (payload.stdin !== undefined && payload.stdin.length > 0) || !isReplCmd) return;
  // [INVARIANT]: Dry-run strip on a copy first so blocked naked invocations (e.g. `bash -i`) never emit contradictory healing logs or mutate payload.args.
  if (isDirectTarget && !isSyntheticShellBody) {
    const probeArgs = [...args];
    stripNonSshInteractiveFlags(cmdBasename, probeArgs, true);
    const blockReason = getReplBlockReason(targetCmd, probeArgs, true);
    if (blockReason !== null) {
      blockExecution(`You attempted to start an interactive REPL (${targetCmd} ${blockReason}).`, [
        `Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`,
        `If you meant to execute code, use the 'eval' payload type, provide a script, or pass 'stdin'.`,
      ]);
    }
    stripNonSshInteractiveFlags(cmdBasename, args, false, () => { payload.args = args; });
    payload.args = args;
    return;
  }
  const evalArgs = targetArgs;
  if (
    (JS_RUNTIME_CLI_SET.has(targetCmd) && hasJsPreDoubleDashInteractiveFlag(targetArgs, targetCmd))
    || hasWrappedNonJsInteractiveFlag(targetCmd, targetArgs)
  ) {
    blockExecution(`You attempted to start ${targetCmd} with interactive flag (-i/-a/--interactive).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  const blockReason = getReplBlockReason(targetCmd, evalArgs, true);
  if (blockReason !== null) {
    blockExecution(`You attempted to start an interactive REPL (${targetCmd} ${blockReason}).`, [
      `Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`,
      `If you meant to execute code, use the 'eval' payload type, provide a script, or pass 'stdin'.`,
    ]);
  }
}

export { encodeInlinePwshInvocation };
