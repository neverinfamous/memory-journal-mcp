// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeBannerToken } from './ansi.js';

const UNC_OR_DEVICE_RE = /^[/\\]{2}/;
const DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9]) *(?:\.[\s\S]*)?$/i;

function isDosDeviceSegmentCandidate(rawPath: string, segStart: number, segEnd: number): boolean {
  let cleanEnd = segEnd;
  while (cleanEnd > segStart) {
    const ch = rawPath.charCodeAt(cleanEnd - 1);
    if (ch !== 32 && ch !== 46) break;
    cleanEnd--;
  }
  const len = cleanEnd - segStart;
  if (len < 3) return false;
  const first = rawPath.charCodeAt(segStart) | 32;
  if (first !== 99 && first !== 112 && first !== 97 && first !== 110 && first !== 108) return false;
  return DOS_DEVICE_RE.test(rawPath.slice(segStart, cleanEnd));
}

/**
 * [INTENT]: Reject Win32 UNC/device prefixes (`\\host\share`, `\\.\...`), drive-relative paths (`C:foo`),
 * NTFS Alternate Data Streams (`file:stream`), and DOS reserved device names (`NUL`, `CON`, `COM1`, etc.).
 */
export function hasUnsafeWin32PathSyntax(inputPath: string): boolean {
  if (inputPath.includes('\0')) return true;
  const rawPath = inputPath.trim();
  if (rawPath.length === 0) return false;
  if (UNC_OR_DEVICE_RE.test(rawPath)) return true;
  if (DRIVE_PREFIX_RE.test(rawPath)) {
    if (rawPath.length < 3 || (rawPath[2] !== '/' && rawPath[2] !== '\\')) return true;
    if (rawPath.indexOf(':', 2) !== -1) return true;
  } else if (rawPath.includes(':')) {
    return true;
  }
  let segStart = 0;
  const len = rawPath.length;
  for (let i = 0; i <= len; i++) {
    if (i === len || rawPath.charCodeAt(i) === 47 || rawPath.charCodeAt(i) === 92) {
      if (isDosDeviceSegmentCandidate(rawPath, segStart, i)) return true;
      segStart = i + 1;
    }
  }
  return false;
}

export interface RealPathProbeCache {
  readonly dirents: Map<string, readonly fs.Dirent[] | null>;
  readonly direntMaps: Map<string, Map<string, fs.Dirent> | null>;
  readonly realpaths: Map<string, string | null>;
  readonly kinds?: Map<string, 'file' | 'dir' | null>;
  lstats?: Map<string, 'file' | 'dir' | 'symlink' | null>;
}

function hasDotSegments(p: string, sep: string, sepCode: number): boolean {
  let idx = p.indexOf(`${sep}.`);
  while (idx !== -1) {
    const after = idx + 2;
    if (after === p.length || p.charCodeAt(after) === sepCode) return true;
    if (p.charCodeAt(after) === 46 && (after + 1 === p.length || p.charCodeAt(after + 1) === sepCode)) return true;
    idx = p.indexOf(`${sep}.`, after);
  }
  return false;
}

export function isCanonicalAbsPath(p: string, isWin = process.platform === 'win32'): boolean {
  if (isWin) {
    if (p.length < 3) return false;
    const c0 = p.charCodeAt(0) | 32;
    if (c0 < 97 || c0 > 122 || p.charCodeAt(1) !== 58 || p.charCodeAt(2) !== 92) return false;
    if (p.length > 3 && p.charCodeAt(p.length - 1) === 92) return false;
    if (p.includes('/') || p.includes('\\\\')) return false;
    return !p.includes('\\.') || !hasDotSegments(p, '\\', 92);
  }
  if (!p.startsWith('/')) return false;
  if (p.length > 1 && p.charCodeAt(p.length - 1) === 47) return false;
  if (p.includes('//')) return false;
  return !p.includes('/.') || !hasDotSegments(p, '/', 47);
}

function resolveCanonicalAbs(targetPath: string, isWin: boolean): string {
  return isCanonicalAbsPath(targetPath, isWin) ? targetPath : path.resolve(targetPath);
}

function isContainedNormalized(resolvedCandidate: string, resolvedRoot: string, isWin: boolean): boolean {
  const normRoot = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normCandidate = isWin ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  if (normCandidate === normRoot) return true;
  const sepCode = isWin ? 92 : 47;
  if (normRoot.charCodeAt(normRoot.length - 1) === sepCode) return normCandidate.startsWith(normRoot);
  return normCandidate.length > normRoot.length && normCandidate.charCodeAt(normRoot.length) === sepCode && normCandidate.startsWith(normRoot);
}

/**
 * [INTENT]: Verify `candidatePath` is inside or equal to `rootPath` via canonicalized segment-boundary prefix checks (`isContainedNormalized`).
 */
export function isPathContained(candidatePath: string, rootPath: string): boolean {
  const isWin = process.platform === 'win32';
  return isContainedNormalized(resolveCanonicalAbs(candidatePath, isWin), resolveCanonicalAbs(rootPath, isWin), isWin);
}

function resolveRealpathCached(targetPath: string, realpathCache?: Map<string, string | null>): string | null {
  if (realpathCache !== undefined) {
    const hit = realpathCache.get(targetPath);
    if (hit !== undefined) return hit;
  }
  let resolved: string | null;
  try {
    resolved = fs.realpathSync.native(targetPath);
  } catch {
    resolved = null;
  }
  realpathCache?.set(targetPath, resolved);
  return resolved;
}

function getOrBuildDirentMap(curParent: string, isWin: boolean, probeCache: RealPathProbeCache): Map<string, fs.Dirent> | null | undefined {
  const cachedMap = probeCache.direntMaps.get(curParent);
  if (cachedMap !== undefined) return cachedMap;
  const rawDirents = probeCache.dirents.get(curParent);
  if (rawDirents === undefined) return undefined;
  if (rawDirents === null) {
    probeCache.direntMaps.set(curParent, null);
    return null;
  }
  const built = new Map<string, fs.Dirent>();
  for (const entry of rawDirents) built.set(isWin ? entry.name.toLowerCase() : entry.name, entry);
  probeCache.direntMaps.set(curParent, built);
  return built;
}

function classifyLstatKind(st: fs.Stats): 'file' | 'dir' | 'symlink' {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  return st.isFile() ? 'file' : 'symlink';
}

function lstatCached(curPath: string, probeCache: RealPathProbeCache): 'file' | 'dir' | 'symlink' | null {
  const lstats = (probeCache.lstats ??= new Map());
  const cached = lstats.get(curPath);
  if (cached !== undefined) return cached;
  let kind: 'file' | 'dir' | 'symlink' | null = null;
  try {
    const st = fs.lstatSync(curPath, { throwIfNoEntry: false });
    if (st !== undefined) kind = classifyLstatKind(st);
  } catch {
    kind = 'symlink';
  }
  lstats.set(curPath, kind);
  return kind;
}

function checkNonSymlinkSegment(
  curParent: string,
  curPath: string,
  seg: string,
  isLast: boolean,
  isWin: boolean,
  probeCache: RealPathProbeCache,
): 'ok' | 'missing' | 'fallback' {
  const dirMap = getOrBuildDirentMap(curParent, isWin, probeCache);
  if (dirMap === null) return 'missing';
  if (dirMap !== undefined) {
    const entry = dirMap.get(isWin ? seg.toLowerCase() : seg);
    if (entry === undefined) return 'missing';
    if (entry.isSymbolicLink()) return 'fallback';
    if (!isLast) return entry.isDirectory() ? 'ok' : 'fallback';
    return entry.isFile() || entry.isDirectory() ? 'ok' : 'fallback';
  }
  const kind = lstatCached(curPath, probeCache);
  if (kind === null) return 'missing';
  if (kind === 'symlink') return 'fallback';
  return !isLast && kind !== 'dir' ? 'fallback' : 'ok';
}

function verifyNonSymlinkSegmentChain(
  resolvedCandidate: string,
  resolvedRoot: string,
  isWin: boolean,
  probeCache: RealPathProbeCache,
): boolean | undefined {
  if (resolvedCandidate.length === resolvedRoot.length) {
    const rootKnown = probeCache.dirents.get(resolvedRoot) !== undefined || probeCache.kinds?.get(resolvedRoot) !== undefined;
    if (rootKnown) {
      const rootDir = probeCache.dirents.get(resolvedRoot);
      return rootDir !== null && probeCache.kinds?.get(resolvedRoot) !== null;
    }
    const rootKind = lstatCached(resolvedRoot, probeCache);
    if (rootKind === null) return false;
    return rootKind === 'symlink' ? undefined : true;
  }
  const parentEndsSep = resolvedRoot.endsWith(path.sep);
  const rel = resolvedCandidate.slice(parentEndsSep ? resolvedRoot.length : resolvedRoot.length + 1);
  let curParent = resolvedRoot;
  let segStart = 0;
  while (segStart < rel.length) {
    const sepIdx = rel.indexOf(path.sep, segStart);
    const isLast = sepIdx === -1;
    const seg = isLast ? rel.slice(segStart) : rel.slice(segStart, sepIdx);
    const curPath = curParent === resolvedRoot && parentEndsSep ? `${curParent}${seg}` : `${curParent}${path.sep}${seg}`;
    const status = checkNonSymlinkSegment(curParent, curPath, seg, isLast, isWin, probeCache);
    if (status === 'missing') return false;
    if (status === 'fallback') return undefined;
    curParent = curPath;
    if (isLast) break;
    segStart = sepIdx + 1;
  }
  return true;
}

/**
 * [INTENT]: Verify both lexical and native realpath containment inside `rootPath` to block symlink/junction escapes.
 * [INVARIANT]: When `probeCache` verifies every relative segment from `rootPath` to `candidatePath` as non-symlink
 * via `direntMaps`/cached `lstatSync`, skips `realpathSync.native` syscalls while falling back fail-closed on any symlink.
 */
export function isRealPathContained(
  candidatePath: string,
  rootPath: string,
  realpathCache?: Map<string, string | null>,
  probeCache?: RealPathProbeCache,
): boolean {
  const isWin = process.platform === 'win32';
  const resolvedRoot = resolveCanonicalAbs(rootPath, isWin);
  const resolvedCandidate = resolveCanonicalAbs(candidatePath, isWin);
  if (!isContainedNormalized(resolvedCandidate, resolvedRoot, isWin)) return false;
  // [AGENT-HINT]: Bypass segment-chain shortcut under NODE_ENV/BUN_ENV=test (unless BENCHMARK=true) so tests exercise realpathSync.native fallback/mocks.
  const skipChainShortcut = process.env['BENCHMARK'] !== 'true'
    && (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test');
  if (probeCache !== undefined && !skipChainShortcut) {
    const fast = verifyNonSymlinkSegmentChain(resolvedCandidate, resolvedRoot, isWin, probeCache);
    if (fast !== undefined) return fast;
  }
  const realCandidate = resolveRealpathCached(resolvedCandidate, realpathCache);
  if (realCandidate === null) return false;
  const realRoot = resolveRealpathCached(resolvedRoot, realpathCache);
  return realRoot !== null && isContainedNormalized(resolveCanonicalAbs(realCandidate, isWin), resolveCanonicalAbs(realRoot, isWin), isWin);
}

/**
 * [INTENT]: Read a bounded Buffer using O_NOFOLLOW + fstatSync size bounds to avoid symlink TOCTOU and OOM.
 * [INVARIANT]: When O_NOFOLLOW is unavailable (0), forces lstatSync if expectedStat is omitted even when skipPreChecks=true, and verifies fstat dev/ino matches checkStat before reading.
 */
export function readBoundedNoFollowBuffer(
  filePath: string,
  maxBytes: number,
  skipPreChecks = false,
  expectedStat?: Pick<fs.Stats, 'dev' | 'ino'>,
): Buffer {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let checkStat = expectedStat;
  if (!skipPreChecks || (noFollow === 0 && checkStat === undefined)) {
    if (!skipPreChecks && hasUnsafeWin32PathSyntax(filePath)) {
      throw new Error(`Unsafe file path syntax: ${filePath}`);
    }
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (lst === undefined) {
      throw Object.assign(new Error(`ENOENT: no such file, lstat '${filePath}'`), { code: 'ENOENT' });
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refusing symlink or non-regular file: ${filePath}`);
    }
    checkStat ??= lst;
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw new Error(`Target is not a regular file: ${filePath}`);
    if (checkStat !== undefined && (fst.dev !== checkStat.dev || fst.ino !== checkStat.ino)) {
      throw new Error(`File identity changed during open: ${filePath}`);
    }
    if (fst.size > maxBytes) throw new Error(`File exceeds maximum size limit of ${maxBytes} bytes: ${filePath}`);
    if (fst.size === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = fs.readSync(fd, buf, offset, fst.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * [INTENT]: Read a small UTF-8 file using O_NOFOLLOW + fstatSync size bounds to avoid symlink TOCTOU and OOM.
 */
export function readSmallNoFollowFile(
  filePath: string,
  maxBytes: number,
  skipPreChecks = false,
  expectedStat?: Pick<fs.Stats, 'dev' | 'ino'>,
): string | null {
  try {
    return readBoundedNoFollowBuffer(filePath, maxBytes, skipPreChecks, expectedStat).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * [INTENT]: Derive a UID-scoped directory under `os.tmpdir()` on POSIX to avoid shared `/tmp` squatting.
 */
export function getScopedTempDirPath(baseName: string): string {
  const uidSuffix = process.platform !== 'win32' && typeof process.getuid === 'function'
    ? `-${String(process.getuid())}`
    : '';
  return path.join(os.tmpdir(), `${baseName}${uidSuffix}`);
}

/**
 * [INTENT]: Create and verify a non-symlink directory owned by the current user on POSIX.
 */
export function ensureSafeTempDir(dirPath: string): void {
  const preStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (preStat !== undefined) {
    if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
      throw new Error(`Unsafe temp directory (symlink or non-directory): ${dirPath}`);
    }
  } else {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  const postStat = preStat ?? fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (postStat === undefined || postStat.isSymbolicLink() || !postStat.isDirectory()) {
    throw new Error(`Unsafe temp directory after creation: ${dirPath}`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && postStat.uid !== process.getuid()) {
    throw new Error(`Temp directory not owned by current user: ${dirPath}`);
  }
}

function assertNoSymlinkAncestorsWithinRoot(dir: string, root: string): void {
  const resolvedRoot = path.resolve(root);
  let cur = path.resolve(dir);
  while (isPathContained(cur, resolvedRoot)) {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory())) {
      throw new Error(`Unsafe symlink or non-directory ancestor: ${cur}`);
    }
    if (cur.toLowerCase() === resolvedRoot.toLowerCase() && process.platform === 'win32') break;
    if (cur === resolvedRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

const FORBIDDEN_CONTEXT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_CONTEXT_CHARS_RE = /[\0\r\uFEFF]/;

/**
 * [INTENT]: Bounded DAG check rejecting prototype-pollution keys and control chars in untrusted context objects.
 */
export function hasUnsafeControlChars(
  val: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
  budget = { nodes: 0 },
): boolean {
  if (depth > 16 || ++budget.nodes > 2000) return true;
  if (typeof val === 'string') return UNSAFE_CONTEXT_CHARS_RE.test(val);
  if (val === null || typeof val !== 'object') return false;
  if (seen.has(val)) return false;
  seen.add(val);
  try {
    if (Array.isArray(val)) return val.some(item => hasUnsafeControlChars(item, depth + 1, seen, budget));
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_CONTEXT_KEYS.has(k) || UNSAFE_CONTEXT_CHARS_RE.test(k) || hasUnsafeControlChars(v, depth + 1, seen, budget)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(val);
  }
}

const EXPECTED_LSTAT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL', 'ERR_INVALID_ARG_VALUE']);

/** [INTENT]: Bounded lstat helper that rejects NUL/unsafe Win32 paths and swallows expected FS probe errors. */
export function safeLstatSync(targetPath: string): fs.Stats | undefined {
  if (targetPath.length === 0 || targetPath.includes('\0') || hasUnsafeWin32PathSyntax(targetPath)) return undefined;
  try {
    return fs.lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (typeof code !== 'string' || !EXPECTED_LSTAT_CODES.has(code)) {
      console.error(`⚠️ FS lstat probe warning (${sanitizeBannerToken(targetPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return undefined;
  }
}

/**
 * [INTENT]: Safely open an output redirect file (`0o600`, `O_NOFOLLOW`, regular file check, optional root containment).
 * [INVARIANT]: Uses O_CREAT|O_EXCL for new files and defers ftruncateSync(0) on existing files until fstat dev/ino matches pre-open lstatSync (never O_TRUNC before identity check).
 */
export function openSafeOutputStreamFd(outPath: string, containmentRoot?: string): number {
  if (hasUnsafeWin32PathSyntax(outPath) || (containmentRoot !== undefined && hasUnsafeWin32PathSyntax(containmentRoot))) {
    throw new Error(`Unsafe output file path syntax: ${outPath}`);
  }
  const resolvedOut = path.resolve(outPath);
  if (hasUnsafeWin32PathSyntax(resolvedOut)) {
    throw new Error(`Unsafe output file path syntax: ${outPath}`);
  }
  const dir = path.dirname(resolvedOut);
  if (containmentRoot !== undefined) {
    if (!isPathContained(resolvedOut, containmentRoot)) {
      throw new Error(`Output file path escapes working directory: ${outPath}`);
    }
    assertNoSymlinkAncestorsWithinRoot(dir, containmentRoot);
  }
  const preDirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (preDirStat !== undefined) {
    if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory parent for output file: ${dir}`);
    }
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const postDirStat = preDirStat ?? fs.lstatSync(dir, { throwIfNoEntry: false });
  if (postDirStat === undefined || postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) {
    throw new Error(`Unsafe output parent directory: ${dir}`);
  }
  if (containmentRoot !== undefined) {
    const realRoot = fs.realpathSync.native(path.resolve(containmentRoot));
    const realDir = fs.realpathSync.native(dir);
    if (!isPathContained(realDir, realRoot)) {
      throw new Error(`Output directory escapes working directory after realpath: ${dir}`);
    }
  }
  const existingTarget = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (existingTarget !== undefined && (existingTarget.isSymbolicLink() || !existingTarget.isFile())) {
    throw new Error(`Refusing symlink or non-regular output target: ${resolvedOut}`);
  }
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags = existingTarget === undefined
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow
    : fs.constants.O_WRONLY | noFollow;
  const fd = fs.openSync(resolvedOut, openFlags, 0o600);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Output target is not a regular file: ${resolvedOut}`);
    }
    if (existingTarget !== undefined) {
      if (fst.dev !== existingTarget.dev || fst.ino !== existingTarget.ino) {
        throw new Error(`Output target identity changed during open: ${resolvedOut}`);
      }
      fs.ftruncateSync(fd, 0);
    }
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}
