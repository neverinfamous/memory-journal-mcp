// @ts-nocheck
import { type Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CANDIDATE_EXTENSIONS,
  JS_MODULE_EXTS,
  TS_MODULE_EXTS,
  cachedDirentMap,
  cachedReaddirSync,
  isFileSystemRoot,
  isIgnoredEntryName,
  isRepositoryRoot,
  normalizedEntryKey,
  normalizeMntPathForHost,
  statPathKind,
  type PathProbeCache,
} from './path-healer.js';
import { getFileCandidates } from './path-neighbor-candidates.js';
import { isCanonicalAbsPath, isPathContained, isRealPathContained } from './path-safety.js';

const PREFERRED_DIRS: ReadonlySet<string> = new Set(['tools', 'src', 'handlers', 'lib']);
const TRIAL_EXTS = ['.ts', '.js', '.mjs', '.tsx', '.jsx', '.json'] as const;
const GENERIC_CROSS_MODULE_STEMS: ReadonlySet<string> = new Set([
  'index', 'types', 'type', 'schema', 'schemas', 'utils', 'util', 'helpers', 'helper',
  'config', 'constants', 'common', 'shared', 'errors', 'error', 'models', 'model',
  'interfaces', 'interface', 'adapter', 'client', 'server', 'main', 'app', 'core',
  'base', 'test', 'tests', '__tests__', 'spec', 'specs',
  'lib', 'src', 'dist', 'build', 'out', 'scripts', 'bin', 'docs', 'doc',
]);

function uniqueCandidate(candidates: string[]): string | null {
  if (candidates.length === 1 && candidates[0] !== undefined) return candidates[0];
  return null;
}

function directoryMatchesStem(matchPath: string, fileBase: string): boolean {
  const dirName = path.basename(path.dirname(matchPath)).toLowerCase();
  return dirName === fileBase || dirName === `${fileBase}s` || dirName.startsWith(fileBase) || fileBase.startsWith(dirName);
}

function pickUniqueMatch(matches: string[], filename: string): string | null {
  if (matches.length === 1) return matches[0] ?? null;
  if (matches.length < 2) return null;
  const fileBase = path.parse(filename).name.toLowerCase();
  let preferred = matches.filter((matchPath) => directoryMatchesStem(matchPath, fileBase));
  if (preferred.length === 0) {
    preferred = matches.filter((matchPath) => PREFERRED_DIRS.has(path.basename(path.dirname(matchPath)).toLowerCase()));
  }
  if (preferred.length === 1 && preferred[0] !== undefined) return preferred[0];
  return null;
}

// [INVARIANT]: Gate SUBDIR_CACHE materialization behind a 2nd-visit WeakSet check so 1st-visit scans skip WeakMap cache population.
const SUBDIR_SEEN = new WeakSet<readonly Dirent[]>();
const SUBDIR_CACHE = new WeakMap<readonly Dirent[], readonly Dirent[]>();

function collectNonIgnoredSubdirs(entries: readonly Dirent[]): Dirent[] {
  const out: Dirent[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !isIgnoredEntryName(entry.name, false) && entry.name !== 'skills') out.push(entry);
  }
  return out;
}

function getCachedSubdirs(entries: readonly Dirent[]): readonly Dirent[] {
  const cached = SUBDIR_CACHE.get(entries);
  if (cached !== undefined) return cached;
  const subdirs = collectNonIgnoredSubdirs(entries);
  if (SUBDIR_SEEN.has(entries)) SUBDIR_CACHE.set(entries, subdirs);
  else SUBDIR_SEEN.add(entries);
  return subdirs;
}

function hasNonIgnoredSubdir(entries: readonly Dirent[]): boolean {
  const cached = SUBDIR_CACHE.get(entries);
  if (cached !== undefined) return cached.length > 0;
  for (const entry of entries) {
    if (entry.isDirectory() && !isIgnoredEntryName(entry.name, false) && entry.name !== 'skills') return true;
  }
  return false;
}

interface ShallowBudget {
  visited: number;
  readonly max: number;
}

const SHALLOW_MAX_DIRS = 48;

function hasRepoRootEntry(entries: readonly Dirent[], dir: string, cache?: PathProbeCache): boolean {
  const isWin = process.platform === 'win32';
  for (const entry of entries) {
    const name = isWin ? entry.name.toLowerCase() : entry.name;
    if (name !== '.git' && name !== '.agents') continue;
    if (entry.isFile() || entry.isDirectory()) return true;
    if (statPathKind(path.join(dir, entry.name), cache) !== null) return true;
  }
  return false;
}

function collectChildMatches(rootDir: string, filename: string, allowDirectories: boolean, cache?: PathProbeCache, budget: ShallowBudget = { visited: 0, max: SHALLOW_MAX_DIRS }, allowSynonyms = true): string[] {
  const matches: string[] = [];
  if (budget.visited >= budget.max) return matches;
  budget.visited += 1;
  const entries = cachedReaddirSync(rootDir, cache);
  if (entries === null) return matches;
  for (const entry of getCachedSubdirs(entries)) {
    if (budget.visited >= budget.max) break;
    budget.visited += 1;
    const childDir = path.join(rootDir, entry.name);
    const childEntries = cachedReaddirSync(childDir, cache);
    // [INVARIANT]: Never descend across a repository (.git) or agent (.agents) root boundary into a sibling workspace.
    if (childEntries === null || hasRepoRootEntry(childEntries, childDir, cache)) continue;
    matches.push(...getFileCandidates(childDir, filename, allowDirectories, true, childEntries, true, cache, allowSynonyms));
  }
  return matches;
}

function matchInParent(parentDir: string, filename: string, allowDirectories: boolean, cache?: PathProbeCache): string | null {
  if (cachedDirentMap(parentDir, cache) === null) return null;
  return uniqueCandidate(getFileCandidates(parentDir, filename, allowDirectories, true, undefined, true, cache));
}

function matchInGrandparent(parentIsRoot: boolean, grandparentIsRoot: boolean, grandparentDir: string, filename: string, allowDirectories: boolean, allowSynonyms: boolean, cache?: PathProbeCache): string | null {
  // [INVARIANT]: Never climb into filesystem/temp roots; when grandparent is the repository/boundary root,
  // allow exact/basename file recovery (e.g. sub/notes.txt -> notes.txt) while blocking top-level directory
  // and cross-dir synonym hijacks (e.g. scripts/lib -> src/).
  if (parentIsRoot || isFileSystemRoot(grandparentDir) || isTempRoot(grandparentDir) || cachedDirentMap(grandparentDir, cache) === null) return null;
  const effectiveAllowDirs = !grandparentIsRoot && allowDirectories;
  const effectiveAllowSynonyms = !grandparentIsRoot && allowSynonyms;
  return uniqueCandidate(getFileCandidates(grandparentDir, filename, effectiveAllowDirs, true, undefined, true, cache, effectiveAllowSynonyms));
}

function matchInParentSubdirs(parentDir: string, filename: string, allowDirectories: boolean, allowSynonyms: boolean, cache?: PathProbeCache): string | null {
  if (isFileSystemRoot(parentDir) || isTempRoot(parentDir) || cachedReaddirSync(parentDir, cache) === null) return null;
  return pickUniqueMatch(collectChildMatches(parentDir, filename, allowDirectories, cache, undefined, allowSynonyms), filename);
}

function matchCollapsedModule(grandparentDir: string, parentDir: string, filename: string, cache?: PathProbeCache): string | null {
  const parentBase = path.basename(parentDir);
  const ext = path.extname(filename);
  const targetFile = ext.length > 0 ? `${parentBase}${ext}` : parentBase;
  const preRead = cachedReaddirSync(grandparentDir, cache) ?? undefined;
  const parentFile = uniqueCandidate(getFileCandidates(grandparentDir, targetFile, false, true, preRead, true, cache));
  if (parentFile !== null) return parentFile;
  if (ext.length > 0) return null;
  for (const trialExt of TRIAL_EXTS) {
    const trial = uniqueCandidate(getFileCandidates(grandparentDir, `${parentBase}${trialExt}`, false, true, preRead, true, cache));
    if (trial !== null) return trial;
  }
  return null;
}

function matchMissingParent(parentIsRoot: boolean, parentDir: string, grandparentDir: string, filename: string, allowDirectories: boolean, allowSynonyms: boolean, cache?: PathProbeCache): string | null {
  if (parentIsRoot || isFileSystemRoot(grandparentDir) || isTempRoot(grandparentDir) || statPathKind(parentDir, cache) !== null || cachedReaddirSync(grandparentDir, cache) === null) return null;
  const collapsed = matchCollapsedModule(grandparentDir, parentDir, filename, cache);
  if (collapsed !== null) return collapsed;
  return pickUniqueMatch(collectChildMatches(grandparentDir, filename, allowDirectories, cache, undefined, allowSynonyms), filename);
}

function matchNestedSubdir(subDir: string, filename: string, allowDirectories: boolean, allowSynonyms: boolean, cache?: PathProbeCache, budget?: ShallowBudget): string | null {
  return pickUniqueMatch(collectChildMatches(subDir, filename, allowDirectories, cache, budget, allowSynonyms), filename);
}

function matchSiblingSubtree(siblingModuleDir: string, parentDir: string, filename: string, allowDirectories: boolean, allowSynonyms: boolean, cache?: PathProbeCache, budget?: ShallowBudget): string | null {
  const subDir = path.join(siblingModuleDir, path.basename(parentDir));
  const subEntries = cachedReaddirSync(subDir, cache);
  if (subEntries === null || hasRepoRootEntry(subEntries, subDir, cache)) return null;
  const subCandidate = uniqueCandidate(getFileCandidates(subDir, filename, allowDirectories, true, subEntries, true, cache, allowSynonyms));
  if (subCandidate !== null) return subCandidate;
  return matchNestedSubdir(subDir, filename, allowDirectories, allowSynonyms, cache, budget);
}

function matchSiblingDirect(siblingModuleDir: string, filename: string, allowDirectories: boolean, cache?: PathProbeCache): string | null {
  return uniqueCandidate(getFileCandidates(siblingModuleDir, filename, allowDirectories, false, undefined, true, cache));
}

const GREAT_GRANDPARENT_MAX_DIRS = 48;

function matchGreatGrandparent(parentIsRoot: boolean, grandparentIsRoot: boolean, grandparentDir: string, greatGrandparentDir: string, resolved: string, filename: string, allowDirectories: boolean, allowCrossDirSynonyms: boolean, cache?: PathProbeCache, boundaryCwd?: string): string | null {
  if (parentIsRoot || grandparentIsRoot || isFileSystemRoot(greatGrandparentDir)) return null;
  if (isIgnoredEntryName(path.basename(grandparentDir), true) || isIgnoredEntryName(path.basename(greatGrandparentDir), true)) {
    return null;
  }
  if (isBoundaryRoot(greatGrandparentDir, cache, boundaryCwd)) return null;
  const entries = cachedReaddirSync(greatGrandparentDir, cache);
  if (entries === null) {
    return null;
  }
  const parentDir = parentDirFrom(resolved);
  const isGenericStem = !allowCrossDirSynonyms;
  const parentBase = path.basename(parentDir);
  const isWin = process.platform === 'win32';
  const parentBaseKey = isWin ? parentBase.toLowerCase() : parentBase;
  const grandparentKey = isWin ? grandparentDir.toLowerCase() : grandparentDir;
  const subtreeMatches: string[] = [];
  const directMatches: string[] = [];
  const ggBudget: ShallowBudget = { visited: 0, max: GREAT_GRANDPARENT_MAX_DIRS };
  for (const entry of entries) {
    if (!entry.isDirectory() || isIgnoredEntryName(entry.name, true)) continue;
    const siblingModuleDir = path.join(greatGrandparentDir, entry.name);
    const isSameParent = isWin
      ? siblingModuleDir.toLowerCase() === grandparentKey
      : siblingModuleDir === grandparentKey;
    if (isSameParent) continue;
    if (++ggBudget.visited > ggBudget.max) break;
    const subDir = path.join(siblingModuleDir, parentBase);
    let shouldCheckSubtree: boolean;
    if (!isGenericStem || cache?.direntMaps.has(siblingModuleDir) === true || cache?.dirents.has(siblingModuleDir) === true) {
      const sibMap = cachedDirentMap(siblingModuleDir, cache);
      if (sibMap === null || ((sibMap.has('.git') || sibMap.has('.agents')) && isRepositoryRoot(siblingModuleDir, cache))) continue;
      const subEntry = sibMap.get(parentBaseKey);
      shouldCheckSubtree = subEntry !== undefined && (subEntry.isDirectory() || subEntry.isSymbolicLink());
    } else {
      if (statPathKind(subDir, cache) !== 'dir') continue;
      if (isRepositoryRoot(siblingModuleDir, cache)) continue;
      shouldCheckSubtree = true;
    }
    const subtreeFound = shouldCheckSubtree ? matchSiblingSubtree(siblingModuleDir, parentDir, filename, allowDirectories, !isGenericStem, cache, ggBudget) : null;
    if (subtreeFound !== null) {
      subtreeMatches.push(subtreeFound);
      if (subtreeMatches.length > 1 && (isGenericStem || directMatches.length > 1)) return null;
      continue;
    }
    if (!isGenericStem) {
      const directFound = matchSiblingDirect(siblingModuleDir, filename, allowDirectories, cache);
      if (directFound !== null) {
        directMatches.push(directFound);
        if (directMatches.length > 1 && subtreeMatches.length > 1) return null;
      }
    }
  }
  return uniqueCandidate(subtreeMatches) ?? uniqueCandidate(directMatches);
}

function parentDirFrom(resolved: string): string {
  return path.dirname(resolved);
}

interface ShallowTargetMeta {
  filename: string;
  normTarget: string;
  targetNoExt: string;
  targetExt: string;
  loweredFile: string;
  candidateLowerNames: ReadonlySet<string>;
}

function buildShallowTargetMeta(filename: string): ShallowTargetMeta {
  const loweredFile = filename.toLowerCase();
  const targetExt = path.extname(filename).toLowerCase();
  const candidateLowerNames = new Set<string>();
  if (targetExt.length === 0) {
    for (const ext of CANDIDATE_EXTENSIONS) candidateLowerNames.add(`${loweredFile}${ext}`);
  }
  return {
    filename,
    normTarget: normalizedEntryKey(filename),
    targetNoExt: normalizedEntryKey(path.parse(filename).name),
    targetExt,
    loweredFile,
    candidateLowerNames,
  };
}

function pushShallowFile(matches: string[], dir: string, entryName: string, meta: ShallowTargetMeta): void {
  const loweredName = entryName.toLowerCase();
  if (loweredName === meta.loweredFile || (meta.targetExt.length === 0 && meta.candidateLowerNames.has(loweredName))) {
    matches.push(path.join(dir, entryName));
    return;
  }
  if (meta.targetExt.length === 0) return;
  const dot = loweredName.lastIndexOf('.');
  const stemLen = dot > 0 ? dot : loweredName.length;
  if (stemLen < meta.targetNoExt.length) return;
  const entryExt = dot > 0 ? loweredName.slice(dot) : '';
  const extMatch = entryExt === meta.targetExt
    || (JS_MODULE_EXTS.has(meta.targetExt) && TS_MODULE_EXTS.has(entryExt))
    || (TS_MODULE_EXTS.has(meta.targetExt) && JS_MODULE_EXTS.has(entryExt));
  if (!extMatch) return;
  const stem = dot > 0 ? loweredName.slice(0, dot) : loweredName;
  if (normalizedEntryKey(stem) === meta.targetNoExt) matches.push(path.join(dir, entryName));
}

function scanShallow(dir: string, depth: number, meta: ShallowTargetMeta, allowDirectories: boolean, matches: string[], budget: ShallowBudget, cache?: PathProbeCache, skipDir?: string, minFileDepth = 0, preReadEntries?: readonly Dirent[]): void {
  if (depth > 2 || matches.length > 1 || budget.visited >= budget.max) return;
  budget.visited += 1;
  const entries = preReadEntries ?? cachedReaddirSync(dir, cache);
  if (entries === null) return;
  const skipNorm = skipDir !== undefined ? (process.platform === 'win32' ? skipDir.toLowerCase() : skipDir) : undefined;
  const list = depth < minFileDepth ? getCachedSubdirs(entries) : entries;
  for (const entry of list) {
    if (matches.length > 1 || budget.visited >= budget.max) return;
    if (depth >= minFileDepth && isIgnoredEntryName(entry.name, true)) continue;
    if (entry.isDirectory()) {
      if (depth === 2 && !allowDirectories) continue;
      const fullPath = path.join(dir, entry.name);
      if (skipNorm !== undefined && (process.platform === 'win32' ? fullPath.toLowerCase() : fullPath) === skipNorm) {
        continue;
      }
      const dirNameMatches = allowDirectories && (entry.name.toLowerCase() === meta.loweredFile || normalizedEntryKey(entry.name) === meta.normTarget);
      if (depth === 2) {
        if (!dirNameMatches) continue;
        budget.visited += 1;
        if (isRepositoryRoot(fullPath, cache)) continue;
        matches.push(fullPath);
        if (matches.length > 1) return;
        continue;
      }
      const childEntries = cachedReaddirSync(fullPath, cache);
      if (childEntries === null || hasRepoRootEntry(childEntries, fullPath, cache)) {
        budget.visited += 1;
        continue;
      }
      if (dirNameMatches) {
        matches.push(fullPath);
        if (matches.length > 1) return;
      }
      scanShallow(fullPath, depth + 1, meta, allowDirectories, matches, budget, cache, undefined, minFileDepth, childEntries);
      continue;
    }
    if (depth >= minFileDepth && entry.isFile()) pushShallowFile(matches, dir, entry.name, meta);
  }
}

const RESOLVED_TMP_ROOT = path.resolve(os.tmpdir());
const RESOLVED_TMP_ROOT_KEY = process.platform === 'win32' ? RESOLVED_TMP_ROOT.toLowerCase() : RESOLVED_TMP_ROOT;

function isTempRoot(dir: string): boolean {
  const resolved = path.resolve(dir);
  return (process.platform === 'win32' ? resolved.toLowerCase() : resolved) === RESOLVED_TMP_ROOT_KEY;
}

function isBoundaryRoot(dir: string, cache?: PathProbeCache, boundaryCwd?: string): boolean {
  if (isFileSystemRoot(dir) || isTempRoot(dir)) return true;
  if (boundaryCwd !== undefined) {
    const parent = path.dirname(dir);
    if (parent !== dir && !isPathContained(parent, boundaryCwd)) return true;
  }
  return isRepositoryRoot(dir, cache);
}

function shallowSearchRoots(parentDir: string, grandparentDir: string, parentIsRoot: boolean, grandparentIsRoot: boolean, cache?: PathProbeCache, boundaryCwd?: string): string[] {
  // [INVARIANT]: Never climb out of a top-level directory (e.g., src/) across the repository root into sibling trees (e.g., test-server/).
  const gpAllowed = !parentIsRoot && !grandparentIsRoot && (boundaryCwd === undefined || isPathContained(grandparentDir, boundaryCwd));
  const pending = [parentDir, gpAllowed ? grandparentDir : null];
  return pending.filter((dir): dir is string => dir !== null && !isFileSystemRoot(dir) && !isTempRoot(dir) && !isIgnoredEntryName(path.basename(dir), true) && cachedReaddirSync(dir, cache) !== null);
}

function matchShallowScan(parentDir: string, grandparentDir: string, parentIsRoot: boolean, grandparentIsRoot: boolean, filename: string, allowDirectories: boolean, cache?: PathProbeCache, boundaryCwd?: string): string | null {
  const roots = shallowSearchRoots(parentDir, grandparentDir, parentIsRoot, grandparentIsRoot, cache, boundaryCwd);
  if (roots.length === 0) return null;
  let hasSubdir = false;
  for (const root of roots) {
    const entries = cachedReaddirSync(root, cache);
    if (entries !== null && hasNonIgnoredSubdir(entries)) { hasSubdir = true; break; }
  }
  if (!hasSubdir) return null;
  const scannedParent = roots.includes(parentDir);
  const meta = buildShallowTargetMeta(filename);
  const budget: ShallowBudget = { visited: 0, max: SHALLOW_MAX_DIRS };
  for (const root of roots) {
    const matches: string[] = [];
    const skipDir = scannedParent && root === grandparentDir ? parentDir : undefined;
    scanShallow(root, 0, meta, allowDirectories, matches, budget, cache, skipDir, root === parentDir ? 2 : 1);
    if (matches.length === 1) return matches[0] ?? null;
    if (matches.length > 1) return null;
  }
  return null;
}

function validateNeighborCandidate(candidate: string | null, boundaryCwd: string | undefined, cache?: PathProbeCache): string | null {
  if (candidate === null) return null;
  if (boundaryCwd === undefined) return candidate;
  return isRealPathContained(candidate, boundaryCwd, cache?.realpaths, cache) ? candidate : null;
}

export function findNeighborFilePath(resolved: string, allowDirectories = false, cache?: PathProbeCache, cwd?: string): string | null {
  const filename = path.basename(resolved);
  if (filename.length === 0 || filename === '.' || filename === '..') return null;
  const boundaryCwd = cwd !== undefined ? (isCanonicalAbsPath(cwd) ? cwd : path.resolve(normalizeMntPathForHost(cwd))) : undefined;
  if (boundaryCwd !== undefined && !isPathContained(resolved, boundaryCwd)) return null;
  const parentDir = path.dirname(resolved);
  if (boundaryCwd !== undefined && !isPathContained(parentDir, boundaryCwd)) return null;
  const inParent = matchInParent(parentDir, filename, allowDirectories, cache);
  if (inParent !== null) return validateNeighborCandidate(inParent, boundaryCwd, cache);
  const grandparentDir = path.dirname(parentDir);
  const parentIsRoot = isBoundaryRoot(parentDir, cache, boundaryCwd);
  if (!parentIsRoot && !isFileSystemRoot(grandparentDir) && !isTempRoot(grandparentDir)) {
    const gpParent = path.dirname(grandparentDir);
    if (boundaryCwd === undefined || gpParent === grandparentDir || isPathContained(gpParent, boundaryCwd)) {
      cachedDirentMap(grandparentDir, cache);
    }
  }
  const grandparentIsRoot = parentIsRoot || isBoundaryRoot(grandparentDir, cache, boundaryCwd);
  const allowCrossDirSynonyms = !GENERIC_CROSS_MODULE_STEMS.has(path.parse(filename).name.toLowerCase());
  const inGrandOrSub = matchInGrandparent(parentIsRoot, grandparentIsRoot, grandparentDir, filename, allowDirectories, allowCrossDirSynonyms, cache)
    ?? matchInParentSubdirs(parentDir, filename, allowDirectories, allowCrossDirSynonyms, cache)
    ?? matchMissingParent(parentIsRoot, parentDir, grandparentDir, filename, allowDirectories, allowCrossDirSynonyms, cache);
  if (inGrandOrSub !== null) return validateNeighborCandidate(inGrandOrSub, boundaryCwd, cache);
  const greatGrandparentDir = path.dirname(grandparentDir);
  const found = (isTempRoot(greatGrandparentDir) ? null : matchGreatGrandparent(parentIsRoot, grandparentIsRoot, grandparentDir, greatGrandparentDir, resolved, filename, allowDirectories, allowCrossDirSynonyms, cache, boundaryCwd))
    ?? matchShallowScan(parentDir, grandparentDir, parentIsRoot, grandparentIsRoot, filename, allowDirectories, cache, boundaryCwd);
  return validateNeighborCandidate(found, boundaryCwd, cache);
}
