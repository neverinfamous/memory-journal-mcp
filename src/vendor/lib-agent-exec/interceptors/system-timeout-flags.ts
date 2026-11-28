// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from '../path-convert.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import type { ExecPayload } from '../schema.js';
import { NESTED_NODE_ONLY_VALUE_FLAGS, NESTED_SAFE_BOOL_FLAGS, NESTED_SAFE_VALUE_FLAGS } from '../windows-wrapper-utils.js';
import { stripInlineCodeArgs } from './utils.js';

const NON_RUNNER_CLI_SET: ReadonlySet<string> = new Set([
  'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'select-string',
  'find', 'fd', 'fdfind', 'ls', 'dir', 'get-childitem', 'gci', 'tree',
  'cat', 'get-content', 'head', 'tail', 'wc', 'sort', 'uniq', 'tee',
  'jq', 'yq', 'sed', 'awk', 'gawk', 'git', 'gh', 'curl', 'wget',
  'rm', 'rmdir', 'cp', 'mv', 'mkdir', 'touch', 'chmod', 'diff',
]);

const TEST_RUNNER_WORD_SET: ReadonlySet<string> = new Set(['run', 'exec', 'test', 'vitest', 'jest', 'pytest', 'playwright', 'cypress', 'coverage']);

export interface WslCommandProfile {
  isDockerScout: boolean;
  isPlaywright: boolean;
  isDockerBuild: boolean;
  isKnownDeterministic: boolean;
  isQuality: boolean;
  isSearch: boolean;
  isCoverage: boolean;
  nonInlineArgs: readonly string[];
}

export interface WindowsCommandProfile {
  isPlaywright: boolean;
  isDocker: boolean;
  isInfraOrchestration: boolean;
  isKnownDeterministic: boolean;
  isBackupConversations: boolean;
  isQuality: boolean;
  isCoverage: boolean;
  nonInlineArgs: readonly string[];
}

export function maybeSplitJoinedTestArgs(
  cmdBasename: string,
  args: string[],
  underlyingScript: string,
  payload: ExecPayload,
  isNestedAgentExec: boolean,
): void {
  if (isNestedAgentExec || DOCKER_BIN_RE.test(cmdBasename) || !args.some(a => !a.startsWith('-') && a.includes(' ')) || !isJoinedTestSplitTarget(cmdBasename, args, underlyingScript)) return;
  const expandedArgs = expandJoinedTestArgs(args);
  if (expandedArgs === null) return;
  args.splice(0, args.length, ...expandedArgs);
  if ('args' in payload) payload.args = args;
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected space-separated test file paths in a single argument. Splitting into individual arguments... (Frictionless Recovery)`);
}

// Safe pre-script nested flags imported from ../windows-wrapper-utils.js
const NESTED_RUNNER_SUBCMDS = new Set(['run', 'exec', 'x', 'dlx']);
const NESTED_JS_WRAPPERS = new Set(['bun', 'node', 'tsx', 'ts-node', 'deno']);
const NESTED_DISALLOWED_FLAGS = new Set([
  '-r', '--require', '--import', '--preload', '--env-file', '--env-file-if-exists',
  '--loader', '--experimental-loader', '-c', '--config', '--config-file',
  '--experimental-config-file', '--experimental-default-config-file', '--openssl-config',
  '--snapshot-blob', '--build-snapshot-config', '--build-sea', '--experimental-sea-config',
  '--vfs-load', '--experimental-vfs', '--experimental-package-map', '--tls-keylog', '--localstorage-file',
  '--redirect-warnings', '--experimental-policy', '--policy-integrity',
  '--test', '--test-global-setup', '--test-reporter', '--test-reporter-destination',
  '--watch', '--hot', '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--debug-port',
  '-e', '--eval', '--print', '--run', '-d', '--define', '--tsconfig', '--tsconfig-override',
]);
const CANONICAL_AGENT_EXEC_SUFFIX_RE = /(?:^|\/)(?:\.agents\/(?:scripts|dist\/agent-exec)|bin|dist)\/agent-exec\.(?:ts|js)$/;

const NESTED_PKG_NAME_SET = new Set(['tsx', 'ts-node']);

export function findNestedAgentExecScript(
  args: readonly string[],
  startIdx = 0,
  outerCmdBasename?: string,
): { script: string; usedPackageFlag: boolean } | null {
  let sawSubcmd = false;
  let sawWrapper = false;
  let usedPackageFlag = false;
  let sawFilter = false;
  const outerBase = outerCmdBasename !== undefined ? path.basename(outerCmdBasename).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '') : undefined;
  const isOuterJsRuntime = outerBase !== undefined && NESTED_JS_WRAPPERS.has(outerBase);
  const isPkgExecOuter = outerBase === 'npx' || outerBase === 'pnpx' || outerBase === 'bunx';
  const isPmOuter = outerBase === 'pnpm' || outerBase === 'npm' || outerBase === 'yarn';
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const low = arg.toLowerCase();
    if (arg === '--' || arg === '-') return null;
    if (!arg.startsWith('-')) {
      const allowSubcmd = outerBase === undefined ? NESTED_RUNNER_SUBCMDS.has(low) : ((outerBase === 'bun' && low === 'run') || (isPmOuter && (low === 'exec' || low === 'dlx')));
      if (!sawSubcmd && !sawWrapper && allowSubcmd) { sawSubcmd = true; continue; }
      const normArgPath = arg.replace(/\\/g, '/').toLowerCase();
      const base = path.basename(arg).toLowerCase();
      if (base === 'agent-exec.ts' || base === 'agent-exec.js') {
        if (sawFilter && !path.isAbsolute(arg)) return null;
        const canon = normArgPath === 'agent-exec.ts' || normArgPath === 'agent-exec.js' || CANONICAL_AGENT_EXEC_SUFFIX_RE.test(normArgPath);
        return canon ? { script: arg, usedPackageFlag } : null;
      }
      const noExt = base.replace(/\.(?:exe|cmd)$/i, '');
      const allowInner = outerBase === undefined || isPkgExecOuter || (isPmOuter && sawSubcmd);
      if (!sawWrapper && allowInner && NESTED_JS_WRAPPERS.has(noExt)) { sawWrapper = true; continue; }
      return null;
    }
    const eqIdx = low.indexOf('=');
    const origRawFlag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const rawFlag = eqIdx === -1 ? low : low.slice(0, eqIdx);
    const normFlag = rawFlag.startsWith('--') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag;
    if (NESTED_DISALLOWED_FLAGS.has(rawFlag) || NESTED_DISALLOWED_FLAGS.has(normFlag) || normFlag.startsWith('--inspect-') || normFlag.startsWith('--watch-')) return null;
    if (rawFlag === '-p' || normFlag === '--package') {
      if (isOuterJsRuntime || sawWrapper || (outerBase !== undefined && !isPkgExecOuter)) return null;
      const pkgVal = (eqIdx === -1 ? args[++i] : low.slice(eqIdx + 1))?.toLowerCase();
      if (pkgVal === undefined || !NESTED_PKG_NAME_SET.has(pkgVal)) return null;
      usedPackageFlag = true;
      continue;
    }
    if (!rawFlag.startsWith('--') && rawFlag.length >= 2 && /[epridc]/i.test(rawFlag.slice(1))) return null;
    const isFilter = rawFlag === '--filter' || normFlag === '--filter' || origRawFlag === '-F';
    if (isFilter && outerBase !== undefined && outerBase !== 'pnpm') return null;
    const isSafeCond = (outerBase === undefined || isOuterJsRuntime || outerBase === 'bun' || eqIdx !== -1)
      && (NESTED_SAFE_VALUE_FLAGS.has(arg) || NESTED_SAFE_VALUE_FLAGS.has(rawFlag) || NESTED_SAFE_VALUE_FLAGS.has(normFlag));
    const isNodeOnlyVal = (outerBase === 'node' || eqIdx !== -1)
      && (NESTED_NODE_ONLY_VALUE_FLAGS.has(rawFlag) || NESTED_NODE_ONLY_VALUE_FLAGS.has(normFlag));
    if (isSafeCond || isNodeOnlyVal || isFilter) {
      if (isFilter) sawFilter = true;
      if (eqIdx === -1) i++;
      continue;
    }
    if (eqIdx === -1 && (NESTED_SAFE_BOOL_FLAGS.has(arg) || NESTED_SAFE_BOOL_FLAGS.has(rawFlag) || NESTED_SAFE_BOOL_FLAGS.has(normFlag))) continue;
    return null;
  }
  return null;
}

export function nestedAgentExec(args: readonly string[], startIdx = 0, outerCmdBasename?: string): boolean {
  return findNestedAgentExecScript(args, startIdx, outerCmdBasename) !== null;
}

const DOCKER_BIN_RE = /(?:docker|docker-compose|podman)/i;
const DOCKER_SCOUT_RE = /scout/i;
const DOCKER_BUILD_SUBCMD_RE = /^(?:build|pull|push|up|down|restart|recreate|load|save|import|export|prune)$/i;
const DOCKER_ANY_BUILD_SUBCMD_RE = /^(?:build|scout|pull|push|up|down|restart|recreate|load|save|import|export|prune)$/i;
const SEARCH_TOOL_WORD_RE = /\b(?:find|grep|rg|ls|tree)\b/i;
const BACKUP_CONV_SCRIPT_RE = /backup-conversations\.ts/i;
const KNOWN_DET_SCRIPT_RE = /(?:commit\.(?:ts|js)|get-git-history-json\.ts|backup-conversations\.ts)/i;
const RECREATE_ECO_RE = /recreate-ecosystem/i;
const PW_CYPRESS_BIN_RE = /(?:playwright|cypress)/i;
const PW_CYPRESS_ARG_RE = /(?:playwright|cypress|\be2e\b|test:e2e|test-e2e)/i;
const PW_CYPRESS_E2E_RE = /(?:playwright|cypress|\be2e\b)/i;
const COVERAGE_WORD_RE = /coverage/i;
const COVERAGE_ARG_RE = /(?:coverage|--coverage|test:coverage)/i;
const COVERAGE_FLAG_RE = /(?:coverage|--coverage)/i;
const QUALITY_SIGNAL_RE = /(?:typecheck|tsc|lint|check|build|test|vitest|jest)/i;
const CODE_TARGET_EXT_RE = /\.(?:ts|js|tsx|jsx|json|mjs|cjs)$/i;
const TEST_SPEC_FILE_RE = /\.(?:test|spec)\.[a-zA-Z0-9]+$/i;
const LARGE_FILE_HINT_RE = /(?:api\.ts|codemode|bundle|generated)/i;
const TEST_DIR_PATH_RE = /(?:^|[/\\])(?:tests?|__tests__)(?:[/\\][^\s.]*)?$/i;
const FILE_EXT_TAIL_RE = /\.[a-zA-Z0-9_-]+$/i;
const TEST_RUNNER_ARG_PAT_RE = /(?:vitest|jest|pytest|playwright|cypress|^test(?::.*|-.*)?$|^coverage(?::.*)?$)/i;
const TEST_RUNNER_CMD_PAT_RE = /(?:vitest|jest|pytest|playwright|cypress)/i;
const LINT_CHECK_RE = /(?:lint|check)/i;
const WS_SPLIT_RE = /\s+/;
const WIN_BIN_EXT_STRIP_RE = /\.(?:exe|cmd|bat)$/i;

export function isNonRunnerCli(cmdBasename: string): boolean {
  return NON_RUNNER_CLI_SET.has(cmdBasename.toLowerCase().replace(WIN_BIN_EXT_STRIP_RE, ''));
}

export function wslCommandProfile(
  cmdBasename: string,
  args: string[],
  underlyingScript: string,
  isNestedAgentExec: boolean,
  precomputedNonRunner?: boolean,
): WslCommandProfile {
  const isWslNonRunnerCli = precomputedNonRunner ?? isNonRunnerCli(cmdBasename);
  if (isWslNonRunnerCli) {
    const isSearch = SEARCH_TOOL_WORD_RE.test(cmdBasename) || args.some(arg => SEARCH_TOOL_WORD_RE.test(arg));
    return {
      isDockerScout: false, isPlaywright: false, isDockerBuild: false,
      isKnownDeterministic: false, isQuality: false, isSearch, isCoverage: false, nonInlineArgs: args,
    };
  }
  const isKnownDeterministic = knownDeterministic(cmdBasename, args, false);
  const isDockerBin = DOCKER_BIN_RE.test(cmdBasename);
  if (isKnownDeterministic && !isDockerBin) {
    return {
      isDockerScout: false, isPlaywright: false, isDockerBuild: false,
      isKnownDeterministic: true, isQuality: false, isSearch: false, isCoverage: false, nonInlineArgs: args,
    };
  }
  const nonInlineArgs = stripInlineCodeArgs(cmdBasename, args);
  let hasDockerScoutArg = false;
  let hasDockerBuildArg = false;
  let hasSearchArg = SEARCH_TOOL_WORD_RE.test(cmdBasename);
  const hasScript = underlyingScript.length > 0;
  let isInfra = RECREATE_ECO_RE.test(cmdBasename) || (hasScript && RECREATE_ECO_RE.test(underlyingScript));
  let isPw = !isKnownDeterministic && (PW_CYPRESS_BIN_RE.test(cmdBasename) || (hasScript && PW_CYPRESS_E2E_RE.test(underlyingScript)));
  let isCov = !isKnownDeterministic && (COVERAGE_WORD_RE.test(cmdBasename) || (hasScript && COVERAGE_FLAG_RE.test(underlyingScript)));
  let isQual = !isKnownDeterministic && (QUALITY_SIGNAL_RE.test(cmdBasename) || (hasScript && QUALITY_SIGNAL_RE.test(underlyingScript)));
  for (const arg of nonInlineArgs) {
    if (isDockerBin && !hasDockerScoutArg && DOCKER_SCOUT_RE.test(arg)) hasDockerScoutArg = true;
    if (isDockerBin && !hasDockerBuildArg && DOCKER_BUILD_SUBCMD_RE.test(arg)) hasDockerBuildArg = true;
    if (!hasSearchArg && SEARCH_TOOL_WORD_RE.test(arg)) hasSearchArg = true;
    if (!isKnownDeterministic && !isInfra && RECREATE_ECO_RE.test(arg)) isInfra = true;
    if (!isKnownDeterministic && !isPw && PW_CYPRESS_ARG_RE.test(arg)) isPw = true;
    if (!isKnownDeterministic && !isCov && COVERAGE_ARG_RE.test(arg)) isCov = true;
    if (!isKnownDeterministic && !isQual && QUALITY_SIGNAL_RE.test(arg)) isQual = true;
  }
  const isDockerScout = isDockerBin && hasDockerScoutArg;
  const isInfraOrchestration = !isKnownDeterministic && isInfra;
  const isDockerBuild = !isDockerScout && ((isDockerBin && hasDockerBuildArg) || isInfraOrchestration);
  const isQuality = !isNestedAgentExec && !isKnownDeterministic && !isDockerScout && !isDockerBuild && isQual;
  return { isDockerScout, isPlaywright: isPw, isDockerBuild, isKnownDeterministic, isQuality, isSearch: hasSearchArg, isCoverage: isCov, nonInlineArgs };
}

export function windowsCommandProfile(
  cmdBasename: string,
  args: string[],
  underlyingScript: string,
  isNestedAgentExec: boolean,
  precomputedNonRunner?: boolean,
): WindowsCommandProfile {
  if (precomputedNonRunner ?? isNonRunnerCli(cmdBasename)) {
    return {
      isPlaywright: false, isDocker: false, isInfraOrchestration: false,
      isKnownDeterministic: false, isBackupConversations: false, isQuality: false, isCoverage: false, nonInlineArgs: args,
    };
  }
  let isBackupConversations = BACKUP_CONV_SCRIPT_RE.test(cmdBasename);
  let isKnownDeterministic = KNOWN_DET_SCRIPT_RE.test(cmdBasename);
  for (const arg of args) {
    if (!isBackupConversations && BACKUP_CONV_SCRIPT_RE.test(arg)) isBackupConversations = true;
    if (!isKnownDeterministic && KNOWN_DET_SCRIPT_RE.test(arg)) isKnownDeterministic = true;
  }
  const isDockerBin = DOCKER_BIN_RE.test(cmdBasename);
  if (isKnownDeterministic && !isDockerBin) {
    return {
      isPlaywright: false, isDocker: false, isInfraOrchestration: false,
      isKnownDeterministic: true, isBackupConversations, isQuality: false, isCoverage: false, nonInlineArgs: args,
    };
  }
  const nonInlineArgs = stripInlineCodeArgs(cmdBasename, args);
  const hasScript = underlyingScript.length > 0;
  let isInfra = RECREATE_ECO_RE.test(cmdBasename) || (hasScript && RECREATE_ECO_RE.test(underlyingScript));
  let hasDockerArg = false;
  let isPw = !isKnownDeterministic && (PW_CYPRESS_BIN_RE.test(cmdBasename) || (hasScript && PW_CYPRESS_E2E_RE.test(underlyingScript)));
  let isCov = !isKnownDeterministic && (COVERAGE_WORD_RE.test(cmdBasename) || (hasScript && COVERAGE_FLAG_RE.test(underlyingScript)));
  let isQual = !isKnownDeterministic && (QUALITY_SIGNAL_RE.test(cmdBasename) || (hasScript && QUALITY_SIGNAL_RE.test(underlyingScript)));
  for (const arg of nonInlineArgs) {
    if (!isKnownDeterministic && !isInfra && RECREATE_ECO_RE.test(arg)) isInfra = true;
    if (isDockerBin && !hasDockerArg && DOCKER_ANY_BUILD_SUBCMD_RE.test(arg)) hasDockerArg = true;
    if (!isKnownDeterministic && !isPw && PW_CYPRESS_ARG_RE.test(arg)) isPw = true;
    if (!isKnownDeterministic && !isCov && COVERAGE_ARG_RE.test(arg)) isCov = true;
    if (!isKnownDeterministic && !isQual && QUALITY_SIGNAL_RE.test(arg)) isQual = true;
  }
  const isInfraOrchestration = !isKnownDeterministic && isInfra;
  const isDocker = (isDockerBin && hasDockerArg) || isInfraOrchestration;
  const isQuality = !isNestedAgentExec && !isKnownDeterministic && !isDocker && isQual;
  return { isPlaywright: isPw, isDocker, isInfraOrchestration, isKnownDeterministic, isBackupConversations, isQuality, isCoverage: isCov, nonInlineArgs };
}

const HUGE_TEST_DIR_FILE_THRESHOLD = 40;
const WIN_MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function isHugeSingleTestDir(testDirs: readonly string[], hostCwd?: string): boolean {
  if (testDirs.length !== 1 || hostCwd === undefined || hostCwd.length === 0) return false;
  const dirArg = testDirs[0];
  if (dirArg === undefined) return false;
  if (process.platform === 'win32' && ((hostCwd.startsWith('/') && !WIN_MNT_DRIVE_RE.test(hostCwd)) || hostCwd.startsWith('~'))) {
    return false;
  }
  const baseCwd = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(hostCwd) ? convertToWindowsPath(hostCwd) : hostCwd;
  const targetDir = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(dirArg) ? convertToWindowsPath(dirArg) : dirArg;
  if (hasUnsafeWin32PathSyntax(dirArg) || hasUnsafeWin32PathSyntax(baseCwd) || hasUnsafeWin32PathSyntax(targetDir)) return false;
  const resolvedDir = path.resolve(baseCwd, targetDir);
  if (hasUnsafeWin32PathSyntax(resolvedDir)) return false;
  try {
    const entries = fs.readdirSync(resolvedDir);
    let testFileMatches = 0;
    for (const name of entries) {
      if (TEST_SPEC_FILE_RE.test(name)) {
        testFileMatches++;
        if (testFileMatches >= HUGE_TEST_DIR_FILE_THRESHOLD) return true;
      }
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ Test directory probe error (${targetDir}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return false;
}

export function wslQualityTimeout(
  cmdBasename: string,
  nonInlineArgs: readonly string[],
  underlyingScript: string,
  isCoverage: boolean,
  isBuildCommand = false,
  hostCwd?: string,
): number {
  const gate = qualityGate(cmdBasename, nonInlineArgs, underlyingScript);
  const isLargeTestBatch = gate.testDirCount > 1 || (gate.testDirCount >= 1 && gate.testFileCount + gate.testDirCount > 1) || gate.testFileCount >= 5;
  if (gate.isFullLintOrCheck || gate.hasLargeFile || isBuildCommand) return 360000;
  if (isCoverage || isLargeTestBatch || isHugeSingleTestDir(gate.testDirs, hostCwd)) return 300000;
  if (gate.testFileCount > 1 || gate.testDirCount > 0 || gate.isFullSuite) return 180000;
  return 90000;
}

export function windowsQualityTimeout(
  cmdBasename: string,
  args: string[],
  nonInlineArgs: readonly string[],
  underlyingScript: string,
  isCoverage: boolean,
  isBuildCommand = false,
  hostCwd?: string,
): number {
  const gate = qualityGate(cmdBasename, nonInlineArgs, underlyingScript);
  const isLargeTestBatch = gate.testDirCount > 1 || (gate.testDirCount >= 1 && gate.testFileCount + gate.testDirCount > 1) || gate.testFileCount >= 5;
  const isIsolatedFullSuite = gate.isFullSuite && (args.includes('--isolate') || /--isolate\b/.test(underlyingScript));
  if (gate.isFullLintOrCheck || gate.hasLargeFile || isIsolatedFullSuite || isCoverage || gate.isFullSuite || isBuildCommand || isHugeSingleTestDir(gate.testDirs, hostCwd)) return 600000;
  if (isLargeTestBatch) return 480000;
  if (gate.testDirCount > 0) return 360000;
  if (gate.testFileCount > 1 || gate.targetFileCount > 1) return 300000;
  return 240000;
}

function knownDeterministic(cmdBasename: string, args: string[], isNonRunnerCli: boolean): boolean {
  if (isNonRunnerCli) return false;
  if (KNOWN_DET_SCRIPT_RE.test(cmdBasename)) return true;
  return args.some(arg => KNOWN_DET_SCRIPT_RE.test(arg));
}

interface QualityGate {
  testFileCount: number;
  testDirCount: number;
  testDirs: string[];
  targetFileCount: number;
  hasLargeFile: boolean;
  isFullSuite: boolean;
  isFullLintOrCheck: boolean;
}

const LINT_DIR_TARGET_RE = /^(?:\.{1,2}|src|tests?|__tests__|scripts|packages|apps|lib|\.agents)$/i;
const LINT_RUNNER_WORDS = new Set(['run', 'exec', 'x', 'dlx', 'eslint', 'lint', 'check']);
const LINT_SKIP_VALUE_FLAGS = new Set([
  '-C', '--dir', '--cwd', '--prefix', '-F', '--filter',
  '-c', '--config', '-f', '--format', '--ext', '-o', '--output-file',
  '--cache-location', '--cache-strategy', '--ignore-path', '--ignore-pattern', '--max-warnings',
]);

function isLintDirTargetArg(arg: string): boolean {
  if (arg.startsWith('-') || LINT_RUNNER_WORDS.has(arg.toLowerCase())) return false;
  if (/\.(?:ts|js|tsx|jsx|json|mjs|cjs|mts|cts)$/i.test(arg)) return false;
  if (arg.endsWith('/') || arg.endsWith('\\')) return true;
  const trimmed = arg.replace(/[\\/]+$/, '');
  return LINT_DIR_TARGET_RE.test(trimmed);
}

function hasLintDirTargetArg(nonInlineArgs: readonly string[]): boolean {
  for (let i = 0; i < nonInlineArgs.length; i++) {
    const arg = nonInlineArgs[i];
    if (arg === undefined) continue;
    if (arg === '--') return nonInlineArgs.slice(i + 1).some(isLintDirTargetArg);
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && LINT_SKIP_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    if (isLintDirTargetArg(arg)) return true;
  }
  return false;
}

function qualityGate(cmdBasename: string, nonInlineArgs: readonly string[], underlyingScript: string): QualityGate {
  let testFileCount = 0;
  let testDirCount = 0;
  const testDirs: string[] = [];
  let targetFileCount = 0;
  let hasLargeFile = false;
  let hasTestRunnerArg = TEST_RUNNER_CMD_PAT_RE.test(cmdBasename) || (underlyingScript.length > 0 && TEST_RUNNER_CMD_PAT_RE.test(underlyingScript));
  let hasLintArg = LINT_CHECK_RE.test(cmdBasename) || (underlyingScript.length > 0 && LINT_CHECK_RE.test(underlyingScript));
  for (const arg of nonInlineArgs) {
    if (TEST_SPEC_FILE_RE.test(arg)) testFileCount++;
    if (isTestDirArg(arg)) {
      testDirCount++;
      testDirs.push(arg);
    }
    if (!arg.startsWith('-') && CODE_TARGET_EXT_RE.test(arg)) {
      targetFileCount++;
      if (!hasLargeFile && LARGE_FILE_HINT_RE.test(arg)) hasLargeFile = true;
    }
    if (!hasTestRunnerArg && TEST_RUNNER_ARG_PAT_RE.test(arg)) hasTestRunnerArg = true;
    if (!hasLintArg && LINT_CHECK_RE.test(arg)) hasLintArg = true;
  }
  const isFullSuite = hasTestRunnerArg && testFileCount === 0 && testDirCount === 0;
  return {
    testFileCount,
    testDirCount,
    testDirs,
    targetFileCount,
    hasLargeFile,
    isFullSuite,
    isFullLintOrCheck: hasLintArg && (targetFileCount === 0 || hasLintDirTargetArg(nonInlineArgs)),
  };
}

function isTestDirArg(arg: string): boolean {
  if (arg.startsWith('-') || TEST_RUNNER_WORD_SET.has(arg.toLowerCase())) return false;
  if (!TEST_DIR_PATH_RE.test(arg)) return false;
  return !FILE_EXT_TAIL_RE.test(arg);
}

function isNamedTestRunner(cmdBasename: string, nonInlineArgs: readonly string[], underlyingScript: string): boolean {
  if (TEST_RUNNER_CMD_PAT_RE.test(cmdBasename)) return true;
  if (nonInlineArgs.some(arg => TEST_RUNNER_ARG_PAT_RE.test(arg))) return true;
  return TEST_RUNNER_CMD_PAT_RE.test(underlyingScript);
}

function isJoinedTestSplitTarget(cmdBasename: string, args: string[], underlyingScript: string): boolean {
  return isNamedTestRunner(cmdBasename, args, underlyingScript);
}

function expandJoinedTestArgs(args: string[]): string[] | null {
  let expandedArgs: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const parts = splitTestTargetArg(arg);
    if (parts !== null) {
      expandedArgs ??= args.slice(0, i);
      expandedArgs.push(...parts);
      continue;
    }
    expandedArgs?.push(arg);
  }
  return expandedArgs;
}

function splitTestTargetArg(arg: string): string[] | null {
  if (arg.startsWith('-') || !arg.includes(' ')) return null;
  const parts = arg.trim().split(WS_SPLIT_RE);
  if (parts.length <= 1) return null;
  const allTestTargets = parts.every(part =>
    TEST_SPEC_FILE_RE.test(part) ||
    TEST_DIR_PATH_RE.test(part),
  );
  if (!allTestTargets) return null;
  return parts;
}
