// @ts-nocheck
import path from 'node:path';
import type { ExecPayload } from '../schema.js';
import { getUnderlyingPackageScript } from '../command-utils.js';
import { isJavaScriptOrTypeScriptCode, isPythonCode } from '../eval-healer.js';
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

function applyMinTimeoutFloor(current: number | undefined, floor: number): number {
  if (current === 0) return 0;
  return Math.max(current ?? floor, floor);
}

export function extendPayloadTimeouts(derived: SystemCommandDerived, baseCwd?: string): void {
  if (derived.payload.target === 'wsl2') {
    const defaultWslTimeout = derived.payload.type === 'command'
      ? wslCommandTimeout(derived, baseCwd)
      : wslNonCommandTimeout(derived.payload);
    derived.payload.timeoutMs = applyMinTimeoutFloor(derived.payload.timeoutMs, defaultWslTimeout);
    return;
  }
  if (derived.payload.type === 'eval' || derived.payload.type === 'script') {
    applyWindowsScriptTimeout(derived.payload);
    return;
  }
  if (derived.payload.type === 'command') {
    applyWindowsCommandTimeout(derived, baseCwd);
  }
}

function wslNonCommandTimeout(payload: ExecPayload): number {
  if (payload.type !== 'eval' && payload.type !== 'script') return 30000;
  return wslScriptTimeout(payload);
}

function wslCommandTimeout(derived: SystemCommandDerived, baseCwd?: string): number {
  const { payload, cmdBasename, args } = derived;
  const nonRunner = isNonRunnerCli(cmdBasename);
  const effectiveCwd = payload.cwd !== undefined && payload.cwd.length > 0 ? payload.cwd : baseCwd;
  const underlyingScript = nonRunner ? '' : getUnderlyingPackageScript(cmdBasename, args, effectiveCwd);
  const isNestedAgentExec = !nonRunner && nestedAgentExec(args, 0, cmdBasename);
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
    return wslQualityTimeout(cmdBasename, profile.nonInlineArgs, underlyingScript, profile.isCoverage);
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
    (interp.length > 0 && /^(?:bun|node|nodejs|tsx|ts-node|js|ts|python\d*(?:\.\d+)?)$/.test(path.basename(interp).replace(/\.(?:exe|cmd)$/i, '')))
    || (interp.length === 0 && (isJavaScriptOrTypeScriptCode(codeOrScript) || isPythonCode(codeOrScript)))
  );
  const isKnownDeterministic = /(?:commit\.(?:ts|js)|get-git-history-json\.ts|backup-conversations\.ts)/i.test(codeOrScript);
  if (isNonShellEval) {
    return isKnownDeterministic ? bannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in WSL2 eval payload. Auto-extending timeout to 90s...`) : 30000;
  }
  if (!isKnownDeterministic && /(?:playwright|cypress|\be2e\b|test:e2e)/i.test(codeOrScript)) {
    return bannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Playwright/E2E test in WSL2 eval payload. Auto-extending timeout to 600s...`);
  }
  const hasDockerTool = /(?:docker|docker-compose|podman)/i.test(codeOrScript);
  if (hasDockerTool && /\bscout\b/i.test(codeOrScript)) {
    return bannerTimeout(payload, 1800000, `\n   💡 AGENT INTERCEPT: Detected Docker scout in WSL2 eval payload. Auto-extending timeout to 1800s...`);
  }
  const hasDockerLifecycle = hasDockerTool && /\b(?:build|pull|push|up|down|restart|recreate|load|save|import|export|prune)\b|Health\.Status/i.test(codeOrScript);
  if (hasDockerLifecycle || /recreate-ecosystem/i.test(codeOrScript)) {
    return bannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Docker build/ecosystem orchestration in WSL2 eval payload. Auto-extending timeout to 600s...`);
  }
  if (!isKnownDeterministic && /(?:coverage|--coverage)/i.test(codeOrScript)) {
    return bannerTimeout(payload, 300000, `\n   💡 AGENT INTERCEPT: Detected test coverage in WSL2 eval payload. Auto-extending timeout to 300s...`);
  }
  if (isEval && (codeOrScript.includes('&&') || codeOrScript.includes(';')) && isChainedQualityScript(codeOrScript)) {
    return bannerTimeout(payload, 180000, `\n   💡 AGENT INTERCEPT: Detected chained quality checks in WSL2 eval payload. Auto-extending timeout to 180s...`);
  }
  if ((isEval && HAS_QUALITY_CHECK_RE.test(codeOrScript)) || isKnownDeterministic) {
    return bannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in WSL2 eval payload. Auto-extending timeout to 90s...`);
  }
  if (/\b(?:find|grep|rg|ls|tree)\b/i.test(codeOrScript)) {
    return searchBannerTimeout(payload, 90000, `\n   💡 AGENT INTERCEPT: Detected file search across mounted filesystem in WSL2 eval payload. Auto-extending timeout to 90s...`);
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
    (interp.length > 0 && /^(?:bun|node|nodejs|tsx|ts-node|js|ts|python\d*(?:\.\d+)?)$/.test(path.basename(interp).replace(/\.(?:exe|cmd)$/i, '')))
    || (interp.length === 0 && (isJavaScriptOrTypeScriptCode(codeOrScript) || isPythonCode(codeOrScript)))
  );
  const isKnownDeterministic = /(?:commit\.(?:ts|js)|get-git-history-json\.ts|backup-conversations\.ts)/i.test(codeOrScript);
  if (!isNonShellEval) {
    if (!isKnownDeterministic && /(?:playwright|cypress|\be2e\b|test:e2e)/i.test(codeOrScript)) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Playwright/E2E test in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
    const hasDockerTool = /(?:docker|docker-compose|podman)/i.test(codeOrScript);
    if (
      (hasDockerTool && (/\bscout\b/i.test(codeOrScript) || /\b(?:build|pull|push|up|down|restart|recreate|load|save|import|export|prune)\b|Health\.Status/i.test(codeOrScript))) ||
      /recreate-ecosystem/i.test(codeOrScript)
    ) {
      assignBannerTimeout(payload, 600000, `\n   💡 AGENT INTERCEPT: Detected Docker build/scout or ecosystem orchestration in Windows eval payload. Auto-extending timeout to 600s...`);
      return;
    }
    if (!isKnownDeterministic && /(?:coverage|--coverage)/i.test(codeOrScript)) {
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
  const isBackupConversations = /backup-conversations\.ts/i.test(codeOrScript);
  const isFullLintOrCheck = Boolean(/(?:lint|check)/i.test(codeOrScript) && !/\.(?:ts|js|tsx|jsx)\b/i.test(codeOrScript));
  const hasLargeFile = /(?:api\.ts|codemode|bundle|generated)/i.test(codeOrScript);
  const qualityTimeout = isBackupConversations ? 1500000 : ((isFullLintOrCheck || hasLargeFile) ? 600000 : 240000);
  assignBannerTimeout(payload, qualityTimeout, `\n   💡 AGENT INTERCEPT: Detected quality check or deterministic script in Windows eval payload. Auto-extending timeout to ${qualityTimeout / 1000}s...`);
}

const HAS_QUALITY_CHECK_RE = /(?:(?:bun|pnpm|npm|yarn|npx|bunx|pnpx)\s+(?:run\s+)?(?:typecheck|tsc|lint|check|build|test)\b|\b(?:vitest|jest|tsc|eslint)\b)/i;

function isChainedQualityScript(codeOrScript: string): boolean {
  let hits = 0;
  for (const seg of codeOrScript.split(/&&|;/)) {
    if (/(?:typecheck|tsc|lint|check|build|test)/i.test(seg)) {
      hits += 1;
      if (hits >= 2) return true;
    }
  }
  return false;
}

function applyWindowsCommandTimeout(derived: SystemCommandDerived, baseCwd?: string): void {
  const { payload, cmdBasename, args } = derived;
  const nonRunner = isNonRunnerCli(cmdBasename);
  const effectiveCwd = payload.cwd !== undefined && payload.cwd.length > 0 ? payload.cwd : baseCwd;
  const underlyingScript = nonRunner ? '' : getUnderlyingPackageScript(cmdBasename, args, effectiveCwd);
  const isNestedAgentExec = !nonRunner && nestedAgentExec(args, 0, cmdBasename);
  if (!nonRunner) maybeSplitJoinedTestArgs(cmdBasename, args, underlyingScript, payload, isNestedAgentExec);
  const profile = windowsCommandProfile(cmdBasename, args, underlyingScript, isNestedAgentExec, nonRunner);
  if (profile.isPlaywright || profile.isDocker) {
    payload.timeoutMs = applyMinTimeoutFloor(payload.timeoutMs, 600000);
    payload.bypassInterceptors = true;
    if (profile.isInfraOrchestration) {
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
  const winTimeout = windowsQualityTimeout(cmdBasename, args, profile.nonInlineArgs, underlyingScript, profile.isCoverage);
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
