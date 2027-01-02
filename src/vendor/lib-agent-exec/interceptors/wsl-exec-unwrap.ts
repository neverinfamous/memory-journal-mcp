// @ts-nocheck
import path from 'node:path';
import { WSL_SESSION_VALUE_FLAG_SET } from '../argv/tool-specs.js';
import { isWrapperOrPmCommand, unwrapShellWrapperChain } from './repl-tui-constants.js';
import { resolveInlineCommand } from './system-command-context.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

function resolveWslCdDir(rawDir: string, ctx: ExecutionContext): string {
  if (rawDir.startsWith('/') || rawDir.startsWith('~') || /^[a-zA-Z]:[/\\]/.test(rawDir)) return rawDir;
  const base = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? ctx.payload.cwd
    : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : process.cwd());
  if (base === '~' || base.startsWith('~/')) return path.posix.join(base, rawDir);
  if (base.startsWith('/')) return path.posix.resolve(base, rawDir);
  return path.resolve(base, rawDir);
}

export interface WslExecPrefixInfo {
  execIdx: number;
  cdDir: string | undefined;
  hasPrefixOverride: boolean;
}

/**
 * [INTENT]: Parse leading WSL CLI flags prior to `-e` / `--exec`.
 * Any non-`--cd` prefix flag (including boolean distro/mode flags like `--system` or `--debug-shell`)
 * sets `hasPrefixOverride = true` so unwrapping never silently drops explicit WSL execution modifiers.
 */
export function inspectWslExecPrefix(args: readonly string[]): WslExecPrefixInfo {
  let cdDir: string | undefined;
  let hasPrefixOverride = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const low = a.toLowerCase();
    if (low === '--') break;
    if (low === '-e' || low === '--exec') return { execIdx: i, cdDir, hasPrefixOverride };
    if (WSL_SESSION_VALUE_FLAG_SET.has(low)) {
      if (low === '--cd') cdDir = args[i + 1];
      else hasPrefixOverride = true;
      i++;
      continue;
    }
    if (low.startsWith('--cd=')) {
      cdDir = a.slice(5);
      continue;
    }
    if (low.startsWith('-')) {
      hasPrefixOverride = true;
      continue;
    }
    // [INVARIANT]: First positional token before `-e`/`--exec` starts the WSL command itself; stop scanning prefix flags.
    break;
  }
  return { execIdx: -1, cdDir, hasPrefixOverride };
}

/**
 * [INTENT]: Unwrap `wsl (-e|--exec) <cmd> [args...]` onto `ctx` while preserving explicit
 * qualified or relative POSIX paths in `ctx.payload.command` and normalizing `ctx.cmdBasename` to lowercase.
 */
export function unwrapWslExecToInnerCommand(
  ctx: ExecutionContext,
  args: readonly string[],
  preInspected?: WslExecPrefixInfo,
  preSlicedArgs?: string[],
): boolean {
  if (ctx.payload.type !== 'command') return false;
  const { execIdx, cdDir, hasPrefixOverride } = preInspected ?? inspectWslExecPrefix(args);
  if (hasPrefixOverride || execIdx === -1 || execIdx + 1 >= args.length) return false;
  const innerCmd = args[execIdx + 1];
  if (innerCmd === undefined || innerCmd.length === 0) return false;
  const normalized = innerCmd.replace(/^.*[/\\]/, '');
  if (normalized.length === 0) return false;
  if (cdDir !== undefined && cdDir.length > 0) {
    const resolvedCd = resolveWslCdDir(cdDir, ctx);
    ctx.payload.cwd = resolvedCd;
    ctx.cwd = resolvedCd;
  }
  ctx.cmdBasename = normalized.toLowerCase();
  ctx.args = preSlicedArgs ?? args.slice(execIdx + 2);
  ctx.payload.command = innerCmd;
  ctx.payload.args = ctx.args;
  return true;
}

export function isNestedInlineShellTarget(
  innerBase: string,
  innerArgs: string[],
  structuralShellSet: ReadonlySet<string>,
): boolean {
  if (structuralShellSet.has(innerBase) && resolveInlineCommand(innerArgs, innerBase).hasInlineCmd) {
    return true;
  }
  if (!isWrapperOrPmCommand(innerBase, true)) return false;
  const unwrapped = unwrapShellWrapperChain(innerBase, innerArgs, 'exec-only');
  if (unwrapped.cmdBasename.length === 0 || !unwrapped.wasUnwrapped) return false;
  return structuralShellSet.has(unwrapped.cmdBasename)
    && resolveInlineCommand(unwrapped.args, unwrapped.cmdBasename).hasInlineCmd;
}

/**
 * [INTENT]: Transparently unwrap direct `wsl (-e|--exec) <cmd> [args...]` onto `target: 'wsl2'` so
 * downstream interceptors validate the real inner command; returns `false` on direct or
 * wrapper-chained nested inline shells (e.g. `wsl -e bash -c ...`, `wsl -e env FOO=1 bash -c ...`)
 * so downstream interceptors still block them.
 */
export function tryUnwrapDirectWslExec(
  ctx: ExecutionContext,
  originalCmd: string,
  inlineFlag: string,
  args: readonly string[],
  structuralShellSet: ReadonlySet<string>,
): boolean {
  const lowerOrig = originalCmd.toLowerCase();
  if ((lowerOrig !== 'wsl' && lowerOrig !== 'wsl.exe') || (inlineFlag !== '-e' && inlineFlag !== '--exec')) {
    return false;
  }
  const prefixInfo = inspectWslExecPrefix(args);
  if (prefixInfo.hasPrefixOverride || prefixInfo.execIdx === -1 || prefixInfo.execIdx + 1 >= args.length) {
    return false;
  }
  const innerRaw = args[prefixInfo.execIdx + 1];
  if (innerRaw === undefined || innerRaw.length === 0) return false;
  const innerBase = innerRaw.replace(/^.*[/\\]/, '').toLowerCase();
  if (innerBase.length === 0) return false;
  const innerArgs = args.slice(prefixInfo.execIdx + 2);
  if (isNestedInlineShellTarget(innerBase, innerArgs, structuralShellSet)) {
    return false;
  }
  if (!unwrapWslExecToInnerCommand(ctx, args, prefixInfo, innerArgs)) {
    return false;
  }
  ctx.payload.target = 'wsl2';
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Unwrapping direct 'wsl ${inlineFlag} ${sanitizeBannerToken(innerBase)}' command onto WSL2 target for full interceptor validation... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
