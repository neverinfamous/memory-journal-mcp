// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UNC_OR_DEVICE_RE = /^[/\\]{2}/;
const DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])[ .]*(?:\..*)?$/i;

/**
 * [INTENT]: Reject Win32 UNC/device prefixes (`\\host\share`, `\\.\...`), drive-relative paths (`C:foo`),
 * NTFS Alternate Data Streams (`file:stream`), and DOS reserved device names (`NUL`, `CON`, `COM1`, etc.).
 */
export function hasUnsafeWin32PathSyntax(inputPath: string): boolean {
  const rawPath = inputPath.trim();
  if (rawPath.length === 0) return false;
  if (UNC_OR_DEVICE_RE.test(rawPath)) return true;
  if (DRIVE_PREFIX_RE.test(rawPath)) {
    if (rawPath.length < 3 || (rawPath[2] !== '/' && rawPath[2] !== '\\')) return true;
    if (rawPath.slice(2).includes(':')) return true;
  } else if (rawPath.includes(':')) {
    return true;
  }
  const segments = rawPath.split(/[\\/]/);
  for (const seg of segments) {
    const cleanSeg = seg.replace(/[ .]+$/, '');
    if (cleanSeg.length > 0 && DOS_DEVICE_RE.test(cleanSeg)) return true;
  }
  return false;
}

/**
 * [INTENT]: Verify `candidatePath` is inside or equal to `rootPath` using `path.relative` (never string-prefix checks).
 */
export function isPathContained(candidatePath: string, rootPath: string): boolean {
  const isWin = process.platform === 'win32';
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  const normRoot = isWin ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normCandidate = isWin ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

/**
 * [INTENT]: Verify both lexical and native realpath containment inside `rootPath` to block symlink/junction escapes.
 */
export function isRealPathContained(candidatePath: string, rootPath: string): boolean {
  if (!isPathContained(candidatePath, rootPath)) return false;
  try {
    return isPathContained(fs.realpathSync.native(candidatePath), fs.realpathSync.native(rootPath));
  } catch {
    return false;
  }
}

/**
 * [INTENT]: Read a bounded Buffer using O_NOFOLLOW + fstatSync size bounds to avoid symlink TOCTOU and OOM.
 */
export function readBoundedNoFollowBuffer(filePath: string, maxBytes: number): Buffer {
  if (hasUnsafeWin32PathSyntax(filePath)) {
    throw new Error(`Unsafe file path syntax: ${filePath}`);
  }
  const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (lst === undefined) {
    const err = new Error(`ENOENT: no such file, lstat '${filePath}'`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing symlink or non-regular file: ${filePath}`);
  }
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw new Error(`Target is not a regular file: ${filePath}`);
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
export function readSmallNoFollowFile(filePath: string, maxBytes: number): string | null {
  try {
    return readBoundedNoFollowBuffer(filePath, maxBytes).toString('utf8');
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
  const postStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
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

/**
 * [INTENT]: Safely open an output redirect file (`0o600`, `O_NOFOLLOW`, regular file check, optional root containment).
 */
export function openSafeOutputStreamFd(outPath: string, containmentRoot?: string): number {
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
  const postDirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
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
  const fd = fs.openSync(
    resolvedOut,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow,
    0o600,
  );
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Output target is not a regular file: ${resolvedOut}`);
    }
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}
