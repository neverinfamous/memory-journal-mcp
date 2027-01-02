// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestorsWithinRoot, hasUnsafeWin32PathSyntax, isPathContained } from './path-safety.js';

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
