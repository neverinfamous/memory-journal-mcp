// @ts-nocheck
import { type ChildProcess, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { isWslEnvCommand, sanitizeInnerWslEnvArgs } from './wsl-env-sanitizer.js';

export { sanitizeInnerWslEnvArgs };

export const processManagerHooks: { onKill?: (pid: number) => void }[] = [];

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (typeof err === 'object' && err !== null && 'code' in err) {
      return err.code === 'EPERM';
    }
    return false;
  }
}

const isPidStillRunning = isPidAlive;
const sweptWinChildren = new WeakSet<ChildProcess>();

function rememberChild(parentMap: Map<number, number[]>, rawLine: string): void {
  const line = rawLine.trim();
  if (line.length === 0) return;
  const commaIdx = line.indexOf(',');
  if (commaIdx === -1) return;
  const ppid = parseInt(line.slice(0, commaIdx), 10);
  const childPid = parseInt(line.slice(commaIdx + 1), 10);
  if (Number.isNaN(ppid) || Number.isNaN(childPid) || childPid <= 0) return;
  const list = parentMap.get(ppid);
  if (list !== undefined) list.push(childPid);
  else parentMap.set(ppid, [childPid]);
}

function enqueueChild(state: { ordered: number[]; visited: Set<number>; queue: number[] }, childPid: number): void {
  if (state.visited.has(childPid) || childPid === process.pid) return;
  state.visited.add(childPid);
  state.ordered.push(childPid);
  state.queue.push(childPid);
}

function collectDescendants(parentMap: Map<number, number[]>, rootPid: number): number[] {
  const state = { ordered: [] as number[], visited: new Set<number>([rootPid]), queue: [rootPid] };
  let head = 0;
  while (head < state.queue.length) {
    const current = state.queue[head++];
    const children = current === undefined ? undefined : parentMap.get(current);
    if (children === undefined) continue;
    for (const childPid of children) enqueueChild(state, childPid);
  }
  return state.ordered;
}

function isIgnorableKillError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ESRCH' || code === 'EPERM' || code === 'ENOENT';
}

function logUnexpectedKillError(scope: string, err: unknown): void {
  if (!isIgnorableKillError(err)) {
    console.error(`⚠️ [process-manager] ${scope} warning: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function killPidBatchHard(targetPids: readonly number[]): void {
  const alivePids = targetPids.filter((pid) => isPidAlive(pid));
  if (alivePids.length === 0) return;
  for (let i = 0; i < alivePids.length; i += 32) {
    const slice = alivePids.slice(i, i + 32);
    const tkArgs: string[] = [];
    for (const pid of slice) tkArgs.push('/pid', String(pid));
    tkArgs.push('/t', '/f');
    try {
      spawnSync('taskkill.exe', tkArgs, {
        shell: false,
        timeout: 5000,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err: unknown) {
      logUnexpectedKillError('taskkill batch', err);
    }
    for (const pid of slice) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err: unknown) {
        logUnexpectedKillError(`SIGKILL pid ${pid}`, err);
      }
    }
  }
}

/**
 * [INTENT]: Enumerate Windows parent->children PID edges via CIM (`Win32_Process`) when `taskkill /T` fails
 * under concurrent WMI contention (`wmic.exe` is removed on Windows 11 24H2+).
 */
function killWindowsDescendantsFallback(rootPid: number): void {
  try {
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'Get-CimInstance Win32_Process -Property ParentProcessId,ProcessId | ForEach-Object { "$($_.ParentProcessId),$($_.ProcessId)" }',
      ],
      { encoding: 'utf8', timeout: 10000, windowsHide: true },
    );
    if (ps.error || typeof ps.stdout !== 'string' || ps.stdout.length === 0) return;
    const parentMap = new Map<number, number[]>();
    for (const rawLine of ps.stdout.split(/\r?\n/)) rememberChild(parentMap, rawLine);
    const ordered = collectDescendants(parentMap, rootPid);
    const bottomUp = ordered.slice().reverse();
    killPidBatchHard(bottomUp);
  } catch (err: unknown) {
    logUnexpectedKillError('Windows descendant snapshot', err);
  }
}

export const WSL_UUID_ARG = /^AGENT_EXEC_WSL_UUID=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WSL_PREFIX_VAL_FLAGS: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
// [INVARIANT]: Exact literal is coupled to wrapFinalWslCommand in wsl-command-wrapper.ts; drift breaks findWslEnvUuidArg and WSL2 process-group reaping.
const WSL_TILDE_SH_SCRIPT = 'cd -- "$1" && shift && exec "$@"';
const WSL_MGMT_FLAGS: ReadonlySet<string> = new Set([
  '-l', '--list', '--status', '--shutdown', '-t', '--terminate', '--unregister',
  '--export', '--import', '--import-in-place', '-s', '--set-default', '--set-version',
  '--set-default-version', '--update', '--install', '--mount', '--unmount', '--manage',
  '-v', '--version', '-h', '--help',
]);

const WSL_UUID_NAME_PREFIX = 'AGENT_EXEC_WSL_UUID=';

export function findWslEnvUuidArg(args: readonly string[]): string | undefined {
  let cmdStartIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') { cmdStartIdx = i + 1; break; }
    if (WSL_PREFIX_VAL_FLAGS.has(low)) { i++; continue; }
    if (low.startsWith('-')) continue;
    cmdStartIdx = i;
    break;
  }
  if (cmdStartIdx === -1 || cmdStartIdx >= args.length) return undefined;
  if (
    args[cmdStartIdx] === 'sh'
    && args[cmdStartIdx + 1] === '-c'
    && args[cmdStartIdx + 2] === WSL_TILDE_SH_SCRIPT
    && args[cmdStartIdx + 3] === '_'
    && cmdStartIdx + 5 < args.length
  ) {
    cmdStartIdx += 5;
  }
  if (!isWslEnvCommand(args[cmdStartIdx] ?? '')) return undefined;
  let foundUuid: string | undefined;
  let uuidCount = 0;
  for (let j = cmdStartIdx + 1; j < args.length; j++) {
    const tok = args[j] ?? '';
    if (tok.startsWith('-') || tok.startsWith('=') || !tok.includes('=')) break;
    if (tok.startsWith(WSL_UUID_NAME_PREFIX)) {
      uuidCount++;
      foundUuid = WSL_UUID_ARG.test(tok) ? tok : undefined;
    }
  }
  return uuidCount === 1 ? foundUuid : undefined;
}

export function isWslManagementCommand(args: readonly string[]): boolean {
  let sawMgmt = false;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') return sawMgmt && i + 1 >= args.length;
    if (WSL_PREFIX_VAL_FLAGS.has(low)) { i++; continue; }
    if (WSL_MGMT_FLAGS.has(low) || low.startsWith('--install=') || low.startsWith('--mount=')) { sawMgmt = true; continue; }
    if (low.startsWith('-')) continue;
    return sawMgmt;
  }
  return sawMgmt;
}

// [INVARIANT]: Skips management commands; injects `AGENT_EXEC_WSL_UUID` via `-e env` for `/proc/*/environ` cleanup and wraps leading `VAR=VAL`.
export function injectUuidIntoDirectWslArgs(args: string[]): string[] {
  if (isWslManagementCommand(args)) return args;
  let execMarkerIdx = -1;
  let hasExecFlag = false;
  let cmdStartIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    if (low === '--') { execMarkerIdx = i; cmdStartIdx = i + 1; break; }
    if (low === '-e' || low === '--exec') { hasExecFlag = true; execMarkerIdx = i; cmdStartIdx = i + 1; break; }
    if (WSL_PREFIX_VAL_FLAGS.has(low)) { i++; continue; }
    if (low.startsWith('-')) continue;
    cmdStartIdx = i;
    break;
  }
  if (cmdStartIdx === -1 || cmdStartIdx >= args.length) return args;
  const prefix = hasExecFlag ? args.slice(0, execMarkerIdx + 1) : [...args.slice(0, execMarkerIdx !== -1 ? execMarkerIdx : cmdStartIdx), '-e'];
  const envPair = `AGENT_EXEC_WSL_UUID=${crypto.randomUUID()}`;
  const rawRest = args.slice(cmdStartIdx);
  const rest = (
    rawRest[0] === 'sh' && rawRest[1] === '-c' && rawRest[2] === WSL_TILDE_SH_SCRIPT && rawRest[3] === '_' && rawRest.length > 5
  )
    ? [...rawRest.slice(0, 5), ...sanitizeInnerWslEnvArgs(rawRest.slice(5), envPair)]
    : sanitizeInnerWslEnvArgs(rawRest, envPair);
  const wrapped = (rest[0] ?? '').includes('=') ? ['sh', '-c', 'exec "$@"', '_', ...rest] : rest;
  return [...prefix, 'env', envPair, ...wrapped];
}

export function extractWslDistroArgs(spawnargs: readonly string[]): string[] {
  const startIdx = /^wsl(?:\.exe)?$/i.test(path.basename(spawnargs[0] ?? '')) ? 1 : 0;
  for (let i = startIdx; i < spawnargs.length; i++) {
    const arg = spawnargs[i];
    if (arg === undefined) continue;
    const low = arg.toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') break;
    if ((low === '-d' || low === '--distribution') && spawnargs[i + 1] !== undefined) {
      return ['-d', spawnargs[i + 1] ?? ''];
    }
    if (low.startsWith('--distribution=')) {
      const distro = arg.slice('--distribution='.length);
      if (distro.length > 0) return ['-d', distro];
    }
    if (!arg.startsWith('-')) break;
    if (WSL_PREFIX_VAL_FLAGS.has(low)) i++;
  }
  return [];
}

function killWslProcessGroup(spawnargs: readonly string[]): void {
  const firstBase = path.basename(spawnargs[0] ?? '').toLowerCase().replace(/\.exe$/, '');
  const wslArgs = firstBase === 'wsl' ? spawnargs.slice(1) : spawnargs;
  const uuidArg = findWslEnvUuidArg(wslArgs);
  if (uuidArg === undefined) return;
  try {
    const distroArgs = extractWslDistroArgs(spawnargs);
    const killScript = `pids=$(grep -l -z -F -x '${uuidArg}' /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); if [ -n "$pids" ]; then for pid in $pids; do kill -9 -$pid 2>/dev/null || kill -9 $pid 2>/dev/null; done; fi`;
    spawnSync('wsl.exe', [...distroArgs, '-u', 'root', '-e', 'sh', '-c', killScript], { stdio: 'ignore', timeout: 10000, windowsHide: true });
  } catch (err: unknown) {
    logUnexpectedKillError('WSL process group kill', err);
  }
}

function taskkillTree(pid: number): 'killed' | 'exited' | 'failed' {
  if (!isPidStillRunning(pid)) return 'exited';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = spawnSync('taskkill.exe', ['/pid', pid.toString(), '/t', '/f'], {
        shell: false,
        timeout: 10000,
        stdio: 'ignore',
        windowsHide: true,
      });
      if (!result.error && result.status === 0) return 'killed';
      if (!isPidStillRunning(pid)) return 'exited';
    } catch (err: unknown) {
      if (!isIgnorableKillError(err)) {
        logUnexpectedKillError(`taskkill tree pid ${pid}`, err);
        break;
      }
    }
  }
  return 'failed';
}

function killWindowsTree(child: ChildProcess, pid: number, parentGone: boolean, hasExited: boolean): void {
  const spawnfile = child.spawnfile || '';
  const spawnargs: string[] = child.spawnargs;
  const baseSpawn = path.basename(spawnfile).toLowerCase().replace(/\.exe$/, '');
  const alreadySwept = sweptWinChildren.has(child);
  // [SIDE-EFFECT]: Sweep WSL2 process groups before taskkillTree/child.kill (killing wsl.exe orphans Linux children); sweptWinChildren guards duplicate sweeps.
  if (baseSpawn === 'wsl' && !alreadySwept) {
    sweptWinChildren.add(child);
    killWslProcessGroup(spawnargs);
  }
  if (hasExited) {
    if (!sweptWinChildren.has(child)) {
      sweptWinChildren.add(child);
      killWindowsDescendantsFallback(pid);
    }
    return;
  }
  if (parentGone) {
    if (isPidStillRunning(pid)) {
      sweptWinChildren.add(child);
      if (taskkillTree(pid) === 'failed') killWindowsDescendantsFallback(pid);
    } else if (!sweptWinChildren.has(child)) {
      sweptWinChildren.add(child);
      killWindowsDescendantsFallback(pid);
    }
  } else {
    sweptWinChildren.add(child);
    const tkStatus = taskkillTree(pid);
    if (tkStatus === 'failed') killWindowsDescendantsFallback(pid);
  }
  try {
    child.kill('SIGKILL');
  } catch (err: unknown) {
    logUnexpectedKillError(`child.kill SIGKILL pid ${pid}`, err);
  }
}

function killUnixTree(child: ChildProcess, pid: number, force = true, parentGone = false): void {
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  let killedGroup = false;
  try {
    process.kill(-pid, signal);
    killedGroup = true;
  } catch (err: unknown) {
    logUnexpectedKillError(`process.kill -${pid} ${signal}`, err);
  }
  if (!killedGroup && !parentGone) {
    try {
      process.kill(pid, signal);
    } catch (err: unknown) {
      logUnexpectedKillError(`process.kill ${pid} ${signal}`, err);
    }
  }
  if (force) {
    if (!parentGone) {
      try {
        child.kill('SIGKILL');
      } catch (err: unknown) {
        logUnexpectedKillError(`child.kill SIGKILL pid ${pid}`, err);
      }
    }
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err: unknown) {
      logUnexpectedKillError(`delayed process.kill -${pid}`, err);
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGKILL');
    } catch (err: unknown) {
      logUnexpectedKillError(`delayed child.kill ${pid}`, err);
    }
  }, 5000).unref();
}

export function killProcessTree(child: ChildProcess, force = true): void {
  if (child.pid === undefined || child.pid === 0) return;
  const pid = child.pid;
  const hasExited = child.exitCode !== null || child.signalCode !== null;
  const parentGone = child.killed || hasExited;
  for (const hook of processManagerHooks) {
    if (hook.onKill) {
      try { hook.onKill(pid); } catch (err: unknown) {
        console.error(`⚠️ Process kill hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (process.platform === 'win32') killWindowsTree(child, pid, parentGone, hasExited);
  else killUnixTree(child, pid, force, parentGone);
}
