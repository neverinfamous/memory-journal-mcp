// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnvironment } from '../environment.js';
import { getAgentExecReadmeUrl } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export const AGENTS_PATH_RE = /(?:^|[\\/])\.agents(?:[\\/]|$)/i;
export const PRIVATE_PATH_RE = /(?:^|[\\/])\.agents[\\/](?:scratch|cache)(?:[\\/]|$)|issues\.jsonl$/i;
export const GLOB_META_RE = /[*?[\]]/;
export const PATHSPEC_FROM_FILE_RE = /^--pathspec-fr[a-z-]*(?:=|$)/;

const SAFE_ENV_BASENAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
]);
const PRIVATE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx)$/;
const PRIVATE_KEY_NAMES: ReadonlySet<string> = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const SECRET_GLOB_RE = /^(?:\*\.env(?:\.[^/]*)?|\*?\.env\*|\*?\.env\.[^*]*\*|\*?secrets\.env\*?|\*?id_(?:rsa|ed25519|ecdsa|dsa)\*?|\*\.(?:pem|key|p12|pfx)\*?)$/;

export function blockGitAdd(hint: string, fix: string): void {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. ${fix} Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  process.exit(1);
}

export function tryRealpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Realpath probe warning (${sanitizeBannerToken(p)}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

const PARENT_REALPATH_CACHE = new Map<string, { value: string | null; expiresAt: number }>();
const PARENT_REALPATH_CACHE_LIMIT = 64;
const PARENT_REALPATH_TTL_MS = 2000;

function tryRealpathCachedParent(parent: string, parentRealpathCache: Map<string, string | null>): string | null {
  const cachedLocal = parentRealpathCache.get(parent);
  if (cachedLocal !== undefined) return cachedLocal;
  const bypassCache = process.env['BENCHMARK'] !== 'true' && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  const cacheKey = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const now = bypassCache ? 0 : Date.now();
  if (!bypassCache) {
    const hit = PARENT_REALPATH_CACHE.get(cacheKey);
    if (hit !== undefined && hit.expiresAt > now) {
      parentRealpathCache.set(parent, hit.value);
      return hit.value;
    }
  }
  const realParent = tryRealpath(parent);
  parentRealpathCache.set(parent, realParent);
  if (!bypassCache) {
    if (PARENT_REALPATH_CACHE.size >= PARENT_REALPATH_CACHE_LIMIT) PARENT_REALPATH_CACHE.clear();
    PARENT_REALPATH_CACHE.set(cacheKey, { value: realParent, expiresAt: now + PARENT_REALPATH_TTL_MS });
  }
  return realParent;
}

export function resolveAddRealpath(
  p: string,
  realpathCache: Map<string, string | null>,
  parentRealpathCache: Map<string, string | null>,
  lstatCache?: Map<string, fs.Stats | null>,
): string | null {
  const cached = realpathCache.get(p);
  if (cached !== undefined) return cached;
  let lst = lstatCache?.get(p);
  if (lst === undefined && lstatCache !== undefined) {
    try {
      lst = fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`⚠️ Lstat probe warning (${sanitizeBannerToken(p)}): ${err instanceof Error ? err.message : String(err)}`);
      }
      lst = null;
    }
    lstatCache.set(p, lst);
  }
  let resolved: string | null;
  if (lst === null) {
    resolved = null;
  // [INVARIANT]: Windows 8.3 short paths (~) bypass the cached-parent fast path so realpathSync.native expands the basename before secret/private path checks.
  } else if (lst !== undefined && !lst.isSymbolicLink() && !(process.platform === 'win32' && p.includes('~'))) {
    const realParent = tryRealpathCachedParent(path.dirname(p), parentRealpathCache);
    resolved = realParent !== null ? path.join(realParent, path.basename(p)) : tryRealpath(p);
  } else {
    resolved = tryRealpath(p);
  }
  realpathCache.set(p, resolved);
  return resolved;
}

const GIT_REPO_ROOT_CACHE = new Map<string, { root: string; expiresAt: number }>();
const GIT_REPO_ROOT_CACHE_LIMIT = 64;
const GIT_REPO_ROOT_TTL_MS = 2000;
const DOT_GIT_KIND_CACHE = new Map<string, { kind: 'dir' | 'file' | 'none'; expiresAt: number }>();

function shouldUseGitRootCache(): boolean {
  return process.env['BENCHMARK'] === 'true' || (process.env['NODE_ENV'] !== 'test' && process.env['BUN_ENV'] !== 'test');
}

function dotGitCacheKey(dotGitPath: string): string {
  return process.platform === 'win32' ? dotGitPath.toLowerCase() : dotGitPath;
}

export function getCachedDotGitKind(dotGitPath: string): 'dir' | 'file' | 'none' | undefined {
  if (!shouldUseGitRootCache()) return undefined;
  const key = dotGitCacheKey(dotGitPath);
  const entry = DOT_GIT_KIND_CACHE.get(key);
  if (entry === undefined) return undefined;
  if (performance.now() <= entry.expiresAt) return entry.kind;
  DOT_GIT_KIND_CACHE.delete(key);
  return undefined;
}

export function setCachedDotGitKind(dotGitPath: string, kind: 'dir' | 'file' | 'none'): void {
  if (!shouldUseGitRootCache()) return;
  const key = dotGitCacheKey(dotGitPath);
  if (DOT_GIT_KIND_CACHE.size >= GIT_REPO_ROOT_CACHE_LIMIT && !DOT_GIT_KIND_CACHE.has(key)) {
    const oldest = DOT_GIT_KIND_CACHE.keys().next().value;
    if (oldest !== undefined) DOT_GIT_KIND_CACHE.delete(oldest);
  }
  DOT_GIT_KIND_CACHE.set(key, { kind, expiresAt: performance.now() + GIT_REPO_ROOT_TTL_MS });
}

export function deleteCachedDotGitKind(dotGitPath: string): void {
  DOT_GIT_KIND_CACHE.delete(dotGitCacheKey(dotGitPath));
}

function classifyDotGitKind(st: fs.Stats): 'dir' | 'file' | 'none' {
  if (st.isDirectory()) return 'dir';
  return st.isFile() ? 'file' : 'none';
}

export function findGitRepoRoot(startDir: string): string {
  const bypassCache = !shouldUseGitRootCache();
  const startResolved = path.resolve(startDir);
  const cacheKey = process.platform === 'win32' ? startResolved.toLowerCase() : startResolved;
  const now = bypassCache ? 0 : Date.now();
  if (!bypassCache) {
    const cached = GIT_REPO_ROOT_CACHE.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now) return cached.root;
  }
  let current = startResolved;
  let foundRoot = startResolved;
  while (true) {
    const dotGitPath = path.join(current, '.git');
    const st = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (st !== undefined) {
      if (!st.isSymbolicLink()) setCachedDotGitKind(dotGitPath, classifyDotGitKind(st));
      foundRoot = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!bypassCache) {
    if (GIT_REPO_ROOT_CACHE.size >= GIT_REPO_ROOT_CACHE_LIMIT) GIT_REPO_ROOT_CACHE.clear();
    GIT_REPO_ROOT_CACHE.set(cacheKey, { root: foundRoot, expiresAt: now + GIT_REPO_ROOT_TTL_MS });
  }
  return foundRoot;
}

export function matchesGitLongOpt(arg: string, fullFlag: string, minLen: number): boolean {
  return arg.length >= minLen && arg.length <= fullFlag.length && fullFlag.startsWith(arg);
}

const PATHSPEC_OUTER_QUOTES_RE = /^['"]|['"]$/g;
const PATHSPEC_BSLASH_RE = /\\/g;
const PATHSPEC_LEAD_SLASH_RE = /^\/+/;

export function stripGitPathspecMagic(rawSpec: string): { isTopRooted: boolean; isExcluded: boolean; hasNonLiteralMagic: boolean; cleaned: string } {
  let s = rawSpec.trim().replace(PATHSPEC_OUTER_QUOTES_RE, '');
  let isTopRooted = false;
  let isExcluded = false;
  let hasNonLiteralMagic = false;
  if (s.startsWith(':(')) {
    const closeIdx = s.indexOf(')');
    if (closeIdx !== -1) {
      const attrs = s.slice(2, closeIdx).split(',').map((part) => part.trim().toLowerCase());
      if (attrs.includes('top')) isTopRooted = true;
      if (attrs.includes('exclude')) isExcluded = true;
      if (attrs.some(attr => attr.length > 0 && attr !== 'top' && attr !== 'exclude' && attr !== 'literal')) {
        hasNonLiteralMagic = true;
      }
      s = s.slice(closeIdx + 1);
    }
  } else if (s.startsWith(':')) {
    let idx = 1;
    while (idx < s.length && (s[idx] === '/' || s[idx] === '!' || s[idx] === '^')) {
      if (s[idx] === '/') isTopRooted = true;
      if (s[idx] === '!' || s[idx] === '^') isExcluded = true;
      idx++;
    }
    if (idx < s.length && s[idx] === ':') idx++;
    s = s.slice(idx);
  }
  const norm = s.replace(PATHSPEC_BSLASH_RE, '/');
  const trimmedLeading = isTopRooted ? norm.replace(PATHSPEC_LEAD_SLASH_RE, '') : norm;
  return { isTopRooted, isExcluded, hasNonLiteralMagic, cleaned: trimmedLeading.length > 0 ? trimmedLeading : '.' };
}

function stripWin32TrailingDotsAndSpaces(seg: string): string {
  let end = seg.length;
  while (end > 0 && (seg[end - 1] === '.' || seg[end - 1] === ' ')) {
    end--;
  }
  return seg.slice(0, end);
}

export function isPrivateRuntimePath(rawPath: string): boolean {
  const lowerRaw = rawPath.toLowerCase();
  if (!lowerRaw.includes('.agents') && !lowerRaw.includes('issues.jsonl')) return false;
  const normalized = rawPath
    .replace(PATHSPEC_BSLASH_RE, '/')
    .split('/')
    .map((seg) => stripWin32TrailingDotsAndSpaces(seg))
    .join('/');
  return PRIVATE_PATH_RE.test(normalized);
}

export function isSensitiveSecretPath(rawPath: string): boolean {
  let end = rawPath.length;
  while (end > 0 && (rawPath[end - 1] === '/' || rawPath[end - 1] === '\\')) end--;
  const lastSlash = Math.max(rawPath.lastIndexOf('/', end - 1), rawPath.lastIndexOf('\\', end - 1));
  const rawSeg = rawPath.slice(lastSlash + 1, end);
  const basename = stripWin32TrailingDotsAndSpaces(rawSeg).toLowerCase();
  if (basename === 'secrets.env' || SECRET_GLOB_RE.test(basename)) return true;
  if ((basename === '.env' || basename.startsWith('.env.')) && !SAFE_ENV_BASENAMES.has(basename)) {
    return true;
  }
  return PRIVATE_KEY_EXT_RE.test(basename) || PRIVATE_KEY_NAMES.has(basename);
}

export function guardPathspecFromFile(afterArgs: readonly string[]): void {
  for (const a of afterArgs) {
    if (a === '--') break;
    if (PATHSPEC_FROM_FILE_RE.test(a)) {
      blockGitAdd(
        "Refusing 'git add --pathspec-from-file': reading pathspecs externally bypasses pre-stage secret and scratch checks.",
        "Pass explicit tracked file paths directly to 'git add'."
      );
    }
  }
}

export function mergeGitEnv(
  payloadEnv: Record<string, string | undefined> | undefined
): NodeJS.ProcessEnv {
  if (payloadEnv === undefined) return process.env;
  return buildEnvironment(payloadEnv);
}

const PATHSPEC_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  '--icase-pathspecs', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
]);

function extractCoreWorktreeVal(
  kv: string,
  fromEnvConfig: boolean,
  payloadEnv: Record<string, string | undefined> | undefined,
  baseCwd: string | undefined,
): string | undefined {
  const eq = kv.indexOf('=');
  if (eq <= 0) return undefined;
  const key = kv.slice(0, eq).trim().replace(PATHSPEC_OUTER_QUOTES_RE, '').toLowerCase();
  if (key !== 'core.worktree') return undefined;
  const rhs = kv.slice(eq + 1).trim();
  const envVal = fromEnvConfig
    ? (getCaseAwareEnvValue(payloadEnv, rhs) ?? process.env[rhs])
    : rhs;
  const rawVal = typeof envVal === 'string' ? envVal : '';
  if (rawVal.length === 0) return undefined;
  return baseCwd !== undefined && !path.isAbsolute(rawVal) ? path.resolve(baseCwd, rawVal) : rawVal;
}

const SKIP_TOP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '--attr-source', '--namespace', '--exec-path', '--super-prefix',
]);

export function getCaseAwareEnvValue(
  env: Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (env === undefined) return undefined;
  // [INVARIANT]: process.env is natively case-insensitive on Win32; plain env records require the Object.keys scan below.
  if (env === process.env) return process.env[name];
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform === 'win32') {
    const upper = name.toUpperCase();
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === upper) return env[k];
    }
  }
  return undefined;
}

export function extractGitDirWorkTreeFlags(
  topArgs: readonly string[],
  payloadEnv: Record<string, string | undefined> | undefined,
  baseCwd?: string
): { flags: string[]; hasGitOverride: boolean; workTreeOverride: string | undefined } {
  const hasNonEmptyEnv = (name: string): boolean => {
    const pVal = process.env[name];
    const eVal = getCaseAwareEnvValue(payloadEnv, name);
    return (pVal !== undefined && pVal.length > 0) || (eVal !== undefined && eVal.length > 0);
  };
  if (topArgs.length === 0) {
    const hasEnvOverride = hasNonEmptyEnv('GIT_DIR') || hasNonEmptyEnv('GIT_WORK_TREE');
    return { flags: [], hasGitOverride: hasEnvOverride, workTreeOverride: undefined };
  }
  const resolveFlagVal = (val: string): string =>
    baseCwd !== undefined && val.length > 0 && !path.isAbsolute(val) ? path.resolve(baseCwd, val) : val;
  const flags: string[] = [];
  let workTreeOverride: string | undefined;
  let hasLocationOverride = false;
  for (let i = 0; i < topArgs.length; i++) {
    const arg = topArgs[i];
    if (arg === undefined) continue;
    if (arg === '--git-dir' || arg === '--work-tree') {
      const next = topArgs[i + 1];
      if (next !== undefined) {
        const resolvedNext = resolveFlagVal(next);
        flags.push(arg, resolvedNext);
        hasLocationOverride = true;
        if (arg === '--work-tree' && resolvedNext.length > 0) workTreeOverride = resolvedNext;
        i++;
      }
    } else if (PATHSPEC_GLOBAL_FLAGS.has(arg)) {
      flags.push(arg);
    } else if (arg === '-c' || arg === '--config-env') {
      const next = topArgs[i + 1];
      const wt = next !== undefined ? extractCoreWorktreeVal(next, arg === '--config-env', payloadEnv, baseCwd) : undefined;
      if (wt !== undefined) { flags.push('-c', `core.worktree=${wt}`); hasLocationOverride = true; workTreeOverride = wt; }
      i++;
    } else if ((arg.startsWith('-c') && arg.length > 2) || arg.startsWith('--config-env=')) {
      const isEnvCfg = arg.startsWith('--config-env=');
      const wt = extractCoreWorktreeVal(arg.slice(isEnvCfg ? 13 : 2), isEnvCfg, payloadEnv, baseCwd);
      if (wt !== undefined) { flags.push('-c', `core.worktree=${wt}`); hasLocationOverride = true; workTreeOverride = wt; }
    } else if (SKIP_TOP_VALUE_FLAGS.has(arg)) {
      i++;
    } else if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) {
      const eqIdx = arg.indexOf('=');
      const key = arg.slice(0, eqIdx);
      const val = resolveFlagVal(arg.slice(eqIdx + 1));
      flags.push(`${key}=${val}`);
      hasLocationOverride = true;
      if (key === '--work-tree' && val.length > 0) workTreeOverride = val;
    }
  }
  const hasEnvOverride = hasNonEmptyEnv('GIT_DIR') || hasNonEmptyEnv('GIT_WORK_TREE');
  return { flags, hasGitOverride: hasLocationOverride || hasEnvOverride, workTreeOverride };
}

export function resolveEffectiveGitRepoRoot(
  gitCwd: string,
  gitOverrideFlags: readonly string[],
  hasGitOverride: boolean,
  payloadEnv: Record<string, string | undefined> | undefined,
  workTreeOverride: string | undefined,
  fallbackFindRoot: (startDir: string) => string
): string {
  if (!hasGitOverride) return fallbackFindRoot(gitCwd);
  const env = mergeGitEnv(payloadEnv);
  const res = spawnSync('git', [...gitOverrideFlags, 'rev-parse', '--show-toplevel'], {
    cwd: gitCwd,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    env,
  });
  if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim().length > 0) {
    return path.resolve(res.stdout.trim());
  }
  const wtEnv = getCaseAwareEnvValue(payloadEnv, 'GIT_WORK_TREE') ?? process.env['GIT_WORK_TREE'];
  const rawWt = workTreeOverride ?? (wtEnv !== undefined && wtEnv.length > 0 ? wtEnv : undefined);
  if (rawWt !== undefined && rawWt.length > 0) {
    return path.resolve(gitCwd, rawWt);
  }
  return fallbackFindRoot(gitCwd);
}

export interface BroadGitAddScanOptions {
  gitCwd: string;
  repoRoot: string;
  targets: readonly string[];
  hasFullRepoScan: boolean;
  hasForce: boolean;
  isUpdateOnly: boolean;
  gitOverrideFlags: readonly string[];
  hasGitOverride: boolean;
  payloadEnv: Record<string, string | undefined> | undefined;
  allowIgnoredAgents?: boolean;
}

function scanCollapsedIgnoredDirs(
  ignoredDirs: readonly string[],
  repoRoot: string,
  gitOverrideFlags: readonly string[],
  env: NodeJS.ProcessEnv,
  allowIgnoredAgents = false,
): void {
  const BATCH_SIZE = 200;
  for (let i = 0; i < ignoredDirs.length; i += BATCH_SIZE) {
    const chunk = ignoredDirs.slice(i, i + BATCH_SIZE);
    const res = spawnSync('git', [...gitOverrideFlags, '-c', 'core.quotepath=false', 'ls-files', '-z', '-o', '-i', '--exclude-standard', '--', ...chunk], {
      cwd: repoRoot, encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
      blockGitAdd('Pre-stage ignored-directory scan failed while checking broad git add -f targets.', 'Stage explicit tracked paths instead of force-adding ignored directories.');
      return;
    }
    for (const file of res.stdout.split('\0')) {
      if (!file) continue;
      if (isPrivateRuntimePath(file) || isSensitiveSecretPath(file) || (!allowIgnoredAgents && AGENTS_PATH_RE.test(file))) {
        blockGitAdd(`Refusing broad 'git add -f': ignored directory contains sensitive or private path '${sanitizeBannerToken(file)}'.`, 'Remove -f and stage explicit tracked paths only.');
      }
    }
  }
}

export function scanBroadGitAddForBlockedPaths(opts: BroadGitAddScanOptions): void {
  const { gitCwd, repoRoot, targets, hasFullRepoScan, hasForce, isUpdateOnly, gitOverrideFlags, hasGitOverride, payloadEnv, allowIgnoredAgents = false } = opts;
  if (!hasGitOverride) {
    const dotGitPath = path.join(repoRoot, '.git');
    const cachedKind = getCachedDotGitKind(dotGitPath);
    if (cachedKind === 'none') return;
    if (cachedKind === undefined) {
      const st = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
      const kind = st === undefined ? 'none' : classifyDotGitKind(st);
      if (st === undefined || !st.isSymbolicLink()) setCachedDotGitKind(dotGitPath, kind);
      if (kind === 'none') return;
    }
  }
  const statusArgs = [
    ...gitOverrideFlags,
    '-c', 'status.relativePaths=false',
    'status', '-z',
    ...(isUpdateOnly ? [] : ['-uall', ...(hasForce ? ['--ignored=traditional'] : [])]),
    ...(!hasFullRepoScan && targets.length > 0 ? ['--', ...targets] : []),
  ];
  const env = mergeGitEnv(payloadEnv);
  const res = spawnSync('git', statusArgs, { cwd: gitCwd, encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env });
  if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
    blockGitAdd('Pre-stage status scan failed while checking broad git add targets.', 'Stage explicit tracked paths instead of broad globs or directories.');
    return;
  }
  const parts = res.stdout.split('\0');
  const ignoredDirs: string[] = [];
  for (let i = 0; i < parts.length; ) {
    const part = parts[i];
    if (part === undefined || part.length === 0) { i++; continue; }
    const idxSt = part[0];
    const wtSt = part[1];
    if (isUpdateOnly && (idxSt === '?' || wtSt === '?' || idxSt === '!' || wtSt === '!')) { i += 1; continue; }
    const filepath = part.substring(3);
    const isIgnoredForce = hasForce && idxSt === '!' && wtSt === '!';
    if (idxSt !== 'D' && wtSt !== 'D') {
      if (isPrivateRuntimePath(filepath) || isSensitiveSecretPath(filepath) || (!allowIgnoredAgents && isIgnoredForce && AGENTS_PATH_RE.test(filepath))) {
        blockGitAdd(`Refusing broad 'git add': matches sensitive or private path '${sanitizeBannerToken(filepath)}'.`, 'Add secrets/scratch to .gitignore and stage explicit tracked paths only.');
      }
      // [INVARIANT]: git status -z --ignored=traditional collapses ignored dirs to trailing-slash '!! dir/' (needing ls-files expansion) and emits two NUL records for R/C.
      if (isIgnoredForce && filepath.endsWith('/')) ignoredDirs.push(filepath);
    }
    i += idxSt === 'R' || idxSt === 'C' || wtSt === 'R' || wtSt === 'C' ? 2 : 1;
  }
  if (ignoredDirs.length > 0) scanCollapsedIgnoredDirs(ignoredDirs, repoRoot, gitOverrideFlags, env, allowIgnoredAgents);
}
