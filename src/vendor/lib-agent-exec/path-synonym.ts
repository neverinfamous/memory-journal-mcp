// @ts-nocheck
import path from 'node:path';
import { BUILD_TO_SRC_SWAPS, DIRECTORY_SYNONYMS, cachedDirentMap, isDirectoryPath, statPathKind, type PathProbeCache } from './path-healer.js';
import { getFileCandidates } from './path-neighbor-candidates.js';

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

function nestedSynonymHit(current: string, syn: string, remaining: string[], allowDirectories: boolean, cache?: PathProbeCache): string | null {
  if (remaining.length === 0) return null;
  const candidateFull = path.join(current, syn, ...remaining);
  return resolvePathWithDirectorySynonyms(candidateFull, allowDirectories, cache)
    ?? uniqueDirectNeighbor(candidateFull, allowDirectories, cache);
}

function resolveSegmentSynonyms(current: string, synonyms: readonly string[], remaining: string[], allowDirectories: boolean, cache?: PathProbeCache): string | null {
  if (cache !== undefined) cachedDirentMap(current, cache);
  const validSynDirs: string[] = [];
  for (const syn of synonyms) {
    const exact = exactSynonymHit(current, syn, remaining, allowDirectories, cache);
    if (exact.hit !== null) return exact.hit;
    if (exact.baseIsDir) validSynDirs.push(syn);
  }
  for (const syn of validSynDirs) {
    const nested = nestedSynonymHit(current, syn, remaining, allowDirectories, cache);
    if (nested !== null) return nested;
  }
  return null;
}

export function resolvePathWithDirectorySynonyms(resolvedPath: string, allowDirectories = false, cache?: PathProbeCache): string | null {
  if (isExistingAllowed(resolvedPath, allowDirectories, cache)) return resolvedPath;
  const parentDir = path.dirname(resolvedPath);
  if (statPathKind(parentDir, cache) !== null) {
    if (!allowDirectories) return null;
    const base = path.basename(resolvedPath).toLowerCase();
    const synonyms = Object.hasOwn(DIRECTORY_SYNONYMS, base) ? DIRECTORY_SYNONYMS[base] ?? [] : [];
    if (synonyms.length === 0) return null;
    if (cache !== undefined) cachedDirentMap(parentDir, cache);
    for (const syn of synonyms) {
      const candidate = path.join(parentDir, syn);
      if (isDirectoryPath(candidate, cache)) return candidate;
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
    if (parent === current) break;
    current = parent;
  }
  const idx = Math.max(0, segments.length - missingCount);
  const seg = segments[idx];
  if (seg === undefined) return null;
  const remaining = segments.slice(idx + 1);
  if (remaining.length === 0 && !allowDirectories) return null;
  const lowerSeg = seg.toLowerCase();
  const synonyms = Object.hasOwn(DIRECTORY_SYNONYMS, lowerSeg) ? DIRECTORY_SYNONYMS[lowerSeg] ?? [] : [];
  if (synonyms.length === 0) return null;
  return resolveSegmentSynonyms(current, synonyms, remaining, allowDirectories, cache);
}

const COMPILED_JS_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const BUILD_SRC_ANY_RE = /[\\/](?:dist|build|out|src)[\\/]/i;

function firstSwapHit(resolvedPath: string, _regex: RegExp, from: string, toList: readonly string[], sep1: string, sep2: string, matchIdx: number, allowDirectories: boolean, cache?: PathProbeCache): string | null {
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

export function resolveBuildSrcSwap(resolvedPath: string, allowDirectories = false, cache?: PathProbeCache): string | null {
  if (!BUILD_SRC_ANY_RE.test(resolvedPath)) return null;
  const skipCompiledOutputs = allowDirectories || !COMPILED_JS_EXT_RE.test(resolvedPath);
  for (const [from, toList, regex] of getBuildSwapRegexes()) {
    const matchResult = resolvedPath.match(regex);
    const sep1 = matchResult?.[1];
    const sep2 = matchResult?.[2];
    if (sep1 === undefined || sep2 === undefined || matchResult?.index === undefined) continue;
    const isSrcToBuild = from.toLowerCase() === 'src';
    const eligibleToList = isSrcToBuild && skipCompiledOutputs
      ? toList.filter((to) => !BUILD_OUTPUT_DIRS.has(to.toLowerCase()))
      : toList;
    if (eligibleToList.length === 0) continue;
    if (cache !== undefined && matchResult.index >= 0) {
      const swapParent = path.dirname(resolvedPath.slice(0, matchResult.index + sep1.length + from.length));
      if (swapParent.length > 0) {
        cachedDirentMap(swapParent, cache);
      }
    }
    const hit = firstSwapHit(resolvedPath, regex, from, eligibleToList, sep1, sep2, matchResult.index, allowDirectories, cache);
    if (hit !== null) return hit;
  }
  return null;
}
