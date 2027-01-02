// @ts-nocheck
import { guardContainerCommandTarget, isContainerCmdNonInteractive } from './container-repl-classifier.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

export { guardContainerCommandTarget, isContainerCmdNonInteractive };

export const DOCKER_VALUE_FLAGS: readonly string[] = [
  '-a', '--attach', '--index',
  '-v', '--volume', '-p', '--publish', '--name', '-e', '--env', '--env-file',
  '--build-arg', '-f', '--file', '-w', '--workdir', '-u', '--user', '--network',
  '--entrypoint', '-m', '--memory', '--memory-swap', '--memory-reservation',
  '-c', '--cpu-shares', '--cpu-quota', '--cpu-period', '--cpuset-cpus', '--cpus',
  '--pids-limit', '--oom-score-adj', '--label', '--hostname', '--add-host',
  '--dns', '--cap-add', '--cap-drop', '--device', '--log-driver', '--log-opt',
  '--restart', '--mount', '--tmpfs', '--ulimit', '--pid', '--ipc', '--uts',
  '--userns', '--cgroupns', '--runtime', '--isolation', '--security-opt',
  '--storage-opt', '--sysctl', '--link', '--health-cmd', '--health-interval',
  '--health-retries', '--health-timeout', '--health-start-period', '--stop-signal', '--stop-timeout',
  '--shm-size', '--gpus', '--ip', '--ip6', '--mac-address',
  '--platform', '--pull', '-l', '-h', '--group-add', '--expose', '--domainname',
  '--blkio-weight', '--blkio-weight-device', '--cidfile', '--cgroup-parent',
  '--detach-keys', '--volumes-from', '--label-file', '--dns-opt', '--dns-option', '--dns-search', '--annotation',
  '--net', '--network-alias', '--cpuset-mems', '--memory-swappiness', '--volume-driver', '--kernel-memory',
  '--device-read-bps', '--device-write-bps', '--device-read-iops', '--device-write-iops',
  '--device-cgroup-rule', '--cpu-rt-period', '--cpu-rt-runtime', '--link-local-ip',
  '--health-start-interval', '--env-from-file',
];

export const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
const DOCKER_FALSY_EQ_VAL_RE = /^(?:false|0)$/i;
const DOCKER_FALSY_EQ_SUFFIX_RE = /=(?:false|0)$/;
const DOCKER_ALPHA_CHAR_RE = /[a-zA-Z]/;
const DOCKER_SHORT_CLUSTER_RE = /^-[a-zA-Z]/;
const DOCKER_SHORT_VALUE_CHAR_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS.filter(f => f.length === 2 && f.startsWith('-') && !f.startsWith('--')).map(f => f.slice(1)));

export function absorbsNextDockerShortValue(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length <= 2) return false;
  for (let j = 1; j < arg.length; j++) {
    if (DOCKER_SHORT_VALUE_CHAR_SET.has(arg[j] ?? '')) {
      return j === arg.length - 1;
    }
  }
  return false;
}

function stripLeadingDockerTtyShortFlags(arg: string, hasStdin: boolean): string | null {
  if (arg.startsWith('--') || arg.length < 2 || !arg.startsWith('-')) return null;
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (DOCKER_SHORT_VALUE_CHAR_SET.has(ch)) return stripped ? `${prefix}${arg.slice(j)}` : null;
    if (ch === '=') {
      const prev = j > 1 ? (arg[j - 1] ?? '') : '';
      if (prev === '') return null;
      const prevStripped = prev === 't' || (!hasStdin && prev === 'i');
      if (!prevStripped) return stripped ? `${prefix}${arg.slice(j)}` : null;
      return DOCKER_FALSY_EQ_VAL_RE.test(arg.slice(j + 1)) ? (stripped ? `${prefix}${prev}${arg.slice(j)}` : null) : prefix;
    }
    if (!DOCKER_ALPHA_CHAR_RE.test(ch)) return null;
    if (ch === 't' || (!hasStdin && ch === 'i')) { stripped = true; continue; }
    prefix += ch;
  }
  return stripped ? prefix : null;
}

// [SIDE-EFFECT]: Mutates `args` in place, invokes `onSync`, logs healing warnings, and strips `-i`/`--interactive` only when `hasStdin` is false.
export function stripDockerTtyFlags(
  args: string[],
  hasStdin: boolean,
  onSync?: () => void,
  runExecIdx?: number,
): void {
  if (runExecIdx !== undefined && runExecIdx < 0) return;
  let seenRunOrExec = runExecIdx !== undefined;
  let expectFlagValue = false;
  let newArgs: string[] | null = null;
  const startIdx = runExecIdx !== undefined ? runExecIdx + 1 : 0;

  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenRunOrExec) {
      if (arg === 'run' || arg === 'exec') seenRunOrExec = true;
      continue;
    }
    if (expectFlagValue) { expectFlagValue = false; newArgs?.push(arg); continue; }
    if (arg === '--' || !arg.startsWith('-')) {
      if (newArgs === null) return;
      newArgs.push(...args.slice(i));
      break;
    }
    if (DOCKER_VALUE_FLAG_SET.has(arg)) { expectFlagValue = true; newArgs?.push(arg); continue; }
    if (arg.length > 2 && !arg.startsWith('--') && DOCKER_SHORT_VALUE_CHAR_SET.has(arg[1] ?? '')) { newArgs?.push(arg); continue; }
    if (arg === '--tty' || arg === '-t') {
      newArgs ??= args.slice(0, i);
      continue;
    }
    if (arg === '--interactive' || arg === '-i') {
      if (hasStdin) newArgs?.push(arg);
      else newArgs ??= args.slice(0, i);
      continue;
    }
    if (arg.includes('=')) {
      const lowArg = arg.toLowerCase();
      const isFalsyEq = DOCKER_FALSY_EQ_SUFFIX_RE.test(lowArg);
      if ((lowArg.startsWith('--tty=') || arg.startsWith('-t=')) && !isFalsyEq) {
        newArgs ??= args.slice(0, i);
        continue;
      }
      if ((lowArg.startsWith('--interactive=') || arg.startsWith('-i=')) && !isFalsyEq) {
        if (hasStdin) newArgs?.push(arg);
        else newArgs ??= args.slice(0, i);
        continue;
      }
    }
    const strippedShort = DOCKER_SHORT_CLUSTER_RE.test(arg) ? stripLeadingDockerTtyShortFlags(arg, hasStdin) : null;
    if (strippedShort === '') { newArgs ??= args.slice(0, i); continue; }
    if (strippedShort !== null) {
      const kept = `-${strippedShort}`;
      if (kept !== arg) { newArgs ??= args.slice(0, i); newArgs.push(kept); } else { newArgs?.push(arg); }
      expectFlagValue = (kept.length === 2 && DOCKER_SHORT_VALUE_CHAR_SET.has(kept[1] ?? '')) || absorbsNextDockerShortValue(kept);
      continue;
    }
    newArgs?.push(arg);
    expectFlagValue = absorbsNextDockerShortValue(arg);
  }

  if (newArgs === null) return;

  args.length = 0;
  args.push(...newArgs);
  onSync?.();
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: You attempted to run a Docker command with a TTY flag. Because 'agent-exec.ts' uses \`shell: false\` and pipes stdio, TTY allocation is NOT supported. Automatically stripping TTY flags (-t, --tty) to prevent process hanging... (Frictionless Recovery)${ANSI_RESET}`);
  if (!hasStdin) {
    logWarn(`   Also stripping interactive flags (-i, --interactive) since no stdin payload was provided.`);
  }
}

// [INVARIANT]: Honors `--entrypoint` precedence over positional container command arguments.
export function extractDockerRunExecCommand(args: readonly string[], runExecIdx?: number): { containerCmd: string; containerCmdArgs: string[] } | null {
  if (runExecIdx !== undefined && runExecIdx < 0) return null;
  let foundRunExec = runExecIdx !== undefined;
  let skipNextValue = false;
  let capturedEntrypoint: string | null = null;
  let expectingEntrypointVal = false;
  let containerName: string | null = null;
  let containerCmd: string | null = null;
  let pastDoubleDash = false;
  const containerCmdArgs: string[] = [];

  for (let i = runExecIdx !== undefined ? runExecIdx + 1 : 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!foundRunExec) {
      if (runExecIdx !== undefined ? i === runExecIdx : (arg === 'run' || arg === 'exec')) foundRunExec = true;
      continue;
    }
    if (expectingEntrypointVal) {
      expectingEntrypointVal = false;
      capturedEntrypoint = arg.trim().length > 0 ? arg : null;
      continue;
    }
    if (skipNextValue) { skipNextValue = false; continue; }
    if (!pastDoubleDash && containerCmd === null && arg === '--') {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && !containerName && (arg === '-T' || arg === '--no-TTY')) continue;
    if (!pastDoubleDash && !containerName && arg.startsWith('-')) {
      if (arg === '--entrypoint') {
        expectingEntrypointVal = true;
      } else if (arg.startsWith('--entrypoint=')) {
        const val = arg.slice('--entrypoint='.length);
        capturedEntrypoint = val.trim().length > 0 ? val : null;
      } else if (DOCKER_VALUE_FLAG_SET.has(arg) || (arg.startsWith('--') && arg.includes('='))) {
        if (!arg.includes('=')) skipNextValue = true;
      } else if (absorbsNextDockerShortValue(arg)) {
        skipNextValue = true;
      }
      continue;
    }
    if (!containerName) {
      containerName = arg;
      if (capturedEntrypoint !== null) containerCmd = capturedEntrypoint;
      continue;
    }
    if (!containerCmd) { containerCmd = arg; continue; }
    containerCmdArgs.push(arg);
  }

  if (containerCmd === null) return null;
  return { containerCmd, containerCmdArgs };
}

function hasComposeNoTtyBeforeService(args: readonly string[], targetIdx: number): boolean {
  for (let i = targetIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-T' || a === '--no-TTY') return true;
    if (a.startsWith('-')) {
      if ((DOCKER_VALUE_FLAG_SET.has(a) || absorbsNextDockerShortValue(a)) && i + 1 < args.length) i++;
      continue;
    }
    break;
  }
  return false;
}

// [SIDE-EFFECT]: Strips TTY/`-i` flags in place, injects compose `-T`, and exits on blocked interactive REPL commands.
export function guardDockerTtyAndRepl(
  ctx: ExecutionContext,
  isComposeExec: boolean,
  isComposeRun: boolean,
  runExecIdx?: number,
): void {
  const { args, payload } = ctx;
  stripDockerTtyFlags(args, Boolean(payload.stdin), () => {
    if (payload.type === 'command') payload.args = args;
  }, runExecIdx);

  if (isComposeExec || isComposeRun) {
    const targetCmd = isComposeExec ? 'exec' : 'run';
    const targetIndex = runExecIdx !== undefined && runExecIdx >= 0 ? runExecIdx : args.indexOf(targetCmd);
    if (targetIndex !== -1 && !hasComposeNoTtyBeforeService(args, targetIndex)) {
      args.splice(targetIndex + 1, 0, '-T');
      if (payload.type === 'command') payload.args = args;
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-T' into docker compose ${targetCmd} to forcefully disable TTY allocation... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }

  const parsed = extractDockerRunExecCommand(args, runExecIdx);
  if (parsed !== null) {
    guardContainerCommandTarget(parsed.containerCmd, parsed.containerCmdArgs, Boolean(payload.stdin), 'docker ...');
  }
}
