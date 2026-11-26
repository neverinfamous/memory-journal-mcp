// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import {
  DOCKER_GLOBAL_VALUE_FLAGS,
  applyDockerWslRoutingAndTimeouts,
  handleKubectlInterception,
  splitDockerMultiTargets,
} from './docker-lifecycle-guards.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue, guardDockerTtyAndRepl } from './docker-tty-repl-guard.js';
import { type ExecutionContext } from './types.js';

const DOCKER_CMD_SET: ReadonlySet<string> = new Set(['docker', 'docker.exe', 'docker.bat']);
const DOCKER_COMPOSE_CMD_SET: ReadonlySet<string> = new Set(['docker-compose', 'docker-compose.exe', 'docker-compose.bat']);
const KUBECTL_CMD_SET: ReadonlySet<string> = new Set(['kubectl', 'kubectl.exe']);
const COMPOSE_GLOBAL_VALUE_FLAGS = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--progress', '--ansi']);
const PRUNE_CATEGORY_SET: ReadonlySet<string> = new Set(['system', 'image', 'volume', 'network', 'container', 'builder']);
const MULTI_TARGET_SUBCMD_SET: ReadonlySet<string> = new Set(['inspect', 'stop', 'start', 'restart', 'rm', 'rmi', 'kill', 'pause', 'unpause']);
const BUILDX_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['--builder']);
const EMPTY_DOCKER_FLAG_SET: ReadonlySet<string> = new Set();

function inspectLeadingDockerHelpAndFirstSub(
  args: readonly string[],
  isComposeCmd: boolean,
): { isHelp: boolean; firstSub: string | undefined; firstIdx: number } {
  let firstSub: string | undefined;
  let firstIdx = -1;
  let inRunOrExec = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || (firstSub === undefined && a === '-h')) return { isHelp: true, firstSub, firstIdx };
    const activeFlags = inRunOrExec
      ? DOCKER_VALUE_FLAG_SET
      : ((isComposeCmd || firstSub === 'compose') ? COMPOSE_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS);
    if (activeFlags.has(a) || (inRunOrExec && absorbsNextDockerShortValue(a))) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (inRunOrExec) return { isHelp: false, firstSub, firstIdx };
    if (firstSub === undefined) {
      firstSub = a;
      firstIdx = i;
      if (a === 'run' || a === 'exec') inRunOrExec = true;
      continue;
    }
    if ((firstSub === 'container' || firstSub === 'compose') && (a === 'run' || a === 'exec')) {
      inRunOrExec = true;
    }
  }
  return { isHelp: false, firstSub, firstIdx };
}

function walkSubcommands(args: readonly string[], startIdx: number, valueFlags: ReadonlySet<string>): { sub: string | undefined; idx: number } {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return { sub: a, idx: i };
  }
  return { sub: undefined, idx: -1 };
}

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

const SHORT_FOLLOW_CLUSTER_RE = /^-[a-zA-Z]*f[a-zA-Z]*$/;
const SHORT_FOLLOW_EQ_RE = /^(-[a-zA-Z]+)f=(.*)$/;
const FALSY_BOOL_VAL_RE = /^(?:false|0)$/i;
const SHORT_N_DIGITS_RE = /^-n\d+$/;
const SHORT_FLAGS_EQ_RE = /^-[a-zA-Z]+=/;
const SHORT_IA_BEFORE_EQ_RE = /[ia]/;
const SHORT_IA_CLUSTER_RE = /^-[a-zA-Z]*[ia][a-zA-Z]*$/;
const WATCH_CLUSTER_RE = /^-[dVw]*w[dVw]*$/;
const WATCH_CLUSTER_EQ_RE = /^(-[dVw]+)w=(.*)$/;
const SHORT_W_EQ_FALSY_RE = /^-w=(?:false|0)$/i;
const DETACH_SHORT_RE = /^-[a-zA-Z]*d[a-zA-Z]*$/;

function stripFollowFromLogsArgs(args: string[], startIdx: number, endIdx: number): { stripped: boolean; removedCount: number } {
  let stripped = false;
  let removedCount = 0;
  for (let i = endIdx - 1; i >= startIdx; i--) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    if (a === '-f' || a === '--follow' || (low.startsWith('--follow=') && low !== '--follow=false' && a !== '--follow=0') || (a.startsWith('-f=') && low !== '-f=false' && a !== '-f=0')) {
      args.splice(i, 1);
      stripped = true;
      removedCount++;
    } else if (SHORT_FOLLOW_CLUSTER_RE.test(a)) {
      const rest = a.replaceAll('f', '');
      if (rest === '-') { args.splice(i, 1); removedCount++; }
      else args[i] = rest;
      stripped = true;
    } else {
      const m = SHORT_FOLLOW_EQ_RE.exec(a);
      if (m !== null && !FALSY_BOOL_VAL_RE.test(m[2] ?? '')) {
        const rest = (m[1] ?? '').replaceAll('f', '');
        if (rest === '-') { args.splice(i, 1); removedCount++; }
        else args[i] = rest;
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
    console.error(`\n   🛠️ AUTONOMOUS HEALING: '${cmdBasename} logs -f' runs indefinitely and will cause a timeout. Automatically stripping '-f / --follow' flag... (Frictionless Recovery)`);
  }
  const postLogsEnd = endIdx - removedCount;
  let hasTailOrLimit = false;
  for (let i = startIdx; i < postLogsEnd; i++) {
    const a = args[i] ?? '';
    if (a === '--tail' || a.startsWith('--tail=') || a === '-n' || a.startsWith('-n=') || SHORT_N_DIGITS_RE.test(a) ||
      a === '--since' || a.startsWith('--since=') || a === '--until' || a.startsWith('--until=')) {
      hasTailOrLimit = true;
      break;
    }
  }
  if (!hasTailOrLimit) {
    if (logsIdx !== -1) args.splice(logsIdx + 1, 0, '--tail', '1000');
    else args.push('--tail', '1000');
    if (ctx.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: '${cmdBasename} logs' called without a limit. Automatically appending '--tail 1000' to prevent output from exceeding maxBuffer... (Frictionless Recovery)\x1b[0m`);
  }
}

function hasDockerStartInteractiveFlag(args: readonly string[], startSubIdx = -1): boolean {
  const startIdx = startSubIdx >= 0 ? startSubIdx : args.indexOf('start');
  const start = startIdx !== -1 ? startIdx + 1 : 0;
  for (let i = start; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--detach-keys' || a === '--checkpoint' || a === '--checkpoint-dir') { i++; continue; }
    const low = a.toLowerCase();
    const eqIdx = !a.startsWith('--') && SHORT_FLAGS_EQ_RE.test(a) ? a.indexOf('=') : -1;
    const shortEqActive = eqIdx !== -1 && (SHORT_IA_BEFORE_EQ_RE.test(a.slice(1, eqIdx - 1)) || ((a[eqIdx - 1] === 'i' || a[eqIdx - 1] === 'a') && !FALSY_BOOL_VAL_RE.test(a.slice(eqIdx + 1))));
    if (
      a === '--interactive' ||
      a === '--attach' ||
      (low.startsWith('--attach=') && low !== '--attach=false' && low !== '--attach=0') ||
      (low.startsWith('--interactive=') && low !== '--interactive=false' && low !== '--interactive=0') ||
      (!a.startsWith('--') && SHORT_IA_CLUSTER_RE.test(a)) ||
      shortEqActive
    ) {
      return true;
    }
  }
  return false;
}

function stripWatchFromComposeUpArgs(args: string[], composeSubIdx: number, endIdx: number): boolean {
  let strippedWatch = false;
  for (let i = endIdx - 1; i > composeSubIdx; i--) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--watch' || a === '-w' || (a.startsWith('--watch=') && a.toLowerCase() !== '--watch=false' && a !== '--watch=0') || (a.startsWith('-w=') && !SHORT_W_EQ_FALSY_RE.test(a))) {
      args.splice(i, 1);
      strippedWatch = true;
    } else if (WATCH_CLUSTER_RE.test(a)) {
      const rest = a.replaceAll('w', '');
      if (rest === '-') args.splice(i, 1);
      else args[i] = rest;
      strippedWatch = true;
    } else {
      const m = WATCH_CLUSTER_EQ_RE.exec(a);
      if (m !== null && !FALSY_BOOL_VAL_RE.test(m[2] ?? '')) {
        const rest = (m[1] ?? '').replaceAll('w', '');
        if (rest === '-') args.splice(i, 1);
        else args[i] = rest;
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
    for (let i = subStart; i < scanEnd; i++) {
      const a = args[i] ?? '';
      if (a === '-d' || a === '--detach' || a === '--detach=true' || (!a.startsWith('--') && DETACH_SHORT_RE.test(a))) {
        hasDetach = true;
        break;
      }
    }
    if (!hasDetach) {
      if (ddIdx !== -1) args.splice(ddIdx, 0, '-d');
      else args.push('-d');
      syncArgs();
      console.error(`\n   🛠️ AUTONOMOUS HEALING: 'docker compose up' was called without '-d' or '--detach'. Automatically appending '-d' flag to prevent indefinite blocking... (Frictionless Recovery)`);
    }
    const postDdIdx = hasDetach ? ddIdx : (ddIdx === -1 ? -1 : ddIdx + 1);
    const endIdx = postDdIdx === -1 ? args.length : postDdIdx;
    if (stripWatchFromComposeUpArgs(args, composeSubIdx, endIdx)) {
      syncArgs();
      console.error(`\n   🛠️ AUTONOMOUS HEALING: 'docker compose up --watch' runs indefinitely and will cause a timeout. Automatically stripping '--watch / -w' flag... (Frictionless Recovery)`);
    }
    return;
  }
  if (composeSubCmd === 'watch') {
    console.error(`\n   💡 AGENT HINT: 'docker compose watch' runs indefinitely.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`);
    console.error(`   Please run this command manually in a separate terminal if you need live syncing.`);
    process.exit(1);
  }
  if (composeSubCmd === 'wait' || composeSubCmd === 'attach' || composeSubCmd === 'events') {
    console.error(`\n   💡 AGENT HINT: 'docker compose ${composeSubCmd}' blocks or streams indefinitely. Blocking execution to prevent hanging.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (composeSubCmd === 'stats' || composeSubCmd === 'rm') {
    const subDdIdx = args.indexOf('--', Math.max(0, composeSubIdx + 1));
    const subScanEnd = subDdIdx === -1 ? args.length : subDdIdx;
    const postSubArgs = composeSubIdx >= 0 ? args.slice(composeSubIdx + 1, subScanEnd) : args.slice(0, subScanEnd);
    if (composeSubCmd === 'stats' && !postSubArgs.includes('--no-stream')) {
      console.error(`\n   💡 AGENT HINT: 'docker compose stats' blocks or streams indefinitely. Blocking execution to prevent hanging.\n${AUTONOMOUS_HEALING_MSG}`);
      process.exit(1);
    }
    if (composeSubCmd === 'rm' && !postSubArgs.some(a => a === '--force' || SHORT_FOLLOW_CLUSTER_RE.test(a))) {
      if (subDdIdx !== -1) args.splice(subDdIdx, 0, '-f');
      else args.push('-f');
      syncArgs();
      console.error(`\n   🛠️ AUTONOMOUS HEALING: 'docker compose rm' asks for confirmation. Automatically appending '-f' flag to prevent indefinite blocking... (Frictionless Recovery)`);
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
  console.error(`\n   🛠️ AUTONOMOUS HEALING: 'docker ${label} prune' asks for confirmation. Automatically injecting '-f' to prevent hanging... (Frictionless Recovery)`);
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
      console.error(`\n   💡 AGENT HINT: 'docker login' called without credentials (-u or --password-stdin).\n${AUTONOMOUS_HEALING_MSG}`);
      console.error(`   Because 'agent-exec.ts' is non-interactive, this will hang waiting for a username. Blocking execution.`);
      process.exit(1);
    }
    if (hasPasswordStdin && (!stdin || stdin.trim().length === 0)) {
      console.error(`\n   💡 AGENT HINT: 'docker login --password-stdin' requires credentials via stdin.\n${AUTONOMOUS_HEALING_MSG}`);
      console.error(`   You provided the flag but no valid 'stdin' payload. Blocking execution to prevent hanging.`);
      process.exit(1);
    }
    if (!hasPasswordStdin && !hasPasswordFlag) {
      console.error(`\n   💡 AGENT HINT: 'docker login' without --password or --password-stdin will prompt for a password interactively. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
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
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'docker plugin install' asks for confirmation. Automatically injecting '--grant-all-permissions'... (Frictionless Recovery)`);
  }
  if (isDockerCmd && targetSub === 'start' && hasDockerStartInteractiveFlag(args, resolvedLogsIdx)) {
    console.error(`\n   💡 AGENT HINT: 'docker start' with interactive/attach flags will hang indefinitely. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (isDockerCmd && targetSub === 'attach') {
    console.error(`\n   💡 AGENT HINT: 'docker attach' inherently connects stdio to the container and hangs in non-interactive modes. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (isDockerCmd && !isComposePlugin && (targetSub === 'events' || targetSub === 'wait' || (subCmd === 'system' && secondSubPos === 'events') || (targetSub === 'stats' && !getPreArgs().includes('--no-stream')))) {
    console.error(`\n   💡 AGENT HINT: 'docker ${targetSub}' runs indefinitely or blocks execution. Blocking execution to prevent hanging.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }

  const isComposeOrPlugin = isComposePlugin || isComposeCmd;
  if ((isDockerCmd && !isComposePlugin && targetSub === 'logs') || (isComposeOrPlugin && composeSubCmd === 'logs')) {
    handleDockerLogsCmd(cmdBasename, args, ctx, resolvedLogsIdx);
  }
  if (isComposeOrPlugin) guardDockerComposeSubcmd(ctx, args, composeSubCmd, composeSubIdx);
  if (isDockerCmd && (subCmd === 'prune' || secondSubPos === 'prune' || (isBuildxPlugin && buildxSubCmd === 'prune'))) {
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
  applyDockerWslRoutingAndTimeouts(ctx, isDockerBuild, isDockerScout);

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
    const runExecIdx = isComposeOrPlugin
      ? composeInfo.idx
      : (subCmd === 'container' ? secondInfo.idx : firstInfo.idx);
    guardDockerTtyAndRepl(
      ctx,
      isComposeOrPlugin && composeSubCmd === 'exec',
      isComposeOrPlugin && composeSubCmd === 'run',
      runExecIdx >= 0 ? runExecIdx : undefined,
    );
  }
}
