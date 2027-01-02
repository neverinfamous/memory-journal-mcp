// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from '../path-convert.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import type { ExecPayload } from '../schema.js';
import { findNestedAgentExecScript, nestedAgentExec } from './system-nested-agent-exec.js';
import { stripInlineCodeArgs } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

import {
  FILE_EXT_TAIL_RE,
  TEST_RUNNER_ARG_PAT_RE,
  TEST_RUNNER_CMD_PAT_RE,
  TEST_RUNNER_WORD_SET,
  TEST_SPEC_FILE_RE,
  WIN_MNT_DRIVE_RE,
  WS_ANY_RE,
  consumesNextQualityValue,
  expandJoinedTestArgs,
  isJoinedTestSplitTarget,
  isTestDirArg,
  isWinNonHostPosixPath,
} from './system-joined-test-args.js';
export { expandJoinedTestArgs, findNestedAgentExecScript, nestedAgentExec };

const NON_RUNNER_CLI_SET: ReadonlySet<string> = new Set([
  'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'select-string',
  'find', 'fd', 'fdfind', 'ls', 'dir', 'get-childitem', 'gci', 'tree',
  'cat', 'get-content', 'head', 'tail', 'wc', 'sort', 'uniq', 'tee',
  'jq', 'yq', 'sed', 'awk', 'gawk', 'git', 'gh', 'curl', 'wget',
  'rm', 'rmdir', 'cp', 'mv', 'mkdir', 'touch', 'chmod', 'diff',
]);

export interface WslCommandProfile {
  isDockerScout: boolean;
  isPlaywright: boolean;
  isDockerBuild: boolean;
  isKnownDeterministic: boolean;
  isBackupConversations: boolean;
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
  cwd?: string,
): void {
  if (isNestedAgentExec || DOCKER_BIN_RE.test(cmdBasename) || !args.some(a => !a.startsWith('-') && a.includes(' ')) || !isJoinedTestSplitTarget(cmdBasename, args, underlyingScript)) return;
  const expandedArgs = expandJoinedTestArgs(args, cwd);
  if (expandedArgs === null) return;
  args.splice(0, args.length, ...expandedArgs);
  if ('args' in payload) payload.args = args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected space-separated test file paths in a single argument. Splitting into individual arguments... (Frictionless Recovery)${ANSI_RESET}`);
}

const DOCKER_BIN_RE = /^(?:docker(?:-compose)?|podman)(?:\.exe)?$/i;
const DOCKER_BUILD_SUBCMD_SET: ReadonlySet<string> = new Set([
  'build', 'pull', 'push', 'up', 'down', 'restart', 'recreate', 'load', 'save', 'import', 'export', 'prune',
]);
const DOCKER_ANY_BUILD_SUBCMD_SET: ReadonlySet<string> = new Set([
  ...DOCKER_BUILD_SUBCMD_SET, 'scout',
]);
const SEARCH_TOOL_WORD_RE = /\b(?:find|grep|rg|ls|tree)\b/i;
const BACKUP_CONV_SCRIPT_RE = /backup-conversations\.ts/i;
export const KNOWN_DET_SCRIPT_RE = /(?:^|[/\\])(?:commit\.(?:ts|js)|get-git-history-json\.(?:ts|js)|backup-conversations\.ts)$/i;
const RECREATE_ECO_RE = /recreate-ecosystem/i;
const PW_CYPRESS_BIN_RE = /(?:playwright|cypress)/i;
const PW_CYPRESS_ARG_RE = /(?:playwright|cypress|\be2e\b|test:e2e|test-e2e)/i;
const PW_CYPRESS_E2E_RE = /(?:playwright|cypress|\be2e\b)/i;
const COVERAGE_WORD_RE = /coverage/i;
const COVERAGE_ARG_RE = /(?:coverage|--coverage|test:coverage)/i;
const COVERAGE_FLAG_RE = /(?:coverage|--coverage)/i;
const QUALITY_SIGNAL_RE = /(?:typecheck|tsc|lint|check|build|test|vitest|jest)/i;
// [INVARIANT]: Arguments are matched by token boundary so `--latest`, `checksum`, `checkout` never classify as quality runs.
const QUALITY_ARG_RE = /(?:^|[\s/\\=:,._-])(?:typecheck|tsc|lint|check|build|tests?|vitest|jest)(?:$|[\s/\\=:,._-])/i;
const CODE_TARGET_EXT_RE = /\.(?:ts|js|tsx|jsx|json|mjs|cjs|mts|cts)$/i;
const LARGE_FILE_HINT_RE = /(?:api\.ts|codemode|bundle|generated)/i;
const DELTA_TEST_SCRIPT_RE = /(?:^|[/\\])run-delta-tests\.[cm]?[jt]s$/i;
const LINT_CHECK_RE = /(?:lint|check)/i;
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
      isKnownDeterministic: false, isBackupConversations: false, isQuality: false, isSearch, isCoverage: false, nonInlineArgs: args,
    };
  }
  const nonInlineArgs = stripInlineCodeArgs(cmdBasename, args);
  const isKnownDeterministic = knownDeterministic(cmdBasename, nonInlineArgs);
  const isBackupConversations = isKnownDeterministic && (BACKUP_CONV_SCRIPT_RE.test(cmdBasename) || nonInlineArgs.some(arg => BACKUP_CONV_SCRIPT_RE.test(arg)));
  const isDockerBin = DOCKER_BIN_RE.test(cmdBasename);
  if (isKnownDeterministic && !isDockerBin) {
    return {
      isDockerScout: false, isPlaywright: false, isDockerBuild: false,
      isKnownDeterministic: true, isBackupConversations, isQuality: false, isSearch: false, isCoverage: false, nonInlineArgs,
    };
  }
  let hasDockerScoutArg = false;
  let hasDockerBuildArg = false;
  let hasSearchArg = SEARCH_TOOL_WORD_RE.test(cmdBasename);
  const hasScript = underlyingScript.length > 0;
  let isInfra = RECREATE_ECO_RE.test(cmdBasename) || (hasScript && RECREATE_ECO_RE.test(underlyingScript));
  let isPw = !isKnownDeterministic && (PW_CYPRESS_BIN_RE.test(cmdBasename) || (hasScript && PW_CYPRESS_E2E_RE.test(underlyingScript)));
  let isCov = !isKnownDeterministic && (COVERAGE_WORD_RE.test(cmdBasename) || (hasScript && COVERAGE_FLAG_RE.test(underlyingScript)));
  let isQual = !isKnownDeterministic && (QUALITY_SIGNAL_RE.test(cmdBasename) || (hasScript && QUALITY_SIGNAL_RE.test(underlyingScript)));
  for (const arg of nonInlineArgs) {
    if (isDockerBin && !hasDockerScoutArg && arg.toLowerCase() === 'scout') hasDockerScoutArg = true;
    if (isDockerBin && !hasDockerBuildArg && DOCKER_BUILD_SUBCMD_SET.has(arg.toLowerCase())) hasDockerBuildArg = true;
    if (!hasSearchArg && SEARCH_TOOL_WORD_RE.test(arg)) hasSearchArg = true;
    if (!isKnownDeterministic && !isInfra && RECREATE_ECO_RE.test(arg)) isInfra = true;
    if (!isKnownDeterministic && !isPw && PW_CYPRESS_ARG_RE.test(arg)) isPw = true;
    if (!isKnownDeterministic && !isCov && COVERAGE_ARG_RE.test(arg)) isCov = true;
    if (!isKnownDeterministic && !isQual && QUALITY_ARG_RE.test(arg)) isQual = true;
  }
  const isDockerScout = isDockerBin && hasDockerScoutArg;
  const isInfraOrchestration = !isKnownDeterministic && isInfra;
  const isDockerBuild = !isDockerScout && ((isDockerBin && hasDockerBuildArg) || isInfraOrchestration);
  const isQuality = !isNestedAgentExec && !isKnownDeterministic && !isDockerScout && !isDockerBuild && isQual;
  return { isDockerScout, isPlaywright: isPw, isDockerBuild, isKnownDeterministic, isBackupConversations, isQuality, isSearch: hasSearchArg, isCoverage: isCov, nonInlineArgs };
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
  const nonInlineArgs = stripInlineCodeArgs(cmdBasename, args);
  let isKnownDeterministic = KNOWN_DET_SCRIPT_RE.test(cmdBasename);
  let isBackupConversations = isKnownDeterministic && BACKUP_CONV_SCRIPT_RE.test(cmdBasename);
  for (const arg of nonInlineArgs) {
    if ((!isKnownDeterministic || !isBackupConversations) && KNOWN_DET_SCRIPT_RE.test(arg)) {
      isKnownDeterministic = true;
      if (!isBackupConversations && BACKUP_CONV_SCRIPT_RE.test(arg)) isBackupConversations = true;
    }
  }
  const isDockerBin = DOCKER_BIN_RE.test(cmdBasename);
  if (isKnownDeterministic && !isDockerBin) {
    return {
      isPlaywright: false, isDocker: false, isInfraOrchestration: false,
      isKnownDeterministic: true, isBackupConversations, isQuality: false, isCoverage: false, nonInlineArgs,
    };
  }
  const hasScript = underlyingScript.length > 0;
  let isInfra = RECREATE_ECO_RE.test(cmdBasename) || (hasScript && RECREATE_ECO_RE.test(underlyingScript));
  let hasDockerArg = false;
  let isPw = !isKnownDeterministic && (PW_CYPRESS_BIN_RE.test(cmdBasename) || (hasScript && PW_CYPRESS_E2E_RE.test(underlyingScript)));
  let isCov = !isKnownDeterministic && (COVERAGE_WORD_RE.test(cmdBasename) || (hasScript && COVERAGE_FLAG_RE.test(underlyingScript)));
  let isQual = !isKnownDeterministic && (QUALITY_SIGNAL_RE.test(cmdBasename) || (hasScript && QUALITY_SIGNAL_RE.test(underlyingScript)));
  for (const arg of nonInlineArgs) {
    if (!isKnownDeterministic && !isInfra && RECREATE_ECO_RE.test(arg)) isInfra = true;
    if (isDockerBin && !hasDockerArg && DOCKER_ANY_BUILD_SUBCMD_SET.has(arg.toLowerCase())) hasDockerArg = true;
    if (!isKnownDeterministic && !isPw && PW_CYPRESS_ARG_RE.test(arg)) isPw = true;
    if (!isKnownDeterministic && !isCov && COVERAGE_ARG_RE.test(arg)) isCov = true;
    if (!isKnownDeterministic && !isQual && QUALITY_ARG_RE.test(arg)) isQual = true;
  }
  const isInfraOrchestration = !isKnownDeterministic && isInfra;
  const isDocker = (isDockerBin && hasDockerArg) || isInfraOrchestration;
  const isQuality = !isNestedAgentExec && !isKnownDeterministic && !isDocker && isQual;
  return { isPlaywright: isPw, isDocker, isInfraOrchestration, isKnownDeterministic, isBackupConversations, isQuality, isCoverage: isCov, nonInlineArgs };
}

const HUGE_TEST_DIR_FILE_THRESHOLD = 40;
const HUGE_TEST_DIR_CACHE_TTL_MS = 2000;
const HUGE_TEST_DIR_CACHE_MAX = 64;
const HUGE_TEST_DIR_CACHE = new Map<string, { value: boolean; expiresAt: number }>();

// [BOUNDARY]: Reads target dir (cached 2s, max 64; bypassed in test env unless BENCHMARK=true) and skips non-host POSIX/unsafe Win32 paths.
function isHugeSingleTestDir(testDirs: readonly string[], hostCwd?: string): boolean {
  if (testDirs.length !== 1 || hostCwd === undefined || hostCwd.length === 0) return false;
  const dirArg = testDirs[0];
  if (dirArg === undefined || isWinNonHostPosixPath(dirArg) || isWinNonHostPosixPath(hostCwd)) return false;
  const baseCwd = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(hostCwd) ? convertToWindowsPath(hostCwd) : hostCwd;
  const targetDir = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(dirArg) ? convertToWindowsPath(dirArg) : dirArg;
  if (
    hasUnsafeWin32PathSyntax(dirArg)
    || hasUnsafeWin32PathSyntax(baseCwd)
    || (targetDir !== dirArg && hasUnsafeWin32PathSyntax(targetDir))
  ) {
    return false;
  }
  const resolvedDir = path.resolve(baseCwd, targetDir);
  if (hasUnsafeWin32PathSyntax(resolvedDir)) return false;
  const bypassCache = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const now = bypassCache ? 0 : Date.now();
  if (!bypassCache) {
    const cached = HUGE_TEST_DIR_CACHE.get(resolvedDir);
    if (cached !== undefined && cached.expiresAt > now) return cached.value;
  }
  let isHuge = false;
  try {
    const entries = fs.readdirSync(resolvedDir);
    let testFileMatches = 0;
    for (const name of entries) {
      if (TEST_SPEC_FILE_RE.test(name)) {
        testFileMatches++;
        if (testFileMatches >= HUGE_TEST_DIR_FILE_THRESHOLD) {
          isHuge = true;
          break;
        }
      }
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ Test directory probe error (${sanitizeBannerToken(targetDir)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
  }
  if (!bypassCache) {
    if (HUGE_TEST_DIR_CACHE.size >= HUGE_TEST_DIR_CACHE_MAX) HUGE_TEST_DIR_CACHE.clear();
    HUGE_TEST_DIR_CACHE.set(resolvedDir, { value: isHuge, expiresAt: now + HUGE_TEST_DIR_CACHE_TTL_MS });
  }
  return isHuge;
}

function isDeltaTestExecute(nonInlineArgs: readonly string[]): boolean {
  let hasScript = false;
  let hasExecute = false;
  for (const arg of nonInlineArgs) {
    if (!hasScript && DELTA_TEST_SCRIPT_RE.test(arg)) hasScript = true;
    else if (!hasExecute && arg === '--execute') hasExecute = true;
    if (hasScript && hasExecute) return true;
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
  const totalDirTargets = gate.testDirCount + gate.colocatedDirCount;
  const isLargeTestBatch = totalDirTargets > 1 || (totalDirTargets >= 1 && gate.testFileCount >= 1) || gate.testFileCount >= 5;
  if (gate.isFullLintOrCheck || gate.hasLargeFile || isBuildCommand) return 360000;
  if (isCoverage || isLargeTestBatch || isDeltaTestExecute(nonInlineArgs) || isHugeSingleTestDir(gate.testDirs, hostCwd)) return 300000;
  if (gate.testFileCount > 1 || gate.testDirCount > 0 || gate.isFullSuite) return 180000;
  return 90000;
}

export function windowsQualityTimeout(
  cmdBasename: string,
  nonInlineArgs: readonly string[],
  underlyingScript: string,
  isCoverage: boolean,
  isBuildCommand = false,
  hostCwd?: string,
): number {
  const gate = qualityGate(cmdBasename, nonInlineArgs, underlyingScript);
  const totalDirTargets = gate.testDirCount + gate.colocatedDirCount;
  const isLargeTestBatch = totalDirTargets > 1 || (totalDirTargets >= 1 && gate.testFileCount >= 1) || gate.testFileCount >= 5;
  if (gate.isFullLintOrCheck || gate.hasLargeFile || isCoverage || gate.isFullSuite || isBuildCommand || isDeltaTestExecute(nonInlineArgs) || isHugeSingleTestDir(gate.testDirs, hostCwd)) return 600000;
  if (isLargeTestBatch) return 480000;
  if (gate.testDirCount > 0) return 360000;
  if (gate.testFileCount > 1 || gate.targetFileCount > 1) return 300000;
  return 240000;
}

function knownDeterministic(cmdBasename: string, args: readonly string[]): boolean {
  if (KNOWN_DET_SCRIPT_RE.test(cmdBasename)) return true;
  return args.some(arg => KNOWN_DET_SCRIPT_RE.test(arg));
}

interface QualityGate {
  testFileCount: number;
  testDirCount: number;
  colocatedDirCount: number;
  testDirs: string[];
  targetFileCount: number;
  hasLargeFile: boolean;
  isFullSuite: boolean;
  isFullLintOrCheck: boolean;
}

const LINT_DIR_TARGET_SET: ReadonlySet<string> = new Set(['.', '..', 'src', 'test', 'tests', '__tests__', 'scripts', 'packages', 'apps', 'lib', '.agents']);
const LINT_RUNNER_WORDS = new Set(['run', 'exec', 'x', 'dlx', 'eslint', 'lint', 'check']);

function isColocatedTestDirArg(arg: string): boolean {
  if (arg.startsWith('-') || WS_ANY_RE.test(arg) || TEST_RUNNER_WORD_SET.has(arg.toLowerCase()) || FILE_EXT_TAIL_RE.test(arg)) return false;
  return arg.includes('/') || arg.includes('\\');
}

function isLintDirTargetArg(arg: string): boolean {
  const low = arg.toLowerCase();
  if (arg.startsWith('-') || LINT_RUNNER_WORDS.has(low)) return false;
  if (CODE_TARGET_EXT_RE.test(arg)) return false;
  if (arg.endsWith('/') || arg.endsWith('\\')) return true;
  return LINT_DIR_TARGET_SET.has(low);
}

function qualityGate(cmdBasename: string, nonInlineArgs: readonly string[], underlyingScript: string): QualityGate {
  let testFileCount = 0;
  let testDirCount = 0;
  let colocatedDirCount = 0;
  const testDirs: string[] = [];
  let targetFileCount = 0;
  let hasLargeFile = false;
  let hasLintDirTarget = false;
  let hasTestRunnerArg = TEST_RUNNER_CMD_PAT_RE.test(cmdBasename) || (underlyingScript.length > 0 && TEST_RUNNER_CMD_PAT_RE.test(underlyingScript));
  let hasLintArg = LINT_CHECK_RE.test(cmdBasename) || (underlyingScript.length > 0 && LINT_CHECK_RE.test(underlyingScript));
  let seenDoubleDash = false;
  for (let i = 0; i < nonInlineArgs.length; i++) {
    const arg = nonInlineArgs[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) {
      if (consumesNextQualityValue(arg, nonInlineArgs[i + 1])) i += 1;
      continue;
    }
    if (!hasLintDirTarget && isLintDirTargetArg(arg)) hasLintDirTarget = true;
    if (TEST_SPEC_FILE_RE.test(arg)) testFileCount++;
    if (isTestDirArg(arg)) {
      testDirCount++;
      testDirs.push(arg);
    } else if (hasTestRunnerArg && isColocatedTestDirArg(arg)) {
      colocatedDirCount++;
    }
    if (CODE_TARGET_EXT_RE.test(arg)) {
      targetFileCount++;
      if (!hasLargeFile && LARGE_FILE_HINT_RE.test(arg)) hasLargeFile = true;
    }
    if (!hasTestRunnerArg && TEST_RUNNER_ARG_PAT_RE.test(arg)) hasTestRunnerArg = true;
    if (!hasLintArg && LINT_CHECK_RE.test(arg)) hasLintArg = true;
  }
  // [INTENT]: Single co-located `src/.../` directories intentionally stay `isFullSuite` (600s Win); mixed `__tests__/` + co-located dirs have `testDirCount >= 1` and route to `isLargeTestBatch` (480s Win / 300s WSL).
  const isFullSuite = hasTestRunnerArg && testFileCount === 0 && testDirCount === 0;
  return {
    testFileCount,
    testDirCount,
    colocatedDirCount,
    testDirs,
    targetFileCount,
    hasLargeFile,
    isFullSuite,
    isFullLintOrCheck: hasLintArg && (targetFileCount === 0 || hasLintDirTarget),
  };
}
