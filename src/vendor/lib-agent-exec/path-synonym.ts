// @ts-nocheck
import path from 'node:path';
import { BUILD_TO_SRC_SWAPS, DIRECTORY_SYNONYMS, cachedDirentMap, isDirectoryPath, normalizeMntPathForHost, statPathKind, type PathProbeCache } from './path-healer.js';
import { getFileCandidates } from './path-neighbor-candidates.js';
import { isCanonicalAbsPath, isPathContained, isRealPathContained } from './path-safety.js';

function resolveBoundaryCwd(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  return isCanonicalAbsPath(cwd) ? cwd : path.resolve(normalizeMntPathForHost(cwd));
}

function validateSynonymCandidate(candidate: string | null, boundaryCwd: string | undefined, cache?: PathProbeCache): string | null {
  if (candidate === null) return null;
  if (boundaryCwd === undefined) return candidate;
  return isRealPathContained(candidate, boundaryCwd, cache?.realpaths, cache) ? candidate : null;
}

const BUILD_OUTPUT_DIRS: ReadonlySet<string> = new Set(['dist', 'build', 'out']);

function isExistingAllowed(targetPath: string, allowDirectories: boolean, cache?: PathProbeCache): boolean {
  const kind = statPathKind(targetPath, cache);
  return kind === 'file' || (allowDirectories && kind === 'dir');
}

function uniqueDirectNeighbor(targetPath: string, allowDirectories: boolean, cache?: PathProbeCache): string | null {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  if (base.length === 0 || base === '.' || base === '..') return null;
  if (cachedDirentMap(dir, cache) === null) return null;
  const candidates = getFileCandidates(dir, base, allowDirectories, true, undefined, true, cache);
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function exactSynonymHit(current: string, syn: string, remaining: string[], allowDirectories: boolean, cache?: PathProbeCache): { baseIsDir: boolean; hit: string | null } {
  const candidateBase = path.join(current, syn);
  if (!isDirectoryPath(candidateBase, cache)) return { baseIsDir: false, hit: null };
  if (remaining.length === 0) return { baseIsDir: true, hit: allowDirectories ? candidateBase : null };
  const candidateFull = path.join(candidateBase, ...remaining);
  return { baseIsDir: true, hit: isExistingAllowed(candidateFull, allowDirectories, cache) ? candidateFull : null };
}

function nestedSynonymHit(current: string, syn: string, remaining: string[], allowDirectories: boolean, cache?: PathProbeCache, depth = 0, cwd?: string): string | null {
  if (remaining.length === 0 || depth >= 4) return null;
  const candidateFull = path.join(current, syn, ...remaining);
  return resolvePathWithDirectorySynonyms(candidateFull, allowDirectories, cache, depth + 1, cwd)
    ?? uniqueDirectNeighbor(candidateFull, allowDirectories, cache);
}

function resolveSegmentSynonyms(current: string, synonyms: readonly string[], remaining: string[], allowDirectories: boolean, cache?: PathProbeCache, depth = 0, cwd?: string): string | null {
  if (cache !== undefined) cachedDirentMap(current, cache);
  const validSynDirs: string[] = [];
  for (const syn of synonyms) {
    const exact = exactSynonymHit(current, syn, remaining, allowDirectories, cache);
    if (exact.hit !== null) return exact.hit;
    if (exact.baseIsDir) validSynDirs.push(syn);
  }
  for (const syn of validSynDirs) {
    const nested = nestedSynonymHit(current, syn, remaining, allowDirectories, cache, depth, cwd);
    if (nested !== null) return nested;
  }
  return null;
}

// [BOUNDARY]: Caps synonym recursion at `depth > 4`; optional `cwd` enforces lexical and realpath containment.
export function resolvePathWithDirectorySynonyms(resolvedPath: string, allowDirectories = false, cache?: PathProbeCache, depth = 0, cwd?: string): string | null {
  if (depth > 4) return null;
  const boundaryCwd = resolveBoundaryCwd(cwd);
  if (boundaryCwd !== undefined && !isPathContained(resolvedPath, boundaryCwd)) return null;
  if (isExistingAllowed(resolvedPath, allowDirectories, cache)) return validateSynonymCandidate(resolvedPath, boundaryCwd, cache);
  const parentDir = path.dirname(resolvedPath);
  if (statPathKind(parentDir, cache) !== null) {
    if (!allowDirectories) return null;
    const base = path.basename(resolvedPath).toLowerCase();
    const synonyms = Object.hasOwn(DIRECTORY_SYNONYMS, base) ? DIRECTORY_SYNONYMS[base] ?? [] : [];
    if (synonyms.length === 0) return null;
    if (cache !== undefined) cachedDirentMap(parentDir, cache);
    for (const syn of synonyms) {
      const candidate = path.join(parentDir, syn);
      if (isDirectoryPath(candidate, cache)) return validateSynonymCandidate(candidate, boundaryCwd, cache);
    }
    return null;
  }
  const root = path.parse(resolvedPath).root;
  const segments = resolvedPath.slice(root.length).split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return null;
  let missingCount = 1;
  let current = path.dirname(resolvedPath);
  while (current !== root && current.length > root.length) {
    if (statPathKind(current, cache) !== null) break;
    missingCount += 1;
    const parent = path.dirname(current);
    if (parent === current || (boundaryCwd !== undefined && !isPathContained(parent, boundaryCwd))) return null;
    current = parent;
  }
  if (boundaryCwd !== undefined && !isPathContained(current, boundaryCwd)) return null;
  const idx = Math.max(0, segments.length - missingCount);
  const seg = segments[idx];
  if (seg === undefined) return null;
  const remaining = segments.slice(idx + 1);
  if (remaining.length === 0 && !allowDirectories) return null;
  const lowerSeg = seg.toLowerCase();
  const synonyms = Object.hasOwn(DIRECTORY_SYNONYMS, lowerSeg) ? DIRECTORY_SYNONYMS[lowerSeg] ?? [] : [];
  if (synonyms.length === 0) return null;
  return validateSynonymCandidate(resolveSegmentSynonyms(current, synonyms, remaining, allowDirectories, cache, depth, cwd), boundaryCwd, cache);
}

const COMPILED_JS_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const BUILD_SRC_ANY_RE = /[\\/](?:dist|build|out|src)[\\/]/i;

function firstSwapHit(resolvedPath: string, from: string, toList: readonly string[], sep1: string, sep2: string, matchIdx: number, allowDirectories: boolean, cache?: PathProbeCache): string | null {
  const isSrcToBuild = from.toLowerCase() === 'src';
  const prefix = resolvedPath.slice(0, matchIdx) + sep1;
  const suffix = sep2 + resolvedPath.slice(matchIdx + sep1.length + from.length + sep2.length);
  for (const to of toList) {
    const swapped = prefix + to + suffix;
    const swappedRoot = swapped.slice(0, matchIdx + sep1.length + to.length);
    if (isSrcToBuild && BUILD_OUTPUT_DIRS.has(to.toLowerCase())) {
      // [INVARIANT]: Never hijack missing src/ directories or TS source files to compiled dist/build/out output.
      if (allowDirectories || !COMPILED_JS_EXT_RE.test(resolvedPath)) continue;
      if (isDirectoryPath(swappedRoot, cache) && statPathKind(swapped, cache) === 'file') return swapped;
      continue;
    }
    if (!isDirectoryPath(swappedRoot, cache)) continue;
    if (isExistingAllowed(swapped, allowDirectories, cache)) return swapped;
    if (isDirectoryPath(path.dirname(swapped), cache)) {
      const neighbor = uniqueDirectNeighbor(swapped, allowDirectories, cache);
      if (neighbor !== null) return neighbor;
    }
  }
  return null;
}

let cachedBuildSwapRegexes: ReadonlyArray<[string, readonly string[], RegExp]> | null = null;

function getBuildSwapRegexes(): ReadonlyArray<[string, readonly string[], RegExp]> {
  if (cachedBuildSwapRegexes === null) {
    cachedBuildSwapRegexes = Object.entries(BUILD_TO_SRC_SWAPS).map(
      ([from, toList]) => [from, toList, new RegExp(`([\\\\/])${from}([\\\\/])`, 'i')],
    );
  }
  return cachedBuildSwapRegexes;
}

// [BOUNDARY]: Swaps dist/build/out/src segments within optional `cwd` containment; skips src->build swaps for dirs/non-JS files.
export function resolveBuildSrcSwap(resolvedPath: string, allowDirectories = false, cache?: PathProbeCache, cwd?: string): string | null {
  const boundaryCwd = resolveBoundaryCwd(cwd);
  const targetPath = boundaryCwd !== undefined ? (isCanonicalAbsPath(resolvedPath) ? resolvedPath : path.resolve(resolvedPath)) : resolvedPath;
  if (boundaryCwd !== undefined && !isPathContained(targetPath, boundaryCwd)) return null;
  const relStart = boundaryCwd !== undefined ? (boundaryCwd.endsWith(path.sep) ? boundaryCwd.length - 1 : boundaryCwd.length) : 0;
  const searchSlice = targetPath.slice(relStart);
  if (!BUILD_SRC_ANY_RE.test(searchSlice)) return null;
  const skipCompiledOutputs = allowDirectories || !COMPILED_JS_EXT_RE.test(targetPath);
  for (const [from, toList, regex] of getBuildSwapRegexes()) {
    const matchResult = searchSlice.match(regex);
    const sep1 = matchResult?.[1];
    const sep2 = matchResult?.[2];
    if (sep1 === undefined || sep2 === undefined || matchResult?.index === undefined) continue;
    const actualIdx = relStart + matchResult.index;
    const isSrcToBuild = from.toLowerCase() === 'src';
    const eligibleToList = isSrcToBuild && skipCompiledOutputs
      ? toList.filter((to) => !BUILD_OUTPUT_DIRS.has(to.toLowerCase()))
      : toList;
    if (eligibleToList.length === 0) continue;
    if (cache !== undefined && actualIdx >= 0) {
      const swapParent = path.dirname(targetPath.slice(0, actualIdx + sep1.length + from.length));
      if (swapParent.length > 0 && (eligibleToList.length > 1 || cache.dirents.has(swapParent))) {
        cachedDirentMap(swapParent, cache);
      }
    }
    const hit = validateSynonymCandidate(firstSwapHit(targetPath, from, eligibleToList, sep1, sep2, actualIdx, allowDirectories, cache), boundaryCwd, cache);
    if (hit !== null) return hit;
  }
  return null;
}
