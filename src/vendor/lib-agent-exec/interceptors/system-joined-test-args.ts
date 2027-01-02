// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from '../path-convert.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { stripInlineCodeArgs } from './utils.js';

export const WIN_MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

export function isWinNonHostPosixPath(p: string): boolean {
  return process.platform === 'win32' && ((p.startsWith('/') && !WIN_MNT_DRIVE_RE.test(p)) || p.startsWith('~'));
}

export const TEST_RUNNER_WORD_SET: ReadonlySet<string> = new Set([
  'run', 'exec', 'test', 'vitest', 'jest', 'pytest', 'playwright', 'cypress', 'coverage',
]);
export const TEST_SPEC_FILE_RE = /\.(?:test|spec)\.[a-zA-Z0-9]+$/i;
export const TEST_RUNNER_ARG_PAT_RE = /(?:vitest|jest|pytest|playwright|cypress|^test(?::.*|-.*)?$|^coverage(?::.*)?$)/i;
export const TEST_RUNNER_CMD_PAT_RE = /(?:vitest|jest|pytest|playwright|cypress)/i;
export const FILE_EXT_TAIL_RE = /\.[a-zA-Z0-9_-]+$/i;
export const WS_SPLIT_RE = /\s+/;
export const WS_ANY_RE = /\s/;
const TEST_DIR_SEGMENT_SET: ReadonlySet<string> = new Set(['test', 'tests', '__tests__']);

const QUALITY_VALUE_FLAGS = new Set([
  '-C', '--dir', '--cwd', '--prefix', '-F', '--filter',
  '-c', '--config', '-f', '--format', '--ext', '-o', '--output-file',
  '--cache-location', '--cache-strategy', '--ignore-path', '--ignore-pattern', '--max-warnings',
  '--root', '--project', '-t', '--testNamePattern', '--test-name-pattern', '-g', '--grep',
  '--reporter', '--outputFile', '--maxWorkers', '--minWorkers', '--pool', '--mode',
  '--timeout', '--concurrency', '--rerun-each',
]);

function isBailOptionValue(val: string): boolean {
  const low = val.toLowerCase();
  if (low === 'true' || low === 'false') return true;
  if (low.length === 0) return false;
  for (let i = 0; i < low.length; i++) {
    const c = low.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function consumesNextQualityValue(arg: string, nextArg: string | undefined): boolean {
  if (arg.includes('=')) return false;
  if (arg === '--bail') return nextArg !== undefined && isBailOptionValue(nextArg);
  return QUALITY_VALUE_FLAGS.has(arg);
}

/**
 * [INTENT]: Linear O(N) check: returns true iff `arg` has no whitespace, contains a
 * `test`/`tests`/`__tests__` path segment, and no subsequent segment contains `.`.
 */
export function isTestDirPath(arg: string): boolean {
  if (arg.length === 0 || WS_ANY_RE.test(arg)) return false;
  let end = arg.length;
  while (end > 0 && (arg.charCodeAt(end - 1) === 47 || arg.charCodeAt(end - 1) === 92)) end--;
  if (end === 0) return false;
  let segEnd = end;
  for (let i = end - 1; i >= -1; i--) {
    if (i === -1 || arg.charCodeAt(i) === 47 || arg.charCodeAt(i) === 92) {
      const seg = arg.slice(i + 1, segEnd);
      if (TEST_DIR_SEGMENT_SET.has(seg.toLowerCase())) return true;
      if (seg.includes('.')) return false;
      segEnd = i;
    }
  }
  return false;
}

export function isTestDirArg(arg: string): boolean {
  if (arg.startsWith('-') || TEST_RUNNER_WORD_SET.has(arg.toLowerCase())) return false;
  if (FILE_EXT_TAIL_RE.test(arg)) return false;
  return isTestDirPath(arg);
}

export function isNamedTestRunner(cmdBasename: string, nonInlineArgs: readonly string[], underlyingScript: string): boolean {
  if (TEST_RUNNER_CMD_PAT_RE.test(cmdBasename)) return true;
  if (nonInlineArgs.some(arg => TEST_RUNNER_ARG_PAT_RE.test(arg))) return true;
  return TEST_RUNNER_CMD_PAT_RE.test(underlyingScript);
}

export function isJoinedTestSplitTarget(cmdBasename: string, args: string[], underlyingScript: string): boolean {
  return isNamedTestRunner(cmdBasename, stripInlineCodeArgs(cmdBasename, args), underlyingScript);
}

function splitTestTargetArg(arg: string, cwd?: string): string[] | null {
  const trimmed = arg.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-') || !WS_ANY_RE.test(trimmed)) return null;
  const parts = trimmed.split(WS_SPLIT_RE);
  if (parts.length <= 1) return null;
  const allTestTargets = parts.every(part =>
    !part.startsWith('-')
    && !part.includes('=')
    && !hasUnsafeWin32PathSyntax(part)
    && (TEST_SPEC_FILE_RE.test(part) || isTestDirPath(part)),
  );
  if (!allTestTargets) return null;
  if (cwd !== undefined && cwd.length > 0 && !isWinNonHostPosixPath(cwd) && !isWinNonHostPosixPath(trimmed)) {
    const baseCwd = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(cwd) ? convertToWindowsPath(cwd) : cwd;
    const targetPath = process.platform === 'win32' && WIN_MNT_DRIVE_RE.test(trimmed) ? convertToWindowsPath(trimmed) : trimmed;
    if (
      !hasUnsafeWin32PathSyntax(cwd)
      && !hasUnsafeWin32PathSyntax(trimmed)
      && (baseCwd === cwd || !hasUnsafeWin32PathSyntax(baseCwd))
      && (targetPath === trimmed || !hasUnsafeWin32PathSyntax(targetPath))
    ) {
      const resolved = path.resolve(baseCwd, targetPath);
      if (!hasUnsafeWin32PathSyntax(resolved) && fs.existsSync(resolved)) return null;
    }
  }
  return parts;
}

export function expandJoinedTestArgs(args: readonly string[], cwd?: string): string[] | null {
  let expandedArgs: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      expandedArgs?.push(...args.slice(i));
      break;
    }
    if (arg.startsWith('-')) {
      expandedArgs?.push(arg);
      if (consumesNextQualityValue(arg, args[i + 1]) && i + 1 < args.length) {
        const nextVal = args[i + 1];
        if (nextVal !== undefined) expandedArgs?.push(nextVal);
        i += 1;
      }
      continue;
    }
    const parts = splitTestTargetArg(arg, cwd);
    if (parts !== null) {
      expandedArgs ??= args.slice(0, i);
      expandedArgs.push(...parts);
      continue;
    }
    expandedArgs?.push(arg);
  }
  return expandedArgs;
}
