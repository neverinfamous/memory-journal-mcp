// @ts-nocheck
import fs from 'node:fs';
import { AUTONOMOUS_HEALING_MSG, emitInterceptBanner } from '../utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { DOCKER_GLOBAL_VALUE_FLAGS, consumesNextDockerGlobalFlag } from './container-global-flags.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { getCaseAwareEnvValue } from './git-add-broad-scan.js';
import { KUBECTL_INTERACTIVE_SUBCMDS, extractKubectlContainerTarget, extractKubectlSubcommand, handleKubectlInterception, isKubectlInteractiveInvocation } from './kubectl-interceptor.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';

export { KUBECTL_INTERACTIVE_SUBCMDS, extractKubectlContainerTarget, extractKubectlSubcommand, handleKubectlInterception, isKubectlInteractiveInvocation };

const DOCKER_MULTI_TARGET_UNWRAP_RE = /^(["'])([\s\S]*)\1$/;
const DOCKER_MULTI_TARGET_PARTS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*(?:\s+[a-zA-Z0-9][a-zA-Z0-9_./:@-]*)+$/;

export { DOCKER_GLOBAL_VALUE_FLAGS, consumesNextDockerGlobalFlag };

function isShortDockerHostCluster(arg: string): boolean {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'H' || ch === 'c') return true;
    if (ch === 'l') return false;
  }
  return false;
}

function isExplicitDockerHostOrContextFlag(a: string): boolean {
  return a === '--host' || a.startsWith('--host=') || a === '--context' || a.startsWith('--context=') || a === '-c' || isShortDockerHostCluster(a);
}

function hasExplicitDockerHostFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (isExplicitDockerHostOrContextFlag(a)) return true;
    if (consumesNextDockerGlobalFlag(a, DOCKER_GLOBAL_VALUE_FLAGS)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return false;
}

function hasEnvDockerHost(payloadEnv: Record<string, string> | undefined): boolean {
  const hostVal = getCaseAwareEnvValue(payloadEnv, 'DOCKER_HOST') ?? process.env['DOCKER_HOST'];
  if (typeof hostVal === 'string' && hostVal.trim().length > 0) return true;
  const contextVal = getCaseAwareEnvValue(payloadEnv, 'DOCKER_CONTEXT') ?? process.env['DOCKER_CONTEXT'];
  return typeof contextVal === 'string' && contextVal.trim().length > 0;
}

export function normalizeWslDockerBinaryName(ctx: ExecutionContext): void {
  const lower = ctx.cmdBasename.toLowerCase();
  let normalized: string | null = null;
  if (lower === 'docker.exe' || lower === 'docker.bat' || lower === 'docker.cmd') normalized = 'docker';
  else if (lower === 'docker-compose.exe' || lower === 'docker-compose.bat' || lower === 'docker-compose.cmd') normalized = 'docker-compose';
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

// [SIDE-EFFECT]: Sets Win32 `target='wsl2'`, `bypassInterceptors=true`, min `timeoutMs` floors (preserving `0`), using a 2s pipe cache bypassed in tests.
export function applyDockerWslRoutingAndTimeouts(
  ctx: ExecutionContext,
  isDockerBuild: boolean,
  isDockerScout: boolean,
  preHasHostFlag?: boolean,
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
      console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Switching execution target to WSL2 with 1800s timeout... (Frictionless Recovery)${ANSI_RESET}`);
      return;
    }
    const hasExplicitHost = (preHasHostFlag ?? hasExplicitDockerHostFlag(args)) || hasEnvDockerHost(payload.env);
    if (!hasExplicitHost && !hasWindowsDockerEnginePipe()) {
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
    if (arg === '--') {
      if (expandedArgs !== null) expandedArgs.push(...args.slice(i));
      break;
    }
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
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected whitespace-joined target IDs in 'docker ${subCmd}'. Splitting into ${splitCount} individual arguments... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

export const DOCKER_CMD_SET: ReadonlySet<string> = new Set(['docker', 'docker.exe', 'docker.bat', 'docker.cmd', 'podman', 'podman.exe', 'podman.bat', 'podman.cmd']);
export const DOCKER_COMPOSE_CMD_SET: ReadonlySet<string> = new Set(['docker-compose', 'docker-compose.exe', 'docker-compose.bat', 'docker-compose.cmd', 'podman-compose', 'podman-compose.exe', 'podman-compose.bat', 'podman-compose.cmd']);
export const PRUNE_CATEGORY_SET: ReadonlySet<string> = new Set(['system', 'image', 'volume', 'network', 'container', 'builder']);
export const COMPOSE_GLOBAL_VALUE_FLAGS = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--progress', '--ansi', '--parallel']);
export const EMPTY_DOCKER_FLAG_SET: ReadonlySet<string> = new Set();
const DOCKER_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--alias', '--detach-keys', '--checkpoint', '--checkpoint-dir', '-u', '--username', '--password',
  '--since', '--until', '--tail', '-n', '--format', '--filter', '-f', '--output', '-o', '--context',
]);

export function hasDockerPluginGrantAllPermissions(args: readonly string[], startIdx = 0): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a === '--grant-all-permissions') return true;
    if ((a.length === 25 || a.length === 28) && a.includes('=')) {
      const low = a.toLowerCase();
      if (low === '--grant-all-permissions=true' || low === '--grant-all-permissions=1') return true;
    }
    if (DOCKER_SUBCMD_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function hasDockerPluginHelpFlag(args: readonly string[], startIdx: number): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a === '-h' || a === '--help') return true;
    if (DOCKER_SUBCMD_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}
const BODY_FALSY_RE = /^(?:false|0)$/i;
const UNCHANGED_CLUSTER: { readonly changed: false; readonly nextTok: null } = Object.freeze({ changed: false, nextTok: null });

export function stripShortBoolFlagCluster(
  arg: string,
  targetChar: string,
  allowedHeadRe: RegExp,
  stopBeforeChar?: string,
): { readonly changed: boolean; readonly nextTok: string | null } {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return UNCHANGED_CLUSTER;
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  const stopIdx = stopBeforeChar !== undefined ? head.indexOf(stopBeforeChar, 1) : -1;
  const scanHead = stopIdx !== -1 ? head.slice(0, stopIdx) : head;
  if (scanHead.length < 2 || !allowedHeadRe.test(scanHead) || !scanHead.includes(targetChar)) {
    return UNCHANGED_CLUSTER;
  }
  let kept = '';
  let stripped = false;
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (stopBeforeChar !== undefined && ch === stopBeforeChar) {
      return stripped ? { changed: true, nextTok: `-${kept}${arg.slice(j)}` } : UNCHANGED_CLUSTER;
    }
    if (ch !== targetChar) { kept += ch; continue; }
    if (eqIdx !== -1 && j === head.length - 1) {
      if (BODY_FALSY_RE.test(eqVal)) return UNCHANGED_CLUSTER;
      return { changed: true, nextTok: kept.length > 0 ? `-${kept}` : null };
    }
    stripped = true;
  }
  if (!stripped) return UNCHANGED_CLUSTER;
  const suffix = eqIdx === -1 ? '' : arg.slice(eqIdx);
  return { changed: true, nextTok: kept.length > 0 ? `-${kept}${suffix}` : null };
}
const BODY_START_IA_CLUSTER_RE = /^-[b-hj-zB-HJ-Z]*[ia][a-zA-Z]*$/;
const BODY_START_EQ_RE = /^-[a-zA-Z]+=/;
const BODY_START_IA_RE = /[ia]/;
const BODY_DETACH_SHORT_RE = /^-[a-ce-zA-Z]*d[a-zA-Z]*$/;
const BODY_WATCH_SHORT_RE = /^-[dVy]*w[dVwy]*$/;
const BODY_WATCH_EQ_RE = /^(-[dVy]*w)=(.*)$/;
const BODY_FORCE_SHORT_RE = /^-[a-eg-zA-Z]*f[a-zA-Z]*$/;
export const BUILDX_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['--builder']);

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

const DOCKER_STATS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--format', ...DOCKER_GLOBAL_VALUE_FLAGS, ...COMPOSE_GLOBAL_VALUE_FLAGS,
]);

export function hasDockerStatsNoStreamFlag(args: readonly string[], startIdx = 0): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a === '--no-stream' || a.toLowerCase() === '--no-stream=true' || a.toLowerCase() === '--no-stream=1') return true;
    if (DOCKER_STATS_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function somePreRange(args: readonly string[], startIdx: number, endIdx: number, pred: (a: string) => boolean): boolean {
  for (let i = startIdx; i < endIdx; i++) {
    const a = args[i];
    if (a !== undefined && pred(a)) return true;
  }
  return false;
}
function isHelpArg(a: string): boolean { return a === '-h' || a === '--help'; }
export function isComposeNonBlockingUpArg(a: string): boolean {
  if (a === '-d' || a === '--detach' || a === '--wait' || (!a.startsWith('--') && BODY_DETACH_SHORT_RE.test(a))) return true;
  if (!a.startsWith('--')) return false;
  const low = a.toLowerCase();
  if (low === '--wait=true' || low === '--wait=1' || low === '--no-start' || low === '--detach=true' || low === '--detach=1' || low === '--exit-code-from' || low.startsWith('--exit-code-from=') || low === '--abort-on-container-exit' || low === '--abort-on-container-failure') return true;
  if (low.startsWith('--abort-on-container-exit=') || low.startsWith('--abort-on-container-failure=')) return !BODY_FALSY_RE.test(low.slice(low.indexOf('=') + 1));
  return false;
}
function isWatchArg(a: string): boolean {
  return a === '-w' || a === '--watch' || (a.startsWith('--watch=') && !BODY_FALSY_RE.test(a.slice(8)))
    || BODY_WATCH_SHORT_RE.test(a) || (BODY_WATCH_EQ_RE.test(a) && !BODY_FALSY_RE.test(a.slice(a.indexOf('=') + 1)));
}
export function isDockerForceArg(a: string): boolean {
  const low = a.toLowerCase();
  return a === '--force' || low === '--force=true' || low === '--force=1' || low === '-f=true' || low === '-f=1' || (!a.startsWith('--') && BODY_FORCE_SHORT_RE.test(a));
}
function isHelpOrForceArg(a: string): boolean { return a === '-h' || a === '--help' || isDockerForceArg(a); }
export function guardShellBodyDockerSubcmds(
  base: string, segArgs: readonly string[], firstSub: string, firstIdx: number,
  isComposeCmd: boolean, isComposePlugin: boolean, composeSub: { sub: string | undefined; idx: number },
  effSub: string | undefined, hasStdin: boolean, containerSubIdx?: number,
): void {
  const ddIdx = segArgs.indexOf('--');
  const preEnd = ddIdx === -1 ? segArgs.length : ddIdx;
  const blockSub = (msg: string): never => { console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${msg}${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`); exitBlockedInterceptor(1); };
  if ((isComposeCmd || isComposePlugin) && effSub === 'up') {
    const afterUpStart = Math.max(0, composeSub.idx + 1);
    if (!somePreRange(segArgs, afterUpStart, preEnd, isHelpArg)) {
      if (!somePreRange(segArgs, afterUpStart, preEnd, isComposeNonBlockingUpArg)) blockSub(`'${base} up' without '-d'/'--detach' streams in foreground and hangs indefinitely. Blocking execution.`);
      if (somePreRange(segArgs, afterUpStart, preEnd, isWatchArg)) blockSub(`'${base} up --watch' runs indefinitely in foreground. Blocking execution.`);
    }
  }
  if ((isComposeCmd || isComposePlugin) && effSub === 'rm' && !somePreRange(segArgs, Math.max(0, composeSub.idx + 1), preEnd, isHelpOrForceArg)) {
    blockSub(`'${base} rm' without '-f'/'--force' prompts interactively. Blocking execution.`);
  }
  if (isComposeCmd || isComposePlugin) return;
  if (effSub === 'start') {
    const startIdx = containerSubIdx ?? (firstSub === 'container' ? walkSubcommands(segArgs, firstIdx + 1, EMPTY_DOCKER_FLAG_SET).idx : firstIdx);
    if (hasDockerStartInteractiveFlag(segArgs, startIdx)) blockSub(`'${base} start' with interactive/attach flags will hang indefinitely. Blocking execution.`);
  }
  if (firstSub === 'login' && !somePreRange(segArgs, firstIdx + 1, preEnd, isHelpArg)) {
    let hasUser = false, hasPwStdin = false, hasPwFlag = false;
    for (let i = firstIdx + 1; i < preEnd; i++) {
      const a = segArgs[i];
      if (a === undefined) continue;
      if (a === '-u' || a === '--username') { if (i + 1 < preEnd) hasUser = true; i++; continue; }
      if (a.startsWith('--username=') || a.startsWith('-u=') || (a.startsWith('-u') && !a.startsWith('--') && a.length > 2)) { hasUser = true; continue; }
      if (a === '--password-stdin') { hasPwStdin = true; continue; }
      if (a === '-p' || a === '--password') { if (i + 1 < preEnd) hasPwFlag = true; i++; continue; }
      if (a.startsWith('--password=') || a.startsWith('-p=') || (a.startsWith('-p') && !a.startsWith('--') && a.length > 2)) { hasPwFlag = true; continue; }
    }
    if ((!hasUser && !hasPwStdin) || (hasPwStdin && !hasStdin) || (!hasPwStdin && !hasPwFlag)) {
      blockSub(`'${base} login' without non-interactive credentials will hang prompting. Blocking execution.`);
    }
  }
  if (firstSub === 'plugin') {
    const pluginSub = walkSubcommands(segArgs, firstIdx + 1, EMPTY_DOCKER_FLAG_SET);
    if (pluginSub.sub === 'install' && !hasDockerPluginHelpFlag(segArgs, pluginSub.idx + 1) && !hasDockerPluginGrantAllPermissions(segArgs, pluginSub.idx + 1)) {
      blockSub(`'${base} plugin install' without '--grant-all-permissions' prompts interactively for host privileges. Blocking execution.`);
    }
  }
  const second = PRUNE_CATEGORY_SET.has(firstSub) || firstSub === 'buildx' ? walkSubcommands(segArgs, firstIdx + 1, firstSub === 'buildx' ? BUILDX_VALUE_FLAG_SET : EMPTY_DOCKER_FLAG_SET).sub : undefined;
  if ((firstSub === 'prune' || second === 'prune') && !somePreRange(segArgs, firstIdx + 1, preEnd, isHelpOrForceArg)) {
    blockSub(`'${base} ${firstSub === 'prune' ? 'prune' : `${firstSub} prune`}' without '-f'/'--force' prompts interactively. Blocking execution.`);
  }
}

export function inspectLeadingDockerHelpAndFirstSub(
  args: readonly string[],
  isComposeCmd: boolean,
): { isHelp: boolean; firstSub: string | undefined; firstIdx: number; hasHostFlag: boolean } {
  let firstSub: string | undefined;
  let secondSub: string | undefined;
  let firstIdx = -1;
  let hasHostFlag = false;
  let inRunOrExec = false;
  let isBoolForceActive = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const isCreateCmd = firstSub === 'create'
      || (firstSub === 'container' && secondSub === 'create')
      || (firstSub === 'service' && (secondSub === 'create' || secondSub === 'update'));
    if (a === '--help' || (!inRunOrExec && !isCreateCmd && a === '-h')) return { isHelp: true, firstSub, firstIdx, hasHostFlag };
    if (firstSub === undefined && isExplicitDockerHostOrContextFlag(a)) {
      hasHostFlag = true;
    }
    const activeFlags = inRunOrExec ? DOCKER_VALUE_FLAG_SET : ((isComposeCmd || firstSub === 'compose') ? COMPOSE_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS);
    // [INVARIANT]: -f switches from a value flag (--file/--filter) to a boolean flag (--follow/--force) after logs/rm/prune so the next token (e.g. --help) is not consumed.
    const isBoolForce = a === '-f' && isBoolForceActive;
    if (!isBoolForce && (consumesNextDockerGlobalFlag(a, activeFlags) || (firstSub !== undefined && DOCKER_SUBCMD_VALUE_FLAGS.has(a)) || (inRunOrExec && absorbsNextDockerShortValue(a)))) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (inRunOrExec) return { isHelp: false, firstSub, firstIdx, hasHostFlag };
    if (firstSub === undefined) {
      firstSub = a;
      firstIdx = i;
      if (a === 'run' || a === 'exec') inRunOrExec = true;
      if (a === 'logs' || a === 'rm' || a === 'prune') isBoolForceActive = true;
      continue;
    }
    if (secondSub === undefined) secondSub = a;
    if ((firstSub === 'compose' || firstSub === 'container') && (a === 'logs' || a === 'rm' || a === 'prune') || ((firstSub === 'image' || firstSub === 'network' || firstSub === 'volume') && a === 'rm')) isBoolForceActive = true;
    if (a === 'prune' && (firstSub === 'buildx' || PRUNE_CATEGORY_SET.has(firstSub))) isBoolForceActive = true;
    if ((firstSub === 'container' || firstSub === 'compose') && (a === 'run' || a === 'exec')) inRunOrExec = true;
  }
  return { isHelp: false, firstSub, firstIdx, hasHostFlag };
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

export const DOCKER_LOGS_VALUE_FLAGS: ReadonlySet<string> = new Set(['-n', '--tail', '--since', '--until']);
export const KUBECTL_LOGS_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '--container', '-l', '--selector', '-n', '--namespace', '--context', '--kubeconfig', '--tail', '--since', '--since-time', '--limit-bytes', '--max-log-requests', '--pod-running-timeout']);

const CONTAINER_LOGS_FALSY_RE = /^(?:false|0|no|off)$/i;

function classifyContainerLogsShortCluster(arg: string, valueFlags: ReadonlySet<string>): 'follow' | 'consumesNext' | 'none' {
  const eqIdx = arg.indexOf('=');
  const flagPart = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const falsyEqVal = eqIdx !== -1 && CONTAINER_LOGS_FALSY_RE.test(arg.slice(eqIdx + 1));
  for (let j = 1; j < flagPart.length; j++) {
    const ch = flagPart[j] ?? '';
    if (ch === 'f') return falsyEqVal && j === flagPart.length - 1 ? 'none' : 'follow';
    if (valueFlags.has(`-${ch}`)) {
      return eqIdx === -1 && j === flagPart.length - 1 ? 'consumesNext' : 'none';
    }
  }
  return 'none';
}

/** [INTENT]: Detect blocking `-f` / `--follow` in `docker`/`kubectl` `logs` arguments while respecting value flags and falsy assignments. */
export function hasContainerLogsFollowFlag(args: readonly string[], valueFlags: ReadonlySet<string>, startIdx = 0): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (valueFlags.has(a)) { i++; continue; }
    if (a === '-f' || a === '--follow') return true;
    if (a.startsWith('--follow=') || a.startsWith('-f=')) {
      const v = a.slice(a.indexOf('=') + 1).toLowerCase();
      if (v !== 'false' && v !== '0' && v !== 'no' && v !== 'off') return true;
      continue;
    }
    if (!a.startsWith('--') && a.startsWith('-')) {
      const res = classifyContainerLogsShortCluster(a, valueFlags);
      if (res === 'follow') return true;
      if (res === 'consumesNext') i++;
    }
  }
  return false;
}

export { normalizeDockerScoutListFlags } from './docker-scout-flags.js';
