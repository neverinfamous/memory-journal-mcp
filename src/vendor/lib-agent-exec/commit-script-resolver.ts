// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCachedPkgScripts } from './command-env-utils.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

const AGENT_SCRIPT_REF_RE = /^(?:(?:\.[\\/])?\.agents|.*[\\/]\.agents)[\\/]scripts[\\/]([a-zA-Z0-9_.-]+\.(?:ts|js|mjs))$/;
const TSX_COMMIT_SCRIPT_RE = /^(?:pnpm(?:\s+exec)?\s+|bun(?:x)?\s+|npx\s+|node\s+\S*?)?\b(?:tsx|cli\.mjs)\s+['"]?(?:\.[\\/])?scripts[\\/]commit\.ts['"]?\s*$/i;
const MAX_PACKAGE_JSON_BYTES = 1 * 1024 * 1024;

function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

function isNonSymlinkDir(dirPath: string): boolean {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function tryRealpathNative(filePath: string): string | null {
  try {
    return fs.realpathSync.native(filePath);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Compiled commit script probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

function isContainedInRealRoot(targetPath: string, realRoot: string): boolean {
  const realTarget = tryRealpathNative(targetPath);
  if (realTarget === null) return false;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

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

function isBoundaryStopDir(dir: string, preResolvedRealDir?: string): boolean {
  const resolved = path.resolve(dir);
  const { tmpRoot, homeRoot, realTmp, realHome } = getBoundaryRoots();
  const realDir = preResolvedRealDir ?? tryRealpathNative(resolved) ?? resolved;
  if (process.platform === 'win32') {
    const low = resolved.toLowerCase();
    const realLow = realDir.toLowerCase();
    return low === tmpRoot.toLowerCase() || low === homeRoot.toLowerCase() ||
      realLow === realTmp.toLowerCase() || realLow === realHome.toLowerCase();
  }
  return resolved === tmpRoot || resolved === homeRoot || realDir === realTmp || realDir === realHome;
}

function findAncestorAgentScript(projectDir: string, scriptName: string): string | null {
  if (fs.lstatSync(path.join(projectDir, '.git'), { throwIfNoEntry: false }) !== undefined) return null;
  let ancestorDir = path.dirname(path.resolve(projectDir));
  for (let depth = 0; depth < 12; depth++) {
    const realAncestor = tryRealpathNative(ancestorDir);
    if (isBoundaryStopDir(ancestorDir, realAncestor ?? undefined)) break;
    const parent = path.dirname(ancestorDir);
    if (parent === ancestorDir) break;
    const scriptsDir = path.join(ancestorDir, 'scripts');
    const candidate = path.join(scriptsDir, scriptName);
    if (isNonSymlinkDir(scriptsDir) && isRegularNonSymlinkFile(candidate)) {
      if (realAncestor !== null && isContainedInRealRoot(candidate, realAncestor)) return candidate;
    }
    if (fs.lstatSync(path.join(ancestorDir, '.git'), { throwIfNoEntry: false }) !== undefined) break;
    ancestorDir = parent;
  }
  return null;
}

export function resolveAgentScriptFallback(rawArg: string, projectDir: string): string | null {
  if (rawArg.includes('\0') || projectDir.includes('\0') || hasUnsafeWin32PathSyntax(rawArg) || hasUnsafeWin32PathSyntax(projectDir)) return null;
  const matchResult = rawArg.match(AGENT_SCRIPT_REF_RE);
  if (matchResult === null) return null;
  if (fs.lstatSync(path.resolve(projectDir, rawArg), { throwIfNoEntry: false }) !== undefined) return null;
  const scriptName = matchResult[1];
  if (scriptName === undefined) return null;
  const localScriptPath = path.join(projectDir, 'scripts', scriptName);
  const realProjectDir = tryRealpathNative(projectDir);
  if (isRegularNonSymlinkFile(localScriptPath) && realProjectDir !== null && isContainedInRealRoot(localScriptPath, realProjectDir)) {
    return `scripts/${scriptName}`;
  }
  return findAncestorAgentScript(projectDir, scriptName) ?? resolveBundledOrEnvScript(scriptName);
}

function isAbsentOrNonSymlinkDir(dirPath: string): boolean {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return st === undefined || (!st.isSymbolicLink() && st.isDirectory());
}

function hasNewerTsInDir(dirPath: string, targetMtimeMs: number, skipDirLstat = false): boolean {
  if (!skipDirLstat) {
    const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (dirStat === undefined) return false;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return true;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (hasNewerTsInDir(fullPath, targetMtimeMs, true)) return true;
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (st !== undefined && st.mtimeMs > targetMtimeMs) return true;
    }
  }
  return false;
}

/**
 * [INTENT]: Resolve a fresh precompiled `dist/vendor/commit/commit.js` bundle for `scripts/commit.ts`
 * so `pnpm [exec] tsx scripts/commit.ts` bypasses `pwsh` + `pnpm.cmd` + `tsx` compilation overhead.
 */
export function resolveFreshCompiledCommitBundle(
  rawScriptArg: string,
  projectDir: string
): string | null {
  if (hasUnsafeWin32PathSyntax(rawScriptArg) || hasUnsafeWin32PathSyntax(projectDir) || !/(?:^|[/\\])commit\.ts$/i.test(rawScriptArg)) {
    return null;
  }
  const absScript = path.resolve(projectDir, rawScriptArg);
  const scriptDir = path.dirname(absScript);
  const repoRoot =
    path.basename(scriptDir).toLowerCase() === 'scripts'
      ? path.dirname(scriptDir)
      : projectDir;
  const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const validTargets = new Set([
    norm(path.join(repoRoot, 'scripts', 'commit.ts')),
    norm(path.join(repoRoot, 'src', 'vendor', 'commit', 'commit.ts')),
  ]);
  if (!validTargets.has(norm(absScript))) {
    return null;
  }
  const compiledPath = path.join(repoRoot, 'dist', 'vendor', 'commit', 'commit.js');
  try {
    const compiledStats = fs.lstatSync(compiledPath, { throwIfNoEntry: false });
    if (compiledStats === undefined || compiledStats.isSymbolicLink() || !compiledStats.isFile()) {
      return null;
    }
    const compiledMtime = compiledStats.mtimeMs;
    const targetStats = fs.lstatSync(absScript, { throwIfNoEntry: false });
    if (targetStats === undefined || targetStats.isSymbolicLink() || !targetStats.isFile() || targetStats.mtimeMs > compiledMtime) {
      return null;
    }
    const realRoot = tryRealpathNative(repoRoot);
    if (realRoot === null) return null;
    const absScriptDir = path.dirname(absScript);
    const scriptsDir = path.join(repoRoot, 'scripts');
    const sameScriptsDir = (process.platform === 'win32'
      ? absScriptDir.toLowerCase() === scriptsDir.toLowerCase()
      : absScriptDir === scriptsDir);
    if (
      !isNonSymlinkDir(path.join(repoRoot, 'dist')) ||
      !isNonSymlinkDir(path.join(repoRoot, 'dist', 'vendor')) ||
      !isNonSymlinkDir(path.join(repoRoot, 'dist', 'vendor', 'commit')) ||
      !isNonSymlinkDir(absScriptDir) ||
      !isAbsentOrNonSymlinkDir(path.join(repoRoot, 'src')) ||
      !isAbsentOrNonSymlinkDir(path.join(repoRoot, 'src', 'vendor')) ||
      (!sameScriptsDir && !isAbsentOrNonSymlinkDir(scriptsDir))
    ) {
      return null;
    }
    if (!isContainedInRealRoot(compiledPath, realRoot)) {
      return null;
    }
    if (!isContainedInRealRoot(absScript, realRoot)) {
      return null;
    }
    const scriptsCommit = path.join(repoRoot, 'scripts', 'commit.ts');
    if (norm(absScript) !== norm(scriptsCommit)) {
      const scriptsCommitStats = fs.lstatSync(scriptsCommit, { throwIfNoEntry: false });
      if (scriptsCommitStats !== undefined && (scriptsCommitStats.isSymbolicLink() || scriptsCommitStats.mtimeMs > compiledMtime)) {
        return null;
      }
    }
    const vendorCommitDir = path.join(repoRoot, 'src', 'vendor', 'commit');
    if (hasNewerTsInDir(vendorCommitDir, compiledMtime)) {
      return null;
    }
    return compiledPath;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Compiled commit script probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

function packageUsesTsxCommitScript(projectDir: string): boolean {
  if (projectDir.includes('\0') || hasUnsafeWin32PathSyntax(projectDir)) return false;
  const pkgPath = path.join(projectDir, 'package.json');
  const st = fs.lstatSync(pkgPath, { throwIfNoEntry: false });
  if (st === undefined || st.isSymbolicLink() || !st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) {
    return false;
  }
  try {
    const commitCmd = readCachedPkgScripts(pkgPath)?.get('commit');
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
    (firstToken === 'exec' || firstToken === 'run') &&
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
