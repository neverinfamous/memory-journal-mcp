// @ts-nocheck
import fs from 'node:fs';
import { AUTONOMOUS_HEALING_MSG, emitInterceptBanner } from '../utils.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue, guardContainerCommandTarget } from './docker-tty-repl-guard.js';
import type { ExecutionContext } from './types.js';

const KUBECTL_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace', '--context', '--kubeconfig', '-l', '--selector',
  '--cluster', '--user', '--server', '-s', '--token', '--username', '--password',
  '--certificate-authority', '--client-certificate', '--client-key', '--tls-server-name',
  '--request-timeout', '-v', '--v', '--vmodule', '-o', '--output', '--as', '--as-group', '--cache-dir',
  '--log-dir', '--log-file', '--log-flush-frequency', '--log-backtrace-at', '--profile', '--profile-output',
]);

export function extractKubectlSubcommand(args: readonly string[]): { subCmd: string; idx: number } | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (!arg.includes('=') && KUBECTL_GLOBAL_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return { subCmd: arg, idx: i };
  }
  return undefined;
}

export const KUBECTL_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['edit', 'attach', 'debug']);
const KUBECTL_FOLLOW_EQ_FALSY_RE = /^-f=(?:false|0)$/i;
const KUBECTL_FOLLOW_CLUSTER_RE = /^-[fpti]*f[fpti]*$/;
const KUBECTL_FOLLOW_CLUSTER_EQ_RE = /^(-[fpti]+)f=(.*)$/;
const KUBECTL_FALSY_VAL_RE = /^(?:false|0)$/i;
const DOCKER_MULTI_TARGET_UNWRAP_RE = /^(["'])([\s\S]*)\1$/;
const DOCKER_MULTI_TARGET_PARTS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*(?:\s+[a-zA-Z0-9][a-zA-Z0-9_./:@-]*)+$/;

function stripFollowFlag(args: string[], startIdx: number, endIdx: number): { stripped: boolean; removedCount: number } {
  let stripped = false;
  let removedCount = 0;
  for (let i = endIdx - 1; i >= startIdx; i--) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '-f' || a === '--follow' || (a.startsWith('--follow=') && a.toLowerCase() !== '--follow=false' && a !== '--follow=0') || (a.startsWith('-f=') && !KUBECTL_FOLLOW_EQ_FALSY_RE.test(a))) {
      args.splice(i, 1);
      stripped = true;
      removedCount++;
    } else if (KUBECTL_FOLLOW_CLUSTER_RE.test(a)) {
      const rest = a.replaceAll('f', '');
      if (rest === '-') { args.splice(i, 1); removedCount++; }
      else args[i] = rest;
      stripped = true;
    } else {
      const m = KUBECTL_FOLLOW_CLUSTER_EQ_RE.exec(a);
      if (m !== null && !KUBECTL_FALSY_VAL_RE.test(m[2] ?? '')) {
        const rest = (m[1] ?? '').replaceAll('f', '');
        if (rest === '-') { args.splice(i, 1); removedCount++; }
        else args[i] = rest;
        stripped = true;
      }
    }
  }
  return { stripped, removedCount };
}

const KUBECTL_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--container', '--since', '--since-time', '--tail', '--limit-bytes', '-f', '--filename',
]);
const KUBECTL_EXEC_RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--container', '-n', '--namespace', '--context', '--kubeconfig',
  '--image', '--image-pull-policy', '--env', '--overrides', '--port',
  '--restart', '--serviceaccount', '-l', '--labels', '--annotations',
  '--pod-running-timeout', '-f', '--filename', '-o', '--output',
  '--request-timeout', '-v', '--v', '--user', '--cluster', '--server',
  '-s', '--token', '--as', '--as-group', '--cache-dir', '--requests', '--limits',
]);
const KUBECTL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['c', 'n', 'f', 'o', 'v', 's', 'l']);

function parseKubectlShortCluster(
  arg: string,
  hasStdin: boolean,
): { stripped: boolean; nextTok: string | null; consumesNext: boolean; hasFilenameFlag: boolean } | null {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return null;
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  if (head.length < 2) return null;
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (KUBECTL_SHORT_VALUE_CHARS.has(ch)) {
      return {
        stripped,
        nextTok: `-${prefix}${arg.slice(j)}`,
        consumesNext: eqIdx === -1 && j === head.length - 1,
        hasFilenameFlag: ch === 'f',
      };
    }
    const isTtyStrip = ch === 't' || (!hasStdin && ch === 'i');
    if (isTtyStrip && !(eqIdx !== -1 && j === head.length - 1 && KUBECTL_FALSY_VAL_RE.test(eqVal))) {
      stripped = true;
      continue;
    }
    prefix += ch;
  }
  if (!stripped) return null;
  const suffix = eqIdx === -1 ? '' : arg.slice(eqIdx);
  return { stripped: true, nextTok: prefix.length > 0 ? `-${prefix}${suffix}` : null, consumesNext: false, hasFilenameFlag: false };
}

function scanKubectlExecOrRun(
  args: readonly string[],
  subCmd: string,
  subIdx: number,
  hasStdin: boolean,
  stripTty: boolean,
): { containerCmd?: string; containerCmdArgs: string[]; strippedArgs?: string[] } {
  const ddIdx = args.indexOf('--');
  const endIdx = ddIdx === -1 ? args.length : ddIdx;
  const newArgs: string[] | null = stripTty ? [] : null;
  const postSubPos: Array<{ tok: string; origIdx: number }> = [];
  let stripped = false;
  let hasCommandFlag = false;
  let usedFilenameFlag = false;

  for (let i = 0; i < endIdx; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (i === subIdx) { newArgs?.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq === -1 ? a : a.slice(0, eq);
    if (key === '-f' || key === '--filename') usedFilenameFlag = true;
    if (eq === -1 && (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || KUBECTL_EXEC_RUN_VALUE_FLAGS.has(a))) {
      newArgs?.push(a);
      if (i + 1 < endIdx) { const next = args[++i]; if (next !== undefined) newArgs?.push(next); }
      continue;
    }
    if (key === '--command' && (eq === -1 || a.slice(eq + 1).toLowerCase() === 'true' || a.slice(eq + 1) === '1')) hasCommandFlag = true;
    if (!a.startsWith('-')) {
      newArgs?.push(a);
      if (i > subIdx) postSubPos.push({ tok: a, origIdx: i });
      continue;
    }
    if (stripTty) {
      const low = a.toLowerCase();
      const val = eq === -1 ? '' : low.slice(eq + 1);
      const activeBool = eq === -1 || (val !== 'false' && val !== '0');
      if (((key === '--tty' || key === '-t') && activeBool) || (!hasStdin && (key === '--stdin' || key === '-i') && activeBool)) {
        stripped = true;
        continue;
      }
    }
    const cluster = parseKubectlShortCluster(a, stripTty ? hasStdin : true);
    if (cluster !== null) {
      if (cluster.stripped) stripped = true;
      if (cluster.hasFilenameFlag) usedFilenameFlag = true;
      if (cluster.nextTok !== null) newArgs?.push(cluster.nextTok);
      if (cluster.consumesNext && i + 1 < endIdx) { const next = args[++i]; if (next !== undefined) newArgs?.push(next); }
      continue;
    }
    newArgs?.push(a);
  }

  let containerCmd: string | undefined;
  let containerCmdArgs: string[] = [];
  const cmdPosIdx = subCmd === 'exec' && usedFilenameFlag ? 0 : 1;
  if (ddIdx !== -1 && ddIdx + 1 < args.length) {
    containerCmd = args[ddIdx + 1];
    containerCmdArgs = args.slice(ddIdx + 2);
  } else if ((subCmd === 'exec' || hasCommandFlag) && postSubPos.length > cmdPosIdx) {
    const cmdPos = postSubPos[cmdPosIdx];
    if (cmdPos !== undefined) {
      containerCmd = cmdPos.tok;
      containerCmdArgs = args.slice(cmdPos.origIdx + 1, endIdx);
    }
  }
  const trailing = ddIdx !== -1 ? args.slice(ddIdx) : [];
  return {
    ...(containerCmd !== undefined ? { containerCmd } : {}),
    containerCmdArgs,
    ...(stripped && newArgs !== null ? { strippedArgs: [...newArgs, ...trailing] } : {}),
  };
}

export function extractKubectlContainerTarget(args: readonly string[]): { containerCmd: string; containerCmdArgs: string[] } | null {
  const sub = extractKubectlSubcommand(args);
  if (sub === undefined || (sub.subCmd !== 'exec' && sub.subCmd !== 'run')) return null;
  const scanned = scanKubectlExecOrRun(args, sub.subCmd, sub.idx, true, false);
  return scanned.containerCmd !== undefined ? { containerCmd: scanned.containerCmd, containerCmdArgs: scanned.containerCmdArgs } : null;
}

function guardKubectlExecOrRun(args: string[], subCmd: string, subIdx: number, ctx?: ExecutionContext): void {
  const hasStdin = Boolean(ctx?.payload.stdin);
  const scanned = scanKubectlExecOrRun(args, subCmd, subIdx, hasStdin, true);
  if (scanned.strippedArgs !== undefined) {
    args.length = 0;
    args.push(...scanned.strippedArgs);
    if (ctx?.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Stripped interactive TTY flags from 'kubectl ${subCmd}' to prevent hanging... (Frictionless Recovery)`);
  }
  if (scanned.containerCmd !== undefined) {
    guardContainerCommandTarget(scanned.containerCmd, scanned.containerCmdArgs, hasStdin, `kubectl ${subCmd}`);
  }
}

export function handleKubectlInterception(args: string[], ctx?: ExecutionContext): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || a === '-h') return;
    if (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || KUBECTL_SUBCMD_VALUE_FLAGS.has(a)) {
      i++;
    }
  }
  const sub = extractKubectlSubcommand(args);
  if (sub !== undefined && KUBECTL_INTERACTIVE_SUBCMDS.has(sub.subCmd)) {
    console.error(`\n   💡 AGENT HINT: 'kubectl ${sub.subCmd}' is highly interactive and will hang. Blocking execution.\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (sub !== undefined && (sub.subCmd === 'exec' || sub.subCmd === 'run')) {
    guardKubectlExecOrRun(args, sub.subCmd, sub.idx, ctx);
    return;
  }
  if (sub?.subCmd !== 'logs') return;

  const syncArgs = (): void => { if (ctx?.payload.type === 'command') ctx.payload.args = args; };
  const startIdx = sub.idx + 1;
  const ddIdx = args.indexOf('--', startIdx);
  const endIdx = ddIdx === -1 ? args.length : ddIdx;
  const { stripped: strippedFollow, removedCount } = stripFollowFlag(args, startIdx, endIdx);
  if (strippedFollow) {
    syncArgs();
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'kubectl logs -f' runs indefinitely and will cause a timeout. Automatically stripping '-f / --follow' flag... (Frictionless Recovery)`);
  }

  const postEnd = endIdx - removedCount;
  let hasTailOrLimit = false;
  for (let i = startIdx; i < postEnd; i++) {
    const a = args[i] ?? '';
    if (a === '--tail' || a.startsWith('--tail=') || a === '--since' || a.startsWith('--since=')) {
      hasTailOrLimit = true;
      break;
    }
  }
  if (!hasTailOrLimit) {
    args.splice(startIdx, 0, '--tail', '1000');
    syncArgs();
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'kubectl logs' called without a limit. Automatically appending '--tail 1000' to prevent output from exceeding maxBuffer... (Frictionless Recovery)`);
  }
}

export const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '-H', '--host', '--host-header',
  '--connection', '--url', '--identity', '--root', '--runroot', '--storage-driver', '--storage-opt', '--tmpdir', '--cgroup-manager',
  '--events-backend', '--hooks-dir', '--network-config-dir', '--runtime', '--runtime-flag', '--volumepath', '--module', '--cdi-spec-dir', '--conmon', '--ssh',
]);

export function consumesNextDockerGlobalFlag(arg: string, activeFlags: ReadonlySet<string>): boolean {
  if (arg.includes('=')) return false;
  if (activeFlags.has(arg)) return true;
  if (activeFlags !== DOCKER_GLOBAL_VALUE_FLAGS || arg.startsWith('--') || !arg.startsWith('-') || arg.length < 3) return false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'H' || ch === 'c' || ch === 'l') return k === arg.length - 1;
  }
  return false;
}

function hasExplicitDockerHost(args: readonly string[], payloadEnv: Record<string, string> | undefined): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-H' || a === '--host' || a.startsWith('--host=') || (a.startsWith('-H') && a.length > 2)) return true;
    if (consumesNextDockerGlobalFlag(a, DOCKER_GLOBAL_VALUE_FLAGS)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  const hostVal = payloadEnv?.['DOCKER_HOST'] ?? payloadEnv?.['docker_host'] ?? process.env['DOCKER_HOST'];
  return typeof hostVal === 'string' && hostVal.trim().length > 0;
}

export function normalizeWslDockerBinaryName(ctx: ExecutionContext): void {
  const lower = ctx.cmdBasename.toLowerCase();
  let normalized: string | null = null;
  if (lower === 'docker.exe' || lower === 'docker.bat') normalized = 'docker';
  else if (lower === 'docker-compose.exe' || lower === 'docker-compose.bat') normalized = 'docker-compose';
  if (normalized === null) return;
  ctx.cmdBasename = normalized;
  if ('command' in ctx.payload) ctx.payload.command = normalized;
}

const DOCKER_PIPE_PROBE_TTL_MS = 2000;
let cachedDockerPipeProbe: { value: boolean; ts: number } | undefined;

function hasWindowsDockerEnginePipe(): boolean {
  if (process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test')) {
    return fs.existsSync('\\\\.\\pipe\\docker_engine');
  }
  const now = Date.now();
  if (cachedDockerPipeProbe !== undefined && now - cachedDockerPipeProbe.ts < DOCKER_PIPE_PROBE_TTL_MS) {
    return cachedDockerPipeProbe.value;
  }
  const value = fs.existsSync('\\\\.\\pipe\\docker_engine');
  cachedDockerPipeProbe = { value, ts: now };
  return value;
}

export function applyDockerWslRoutingAndTimeouts(
  ctx: ExecutionContext,
  isDockerBuild: boolean,
  isDockerScout: boolean,
): void {
  const { args, payload } = ctx;

  if (process.platform === 'win32' && payload.target !== 'wsl2') {
    if (isDockerScout) {
      payload.target = 'wsl2';
      payload.bypassInterceptors = true;
      if (payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < 1800000)) {
        payload.timeoutMs = 1800000;
      }
      normalizeWslDockerBinaryName(ctx);
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'docker scout' on Windows Docker CLI experiences proxy timeouts while indexing images.`);
      console.error(`\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Switching execution target to WSL2 with 1800s timeout... (Frictionless Recovery)\x1b[0m`);
      return;
    }
    if (!hasExplicitDockerHost(args, payload.env) && !hasWindowsDockerEnginePipe()) {
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Windows Docker Desktop pipe not found; routing Docker command to WSL2 engine...`);
      payload.target = 'wsl2';
      normalizeWslDockerBinaryName(ctx);
    }
  } else if (payload.target === 'wsl2') {
    normalizeWslDockerBinaryName(ctx);
  }

  if (isDockerBuild || isDockerScout) {
    const minTimeout = isDockerScout ? 1800000 : 600000;
    const timeoutMsg = isDockerScout ? '1800s' : '600s';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout to ${timeoutMsg} for Docker ${isDockerScout ? 'scout' : 'build'}.`);
    payload.bypassInterceptors = true;
    if (payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < minTimeout)) {
      payload.timeoutMs = minTimeout;
    }
  }
}

const MULTI_TARGET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--format', '--type', '-t', '--time', '--timeout',
  '-s', '--signal', '--detach-keys', '--context', '-c',
  '-H', '--host', '-l', '--log-level', '--config',
]);

const DOCKER_TARGET_WS_RE = /\s/;
const DOCKER_TARGET_SPLIT_RE = /\s+/;

export function splitDockerMultiTargets(args: string[], subCmd: string, ctx?: ExecutionContext, resolvedSubIdx?: number): void {
  const subCmdIdx = resolvedSubIdx !== undefined && resolvedSubIdx >= 0 ? resolvedSubIdx : args.indexOf(subCmd);
  if (subCmdIdx === -1) return;
  let expandedArgs: string[] | null = null;
  let skipNext = false;
  let splitCount = 0;

  for (let i = subCmdIdx + 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (skipNext) { skipNext = false; if (expandedArgs !== null) expandedArgs.push(arg); continue; }
    if (arg.startsWith('-')) {
      if (MULTI_TARGET_VALUE_FLAGS.has(arg) || (subCmd === 'inspect' && arg === '-f')) skipNext = true;
      if (expandedArgs !== null) expandedArgs.push(arg);
      continue;
    }
    const unquoted = DOCKER_TARGET_WS_RE.test(arg) ? arg.replace(DOCKER_MULTI_TARGET_UNWRAP_RE, '$2').trim() : arg;
    if (DOCKER_TARGET_WS_RE.test(unquoted) && DOCKER_MULTI_TARGET_PARTS_RE.test(unquoted)) {
      expandedArgs ??= args.slice(0, i);
      const parts = unquoted.split(DOCKER_TARGET_SPLIT_RE).filter(Boolean);
      expandedArgs.push(...parts);
      splitCount += parts.length;
      continue;
    }
    if (expandedArgs !== null) expandedArgs.push(arg);
  }

  if (splitCount > 0 && expandedArgs !== null) {
    args.length = 0;
    args.push(...expandedArgs);
    if (ctx?.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected whitespace-joined target IDs in 'docker ${subCmd}'. Splitting into ${splitCount} individual arguments... (Frictionless Recovery)`);
  }
}

export const DOCKER_CMD_SET: ReadonlySet<string> = new Set(['docker', 'docker.exe', 'docker.bat', 'podman', 'podman.exe', 'podman.bat']);
export const DOCKER_COMPOSE_CMD_SET: ReadonlySet<string> = new Set(['docker-compose', 'docker-compose.exe', 'docker-compose.bat', 'podman-compose', 'podman-compose.exe', 'podman-compose.bat']);
export const PRUNE_CATEGORY_SET: ReadonlySet<string> = new Set(['system', 'image', 'volume', 'network', 'container', 'builder']);
export const COMPOSE_GLOBAL_VALUE_FLAGS = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--progress', '--ansi', '--parallel']);
export const EMPTY_DOCKER_FLAG_SET: ReadonlySet<string> = new Set();
const DOCKER_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--detach-keys', '--checkpoint', '--checkpoint-dir', '-u', '--username', '--password', '--password-stdin',
  '--since', '--until', '--tail', '-n', '--format', '--filter', '-f', '--output', '-o', '--context',
]);
const BODY_FALSY_RE = /^(?:false|0)$/i;
const BODY_START_IA_CLUSTER_RE = /^-[a-zA-Z]*[ia][a-zA-Z]*$/;
const BODY_START_EQ_RE = /^-[a-zA-Z]+=/;
const BODY_START_IA_RE = /[ia]/;
const BODY_DETACH_SHORT_RE = /^-[a-zA-Z]*d[a-zA-Z]*$/;
const BODY_WATCH_SHORT_RE = /^-[dVw]*w[dVw]*$/;
const BODY_WATCH_EQ_RE = /^(-[dVw]*w)=(.*)$/;
const BODY_FORCE_SHORT_RE = /^-[a-zA-Z]*f[a-zA-Z]*$/;
const BUILDX_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['--builder']);

export function hasDockerStartInteractiveFlag(args: readonly string[], startSubIdx = -1): boolean {
  const startIdx = startSubIdx >= 0 ? startSubIdx : args.indexOf('start');
  const start = startIdx !== -1 ? startIdx + 1 : 0;
  for (let i = start; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--detach-keys' || a === '--checkpoint' || a === '--checkpoint-dir') { i++; continue; }
    const low = a.toLowerCase();
    const eqIdx = !a.startsWith('--') && BODY_START_EQ_RE.test(a) ? a.indexOf('=') : -1;
    const shortEqActive = eqIdx !== -1 && (BODY_START_IA_RE.test(a.slice(1, eqIdx - 1)) || ((a[eqIdx - 1] === 'i' || a[eqIdx - 1] === 'a') && !BODY_FALSY_RE.test(a.slice(eqIdx + 1))));
    if (
      a === '--interactive' || a === '--attach' ||
      (low.startsWith('--attach=') && low !== '--attach=false' && low !== '--attach=0') ||
      (low.startsWith('--interactive=') && low !== '--interactive=false' && low !== '--interactive=0') ||
      (!a.startsWith('--') && BODY_START_IA_CLUSTER_RE.test(a)) || shortEqActive
    ) return true;
  }
  return false;
}

export function guardShellBodyDockerSubcmds(
  base: string, segArgs: readonly string[], firstSub: string, firstIdx: number,
  isComposeCmd: boolean, isComposePlugin: boolean, composeSub: { sub: string | undefined; idx: number },
  effSub: string | undefined, hasStdin: boolean,
): void {
  const ddIdx = segArgs.indexOf('--');
  const pre = ddIdx === -1 ? segArgs : segArgs.slice(0, ddIdx);
  const blockSub = (msg: string): never => { console.error(`\n   💡 AGENT HINT: ${msg}\n${AUTONOMOUS_HEALING_MSG}`); process.exit(1); };
  if ((isComposeCmd || isComposePlugin) && effSub === 'up') {
    const afterUp = pre.slice(Math.max(0, composeSub.idx + 1));
    if (!afterUp.some(a => a === '-h' || a === '--help')) {
      if (!afterUp.some(a => a === '-d' || a === '--detach' || a === '--detach=true' || (!a.startsWith('--') && BODY_DETACH_SHORT_RE.test(a)))) blockSub(`'${base} up' without '-d'/'--detach' streams in foreground and hangs indefinitely. Blocking execution.`);
      if (afterUp.some(a => a === '-w' || a === '--watch' || (a.startsWith('--watch=') && !BODY_FALSY_RE.test(a.slice(8))) || BODY_WATCH_SHORT_RE.test(a) || (BODY_WATCH_EQ_RE.test(a) && !BODY_FALSY_RE.test(a.slice(a.indexOf('=') + 1))))) blockSub(`'${base} up --watch' runs indefinitely in foreground. Blocking execution.`);
    }
  }
  if ((isComposeCmd || isComposePlugin) && effSub === 'rm' && !pre.slice(Math.max(0, composeSub.idx + 1)).some(a => a === '-h' || a === '--help' || a === '--force' || BODY_FORCE_SHORT_RE.test(a))) {
    blockSub(`'${base} rm' without '-f'/'--force' prompts interactively. Blocking execution.`);
  }
  if (isComposeCmd || isComposePlugin) return;
  if (effSub === 'start' && hasDockerStartInteractiveFlag(segArgs, firstSub === 'container' ? walkSubcommands(segArgs, firstIdx + 1, EMPTY_DOCKER_FLAG_SET).idx : firstIdx)) {
    blockSub(`'${base} start' with interactive/attach flags will hang indefinitely. Blocking execution.`);
  }
  if (firstSub === 'login' && !pre.slice(firstIdx + 1).some(a => a === '-h' || a === '--help')) {
    const loginArgs = pre.slice(firstIdx + 1);
    const hasUser = loginArgs.some(a => a === '-u' || a === '--username' || a.startsWith('--username=') || a.startsWith('-u=') || (a.startsWith('-u') && !a.startsWith('--') && a.length > 2));
    const hasPwStdin = loginArgs.includes('--password-stdin');
    const hasPwFlag = loginArgs.some(a => a === '-p' || a === '--password' || a.startsWith('--password=') || a.startsWith('-p=') || (a.startsWith('-p') && !a.startsWith('--') && a.length > 2));
    if ((!hasUser && !hasPwStdin) || (hasPwStdin && !hasStdin) || (!hasPwStdin && !hasPwFlag)) {
      blockSub(`'${base} login' without non-interactive credentials will hang prompting. Blocking execution.`);
    }
  }
  const second = PRUNE_CATEGORY_SET.has(firstSub) || firstSub === 'buildx' ? walkSubcommands(segArgs, firstIdx + 1, firstSub === 'buildx' ? BUILDX_VALUE_FLAG_SET : EMPTY_DOCKER_FLAG_SET).sub : undefined;
  if ((firstSub === 'prune' || second === 'prune') && !pre.slice(firstIdx + 1).some(a => a === '-h' || a === '--help' || a === '--force' || BODY_FORCE_SHORT_RE.test(a))) {
    blockSub(`'${base} ${firstSub === 'prune' ? 'prune' : `${firstSub} prune`}' without '-f'/'--force' prompts interactively. Blocking execution.`);
  }
}

export function inspectLeadingDockerHelpAndFirstSub(args: readonly string[], isComposeCmd: boolean): { isHelp: boolean; firstSub: string | undefined; firstIdx: number } {
  let firstSub: string | undefined;
  let firstIdx = -1;
  let inRunOrExec = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || (firstSub === undefined && a === '-h')) return { isHelp: true, firstSub, firstIdx };
    const activeFlags = inRunOrExec ? DOCKER_VALUE_FLAG_SET : ((isComposeCmd || firstSub === 'compose') ? COMPOSE_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS);
    if (consumesNextDockerGlobalFlag(a, activeFlags) || (firstSub !== undefined && DOCKER_SUBCMD_VALUE_FLAGS.has(a)) || (inRunOrExec && absorbsNextDockerShortValue(a))) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (inRunOrExec) return { isHelp: false, firstSub, firstIdx };
    if (firstSub === undefined) {
      firstSub = a;
      firstIdx = i;
      if (a === 'run' || a === 'exec') inRunOrExec = true;
      continue;
    }
    if ((firstSub === 'container' || firstSub === 'compose') && (a === 'run' || a === 'exec')) inRunOrExec = true;
  }
  return { isHelp: false, firstSub, firstIdx };
}
export function walkSubcommands(args: readonly string[], startIdx: number, valueFlags: ReadonlySet<string>): { sub: string | undefined; idx: number } {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (consumesNextDockerGlobalFlag(a, valueFlags)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return { sub: a, idx: i };
  }
  return { sub: undefined, idx: -1 };
}
