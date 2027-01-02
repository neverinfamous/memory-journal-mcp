// @ts-nocheck
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnvironment } from '../environment.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export const AGENTS_PATH_RE = /(?:^|[\\/])\.agents(?:[\\/]|$)/i;
export const PRIVATE_PATH_RE = /(?:^|[\\/])\.agents[\\/](?:scratch|cache)(?:[\\/]|$)|issues\.jsonl$/i;
export const GLOB_META_RE = /[*?[\]]/;
export const PATHSPEC_FROM_FILE_RE = /^--pathspec-fr[a-z-]*(?:=|$)/;

// [INVARIANT]: Profile-suffixed templates (`.env.production.example`, `.env.local.template`) carry placeholders, not secrets.
const SAFE_ENV_SUFFIX_RE = /\.(?:example|sample|template|schema)$/i;

const SAFE_ENV_BASENAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
]);
const PRIVATE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx)$/;
const PRIVATE_KEY_NAMES: ReadonlySet<string> = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const SECRET_GLOB_RE = /^(?:\*\.env(?:\.[^/]*)?|\*?\.env\*|\*?\.env\.[^*]*\*|\*?secrets\.env\*?|\*?id_(?:rsa|ed25519|ecdsa|dsa)\*?|\*\.(?:pem|key|p12|pfx)\*?)$/;

export function blockGitAdd(hint: string, fix: string): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. ${fix} Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  exitBlockedInterceptor(1);
}

import {
  deleteCachedDotGitKind,
  findGitRepoRoot,
  getCachedDotGitKind,
  resolveAddRealpath,
  setCachedDotGitKind,
  tryRealpath,
  safeLstatDotGit,
  classifyDotGitKind,
} from './git-repo-probes.js';
export {
  deleteCachedDotGitKind,
  findGitRepoRoot,
  getCachedDotGitKind,
  resolveAddRealpath,
  setCachedDotGitKind,
  tryRealpath,
};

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

// [INVARIANT]: Strips Win32 trailing dots/spaces to defeat normalization bypasses (e.g. `.env.`, `secrets.env `).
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
  if ((basename === '.env' || basename.startsWith('.env.')) && !SAFE_ENV_BASENAMES.has(basename) && !SAFE_ENV_SUFFIX_RE.test(basename)) {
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
    ? resolveCaseAwareEnvValue(payloadEnv, rhs)
    : rhs;
  const rawVal = typeof envVal === 'string' ? envVal : '';
  if (rawVal.length === 0) return undefined;
  return baseCwd !== undefined && !path.isAbsolute(rawVal) ? path.resolve(baseCwd, rawVal) : rawVal;
}

const SKIP_TOP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '--attr-source', '--namespace', '--super-prefix',
]);

export function resolveCaseAwareEnvValue(
  env: Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (env === undefined) return process.env[name];
  if (env === process.env) return process.env[name];
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform === 'win32') {
    const upper = name.toUpperCase();
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === upper) return env[k];
    }
  }
  return process.env[name];
}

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
  const wtEnv = resolveCaseAwareEnvValue(payloadEnv, 'GIT_WORK_TREE');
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
    }
    for (const file of res.stdout.split('\0')) {
      if (!file) continue;
      if (isPrivateRuntimePath(file) || isSensitiveSecretPath(file) || (!allowIgnoredAgents && AGENTS_PATH_RE.test(file))) {
        blockGitAdd(`Refusing broad 'git add -f': ignored directory contains sensitive or private path '${sanitizeBannerToken(file)}'.`, 'Remove -f and stage explicit tracked paths only.');
      }
    }
  }
}

// [BOUNDARY]: Fails closed on `git status -z` errors and blocks private runtime, sensitive secret, or ignored `.agents` paths (including collapsed ignored dirs).
export function scanBroadGitAddForBlockedPaths(opts: BroadGitAddScanOptions): void {
  const { gitCwd, repoRoot, targets, hasFullRepoScan, hasForce, isUpdateOnly, gitOverrideFlags, hasGitOverride, payloadEnv, allowIgnoredAgents = false } = opts;
  if (!hasGitOverride) {
    const dotGitPath = path.join(repoRoot, '.git');
    const cachedKind = getCachedDotGitKind(dotGitPath);
    if (cachedKind === 'none') return;
    if (cachedKind === undefined) {
      const st = safeLstatDotGit(dotGitPath);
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
