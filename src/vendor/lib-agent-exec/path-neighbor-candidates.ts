// @ts-nocheck
import path from 'node:path';
import type { Dirent } from 'node:fs';
import {
  BARREL_CANDIDATES,
  CANDIDATE_EXTENSIONS,
  CANDIDATE_EXTENSION_SET,
  DIRECTORY_SYNONYMS,
  FILE_STEM_SYNONYMS,
  JS_MODULE_EXTS,
  TS_MODULE_EXTS,
  altModuleExtensions,
  cachedDirentMap,
  cachedReaddirSync,
  isDirectoryPath,
  isFilePath,
  isIgnoredEntryName,
  normalizedEntryKey,
  statPathKind,
  type PathProbeCache,
} from './path-healer.js';

const MODIFIER_RE = /^(.+?)[._-](?:handlers?|controllers?|services?|routes?|routers?|schemas?|tools?|tests?|specs?|utils?|adapters?|creates?|drops?|updates?|deletes?|gets?|lists?|reads?|writes?|adds?|removes?)\.(ts|js|tsx|jsx|mjs|cjs)$/i;
const PREFIX_RE = /^(?:creates?|drops?|updates?|deletes?|gets?|lists?|reads?|writes?|adds?|removes?|finds?|search)[._-](.+?)\.(ts|js|tsx|jsx|mjs|cjs)$/i;
const CODE_EXT_RE = /\.(ts|js|tsx|jsx|mjs|cjs)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|js|tsx|jsx|mjs|cjs)$/i;
const TOKEN_PERM_SPLIT_RE = /[-_.]+/;
const WHITESPACE_RE = /\s/;
const COMPOUND_SPLIT_RE = /[-_.]/;

type ChildKindProbe = (name: string) => 'file' | 'dir' | null;

function resolveDirEntryMap(dir: string, getEntries: () => readonly Dirent[] | null, cache?: PathProbeCache): Map<string, Dirent> | null {
  if (cache !== undefined) return cachedDirentMap(dir, cache);
  const entries = getEntries();
  if (entries === null) return null;
  const entryMap = new Map<string, Dirent>();
  const isWin = process.platform === 'win32';
  for (const entry of entries) {
    entryMap.set(isWin ? entry.name.toLowerCase() : entry.name, entry);
  }
  return entryMap;
}

function createDirProbe(dir: string, getEntries: () => readonly Dirent[] | null, cache?: PathProbeCache): ChildKindProbe {
  let entryMap: Map<string, Dirent> | null | undefined;
  return (name: string): 'file' | 'dir' | null => {
    if (entryMap === undefined) {
      entryMap = resolveDirEntryMap(dir, getEntries, cache);
    }
    if (entryMap === null) return statPathKind(path.join(dir, name), cache);
    const lookupKey = process.platform === 'win32' ? name.toLowerCase() : name;
    const hit = entryMap.get(lookupKey);
    if (hit === undefined) return null;
    if (hit.isFile()) return 'file';
    if (hit.isDirectory()) return 'dir';
    return statPathKind(path.join(dir, name), cache);
  };
}

function pushFile(results: string[], dir: string, childName: string, probeChild?: ChildKindProbe, cache?: PathProbeCache): void {
  if (probeChild !== undefined) {
    if (probeChild(childName) === 'file') results.push(path.join(dir, childName));
    return;
  }
  const candidate = path.join(dir, childName);
  if (isFilePath(candidate, cache)) results.push(candidate);
}

function pushBarrelMatch(results: string[], dirPath: string, allowDirs: boolean, rejectDirectoryBarrel: boolean, cache?: PathProbeCache, dirConfirmed = false): void {
  if (!dirConfirmed && !isDirectoryPath(dirPath, cache)) return;
  if (allowDirs) {
    results.push(dirPath);
    return;
  }
  const entryMap = cachedDirentMap(dirPath, cache);
  if (entryMap !== null) {
    const isWin = process.platform === 'win32';
    for (const barrel of BARREL_CANDIDATES) {
      const hit = entryMap.get(isWin ? barrel.toLowerCase() : barrel);
      if (hit === undefined) continue;
      const kind = hit.isFile() ? 'file' : (hit.isDirectory() ? 'dir' : statPathKind(path.join(dirPath, barrel), cache));
      if (kind === 'file' || (!rejectDirectoryBarrel && kind === 'dir')) {
        results.push(path.join(dirPath, barrel));
        return;
      }
    }
    return;
  }
  for (const barrel of BARREL_CANDIDATES) {
    const barrelFile = path.join(dirPath, barrel);
    const kind = statPathKind(barrelFile, cache);
    if (kind === 'file' || (!rejectDirectoryBarrel && kind === 'dir')) {
      results.push(barrelFile);
      return;
    }
  }
}

function pushAltStems(results: string[], dir: string, stem: string, currentExt: string, alts: readonly string[], probeChild: ChildKindProbe): void {
  for (const ext of alts) {
    if (ext === currentExt) continue;
    pushFile(results, dir, `${stem}${ext}`, probeChild);
  }
}

function collectModifierCandidates(dir: string, base: string, allowDirs: boolean, results: string[], probeChild: ChildKindProbe, cache?: PathProbeCache): void {
  // [INVARIANT]: Never strip `.test` / `.spec` from a test filename to hijack it onto a production source file.
  if (TEST_FILE_RE.test(base)) return;
  const modifierMatch = base.match(MODIFIER_RE);
  const stem = modifierMatch?.[1];
  const ext = modifierMatch?.[2];
  if (stem === undefined || ext === undefined) return;
  const stripped = `${stem}.${ext}`;
  pushFile(results, dir, stripped, probeChild);
  pushAltStems(results, dir, stemOfName(stripped), `.${ext}`.toLowerCase(), ['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs'], probeChild);
  if (probeChild(stem) === 'dir') pushBarrelMatch(results, path.join(dir, stem), allowDirs, false, cache, true);
}

function collectPrefixCandidates(dir: string, base: string, results: string[], probeChild: ChildKindProbe): void {
  const prefixMatch = base.match(PREFIX_RE);
  const entity = prefixMatch?.[1];
  const ext = prefixMatch?.[2];
  if (entity === undefined || ext === undefined) return;
  for (const variant of [entity, `${entity}s`, entity.replace(/s$/, '')]) {
    pushFile(results, dir, `${variant}.${ext}`, probeChild);
  }
}

function pushCompoundPart(results: string[], dir: string, part: string, ext: string, allowDirs: boolean, probeChild: ChildKindProbe, cache?: PathProbeCache): void {
  if (probeChild(part) === 'dir') pushBarrelMatch(results, path.join(dir, part), allowDirs, true, cache, true);
  pushFile(results, dir, `${part}.${ext}`, probeChild);
}

function extnameLower(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function stemOfName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function tokenPermutationKey(stem: string): string | null {
  if (!stem.includes('-') && !stem.includes('_') && !stem.includes('.')) return null;
  const tokens = stem.toLowerCase().split(TOKEN_PERM_SPLIT_RE).filter(Boolean);
  if (tokens.length < 2) return null;
  return tokens.sort().join('\0');
}

interface DirBucket {
  dirs: Dirent[];
  files: Dirent[];
  others: Dirent[];
}

interface DirNormIndex {
  byNormFull: Map<string, DirBucket>;
  byNormStem: Map<string, DirBucket>;
}

// [INVARIANT]: WeakMap index materialization is gated behind SEEN_NORM_ENTRIES/SEEN_PERM_ENTRIES WeakSet 2nd-visit checks so 1st-visit probes stay zero-allocation.
const DIR_NORM_INDEX_CACHE = new WeakMap<readonly Dirent[], DirNormIndex>();
const DIR_PERM_INDEX_CACHE = new WeakMap<readonly Dirent[], Map<string, DirBucket>>();
const SEEN_NORM_ENTRIES = new WeakSet<readonly Dirent[]>();
const SEEN_PERM_ENTRIES = new WeakSet<readonly Dirent[]>();

function pushBucketEntry(map: Map<string, DirBucket>, key: string, entry: Dirent): void {
  let bucket = map.get(key);
  if (bucket === undefined) {
    bucket = { dirs: [], files: [], others: [] };
    map.set(key, bucket);
  }
  if (entry.isDirectory()) bucket.dirs.push(entry);
  else if (entry.isFile()) bucket.files.push(entry);
  else bucket.others.push(entry);
}

function getDirNormIndex(entries: readonly Dirent[]): DirNormIndex {
  const cached = DIR_NORM_INDEX_CACHE.get(entries);
  if (cached !== undefined) return cached;
  const index: DirNormIndex = { byNormFull: new Map(), byNormStem: new Map() };
  for (const entry of entries) {
    if (isIgnoredEntryName(entry.name)) continue;
    pushBucketEntry(index.byNormFull, normalizedEntryKey(entry.name), entry);
    const stem = entry.isDirectory() ? entry.name : stemOfName(entry.name);
    pushBucketEntry(index.byNormStem, normalizedEntryKey(stem), entry);
  }
  DIR_NORM_INDEX_CACHE.set(entries, index);
  return index;
}

function getDirPermIndex(entries: readonly Dirent[]): Map<string, DirBucket> {
  const cached = DIR_PERM_INDEX_CACHE.get(entries);
  if (cached !== undefined) return cached;
  const byPermKey = new Map<string, DirBucket>();
  for (const entry of entries) {
    if (isIgnoredEntryName(entry.name)) continue;
    if (entry.isDirectory() || entry.isFile()) {
      const stem = entry.isDirectory() ? entry.name : stemOfName(entry.name);
      const permKey = tokenPermutationKey(stem);
      if (permKey !== null) pushBucketEntry(byPermKey, permKey, entry);
    }
  }
  DIR_PERM_INDEX_CACHE.set(entries, byPermKey);
  return byPermKey;
}

function collectTokenPermutationCandidates(
  dir: string,
  base: string,
  baseStem: string,
  baseExt: string,
  targetKey: string | null,
  allowDirs: boolean,
  results: string[],
  getEntries: () => readonly Dirent[] | null,
): void {
  if (results.length > 0 || targetKey === null) return;
  const entries = getEntries();
  if (entries === null) return;
  const normBaseStemLen = normalizedEntryKey(baseStem).length;
  if (!SEEN_PERM_ENTRIES.has(entries)) {
    SEEN_PERM_ENTRIES.add(entries);
    for (const entry of entries) {
      if (isIgnoredEntryName(entry.name)) continue;
      if (entry.isDirectory()) {
        if (
          allowDirs
          && baseExt.length === 0
          && entry.name.length >= normBaseStemLen
          && normalizedEntryKey(entry.name).length === normBaseStemLen
          && tokenPermutationKey(entry.name) === targetKey
        ) {
          results.push(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        if (!extensionAccepted(entry.name, base, baseExt)) continue;
        const stem = stemOfName(entry.name);
        if (
          stem.length >= normBaseStemLen
          && normalizedEntryKey(stem).length === normBaseStemLen
          && tokenPermutationKey(stem) === targetKey
        ) {
          results.push(path.join(dir, entry.name));
        }
      }
    }
    return;
  }
  const byPermKey = getDirPermIndex(entries);
  const permBucket = byPermKey.get(targetKey);
  if (permBucket === undefined) return;
  if (allowDirs && baseExt.length === 0) {
    for (const entry of permBucket.dirs) {
      if (entry.name.length >= normBaseStemLen && normalizedEntryKey(entry.name).length === normBaseStemLen) {
        results.push(path.join(dir, entry.name));
      }
    }
  }
  for (const entry of permBucket.files) {
    if (!extensionAccepted(entry.name, base, baseExt)) continue;
    const stem = stemOfName(entry.name);
    if (stem.length >= normBaseStemLen && normalizedEntryKey(stem).length === normBaseStemLen) {
      results.push(path.join(dir, entry.name));
    }
  }
}

function collectCompoundCandidates(dir: string, base: string, allowDirs: boolean, results: string[], probeChild: ChildKindProbe, cache?: PathProbeCache): void {
  if (results.length > 0 || WHITESPACE_RE.test(base) || TEST_FILE_RE.test(base)) return;
  const extMatch = base.match(CODE_EXT_RE);
  const ext = extMatch?.[1];
  if (extMatch === null || ext === undefined) return;
  const parts = base.slice(0, -extMatch[0].length).split(COMPOUND_SPLIT_RE);
  if (parts.length <= 1) return;
  for (const part of parts) pushCompoundPart(results, dir, part, ext, allowDirs, probeChild, cache);
}

function collectMissingExtensions(dir: string, base: string, results: string[], probeChild: ChildKindProbe): void {
  for (const ext of CANDIDATE_EXTENSIONS) {
    pushFile(results, dir, `${base}${ext}`, probeChild);
  }
}

function collectSwappedExtensions(dir: string, baseStem: string, baseExt: string, results: string[], probeChild: ChildKindProbe): void {
  const alts = altModuleExtensions(baseExt);
  if (alts === null) return;
  for (const ext of alts) {
    pushFile(results, dir, `${baseStem}${ext}`, probeChild);
  }
}

export function extensionAccepted(entryName: string, base: string, precomputedBaseExt?: string): boolean {
  const entryExt = extnameLower(entryName);
  const baseExt = precomputedBaseExt ?? extnameLower(base);
  if (baseExt.length === 0) return CANDIDATE_EXTENSION_SET.has(entryExt);
  if (entryExt === baseExt) return true;
  const baseIsJs = JS_MODULE_EXTS.has(baseExt);
  const entryIsJs = JS_MODULE_EXTS.has(entryExt);
  const baseIsTs = TS_MODULE_EXTS.has(baseExt);
  const entryIsTs = TS_MODULE_EXTS.has(entryExt);
  return (baseIsJs && entryIsTs) || (baseIsTs && entryIsJs);
}

function collectNormalizedCandidates(dir: string, base: string, baseExt: string, allowDirs: boolean, results: string[], getEntries: () => readonly Dirent[] | null): void {
  if (results.length > 0) return;
  const entries = getEntries();
  if (entries === null) return;
  const normBase = normalizedEntryKey(base);
  if (!SEEN_NORM_ENTRIES.has(entries)) {
    SEEN_NORM_ENTRIES.add(entries);
    for (const entry of entries) {
      if (isIgnoredEntryName(entry.name)) continue;
      if (entry.isDirectory()) {
        if (allowDirs && entry.name.length >= normBase.length && normalizedEntryKey(entry.name) === normBase) {
          results.push(path.join(dir, entry.name));
        }
        continue;
      }
      if (!extensionAccepted(entry.name, base, baseExt)) continue;
      const keyTarget = baseExt.length > 0 ? entry.name : stemOfName(entry.name);
      if (keyTarget.length >= normBase.length && normalizedEntryKey(keyTarget) === normBase) {
        results.push(path.join(dir, entry.name));
      }
    }
    return;
  }
  const normIndex = getDirNormIndex(entries);
  const fullBucket = normIndex.byNormFull.get(normBase);
  const stemBucket = normIndex.byNormStem.get(normBase);
  if (allowDirs) {
    const seenDirs = fullBucket !== undefined && stemBucket !== undefined ? new Set<Dirent>() : null;
    if (fullBucket !== undefined) {
      for (const entry of fullBucket.dirs) { seenDirs?.add(entry); results.push(path.join(dir, entry.name)); }
    }
    if (stemBucket !== undefined) {
      for (const entry of stemBucket.dirs) {
        if (seenDirs !== null && seenDirs.has(entry)) continue;
        results.push(path.join(dir, entry.name));
      }
    }
  }
  const fileBucket = baseExt.length > 0 ? fullBucket : stemBucket;
  if (fileBucket !== undefined) {
    for (const entry of fileBucket.files) {
      if (extensionAccepted(entry.name, base, baseExt)) results.push(path.join(dir, entry.name));
    }
    for (const entry of fileBucket.others) {
      if (extensionAccepted(entry.name, base, baseExt)) results.push(path.join(dir, entry.name));
    }
  }
}

function collectDirectorySynonyms(dir: string, base: string, allowDirs: boolean, results: string[], probeChild: ChildKindProbe): void {
  if (!allowDirs || results.length > 0) return;
  const dirKey = base.toLowerCase();
  const synonyms = Object.hasOwn(DIRECTORY_SYNONYMS, dirKey) ? (DIRECTORY_SYNONYMS[dirKey] ?? []) : [];
  for (const syn of synonyms) {
    if (probeChild(syn) === 'dir') results.push(path.join(dir, syn));
  }
}

function pushStemSynonym(results: string[], dir: string, syn: string, ext: string, probeChild: ChildKindProbe): void {
  const synName = ext.length > 0 ? `${syn}${ext}` : syn;
  if (probeChild(synName) === 'file') {
    results.push(path.join(dir, synName));
    return;
  }
  if (ext.length > 0) return;
  for (const candExt of CANDIDATE_EXTENSIONS) {
    const extName = `${syn}${candExt}`;
    if (probeChild(extName) !== 'file') continue;
    results.push(path.join(dir, extName));
    return;
  }
}

function collectStemSynonyms(dir: string, baseStem: string, baseExt: string, results: string[], probeChild: ChildKindProbe): void {
  if (results.length > 0) return;
  const stemKey = baseStem.toLowerCase();
  const stemSynonyms = Object.hasOwn(FILE_STEM_SYNONYMS, stemKey) ? (FILE_STEM_SYNONYMS[stemKey] ?? []) : [];
  for (const syn of stemSynonyms) pushStemSynonym(results, dir, syn, baseExt, probeChild);
}

function collectModularDirectory(dir: string, baseStem: string, baseExt: string, allowDirs: boolean, results: string[], probeChild: ChildKindProbe, cache?: PathProbeCache): void {
  if (results.length > 0 || baseExt.length === 0 || !CODE_EXT_RE.test(baseExt)) return;
  if (probeChild(baseStem) === 'dir') pushBarrelMatch(results, path.join(dir, baseStem), allowDirs, true, cache, true);
}

export function getFileCandidates(dir: string, base: string, allowDirs = false, allowCompoundParts = true, preReadEntries?: readonly Dirent[], dirConfirmed = false, cache?: PathProbeCache, allowSynonyms = true): string[] {
  if (!dirConfirmed && !isDirectoryPath(dir, cache)) return [];
  const exact = path.join(dir, base);
  let cachedEntries: readonly Dirent[] | null | undefined = preReadEntries;
  const getEntries = (): readonly Dirent[] | null => {
    if (cachedEntries !== undefined) return cachedEntries;
    cachedEntries = cachedReaddirSync(dir, cache);
    return cachedEntries;
  };
  const probeChild = createDirProbe(dir, getEntries, cache);
  const exactKind = preReadEntries !== undefined || cache !== undefined ? probeChild(base) : statPathKind(exact, cache);
  if (exactKind === 'file' || (allowDirs && exactKind === 'dir')) return [exact];
  const baseExt = extnameLower(base);
  const baseStem = stemOfName(base);
  const results: string[] = [];
  collectModifierCandidates(dir, base, allowDirs, results, probeChild, cache);
  collectPrefixCandidates(dir, base, results, probeChild);
  const targetKey = tokenPermutationKey(baseStem);
  collectTokenPermutationCandidates(dir, base, baseStem, baseExt, targetKey, allowDirs, results, getEntries);
  if (allowCompoundParts) collectCompoundCandidates(dir, base, allowDirs, results, probeChild, cache);
  if (baseExt.length === 0) collectMissingExtensions(dir, base, results, probeChild);
  else collectSwappedExtensions(dir, baseStem, baseExt, results, probeChild);
  if (results.length === 0) {
    collectNormalizedCandidates(dir, base, baseExt, allowDirs, results, getEntries);
  }
  if (allowSynonyms) {
    collectDirectorySynonyms(dir, base, allowDirs, results, probeChild);
    collectStemSynonyms(dir, baseStem, baseExt, results, probeChild);
  }
  collectModularDirectory(dir, baseStem, baseExt, allowDirs, results, probeChild, cache);
  return results.length <= 1 ? results : Array.from(new Set(results));
}
