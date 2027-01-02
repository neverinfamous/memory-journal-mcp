// @ts-nocheck
/** [INTENT]: Bun → Node runtime swap for standalone `commit/dist/commit.js` invocations (in-process SQLite bridge). */
import path from 'node:path';
import { isContainedInRealRoot, isNonSymlinkDir, isRegularNonSymlinkFile, tryRealpathNative } from './commit-bundle-freshness.js';
import { STANDALONE_COMMIT_DIST_RE, isCommitUseSourceEnabled } from './commit-entrypoint-resolver.js';
import type { ExecutionContext } from './interceptors/types.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

const BUN_RUNNER_BASENAMES: ReadonlySet<string> = new Set(['bun', 'bun.exe', 'bun.cmd']);
const COMMIT_MIN_TIMEOUT_MS = 240_000;

interface DirectEntryPlan {
  entryIdx: number;
  cwdOverride: string | undefined;
}

// [INVARIANT]: Accepts only `--cwd <dir>` / `--cwd=<dir>` before the first positional; any other Bun flag (or `--`) aborts the swap.
function planDirectEntry(args: readonly string[]): DirectEntryPlan | null {
  let cwdOverride: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === undefined) return null;
    if (tok === '--cwd') {
      const val = args[i + 1];
      if (val === undefined || val.trim().length === 0) return null;
      cwdOverride = val;
      i++;
      continue;
    }
    if (tok.startsWith('--cwd=')) {
      const val = tok.slice('--cwd='.length);
      if (val.trim().length === 0) return null;
      cwdOverride = val;
      continue;
    }
    if (tok.startsWith('-')) return null;
    return { entryIdx: i, cwdOverride };
  }
  return null;
}

function isUnsafeToken(tok: string): boolean {
  return tok.includes('\0') || hasUnsafeWin32PathSyntax(tok);
}

/**
 * [INTENT]: Run `bun <repo>/dist/commit.js ...` under Node so the bundle's in-process SQLite bridge
 * (audit-trust + journal entry) replaces two Node subprocess startups per `--journal` commit.
 * [BOUNDARY]: Skips WSL2 targets, `COMMIT_USE_SOURCE` (source fallback stays on Bun), `bun run`/eval forms,
 * unknown pre-entry Bun flags, symlinked bundles, and bundles lacking a sibling `bin/commit.ts` inside the same realpath root.
 * [SIDE-EFFECT]: Mutates ctx command/args/cwd, sets `bypassInterceptors`, and raises timeoutMs to the commit floor.
 */
export function trySwapCommitBundleToNode(ctx: ExecutionContext, cmdLower: string, baseProjectDir: string): boolean {
  if (!BUN_RUNNER_BASENAMES.has(cmdLower) || ctx.payload.target === 'wsl2') return false;
  if (isCommitUseSourceEnabled(ctx.payload.env)) return false;
  const args = ctx.args;
  const plan = planDirectEntry(args);
  if (plan === null) return false;
  const tok = args[plan.entryIdx];
  if (tok === undefined || !STANDALONE_COMMIT_DIST_RE.test(tok) || isUnsafeToken(tok) || isUnsafeToken(baseProjectDir)) return false;
  let spawnDir = baseProjectDir;
  if (plan.cwdOverride !== undefined) {
    if (isUnsafeToken(plan.cwdOverride)) return false;
    spawnDir = path.resolve(baseProjectDir, plan.cwdOverride);
    if (hasUnsafeWin32PathSyntax(spawnDir) || !isNonSymlinkDir(spawnDir)) return false;
  }
  const absDist = path.resolve(spawnDir, tok);
  if (hasUnsafeWin32PathSyntax(absDist) || !isRegularNonSymlinkFile(absDist)) return false;
  const repoRoot = path.dirname(path.dirname(absDist));
  const binDir = path.join(repoRoot, 'bin');
  const binCommit = path.join(binDir, 'commit.ts');
  if (!isNonSymlinkDir(path.dirname(absDist)) || !isNonSymlinkDir(binDir) || !isRegularNonSymlinkFile(binCommit)) return false;
  const realRoot = tryRealpathNative(repoRoot);
  if (realRoot === null || !isContainedInRealRoot(absDist, realRoot) || !isContainedInRealRoot(binCommit, realRoot)) return false;

  const nodeCmd = process.platform === 'win32' ? 'node.exe' : 'node';
  args.splice(0, args.length, absDist, ...args.slice(plan.entryIdx + 1));
  ctx.args = args;
  ctx.cmdBasename = nodeCmd;
  if (plan.cwdOverride !== undefined) {
    ctx.payload.cwd = spawnDir;
    ctx.cwd = spawnDir;
  }
  if ('command' in ctx.payload) {
    ctx.payload.command = nodeCmd;
    ctx.payload.args = args;
  }
  ctx.payload.bypassInterceptors = true;
  if (ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || ctx.payload.timeoutMs < COMMIT_MIN_TIMEOUT_MS)) {
    ctx.payload.timeoutMs = COMMIT_MIN_TIMEOUT_MS;
  }
  return true;
}
