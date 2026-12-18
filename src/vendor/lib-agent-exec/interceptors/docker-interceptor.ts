// @ts-nocheck
import {
  type ShellProgramIR,
  normalizePosixParamExpansions,
  parseShellProgram,
} from '../shell-ir/shell-parser.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';
import {
  COMPOSE_GLOBAL_VALUE_FLAGS,
  DOCKER_CMD_SET,
  DOCKER_COMPOSE_CMD_SET,
  EMPTY_DOCKER_FLAG_SET,
  DOCKER_LOGS_VALUE_FLAGS,
  KUBECTL_INTERACTIVE_SUBCMDS,
  KUBECTL_LOGS_VALUE_FLAGS,
  PRUNE_CATEGORY_SET,
  applyDockerWslRoutingAndTimeouts,
  extractKubectlContainerTarget,
  extractKubectlSubcommand,
  guardShellBodyDockerSubcmds,
  handleKubectlInterception,
  hasContainerLogsFollowFlag,
  hasDockerStartInteractiveFlag, hasDockerStatsNoStreamFlag,
  inspectLeadingDockerHelpAndFirstSub,
  normalizeDockerScoutListFlags,
  splitDockerMultiTargets,
  stripShortBoolFlagCluster,
  walkSubcommands,
} from './docker-lifecycle-guards.js';
import { extractDockerRunExecCommand, guardContainerCommandTarget, guardDockerTtyAndRepl } from './docker-tty-repl-guard.js';
import { hasKubectlHelpFlag } from './kubectl-interceptor.js';
import { stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { BODY_PM_WRAPPERS, findUnwrappedBodyCmdIndex, normalizeShellCmdToken, unwrapBodyPmWrapperTokens } from './repl-tui-constants.js';
import { hasSplitIdentifierToken, hasSubstAbutOrLineCont } from './system-eval-aliases.js';
import { type ExecutionContext } from './types.js';

const KUBECTL_CMD_SET: ReadonlySet<string> = new Set(['kubectl', 'kubectl.exe']);
const MULTI_TARGET_SUBCMD_SET: ReadonlySet<string> = new Set(['inspect', 'stop', 'start', 'restart', 'rm', 'rmi', 'kill', 'pause', 'unpause']);
const BUILDX_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['--builder']);
const SHORT_N_CLUSTER_RE = /^-[a-zA-Z]*n$/;

function findComposeProgressSpan(scanSlice: readonly string[]): { idx: number; count: number } | null {
  for (let i = 0; i < scanSlice.length; i++) {
    const a = scanSlice[i];
    if (a !== undefined && a.startsWith('--progress=')) return { idx: i, count: 1 };
    if (a === '--progress') return { idx: i, count: i + 1 < scanSlice.length ? 2 : 1 };
  }
  return null;
}

function injectPlainProgressIfMissing(args: string[], composeBuildIdx = -1, onSync?: () => void): void {
  const ddIdx = args.indexOf('--');
  const scanSlice = ddIdx === -1 ? args : args.slice(0, ddIdx);
  const existing = findComposeProgressSpan(scanSlice);
  if (existing !== null) {
    if (composeBuildIdx !== -1 && existing.idx > composeBuildIdx) {
      const moved = args.splice(existing.idx, existing.count);
      args.splice(composeBuildIdx, 0, ...moved);
      onSync?.();
    }
    return;
  }
  if (composeBuildIdx !== -1 && (ddIdx === -1 || composeBuildIdx < ddIdx)) {
    args.splice(composeBuildIdx, 0, '--progress=plain');
  } else if (ddIdx !== -1) {
    args.splice(ddIdx, 0, '--progress=plain');
  } else {
    args.push('--progress=plain');
  }
  onSync?.();
}

const SHORT_FOLLOW_CLUSTER_RE = /^-[a-eg-zA-Z]*f[a-zA-Z]*$/;
const SHORT_FOLLOW_HEAD_RE = /^-[a-zA-Z]+$/;
const SHORT_N_DIGITS_RE = /^-[a-zA-Z]*n\d+$/;
const WATCH_HEAD_RE = /^-[dVw]+$/;
const SHORT_W_EQ_FALSY_RE = /^-w=(?:false|0)$/i;
const DETACH_SHORT_RE = /^-[a-ce-zA-Z]*d[a-zA-Z]*$/;

function stripFollowFromLogsArgs(args: string[], startIdx: number, endIdx: number): { stripped: boolean; removedCount: number } {
  let stripped = false;
  let removedCount = 0;
  for (let i = endIdx - 1; i >= startIdx; i--) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    if (a === '-f' || a === '--follow' || (low.startsWith('--follow=') && low !== '--follow=false' && low !== '--follow=0') || (a.startsWith('-f=') && low !== '-f=false' && low !== '-f=0')) {
      args.splice(i, 1);
      stripped = true;
      removedCount++;
    } else {
      const cluster = stripShortBoolFlagCluster(a, 'f', SHORT_FOLLOW_HEAD_RE, 'n');
      if (cluster.changed) {
        if (cluster.nextTok === null) { args.splice(i, 1); removedCount++; }
        else args[i] = cluster.nextTok;
        stripped = true;
      }
    }
  }
  return { stripped, removedCount };
}

function handleDockerLogsCmd(cmdBasename: string, args: string[], ctx: ExecutionContext, resolvedLogsIdx?: number): void {
  const logsIdx = resolvedLogsIdx !== undefined && resolvedLogsIdx >= 0 ? resolvedLogsIdx : args.indexOf('logs');
  const startIdx = logsIdx !== -1 ? logsIdx + 1 : 0;
  const ddIdx = args.indexOf('--', startIdx);
  const endIdx = ddIdx === -1 ? args.length : ddIdx;
  const { stripped: strippedFollow, removedCount } = stripFollowFromLogsArgs(args, startIdx, endIdx);
  if (strippedFollow) {
    if (ctx.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: '${cmdBasename} logs -f' runs indefinitely and will cause a timeout. Automatically stripping '-f / --follow' flag... (Frictionless Recovery)${ANSI_RESET}`);
  }
  const postLogsEnd = endIdx - removedCount;
  let hasTailOrLimit = false;
  for (let i = startIdx; i < postLogsEnd; i++) {
    const a = args[i] ?? '';
    if (a === '--tail' || a.startsWith('--tail=') || a === '-n' || a.startsWith('-n=') || SHORT_N_DIGITS_RE.test(a) ||
      (i + 1 < postLogsEnd && SHORT_N_CLUSTER_RE.test(a)) ||
      a === '--since' || a.startsWith('--since=') || a === '--until' || a.startsWith('--until=')) {
      hasTailOrLimit = true;
      break;
    }
  }
  if (!hasTailOrLimit) {
    if (logsIdx !== -1) args.splice(logsIdx + 1, 0, '--tail', '1000');
    else args.push('--tail', '1000');
    if (ctx.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: '${cmdBasename} logs' called without a limit. Automatically appending '--tail 1000' to prevent output from exceeding maxBuffer... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

function stripWatchFromComposeUpArgs(args: string[], composeSubIdx: number, endIdx: number): boolean {
  let strippedWatch = false;
  for (let i = endIdx - 1; i > composeSubIdx; i--) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--watch' || a === '-w' || (a.startsWith('--watch=') && a.toLowerCase() !== '--watch=false' && a !== '--watch=0') || (a.startsWith('-w=') && !SHORT_W_EQ_FALSY_RE.test(a))) {
      args.splice(i, 1);
      strippedWatch = true;
    } else {
      const cluster = stripShortBoolFlagCluster(a, 'w', WATCH_HEAD_RE);
      if (cluster.changed) {
        if (cluster.nextTok === null) args.splice(i, 1);
        else args[i] = cluster.nextTok;
        strippedWatch = true;
      }
    }
  }
  return strippedWatch;
}

function guardDockerComposeSubcmd(
  ctx: ExecutionContext,
  args: string[],
  composeSubCmd: string | undefined,
  composeSubIdx: number,
): void {
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  if (composeSubCmd === 'up') {
    const subStart = Math.max(0, composeSubIdx + 1);
    const ddIdx = args.indexOf('--', subStart);
    const scanEnd = ddIdx === -1 ? args.length : ddIdx;
    let hasDetach = false;
    let hasWatchCandidate = false;
    for (let i = subStart; i < scanEnd; i++) {
      const a = args[i] ?? '';
      if (!hasDetach && (a === '-d' || a === '--detach' || a === '--detach=true' || (!a.startsWith('--') && DETACH_SHORT_RE.test(a)))) {
        hasDetach = true;
      }
      if (!hasWatchCandidate && (a === '-w' || a === '--watch' || a.startsWith('--watch=') || (a.startsWith('-') && !a.startsWith('--') && a.includes('w')))) {
        hasWatchCandidate = true;
      }
      if (hasDetach && hasWatchCandidate) break;
    }
    if (!hasDetach) {
      if (ddIdx !== -1) args.splice(ddIdx, 0, '-d');
      else args.push('-d');
      syncArgs();
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker compose up' was called without '-d' or '--detach'. Automatically appending '-d' flag to prevent indefinite blocking... (Frictionless Recovery)${ANSI_RESET}`);
    }
    if (hasWatchCandidate) {
      const postDdIdx = hasDetach ? ddIdx : (ddIdx === -1 ? -1 : ddIdx + 1);
      const endIdx = postDdIdx === -1 ? args.length : postDdIdx;
      if (stripWatchFromComposeUpArgs(args, composeSubIdx, endIdx)) {
        syncArgs();
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker compose up --watch' runs indefinitely and will cause a timeout. Automatically stripping '--watch / -w' flag... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    return;
  }
  if (composeSubCmd === 'watch') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker compose watch' runs indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`);
    logWarn(`   Please run this command manually in a separate terminal if you need live syncing.`);
    process.exit(1);
  }
  if (composeSubCmd === 'wait' || composeSubCmd === 'attach' || composeSubCmd === 'events') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker compose ${composeSubCmd}' blocks or streams indefinitely. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (composeSubCmd === 'stats' || composeSubCmd === 'rm') {
    const subDdIdx = args.indexOf('--', Math.max(0, composeSubIdx + 1));
    const subScanEnd = subDdIdx === -1 ? args.length : subDdIdx;
    const postSubArgs = composeSubIdx >= 0 ? args.slice(composeSubIdx + 1, subScanEnd) : args.slice(0, subScanEnd);
    if (composeSubCmd === 'stats' && !hasDockerStatsNoStreamFlag(postSubArgs)) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker compose stats' blocks or streams indefinitely. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      process.exit(1);
    }
    if (composeSubCmd === 'rm' && !postSubArgs.some(a => a === '--force' || SHORT_FOLLOW_CLUSTER_RE.test(a))) {
      if (subDdIdx !== -1) args.splice(subDdIdx, 0, '-f');
      else args.push('-f');
      syncArgs();
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker compose rm' asks for confirmation. Automatically appending '-f' flag to prevent indefinite blocking... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}

function guardDockerPrune(
  args: string[],
  isDockerCmd: boolean,
  subCmd: string | undefined,
  secondSubPos: string | undefined,
  isBuildxPlugin: boolean,
  buildxSubCmd: string | undefined,
  preArgs: readonly string[],
  syncArgs: () => void,
): void {
  const needsSubPrune = isDockerCmd && subCmd !== undefined && PRUNE_CATEGORY_SET.has(subCmd) && secondSubPos === 'prune';
  const needsBuildxPrune = isBuildxPlugin && buildxSubCmd === 'prune';
  if ((!needsSubPrune && !needsBuildxPrune) || preArgs.some(a => a === '--force' || SHORT_FOLLOW_CLUSTER_RE.test(a))) return;
  const ddIdx = args.indexOf('--');
  if (ddIdx !== -1) args.splice(ddIdx, 0, '-f');
  else args.push('-f');
  syncArgs();
  const label = needsSubPrune ? subCmd : 'buildx';
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker ${label} prune' asks for confirmation. Automatically injecting '-f' to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
}

function guardNonInteractiveDockerSubcmds(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  subCmd: string | undefined,
  composeSubCmd: string | undefined,
  composeSubIdx: number,
  buildxSubCmd: string | undefined,
  containerSubCmd: string | undefined,
  secondSubPos: string | undefined,
  resolvedLogsIdx: number,
  isComposePlugin: boolean,
  isBuildxPlugin: boolean,
  isDockerCmd: boolean,
  isComposeCmd: boolean,
  stdin: string | undefined,
): void {
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  const targetSub = isDockerCmd && subCmd === 'container' ? containerSubCmd : subCmd;
  if (isDockerCmd && subCmd === 'login') {
    const hasUsername = args.some(a => a === '-u' || a === '--username' || a.startsWith('--username=') || a.startsWith('-u=') || (a.startsWith('-u') && !a.startsWith('--') && a.length > 2));
    const hasPasswordStdin = args.includes('--password-stdin');
    const hasPasswordFlag = args.some(a => a === '-p' || a === '--password' || a.startsWith('--password=') || a.startsWith('-p=') || (a.startsWith('-p') && !a.startsWith('--') && a.length > 2));
    if (!hasUsername && !hasPasswordStdin) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login' called without credentials (-u or --password-stdin).${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      logWarn(`   Because 'agent-exec.ts' is non-interactive, this will hang waiting for a username. Blocking execution.`);
      process.exit(1);
    }
    if (hasPasswordStdin && (stdin === undefined || stdin.trim().length === 0)) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login --password-stdin' requires credentials via stdin.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      logWarn(`   You provided the flag but no valid 'stdin' payload. Blocking execution to prevent hanging.`);
      process.exit(1);
    }
    if (!hasPasswordStdin && !hasPasswordFlag) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login' without --password or --password-stdin will prompt for a password interactively. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      process.exit(1);
    }
  }
  let cachedDdIdx: number | undefined;
  let cachedPreArgs: readonly string[] | undefined;
  const getDdIdx = (): number => (cachedDdIdx ??= args.indexOf('--'));
  const getPreArgs = (): readonly string[] => (cachedPreArgs ??= getDdIdx() === -1 ? args : args.slice(0, getDdIdx()));

  if (isDockerCmd && subCmd === 'plugin' && secondSubPos === 'install' && !getPreArgs().includes('--grant-all-permissions')) {
    const ddIdx = getDdIdx();
    if (ddIdx !== -1) args.splice(ddIdx, 0, '--grant-all-permissions');
    else args.push('--grant-all-permissions');
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker plugin install' asks for confirmation. Automatically injecting '--grant-all-permissions'... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (isDockerCmd && targetSub === 'start' && hasDockerStartInteractiveFlag(args, resolvedLogsIdx)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker start' with interactive/attach flags will hang indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (isDockerCmd && targetSub === 'attach') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker attach' inherently connects stdio to the container and hangs in non-interactive modes. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (isDockerCmd && !isComposePlugin && (targetSub === 'events' || targetSub === 'wait' || (subCmd === 'system' && secondSubPos === 'events') || (targetSub === 'stats' && !hasDockerStatsNoStreamFlag(getPreArgs())))) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker ${targetSub}' runs indefinitely or blocks execution. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }

  const isComposeOrPlugin = isComposePlugin || isComposeCmd;
  if ((isDockerCmd && !isComposePlugin && targetSub === 'logs') || (isComposeOrPlugin && composeSubCmd === 'logs')) {
    handleDockerLogsCmd(cmdBasename, args, ctx, resolvedLogsIdx);
  }
  if (isComposeOrPlugin) guardDockerComposeSubcmd(ctx, args, composeSubCmd, composeSubIdx);
  if (isDockerCmd && (secondSubPos === 'prune' || (isBuildxPlugin && buildxSubCmd === 'prune'))) {
    guardDockerPrune(args, isDockerCmd, subCmd, secondSubPos, isBuildxPlugin, buildxSubCmd, getPreArgs(), syncArgs);
  }
}

export function dockerInterceptor(ctx: ExecutionContext): void {
  const { cmdBasename, args, payload } = ctx;
  const lowerCmd = cmdBasename.toLowerCase();
  if (KUBECTL_CMD_SET.has(lowerCmd)) {
    handleKubectlInterception(args, ctx);
    return;
  }

  const isDockerCmd = DOCKER_CMD_SET.has(lowerCmd);
  const isComposeCmd = DOCKER_COMPOSE_CMD_SET.has(lowerCmd);
  if (!isDockerCmd && !isComposeCmd) return;
  const helpOrFirst = inspectLeadingDockerHelpAndFirstSub(args, isComposeCmd);
  if (helpOrFirst.isHelp) return;

  const firstInfo = { sub: helpOrFirst.firstSub, idx: helpOrFirst.firstIdx };
  const subCmd = isDockerCmd ? firstInfo.sub : undefined;
  const isComposePlugin = isDockerCmd && subCmd === 'compose';
  const isBuildxPlugin = isDockerCmd && subCmd === 'buildx';

  const composeInfo = isComposePlugin
    ? walkSubcommands(args, firstInfo.idx + 1, COMPOSE_GLOBAL_VALUE_FLAGS)
    : (isComposeCmd ? firstInfo : { sub: undefined, idx: -1 });
  const composeSubCmd = composeInfo.sub;
  const buildxSubCmd = isBuildxPlugin
    ? walkSubcommands(args, firstInfo.idx + 1, BUILDX_VALUE_FLAG_SET).sub
    : undefined;
  const secondInfo = (isDockerCmd && subCmd !== undefined && (PRUNE_CATEGORY_SET.has(subCmd) || subCmd === 'plugin'))
    ? walkSubcommands(args, firstInfo.idx + 1, EMPTY_DOCKER_FLAG_SET)
    : { sub: undefined, idx: -1 };
  const secondSubPos = secondInfo.sub;
  const containerSubCmd = subCmd === 'container' ? secondSubPos : undefined;

  const isDockerBuild = (isDockerCmd && subCmd === 'build') ||
    (isBuildxPlugin && buildxSubCmd === 'build') ||
    ((isComposeCmd || isComposePlugin) && composeSubCmd === 'build');
  if (isDockerBuild) {
    const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
    const composeBuildIdx = (isComposeCmd || isComposePlugin) && composeSubCmd === 'build' ? composeInfo.idx : -1;
    injectPlainProgressIfMissing(args, composeBuildIdx, syncArgs);
  }

  const isDockerScout = isDockerCmd && subCmd === 'scout';
  if (isDockerScout) normalizeDockerScoutListFlags(args, firstInfo.idx, ctx);
  if (!lowerCmd.startsWith('podman')) {
    applyDockerWslRoutingAndTimeouts(ctx, isDockerBuild, isDockerScout, helpOrFirst.hasHostFlag);
  }

  const isComposeOrPlugin = isComposePlugin || isComposeCmd;
  const resolvedLogsIdx = isComposeOrPlugin
    ? composeInfo.idx
    : (subCmd === 'container' ? secondInfo.idx : firstInfo.idx);
  guardNonInteractiveDockerSubcmds(
    ctx, cmdBasename, args, subCmd, composeSubCmd, composeInfo.idx,
    buildxSubCmd, containerSubCmd, secondSubPos, resolvedLogsIdx,
    isComposePlugin, isBuildxPlugin, isDockerCmd, isComposeCmd, payload.stdin,
  );

  const targetMultiSub = subCmd === 'container' ? containerSubCmd : subCmd;
  const targetMultiIdx = subCmd === 'container' ? secondInfo.idx : firstInfo.idx;
  if (isDockerCmd && !isComposePlugin && !isBuildxPlugin && targetMultiSub !== undefined && MULTI_TARGET_SUBCMD_SET.has(targetMultiSub)) {
    splitDockerMultiTargets(args, targetMultiSub, ctx, targetMultiIdx);
  }

  const isContainerExec = (isDockerCmd && !isComposePlugin && (subCmd === 'run' || subCmd === 'exec' || (subCmd === 'container' && (containerSubCmd === 'run' || containerSubCmd === 'exec')))) ||
    (isComposeOrPlugin && (composeSubCmd === 'run' || composeSubCmd === 'exec'));
  if (isContainerExec) {
    const runExecIdx = isComposeOrPlugin ? composeInfo.idx : (subCmd === 'container' ? secondInfo.idx : firstInfo.idx);
    guardDockerTtyAndRepl(ctx, isComposeOrPlugin && composeSubCmd === 'exec', isComposeOrPlugin && composeSubCmd === 'run', runExecIdx >= 0 ? runExecIdx : undefined);
  }
}

const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat)$/;
const BODY_CONTAINER_FAST_RE = /\b(?:docker|docker-compose|podman|podman-compose|kubectl)\b/i;
const BODY_CONTAINER_OBFUSCATED_RE_G = /['"\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;
const BODY_CONTAINER_PWSH_OBFUSCATED_RE_G = /['"`\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;

function normalizeContainerCmdBase(tok: string): string {
  const norm = normalizeShellCmdToken(tok);
  const lastSep = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  const slashed = (lastSep !== -1 ? norm.slice(lastSep + 1) : norm).toLowerCase();
  return slashed.endsWith('.exe') || slashed.endsWith('.cmd') || slashed.endsWith('.bat') ? slashed.replace(WIN_EXEC_EXT_RE, '') : slashed;
}

function hasContainerLiteralOrSplitCandidate(text: string, isPwsh: boolean): boolean {
  if (BODY_CONTAINER_FAST_RE.test(text) || (!isPwsh && (text.includes("$'") || text.includes('$"')))) return true;
  if (!(text.includes("'") || text.includes('"') || text.includes('\\') || text.includes('$') || (isPwsh && text.includes('`')))) return false;
  return hasSplitIdentifierToken(text, isPwsh, false)
    && BODY_CONTAINER_FAST_RE.test(text.replace(isPwsh ? BODY_CONTAINER_PWSH_OBFUSCATED_RE_G : BODY_CONTAINER_OBFUSCATED_RE_G, ''));
}

function shouldParseContainerBody(text: string, isPwsh: boolean): boolean {
  if (hasContainerLiteralOrSplitCandidate(text, isPwsh)) return true;
  if (!hasSubstAbutOrLineCont(text, isPwsh)) return false;
  const quickNorm = isPwsh
    ? stripPwshNonDelimBacktickEscapes(stripPwshLineContinuations(text))
    : normalizePosixParamExpansions(stripPosixLineContinuations(text));
  return hasContainerLiteralOrSplitCandidate(quickNorm, isPwsh);
}

function guardSingleContainerSegment(tokens: readonly string[], hasStdin: boolean, onContainerInnerBody?: (base: string, args: readonly string[]) => void): void {
  const cmdIdx = findUnwrappedBodyCmdIndex(tokens);
  if (cmdIdx >= tokens.length) return;
  let effectiveTokens: readonly string[] = cmdIdx === 0 ? tokens : tokens.slice(cmdIdx);
  let base = normalizeContainerCmdBase(effectiveTokens[0] ?? '');
  if (BODY_PM_WRAPPERS.has(base)) {
    const pm = unwrapBodyPmWrapperTokens(effectiveTokens);
    if (pm === null) return;
    const postTokens = [pm.base, ...pm.args];
    const postIdx = findUnwrappedBodyCmdIndex(postTokens);
    effectiveTokens = postIdx === 0 ? postTokens : postTokens.slice(postIdx);
    if (effectiveTokens.length === 0) return;
    base = normalizeContainerCmdBase(effectiveTokens[0] ?? '');
  }
  const isKubectl = base === 'kubectl';
  const isDockerCmd = !isKubectl && DOCKER_CMD_SET.has(base);
  const isComposeCmd = !isKubectl && !isDockerCmd && DOCKER_COMPOSE_CMD_SET.has(base);
  if (!isKubectl && !isDockerCmd && !isComposeCmd) return;
  const segArgs = effectiveTokens.slice(1);
  if (isKubectl) {
    const sub = extractKubectlSubcommand(segArgs);
    if (sub === undefined) return;
    if (hasKubectlHelpFlag(segArgs, sub)) return;
    if (KUBECTL_INTERACTIVE_SUBCMDS.has(sub.subCmd) || (sub.subCmd === 'logs' && hasContainerLogsFollowFlag(segArgs, KUBECTL_LOGS_VALUE_FLAGS, sub.idx + 1))) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'kubectl ${sub.subCmd}' is interactive or streams indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      process.exit(1);
    }
    if (sub.subCmd === 'exec' || sub.subCmd === 'run') {
      const tgt = extractKubectlContainerTarget(segArgs, sub);
      if (tgt !== null) guardContainerCommandTarget(tgt.containerCmd, tgt.containerCmdArgs, hasStdin, `kubectl ${sub.subCmd}`);
      onContainerInnerBody?.('kubectl', segArgs);
    }
    return;
  }
  const { isHelp, firstSub, firstIdx } = inspectLeadingDockerHelpAndFirstSub(segArgs, isComposeCmd);
  if (isHelp || firstSub === undefined) return;
  const isComposePlugin = !isComposeCmd && firstSub === 'compose';
  const composeSub = isComposePlugin ? walkSubcommands(segArgs, firstIdx + 1, COMPOSE_GLOBAL_VALUE_FLAGS) : (isComposeCmd ? { sub: firstSub, idx: firstIdx } : { sub: undefined, idx: -1 });
  const containerSub = firstSub === 'container' || firstSub === 'system' ? walkSubcommands(segArgs, firstIdx + 1, EMPTY_DOCKER_FLAG_SET) : undefined;
  const effSub = isComposePlugin || isComposeCmd ? composeSub.sub : (containerSub?.sub ?? firstSub);
  const logsSubIdx = isComposePlugin || isComposeCmd ? composeSub.idx : (containerSub?.idx ?? firstIdx);
  if (effSub === 'attach' || effSub === 'events' || effSub === 'wait' || ((isComposeCmd || isComposePlugin) && effSub === 'watch') || (effSub === 'stats' && !hasDockerStatsNoStreamFlag(segArgs)) || (effSub === 'logs' && hasContainerLogsFollowFlag(segArgs, DOCKER_LOGS_VALUE_FLAGS, logsSubIdx + 1))) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${base} ${effSub}' blocks or streams indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  guardShellBodyDockerSubcmds(base, segArgs, firstSub, firstIdx, isComposeCmd, isComposePlugin, composeSub, effSub, hasStdin, containerSub?.idx);
  if (effSub === 'run' || effSub === 'exec') {
    const parsed = extractDockerRunExecCommand(segArgs, logsSubIdx >= 0 ? logsSubIdx : undefined);
    if (parsed !== null) guardContainerCommandTarget(parsed.containerCmd, parsed.containerCmdArgs, hasStdin, `${base} ...`);
    onContainerInnerBody?.(base, segArgs);
  }
}

export function guardContainerCommandsInShellBody(
  rawBody: string,
  _spans: readonly { start: number; end: number }[],
  hasStdin: boolean,
  onContainerInnerBody?: (base: string, args: readonly string[]) => void,
  isPwsh = false,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
): void {
  if (!shouldParseContainerBody(rawBody, isPwsh)) return;
  const ir = typeof irOrProvider === 'function' ? irOrProvider() : (irOrProvider ?? parseShellProgram(rawBody, isPwsh ? 'pwsh' : 'posix'));
  const hasDollarQ = !isPwsh && (rawBody.includes("$'") || rawBody.includes('$"'));
  if (!hasDollarQ && !hasContainerLiteralOrSplitCandidate(ir.normalizedBody, isPwsh)) return;
  const visitIr = (curIr: ShellProgramIR, irDepth: number): void => {
    const curPwsh = curIr.dialect === 'pwsh';
    for (const seg of curIr.segments) {
      if (seg.argv.length > 0 && (hasContainerLiteralOrSplitCandidate(seg.rawText, curPwsh) || seg.argv.some(a => BODY_CONTAINER_FAST_RE.test(a)))) {
        guardSingleContainerSegment(seg.argv, hasStdin, onContainerInnerBody);
      }
    }
    if (irDepth >= 4) return;
    for (const nested of curIr.nestedSources) {
      if (nested.kind !== 'heredoc' && shouldParseContainerBody(nested.code, nested.dialect === 'pwsh')) {
        visitIr(parseShellProgram(nested.code, nested.dialect), irDepth + 1);
      }
    }
  };
  visitIr(ir, 0);
}
