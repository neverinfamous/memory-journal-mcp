// @ts-nocheck
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { type ExecutionContext } from './types.js';

const PIP_VALUE_FLAGS = new Set([
  '--timeout', '--cache-dir', '-c', '--constraint', '-i', '--index-url', '--extra-index-url',
  '--proxy', '--cert', '--client-cert', '--trusted-host', '-r', '--requirement', '-e', '--editable', '-t', '--target',
  '--python', '--exists-action', '--log', '--config-file',
]);
const PYTHON_PRE_MODULE_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs']);
const CONDA_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['install', 'create', 'update', 'upgrade', 'remove', 'uninstall']);
const PYTHON_CLI_SET: ReadonlySet<string> = new Set(['python', 'python.exe', 'python3', 'python3.exe']);
const PIP_CLI_SET: ReadonlySet<string> = new Set(['pip', 'pip3', 'pip.exe', 'pip3.exe', 'pip.cmd', 'pip3.cmd']);
const CONDA_CLI_SET: ReadonlySet<string> = new Set(['conda', 'conda.exe', 'conda.bat', 'conda.cmd', 'mamba', 'mamba.exe', 'mamba.bat', 'mamba.cmd']);

export function syncPmPayloadArgs(ctx: ExecutionContext, args: string[]): void {
  if ('command' in ctx.payload) ctx.payload.args = args;
}

export function hasPreDashArg(args: readonly string[], limit: number, a1: string, a2?: string): boolean {
  for (let i = 0; i < limit; i++) {
    const a = args[i];
    if (a === a1 || (a2 !== undefined && a === a2)) return true;
  }
  return false;
}

export function insertFlagAtLimit(args: string[], ddIdx: number, flag: string): number {
  if (ddIdx === -1) { args.push(flag); return -1; }
  args.splice(ddIdx, 0, flag);
  return ddIdx + 1;
}

function resolvePipAfterM(rest: string, nextArg: string | undefined, idx: number): number {
  if (rest.length > 0) return rest === 'pip' ? idx + 1 : -1;
  return nextArg === 'pip' ? idx + 2 : -1;
}

function findPythonPipStartIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return -1;
    if (PYTHON_PRE_MODULE_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('--')) continue;
    if (!a.startsWith('-')) return -1;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j] ?? '';
      if (ch === 'c') return -1;
      if (ch === 'W' || ch === 'X') {
        if (j === a.length - 1) i++;
        break;
      }
      if (ch === 'm') return resolvePipAfterM(a.slice(j + 1), args[i + 1], i);
    }
  }
  return -1;
}

function pushFlagBeforeDoubleDash(args: string[], flag: string): void {
  const ddIdx = args.indexOf('--');
  if (ddIdx !== -1) args.splice(ddIdx, 0, flag);
  else args.push(flag);
}

function findPipSubcommand(pipArgs: readonly string[]): string | undefined {
  for (let i = 0; i < pipArgs.length; i++) {
    const a = pipArgs[i];
    if (a === undefined || a === '--') break;
    if (PIP_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return a;
  }
  return undefined;
}

function ensureSystemPreDashFlag(
  ctx: ExecutionContext,
  args: string[],
  ddIdx: number,
  flag: string,
  banner: string,
  altFlag?: string,
): void {
  if (hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, flag, altFlag)) return;
  insertFlagAtLimit(args, ddIdx, flag);
  syncPmPayloadArgs(ctx, args);
  console.error(banner);
}

/**
 * [INTENT]: Inject non-interactive confirmation flags into system package managers (apt, apk,
 * pacman, yum, dnf, conda, mamba, pip) so agent commands never hang waiting for prompts.
 */
export function applySystemPackageFlags(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  envOverrides: Record<string, string>,
  getSubCmd: (cmd: string, cmdArgs: readonly string[]) => string | undefined,
): void {
  if (cmdBasename === 'apt' || cmdBasename === 'apt-get') {
    const ddIdx = args.indexOf('--');
    envOverrides['DEBIAN_FRONTEND'] = 'noninteractive';
    if (!hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, '-y', '--yes')) {
      args.unshift('-y');
      syncPmPayloadArgs(ctx, args);
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into apt/apt-get command to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
    return;
  }
  if (cmdBasename === 'apk') {
    const ddIdx = args.indexOf('--');
    if (hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, 'add', 'del')) {
      ensureSystemPreDashFlag(ctx, args, ddIdx, '--no-interactive', `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '--no-interactive' into apk command... (Frictionless Recovery)${ANSI_RESET}`);
    }
    return;
  }
  if (cmdBasename === 'pacman' || cmdBasename === 'pacman.exe') {
    const ddIdx = args.indexOf('--');
    const preArgs = ddIdx === -1 ? args : args.slice(0, ddIdx);
    const isTxn = preArgs.some(a =>
      a === '--sync' || a === '--remove' || a === '--upgrade' || a === '--database' || a === '--files'
      || (/^-[a-zA-Z]*[SRUDF]/.test(a) && !a.startsWith('--')),
    );
    if (isTxn) {
      ensureSystemPreDashFlag(ctx, args, ddIdx, '--noconfirm', `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '--noconfirm' into pacman command... (Frictionless Recovery)${ANSI_RESET}`);
    }
    return;
  }
  if (cmdBasename === 'yum' || cmdBasename === 'dnf') {
    ensureSystemPreDashFlag(
      ctx,
      args,
      args.indexOf('--'),
      '-y',
      `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into ${cmdBasename} command... (Frictionless Recovery)${ANSI_RESET}`,
      '--yes',
    );
    return;
  }
  if (CONDA_CLI_SET.has(cmdBasename)) {
    const ddIdx = args.indexOf('--');
    if (!hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, '-y', '--yes')) {
      const subCmd = getSubCmd(cmdBasename, args);
      if (subCmd !== undefined && CONDA_INTERACTIVE_SUBCMDS.has(subCmd)) {
        ensureSystemPreDashFlag(ctx, args, ddIdx, '-y', `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into ${cmdBasename} ${subCmd} command to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    return;
  }
  const isPythonCmd = PYTHON_CLI_SET.has(cmdBasename);
  const pipStartIdx = isPythonCmd ? findPythonPipStartIndex(args) : -1;
  const isPythonPip = pipStartIdx !== -1;
  if (PIP_CLI_SET.has(cmdBasename) || isPythonPip) {
    const pipArgs = isPythonPip ? args.slice(pipStartIdx) : args;
    const pipDdIdx = pipArgs.indexOf('--');
    const pipLimit = pipDdIdx === -1 ? pipArgs.length : pipDdIdx;
    if (
      findPipSubcommand(pipArgs) === 'uninstall'
      && !hasPreDashArg(pipArgs, pipLimit, '-y', '--yes')
      && !hasPreDashArg(pipArgs, pipLimit, '-h', '--help')
    ) {
      pushFlagBeforeDoubleDash(args, '-y');
      syncPmPayloadArgs(ctx, args);
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into pip uninstall to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}
