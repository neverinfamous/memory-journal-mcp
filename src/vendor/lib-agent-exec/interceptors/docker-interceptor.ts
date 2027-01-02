// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';
import {
  BUILDX_VALUE_FLAG_SET,
  COMPOSE_GLOBAL_VALUE_FLAGS,
  DOCKER_CMD_SET,
  DOCKER_COMPOSE_CMD_SET,
  EMPTY_DOCKER_FLAG_SET,
  PRUNE_CATEGORY_SET,
  applyDockerWslRoutingAndTimeouts,
  handleKubectlInterception,
  hasDockerPluginGrantAllPermissions,
  hasDockerStartInteractiveFlag, hasDockerStatsNoStreamFlag,
  inspectLeadingDockerHelpAndFirstSub,
  isComposeNonBlockingUpArg,
  isDockerForceArg,
  normalizeDockerScoutListFlags,
  splitDockerMultiTargets,
  stripShortBoolFlagCluster,
  walkSubcommands,
} from './docker-lifecycle-guards.js';
import { guardDockerTtyAndRepl } from './docker-tty-repl-guard.js';
import { type ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';

export { guardContainerCommandsInShellBody } from './docker-body-guards.js';

const KUBECTL_CMD_SET: ReadonlySet<string> = new Set(['kubectl', 'kubectl.exe', 'kubectl.cmd', 'kubectl.bat']);
const MULTI_TARGET_SUBCMD_SET: ReadonlySet<string> = new Set(['inspect', 'stop', 'start', 'restart', 'rm', 'rmi', 'kill', 'pause', 'unpause']);
const SHORT_N_CLUSTER_RE = /^-[a-zA-Z]*n$/;

function findComposeProgressSpan(scanSlice: readonly string[]): { idx: number; count: number } | null {
  for (let i = 0; i < scanSlice.length; i++) {
    const a = scanSlice[i];
    if (a !== undefined && a.startsWith('--progress=')) return { idx: i, count: 1 };
    if (a === '--progress') return { idx: i, count: i + 1 < scanSlice.length ? 2 : 1 };
  }
  return null;
}

// [INVARIANT]: docker compose requires --progress before the build subcommand (composeBuildIdx), so trailing --progress flags are relocated ahead of it.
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

const SHORT_FOLLOW_HEAD_RE = /^-[a-zA-Z]+$/;
const SHORT_N_DIGITS_RE = /^-[a-zA-Z]*n\d+$/;
const WATCH_HEAD_RE = /^-[dVwy]+$/;
const SHORT_W_EQ_FALSY_RE = /^-w=(?:false|0)$/i;

function stripFollowFromLogsArgs(args: string[], startIdx: number, endIdx: number): { stripped: boolean; removedCount: number } {
  const ops: Array<{ idx: number; next: string | null }> = [];
  for (let i = startIdx; i < endIdx; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    if (a === '-f' || a === '--follow' || ((low.startsWith('--follow=') || a.startsWith('-f=')) && low !== '--follow=false' && low !== '--follow=0' && low !== '--follow=no' && low !== '--follow=off' && low !== '-f=false' && low !== '-f=0' && low !== '-f=no' && low !== '-f=off')) {
      ops.push({ idx: i, next: null });
      continue;
    }
    if (a === '--tail' || a === '-n' || a === '--since' || a === '--until') { i++; continue; }
    const cluster = stripShortBoolFlagCluster(a, 'f', SHORT_FOLLOW_HEAD_RE, 'n');
    if (cluster.changed) {
      ops.push({ idx: i, next: cluster.nextTok });
    }
  }
  let removedCount = 0;
  for (let k = ops.length - 1; k >= 0; k--) {
    const op = ops[k];
    if (op === undefined) continue;
    if (op.next === null) { args.splice(op.idx, 1); removedCount++; }
    else args[op.idx] = op.next;
  }
  return { stripped: ops.length > 0, removedCount };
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
      if (!hasDetach && isComposeNonBlockingUpArg(a)) hasDetach = true;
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
    exitBlockedInterceptor(1);
  }
  if (composeSubCmd === 'wait' || composeSubCmd === 'attach' || composeSubCmd === 'events') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker compose ${composeSubCmd}' blocks or streams indefinitely. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  if (composeSubCmd === 'stats' || composeSubCmd === 'rm') {
    const startIdx = composeSubIdx >= 0 ? composeSubIdx + 1 : 0;
    const subDdIdx = args.indexOf('--', startIdx);
    const subScanEnd = subDdIdx === -1 ? args.length : subDdIdx;
    if (composeSubCmd === 'stats' && !hasDockerStatsNoStreamFlag(args, startIdx)) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker compose stats' blocks or streams indefinitely. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      exitBlockedInterceptor(1);
    }
    if (composeSubCmd === 'rm') {
      let hasForce = false;
      for (let i = startIdx; i < subScanEnd; i++) {
        const a = args[i];
        if (a !== undefined && isDockerForceArg(a)) { hasForce = true; break; }
      }
      if (!hasForce) {
        if (subDdIdx !== -1) args.splice(subDdIdx, 0, '-f');
        else args.push('-f');
        syncArgs();
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker compose rm' asks for confirmation. Automatically appending '-f' flag to prevent indefinite blocking... (Frictionless Recovery)${ANSI_RESET}`);
      }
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
  pruneSubIdx: number,
  syncArgs: () => void,
): void {
  const needsSubPrune = isDockerCmd && subCmd !== undefined && PRUNE_CATEGORY_SET.has(subCmd) && secondSubPos === 'prune';
  const needsBuildxPrune = isBuildxPlugin && buildxSubCmd === 'prune';
  if (!needsSubPrune && !needsBuildxPrune) return;
  if (pruneSubIdx >= 0 && pruneSubIdx < preArgs.length && preArgs.slice(pruneSubIdx + 1).some(isDockerForceArg)) return;
  const ddIdx = args.indexOf('--');
  if (ddIdx !== -1) args.splice(ddIdx, 0, '-f');
  else args.push('-f');
  syncArgs();
  const label = needsSubPrune ? subCmd : 'buildx';
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'docker ${label} prune' asks for confirmation. Automatically injecting '-f' to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
}

function guardDockerLogin(preArgs: readonly string[], stdin: string | undefined, loginIdx: number): void {
  let hasUsername = false;
  let hasPasswordStdin = false;
  let hasPasswordFlag = false;
  const start = loginIdx >= 0 ? loginIdx + 1 : 0;
  for (let i = start; i < preArgs.length; i++) {
    const a = preArgs[i] ?? '';
    if (a === '-u' || a === '--username') { if (i + 1 < preArgs.length) hasUsername = true; i++; continue; }
    if (a.startsWith('--username=') || a.startsWith('-u=') || (a.startsWith('-u') && !a.startsWith('--') && a.length > 2)) { hasUsername = true; continue; }
    if (a === '--password-stdin') { hasPasswordStdin = true; continue; }
    if (a === '-p' || a === '--password') { if (i + 1 < preArgs.length) hasPasswordFlag = true; i++; continue; }
    if (a.startsWith('--password=') || a.startsWith('-p=') || (a.startsWith('-p') && !a.startsWith('--') && a.length > 2)) { hasPasswordFlag = true; continue; }
  }
  if (!hasUsername && !hasPasswordStdin) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login' called without credentials (-u or --password-stdin).${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, this will hang waiting for a username. Blocking execution.`);
    exitBlockedInterceptor(1);
  }
  if (hasPasswordStdin && (stdin === undefined || stdin.trim().length === 0)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login --password-stdin' requires credentials via stdin.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   You provided the flag but no valid 'stdin' payload. Blocking execution to prevent hanging.`);
    exitBlockedInterceptor(1);
  }
  if (!hasPasswordStdin && !hasPasswordFlag) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker login' without --password or --password-stdin will prompt for a password interactively. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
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
  firstSubIdx: number,
  secondSubIdx: number,
  buildxSubIdx: number,
): void {
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  const targetSub = isDockerCmd && subCmd === 'container' ? containerSubCmd : subCmd;
  let cachedDdIdx: number | undefined;
  let cachedPreArgs: readonly string[] | undefined;
  const getDdIdx = (): number => (cachedDdIdx ??= args.indexOf('--'));
  const getPreArgs = (): readonly string[] => (cachedPreArgs ??= getDdIdx() === -1 ? args : args.slice(0, getDdIdx()));

  if (isDockerCmd && subCmd === 'login') guardDockerLogin(getPreArgs(), stdin, firstSubIdx);

  if (isDockerCmd && subCmd === 'plugin' && secondSubPos === 'install' && !hasDockerPluginGrantAllPermissions(getPreArgs(), secondSubIdx + 1)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker plugin install' without '--grant-all-permissions' prompts interactively for host privileges.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Refusing to auto-inject '--grant-all-permissions'; pass it explicitly only after user approval.`);
    exitBlockedInterceptor(1);
  }
  if (isDockerCmd && targetSub === 'start' && hasDockerStartInteractiveFlag(args, resolvedLogsIdx)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker start' with interactive/attach flags will hang indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  if (isDockerCmd && targetSub === 'attach') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker attach' inherently connects stdio to the container and hangs in non-interactive modes. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  if (isDockerCmd && !isComposePlugin && (targetSub === 'events' || targetSub === 'wait' || (subCmd === 'system' && secondSubPos === 'events') || (targetSub === 'stats' && !hasDockerStatsNoStreamFlag(getPreArgs(), resolvedLogsIdx + 1)))) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'docker ${subCmd === 'system' && secondSubPos === 'events' ? 'system events' : targetSub}' runs indefinitely or blocks execution. Blocking execution to prevent hanging.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }

  const isComposeOrPlugin = isComposePlugin || isComposeCmd;
  if ((isDockerCmd && !isComposePlugin && targetSub === 'logs') || (isComposeOrPlugin && composeSubCmd === 'logs')) {
    handleDockerLogsCmd(cmdBasename, args, ctx, resolvedLogsIdx);
  }
  if (isComposeOrPlugin) guardDockerComposeSubcmd(ctx, args, composeSubCmd, composeSubIdx);
  if (isDockerCmd && (secondSubPos === 'prune' || (isBuildxPlugin && buildxSubCmd === 'prune'))) {
    const pruneSubIdx = isBuildxPlugin && buildxSubCmd === 'prune' ? buildxSubIdx : secondSubIdx;
    guardDockerPrune(args, isDockerCmd, subCmd, secondSubPos, isBuildxPlugin, buildxSubCmd, getPreArgs(), pruneSubIdx, syncArgs);
  }
}

// [SIDE-EFFECT]: Mutates `args`/`payload` in place, applies Win32 WSL2 routing/timeouts (skipped for podman), and exits on interactive subcommands.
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
  const buildxInfo = isBuildxPlugin
    ? walkSubcommands(args, firstInfo.idx + 1, BUILDX_VALUE_FLAG_SET)
    : { sub: undefined, idx: -1 };
  const buildxSubCmd = buildxInfo.sub;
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
    if (!lowerCmd.startsWith('podman')) injectPlainProgressIfMissing(args, composeBuildIdx, syncArgs); // [INVARIANT]: podman/buildah reject `--progress`.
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
    firstInfo.idx, secondInfo.idx, buildxInfo.idx,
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
