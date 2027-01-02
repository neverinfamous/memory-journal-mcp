// @ts-nocheck
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_ARRAY_LENGTH, MAX_RECORD_KEYS, MAX_RECORD_KEY_LEN, createNullProtoRecord } from './constants.js';
import { sanitizeLogText } from './security-format.js';

export const activeChildProcesses = new Set<ChildProcess>();

export function registerActiveProcess(proc: ChildProcess): void {
  activeChildProcesses.add(proc);
}

export function unregisterActiveProcess(proc: ChildProcess): void {
  activeChildProcesses.delete(proc);
}

export function cleanupActiveProcesses(): void {
  for (const proc of activeChildProcesses) {
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      try { proc.kill('SIGKILL'); } catch { /* process may have already exited */ }
    }
  }
}

const WIN32_UNC_OR_DEVICE_PREFIX_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
const WIN32_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const WIN32_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WIN32_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i;
const PATH_SPLIT_RE = /[\\/]+/;
const SAFE_STDIN_SHA_RE = /^[0-9a-zA-Z]{3,64}$/;

export {
  hasControlChar,
  scrubCredentialUrls,
  parseSafeHttpUrl,
  isSafeHttpUrl,
  isSafeRepoHost,
  sanitizeRepoPathSegments,
  encodeTrackerIssueToken,
  isValidSlackId,
  escapeMarkdownUrl,
  stripUnsafeDisplayChars,
  sanitizeLogText,
  escapeMarkdownInline,
  escapeMarkdownMultiline,
  escapeSlackMrkdwn,
} from './security-format.js';
import { hasControlChar } from './security-format.js';

function trimTrailingDotsSpaces(seg: string): string {
  let end = seg.length;
  while (end > 0) {
    const c = seg.charCodeAt(end - 1);
    if (c !== 0x20 && c !== 0x2e) break;
    end--;
  }
  return end === seg.length ? seg : seg.slice(0, end);
}

/** [INTENT]: Reject control chars, UNC/device namespaces, drive-relative paths, ADS colons, and reserved Win32 device names. */
export function hasUnsafeWin32PathSyntax(rawPath: string): boolean {
  if (!rawPath || hasControlChar(rawPath)) return true;
  if (WIN32_UNC_OR_DEVICE_PREFIX_RE.test(rawPath) || WIN32_DRIVE_RELATIVE_RE.test(rawPath)) return true;
  const rest = WIN32_DRIVE_PREFIX_RE.test(rawPath) ? rawPath.slice(2) : rawPath;
  if (rest.includes(':')) return true;
  for (const seg of rawPath.split(PATH_SPLIT_RE)) {
    if (!seg || seg === '.' || seg === '..') continue;
    const trimmed = trimTrailingDotsSpaces(seg);
    const dotIdx = trimmed.indexOf('.');
    const stem = dotIdx === -1 ? trimmed : trimTrailingDotsSpaces(trimmed.slice(0, dotIdx));
    if (WIN32_RESERVED_DEVICE_RE.test(stem)) return true;
  }
  return false;
}

export function isPathContained(rootRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel);
}

export type ContainedFileResult = { ok: true; realPath: string; size: number; stat: fs.Stats } | { ok: false; reason: string };

function validateContainedLstat(
  lstat: fs.Stats | undefined, resolvedTarget: string, rawPath: string, maxBytes?: number,
): { ok: true; size: number; stat: fs.Stats } | { ok: false; reason: string } {
  if (!lstat) return { ok: false, reason: `File does not exist: ${sanitizeLogText(resolvedTarget)}` };
  if (lstat.isSymbolicLink()) return { ok: false, reason: `Symlinks are not permitted: ${sanitizeLogText(resolvedTarget)}` };
  if (!lstat.isFile()) return { ok: false, reason: `Path is not a regular file: ${sanitizeLogText(resolvedTarget)}` };
  if (maxBytes !== undefined && lstat.size > maxBytes) return { ok: false, reason: `File exceeds ${maxBytes} byte limit: ${sanitizeLogText(rawPath)}` };
  return { ok: true, size: lstat.size, stat: lstat };
}

function finalizeContainedRealPath(
  realRoot: string, realTarget: string, rawPath: string, statCheck: { size: number; stat: fs.Stats },
): ContainedFileResult {
  if (!isPathContained(realRoot, realTarget) || path.relative(realRoot, realTarget) === '') return { ok: false, reason: `Path escapes repository root: ${sanitizeLogText(rawPath)}` };
  return { ok: true, realPath: realTarget, size: statCheck.size, stat: statCheck.stat };
}

export function assertContainedExistingFile(rootDir: string, rawPath: string, maxBytes?: number, preResolvedRootReal?: string): ContainedFileResult {
  if (hasUnsafeWin32PathSyntax(rawPath)) return { ok: false, reason: `Unsafe path syntax: ${sanitizeLogText(rawPath)}` };
  let realRoot: string;
  try { realRoot = preResolvedRootReal ?? fs.realpathSync(rootDir); }
  catch (err: unknown) { return { ok: false, reason: `Invalid base directory: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}` }; }
  const resolvedTarget = path.resolve(realRoot, rawPath);
  if (!isPathContained(realRoot, resolvedTarget) || path.relative(realRoot, resolvedTarget) === '') {
    return { ok: false, reason: `Path escapes repository root: ${sanitizeLogText(rawPath)}` };
  }
  const statCheck = validateContainedLstat(fs.lstatSync(resolvedTarget, { throwIfNoEntry: false }), resolvedTarget, rawPath, maxBytes);
  if (!statCheck.ok) return statCheck;
  try { return finalizeContainedRealPath(realRoot, fs.realpathSync(resolvedTarget), rawPath, statCheck); }
  catch (err: unknown) { return { ok: false, reason: `Failed to resolve real path: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}` }; }
}

export async function assertContainedExistingFileAsync(rootDir: string, rawPath: string, maxBytes?: number, preResolvedRootReal?: string): Promise<ContainedFileResult> {
  if (hasUnsafeWin32PathSyntax(rawPath)) return { ok: false, reason: `Unsafe path syntax: ${sanitizeLogText(rawPath)}` };
  let realRoot: string;
  try { realRoot = preResolvedRootReal ?? await fs.promises.realpath(rootDir); }
  catch (err: unknown) { return { ok: false, reason: `Invalid base directory: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}` }; }
  const resolvedTarget = path.resolve(realRoot, rawPath);
  if (!isPathContained(realRoot, resolvedTarget) || path.relative(realRoot, resolvedTarget) === '') {
    return { ok: false, reason: `Path escapes repository root: ${sanitizeLogText(rawPath)}` };
  }
  let lstat: fs.Stats | undefined;
  try {
    lstat = await fs.promises.lstat(resolvedTarget);
  } catch (err: unknown) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') lstat = undefined;
    else throw err;
  }
  const statCheck = validateContainedLstat(lstat, resolvedTarget, rawPath, maxBytes);
  if (!statCheck.ok) return statCheck;
  try { return finalizeContainedRealPath(realRoot, await fs.promises.realpath(resolvedTarget), rawPath, statCheck); }
  catch (err: unknown) { return { ok: false, reason: `Failed to resolve real path: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}` }; }
}

export function verifySameOpenFile(lstat: fs.Stats, fstat: fs.Stats): boolean {
  if (!fstat.isFile()) return false;
  if (lstat.ino !== 0 && fstat.ino !== 0) return lstat.dev === fstat.dev && lstat.ino === fstat.ino;
  return lstat.size === fstat.size && lstat.mtimeMs === fstat.mtimeMs;
}

export function verifyContainedOpenRead(rootDir: string, realPath: string, lstat: fs.Stats, fstat: fs.Stats, preResolvedRootReal?: string): boolean {
  if (!verifySameOpenFile(lstat, fstat)) return false;
  if (!fs.constants.O_NOFOLLOW || process.platform === 'win32') {
    const postLstat = fs.lstatSync(realPath);
    if (postLstat.isSymbolicLink() || !verifySameOpenFile(postLstat, fstat)) return false;
    if (!isPathContained(preResolvedRootReal ?? fs.realpathSync(rootDir), fs.realpathSync(realPath))) return false;
  }
  return true;
}

export async function verifyContainedOpenReadAsync(
  rootDir: string, realPath: string, lstat: fs.Stats, fstat: fs.Stats, preResolvedRootReal?: string,
): Promise<boolean> {
  if (!verifySameOpenFile(lstat, fstat)) return false;
  if (!fs.constants.O_NOFOLLOW || process.platform === 'win32') {
    const postLstat = await fs.promises.lstat(realPath);
    if (postLstat.isSymbolicLink() || !verifySameOpenFile(postLstat, fstat)) return false;
    const [realRoot, realTarget] = preResolvedRootReal !== undefined
      ? [preResolvedRootReal, await fs.promises.realpath(realPath)]
      : await Promise.all([fs.promises.realpath(rootDir), fs.promises.realpath(realPath)]);
    if (!isPathContained(realRoot, realTarget)) return false;
  }
  return true;
}

export type ContainedReadTextResult =
  | { ok: true; realPath: string; content: string }
  | { ok: false; reason: string };

export function readContainedTextFileSync(rootDir: string, rawPath: string, maxBytes: number, preResolvedRootReal?: string): ContainedReadTextResult {
  let realRoot: string;
  try {
    realRoot = preResolvedRootReal ?? fs.realpathSync(rootDir);
  } catch (err: unknown) {
    return { ok: false, reason: sanitizeLogText(err instanceof Error ? err.message : String(err)) };
  }
  const check = assertContainedExistingFile(rootDir, rawPath, maxBytes, realRoot);
  if (!check.ok) return check;
  let fd: number;
  try {
    fd = fs.openSync(check.realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err: unknown) {
    return { ok: false, reason: sanitizeLogText(err instanceof Error ? err.message : String(err)) };
  }
  try {
    const fstat = fs.fstatSync(fd);
    if (!verifyContainedOpenRead(rootDir, check.realPath, check.stat, fstat, realRoot) || fstat.size > maxBytes) {
      return { ok: false, reason: `File changed or exceeded ${maxBytes} bytes: ${sanitizeLogText(rawPath)}` };
    }
    const buf = Buffer.allocUnsafe(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const read = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { ok: true, realPath: check.realPath, content: buf.toString('utf8', 0, offset) };
  } catch (err: unknown) {
    return { ok: false, reason: sanitizeLogText(err instanceof Error ? err.message : String(err)) };
  } finally {
    try { fs.closeSync(fd); } catch { /* best-effort fd close */ }
  }
}

export type ContainedWriteFdResult =
  | { ok: true; fd: number; targetPath: string }
  | { ok: false; reason: string };

export function openContainedWriteFd(rootDir: string, rawPath: string): ContainedWriteFdResult {
  if (hasUnsafeWin32PathSyntax(rawPath)) return { ok: false, reason: `Unsafe output path syntax: ${sanitizeLogText(rawPath)}` };
  let realRoot: string;
  let realParent: string;
  try {
    realRoot = fs.realpathSync(rootDir);
    realParent = fs.realpathSync(path.dirname(path.resolve(realRoot, rawPath)));
  } catch (err: unknown) {
    return { ok: false, reason: `Target directory is unavailable: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}` };
  }
  if (!isPathContained(realRoot, realParent)) return { ok: false, reason: `Output path escapes repository root: ${sanitizeLogText(rawPath)}` };

  const safeTarget = path.join(realParent, path.basename(path.resolve(realRoot, rawPath)));
  const lstat = fs.lstatSync(safeTarget, { throwIfNoEntry: false });
  if (lstat && (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink > 1)) {
    return { ok: false, reason: `Refusing to write to symlink, hard link, or non-regular file: ${sanitizeLogText(safeTarget)}` };
  }
  const noFollow = fs.constants.O_NOFOLLOW;
  // [INVARIANT]: Omit O_TRUNC from openFlags and call ftruncateSync only after fstat and Win32 symlink-race verification.
  const openFlags = lstat
    ? fs.constants.O_WRONLY | (noFollow ?? 0)
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (noFollow ?? 0);

  let fd: number;
  try { fd = fs.openSync(safeTarget, openFlags, 0o600); }
  catch (err: unknown) { return { ok: false, reason: sanitizeLogText(err instanceof Error ? err.message : String(err)) }; }

  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.nlink > 1 || (lstat && !verifySameOpenFile(lstat, fstat))) {
      throw new Error(`Target changed, is hard-linked, or is not a regular file: ${sanitizeLogText(safeTarget)}`);
    }
    if (!noFollow || process.platform === 'win32') {
      const postLstat = fs.lstatSync(safeTarget);
      if (postLstat.isSymbolicLink() || !verifySameOpenFile(postLstat, fstat) || !isPathContained(realRoot, fs.realpathSync(safeTarget))) {
        throw new Error(`Target symlink race detected: ${sanitizeLogText(safeTarget)}`);
      }
    }
    try { fs.fchmodSync(fd, 0o600); } catch { /* ignore on Win32 */ }
    fs.ftruncateSync(fd, 0);
    return { ok: true, fd, targetPath: safeTarget };
  } catch (err: unknown) {
    try { fs.closeSync(fd); } catch { /* best-effort fd close on error */ }
    return { ok: false, reason: sanitizeLogText(err instanceof Error ? err.message : String(err)) };
  }
}

export function assertValidStdinShas(stdinShas: string | undefined): void {
  if (!stdinShas) return;
  let pos = 0;
  const len = stdinShas.length;
  while (pos <= len) {
    const nl = stdinShas.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    const line = stdinShas.slice(pos, end).trim();
    if (line && !SAFE_STDIN_SHA_RE.test(line)) {
      throw new Error(`Invalid commit SHA token in stdin stream: ${sanitizeLogText(line.slice(0, 32))}`);
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
}

const ALLOWED_LOCKED_GIT_FLAGS: ReadonlySet<string> = new Set([
  '-M', '-c', '--no-merges', '--first-parent', '--pickaxe-all', '-i', '-E', '--extended-regexp',
  '--reverse', '--all', '--full-history', '--full-diff', '--cc', '-m', '--fixed-strings',
]);
const ALLOWED_LOCKED_GIT_PREFIXES = ['--author=', '--grep=', '--since=', '--until=', '--diff-filter=', '-G', '-S'];
const SAFE_NON_NEG_INT_RE = /^(?:0|[1-9]\d*)$/;

export function assertValidLockedGitArgs(lockedArgs: readonly string[]): void {
  let pastEndOfOptions = false;
  let expectLimitCount = false;
  let prevWasDashC = false;
  for (const arg of lockedArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('Invalid NUL or non-string git argument.');
    if (expectLimitCount) {
      if (!SAFE_NON_NEG_INT_RE.test(arg)) throw new Error(`Invalid git -n count: ${sanitizeLogText(arg)}`);
      expectLimitCount = false; prevWasDashC = false; continue;
    }
    if (pastEndOfOptions) continue;
    if (arg === '--') { pastEndOfOptions = true; prevWasDashC = false; continue; }
    // [BOUNDARY]: -c is whitelisted only as git log's combined-diff flag; prevWasDashC blocks following key=value config injection.
    if (prevWasDashC && arg.includes('=')) throw new Error(`Unsafe git -c config argument: ${sanitizeLogText(arg)}`);
    prevWasDashC = arg === '-c';
    if (!arg.startsWith('-')) continue;
    if (arg === '-n') { expectLimitCount = true; continue; }
    if (ALLOWED_LOCKED_GIT_FLAGS.has(arg)) continue;
    if (ALLOWED_LOCKED_GIT_PREFIXES.some((p) => arg.startsWith(p))) continue;
    throw new Error(`Unsupported or unsafe git log option in lockedArgs: ${sanitizeLogText(arg)}`);
  }
  if (expectLimitCount) throw new Error('Trailing git -n option missing count.');
}

export function assertValidDiffContext(val: unknown): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
    const desc = typeof val === 'string' || typeof val === 'boolean' ? String(val) : (JSON.stringify(val) ?? typeof val);
    throw new Error(`Invalid diff-context value: ${sanitizeLogText(desc)}`);
  }
  return val;
}

export function copySafeStringRecord(raw: Record<string, unknown>): Record<string, string> {
  const out = createNullProtoRecord<string>();
  let count = 0;
  for (const k in raw) {
    if (!Object.hasOwn(raw, k)) continue;
    if (k.length > MAX_RECORD_KEY_LEN || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = raw[k];
    if (typeof v !== 'string') continue;
    if (count >= MAX_RECORD_KEYS) break;
    out[k] = v;
    count++;
  }
  return out;
}

// [INVARIANT]: Strips forbidden prototype keys into a null-prototype record and rejects non-string values, > MAX_RECORD_KEY_LEN keys, or > MAX_RECORD_KEYS entries so cache hydration fails closed and triggers git re-fetch.
export function copyStrictStringRecord(raw: Record<string, unknown>): Record<string, string> | null {
  const out = createNullProtoRecord<string>();
  let count = 0;
  for (const k in raw) {
    if (!Object.hasOwn(raw, k)) continue;
    const v = raw[k];
    if (typeof v !== 'string') return null;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k.length > MAX_RECORD_KEY_LEN) return null;
    if (++count > MAX_RECORD_KEYS) return null;
    out[k] = v;
  }
  return out;
}

export function copySafeStringArrayRecord(raw: Record<string, unknown>): Record<string, string[]> | null {
  const out = createNullProtoRecord<string[]>();
  let count = 0;
  for (const k in raw) {
    if (!Object.hasOwn(raw, k)) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = raw[k];
    if (
      k.length > MAX_RECORD_KEY_LEN ||
      !Array.isArray(v) ||
      v.length > MAX_ARRAY_LENGTH ||
      !v.every((item) => typeof item === 'string')
    ) {
      return null;
    }
    if (++count > MAX_RECORD_KEYS) return null;
    out[k] = v;
  }
  return out;
}

const MAX_SAFE_PLAIN_NODES = 1024;

export function copySafePlainValue(val: unknown, depth = 0, budget: { remaining: number } = { remaining: MAX_SAFE_PLAIN_NODES }): unknown {
  if (budget.remaining <= 0) return '[MaxNodesExceeded]';
  budget.remaining--;
  if (val === null || typeof val !== 'object') return val;
  if (depth >= 8) return '[MaxDepthExceeded]';
  if (Array.isArray(val)) {
    const capped = val.length > MAX_ARRAY_LENGTH ? val.slice(0, MAX_ARRAY_LENGTH) : val;
    return capped.map((v) => copySafePlainValue(v, depth + 1, budget));
  }
  const out = createNullProtoRecord<unknown>();
  let count = 0;
  for (const k in val) {
    if (!Object.hasOwn(val, k)) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k.length > MAX_RECORD_KEY_LEN) continue;
    if (++count > MAX_RECORD_KEYS) break;
    const v: unknown = Object.getOwnPropertyDescriptor(val, k)?.value;
    out[k] = copySafePlainValue(v, depth + 1, budget);
  }
  return out;
}
