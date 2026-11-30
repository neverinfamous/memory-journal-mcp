// @ts-nocheck
import fs from 'node:fs';
import { AUTONOMOUS_HEALING_MSG, emitInterceptBanner } from '../utils.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import {
  KUBECTL_INTERACTIVE_SUBCMDS,
  extractKubectlContainerTarget,
  extractKubectlSubcommand,
  handleKubectlInterception,
} from './kubectl-interceptor.js';
import type { ExecutionContext } from './types.js';

export {
  KUBECTL_INTERACTIVE_SUBCMDS,
  extractKubectlContainerTarget,
  extractKubectlSubcommand,
  handleKubectlInterception,
};

const DOCKER_MULTI_TARGET_UNWRAP_RE = /^(["'])([\s\S]*)\1$/;
const DOCKER_MULTI_TARGET_PARTS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*(?:\s+[a-zA-Z0-9][a-zA-Z0-9_./:@-]*)+$/;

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
      payload.target = 'wsl2';
      normalizeWslDockerBinaryName(ctx);
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Windows Docker Desktop pipe not found; routing Docker command to WSL2 engine...`);
    }
  } else if (payload.target === 'wsl2') {
    normalizeWslDockerBinaryName(ctx);
  }

  if (isDockerBuild || isDockerScout) {
    const minTimeout = isDockerScout ? 1800000 : 600000;
    const timeoutMsg = isDockerScout ? '1800s' : '600s';
    payload.bypassInterceptors = true;
    if (payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < minTimeout)) {
      payload.timeoutMs = minTimeout;
    }
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout to ${timeoutMsg} for Docker ${isDockerScout ? 'scout' : 'build'}.`);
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
  '--detach-keys', '--checkpoint', '--checkpoint-dir', '-u', '--username', '--password',
  '--since', '--until', '--tail', '-n', '--format', '--filter', '-f', '--output', '-o', '--context',
]);
const BODY_FALSY_RE = /^(?:false|0)$/i;

export function stripShortBoolFlagCluster(
  arg: string,
  targetChar: string,
  allowedHeadRe: RegExp,
  stopBeforeChar?: string,
): { changed: boolean; nextTok: string | null } {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return { changed: false, nextTok: arg };
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  const stopIdx = stopBeforeChar !== undefined ? head.indexOf(stopBeforeChar, 1) : -1;
  const scanHead = stopIdx !== -1 ? head.slice(0, stopIdx) : head;
  if (scanHead.length < 2 || !allowedHeadRe.test(scanHead) || !scanHead.includes(targetChar)) {
    return { changed: false, nextTok: arg };
  }
  let kept = '';
  let stripped = false;
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (stopBeforeChar !== undefined && ch === stopBeforeChar) {
      return stripped ? { changed: true, nextTok: `-${kept}${arg.slice(j)}` } : { changed: false, nextTok: arg };
    }
    if (ch !== targetChar) { kept += ch; continue; }
    if (eqIdx !== -1 && j === head.length - 1) {
      if (BODY_FALSY_RE.test(eqVal)) return { changed: false, nextTok: arg };
      return { changed: true, nextTok: kept.length > 0 ? `-${kept}` : null };
    }
    stripped = true;
  }
  if (!stripped) return { changed: false, nextTok: arg };
  const suffix = eqIdx === -1 ? '' : arg.slice(eqIdx);
  return { changed: true, nextTok: kept.length > 0 ? `-${kept}${suffix}` : null };
}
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
  let isBoolForceActive = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || (firstSub === undefined && a === '-h')) return { isHelp: true, firstSub, firstIdx };
    const activeFlags = inRunOrExec ? DOCKER_VALUE_FLAG_SET : ((isComposeCmd || firstSub === 'compose') ? COMPOSE_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS);
    const isBoolForce = a === '-f' && isBoolForceActive;
    if (!isBoolForce && (consumesNextDockerGlobalFlag(a, activeFlags) || (firstSub !== undefined && DOCKER_SUBCMD_VALUE_FLAGS.has(a)) || (inRunOrExec && absorbsNextDockerShortValue(a)))) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (inRunOrExec) return { isHelp: false, firstSub, firstIdx };
    if (firstSub === undefined) {
      firstSub = a;
      firstIdx = i;
      if (a === 'run' || a === 'exec') inRunOrExec = true;
      if (a === 'logs' || a === 'rm' || a === 'prune') isBoolForceActive = true;
      continue;
    }
    if ((firstSub === 'compose' || firstSub === 'container') && (a === 'logs' || a === 'rm' || a === 'prune')) isBoolForceActive = true;
    if (a === 'prune' && (firstSub === 'buildx' || PRUNE_CATEGORY_SET.has(firstSub))) isBoolForceActive = true;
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
