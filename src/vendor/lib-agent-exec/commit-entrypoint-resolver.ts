// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isContainedInRealRoot,
  isNonSymlinkDir,
  isRegularNonSymlinkFile,
  tryRealpathNative,
} from './commit-bundle-freshness.js';
import { classifyJsInlineShortFlag } from './argv/shell-cli-parsers.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

export function isCommitUseSourceEnabled(payloadEnv?: Record<string, string | undefined>): boolean {
  const raw = payloadEnv?.['COMMIT_USE_SOURCE'] ?? process.env['COMMIT_USE_SOURCE'];
  return raw !== undefined && raw.trim().length > 0 && raw.trim() !== '0';
}

let cachedCanonicalAgentExecPaths: ReadonlySet<string> | undefined;

function getCanonicalAgentExecPaths(): ReadonlySet<string> {
  if (cachedCanonicalAgentExecPaths !== undefined) return cachedCanonicalAgentExecPaths;
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(baseDir, '..', 'bin', 'agent-exec.ts'),
    path.resolve(baseDir, 'agent-exec.ts'),
    path.resolve(baseDir, 'agent-exec.js'),
    path.resolve(baseDir, '..', 'dist', 'agent-exec.js'),
  ];
  const resolved = new Set<string>();
  const isWin = process.platform === 'win32';
  for (const candidate of candidates) {
    if (!isRegularNonSymlinkFile(candidate)) continue;
    const rp = tryRealpathNative(candidate);
    if (rp !== null) resolved.add(isWin ? rp.toLowerCase() : rp);
  }
  cachedCanonicalAgentExecPaths = resolved;
  return resolved;
}

// [BOUNDARY]: Rejects symlinked or Win32-unsafe paths and matches realpathSync.native (lowercased on win32) against cached canonical agent-exec entrypoints.
export function isCanonicalAgentExecPath(arg: string, cwd: string): boolean {
  if (arg.includes('\0') || cwd.includes('\0') || hasUnsafeWin32PathSyntax(arg) || hasUnsafeWin32PathSyntax(cwd)) {
    return false;
  }
  const resolved = path.resolve(cwd, arg);
  if (hasUnsafeWin32PathSyntax(resolved)) return false;
  if (!isRegularNonSymlinkFile(resolved)) return false;
  const rp = tryRealpathNative(resolved);
  return rp !== null && getCanonicalAgentExecPaths().has(process.platform === 'win32' ? rp.toLowerCase() : rp);
}

export const STANDALONE_COMMIT_DIST_RE = /(?:^|[/\\])dist[/\\]commit\.js$/i;
const BUN_PRE_ENTRY_VALUE_FLAGS = new Set([
  '-c', '--config', '--cwd', '--env-file', '--preload', '-r', '--conditions',
  '--tsconfig-override', '-d', '--define', '-L', '--loader', '--port', '--shell',
  '--elide-lines', '--console-depth', '--main-fields', '--extension-order',
  '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source',
  '--user-agent',
]);

function isBunEvalFlag(tok: string): boolean {
  return tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print'
    || tok.startsWith('--eval=') || tok.startsWith('--print=')
    || classifyJsInlineShortFlag('bun', tok) !== null;
}

function findBunEntrypointIndex(args: readonly string[], startIdx: number): { idx: number; cwdOverride: string | undefined } | null {
  let cwdOverride: string | undefined;
  for (let i = startIdx; i < args.length; i++) {
    const tok = args[i];
    if (tok === undefined || tok === '--') return null;
    if (isBunEvalFlag(tok)) return null;
    if (tok === '--cwd' && i + 1 < args.length) {
      const nextVal = args[i + 1];
      if (nextVal === undefined || nextVal.trim().length === 0) return null;
      cwdOverride = nextVal;
      i++;
      continue;
    }
    if (tok.startsWith('--cwd=')) {
      const val = tok.slice('--cwd='.length);
      if (val.trim().length === 0) return null;
      cwdOverride = val;
      continue;
    }
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && BUN_PRE_ENTRY_VALUE_FLAGS.has(tok)) i++;
      continue;
    }
    return { idx: i, cwdOverride };
  }
  return null;
}

/**
 * [INTENT]: Routes `bun .../commit/dist/commit.js` to sibling `bin/commit.ts` whenever
 * `COMMIT_USE_SOURCE` is set (non-empty trimmed, not `'0'`) or `dist/commit.js` is not yet built.
 * [INVARIANT]: Inspects only the first positional entrypoint token (or the token immediately
 * after `bun run`), skips eval invocations (`-e`/`--eval`/`-p`/`--print`), returns early when
 * `target === 'wsl2'` (avoiding host Win32 path rewrites/probes), and honors `--cwd`
 * overrides so non-entrypoint arguments such as `bun build --outfile dist/commit.js` are never rewritten.
 */
export function normalizeStandaloneCommitEntrypointArgs(
  args: string[],
  projectDir: string,
  payloadEnv?: Record<string, string | undefined>,
  target?: string,
): void {
  if (target === 'wsl2') return;
  let found = findBunEntrypointIndex(args, 0);
  if (found === null) return;
  let effectiveDir = projectDir;
  if (found.cwdOverride !== undefined && found.cwdOverride.length > 0) {
    if (found.cwdOverride.includes('\0') || hasUnsafeWin32PathSyntax(found.cwdOverride)) return;
    effectiveDir = path.isAbsolute(found.cwdOverride) ? found.cwdOverride : path.resolve(projectDir, found.cwdOverride);
  }
  if (args[found.idx] === 'run') {
    found = findBunEntrypointIndex(args, found.idx + 1);
    if (found === null) return;
    if (found.cwdOverride !== undefined && found.cwdOverride.length > 0) {
      if (found.cwdOverride.includes('\0') || hasUnsafeWin32PathSyntax(found.cwdOverride)) return;
      effectiveDir = path.isAbsolute(found.cwdOverride) ? found.cwdOverride : path.resolve(effectiveDir, found.cwdOverride);
    }
  }
  const entryIdx = found.idx;
  const tok = args[entryIdx];
  if (tok === undefined || !STANDALONE_COMMIT_DIST_RE.test(tok)) return;
  if (tok.includes('\0') || hasUnsafeWin32PathSyntax(tok) || effectiveDir.includes('\0') || hasUnsafeWin32PathSyntax(effectiveDir)) return;
  const useSource = isCommitUseSourceEnabled(payloadEnv);
  const absDist = path.isAbsolute(tok) ? path.resolve(tok) : path.resolve(effectiveDir, tok);
  if (!useSource && isRegularNonSymlinkFile(absDist)) return;
  const repoRoot = path.resolve(path.dirname(absDist), '..');
  const binDir = path.join(repoRoot, 'bin');
  const binCommit = path.join(binDir, 'commit.ts');
  if (isNonSymlinkDir(repoRoot) && isNonSymlinkDir(binDir) && isRegularNonSymlinkFile(binCommit)) {
    const realRepo = tryRealpathNative(repoRoot);
    if (realRepo !== null && isContainedInRealRoot(binCommit, realRepo)) {
      args[entryIdx] = binCommit;
    }
  }
}
