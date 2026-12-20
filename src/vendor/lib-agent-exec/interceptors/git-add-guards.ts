// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseBooleanShortCluster } from '../argv/argv-scanner.js';
import { GIT_ADD_SHORT_BOOL_CHARS } from '../argv/tool-specs.js';
import { convertToWindowsPath } from '../command-utils.js';
import type { ExecutionContext } from './types.js';
import {
  AGENTS_PATH_RE,
  GLOB_META_RE,
  PATHSPEC_FROM_FILE_RE,
  blockGitAdd,
  extractGitDirWorkTreeFlags,
  findGitRepoRoot,
  getCaseAwareEnvValue,
  guardPathspecFromFile,
  isPrivateRuntimePath,
  isSensitiveSecretPath,
  matchesGitLongOpt,
  mergeGitEnv,
  resolveAddRealpath,
  resolveEffectiveGitRepoRoot,
  scanBroadGitAddForBlockedPaths,
  stripGitPathspecMagic,
} from './git-add-broad-scan.js';
import { collectGitPathspecs, syncGitPayloadArgs } from './git-staged-deletions.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export { blockGitAdd, findGitRepoRoot };
export {
  collectGitPathspecs,
  findAlreadyStagedGitDeletions,
  healGitAddStagedDeletions,
  healGitRmStagedDeletions,
  isAlreadyStagedGitDeletion,
  syncGitPayloadArgs,
} from './git-staged-deletions.js';

/** [INTENT]: Keep in sync with commit.ts stale-lock threshold (5 minutes). */
export const STALE_INDEX_LOCK_MS = 5 * 60 * 1000;

const BROAD_ADD_GLOBS = new Set(['.', './', '..', '../', '.agents', '.agents/', '.agents/*', '.agents/**', '*', '**']);

export interface GitIgnoreProbe {
  ignored: boolean;
  pattern: string | null;
  sourceFile?: string | null;
}

/**
 * [INTENT]: Ask git (in the payload cwd) whether a path is ignored, and by which pattern.
 * Tracked files are never reported as ignored by `git check-ignore`.
 */
export function probeGitIgnore(
  cwd: string,
  target: string,
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>
): GitIgnoreProbe {
  try {
    const res = spawnSync('git', [...gitOverrideFlags, 'check-ignore', '-v', '--', target], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: mergeGitEnv(payloadEnv),
    });
    if (res.status !== 0 || typeof res.stdout !== 'string' || res.stdout.trim() === '') {
      return { ignored: false, pattern: null, sourceFile: null };
    }
    const meta = (res.stdout.split(/\r?\n/)[0] ?? '').split('\t')[0] ?? '';
    const patternMatch = meta.match(/^(.*?):\d+:(.*)$/);
    const sourceFile = patternMatch !== null && patternMatch[1] !== undefined ? patternMatch[1] : null;
    const pattern = patternMatch !== null && patternMatch[2] !== undefined ? patternMatch[2] : null;
    if (pattern !== null && pattern.startsWith('!')) {
      return { ignored: false, pattern, sourceFile };
    }
    return { ignored: true, pattern, sourceFile };
  } catch (err: unknown) {
    console.error(`[git-add-guards] git check-ignore failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ignored: false, pattern: null, sourceFile: null };
  }
}

const WHOLESALE_AGENTS_PATTERNS: ReadonlySet<string> = new Set([
  '.agents', '.agents/', '.agents/*', '.agents/**', '.agents/**/*',
]);

export function isWholesaleAgentsIgnore(pattern: string | null, sourceFile?: string | null): boolean {
  if (pattern === null) return false;
  const norm = pattern.trim().replace(/^\/+/, '').replace(/^\*\*\//, '');
  if (WHOLESALE_AGENTS_PATTERNS.has(norm)) return true;
  if (norm === '*' && typeof sourceFile === 'string') {
    const normSource = sourceFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return normSource === '.agents/.gitignore' || normSource.endsWith('/.agents/.gitignore');
  }
  const agentsIdx = norm.toLowerCase().lastIndexOf('/.agents');
  return agentsIdx !== -1 && WHOLESALE_AGENTS_PATTERNS.has(norm.slice(agentsIdx + 1));
}

function isContainedNormalizedPath(normCandidate: string, normBase: string, ignoreCase = process.platform === 'win32'): boolean {
  const cand = ignoreCase ? normCandidate.toLowerCase() : normCandidate;
  const base = ignoreCase ? normBase.toLowerCase() : normBase;
  if (cand === base) return true;
  if (cand.length <= base.length) return false;
  const sep = base.endsWith(path.sep) ? '' : path.sep;
  if (!cand.startsWith(base + sep)) return false;
  const rel = path.relative(base, cand);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function isSameFsPath(a: string, b: string, ignoreCase = process.platform === 'win32'): boolean {
  return ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const REGEX_META_ESCAPE_RE = /[.+^${}()|\\]/;
const GLOB_SEG_REGEX_CACHE = new Map<string, RegExp | null>();
const MAX_GLOB_SEG_CACHE_SIZE = 64;

function compileGlobSegmentRegex(seg: string): RegExp | null {
  const cached = GLOB_SEG_REGEX_CACHE.get(seg);
  if (cached !== undefined) return cached;
  let regexSrc = '^';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i] ?? '';
    if (ch === '*') { if (!regexSrc.endsWith('.*')) regexSrc += '.*'; }
    else if (ch === '?') regexSrc += '.';
    else if (ch === '[') {
      const close = seg.indexOf(']', i + 1);
      if (close !== -1) {
        const inner = seg.slice(i + 1, close);
        regexSrc += `[${inner.startsWith('!') ? `^${inner.slice(1)}` : inner}]`;
        i = close;
        continue;
      }
      regexSrc += '\\[';
    } else regexSrc += REGEX_META_ESCAPE_RE.test(ch) ? `\\${ch}` : ch;
  }
  let compiled: RegExp | null = null;
  try { compiled = new RegExp(`${regexSrc}$`, 'i'); }
  catch (err: unknown) { console.error(`⚠️ Invalid glob segment pattern '${sanitizeBannerToken(seg)}': ${err instanceof Error ? err.message : String(err)}`); }
  if (GLOB_SEG_REGEX_CACHE.size >= MAX_GLOB_SEG_CACHE_SIZE) GLOB_SEG_REGEX_CACHE.clear();
  GLOB_SEG_REGEX_CACHE.set(seg, compiled);
  return compiled;
}

function globSegmentMatches(targetName: string, seg: string): boolean {
  if (!GLOB_META_RE.test(seg)) return seg.toLowerCase() === targetName.toLowerCase();
  const re = compileGlobSegmentRegex(seg);
  return re !== null ? re.test(targetName) : true;
}

function isWildcardTargetingAgents(posixRelFromRoot: string): boolean {
  const clean = posixRelFromRoot.startsWith('./') ? posixRelFromRoot.slice(2) : posixRelFromRoot;
  const slashIdx = clean.indexOf('/');
  const firstSeg = slashIdx === -1 ? clean : clean.slice(0, slashIdx);
  if (firstSeg.toLowerCase() === '.agents') return slashIdx !== -1 && GLOB_META_RE.test(clean.slice(slashIdx + 1));
  return GLOB_META_RE.test(firstSeg) && globSegmentMatches('.agents', firstSeg);
}

function getLastPathSeg(rawPath: string): string {
  let end = rawPath.length;
  while (end > 0 && (rawPath[end - 1] === '/' || rawPath[end - 1] === '\\')) end--;
  return rawPath.slice(Math.max(rawPath.lastIndexOf('/', end - 1), rawPath.lastIndexOf('\\', end - 1)) + 1, end);
}

const ADD_SPEC_QUOTES_RE = /^['"]|['"]$/g;
const ADD_REL_BSLASH_RE = /\\/g;

function probePrivateStateInDir(dirPath: string): 'missing' | 'clean' | 'private' {
  const baseName = path.basename(dirPath).toLowerCase();
  const agentsDir = baseName === '.agents' ? dirPath : path.join(dirPath, '.agents');
  try {
    const entries = fs.readdirSync(agentsDir);
    const hasPrivate = entries.some((entryName) => {
      const nameLower = entryName.toLowerCase();
      return nameLower === 'scratch' || nameLower === 'cache' || nameLower.endsWith('issues.jsonl');
    });
    return hasPrivate ? 'private' : 'clean';
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`WARN: failed inspecting '${sanitizeBannerToken(agentsDir)}': ${msg}`);
    return 'clean';
  }
}

function guardBroadAgentsForceAdd(
  rawLabel: string,
  repoRoot: string,
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>,
  preProbes?: ReadonlyMap<string, GitIgnoreProbe>,
): ReadonlyMap<string, GitIgnoreProbe> | undefined {
  const rootAgentsDir = path.resolve(repoRoot, '.agents');
  const stateProbe = probePrivateStateInDir(rootAgentsDir);
  if (stateProbe === 'private') {
    blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': '.agents' contains scratch/cache directories or *issues.jsonl logs.`, `Remove '${sanitizeBannerToken(rawLabel)}' from 'git add -f'. Stage explicit tracked paths only.`);
  }
  if (stateProbe === 'clean') {
    const probes = preProbes !== undefined && preProbes.has('.agents')
      ? preProbes
      : probeGitIgnoreBatch(repoRoot, ['.agents', '.agents/.gitignore'], gitOverrideFlags, payloadEnv);
    const dirProbe = probes.get('.agents');
    const childProbe = (dirProbe !== undefined && dirProbe.ignored) ? dirProbe : probes.get('.agents/.gitignore');
    if (childProbe !== undefined && childProbe.ignored && isWholesaleAgentsIgnore(childProbe.pattern, childProbe.sourceFile)) {
      blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': this repo ignores '.agents/' wholesale (${sanitizeBannerToken(childProbe.pattern ?? '.agents/')}), so its agent tooling must stay out of git.`, `Remove '${sanitizeBannerToken(rawLabel)}' from 'git add -f'. Stage explicit tracked paths only.`);
    }
    return probes;
  }
  return undefined;
}

export function probeGitIgnoreBatch(
  cwd: string,
  targets: readonly string[],
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>
): Map<string, GitIgnoreProbe> {
  const result = new Map<string, GitIgnoreProbe>();
  if (targets.length === 0) return result;
  try {
    const res = spawnSync('git', [...gitOverrideFlags, 'check-ignore', '-v', '-z', '--stdin'], {
      cwd,
      encoding: 'utf8',
      input: `${targets.join('\0')}\0`,
      timeout: 10000,
      windowsHide: true,
      env: mergeGitEnv(payloadEnv),
    });
    if (res.status !== 0 || typeof res.stdout !== 'string' || res.stdout.length === 0) return result;
    const fields = res.stdout.split('\0');
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const sourceFile = fields[i] ?? null;
      const pattern = fields[i + 2] ?? null;
      const pathname = fields[i + 3];
      if (pathname !== undefined && pathname.length > 0) {
        result.set(pathname, { ignored: pattern !== null && !pattern.startsWith('!'), pattern, sourceFile });
      }
    }
  } catch (err: unknown) {
    console.error(`[git-add-guards] git check-ignore batch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

interface PendingAgentsProbe {
  rawSpec: string;
  probeRoot: string;
  probeTarget: string;
  isWildcardOrRootGlob: boolean;
}

function evaluateAgentsIgnoreProbes(
  agentsProbes: readonly PendingAgentsProbe[],
  repoRoot: string,
  hasForce: boolean,
  gitOverrideFlags: readonly string[],
  payloadEnv: Record<string, string | undefined> | undefined,
  preRootProbes?: ReadonlyMap<string, GitIgnoreProbe>,
): boolean {
  if (agentsProbes.length === 0) return false;
  const probesByRoot = new Map<string, string[]>();
  for (const item of agentsProbes) {
    if (item.probeRoot === repoRoot && preRootProbes !== undefined && (preRootProbes.has(item.probeTarget) || item.probeTarget === '.agents' || item.probeTarget === '.agents/.gitignore')) continue;
    const list = probesByRoot.get(item.probeRoot) ?? [];
    list.push(item.probeTarget);
    probesByRoot.set(item.probeRoot, list);
  }
  const probeResultsByRoot = new Map<string, Map<string, GitIgnoreProbe>>();
  if (preRootProbes !== undefined) probeResultsByRoot.set(repoRoot, new Map(preRootProbes));
  for (const [probeRoot, targets] of probesByRoot) {
    const batchMap = probeGitIgnoreBatch(probeRoot, targets, gitOverrideFlags, payloadEnv);
    const existing = probeResultsByRoot.get(probeRoot);
    if (existing !== undefined) { for (const [k, v] of batchMap) existing.set(k, v); }
    else probeResultsByRoot.set(probeRoot, batchMap);
  }
  let anyIgnoredAgents = false;
  for (const item of agentsProbes) {
    const rootProbes = probeResultsByRoot.get(item.probeRoot);
    const probe = rootProbes?.get(item.probeTarget) ?? { ignored: false, pattern: null, sourceFile: null };
    if (probe.ignored && isWholesaleAgentsIgnore(probe.pattern, probe.sourceFile)) {
      blockGitAdd(`Refusing to ${hasForce ? 'force-add' : 'add'} '${sanitizeBannerToken(item.rawSpec)}': this repo ignores '.agents/' wholesale (${sanitizeBannerToken(probe.pattern ?? '.agents/')}), so its agent tooling must stay out of git.`, `Remove '${sanitizeBannerToken(item.rawSpec)}' from 'git add' (and drop -f). Stage explicit tracked paths only.`);
      return false;
    }
    if (probe.ignored) {
      if (!hasForce && item.isWildcardOrRootGlob) {
        guardBroadAgentsForceAdd(item.rawSpec, repoRoot, gitOverrideFlags, payloadEnv, item.probeRoot === repoRoot ? rootProbes : undefined);
        return false;
      }
      anyIgnoredAgents = true;
    }
  }
  return anyIgnoredAgents;
}

const MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const TRAILING_SLASHES_RE = /\/+$/;

interface AddSpecScanState {
  repoRoot: string;
  normRepoRoot: string;
  gitCwd: string;
  rootAgentsDir: string;
  normRootAgentsDir: string;
  hasForce: boolean;
  getCachedRealpath: (p: string) => string | null;
  getCachedIsDir: (p: string, origAbs?: string) => boolean;
  ensureAgentsForceGuarded: (label: string) => void;
  broadScanTargets: string[];
  agentsProbes: PendingAgentsProbe[];
  hasFullRepoScan: boolean;
  hasIcasePathspecs: boolean;
  anyBroadOrWildcard: boolean;
  hasNonAgentsPath: boolean;
  hasPositivePath: boolean;
  hasExcludedPath: boolean;
}

function processAddPathSpec(rawSpec: string, state: AddSpecScanState): void {
  const magic = stripGitPathspecMagic(rawSpec);
  if (magic.isExcluded) { state.hasExcludedPath = true; return; }
  state.hasPositivePath = true;
  const baseDir = magic.isTopRooted ? state.repoRoot : state.gitCwd;
  const posixNorm = path.posix.normalize(magic.cleaned);
  const fsSpec = process.platform === 'win32' && MNT_PREFIX_RE.test(posixNorm) ? convertToWindowsPath(posixNorm) : posixNorm;
  const absResolved = path.resolve(baseDir, fsSpec);
  const checkPosix = posixNorm !== rawSpec;
  const checkAbs = absResolved !== rawSpec && absResolved !== posixNorm;
  const blockPrivate = (): void => blockGitAdd(`Refusing to ${state.hasForce ? 'force-add' : 'add'} '${sanitizeBannerToken(rawSpec)}': scratch/cache directories and *issues.jsonl logs are private runtime state.`, `Remove '${sanitizeBannerToken(rawSpec)}' from 'git add' (and drop -f). Stage explicit tracked paths only.`);
  const blockSecret = (): void => blockGitAdd(`Refusing to ${state.hasForce ? 'force-add' : 'add'} '${sanitizeBannerToken(rawSpec)}': secrets/env/private key files must never be staged.`, `Remove '${sanitizeBannerToken(rawSpec)}' from 'git add'.`);
  if (isPrivateRuntimePath(rawSpec) || (checkPosix && isPrivateRuntimePath(posixNorm)) || (checkAbs && isPrivateRuntimePath(absResolved))) {
    blockPrivate();
    return;
  }
  const segRaw = getLastPathSeg(rawSpec);
  const segPosix = checkPosix ? getLastPathSeg(posixNorm) : segRaw;
  const segAbs = checkAbs ? getLastPathSeg(absResolved) : segPosix;
  if (isSensitiveSecretPath(rawSpec) || (checkPosix && segPosix !== segRaw && isSensitiveSecretPath(posixNorm))
    || (checkAbs && segAbs !== segRaw && segAbs !== segPosix && isSensitiveSecretPath(absResolved))) {
    blockSecret();
    return;
  }
  const hasGlobMeta = GLOB_META_RE.test(magic.cleaned);
  const realResolved = hasGlobMeta || magic.hasNonLiteralMagic ? null : state.getCachedRealpath(absResolved);
  const checkReal = realResolved !== null && realResolved !== absResolved;
  if (checkReal && isPrivateRuntimePath(realResolved)) {
    blockPrivate();
    return;
  }
  const segReal = checkReal ? getLastPathSeg(realResolved) : segAbs;
  if (checkReal && segReal !== segRaw && segReal !== segPosix && segReal !== segAbs && isSensitiveSecretPath(realResolved)) {
    blockSecret();
    return;
  }
  let cachedDirFlag: boolean | undefined;
  const isDirTarget = (): boolean => (cachedDirFlag ??= realResolved !== null && state.getCachedIsDir(realResolved, absResolved));
  const normAbs = process.platform === 'win32' ? absResolved.toLowerCase() : absResolved;
  if (isSameFsPath(absResolved, state.repoRoot) || isContainedNormalizedPath(state.normRepoRoot, normAbs)) {
    state.hasFullRepoScan = true;
  } else if (!state.hasFullRepoScan && (hasGlobMeta || magic.hasNonLiteralMagic || isDirTarget() || (state.hasIcasePathspecs && magic.cleaned.length > 0))) {
    const targetSpec = magic.hasNonLiteralMagic ? rawSpec.trim().replace(ADD_SPEC_QUOTES_RE, '') : (magic.isTopRooted ? `:/${magic.cleaned}` : magic.cleaned);
    state.broadScanTargets.push(targetSpec);
  }
  const normRel = posixNorm.replace(TRAILING_SLASHES_RE, '');
  const relToRoot = path.relative(state.repoRoot, absResolved).replace(ADD_REL_BSLASH_RE, '/');
  const isWildcardAgents = isWildcardTargetingAgents(relToRoot);
  const ignoreCase = state.hasIcasePathspecs || process.platform === 'win32';
  const isAgentsDir = isSameFsPath(absResolved, state.rootAgentsDir, ignoreCase) || (checkReal && isSameFsPath(realResolved, state.rootAgentsDir, ignoreCase));
  const normReal = checkReal ? (ignoreCase ? realResolved.toLowerCase() : realResolved) : '';
  const inAgentsDir = isContainedNormalizedPath(normAbs, state.normRootAgentsDir, ignoreCase) || (checkReal && isContainedNormalizedPath(normReal, state.normRootAgentsDir, ignoreCase));
  const isWildcardOrRootGlob = BROAD_ADD_GLOBS.has(normRel) || BROAD_ADD_GLOBS.has(posixNorm) || isWildcardAgents;
  const isBroadOrWildcard = isWildcardOrRootGlob || isSameFsPath(absResolved, state.repoRoot) || isAgentsDir || isContainedNormalizedPath(state.normRootAgentsDir, normAbs) || (inAgentsDir && isDirTarget());
  if (isBroadOrWildcard) state.anyBroadOrWildcard = true;
  if (state.hasForce && isBroadOrWildcard) state.ensureAgentsForceGuarded(rawSpec);
  const isAgents = AGENTS_PATH_RE.test(rawSpec) || (checkPosix && AGENTS_PATH_RE.test(posixNorm)) || inAgentsDir || isWildcardAgents;
  if (!isAgents) { state.hasNonAgentsPath = true; return; }
  const canProbeFromRoot = relToRoot.length > 0 && !relToRoot.startsWith('..');
  state.agentsProbes.push({ rawSpec, probeRoot: canProbeFromRoot ? state.repoRoot : baseDir, probeTarget: canProbeFromRoot ? relToRoot : magic.cleaned, isWildcardOrRootGlob });
}

function createGitAddDirProbe(lstatCache: Map<string, fs.Stats | null>): (p: string, origAbs?: string) => boolean {
  const isDirCache = new Map<string, boolean>();
  return (p: string, origAbs?: string): boolean => {
    let val = isDirCache.get(p);
    if (val === undefined) {
      let lst = lstatCache.get(p) ?? (origAbs !== undefined ? lstatCache.get(origAbs) : undefined);
      if (lst === undefined) {
        lst = fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
        lstatCache.set(p, lst);
      }
      val = lst === null ? false : (!lst.isSymbolicLink() ? lst.isDirectory() : fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true);
      isDirCache.set(p, val);
    }
    return val;
  };
}

const TRUTHY_ENV_VALS: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);

export function healGitAddForceFlag(
  ctx: ExecutionContext, gitCwd: string, addIdx: number, preResolvedRepoRoot?: string,
  preOverrides?: ReturnType<typeof extractGitDirWorkTreeFlags>,
  preCollectedPathspecs?: ReadonlyArray<{ offset: number; value: string }>,
  preLstatCache?: Map<string, fs.Stats | null>,
): void {
  if (addIdx === -1) return;
  const { flags: gitOverrideFlags, hasGitOverride, workTreeOverride } = preOverrides ?? extractGitDirWorkTreeFlags(ctx.args.slice(0, addIdx), ctx.payload.env, gitCwd);
  const repoRoot = !hasGitOverride && workTreeOverride === undefined && preResolvedRepoRoot !== undefined
    ? preResolvedRepoRoot
    : resolveEffectiveGitRepoRoot(gitCwd, gitOverrideFlags, hasGitOverride, ctx.payload.env, workTreeOverride, findGitRepoRoot);
  const rootAgentsDir = path.resolve(repoRoot, '.agents');
  let hasForce = false;
  let hasBroadAll = false;
  let hasUpdateFlag = false;
  for (let i = addIdx + 1; i < ctx.args.length; i++) {
    const a = ctx.args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (PATHSPEC_FROM_FILE_RE.test(a)) {
      blockGitAdd("Refusing 'git add --pathspec-from-file': reading pathspecs externally bypasses pre-stage secret and scratch checks.", "Pass explicit tracked file paths directly to 'git add'.");
    }
    const shortCluster = parseBooleanShortCluster(a, GIT_ADD_SHORT_BOOL_CHARS);
    if (!hasForce && (matchesGitLongOpt(a, '--force', 3) || (shortCluster?.has('f') ?? false))) hasForce = true;
    if (!hasBroadAll && (matchesGitLongOpt(a, '--all', 3) || matchesGitLongOpt(a, '--no-ignore-removal', 13) || matchesGitLongOpt(a, '--ignore-removal', 10) || (shortCluster?.has('A') ?? false))) hasBroadAll = true;
    if (!hasUpdateFlag && (matchesGitLongOpt(a, '--update', 3) || matchesGitLongOpt(a, '--renormalize', 5) || (shortCluster?.has('u') ?? false))) hasUpdateFlag = true;
  }
  let agentsForceGuarded = false;
  let cachedRootForceProbes: ReadonlyMap<string, GitIgnoreProbe> | undefined;
  const ensureAgentsForceGuarded = (label: string): void => {
    if (agentsForceGuarded) return;
    agentsForceGuarded = true;
    cachedRootForceProbes = guardBroadAgentsForceAdd(label, repoRoot, gitOverrideFlags, ctx.payload.env);
  };
  if (hasForce && hasBroadAll) ensureAgentsForceGuarded('-A');
  const paths = (preCollectedPathspecs ?? collectGitPathspecs(ctx.args.slice(addIdx + 1))).map(s => s.value);
  const realpathCache = new Map<string, string | null>();
  const parentRealpathCache = new Map<string, string | null>();
  const lstatCache = preLstatCache ?? new Map<string, fs.Stats | null>();
  const state: AddSpecScanState = {
    repoRoot,
    normRepoRoot: process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot,
    gitCwd, rootAgentsDir,
    normRootAgentsDir: process.platform === 'win32' ? rootAgentsDir.toLowerCase() : rootAgentsDir,
    hasForce,
    getCachedRealpath: (p: string): string | null => resolveAddRealpath(p, realpathCache, parentRealpathCache, lstatCache),
    getCachedIsDir: createGitAddDirProbe(lstatCache),
    ensureAgentsForceGuarded, broadScanTargets: [], agentsProbes: [],
    hasFullRepoScan: hasBroadAll || hasUpdateFlag,
    hasIcasePathspecs: gitOverrideFlags.includes('--icase-pathspecs') || TRUTHY_ENV_VALS.has((getCaseAwareEnvValue(ctx.payload.env, 'GIT_ICASE_PATHSPECS') ?? process.env['GIT_ICASE_PATHSPECS'] ?? '').trim().toLowerCase()),
    anyBroadOrWildcard: false, hasNonAgentsPath: false, hasPositivePath: false, hasExcludedPath: false,
  };
  for (const rawSpec of paths) processAddPathSpec(rawSpec, state);
  if (state.hasExcludedPath && !state.hasPositivePath) { state.anyBroadOrWildcard = true; state.broadScanTargets.push(...paths.map(p => p.trim().replace(ADD_SPEC_QUOTES_RE, ''))); if (hasForce) ensureAgentsForceGuarded(paths[0] ?? ':!'); }
  if (state.hasFullRepoScan || state.broadScanTargets.length > 0) {
    scanBroadGitAddForBlockedPaths({ gitCwd, repoRoot, targets: state.broadScanTargets, hasFullRepoScan: state.hasFullRepoScan, hasForce, isUpdateOnly: !hasBroadAll && hasUpdateFlag, gitOverrideFlags, hasGitOverride, payloadEnv: ctx.payload.env });
  }
  const anyIgnoredAgents = evaluateAgentsIgnoreProbes(state.agentsProbes, repoRoot, hasForce, gitOverrideFlags, ctx.payload.env, cachedRootForceProbes);
  if (paths.length > 0 && !hasForce && !state.hasNonAgentsPath && anyIgnoredAgents && !state.anyBroadOrWildcard) {
    scanBroadGitAddForBlockedPaths({
      gitCwd, repoRoot, targets: paths.map(p => p.trim().replace(ADD_SPEC_QUOTES_RE, '')),
      hasFullRepoScan: false, hasForce: true, isUpdateOnly: false,
      gitOverrideFlags, hasGitOverride, payloadEnv: ctx.payload.env, allowIgnoredAgents: true,
    });
    ctx.args.splice(addIdx + 1, 0, '-f');
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Injecting '-f' to 'git add' for '.agents' path(s) that git check-ignore reports as ignored... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

export function validateNonHostWslAddPaths(gitCwd: string, afterAdd: readonly string[]): void {
  guardPathspecFromFile(afterAdd);
  const normCwd = path.posix.normalize(gitCwd.replace(/\\/g, '/'));
  const blockMsg = (target: string): void => blockGitAdd(`Refusing to add '${sanitizeBannerToken(target)}': scratch/cache directories and *issues.jsonl logs are private runtime state.`, `Remove '${sanitizeBannerToken(target)}' from 'git add'. Stage explicit tracked paths only.`);
  if (isPrivateRuntimePath(gitCwd) || isPrivateRuntimePath(normCwd)) return blockMsg(gitCwd);
  for (const spec of collectGitPathspecs(afterAdd)) {
    const magic = stripGitPathspecMagic(spec.value);
    if (magic.isExcluded) continue;
    const normArg = path.posix.normalize(magic.cleaned);
    if (isPrivateRuntimePath(spec.value) || isPrivateRuntimePath(normArg) || isPrivateRuntimePath(path.posix.resolve(normCwd, normArg))) return blockMsg(spec.value);
    if (isSensitiveSecretPath(spec.value) || isSensitiveSecretPath(normArg)) return blockGitAdd(`Refusing to add '${sanitizeBannerToken(spec.value)}': secrets/env/private key files must never be staged.`, `Remove '${sanitizeBannerToken(spec.value)}' from 'git add'.`);
  }
}
