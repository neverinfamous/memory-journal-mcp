// @ts-nocheck
import type { ExecutionContext } from './types.js';

const NATIVE_GIT_STATUS_EXACT_FLAGS: ReadonlySet<string> = new Set([
  '-s', '--short', '-b', '--branch', '--show-stash', '--porcelain',
  '-z', '--ignored', '-v', '--verbose', '--ahead-behind', '--no-ahead-behind',
  '--renames', '--no-renames', '-u', '--untracked-files',
  '--ignore-submodules', '--find-renames', '--column', '--no-column',
]);

const NATIVE_GIT_STATUS_PREFIXES: readonly string[] = [
  '--porcelain=', '--ignored=', '--untracked-files=', '--ignore-submodules=',
  '--find-renames=', '--column=',
];

function hasNativeOnlyStatusFlag(arg: string): boolean {
  if (NATIVE_GIT_STATUS_EXACT_FLAGS.has(arg)) return true;
  if (NATIVE_GIT_STATUS_PREFIXES.some(prefix => arg.startsWith(prefix))) return true;
  if (!arg.startsWith('--') && arg.length > 1) {
    if (arg.startsWith('-u')) return true;
    const body = arg.slice(1);
    return body.includes('s') || body.includes('z') || body.includes('b') || body.includes('v') || body.includes('u');
  }
  return false;
}

export function rewriteGitStatus(
  ctx: ExecutionContext,
  args: readonly string[],
  subcmdIdx: number,
  scriptToInvoke: string,
  targetCwd: string,
  explicitCwd: string | undefined,
  cwdDiffers: (targetCwd: string, explicitCwd: string | undefined) => boolean,
  syncGitCommandPayload: (ctx: ExecutionContext) => void,
): boolean {
  const startIdx = subcmdIdx !== -1 ? subcmdIdx + 1 : 0;
  const pathspecs: string[] = [];
  let afterDoubleDash = false;
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (hasNativeOnlyStatusFlag(arg)) return false;
      continue;
    }
    pathspecs.push(arg);
  }
  if (pathspecs.length > 1) return false;
  if (process.platform === 'win32') ctx.payload.target = 'windows';
  ctx.cmdBasename = 'bun';
  ctx.args = [scriptToInvoke, '--uncommitted', '--stats'];
  if (cwdDiffers(targetCwd, explicitCwd)) ctx.args.push('--cwd', targetCwd);
  if (pathspecs[0] !== undefined) ctx.args.push('--path', pathspecs[0]);
  syncGitCommandPayload(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Transparently rewriting 'git status' to '${scriptToInvoke} --uncommitted --stats'... (Frictionless Recovery)`);
  return true;
}
