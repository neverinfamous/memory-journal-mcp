// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCommitUseSourceEnabled } from '../commit-script-resolver.js';
import { AUTONOMOUS_HEALING_MSG, findEcosystemScript, resolveFreshCompiledCommitBundle, safeLstatSync } from '../utils.js';
import { convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { resolveCaseAwareEnvValue, tryRealpath } from './git-add-broad-scan.js';
import { parseGitCommitArgs, readCommitMessage } from './git-commit-args.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn, sanitizeBannerToken } from '../ansi.js';

export { readCommitMessage };

const COMMIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_ANCESTOR_WALK_DEPTH = 12;

function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = safeLstatSync(filePath);
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

function isNonSymlinkDir(dirPath: string): boolean {
  const st = safeLstatSync(dirPath);
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function isSameResolvedPath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

const BUNDLED_COMMIT_FALLBACKS: readonly string[] = [
  path.resolve(COMMIT_DIR, '../../commit.ts'),
  path.resolve(COMMIT_DIR, '../../scripts/commit.ts'),
  path.resolve(COMMIT_DIR, '../../commit/commit.ts'),
  path.resolve(COMMIT_DIR, '../../commit/commit.js'),
  path.resolve(COMMIT_DIR, '../commit/commit.js'),
];
const SIBLING_COMMIT_ROOTS: readonly string[] = path.basename(COMMIT_DIR) === 'dist'
  ? [path.resolve(COMMIT_DIR, '../..')]
  : [
      path.resolve(COMMIT_DIR, '../../..'),
      path.resolve(COMMIT_DIR, '../..'),
    ];
let cachedFallbackCommitScript: { useSource: boolean; value: string | null; expiresAt: number } | undefined;
const COMMIT_SCRIPT_CACHE = new Map<string, { value: string | null; expiresAt: number }>();
const COMMIT_SCRIPT_TTL_MS = 2000;
const COMMIT_SCRIPT_CACHE_MAX = 64;

function findAncestorRepoCommitScript(startDir: string): string | null {
  if (startDir.length === 0 || startDir.includes('\0') || hasUnsafeWin32PathSyntax(startDir)) return null;
  let current = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth++) {
    const scriptsDir = path.join(current, 'scripts');
    const candidate = path.join(scriptsDir, 'commit.ts');
    if (isNonSymlinkDir(scriptsDir) && isRegularNonSymlinkFile(candidate)) return candidate;
    if (safeLstatSync(path.join(current, '.git')) !== undefined) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

const COMMIT_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function normalizeHostSearchDir(dir: string): string {
  return process.platform === 'win32' && COMMIT_MNT_PATH_RE.test(dir)
    ? convertToWindowsPath(dir)
    : dir;
}

function scanSiblingCommitScripts(): string | null {
  const useSource = isCommitUseSourceEnabled();
  for (const parentRoot of SIBLING_COMMIT_ROOTS) {
    const commitRoot = path.join(parentRoot, 'commit');
    if (isNonSymlinkDir(commitRoot)) {
      const distDir = path.join(commitRoot, 'dist');
      const binDir = path.join(commitRoot, 'bin');
      const distCommit = path.join(distDir, 'commit.js');
      const binCommit = path.join(binDir, 'commit.ts');
      const ordered = useSource
        ? [{ dir: binDir, file: binCommit }, { dir: distDir, file: distCommit }]
        : [{ dir: distDir, file: distCommit }, { dir: binDir, file: binCommit }];
      for (const cand of ordered) {
        if (isNonSymlinkDir(cand.dir) && isRegularNonSymlinkFile(cand.file)) return cand.file;
      }
    }
    try {
      for (const entry of fs.readdirSync(parentRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const agentsDir = path.join(parentRoot, entry.name, '.agents');
        const scriptsDir = path.join(agentsDir, 'scripts');
        const siblingCommit = path.join(scriptsDir, 'commit.ts');
        if (isNonSymlinkDir(agentsDir) && isNonSymlinkDir(scriptsDir) && isRegularNonSymlinkFile(siblingCommit)) return siblingCommit;
      }
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`⚠️ Git commit sibling search warning (${sanitizeBannerToken(parentRoot)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
    }
  }
  return null;
}

function resolveFallbackCommitScript(): string | null {
  const bypass = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const useSource = isCommitUseSourceEnabled();
  const now = Date.now();
  if (!bypass && cachedFallbackCommitScript !== undefined && cachedFallbackCommitScript.useSource === useSource && now < cachedFallbackCommitScript.expiresAt) {
    return cachedFallbackCommitScript.value;
  }
  let resolvedFallback: string | null = null;
  for (const candidate of BUNDLED_COMMIT_FALLBACKS) {
    if (isRegularNonSymlinkFile(candidate)) { resolvedFallback = candidate; break; }
  }
  resolvedFallback ??= scanSiblingCommitScripts();
  if (!bypass) cachedFallbackCommitScript = { useSource, value: resolvedFallback, expiresAt: now + 2000 };
  return resolvedFallback;
}

function isWslInternalOnWin32(dir: string): boolean {
  return process.platform === 'win32'
    && ((dir.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(dir)) || dir === '~' || dir.startsWith('~/'));
}

// [BOUNDARY]: Local, env, bundled, and sibling commit.ts/commit.js candidates must pass non-symlink lstat checks before spawning with bypassInterceptors=true.
function resolveCommitScriptUncached(targetCwd: string, rawCwd: string, spawnCwd: string, extraSearchDir?: string): string | null {
  const hostTarget = normalizeHostSearchDir(targetCwd);
  const hostRaw = normalizeHostSearchDir(rawCwd);
  const hostSpawn = normalizeHostSearchDir(spawnCwd);
  const hostExtra = extraSearchDir !== undefined ? normalizeHostSearchDir(extraSearchDir) : undefined;
  const localAgentsDir = path.join(hostTarget, '.agents');
  const localAgentsScriptsDir = path.join(localAgentsDir, 'scripts');
  const localAgentPath = path.join(localAgentsScriptsDir, 'commit.ts');
  const localScriptsDir = path.join(hostTarget, 'scripts');
  const localScriptsPath = path.join(localScriptsDir, 'commit.ts');
  const hostTargetSafe = !isWslInternalOnWin32(hostTarget) && !hasUnsafeWin32PathSyntax(hostTarget);
  const sameAsSpawnCwd = isSameResolvedPath(hostTarget, hostSpawn);
  const hostHasAgents = hostTargetSafe && isNonSymlinkDir(localAgentsDir);
  if (hostHasAgents && isNonSymlinkDir(localAgentsScriptsDir) && isRegularNonSymlinkFile(localAgentPath)) {
    return sameAsSpawnCwd ? './.agents/scripts/commit.ts' : localAgentPath;
  }
  if (hostTargetSafe && isNonSymlinkDir(localScriptsDir) && isRegularNonSymlinkFile(localScriptsPath)) {
    return sameAsSpawnCwd ? './scripts/commit.ts' : localScriptsPath;
  }
  const searchDirs: string[] = [];
  const seenDirs = new Set<string>();
  const rawSearchDirs = hostExtra !== undefined ? [hostTarget, hostRaw, hostSpawn, hostExtra] : [hostTarget, hostRaw, hostSpawn];
  for (const dir of rawSearchDirs) {
    if (dir.length === 0 || dir.includes('\0') || isWslInternalOnWin32(dir) || hasUnsafeWin32PathSyntax(dir)) continue;
    const norm = path.resolve(dir);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      searchDirs.push(norm);
    }
  }
  const hostTargetNorm = path.resolve(hostTarget);
  const hostTargetKey = process.platform === 'win32' ? hostTargetNorm.toLowerCase() : hostTargetNorm;
  for (const dir of searchDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (key === hostTargetKey) {
      if (safeLstatSync(path.join(dir, '.git')) !== undefined) continue;
      const parent = path.dirname(dir);
      if (parent === dir) continue;
      const found = (hostHasAgents ? null : findEcosystemScript(parent, 'commit.ts')) || findAncestorRepoCommitScript(parent);
      if (found) return found;
      continue;
    }
    const found = findEcosystemScript(dir, 'commit.ts') || findAncestorRepoCommitScript(dir);
    if (found) return found;
  }
  const envCommit = process.env['AGENT_EXEC_COMMIT_SCRIPT']?.trim();
  if (envCommit !== undefined && envCommit.length > 0 && (envCommit.endsWith('.ts') || envCommit.endsWith('.js')) && !hasUnsafeWin32PathSyntax(envCommit) && isRegularNonSymlinkFile(envCommit)) {
    return envCommit;
  }
  return resolveFallbackCommitScript();
}

function resolveCommitScript(targetCwd: string, rawCwd: string, spawnCwd: string, extraSearchDir?: string): string | null {
  const bypass = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  if (bypass) return resolveCommitScriptUncached(targetCwd, rawCwd, spawnCwd, extraSearchDir);
  const envCommit = process.env['AGENT_EXEC_COMMIT_SCRIPT']?.trim() ?? '';
  const useSource = isCommitUseSourceEnabled();
  const key = `${targetCwd}\0${rawCwd}\0${spawnCwd}\0${extraSearchDir ?? ''}\0${envCommit}\0${useSource ? '1' : '0'}`;
  const cacheKey = process.platform === 'win32' ? key.toLowerCase() : key;
  const now = Date.now();
  const cached = COMMIT_SCRIPT_CACHE.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) return cached.value;
  const value = resolveCommitScriptUncached(targetCwd, rawCwd, spawnCwd, extraSearchDir);
  if (COMMIT_SCRIPT_CACHE.size >= COMMIT_SCRIPT_CACHE_MAX) COMMIT_SCRIPT_CACHE.clear();
  COMMIT_SCRIPT_CACHE.set(cacheKey, { value, expiresAt: now + COMMIT_SCRIPT_TTL_MS });
  return value;
}

function isPosixStylePath(p: string): boolean {
  return p.startsWith('/') || p === '~' || p.startsWith('~/');
}

function resolvePrefixPath(baseDir: string, rawVal: string, isWsl2: boolean): string {
  if (isWsl2) {
    if (rawVal === '~' || rawVal.startsWith('~/')) return rawVal;
    if (path.win32.isAbsolute(rawVal)) return path.posix.resolve(convertToWslPath(rawVal));
    if (rawVal.startsWith('/')) return path.posix.resolve(rawVal);
    const posixVal = rawVal.replace(/\\/g, '/');
    if (baseDir === '~' || baseDir.startsWith('~/')) {
      const joined = path.posix.join(baseDir, posixVal);
      if (joined === '~' || joined.startsWith('~/')) return joined;
      return joined === '.' ? '~/..' : `~/../${joined}`;
    }
    if (baseDir.startsWith('/')) return path.posix.resolve(baseDir, posixVal);
    const posixBase = path.win32.isAbsolute(baseDir) ? convertToWslPath(baseDir) : convertToWslPath(path.resolve(baseDir));
    return path.posix.resolve(posixBase, posixVal);
  }
  return path.resolve(baseDir, rawVal);
}

function isRelativeSelfOrDescendant(rel: string, sep: string): boolean {
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`));
}

function isPathInsideDir(childDir: string, parentDir: string, isWsl2: boolean): boolean {
  if (isWsl2 && (isPosixStylePath(childDir) || isPosixStylePath(parentDir))) {
    const normChildWsl = path.win32.isAbsolute(childDir) ? convertToWslPath(childDir) : childDir;
    const normParentWsl = path.win32.isAbsolute(parentDir) ? convertToWslPath(parentDir) : parentDir;
    if (normChildWsl.startsWith('/') && normParentWsl.startsWith('/')) {
      const rel = path.posix.relative(path.posix.resolve(normParentWsl), path.posix.resolve(normChildWsl));
      return isRelativeSelfOrDescendant(rel, '/') && !path.posix.isAbsolute(rel);
    }
    if ((normChildWsl === '~' || normChildWsl.startsWith('~/')) && (normParentWsl === '~' || normParentWsl.startsWith('~/'))) {
      const rel = path.posix.relative(path.posix.normalize(normParentWsl), path.posix.normalize(normChildWsl));
      return isRelativeSelfOrDescendant(rel, '/') && !path.posix.isAbsolute(rel);
    }
    return false;
  }
  const isUnderHost = (parent: string, child: string): boolean => {
    const foldedParent = process.platform === 'win32' ? parent.toLowerCase() : parent;
    const foldedChild = process.platform === 'win32' ? child.toLowerCase() : child;
    const rel = path.relative(foldedParent, foldedChild);
    return isRelativeSelfOrDescendant(rel, path.sep) && !path.isAbsolute(rel);
  };
  const normParent = path.resolve(parentDir);
  const normChild = path.resolve(childDir);
  if (isUnderHost(normParent, normChild)) return true;
  if (hasUnsafeWin32PathSyntax(normParent) || hasUnsafeWin32PathSyntax(normChild)) return false;
  const realParent = tryRealpath(normParent);
  const realChild = tryRealpath(normChild);
  return realParent !== null && realChild !== null && isUnderHost(realParent, realChild);
}

export function resolveCommitRunnerBasename(entryScript: string, target: string | undefined): string {
  const norm = entryScript.replace(/\\/g, '/').toLowerCase();
  if (norm.endsWith('/dist/vendor/commit/commit.js')) {
    return process.platform === 'win32' && target !== 'wsl2' ? 'node.exe' : 'node';
  }
  // [INTENT]: Standalone `commit/dist/commit.js` runs under Node on host targets to use its in-process SQLite bridge.
  if (norm.endsWith('/dist/commit.js') && target !== 'wsl2') {
    return process.platform === 'win32' ? 'node.exe' : 'node';
  }
  return 'bun';
}

function applyCommitWrapper(
  ctx: ExecutionContext,
  script: string,
  message: string,
  targetCwd: string,
  explicitCwd: string | undefined,
  pathspecs: readonly string[],
  spawnCwd: string,
  ignoredFlags: { hasAll: boolean; hasMessageFile: boolean; droppedFlags: readonly string[] },
): void {
  const compiledCommit = ctx.payload.target !== 'wsl2' ? resolveFreshCompiledCommitBundle(script, targetCwd) : null;
  const rawEntryScript = compiledCommit ?? script;
  const entryScript =
    ctx.payload.target === 'wsl2' && path.win32.isAbsolute(rawEntryScript)
      ? convertToWslPath(rawEntryScript)
      : rawEntryScript;
  ctx.cmdBasename = resolveCommitRunnerBasename(entryScript, ctx.payload.target);
  const msgArgs = message.startsWith('-') ? [`--msg=${message}`] : ['--msg', message];
  const addArgs: string[] = [];
  for (const p of pathspecs) {
    if (p.startsWith('-')) addArgs.push(`--add=${p}`);
    else addArgs.push('--add', p);
  }
  ctx.args = [entryScript, ...msgArgs, '--impact', '0.5', '--confidence', '0.5', '--validation', 'none', '--no-history', ...addArgs];
  ctx.payload.bypassInterceptors = true;
  const minTimeout = ctx.payload.target === 'wsl2' ? 90000 : 240000;
  if (ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || ctx.payload.timeoutMs < minTimeout)) {
    ctx.payload.timeoutMs = minTimeout;
  }
  const isWslTarget = ctx.payload.target === 'wsl2';
  const isWslTildeCwd = isWslTarget && (targetCwd === '~' || targetCwd.startsWith('~/'));
  if (!isWslTildeCwd && (explicitCwd !== undefined || !isSameResolvedPath(targetCwd, spawnCwd) || !isSameResolvedPath(targetCwd, process.cwd()))) {
    const forwardedCwd = isWslTarget && path.win32.isAbsolute(targetCwd) ? convertToWslPath(targetCwd) : targetCwd;
    ctx.args.push('--cwd', forwardedCwd);
  }
  if ('command' in ctx.payload) {
    ctx.payload.command = ctx.cmdBasename;
    ctx.payload.args = ctx.args;
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git commit' is intercepted for safety.${ANSI_RESET}`);
  if (ignoredFlags.hasAll) {
    console.error(`${ANSI_WARN}   ⚠️ AUTONOMOUS HEALING: '-a/--all' is not forwarded by commit.ts; pass explicit '--add <path>' flags if modified files need staging.${ANSI_RESET}`);
  }
  if (ignoredFlags.hasMessageFile) {
    console.error(`${ANSI_WARN}   ⚠️ AUTONOMOUS HEALING: '-F/--file' is not forwarded when rewriting with '-m'; pass '--history-file <path>' or inline '--msg' directly to commit.ts.${ANSI_RESET}`);
  }
  if (ignoredFlags.droppedFlags.length > 0) {
    console.error(`${ANSI_WARN}   ⚠️ AUTONOMOUS HEALING: ${ignoredFlags.droppedFlags.map(sanitizeBannerToken).join(', ')} not forwarded by commit.ts; the commit will not honor them.${ANSI_RESET}`);
  }
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Transparently rewriting to '${sanitizeBannerToken(script)}' with default scores... (Frictionless Recovery)${ANSI_RESET}`);
}

/**
 * [INTENT]: Enforces non-interactive `git commit` safety and transparently rewrites `-m` commits to `commit.ts`.
 * [BOUNDARY]: Exits `1` on `-p`/`-i` before checking `isDryRun`; skips `isDryRun` (`--dry-run`, `--short`, `--porcelain`, `--long`); exits `1` on `--amend`/`--pathspec-from-file` when `commitScript !== null`, or on missing `-m` (except non-interactive `-F`/`--no-edit`/`-C`/`--reuse-message`/plain `--fixup` without `commitScript`).
 * [SIDE-EFFECT]: Mutates `ctx.payload.cwd`, `ctx.envOverrides` (`GIT_DIR`/`GIT_WORK_TREE`), and delegates wrapper/timeout overrides via `applyCommitWrapper`.
 */
export function rewriteGitCommit(
  ctx: ExecutionContext,
  args: string[],
  targetCwd: string,
  rawCwd: string,
  explicitCwd: string | undefined,
): void {
  const spawnCwd = ctx.payload.cwd || ctx.cwd || process.cwd();
  const parsed = parseGitCommitArgs(args);
  if (parsed.hasInteractiveOrPatch) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git commit -p'/'-i' (interactive patch commit) will hang indefinitely.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Because 'agent-exec.ts' is non-interactive, interactive commit flags are blocked.`);
    exitBlockedInterceptor(1);
  }
  if (parsed.isDryRun) return;
  const isWsl2 = ctx.payload.target === 'wsl2';
  const rawWorkTree = parsed.workTree !== undefined && parsed.workTreeFromEnvConfig === true
    ? resolveCaseAwareEnvValue(ctx.payload.env, parsed.workTree)
    : parsed.workTree;
  const effectiveWorkTree = rawWorkTree !== undefined && rawWorkTree.length > 0
    ? resolvePrefixPath(targetCwd, rawWorkTree, isWsl2)
    : undefined;
  const targetInsideWorkTree =
    effectiveWorkTree !== undefined && isPathInsideDir(targetCwd, effectiveWorkTree, isWsl2);
  const switchedToWorkTree = effectiveWorkTree !== undefined && !targetInsideWorkTree;
  const effectiveTargetCwd = switchedToWorkTree ? effectiveWorkTree : targetCwd;
  const effectiveExplicitCwd = switchedToWorkTree ? effectiveWorkTree : explicitCwd;
  const nextSpawnCwd = switchedToWorkTree ? effectiveTargetCwd : spawnCwd;
  const commitScript = resolveCommitScript(effectiveTargetCwd, rawCwd, nextSpawnCwd, effectiveWorkTree);
  if (parsed.hasAmend && commitScript !== null) {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'git commit --amend' is forbidden when using the commit.ts wrapper because it breaks the Memory Journal tracking.${ANSI_RESET}`);
    logWarn(`   Use '${resolveCommitRunnerBasename(commitScript, ctx.payload.target)} ${sanitizeBannerToken(commitScript)} --amend --impact <0.0-1.0>' instead so trailers, test receipts, and Memory Journal SHAs stay synchronized.`);
    exitBlockedInterceptor(1);
  }
  if (parsed.hasPathspecFromFile && commitScript !== null) {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'git commit --pathspec-from-file' is not supported by the commit.ts wrapper because reading pathspecs externally can omit or mis-stage files.${ANSI_RESET}`);
    logWarn(`   Use '${sanitizeBannerToken(commitScript)}' with explicit '--add <path>' flags instead.`);
    exitBlockedInterceptor(1);
  }
  if (parsed.message !== undefined && commitScript !== null) {
    if (parsed.gitDir !== undefined) ctx.envOverrides['GIT_DIR'] = resolvePrefixPath(targetCwd, parsed.gitDir, isWsl2);
    if (effectiveWorkTree !== undefined) ctx.envOverrides['GIT_WORK_TREE'] = effectiveWorkTree;
    if (switchedToWorkTree) ctx.payload.cwd = effectiveTargetCwd;
    applyCommitWrapper(
      ctx,
      commitScript,
      parsed.message,
      effectiveTargetCwd,
      effectiveExplicitCwd,
      parsed.pathspecs,
      nextSpawnCwd,
      { hasAll: parsed.hasAll, hasMessageFile: parsed.hasMessageFile, droppedFlags: parsed.unforwardedFlags }
    );
    return;
  }
  if (commitScript === null && (parsed.message !== undefined || parsed.hasMessageFile || parsed.hasNonInteractiveMsgSource)) return;
  if (commitScript !== null) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git commit' is strictly forbidden via the shell.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   You must use the designated wrapper instead: ${resolveCommitRunnerBasename(commitScript, ctx.payload.target)} ${sanitizeBannerToken(commitScript)}`);
    exitBlockedInterceptor(1);
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git commit' without '-m' will open an interactive editor and hang.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
  logWarn(`   Because 'agent-exec.ts' is non-interactive, you MUST provide '-m' or '--message'.`);
  exitBlockedInterceptor(1);
}
