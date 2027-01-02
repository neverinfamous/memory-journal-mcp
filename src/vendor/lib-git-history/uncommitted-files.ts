// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import type { FileStatus } from './schema.js';
import { flattenString, getLanguage, MAX_PARSED_FILES, parseNumstatLineIntoMap, type NumstatCommitMap } from './constants.js';
import {
  assertContainedExistingFile, assertContainedExistingFileAsync, sanitizeLogText, scrubCredentialUrls,
  verifyContainedOpenRead, verifyContainedOpenReadAsync,
} from './security-utils.js';

const MAX_UNTRACKED_STAT_BYTES = 5 * 1024 * 1024;
const BINARY_PEEK_BYTES = 8192;
const STREAM_READ_CHUNK_BYTES = 65536;
const UNTRACKED_ASYNC_CONCURRENCY = 8;
// [INVARIANT]: Shared scratch buffer; only synchronous countUntrackedLines may reuse it (async path allocates per-worker buffers).
const SYNC_SCRATCH_BUFFER = Buffer.allocUnsafe(STREAM_READ_CHUNK_BYTES);
const NEWLINE_SPLIT_REGEX = /\r?\n/;
const UNMERGED_STATUS_CODES: ReadonlySet<string> = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export type UncommittedFilesResult = {
  files: FileStatus[];
  fileCount: number;
  totalInsertions: number;
  totalDeletions: number;
  isFilesTruncated?: boolean;
};

type ParsedStatusEntry = { mappedStatus: string; isUntracked: boolean; file: string; oldFile?: string };

function countNewlinesInSlice(buf: Buffer, len: number): number {
  if (len <= 0) return 0;
  const view = len < buf.length ? buf.subarray(0, len) : buf;
  let newlines = 0;
  let pos = 0;
  while (pos < len) {
    const next = view.indexOf(0x0a, pos);
    if (next === -1) break;
    newlines++;
    pos = next + 1;
  }
  return newlines;
}

function warnUntrackedReadError(relFile: string, err: unknown): number {
  if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return 0;
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[lib-git-history] Warning: Failed to read untracked file '${sanitizeLogText(relFile)}': ${sanitizeLogText(scrubCredentialUrls(detail))}`);
  return 0;
}

function countUntrackedLines(realCwd: string, relFile: string): number {
  try {
    const check = assertContainedExistingFile(realCwd, relFile, MAX_UNTRACKED_STAT_BYTES, realCwd);
    if (!check.ok || check.size === 0) return 0;
    const fd = fs.openSync(check.realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!verifyContainedOpenRead(realCwd, check.realPath, check.stat, fs.fstatSync(fd), realCwd)) return 0;
      const firstReadCap = Math.min(check.size, STREAM_READ_CHUNK_BYTES);
      const bytesRead = fs.readSync(fd, SYNC_SCRATCH_BUFFER, 0, firstReadCap, 0);
      if (bytesRead <= 0 || SYNC_SCRATCH_BUFFER.subarray(0, Math.min(bytesRead, BINARY_PEEK_BYTES)).includes(0)) return 0;
      let totalNewlines = countNewlinesInSlice(SYNC_SCRATCH_BUFFER, bytesRead);
      let lastByte = SYNC_SCRATCH_BUFFER[bytesRead - 1] ?? 0;
      let offset = bytesRead;
      while (offset < check.size) {
        const readNow = fs.readSync(fd, SYNC_SCRATCH_BUFFER, 0, Math.min(STREAM_READ_CHUNK_BYTES, check.size - offset), offset);
        if (readNow <= 0) break;
        totalNewlines += countNewlinesInSlice(SYNC_SCRATCH_BUFFER, readNow);
        lastByte = SYNC_SCRATCH_BUFFER[readNow - 1] ?? lastByte;
        offset += readNow;
      }
      return lastByte === 0x0a ? totalNewlines : totalNewlines + 1;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: unknown) {
    return warnUntrackedReadError(relFile, err);
  }
}

async function readRemainingUntrackedChunks(
  handle: fs.promises.FileHandle, buf: Buffer, fileSize: number, offset: number, totalNewlines: number, lastByte: number,
): Promise<{ totalNewlines: number; lastByte: number }> {
  if (offset >= fileSize) return { totalNewlines, lastByte };
  const next = await handle.read(buf, 0, Math.min(buf.length, fileSize - offset), offset);
  if (next.bytesRead <= 0) return { totalNewlines, lastByte };
  return readRemainingUntrackedChunks(
    handle, buf, fileSize, offset + next.bytesRead,
    totalNewlines + countNewlinesInSlice(buf, next.bytesRead), buf[next.bytesRead - 1] ?? lastByte,
  );
}

async function countUntrackedLinesAsync(realCwd: string, relFile: string, sharedBuf?: Buffer): Promise<number> {
  try {
    const check = await assertContainedExistingFileAsync(realCwd, relFile, MAX_UNTRACKED_STAT_BYTES, realCwd);
    if (!check.ok || check.size === 0) return 0;
    const handle = await fs.promises.open(check.realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!await verifyContainedOpenReadAsync(realCwd, check.realPath, check.stat, await handle.stat(), realCwd)) return 0;
      const buf = sharedBuf ?? Buffer.allocUnsafe(Math.min(check.size, STREAM_READ_CHUNK_BYTES));
      const first = await handle.read(buf, 0, Math.min(buf.length, check.size), 0);
      if (first.bytesRead <= 0 || buf.subarray(0, Math.min(first.bytesRead, BINARY_PEEK_BYTES)).includes(0)) return 0;
      const { totalNewlines, lastByte } = await readRemainingUntrackedChunks(
        handle, buf, check.size, first.bytesRead, countNewlinesInSlice(buf, first.bytesRead), buf[first.bytesRead - 1] ?? 0,
      );
      return lastByte === 0x0a ? totalNewlines : totalNewlines + 1;
    } finally {
      await handle.close();
    }
  } catch (err: unknown) {
    return warnUntrackedReadError(relFile, err);
  }
}

export function parseGitUserConfig(stdout: string): { author: string; email: string } {
  let author = 'Unknown';
  let email = 'unknown@example.com';
  if (!stdout) return { author, email };
  for (const line of stdout.split(NEWLINE_SPLIT_REGEX)) {
    if (line.startsWith('user.name ')) {
      const val = line.slice('user.name '.length).trim();
      if (val) author = val;
    } else if (line.startsWith('user.email ')) {
      const val = line.slice('user.email '.length).trim();
      if (val) email = val;
    }
  }
  return { author, email };
}

export function parseUncommittedNumstat(numstat: string): NumstatCommitMap {
  const numstatsMap: NumstatCommitMap = new Map();
  if (!numstat) return numstatsMap;
  const parts = numstat.split('\0');
  let i = 0;
  const readNext = (): string | null => (i < parts.length ? (parts[i++] ?? '') : null);
  while (i < parts.length) {
    const part = parts[i++];
    if (part) parseNumstatLineIntoMap(part, readNext, numstatsMap);
  }
  return numstatsMap;
}

function parseStatusEntries(nameStatus: string): ParsedStatusEntry[] {
  const entries: ParsedStatusEntry[] = [];
  if (!nameStatus) return entries;
  const parts = nameStatus.split('\0');
  for (let i = 0; i < parts.length - 1; i++) {
    const statusLine = parts[i];
    if (!statusLine) continue;
    const xy = statusLine.slice(0, 2);
    const file = statusLine.slice(3);
    let oldFile: string | undefined;
    // [BOUNDARY]: git status --porcelain -z emits "XY new\0old\0" for renames/copies (opposite of --numstat -z's old\0new\0 order).
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') { i++; oldFile = parts[i]; }
    const isUntracked = xy === '??';
    const mappedStatus = isUntracked ? 'U' : UNMERGED_STATUS_CODES.has(xy) ? xy : (xy[0] !== ' ' && xy[0] !== '?') ? (xy[0] ?? xy) : (xy[1] !== ' ' ? (xy[1] ?? xy) : xy);
    entries.push(oldFile ? { mappedStatus, isUntracked, file, oldFile } : { mappedStatus, isUntracked, file });
  }
  return entries;
}

function buildFilesFromEntries(
  entries: ParsedStatusEntry[], numstatsMap: NumstatCommitMap, untrackedCounts: Map<string, number>, omitFiles = false, filesOnly = false,
): UncommittedFilesResult {
  const files: FileStatus[] = [];
  let totalInsertions = 0;
  let totalDeletions = 0;
  let isFilesTruncated = false;
  for (const { mappedStatus, isUntracked, file, oldFile } of entries) {
    const stats: { insertions: number; deletions: number; isBinary?: boolean } = filesOnly
      ? { insertions: 0, deletions: 0 }
      : (numstatsMap.get(file) ?? { insertions: isUntracked ? (untrackedCounts.get(file) ?? 0) : 0, deletions: 0 });
    totalInsertions += stats.insertions;
    totalDeletions += stats.deletions;
    if (omitFiles) continue;
    if (files.length >= MAX_PARSED_FILES) {
      isFilesTruncated = true;
      continue;
    }
    const flatFile = flattenString(file);
    const lang = getLanguage(flatFile);
    const item: FileStatus = filesOnly
      ? { status: flattenString(mappedStatus), file: flatFile }
      : { status: flattenString(mappedStatus), file: flatFile, insertions: stats.insertions, deletions: stats.deletions };
    if (oldFile) item.oldFile = flattenString(oldFile);
    if (lang) item.language = lang;
    if (stats.isBinary) item.isBinary = true;
    files.push(item);
  }
  return { files, fileCount: entries.length, totalInsertions, totalDeletions, ...(isFilesTruncated ? { isFilesTruncated: true } : {}) };
}

export function parseUncommittedFiles(
  cwd: string, nameStatus: string, numstatsMap: NumstatCommitMap, omitFiles = false, filesOnly = false,
): UncommittedFilesResult {
  const entries = parseStatusEntries(nameStatus);
  if (entries.length === 0) return { files: [], fileCount: 0, totalInsertions: 0, totalDeletions: 0 };
  const untrackedCounts = new Map<string, number>();
  if (!filesOnly) {
    let realCwd: string | undefined;
    for (const e of entries) {
      if (e.isUntracked && !numstatsMap.has(e.file)) {
        realCwd ??= fs.realpathSync(path.resolve(cwd));
        untrackedCounts.set(e.file, countUntrackedLines(realCwd, e.file));
      }
    }
  }
  return buildFilesFromEntries(entries, numstatsMap, untrackedCounts, omitFiles, filesOnly);
}

export async function parseUncommittedFilesAsync(
  cwd: string, nameStatus: string, numstatsMap: NumstatCommitMap, omitFiles = false, filesOnly = false,
): Promise<UncommittedFilesResult> {
  const entries = parseStatusEntries(nameStatus);
  if (entries.length === 0) return { files: [], fileCount: 0, totalInsertions: 0, totalDeletions: 0 };
  const untrackedCounts = new Map<string, number>();
  if (!filesOnly) {
    const untrackedFiles: string[] = [];
    for (const e of entries) {
      if (e.isUntracked && !numstatsMap.has(e.file)) untrackedFiles.push(e.file);
    }
    if (untrackedFiles.length > 0) {
      const realCwd = await fs.promises.realpath(path.resolve(cwd));
      const nextIdxRef = { i: 0 };
      const drainWorker = async (): Promise<void> => {
        const buf = Buffer.allocUnsafe(STREAM_READ_CHUNK_BYTES);
        const step = async (): Promise<void> => {
          if (nextIdxRef.i >= untrackedFiles.length) return;
          const file = untrackedFiles[nextIdxRef.i++];
          if (file !== undefined) untrackedCounts.set(file, await countUntrackedLinesAsync(realCwd, file, buf));
          await step();
        };
        await step();
      };
      await Promise.allSettled(Array.from({ length: Math.min(UNTRACKED_ASYNC_CONCURRENCY, untrackedFiles.length) }, drainWorker));
    }
  }
  return buildFilesFromEntries(entries, numstatsMap, untrackedCounts, omitFiles, filesOnly);
}
