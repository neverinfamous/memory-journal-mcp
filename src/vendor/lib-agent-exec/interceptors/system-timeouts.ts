// @ts-nocheck
import path from 'node:path';
import type { ExecPayload } from '../schema.js';
import { getUnderlyingPackageScript } from '../command-utils.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript } from './system-shell-routing.js';
import { emitInterceptBanner } from '../utils.js';
import type { SystemCommandDerived } from './system-command-context.js';
import {
  isNonRunnerCli,
  maybeSplitJoinedTestArgs,
  nestedAgentExec,
  windowsCommandProfile,
  windowsQualityTimeout,
  wslCommandProfile,
  wslQualityTimeout,
} from './system-timeout-flags.js';

const INLINE_SHELL_RE = /^\s*(?:pwsh|powershell|cmd|bash|sh|wsl)(?:\.exe)?\b/i;
const SCRIPT_NON_SHELL_INTERP_RE = /^(?:bun|node|nodejs|tsx|ts-node|js|ts|python\d*(?:\.\d+)?)$/;
const SCRIPT_BIN_EXT_RE = /\.(?:exe|cmd)$/i;
const SCRIPT_KNOWN_DET_RE = /(?:commit\.(?:ts|js)|get-git-history-json\.ts|backup-conversations\.ts)/i;
const SCRIPT_PW_E2E_RE = /(?:playwright|cypress|\be2e\b|test:e2e)/i;
const SCRIPT_DOCKER_BIN_RE = /\b(?:docker(?:-compose)?|podman)\b/i;
const SCRIPT_SYSTEMCTL_RE = /\bsystemctl\b/i;
const SCRIPT_DOCKER_SCOUT_RE = /\bscout\b/i;
const SCRIPT_DOCKER_LIFECYCLE_RE = /\b(?:build|pull|push|up|down|restart|recreate|load|save|import|export|prune)\b|Health\.Status/i;
const SCRIPT_RECREATE_ECO_RE = /recreate-ecosystem/i;
const SCRIPT_COVERAGE_RE = /(?:coverage|--coverage)/i;
const SCRIPT_SEARCH_RE = /\b(?:find|grep|rg|ls|tree)\b/i;
const SCRIPT_BACKUP_CONV_RE = /backup-conversations\.ts/i;
const SCRIPT_LINT_CHECK_RE = /(?:lint|check)/i;
const SCRIPT_CODE_FILE_RE = /\.(?:ts|js|tsx|jsx)\b/i;
const SCRIPT_LARGE_FILE_RE = /(?:api\.ts|codemode|bundle|generated)/i;
const CHAINED_QUALITY_SEG_RE = /(?:typecheck|tsc|lint|check|build|test)/i;
const CHAINED_SPLIT_RE = /&&|;/;

function applyMinTimeoutFloor(current: number | undefined, floor: number): number {
  if (current === 0) return 0;
  return Math.max(current ?? floor, floor);
}

export function extendPayloadTimeouts(derived: SystemCommandDerived, baseCwd?: string, precomputedNestedExec?: boolean): void {
  const nestedHint = derived.embeddedArgs.length === 0 ? precomputedNestedExec : undefined;
  if (derived.payload.target === 'wsl2') {
    const defaultWslTimeout = derived.payload.type === 'command'
      ? wslCommandTimeout(derived, baseCwd, nestedHint)
      : wslNonCommandTimeout(derived.payload);
    derived.payload.timeoutMs = applyMinTimeoutFloor(derived.payload.timeoutMs, defaultWslTimeout);
    return;
  }
  if (derived.payload.type === 'eval' || derived.payload.type === 'script') {
    applyWindowsScriptTimeout(derived.payload);
    return;
  }
  if (derived.payload.type === 'command') {
    applyWindowsCommandTimeout(derived, baseCwd, nestedHint);
  }
}

function wslNonCommandTimeout(payload: ExecPayload): number {
  if (payload.type !== 'eval' && payload.type !== 'script') return 30000;
  return wslScriptTimeout(payload);
}

function wslCommandTimeout(derived: SystemCommandDerived, baseCwd?: string, precomputedNestedExec?: boolean): number {
  const { payload, cmdBasename, args } = derived;
  const nonRunner = isNonRunnerCli(cmdBasename);
  const effectiveCwd = payload.cwd !== undefined && payload.cwd.length > 0 ? payload.cwd : baseCwd;
  const underlyingScript = nonRunner ? '' : getUnderlyingPackageScript(cmdBasename, args, effectiveCwd);
  const isNestedAgentExec = !nonRunner && (precomputedNestedExec ?? nestedAgentExec(args, 0, cmdBasename));
  if (!nonRunner) maybeSplitJoinedTestArgs(cmdBasename, args, underlyingScript, payload, isNestedAgentExec);
  const profile = wslCommandProfile(cmdBasename, args, underlyingScript, isNestedAgentExec, nonRunner);
  if (profile.isDockerScout) {
    payload.bypassInterceptors = true;
    return 1800000;
  }
  if (profile.isPlaywright || profile.isDockerBuild) {
    payload.bypassInterceptors = true;
    return 600000;
  }
  if (profile.isKnownDeterministic) {
    payload.bypassInterceptors = true;
    return 90000;
  }
  if (profile.isQuality) {
    payload.bypassInterceptors = true;
    return wslQualityTimeout(cmdBasename, profile.nonInlineArgs, underlyingScript, profile.isCoverage, false, effectiveCwd);
  }
  if (profile.isSearch) return 90000;
  return 30000;
}

function wslScriptTimeout(payload: ExecPayload): number {
  const codeOrScript = codeOrScriptOf(payload);
  if (codeOrScript.length === 0) return 30000;
  const isEval = payload.type === 'eval';
  if (isEval && INLINE_SHELL_RE.test(codeOrScript)) return 30000;
  const interp = isEval ? (payload.interpreter ?? '').trim().toLowerCase() : '';
  const isNonShellEval = isEval && (
    (interp.length > 0 && SCRIPT_NON_SHELL_INTERP_RE.test(path.basename(interp).replace(SCRIPT_BIN_EXT_RE, '')))
    || (interp.length === 0 && !isCachedShellCommandScript(payload, codeOrScript) && (isCachedJsOrTsCode(payload, codeOrScript) || isCachedPythonCode(payload, codeOrScript)))
  );
  const isKnownDeterministic = SCRIPT_KNOWN_DET_RE.test(codeOrScript);
  if (isNonShellEval) {
    return isKnownDeterministic ? bannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in WSL2 eval payload. Auto-extending timeout to 90s...`) : 30000;
  }
  if (!isKnownDeterministic && SCRIPT_PW_E2E_RE.test(codeOrScript)) {
    return bannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Playwright/E2E test in WSL2 eval payload. Auto-extending timeout to 600s...`);
  }
  const hasDockerTool = SCRIPT_DOCKER_BIN_RE.test(codeOrScript);
  if (hasDockerTool && SCRIPT_DOCKER_SCOUT_RE.test(codeOrScript)) {
    return bannerTimeout(payload, 1800000, `\n   💡 AGENT INTERCEPT: Detected Docker scout in WSL2 eval payload. Auto-extending timeout to 1800s...`);
  }
  const hasDockerLifecycle = hasDockerTool && SCRIPT_DOCKER_LIFECYCLE_RE.test(codeOrScript);
  if (hasDockerLifecycle || SCRIPT_RECREATE_ECO_RE.test(codeOrScript)) {
    return bannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Docker build/ecosystem orchestration in WSL2 eval payload. Auto-extending timeout to 600s...`);
  }
  if (!isKnownDeterministic && SCRIPT_COVERAGE_RE.test(codeOrScript)) {
    return bannerTimeout(payload, 300000, `\n   💡 AGENT INTERCEPT: Detected test coverage in WSL2 eval payload. Auto-extending timeout to 300s...`);
  }
  if (isEval && (codeOrScript.includes('&&') || codeOrScript.includes(';')) && isChainedQualityScript(codeOrScript)) {
    return bannerTimeout(payload, 180000, `\n   💡 AGENT INTERCEPT: Detected chained quality checks in WSL2 eval payload. Auto-extending timeout to 180s...`);
  }
  if ((isEval && HAS_QUALITY_CHECK_RE.test(codeOrScript)) || isKnownDeterministic) {
    return bannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in WSL2 eval payload. Auto-extending timeout to 90s...`);
  }
  if (SCRIPT_SEARCH_RE.test(codeOrScript)) {
    return searchBannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected file search across mounted filesystem in WSL2 eval payload. Auto-extending timeout to 90s...`);
  }
  if (hasDockerTool || SCRIPT_SYSTEMCTL_RE.test(codeOrScript)) {
    return searchBannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected Docker/systemd inspection in WSL2 eval payload. Auto-extending timeout to 90s...`);
  }
  return 30000;
}

function applyWindowsScriptTimeout(payload: ExecPayload): void {
  const codeOrScript = codeOrScriptOf(payload);
  if (codeOrScript.length === 0) return;
  const isEval = payload.type === 'eval';
  if (isEval && INLINE_SHELL_RE.test(codeOrScript)) return;
  const interp = isEval ? (payload.interpreter ?? '').trim().toLowerCase() : '';
  const isNonShellEval = isEval && (
    (interp.length > 0 && SCRIPT_NON_SHELL_INTERP_RE.test(path.basename(interp).replace(SCRIPT_BIN_EXT_RE, '')))
    || (interp.length === 0 && !isCachedShellCommandScript(payload, codeOrScript) && (isCachedJsOrTsCode(payload, codeOrScript) || isCachedPythonCode(payload, codeOrScript)))
  );
  const isKnownDeterministic = SCRIPT_KNOWN_DET_RE.test(codeOrScript);
  if (!isNonShellEval) {
    if (!isKnownDeterministic && SCRIPT_PW_E2E_RE.test(codeOrScript)) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Playwright/E2E test in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
    const hasDockerTool = SCRIPT_DOCKER_BIN_RE.test(codeOrScript);
    if (
      (hasDockerTool && (SCRIPT_DOCKER_SCOUT_RE.test(codeOrScript) || SCRIPT_DOCKER_LIFECYCLE_RE.test(codeOrScript))) ||
      SCRIPT_RECREATE_ECO_RE.test(codeOrScript)
    ) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Docker build/scout or ecosystem orchestration in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
    if (!isKnownDeterministic && SCRIPT_COVERAGE_RE.test(codeOrScript)) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected test coverage in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
    if (isEval && (codeOrScript.includes('&&') || codeOrScript.includes(';')) && isChainedQualityScript(codeOrScript)) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected chained quality checks in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
  }
  const hasQualityCheck = !isNonShellEval && isEval && HAS_QUALITY_CHECK_RE.test(codeOrScript);
  if (!hasQualityCheck && !isKnownDeterministic) return;
  const isBackupConversations = SCRIPT_BACKUP_CONV_RE.test(codeOrScript);
  const isFullLintOrCheck = Boolean(SCRIPT_LINT_CHECK_RE.test(codeOrScript) && !SCRIPT_CODE_FILE_RE.test(codeOrScript));
  const hasLargeFile = SCRIPT_LARGE_FILE_RE.test(codeOrScript);
  const qualityTimeout = isBackupConversations ? 1500000 : ((isFullLintOrCheck || hasLargeFile) ? 600000 : 240000);
  assignBannerTimeout(payload, qualityTimeout, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in Windows eval payload. Auto-extending timeout to ${qualityTimeout / 1000}s...`);
}

const HAS_QUALITY_CHECK_RE = /(?:(?:bun|pnpm|npm|yarn|npx|bunx|pnpx)\s+(?:run\s+)?(?:typecheck|tsc|lint|check|build|test)\b|\b(?:vitest|jest|tsc|eslint)\b)/i;

function isChainedQualityScript(codeOrScript: string): boolean {
  let hits = 0;
  for (const seg of codeOrScript.split(CHAINED_SPLIT_RE)) {
    if (CHAINED_QUALITY_SEG_RE.test(seg)) {
      hits += 1;
      if (hits >= 2) return true;
    }
  }
  return false;
}

function applyWindowsCommandTimeout(derived: SystemCommandDerived, baseCwd?: string, precomputedNestedExec?: boolean): void {
  const { payload, cmdBasename, args } = derived;
  const nonRunner = isNonRunnerCli(cmdBasename);
  const effectiveCwd = payload.cwd !== undefined && payload.cwd.length > 0 ? payload.cwd : baseCwd;
  const underlyingScript = nonRunner ? '' : getUnderlyingPackageScript(cmdBasename, args, effectiveCwd);
  const isNestedAgentExec = !nonRunner && (precomputedNestedExec ?? nestedAgentExec(args, 0, cmdBasename));
  if (!nonRunner) maybeSplitJoinedTestArgs(cmdBasename, args, underlyingScript, payload, isNestedAgentExec);
  const profile = windowsCommandProfile(cmdBasename, args, underlyingScript, isNestedAgentExec, nonRunner);
  if (profile.isPlaywright || profile.isDocker) {
    const shouldLog = payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < 600000);
    payload.timeoutMs = applyMinTimeoutFloor(payload.timeoutMs, 600000);
    payload.bypassInterceptors = true;
    if (profile.isInfraOrchestration && shouldLog) {
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Detected ecosystem orchestration script ('recreate-ecosystem'). Auto-extending timeout to 600s...`);
    }
    return;
  }
  if (profile.isKnownDeterministic) {
    const detTimeout = profile.isBackupConversations ? 1500000 : 240000;
    payload.timeoutMs = applyMinTimeoutFloor(payload.timeoutMs, detTimeout);
    payload.bypassInterceptors = true;
    return;
  }
  if (!profile.isQuality) return;
  const winTimeout = windowsQualityTimeout(cmdBasename, args, profile.nonInlineArgs, underlyingScript, profile.isCoverage, false, effectiveCwd);
  payload.timeoutMs = applyMinTimeoutFloor(payload.timeoutMs, winTimeout);
  payload.bypassInterceptors = true;
}

function codeOrScriptOf(payload: ExecPayload): string {
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script') return payload.scriptPath || '';
  return '';
}

function bannerTimeout(payload: ExecPayload, timeout: number, banner: string): number {
  const shouldLog = payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < timeout);
  payload.bypassInterceptors = true;
  if (shouldLog) emitInterceptBanner(banner);
  return timeout;
}

function searchBannerTimeout(payload: ExecPayload, timeout: number, banner: string): number {
  if (payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < timeout)) {
    emitInterceptBanner(banner);
  }
  return timeout;
}

function assignBannerTimeout(payload: ExecPayload, timeout: number, banner: string): void {
  const shouldLog = payload.timeoutMs !== 0 && (payload.timeoutMs === undefined || payload.timeoutMs < timeout);
  payload.timeoutMs = applyMinTimeoutFloor(payload.timeoutMs, timeout);
  payload.bypassInterceptors = true;
  if (shouldLog) emitInterceptBanner(banner);
}
