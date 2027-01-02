// @ts-nocheck
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const NATIVE_GIT_STATUS_EXACT_FLAGS: ReadonlySet<string> = new Set([
  '-s', '--short', '-b', '--branch', '--show-stash', '--porcelain',
  '-z', '--ignored', '-v', '--verbose', '--ahead-behind', '--no-ahead-behind',
  '--renames', '--no-renames', '-u', '--untracked-files',
  '--ignore-submodules', '--find-renames', '--column', '--no-column',
  '--pathspec-from-file', '--pathspec-file-nul',
]);

const NATIVE_GIT_STATUS_PREFIX_FLAGS: ReadonlySet<string> = new Set([
  '--porcelain', '--ignored', '--untracked-files', '--ignore-submodules',
  '--find-renames', '--column', '--pathspec-from-file',
]);

function hasNativeOnlyStatusFlag(arg: string): boolean {
  if (NATIVE_GIT_STATUS_EXACT_FLAGS.has(arg)) return true;
  const eqIdx = arg.indexOf('=');
  if (eqIdx > 2 && NATIVE_GIT_STATUS_PREFIX_FLAGS.has(arg.slice(0, eqIdx))) return true;
  if (!arg.startsWith('--') && arg.length > 1) {
    if (arg.startsWith('-u') || arg.startsWith('-M')) return true;
    const body = arg.slice(1);
    return body.includes('s') || body.includes('z') || body.includes('b') || body.includes('v') || body.includes('u') || body.includes('M');
  }
  return false;
}

export interface ParsedGitStatusRewrite {
  rewritable: boolean;
  pathspec: string | undefined;
}

export function parseRewritableGitStatus(args: readonly string[], subcmdIdx: number): ParsedGitStatusRewrite {
  const startIdx = subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  let pathspec: string | undefined;
  let afterDoubleDash = false;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (hasNativeOnlyStatusFlag(arg)) return { rewritable: false, pathspec: undefined };
      continue;
    }
    if (pathspec !== undefined) return { rewritable: false, pathspec: undefined };
    pathspec = arg;
  }
  return { rewritable: true, pathspec };
}

/**
 * [BOUNDARY]: Rewrites only invocations with at most one pathspec and passes native-only flags through untouched.
 * [SIDE-EFFECT]: Forces `ctx.payload.target = 'windows'` on win32 and updates `ctx.cmdBasename`/`ctx.args`.
 */
export function rewriteGitStatus(
  ctx: ExecutionContext,
  args: readonly string[],
  subcmdIdx: number,
  scriptToInvoke: string,
  targetCwd: string,
  explicitCwd: string | undefined,
  cwdDiffers: (targetCwd: string, explicitCwd: string | undefined) => boolean,
  syncGitCommandPayload: (ctx: ExecutionContext) => void,
  preParsed?: ParsedGitStatusRewrite,
): boolean {
  const parsed = preParsed ?? parseRewritableGitStatus(args, subcmdIdx);
  if (!parsed.rewritable) return false;
  if (process.platform === 'win32') ctx.payload.target = 'windows';
  ctx.cmdBasename = 'bun';
  ctx.args = [scriptToInvoke, '--uncommitted', '--stats'];
  if (cwdDiffers(targetCwd, explicitCwd)) ctx.args.push('--cwd', targetCwd);
  if (parsed.pathspec !== undefined) {
    if (parsed.pathspec.startsWith('-')) ctx.args.push(`--path=${parsed.pathspec}`);
    else ctx.args.push('--path', parsed.pathspec);
  }
  syncGitCommandPayload(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git status' to '${sanitizeBannerToken(scriptToInvoke)} --uncommitted --stats'... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
