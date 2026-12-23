// @ts-nocheck
import path from 'node:path';
import { classifyShortInlineFlag } from '../argv/shell-cli-parsers.js';
import { PM_RUNNER_DIR_FLAGS, normalizeToolBasename } from '../argv/tool-specs.js';
import { normalizeStandaloneCommitEntrypointArgs } from '../commit-script-resolver.js';
import { convertToWindowsPath } from '../command-utils.js';
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { type ExecutionContext } from './types.js';
import { resolvePackageProjectDir, rewriteJsPackageManager, stripScopedInteractiveFlags } from './package-manager-js-rewrites.js';
import { applyPackageManagerTimeouts, isDlxPackageResolution } from './package-manager-timeouts.js';
import {
  guardCorePmDelegateCallAndShellArgs, healMissingAgentScriptArgs, normalizeSearchPackageSpec,
  rewriteToolBinary, rewriteTsxInvocation, splitJoinedTestTargetArgs,
  translateNativeOrDlxTool, translateNativeOrMcpTarget, tryAccelerateCommitForPm,
} from './package-manager-tool-rewrites.js';
import { PNPM_SHELL_MODE_FLAGS, guardPmCallFlagValues, guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { nestedAgentExec } from './system-timeout-flags.js';
import { PKG_VALUE_FLAGS, isPmArgConsumingNext } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const CORE_JS_PM_CMDS = new Set(['npm', 'npm.cmd', 'npm.exe', 'pnpm', 'pnpm.cmd', 'pnpm.exe', 'yarn', 'yarn.cmd', 'yarn.exe', 'bun', 'bun.cmd', 'bun.exe']);
const RUNNER_CMDS = new Set(['npx', 'npx.cmd', 'npx.exe', 'pnpx', 'pnpx.cmd', 'pnpx.exe', 'bunx', 'bunx.cmd', 'bunx.exe']);
const ALL_JS_PM_CMDS = new Set([...CORE_JS_PM_CMDS, ...RUNNER_CMDS]);

function syncPmPayloadArgs(ctx: ExecutionContext, args: string[]): void {
  if ('command' in ctx.payload) ctx.payload.args = args;
}

const PIP_VALUE_FLAGS = new Set([
  '--timeout', '--cache-dir', '-c', '--constraint', '-i', '--index-url', '--extra-index-url',
  '--proxy', '--cert', '--client-cert', '--trusted-host', '-r', '--requirement', '-e', '--editable', '-t', '--target',
  '--python', '--exists-action', '--log', '--config-file',
]);
const PYTHON_PRE_MODULE_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs']);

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

const CONDA_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['install', 'create', 'update', 'upgrade', 'remove', 'uninstall']);
const PYTHON_CLI_SET: ReadonlySet<string> = new Set(['python', 'python.exe', 'python3', 'python3.exe']);
const PIP_CLI_SET: ReadonlySet<string> = new Set(['pip', 'pip3', 'pip.exe', 'pip3.exe']);
const CONDA_CLI_SET: ReadonlySet<string> = new Set(['conda', 'conda.exe', 'mamba', 'mamba.exe']);
const PM_INIT_CREATE_SET: ReadonlySet<string> = new Set(['init', 'create']);
const PM_INSTALL_UPGRADE_SET: ReadonlySet<string> = new Set(['install', 'add', 'update', 'upgrade']);
const PM_PKG_RESOLUTION_SET: ReadonlySet<string> = new Set(['install', 'i', 'ci', 'add', 'update', 'up', 'upgrade', 'dedupe']);
const PM_PUBLISH_AUTH_SET: ReadonlySet<string> = new Set(['login', 'adduser', 'publish']);

const BUN_TEST_REL_PATH_RE = /^\.[a-zA-Z0-9_].*[/\\]/;

function hasPreDashArg(args: readonly string[], limit: number, a1: string, a2?: string): boolean {
  for (let i = 0; i < limit; i++) {
    const a = args[i];
    if (a === a1 || (a2 !== undefined && a === a2)) return true;
  }
  return false;
}

function insertFlagAtLimit(args: string[], ddIdx: number, flag: string): number {
  if (ddIdx === -1) { args.push(flag); return -1; }
  args.splice(ddIdx, 0, flag);
  return ddIdx + 1;
}

function ensureSystemPreDashFlag(ctx: ExecutionContext, args: string[], ddIdx: number, flag: string, banner: string, altFlag?: string): void {
  if (hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, flag, altFlag)) return;
  insertFlagAtLimit(args, ddIdx, flag);
  syncPmPayloadArgs(ctx, args);
  console.error(banner);
}

function applySystemPackageFlags(ctx: ExecutionContext, cmdBasename: string, args: string[], envOverrides: Record<string, string>): void {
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
    ensureSystemPreDashFlag(ctx, args, args.indexOf('--'), '--noconfirm', `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '--noconfirm' into pacman command... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  if (cmdBasename === 'yum' || cmdBasename === 'dnf') {
    ensureSystemPreDashFlag(ctx, args, args.indexOf('--'), '-y', `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into ${cmdBasename} command... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  if (CONDA_CLI_SET.has(cmdBasename)) {
    const ddIdx = args.indexOf('--');
    if (!hasPreDashArg(args, ddIdx === -1 ? args.length : ddIdx, '-y', '--yes')) {
      const subCmd = getCorePmPositionals(cmdBasename, args).positionals[0];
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
    if (findPipSubcommand(pipArgs) === 'uninstall' && !hasPreDashArg(pipArgs, pipDdIdx === -1 ? pipArgs.length : pipDdIdx, '-y', '--yes')) {
      pushFlagBeforeDoubleDash(args, '-y');
      syncPmPayloadArgs(ctx, args);
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into pip uninstall to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}

const BUN_TEST_VALUE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-t', '--test-name-pattern', '--timeout', '--rerun-each', '--bail', '--max-concurrency', '--preload', '-r']);

function normalizeBunTestDotSlashPaths(ctx: ExecutionContext, cmdBasename: string, args: string[]): void {
  if (!cmdBasename.startsWith('bun')) return;
  let modified = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (BUN_TEST_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    if (arg.startsWith('.') && BUN_TEST_REL_PATH_RE.test(arg)) {
      args[i] = `./${arg.replace(/\\/g, '/')}`;
      modified = true;
    }
  }
  if (modified && 'command' in ctx.payload) ctx.payload.args = args;
}

const CORE_PM_VALUE_FLAGS = PKG_VALUE_FLAGS;
const CONDA_VALUE_FLAGS = new Set(['-n', '--name', '-p', '--prefix']);
const BUN_EVAL_VALUE_FLAGS = new Set([
  '-e', '--eval', '-p', '--print', '--env-file', '--env-file-if-exists',
  '--preload', '-r', '--conditions', '--tsconfig-override',
]);

function getCorePmPositionals(cmdBasename: string, args: readonly string[], isBun = cmdBasename.startsWith('bun')): { positionals: string[]; firstPosIdx: number } {
  const isConda = cmdBasename.startsWith('conda') || cmdBasename.startsWith('mamba');
  const pmBase = normalizeToolBasename(cmdBasename);
  const out: string[] = [];
  let firstPosIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (
      isPmArgConsumingNext(pmBase, a, { allowShortCall: !isBun && out.length === 0, allowBareC: out.length === 0 })
      || (isBun && out.length === 0 && (BUN_EVAL_VALUE_FLAGS.has(a) || classifyShortInlineFlag('bun', a) !== null))
      || (isConda && CONDA_VALUE_FLAGS.has(a))
    ) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (firstPosIdx === -1) firstPosIdx = i;
    out.push(a);
  }
  return { positionals: out, firstPosIdx };
}

const TEST_SUBCMD_RE = /^(?:vitest|jest|pytest|playwright|cypress|test(?::.*|-.*)?|coverage(?::.*)?)$/i;
const TEST_RUNNER_ARG_RE = /^(?:vitest|jest|pytest|playwright|cypress)$/i;

function hasTestRunnerInvocation(subCmd: string | undefined, nonFlagArgs: readonly string[]): boolean {
  if (subCmd !== undefined && TEST_SUBCMD_RE.test(subCmd)) return true;
  return (subCmd === 'exec' || subCmd === 'run') && nonFlagArgs[1] !== undefined && TEST_RUNNER_ARG_RE.test(nonFlagArgs[1]);
}

function resolveInitialCorePmPositionals(
  rawCmd: string, args: readonly string[], isYarn: boolean, isPnpm: boolean, origIsBun: boolean,
  rewrittenNonFlagArgs: readonly string[], rewrittenFirstPosIdx: number, argsMutated: boolean,
): { positionals: readonly string[]; firstPosIdx: number } {
  if (!rawCmd.startsWith('npm') && !isYarn && !isPnpm) return getCorePmPositionals(rawCmd, args, origIsBun);
  if (!argsMutated) return { positionals: rewrittenNonFlagArgs, firstPosIdx: rewrittenFirstPosIdx };
  const rewrittenCmd = rewrittenFirstPosIdx >= 0 ? args[rewrittenFirstPosIdx] : undefined;
  return rewrittenNonFlagArgs.length > 0 && rewrittenCmd !== undefined
    ? { positionals: [rewrittenCmd, ...rewrittenNonFlagArgs.slice(1)], firstPosIdx: rewrittenFirstPosIdx }
    : getCorePmPositionals(rawCmd, args, origIsBun);
}

function handleCoreJsPm(
  ctx: ExecutionContext,
  rawCmd: string,
  args: string[],
  projectDir: string,
  preResolvedHostDir?: string,
  isAgentExecSelfCall = false,
): void {
  const { cmdBasename, isYarn, isPnpm, hostEffectiveDir, nonFlagArgs: rewrittenNonFlagArgs, firstPosIdx: rewrittenFirstPosIdx, argsMutated } = rewriteJsPackageManager(ctx, rawCmd, args, projectDir, preResolvedHostDir);
  ctx.envOverrides['CI'] = '1';
  ctx.envOverrides['PNPM_INTERACTIVE'] = 'false';

  const origIsBun = !(rawCmd.startsWith('npm') || isYarn || isPnpm) && cmdBasename.startsWith('bun');
  const isYarnOrPnpm = isYarn || isPnpm || cmdBasename.includes('yarn') || cmdBasename.includes('pnpm') || cmdBasename.startsWith('bun');
  const { positionals: initialPositionals, firstPosIdx } = resolveInitialCorePmPositionals(rawCmd, args, isYarn, isPnpm, origIsBun, rewrittenNonFlagArgs, rewrittenFirstPosIdx, argsMutated);
  stripScopedInteractiveFlags(args, cmdBasename, isYarnOrPnpm, ctx, initialPositionals);

  const nonFlagArgs = initialPositionals;
  const subCmd = nonFlagArgs[0];
  const targetIdx = guardCorePmDelegateCallAndShellArgs(rawCmd, cmdBasename, args, subCmd, rewrittenNonFlagArgs[0], origIsBun, isPnpm, firstPosIdx);
  if (translateNativeOrDlxTool(ctx, cmdBasename, args, subCmd, targetIdx !== -1 ? targetIdx : undefined)) return;

  if (subCmd === 'upgrade-interactive') {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'yarn upgrade-interactive' is a TUI tool and will hang. Use 'yarn upgrade' instead.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  if (
    subCmd !== undefined &&
    !cmdBasename.startsWith('pnpm') &&
    PM_INIT_CREATE_SET.has(subCmd)
  ) {
    const ddIdx = args.indexOf('--');
    const limit = ddIdx === -1 ? args.length : ddIdx;
    if (!hasPreDashArg(args, limit, '-y', '--yes')) {
      insertFlagAtLimit(args, ddIdx, '-y');
      syncPmPayloadArgs(ctx, args);
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into ${cmdBasename} ${subCmd} command to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  } else if (subCmd !== undefined && PM_INSTALL_UPGRADE_SET.has(subCmd) && cmdBasename.startsWith('npm')) {
    let ddIdx = args.indexOf('--');
    let limit = ddIdx === -1 ? args.length : ddIdx;
    let addedNpmFlag = false;
    if (!hasPreDashArg(args, limit, '--no-fund')) { ddIdx = insertFlagAtLimit(args, ddIdx, '--no-fund'); limit++; addedNpmFlag = true; }
    if (!hasPreDashArg(args, limit, '--no-audit')) { insertFlagAtLimit(args, ddIdx, '--no-audit'); addedNpmFlag = true; }
    if (addedNpmFlag) syncPmPayloadArgs(ctx, args);
  }
  if (isAgentExecSelfCall) return;

  if (subCmd !== undefined && PM_PUBLISH_AUTH_SET.has(subCmd)) {
    const envObj = ctx.payload.env;
    const hasPublishToken = Boolean(envObj?.['NPM_TOKEN'] || envObj?.['NODE_AUTH_TOKEN'] || process.env['NPM_TOKEN'] || process.env['NODE_AUTH_TOKEN']);
    if (!(subCmd === 'publish' && hasPublishToken)) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${cmdBasename} ${subCmd}' may be highly interactive (e.g., OTP prompts, auth) and will hang. Please configure token-based authentication non-interactively.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      process.exit(1);
    }
  }

  if (hasTestRunnerInvocation(subCmd, nonFlagArgs)) {
    splitJoinedTestTargetArgs(ctx, args);
    normalizeBunTestDotSlashPaths(ctx, cmdBasename, args);
  }

  const tsxBin = (subCmd === 'tsx' || subCmd === 'ts-node')
    ? subCmd
    : ((subCmd === 'exec' || subCmd === 'run') && (nonFlagArgs[1] === 'tsx' || nonFlagArgs[1] === 'ts-node') ? nonFlagArgs[1] : undefined);
  if (tsxBin !== undefined) {
    const tsxIdx = firstPosIdx === -1 ? -1 : (args[firstPosIdx] === tsxBin ? firstPosIdx : args.indexOf(tsxBin, firstPosIdx + 1));
    if (tsxIdx !== -1) rewriteTsxInvocation(ctx, tsxBin, args, tsxIdx + 1, hostEffectiveDir);
  }

  const subCmdLower = subCmd !== undefined ? subCmd.toLowerCase() : (isYarn ? 'install' : '');
  const isDlxPmResolution = (subCmdLower === 'dlx' || subCmdLower === 'x')
    && firstPosIdx !== -1
    && isDlxPackageResolution(args, firstPosIdx + 1, PM_HELP_VALUE_FLAGS, CORE_PM_VALUE_FLAGS, PM_PKG_RESOLUTION_SET);
  const isPackageResolution = PM_PKG_RESOLUTION_SET.has(subCmdLower) || isDlxPmResolution;
  const targetScript = (subCmd === 'run' || subCmd === 'exec') ? nonFlagArgs[1] : subCmd;
  applyPackageManagerTimeouts(ctx, cmdBasename, args, isPackageResolution, targetScript, subCmd, hostEffectiveDir);
}

const RUNNER_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--userconfig', '--cwd']);
const PNPM_COMPAT_VALUE_PREFIX_FLAGS = new Set([...PM_RUNNER_DIR_FLAGS, '--filter', '--filter-prod', '-F']);
const PM_HELP_VALUE_FLAGS = new Set([...RUNNER_VALUE_FLAGS, ...CORE_PM_VALUE_FLAGS]);

const NON_HELP_PASSTHROUGH_SUBCMDS = new Set(['exec', 'dlx', 'x', 'run', 'tsx', 'ts-node']);
const LOWER_V_VERSION_PM_CMDS: ReadonlySet<string> = new Set([...ALL_JS_PM_CMDS, 'apt', 'apt-get']);

function hasPackageManagerHelpFlag(args: readonly string[], cmdBasename: string): boolean {
  const pmBase = normalizeToolBasename(cmdBasename);
  const isPnpx = pmBase === 'pnpx';
  const isBun = pmBase === 'bun';
  let subCmd: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (
      isPmArgConsumingNext(pmBase, a, { allowShortCall: !isPnpx, allowBareC: !isPnpx })
      || (isBun && subCmd === undefined && (BUN_EVAL_VALUE_FLAGS.has(a) || classifyShortInlineFlag('bun', a) !== null))
    ) { i++; continue; }
    if (a === '-h' || a === '-V' || a === '--version' || (a === '-v' && LOWER_V_VERSION_PM_CMDS.has(cmdBasename))) return subCmd === undefined;
    if (a === '--help') {
      return subCmd === undefined || (!RUNNER_CMDS.has(cmdBasename) && !NON_HELP_PASSTHROUGH_SUBCMDS.has(subCmd));
    }
    if (a.startsWith('-')) continue;
    if (subCmd === undefined) {
      subCmd = a;
      if (RUNNER_CMDS.has(cmdBasename) || NON_HELP_PASSTHROUGH_SUBCMDS.has(subCmd)) break;
      continue;
    }
    break;
  }
  return false;
}

const PM_COMPAT_PREFIX_EQ_RE = /^(?:--dir|-C|--prefix|--filter|--filter-prod)=/;

function collectPnpmCompatPrefixFlags(args: readonly string[], limitIdx: number): string[] {
  const compat: string[] = [];
  for (let i = 0; i < limitIdx; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (PNPM_COMPAT_VALUE_PREFIX_FLAGS.has(a)) {
      const nextVal = i + 1 < limitIdx ? args[i + 1] : undefined;
      const mapped = a === '--cwd' ? '--dir' : a;
      if (nextVal !== undefined) compat.push(mapped, nextVal);
      if (i + 1 < limitIdx) i++;
      continue;
    }
    if (a.startsWith('--cwd=')) {
      compat.push(`--dir=${a.slice('--cwd='.length)}`);
      continue;
    }
    if (PM_COMPAT_PREFIX_EQ_RE.test(a)) {
      compat.push(a);
      continue;
    }
    if (RUNNER_VALUE_FLAGS.has(a)) { i++; }
  }
  return compat;
}

const MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/;

function toHostFsPathIfWin32(p: string): string {
  return process.platform === 'win32' && MNT_DRIVE_RE.test(p) ? convertToWindowsPath(p) : p;
}

function findRunnerTargetIndex(args: readonly string[], isPnpx = false, cmdBasename = isPnpx ? 'pnpx' : 'npx'): number {
  const pmBase = normalizeToolBasename(cmdBasename);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') return i + 1 < args.length ? i + 1 : -1;
    if (isPmArgConsumingNext(pmBase, a, { allowShortCall: !isPnpx, allowBareC: !isPnpx })) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

function handleRunnerPm(ctx: ExecutionContext, cmdBasename: string, args: string[], projectDir: string, preResolvedHostDir?: string): void {
  const isPnpx = cmdBasename.startsWith('pnpx');
  const firstNonFlagIdx = findRunnerTargetIndex(args, isPnpx, cmdBasename);
  if (isPnpx && firstNonFlagIdx !== -1 && args.slice(0, firstNonFlagIdx).some(f => PNPM_SHELL_MODE_FLAGS.has(f))) {
    guardShellBodySearchExecFlags(args.slice(firstNonFlagIdx).join(' '));
  } else if (!isPnpx) {
    guardPmCallFlagValues(args, 0, firstNonFlagIdx === -1 ? args.length : firstNonFlagIdx, true, 0, cmdBasename.startsWith('npx') ? 'npx' : 'bunx');
  }
  const runnerTarget = firstNonFlagIdx !== -1 ? args[firstNonFlagIdx] : undefined;
  const searchTool = runnerTarget !== undefined ? normalizeSearchPackageSpec(runnerTarget) : null;
  if (searchTool !== null) {
    rewriteToolBinary(ctx, cmdBasename, args, searchTool, firstNonFlagIdx);
    return;
  }
  if (runnerTarget !== undefined && translateNativeOrMcpTarget(ctx, cmdBasename, args, runnerTarget, firstNonFlagIdx)) {
    return;
  }
  if (cmdBasename.startsWith('npx') && runnerTarget === 'tsx') {
    const prefixFlags = collectPnpmCompatPrefixFlags(args, firstNonFlagIdx);
    ctx.cmdBasename = 'pnpm';
    args.splice(0, firstNonFlagIdx, ...prefixFlags, 'exec');
    if ('command' in ctx.payload) {
      ctx.payload.command = ctx.cmdBasename;
      ctx.payload.args = args;
    }
    ctx.envOverrides['CI'] = '1';
    const tsxStartIdx = prefixFlags.length + 2;
    const resolvedHostDir = preResolvedHostDir ?? toHostFsPathIfWin32(resolvePackageProjectDir(args, projectDir, ctx.cmdBasename));
    rewriteTsxInvocation(ctx, 'tsx', args, tsxStartIdx, resolvedHostDir);
    applyPackageManagerTimeouts(ctx, ctx.cmdBasename, args, false, 'tsx', 'exec', resolvedHostDir);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'npx tsx' to 'pnpm exec tsx' to prevent interactive installation prompts... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  ctx.envOverrides['CI'] = '1';
  if (runnerTarget !== undefined && TEST_RUNNER_ARG_RE.test(runnerTarget)) splitJoinedTestTargetArgs(ctx, args);
  const isRunnerPmResolution = isDlxPackageResolution(args, 0, PM_HELP_VALUE_FLAGS, CORE_PM_VALUE_FLAGS, PM_PKG_RESOLUTION_SET);
  applyPackageManagerTimeouts(ctx, cmdBasename, args, isRunnerPmResolution, undefined, 'exec', preResolvedHostDir);
  if (cmdBasename.startsWith('npx')) {
    const scanLimit = firstNonFlagIdx !== -1 ? firstNonFlagIdx : ((() => { const dd = args.indexOf('--'); return dd === -1 ? args.length : dd; })());
    let hasYes = false;
    for (let i = 0; i < scanLimit; i++) {
      if (args[i] === '-y' || args[i] === '--yes') { hasYes = true; break; }
    }
    if (!hasYes) {
      args.unshift('-y');
      if ('command' in ctx.payload) ctx.payload.args = args;
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-y' into ${cmdBasename} command to prevent installation prompts from hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}

const ALL_PM_INTERCEPTOR_CMDS: ReadonlySet<string> = new Set([
  ...ALL_JS_PM_CMDS,
  'apt', 'apt-get', 'apk', 'pacman', 'pacman.exe', 'yum', 'dnf',
  'conda', 'conda.exe', 'mamba', 'mamba.exe',
  'pip', 'pip3', 'pip.exe', 'pip3.exe',
  'python', 'python.exe', 'python3', 'python3.exe',
  'corepack', 'corepack.cmd', 'corepack.exe',
  'uv', 'uv.exe', 'uvx', 'uvx.exe',
]);

const PM_AGENT_EXEC_RE = /agent-exec/i;
const PM_COMMIT_HINT_RE = /commit/i;

function scanJsPmArgHints(args: readonly string[]): { hasLeadingFlag: boolean; hasAgentExec: boolean; hasAgentsScript: boolean; hasCommit: boolean; hasHelpOrVer: boolean } {
  let hasLeadingFlag = false; let hasAgentExec = false; let hasAgentsScript = false; let hasCommit = false; let hasHelpOrVer = false; let seenPos = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (!seenPos && a.startsWith('-')) hasLeadingFlag = true;
    else if (!a.startsWith('-')) seenPos = true;
    if (!hasAgentExec && PM_AGENT_EXEC_RE.test(a)) hasAgentExec = true;
    if (!hasAgentsScript && a.includes('.agents')) hasAgentsScript = true;
    if (!hasCommit && PM_COMMIT_HINT_RE.test(a)) hasCommit = true;
    if (!hasHelpOrVer && (a === 'help' || (a.charCodeAt(0) === 45 && (a.startsWith('-h') || a.startsWith('--help') || a.startsWith('-v') || a.startsWith('-V') || a.startsWith('--version'))))) hasHelpOrVer = true;
  }
  return { hasLeadingFlag, hasAgentExec, hasAgentsScript, hasCommit, hasHelpOrVer };
}

export function packageManagerInterceptor(ctx: ExecutionContext): void {
  const { cmdBasename, envOverrides, args } = ctx;
  const cmdLower = cmdBasename.toLowerCase();
  if (!ALL_PM_INTERCEPTOR_CMDS.has(cmdLower)) return;

  if (ALL_JS_PM_CMDS.has(cmdLower)) {
    const baseCwdCandidate = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined);
    const isPosixWslCwd = ctx.payload.target === 'wsl2' && baseCwdCandidate !== undefined && (baseCwdCandidate.startsWith('/') || baseCwdCandidate.startsWith('~'));
    const projectDir = baseCwdCandidate !== undefined ? (isPosixWslCwd ? baseCwdCandidate : path.resolve(toHostFsPathIfWin32(baseCwdCandidate))) : process.cwd();
    const hints = scanJsPmArgHints(args);
    const targetProjectDir = hints.hasLeadingFlag ? toHostFsPathIfWin32(resolvePackageProjectDir(args, projectDir, cmdLower)) : toHostFsPathIfWin32(projectDir);
    const isAgentExecSelfCall = hints.hasAgentExec && nestedAgentExec(args, 0, cmdLower);
    if (!isAgentExecSelfCall && hints.hasAgentsScript) healMissingAgentScriptArgs(args, targetProjectDir, ctx.payload, cmdLower);
    if (cmdLower.startsWith('bun') && hints.hasCommit) normalizeStandaloneCommitEntrypointArgs(args, targetProjectDir, ctx.payload.env);
    if (!cmdLower.startsWith('bun') && hints.hasCommit && tryAccelerateCommitForPm(ctx, cmdLower, args, targetProjectDir)) return;
    if (hints.hasHelpOrVer && hasPackageManagerHelpFlag(args, cmdLower)) return;
    if (CORE_JS_PM_CMDS.has(cmdLower)) { handleCoreJsPm(ctx, cmdLower, args, projectDir, targetProjectDir, isAgentExecSelfCall); return; }
    if (RUNNER_CMDS.has(cmdLower)) { handleRunnerPm(ctx, cmdLower, args, projectDir, targetProjectDir); return; }
  } else if (hasPackageManagerHelpFlag(args, cmdLower)) {
    return;
  }

  applySystemPackageFlags(ctx, cmdLower, args, envOverrides);

  if (cmdLower === 'corepack' || cmdLower === 'corepack.cmd' || cmdLower === 'corepack.exe') {
    envOverrides['COREPACK_ENABLE_DOWNLOAD_PROMPT'] = '0';
    envOverrides['COREPACK_ENABLE_STRICT'] = '0';
  }
  if (cmdLower === 'uv' || cmdLower === 'uv.exe' || cmdLower === 'uvx' || cmdLower === 'uvx.exe') {
    envOverrides['UV_NO_PROGRESS'] = '1';
  }
}
