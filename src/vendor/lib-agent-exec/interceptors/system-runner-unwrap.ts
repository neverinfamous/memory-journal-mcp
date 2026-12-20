// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import {
  PM_DELEGATE_SUBCOMMANDS,
  PM_RUNNER_DIR_FLAGS,
  PM_SHORT_BOOL_CHARS,
  getPmShortValueChars,
  isPmSkipValueFlag,
} from '../argv/tool-specs.js';
import { convertToWindowsPath, healFragmentedQuotes } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from '../path-safety.js';
import { isNestedAgentExecArgs } from '../windows-wrapper-utils.js';
import { NODE_VALUE_FLAGS, isNodeShortEvalCluster } from './repl-runtime-parsers.js';
import { findNestedAgentExecScript, nestedAgentExec } from './system-timeout-flags.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const PACKAGE_RUNNER_SET: ReadonlySet<string> = new Set(['bun', 'pnpm', 'npm', 'npx', 'yarn', 'bunx', 'pnpx', 'node', 'tsx', 'ts-node']);
const DIRECT_SHELL_SET: ReadonlySet<string> = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh', 'ash', 'dash', 'wsl']);
const RUNNER_AGENT_EXEC_HINT_RE = /agent-exec/i;

export function healFragmentedQuoteArgs(ctx: ExecutionContext): void {
  const originalArgs = ctx.args;
  const cwd = ctx.payload.cwd ?? ctx.cwd;
  ctx.args = healFragmentedQuotes(ctx.args, cwd);
  if (ctx.args === originalArgs) return;
  const changed = ctx.args.length !== originalArgs.length || ctx.args.some((arg, idx) => arg !== originalArgs[idx]);
  if (!changed) return;
  if ('args' in ctx.payload && Array.isArray(ctx.payload.args)) {
    ctx.payload.args = [...ctx.args];
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected fragmented quotes from PowerShell tokenization. Reassembling arguments... (Frictionless Recovery)${ANSI_RESET}`);
}

const JS_RUNTIME_SKIP_VALUE_FLAGS = new Set([
  ...NODE_VALUE_FLAGS, '--config', '-e', '--eval', '--print',
  '--env-file', '--env-file-if-exists', '--preload', '--tsconfig-override',
]);
const JS_RUNTIME_RUNNERS = new Set(['bun', 'node', 'tsx', 'ts-node']);

function resolveUnwrapTargetDir(rawDir: string, ctx: ExecutionContext): string {
  const base = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? ctx.payload.cwd
    : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : process.cwd());
  if (rawDir.startsWith('/') || rawDir.startsWith('~') || /^[a-zA-Z]:[/\\]/.test(rawDir)) return rawDir;
  if (base === '~' || base.startsWith('~/')) return path.posix.join(base, rawDir);
  if (base.startsWith('/')) return path.posix.resolve(base, rawDir);
  return path.resolve(base, rawDir);
}

export function unwrapPackageRunnerShell(ctx: ExecutionContext): boolean | undefined {
  const pkgBase = ctx.cmdBasename.toLowerCase().replace(/\.(exe|cmd)$/i, '');
  if (!PACKAGE_RUNNER_SET.has(pkgBase)) return undefined;
  const isJsRuntime = JS_RUNTIME_RUNNERS.has(pkgBase);
  let runIdx = 0;
  let sawSubcmd = false;
  let targetDir: string | undefined;
  while (runIdx < ctx.args.length) {
    const a = ctx.args[runIdx];
    if (a === undefined) break;
    if (a === '--') {
      if (!isJsRuntime || sawSubcmd) runIdx += 1;
      break;
    }
    if (a === '-') return undefined;
    const low = a.toLowerCase();
    if (low === '-e' || low === '--eval' || low === '--print' || low.startsWith('--eval=') || low.startsWith('--print=') || (isJsRuntime && (low === '-p' || isNodeShortEvalCluster(a, pkgBase === 'bun')))) {
      return undefined;
    }
    if (a === '--filter' || a === '-F' || a.startsWith('--filter=')) return undefined;
    if (PM_RUNNER_DIR_FLAGS.has(a) && !(isJsRuntime && a === '-C')) {
      targetDir = ctx.args[runIdx + 1];
      runIdx += 2;
      continue;
    }
    if (a.startsWith('--cwd=') || a.startsWith('--dir=') || a.startsWith('--prefix=') || (!isJsRuntime && a.startsWith('-C='))) {
      const eq = a.indexOf('=');
      if (eq + 1 < a.length) {
        targetDir = a.slice(eq + 1);
        runIdx += 1;
        continue;
      }
    }
    if (!isJsRuntime && a.startsWith('-C') && a.length > 2 && a[2] !== '=') {
      targetDir = a.slice(2);
      runIdx += 1;
      continue;
    }
    const eqIdx = a.indexOf('=');
    const flagKey = eqIdx === -1 ? a : a.slice(0, eqIdx);
    const skipsFlag = isJsRuntime ? JS_RUNTIME_SKIP_VALUE_FLAGS.has(flagKey) : isPmSkipValueFlag(pkgBase, flagKey);
    const pkgCluster = !isJsRuntime && !a.startsWith('--') ? parseShortOptionCluster(a, getPmShortValueChars(pkgBase), PM_SHORT_BOOL_CHARS) : null;
    const isBundledShortP = pkgCluster !== null && pkgCluster.terminalChar === 'p' && pkgCluster.attachedValue === undefined;
    if (skipsFlag || ((!isJsRuntime || pkgBase === 'bun') && flagKey === '-c') || isBundledShortP) {
      runIdx += eqIdx === -1 ? 2 : 1;
      continue;
    }
    if (a.startsWith('-')) { runIdx += 1; continue; }
    if (!sawSubcmd && PM_DELEGATE_SUBCOMMANDS.has(low) && (!isJsRuntime || (pkgBase === 'bun' && (low === 'run' || low === 'x')))) {
      sawSubcmd = true;
      runIdx += 1;
      continue;
    }
    break;
  }
  const possibleShell = ctx.args[runIdx]?.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.(exe|cmd)$/i, '');
  if (possibleShell !== undefined && possibleShell.length > 0 && DIRECT_SHELL_SET.has(possibleShell)) {
    rebindPackageRunnerToShell(ctx, possibleShell, runIdx, targetDir);
    return undefined;
  }
  if (ctx.args.some(a => RUNNER_AGENT_EXEC_HINT_RE.test(a)) && nestedAgentExec(ctx.args, 0, ctx.cmdBasename)) {
    extendNestedAgentExec(ctx);
    return true;
  }
  return false;
}

function rebindPackageRunnerToShell(ctx: ExecutionContext, possibleShell: string, runIdx: number, targetDir?: string): void {
  const originalRunner = ctx.cmdBasename;
  ctx.cmdBasename = possibleShell;
  if (ctx.payload.type === 'command') {
    ctx.payload.command = possibleShell;
  }
  if (targetDir !== undefined && targetDir.trim().length > 0) {
    const resolvedDir = resolveUnwrapTargetDir(targetDir.trim(), ctx);
    ctx.payload.cwd = resolvedDir;
    ctx.cwd = resolvedDir;
  }
  ctx.args = ctx.args.slice(runIdx + 1);
  if (ctx.payload.type === 'command') {
    ctx.payload.args = ctx.args;
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Shell '${possibleShell}' invoked through package runner '${originalRunner}'.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Unwrapping package runner to execute shell directly with safety interceptors... (Frictionless Recovery)${ANSI_RESET}`);
}

function isMissingSyntheticStub(resolvedStub: string): boolean {
  try {
    return fs.lstatSync(resolvedStub, { throwIfNoEntry: false }) === undefined;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Nested stub lstat probe warning (${sanitizeBannerToken(resolvedStub)}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

function extendNestedAgentExec(ctx: ExecutionContext): void {
  const rawPayloadCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : undefined;
  const effectiveRawCwd = rawPayloadCwd ?? (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined);
  const isNonHostPosixWslCwd = effectiveRawCwd !== undefined && (ctx.payload.target === 'wsl2' || process.platform === 'win32') &&
    (effectiveRawCwd.startsWith('~') || (effectiveRawCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(effectiveRawCwd)));
  const hostEffectiveCwd = effectiveRawCwd !== undefined
    ? (process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(effectiveRawCwd)
        ? convertToWindowsPath(effectiveRawCwd)
        : (isNonHostPosixWslCwd ? undefined : effectiveRawCwd))
    : undefined;
  const baseCwd = hostEffectiveCwd ?? process.cwd();
  const hasSafeBaseCwd = !baseCwd.includes('\0') && !hasUnsafeWin32PathSyntax(baseCwd);
  const isCanon = !isNonHostPosixWslCwd && hasSafeBaseCwd && isNestedAgentExecArgs(ctx.cmdBasename, ctx.args, baseCwd);
  let allowSyntheticStub = false;
  if (!isCanon && !isNonHostPosixWslCwd && hasSafeBaseCwd) {
    const match = findNestedAgentExecScript(ctx.args, 0, ctx.cmdBasename);
    if (match !== null && !match.usedPackageFlag && !match.script.includes('\0') && !hasUnsafeWin32PathSyntax(match.script) && /\.agents[\\/](?:scripts|dist[\\/]agent-exec)[\\/]agent-exec\.(?:ts|js)$/i.test(match.script)) {
      const resolvedStub = path.resolve(baseCwd, match.script);
      if (!hasUnsafeWin32PathSyntax(resolvedStub)) {
        allowSyntheticStub = isMissingSyntheticStub(resolvedStub);
      }
    }
  }
  // [BOUNDARY]: Missing canonical .agents/{scripts,dist/agent-exec}/agent-exec.{ts,js} stubs without --package/unsafe syntax bypass interceptors for synthetic test stubs.
  if (isCanon || allowSyntheticStub) {
    ctx.payload.bypassInterceptors = true;
  }
  const canProbeHostJson = !isNonHostPosixWslCwd && hasSafeBaseCwd;
  let nestedTimeout = 180000;
  for (const arg of ctx.args) {
    nestedTimeout = Math.max(nestedTimeout, timeoutFloorForArg(arg, baseCwd, canProbeHostJson));
  }
  ctx.payload.timeoutMs = ctx.payload.timeoutMs === 0 ? 0 : Math.max(ctx.payload.timeoutMs ?? nestedTimeout, nestedTimeout);
}

function timeoutFloorForArg(arg: unknown, baseCwd: string, canProbeHostJson = true): number {
  if (typeof arg !== 'string') return 0;
  return Math.max(readLooseTimeout(arg), readFlagTimeout(arg), keywordFloor(arg), canProbeHostJson ? timeoutFloorForJsonFile(arg, baseCwd) : 0);
}

function readLooseTimeout(text: string): number {
  const timeoutMatch = text.match(/["']?timeoutMs["']?\s*:\s*(\d+)/i) || text.match(/["']?timeout["']?\s*:\s*(\d+)/i);
  return parsedTimeout(timeoutMatch);
}

function readTimeoutMsField(text: string): number {
  return parsedTimeout(text.match(/["']?timeoutMs["']?\s*:\s*(\d+)/i));
}

function readFlagTimeout(text: string): number {
  return parsedTimeout(text.match(/^--(?:timeout|timeoutMs)=(\d+)$/i));
}

function parsedTimeout(match: RegExpMatchArray | null): number {
  if (match === null || match[1] === undefined) return 0;
  const parsed = parseInt(match[1], 10);
  if (Number.isNaN(parsed)) return 0;
  return Math.min(parsed, 2_147_483_647);
}

function keywordFloor(text: string): number {
  let floor = 0;
  if (/(?:docker|docker-compose|podman)/i.test(text) && /scout/i.test(text)) {
    floor = Math.max(floor, 1800000);
  } else if (((/(?:docker|docker-compose|podman)/i.test(text) && /\b(?:build|pull|push|up|down|restart|recreate|load|save|import|export|prune)\b|Health\.Status/i.test(text)) || /recreate-ecosystem/i.test(text))) {
    floor = Math.max(floor, 600000);
  }
  if (/backup-conversations\.ts/i.test(text)) floor = Math.max(floor, 1500000);
  if (/(?:playwright|cypress|\be2e\b)/i.test(text)) floor = Math.max(floor, 600000);
  if (/(?:coverage|--coverage)/i.test(text)) floor = Math.max(floor, 600000);
  if (/(?:typecheck|tsc|lint|check|build|test|vitest|jest)/i.test(text)) floor = Math.max(floor, 600000);
  return floor;
}

function timeoutFloorForJsonFile(filePath: string, baseCwd: string): number {
  if (!filePath.endsWith('.json') || hasUnsafeWin32PathSyntax(filePath)) return 0;
  if (process.platform === 'win32' && ((filePath.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(filePath)) || filePath === '~' || filePath.startsWith('~/'))) {
    return 0;
  }
  const hostFile = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(filePath)
    ? convertToWindowsPath(filePath)
    : filePath;
  const resolved = path.resolve(baseCwd, hostFile);
  if (hasUnsafeWin32PathSyntax(resolved)) return 0;
  const fileContent = readSmallNoFollowFile(resolved, 512 * 1024);
  if (fileContent === null) return 0;
  return Math.max(readTimeoutMsField(fileContent), keywordFloor(fileContent));
}
