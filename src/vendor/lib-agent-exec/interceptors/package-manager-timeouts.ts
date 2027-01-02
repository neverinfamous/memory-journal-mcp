// @ts-nocheck
import { lookupCachedPackageScript } from '../command-env-utils.js';
import { WSL_MNT_DRIVE_RE, convertToWindowsPath, getUnderlyingPackageScript } from '../command-utils.js';
import { emitInterceptBanner } from '../utils.js';
import { windowsQualityTimeout, wslQualityTimeout } from './system-timeout-flags.js';
import { stripInlineCodeArgs } from './utils.js';
import type { ExecutionContext } from './types.js';

const DET_WORKFLOW_RE = /(?:commit\.(?:ts|js)|get-git-history-json\.(?:ts|js)|backup-conversations\.ts)/i;
const BACKUP_CONV_RE = /backup-conversations\.ts/i;
const PLAYWRIGHT_E2E_RE = /(?:playwright|cypress|\be2e\b|test:e2e|test-e2e)/i;
const PLAYWRIGHT_SCRIPT_RE = /(?:playwright|cypress|\be2e\b)/i;
const COVERAGE_TARGET_RE = /(?:coverage|test:coverage)/i;
const COVERAGE_ARG_RE = /(?:coverage|--coverage|test:coverage)/i;
const COVERAGE_SCRIPT_RE = /(?:coverage|--coverage)/i;
const BUILD_TARGET_RE = /^(?:build(?::.*|-.*)?|compile)$/i;
const BUILD_ARG_RE = /^(?:build(?::.*|-.*)?|compile|tsup|esbuild)$/i;
const BUILD_SCRIPT_RE = /\b(?:tsup|esbuild|tsc\s+-b|vite\s+build|next\s+build)\b/i;
const QUALITY_ARG_RE = /(?:^|[\s/\\=:,._@-])(?:vitest|jest|playwright|cypress|tests?|lint|typecheck|tsc|build)(?:$|[\s/\\=:,._@-])/i;
const QUALITY_SCRIPT_RE = /(?:vitest|jest|playwright|cypress|eslint|tsc|typecheck|test)/i;
const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/i;
const DLX_PM_SPEC_RE = /^(?:pnpm|npm|yarn|bun)(?:@[^\s]+)?$/i;
const NON_SCRIPT_PM_SUBCMDS: ReadonlySet<string> = new Set([
  'exec', 'dlx', 'x', 'outdated', 'audit', 'remove', 'rm', 'uninstall', 'init', 'create',
  'why', 'ls', 'list', 'info', 'view', 'pack', 'publish', 'login',
  'adduser', 'config', 'store', 'whoami', 'prune', 'cache', 'link', 'unlink',
]);

export function isDlxPackageResolution(
  args: readonly string[],
  startIdx: number,
  preTargetValueFlags: ReadonlySet<string>,
  postTargetValueFlags: ReadonlySet<string>,
  resolutionSubcmds: ReadonlySet<string>,
): boolean {
  let pkgTarget: string | undefined;
  let seenDoubleDash = false;
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (!seenDoubleDash && a === '--') {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && a.startsWith('-')) {
      if (pkgTarget === undefined && preTargetValueFlags.has(a)) i++;
      else if (pkgTarget !== undefined && postTargetValueFlags.has(a)) i++;
      continue;
    }
    if (pkgTarget === undefined) {
      if (!DLX_PM_SPEC_RE.test(a)) return false;
      pkgTarget = a;
      continue;
    }
    return resolutionSubcmds.has(a.toLowerCase());
  }
  return false;
}

function shouldBumpTimeout(current: number | undefined, floor: number): boolean {
  return current === undefined || (current > 0 && current < floor);
}

function isLongRunningPmQuality(
  targetScript: string | undefined,
  hasQualArg: boolean,
  underlyingScript: string,
  isCoverage: boolean,
  isBuildCommand: boolean,
): boolean {
  if (isCoverage || isBuildCommand || hasQualArg) return true;
  if (targetScript && (
    targetScript.startsWith('test') || targetScript === 'lint' || targetScript === 'typecheck' ||
    targetScript === 'check' || targetScript === 'build' ||
    targetScript.includes('test') || targetScript.includes('lint') || targetScript.includes('typecheck')
  )) return true;
  return Boolean(underlyingScript && QUALITY_SCRIPT_RE.test(underlyingScript));
}

interface PmTimeoutArgFlags {
  hasDet: boolean;
  hasBackup: boolean;
  hasPw: boolean;
  hasCovArg: boolean;
  hasBuildArg: boolean;
  hasQualArg: boolean;
}

function scanPmTimeoutArgs(nonInlineArgs: readonly string[]): PmTimeoutArgFlags {
  let hasDet = false;
  let hasBackup = false;
  let hasPw = false;
  let hasCovArg = false;
  let hasBuildArg = false;
  let hasQualArg = false;
  for (const a of nonInlineArgs) {
    if (!hasDet && DET_WORKFLOW_RE.test(a)) {
      hasDet = true;
      if (BACKUP_CONV_RE.test(a)) { hasBackup = true; break; }
    } else if (hasDet && !hasBackup && BACKUP_CONV_RE.test(a)) {
      hasBackup = true;
      break;
    }
    if (hasDet) continue;
    if (!hasPw && PLAYWRIGHT_E2E_RE.test(a)) { hasPw = true; continue; }
    if (hasPw) continue;
    if (!hasCovArg && COVERAGE_ARG_RE.test(a)) hasCovArg = true;
    if (!hasBuildArg && BUILD_ARG_RE.test(a)) hasBuildArg = true;
    if (!hasCovArg && !hasBuildArg && !hasQualArg && QUALITY_ARG_RE.test(a)) hasQualArg = true;
  }
  return { hasDet, hasBackup, hasPw, hasCovArg, hasBuildArg, hasQualArg };
}

export function applyPackageManagerTimeouts(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  isPackageResolution: boolean,
  targetScript: string | undefined,
  subCmd?: string,
  hostEffectiveDir?: string,
): void {
  if (isPackageResolution) {
    ctx.payload.bypassInterceptors = true;
    if (shouldBumpTimeout(ctx.payload.timeoutMs, 300000)) ctx.payload.timeoutMs = 300000;
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for package installation/resolution command to prevent false positive aborts.`);
    return;
  }
  // [INVARIANT]: Pre-bypassed commands with timeoutMs >= 600000 return early except backup-conversations.ts (needs 1500000ms Win32 floor).
  if (
    ctx.payload.bypassInterceptors === true
    && ctx.payload.timeoutMs !== undefined
    && ctx.payload.timeoutMs >= 600000
    && !args.some(a => BACKUP_CONV_RE.test(a))
  ) {
    return;
  }
  const nonInlineArgs = stripInlineCodeArgs(cmdBasename, args);
  const { hasDet, hasBackup, hasPw, hasCovArg, hasBuildArg, hasQualArg } = scanPmTimeoutArgs(nonInlineArgs);
  if (hasDet) {
    ctx.payload.bypassInterceptors = true;
    const detTimeout = ctx.payload.target === 'wsl2' ? 90000 : (hasBackup ? 1500000 : 240000);
    if (shouldBumpTimeout(ctx.payload.timeoutMs, detTimeout)) ctx.payload.timeoutMs = detTimeout;
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for deterministic workflow script to prevent false positive aborts.`);
    return;
  }
  if ((targetScript !== undefined && targetScript.length > 0 && PLAYWRIGHT_E2E_RE.test(targetScript)) || hasPw) {
    ctx.payload.bypassInterceptors = true;
    if (shouldBumpTimeout(ctx.payload.timeoutMs, 600000)) ctx.payload.timeoutMs = 600000;
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for Playwright/E2E test to prevent false positive aborts.`);
    return;
  }
  const subLower = subCmd?.toLowerCase() ?? '';
  const isBunBuiltinTest = cmdBasename.toLowerCase().startsWith('bun') && subLower === 'test';
  const isFileOrExecTarget =
    isBunBuiltinTest ||
    NON_SCRIPT_PM_SUBCMDS.has(subLower) ||
    nonInlineArgs[0]?.toLowerCase() === 'exec' ||
    (targetScript !== undefined && (targetScript.includes('/') || targetScript.includes('\\') || SCRIPT_FILE_EXT_RE.test(targetScript)));
  let underlyingScript = '';
  if (!isFileOrExecTarget && targetScript !== undefined && targetScript.length > 0) {
    if (hostEffectiveDir !== undefined) {
      underlyingScript = lookupCachedPackageScript(hostEffectiveDir, targetScript);
    } else {
      const resolvedBase = ctx.payload.cwd ?? ctx.cwd ?? process.cwd();
      const hostBaseDir = process.platform === 'win32' && WSL_MNT_DRIVE_RE.test(resolvedBase)
        ? convertToWindowsPath(resolvedBase)
        : resolvedBase;
      underlyingScript = getUnderlyingPackageScript(cmdBasename, args, hostBaseDir);
    }
  }
  if (underlyingScript.length > 0 && PLAYWRIGHT_SCRIPT_RE.test(underlyingScript)) {
    ctx.payload.bypassInterceptors = true;
    if (shouldBumpTimeout(ctx.payload.timeoutMs, 600000)) ctx.payload.timeoutMs = 600000;
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for Playwright/E2E test to prevent false positive aborts.`);
    return;
  }
  const isCoverage = Boolean((targetScript && COVERAGE_TARGET_RE.test(targetScript)) || hasCovArg || (underlyingScript && COVERAGE_SCRIPT_RE.test(underlyingScript)));
  const isBuildCommand = Boolean((targetScript && BUILD_TARGET_RE.test(targetScript)) || hasBuildArg || (underlyingScript && BUILD_SCRIPT_RE.test(underlyingScript)));
  if (!isLongRunningPmQuality(targetScript, hasQualArg, underlyingScript, isCoverage, isBuildCommand)) return;

  ctx.payload.bypassInterceptors = true;
  const combinedScript = targetScript ? `${targetScript} ${underlyingScript}` : underlyingScript;
  const effectiveDir = hostEffectiveDir ?? ctx.payload.cwd ?? ctx.cwd;
  const targetTimeout = ctx.payload.target === 'wsl2'
    ? wslQualityTimeout(cmdBasename, nonInlineArgs, combinedScript, isCoverage, isBuildCommand, effectiveDir)
    : windowsQualityTimeout(cmdBasename, nonInlineArgs, combinedScript, isCoverage, isBuildCommand, effectiveDir);
  if (shouldBumpTimeout(ctx.payload.timeoutMs, targetTimeout)) ctx.payload.timeoutMs = targetTimeout;
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for quality command to prevent false positive aborts.`);
}
