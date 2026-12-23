// @ts-nocheck
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCachedPkgScripts } from './command-env-utils.js';
import {
  isContainedInRealRoot,
  isNonSymlinkDir,
  isRegularNonSymlinkFile,
  resolveFreshCompiledCommitBundle,
  safeLstat,
  tryRealpathNative,
} from './commit-bundle-freshness.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

export { resolveFreshCompiledCommitBundle };

const AGENT_SCRIPT_REF_RE = /^(?:(?:\.[\\/])?\.agents|.*[\\/]\.agents)[\\/]scripts[\\/]([a-zA-Z0-9_.-]+\.(?:ts|js|mjs))$/;
const TSX_COMMIT_SCRIPT_RE = /^(?:pnpm(?:\s+exec)?\s+|bun(?:x)?\s+|npx\s+|node\s+\S*?)?\b(?:tsx|cli\.mjs)\s+['"]?(?:\.[\\/])?scripts[\\/]commit\.ts['"]?\s*$/i;
const MAX_PACKAGE_JSON_BYTES = 1 * 1024 * 1024;

export function isCommitUseSourceEnabled(payloadEnv?: Record<string, string | undefined>): boolean {
  const raw = payloadEnv?.['COMMIT_USE_SOURCE'] ?? process.env['COMMIT_USE_SOURCE'];
  return raw !== undefined && raw.trim().length > 0 && raw.trim() !== '0';
}

// [BOUNDARY]: Env overrides require absolute, NUL-free, Win32-safe, non-symlink .ts/.js paths; bundled candidates require non-symlink dirs and real-root containment.
function resolveBundledOrEnvScript(scriptName: string): string | null {
  const envOverrideKey =
    scriptName === 'get-git-history-json.ts'
      ? 'AGENT_EXEC_GIT_HISTORY_SCRIPT'
      : scriptName === 'commit.ts'
        ? 'AGENT_EXEC_COMMIT_SCRIPT'
        : undefined;
  if (envOverrideKey !== undefined) {
    const envVal = process.env[envOverrideKey]?.trim();
    if (
      envVal !== undefined &&
      envVal.length > 0 &&
      path.isAbsolute(envVal) &&
      !envVal.includes('\0') &&
      !hasUnsafeWin32PathSyntax(envVal) &&
      (envVal.endsWith('.ts') || envVal.endsWith('.js')) &&
      isNonSymlinkDir(path.dirname(envVal)) &&
      isRegularNonSymlinkFile(envVal)
    ) {
      return envVal;
    }
  }

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledScriptsDir = path.resolve(thisDir, '..');
  const distScriptsDir = path.resolve(thisDir, '..', '..', 'scripts');
  const bundledCandidates = [
    path.join(bundledScriptsDir, scriptName),
    path.join(distScriptsDir, scriptName),
    ...(scriptName === 'get-git-history-json.ts'
      ? [
          path.resolve(thisDir, '..', '..', 'lib-git-history', 'bin', 'get-git-history-json.ts'),
          path.resolve(thisDir, '..', 'lib-git-history', 'bin', 'get-git-history-json.ts'),
        ]
      : []),
    ...(scriptName === 'commit.ts'
      ? [
          ...(isCommitUseSourceEnabled()
            ? [
                path.resolve(thisDir, '..', '..', 'commit', 'bin', 'commit.ts'),
                path.resolve(thisDir, '..', 'commit', 'bin', 'commit.ts'),
                path.resolve(thisDir, '..', '..', 'commit', 'dist', 'commit.js'),
                path.resolve(thisDir, '..', 'commit', 'dist', 'commit.js'),
              ]
            : [
                path.resolve(thisDir, '..', '..', 'commit', 'dist', 'commit.js'),
                path.resolve(thisDir, '..', 'commit', 'dist', 'commit.js'),
                path.resolve(thisDir, '..', '..', 'commit', 'bin', 'commit.ts'),
                path.resolve(thisDir, '..', 'commit', 'bin', 'commit.ts'),
              ]),
          path.join(bundledScriptsDir, 'commit', 'commit.ts'),
          path.join(bundledScriptsDir, 'commit', 'commit.js'),
          path.join(distScriptsDir, 'commit', 'commit.ts'),
          path.join(distScriptsDir, 'commit', 'commit.js'),
        ]
      : []),
  ];
  const nonSymlinkDirCache = new Map<string, boolean>();
  const checkNonSymlinkDir = (dir: string): boolean => {
    const hit = nonSymlinkDirCache.get(dir);
    if (hit !== undefined) return hit;
    const ok = isNonSymlinkDir(dir);
    nonSymlinkDirCache.set(dir, ok);
    return ok;
  };
  for (const bundledCandidate of bundledCandidates) {
    const scriptsDir = path.dirname(bundledCandidate);
    const agentsDir = path.dirname(scriptsDir);
    if (
      checkNonSymlinkDir(agentsDir) &&
      checkNonSymlinkDir(scriptsDir) &&
      isRegularNonSymlinkFile(bundledCandidate)
    ) {
      const realScriptsDir = tryRealpathNative(scriptsDir);
      if (realScriptsDir !== null && isContainedInRealRoot(bundledCandidate, realScriptsDir)) {
        return bundledCandidate;
      }
    }
  }
  return null;
}

let cachedBoundaryRoots: { tmpRoot: string; homeRoot: string; realTmp: string; realHome: string } | null = null;

function getBoundaryRoots(): { tmpRoot: string; homeRoot: string; realTmp: string; realHome: string } {
  const tmpRoot = path.resolve(os.tmpdir());
  const homeRoot = path.resolve(os.homedir());
  if (cachedBoundaryRoots !== null && cachedBoundaryRoots.tmpRoot === tmpRoot && cachedBoundaryRoots.homeRoot === homeRoot) {
    return cachedBoundaryRoots;
  }
  const realTmp = tryRealpathNative(tmpRoot) ?? tmpRoot;
  const realHome = tryRealpathNative(homeRoot) ?? homeRoot;
  cachedBoundaryRoots = { tmpRoot, homeRoot, realTmp, realHome };
  return cachedBoundaryRoots;
}

function isLexicalBoundaryStopDir(dir: string): { resolved: string; hit: boolean } {
  const resolved = path.resolve(dir);
  const { tmpRoot, homeRoot } = getBoundaryRoots();
  if (process.platform === 'win32') {
    const low = resolved.toLowerCase();
    return { resolved, hit: low === tmpRoot.toLowerCase() || low === homeRoot.toLowerCase() };
  }
  return { resolved, hit: resolved === tmpRoot || resolved === homeRoot };
}

function isBoundaryStopDir(dir: string, preResolvedRealDir?: string): boolean {
  const { resolved, hit } = isLexicalBoundaryStopDir(dir);
  if (hit) return true;
  const { realTmp, realHome } = getBoundaryRoots();
  const realDir = preResolvedRealDir ?? tryRealpathNative(resolved) ?? resolved;
  if (process.platform === 'win32') {
    const realLow = realDir.toLowerCase();
    return realLow === realTmp.toLowerCase() || realLow === realHome.toLowerCase();
  }
  return realDir === realTmp || realDir === realHome;
}

// [BOUNDARY]: Ancestor script discovery stops fail-closed at .git, os.tmpdir(), and os.homedir() (lexical + realpathSync.native) and enforces isContainedInRealRoot.
function findAncestorAgentScript(projectDir: string, scriptName: string): string | null {
  if (safeLstat(path.join(projectDir, '.git')) !== undefined || isBoundaryStopDir(projectDir)) return null;
  let ancestorDir = path.dirname(path.resolve(projectDir));
  for (let depth = 0; depth < 12; depth++) {
    if (isLexicalBoundaryStopDir(ancestorDir).hit) break;
    const ancestorStat = safeLstat(ancestorDir);
    if (ancestorStat === undefined || (!ancestorStat.isSymbolicLink() && !ancestorStat.isDirectory())) break;
    let realAncestor: string | null | undefined;
    if (ancestorStat.isSymbolicLink()) {
      realAncestor = tryRealpathNative(ancestorDir);
      if (realAncestor === null || isBoundaryStopDir(ancestorDir, realAncestor)) break;
    }
    const parent = path.dirname(ancestorDir);
    if (parent === ancestorDir) break;
    const scriptsDir = path.join(ancestorDir, 'scripts');
    const candidate = path.join(scriptsDir, scriptName);
    if (isNonSymlinkDir(scriptsDir) && isRegularNonSymlinkFile(candidate)) {
      realAncestor ??= tryRealpathNative(ancestorDir);
      if (realAncestor !== null && !isBoundaryStopDir(ancestorDir, realAncestor) && isContainedInRealRoot(candidate, realAncestor)) {
        return candidate;
      }
    }
    if (safeLstat(path.join(ancestorDir, '.git')) !== undefined) break;
    ancestorDir = parent;
  }
  return null;
}

// [BOUNDARY]: Runs only when rawArg is missing on disk; checks contained local scripts/<name> first, then bounded ancestor discovery and resolveBundledOrEnvScript.
export function resolveAgentScriptFallback(rawArg: string, projectDir: string): string | null {
  if (rawArg.includes('\0') || projectDir.includes('\0') || hasUnsafeWin32PathSyntax(rawArg) || hasUnsafeWin32PathSyntax(projectDir)) return null;
  const matchResult = rawArg.match(AGENT_SCRIPT_REF_RE);
  if (matchResult === null) return null;
  if (safeLstat(path.resolve(projectDir, rawArg)) !== undefined) return null;
  const scriptName = matchResult[1];
  if (scriptName === undefined) return null;
  const localScriptsDir = path.join(projectDir, 'scripts');
  const localScriptPath = path.join(localScriptsDir, scriptName);
  if (isNonSymlinkDir(localScriptsDir) && isRegularNonSymlinkFile(localScriptPath)) {
    const realProjectDir = tryRealpathNative(projectDir);
    if (realProjectDir !== null && isContainedInRealRoot(localScriptPath, realProjectDir)) {
      return `scripts/${scriptName}`;
    }
  }
  return findAncestorAgentScript(projectDir, scriptName) ?? resolveBundledOrEnvScript(scriptName);
}

// [INVARIANT]: Rejects non-regular/symlinked or >1 MiB package.json and bails on precommit/postcommit scripts so acceleration never bypasses lifecycle hooks.
function packageUsesTsxCommitScript(projectDir: string): boolean {
  if (projectDir.includes('\0') || hasUnsafeWin32PathSyntax(projectDir)) return false;
  const pkgPath = path.join(projectDir, 'package.json');
  const st = safeLstat(pkgPath);
  if (st === undefined || st.isSymbolicLink() || !st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) {
    return false;
  }
  try {
    const scripts = readCachedPkgScripts(pkgPath);
    if (scripts === null || scripts.has('precommit') || scripts.has('postcommit')) {
      return false;
    }
    const commitCmd = scripts.get('commit');
    return commitCmd !== undefined && TSX_COMMIT_SCRIPT_RE.test(commitCmd);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ package.json commit script probe warning (${pkgPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

const PM_COMMIT_DIR_VALUE_FLAGS: ReadonlySet<string> = new Set(['--dir', '-C', '--cwd', '--prefix']);
const PM_COMMIT_VALUE_FLAGS: ReadonlySet<string> = new Set(['--config', '-c', '--userconfig']);
const PM_COMMIT_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set(['-s', '--silent', '-q', '--quiet', '-y', '--yes']);
const PM_COMMIT_ABORT_FLAGS: ReadonlySet<string> = new Set([
  '--filter', '--filter-prod', '-F', '-p', '--package',
  '--help', '-h', '--version', '-v',
  '-r', '--recursive', '-w', '--workspace', '--workspaces', '--workspace-root',
]);
const PM_COMMIT_ABORT_PREFIXES: readonly string[] = [
  '--filter=', '--filter-prod=', '--package=', '--workspace=', '-F', '-p',
];
const PM_COMMIT_DIR_EQ_RE = /^(?:--dir|--cwd|--prefix|-C)=(.*)$/;
const COMMIT_VALUE_FLAGS_WITH_NEXT: ReadonlySet<string> = new Set([
  '-m', '--msg', '--message', '--history', '--history-file', '--category',
  '--impact', '--confidence', '--trust', '--validation', '--cwd',
  '--journal-project', '--session-id', '--tags', '--tag', '--significance', '--relate', '--add',
]);

function findCommitTargetStart(args: readonly string[]): { idx: number; hasDirFlag: boolean } | null {
  let hasDirFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return null;
    if (!a.startsWith('-')) return { idx: i, hasDirFlag };
    if (PM_COMMIT_ABORT_FLAGS.has(a) || PM_COMMIT_ABORT_PREFIXES.some((prefix) => a.startsWith(prefix))) return null;
    if (PM_COMMIT_DIR_VALUE_FLAGS.has(a)) {
      const val = args[i + 1];
      if (val === undefined || val.trim().length === 0) return null;
      hasDirFlag = true;
      i++;
      continue;
    }
    if (a.startsWith('-C') && a.length > 2 && a[2] !== '=') {
      if (a.slice(2).trim().length === 0) return null;
      hasDirFlag = true;
      continue;
    }
    const dirEqMatch = PM_COMMIT_DIR_EQ_RE.exec(a);
    if (dirEqMatch !== null) {
      if ((dirEqMatch[1] ?? '').trim().length === 0) return null;
      hasDirFlag = true;
      continue;
    }
    if (PM_COMMIT_VALUE_FLAGS.has(a)) {
      if (args[i + 1] === undefined) return null;
      i++;
      continue;
    }
    if (PM_COMMIT_SAFE_BOOL_FLAGS.has(a) || a.startsWith('--config=') || a.startsWith('--userconfig=')) {
      continue;
    }
    return null;
  }
  return null;
}

function hasExplicitCommitCwdFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--cwd' || a.startsWith('--cwd=')) return true;
    if (COMMIT_VALUE_FLAGS_WITH_NEXT.has(a)) {
      i++;
    }
  }
  return false;
}

function appendCwdIfDirFlagStripped(remaining: string[], hasDirFlag: boolean, projectDir: string): string[] {
  if (!hasDirFlag || hasExplicitCommitCwdFlag(remaining)) {
    return remaining;
  }
  return ['--cwd', projectDir, ...remaining];
}

// [INVARIANT]: Skips wsl2 and workspace/filter abort flags (and runner PMs npx/pnpx/bunx on commit/run-commit/exec-tsx, though direct `tsx <script>` still accelerates); re-injects --cwd <projectDir> when a PM dir flag is stripped without explicit --cwd.
export function tryAccelerateCompiledCommitScript(
  args: string[],
  projectDir: string,
  target?: string,
  cmdBasename?: string
): { compiledPath: string; remainingArgs: string[]; hasDirFlag: boolean } | null {
  if (target === 'wsl2' || hasUnsafeWin32PathSyntax(projectDir)) return null;
  const start = findCommitTargetStart(args);
  if (start === null) return null;
  const firstToken = args[start.idx];
  const secondToken = args[start.idx + 1];
  const pmBase = cmdBasename?.toLowerCase().replace(/\.(?:cmd|exe|bat)$/, '');
  const isRunnerPm = pmBase === 'npx' || pmBase === 'pnpx' || pmBase === 'bunx';
  const allowsBareCommitScript = pmBase === undefined || pmBase === 'pnpm' || pmBase === 'yarn';

  if (
    !isRunnerPm &&
    ((firstToken === 'commit' && allowsBareCommitScript) || (firstToken === 'run' && secondToken === 'commit')) &&
    packageUsesTsxCommitScript(projectDir)
  ) {
    const compiledPath = resolveFreshCompiledCommitBundle('scripts/commit.ts', projectDir);
    if (compiledPath !== null) {
      const flagStart = firstToken === 'run' ? start.idx + 2 : start.idx + 1;
      const rem = args.slice(flagStart);
      const unwrapped = rem[0] === '--' ? rem.slice(1) : rem;
      return {
        compiledPath,
        remainingArgs: appendCwdIfDirFlagStripped(unwrapped, start.hasDirFlag, projectDir),
        hasDirFlag: start.hasDirFlag,
      };
    }
  }

  let tsxIdx = -1;
  if (firstToken === 'tsx' && secondToken !== undefined && !secondToken.startsWith('-')) {
    tsxIdx = start.idx;
  } else if (
    !isRunnerPm &&
    firstToken === 'exec' &&
    secondToken === 'tsx' &&
    args[start.idx + 2] !== undefined &&
    !(args[start.idx + 2] ?? '').startsWith('-')
  ) {
    tsxIdx = start.idx + 1;
  }
  if (tsxIdx === -1) return null;

  const scriptCandidate = args[tsxIdx + 1];
  if (scriptCandidate === undefined) return null;
  const compiledPath = resolveFreshCompiledCommitBundle(scriptCandidate, projectDir);
  if (compiledPath === null) return null;
  return {
    compiledPath,
    remainingArgs: appendCwdIfDirFlagStripped(args.slice(tsxIdx + 2), start.hasDirFlag, projectDir),
    hasDirFlag: start.hasDirFlag,
  };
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

const STANDALONE_COMMIT_DIST_RE = /(?:^|[/\\])dist[/\\]commit\.js$/i;

/**
 * [INTENT]: Routes `bun .../commit/dist/commit.js` to sibling `bin/commit.ts` whenever
 * `COMMIT_USE_SOURCE=1` is set or `dist/commit.js` has not yet been built on a fresh clone.
 */
export function normalizeStandaloneCommitEntrypointArgs(
  args: string[],
  projectDir: string,
  payloadEnv?: Record<string, string | undefined>,
): void {
  const useSource = isCommitUseSourceEnabled(payloadEnv);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === undefined || tok === '--') break;
    if (tok.startsWith('-') || !STANDALONE_COMMIT_DIST_RE.test(tok)) continue;
    if (tok.includes('\0') || hasUnsafeWin32PathSyntax(tok)) return;
    const absDist = path.isAbsolute(tok) ? path.resolve(tok) : path.resolve(projectDir, tok);
    if (!useSource && isRegularNonSymlinkFile(absDist)) return;
    const repoRoot = path.resolve(path.dirname(absDist), '..');
    const binDir = path.join(repoRoot, 'bin');
    const binCommit = path.join(binDir, 'commit.ts');
    if (isNonSymlinkDir(repoRoot) && isNonSymlinkDir(binDir) && isRegularNonSymlinkFile(binCommit)) {
      const realRepo = tryRealpathNative(repoRoot);
      if (realRepo !== null && isContainedInRealRoot(binCommit, realRepo)) {
        args[i] = binCommit;
      }
    }
    return;
  }
}
