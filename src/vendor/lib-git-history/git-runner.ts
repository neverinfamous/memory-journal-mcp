// @ts-nocheck
import { spawn, execFileSync } from 'node:child_process';
import type { CliArgs } from './cli.js';
import { isValidExtendedRegex } from './security-regex.js';
import {
  activeProcesses,
  cleanupProcesses,
  isErrnoException,
  setupGitProcessLifecycle,
  spawnGitWithEnoentGuard,
  writeStdinShas,
} from './git-process-lifecycle.js';
import {
  GIT_TIMEOUT_MS,
  GIT_CMD_MAX_BUFFER,
  GIT_STREAM_BUFFER_DEFAULT,
  UNIQUE_ID,
  RECORD_SEPARATOR,
  FIELD_SEPARATOR,
  NUMSTAT_BOUNDARY_STR,
  PATCH_BOUNDARY_STR,
  FULL_SHA_REGEX,
  parseDescribeLong,
} from './constants.js';
import {
  assertValidStreamLimits,
  drainTextChunks,
  hasCrossChunkTextBoundary,
  retainTextBoundaryTailFromChunks,
  hasCrossChunkBoundary,
  drainBinaryChunks,
  captureChunksPrefixAndDrop,
  retainBoundaryTailFromChunks,
  MAX_BINARY_BOUNDARY_BYTES,
  shouldTruncateBinaryTail,
  type TextStreamState,
  type BinaryStreamState,
} from './git-stream-buffers.js';

export { UNIQUE_ID, RECORD_SEPARATOR, FIELD_SEPARATOR, NUMSTAT_BOUNDARY_STR, PATCH_BOUNDARY_STR };
export { activeProcesses, cleanupProcesses, setupGitProcessLifecycle };

const UNBORN_HEAD_RE = /unknown revision|ambiguous argument 'HEAD'|bad revision 'HEAD'|needed a single revision/i;

export function getHeadSha(cwd: string = process.cwd()): string {
  try {
    return execFileSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_CMD_MAX_BUFFER, windowsHide: true }).trim() || 'HEAD';
  } catch (err: unknown) {
    if (isErrnoException(err) && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT')) throw err;
    const msg = `${err instanceof Error ? err.message : String(err)} ${err instanceof Error && 'stderr' in err ? String(err.stderr) : ''}`;
    if (UNBORN_HEAD_RE.test(msg)) return 'HEAD';
    throw err;
  }
}

function resolvePreviousTagName(
  tagName: string,
  execOpts: { cwd: string; encoding: 'utf-8'; stdio: ('ignore' | 'pipe')[]; timeout: number; maxBuffer: number; windowsHide: boolean },
): string | null {
  try {
    const prevRaw = execFileSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'describe', '--tags', '--long', '--abbrev=40', '--end-of-options', `${tagName}^`], execOpts).trim();
    const prev = parseDescribeLong(prevRaw);
    if (!prev || !prev.tagName || prev.tagName.startsWith('-')) return null;
    return prev.tagName;
  } catch (err: unknown) {
    if (isErrnoException(err) && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT')) throw err;
    return null;
  }
}

export function getGitTagRange(cwd: string = process.cwd()): { range: string; isFallback: boolean; headSha: string } {
  let headSha = 'HEAD';
  const execOpts = { cwd, encoding: 'utf-8' as const, stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe')[], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_CMD_MAX_BUFFER, windowsHide: true };
  try {
    // [INTENT]: Single `describe --tags --long --abbrev=40 --always` yields HEAD SHA, nearest tag, and distance in 1 spawn.
    const raw = execFileSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', 'describe', '--tags', '--long', '--abbrev=40', '--always'], execOpts).trim();
    const parsed = parseDescribeLong(raw);
    if (!parsed) {
      if (FULL_SHA_REGEX.test(raw)) headSha = raw;
      return { range: 'HEAD', isFallback: true, headSha };
    }
    headSha = parsed.sha;
    let tagName = parsed.tagName;
    if (!tagName || tagName.startsWith('-')) {
      return { range: 'HEAD', isFallback: true, headSha };
    }
    if (parsed.distance === 0) {
      const prevTag = resolvePreviousTagName(tagName, execOpts);
      if (!prevTag) return { range: 'HEAD', isFallback: true, headSha };
      tagName = prevTag;
    }
    return { range: `${tagName}..HEAD`, isFallback: false, headSha };
  } catch (err: unknown) {
    if (isErrnoException(err) && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT')) throw err;
  }
  return { range: 'HEAD', isFallback: true, headSha };
}

export function buildGitBaseArgs(args: CliArgs, targetRange: string | undefined): string[] {
  if (targetRange && targetRange.trim().startsWith('-')) {
    throw new Error(`Invalid target range: ${targetRange}. Range must not start with '-'.`);
  }
  const gitArgs: string[] = [];
  // [INVARIANT]: Never emit `-c` when `--no-body` omits `--raw`/`--numstat`/`--name-status`, because standalone `-c` implies `-p` (full unified diffs on every commit).
  const hasDiffArgs = Boolean(args['diff-filter'] || args['patch-search'] || args.pickaxe);
  if (!args['no-body'] || hasDiffArgs) gitArgs.push('-M');
  if (args['include-merges'] || args['first-parent']) {
    if (!args['no-body']) gitArgs.push('-c');
  } else {
    gitArgs.push('--no-merges');
  }

  if (args.author) gitArgs.push(`--author=${args.author}`);
  if (args.search && args.grep) {
    throw new Error('Cannot combine --search and --grep; use one or the other.');
  }
  if (args.search) {
    gitArgs.push(`--grep=${args.search}`);
    gitArgs.push('--fixed-strings');
  }
  if (args.grep) gitArgs.push(`--grep=${args.grep}`);
  if (args.author || args.search || args.grep || args['patch-search'] || args.pickaxe) {
    if (!gitArgs.includes('-i')) gitArgs.push('-i');
  }
  if (args.grep) {
    if (isValidExtendedRegex(args.grep)) {
      if (!gitArgs.includes('-E')) gitArgs.push('-E');
    } else if (!gitArgs.includes('--fixed-strings')) {
      gitArgs.push('--fixed-strings');
    }
  }
  if (args.since) gitArgs.push(`--since=${args.since}`);
  if (args.until) gitArgs.push(`--until=${args.until}`);
  if (args['first-parent']) gitArgs.push('--first-parent');
  if (args['patch-search']) {
    gitArgs.push(`-G${args['patch-search']}`);
    if (!gitArgs.includes('--pickaxe-all')) gitArgs.push('--pickaxe-all');
  }
  if (args.pickaxe) {
    gitArgs.push(`-S${args.pickaxe}`);
    if (!gitArgs.includes('--pickaxe-all')) gitArgs.push('--pickaxe-all');
  }
  if (args['diff-filter']) {
    let df = args['diff-filter'];
    // [INTENT]: Append Git's all-or-none '*' modifier so matching commits retain their full file list instead of filtering individual diff paths.
    if (!df.includes('*')) df += '*';
    gitArgs.push(`--diff-filter=${df}`);
  }
  if (args.reverse) gitArgs.push('--reverse');

  const hasTsFilters = Boolean(args.category || args.type || args.breaking || args['changelog-only'] || args.impact || args.confidence);
  const hasNativeFilters = Boolean(args.author || args.search || args.grep || args['patch-search'] || args.pickaxe || args.path || args.since || args.until || args['diff-filter']);

  if (args.all && (!targetRange || targetRange === 'HEAD')) {
    gitArgs.push('--all');
  } else if (!targetRange || targetRange === 'HEAD') {
    const format = args.format?.replace(/^["']|["']$/g, '');
    const isJsonFormat = format === undefined || format === '' || format === 'json' || format === 'json-array';
    if (args.limit === undefined && !hasTsFilters && !hasNativeFilters && !args.reverse && isJsonFormat) gitArgs.push('-n', '100');
    else if ((hasTsFilters || (args.limit === undefined && !isJsonFormat)) && !args.reverse) gitArgs.push('-n', '50000');
    gitArgs.push('HEAD');
  } else {
    gitArgs.push(targetRange);
  }

  if (args.limit !== undefined && !hasTsFilters && !args.reverse) {
    if (!gitArgs.includes('-n')) gitArgs.push('-n', String(args.limit));
  }

  if (args.path) gitArgs.push('--full-diff', '--', args.path);
  return gitArgs;
}

function consumeTextChunk(
  rawChunk: unknown, state: TextStreamState, maxBufferLimit: number, separator: string,
): string[] | null {
  const textChunk = typeof rawChunk === 'string' ? rawChunk : String(rawChunk);
  state.chunks.push(textChunk);
  state.chunksLength += textChunk.length;
  const hasBoundary =
    textChunk.indexOf(separator) !== -1 ||
    (state.chunksLength > textChunk.length && hasCrossChunkTextBoundary(state.chunks, textChunk, separator));
  if (hasBoundary) return drainTextChunks(state, maxBufferLimit, separator);
  if (state.droppingMassiveCommit) {
    retainTextBoundaryTailFromChunks(state, separator.length);
    return null;
  }
  if (state.chunksLength >= maxBufferLimit) {
    console.warn(`Warning: Git record buffer exceeded ${Math.round(maxBufferLimit / 1024 / 1024)}MB. Dropping massive commit to prevent memory exhaustion.`);
    state.droppingMassiveCommit = true;
    retainTextBoundaryTailFromChunks(state, separator.length);
  }
  return null;
}

export async function* streamGitRecords(
  args: string[],
  cwd: string = process.cwd(),
  maxBufferLimit: number = GIT_STREAM_BUFFER_DEFAULT,
  stdinShas?: string,
  separator: string = RECORD_SEPARATOR,
  spawnFn: typeof spawn = spawn,
): AsyncGenerator<string> {
  assertValidStreamLimits(maxBufferLimit);
  if (separator.length === 0) throw new Error('streamGitRecords separator must not be empty');
  const ac = new AbortController();
  const hasStdin = stdinShas !== undefined;
  const proc = spawnGitWithEnoentGuard(['--no-pager', ...args], cwd, ac.signal, hasStdin, spawnFn);
  const stdout = proc.stdout;
  if (!stdout || !proc.stderr || (hasStdin && !proc.stdin)) {
    activeProcesses.delete(proc);
    try { proc.kill('SIGKILL'); } catch { /* process may have already exited */ }
    throw new Error('Missing stdio');
  }

  if (stdinShas !== undefined && proc.stdin) writeStdinShas(proc.stdin, stdinShas);
  stdout.setEncoding('utf-8');
  proc.stderr.setEncoding('utf-8');
  const { resetTimeout, processComplete, getStreamError, cleanup } = setupGitProcessLifecycle(proc, ac, 'streamGitRecords', cwd);
  const state: TextStreamState = { chunks: [], chunksLength: 0, droppingMassiveCommit: false };

  try {
    try {
      for await (const chunk of stdout) {
        const streamError = getStreamError();
        if (streamError) throw streamError;
        resetTimeout();
        const emitted = consumeTextChunk(chunk, state, maxBufferLimit, separator);
        if (emitted) yield* emitted;
      }
    } catch (err: unknown) {
      const streamError = getStreamError();
      if (streamError) throw streamError;
      if (err instanceof Error && err.message === 'Premature close') await processComplete;
      else throw err;
    }
    await processComplete;
    if (!state.droppingMassiveCommit && state.chunksLength > 0 && state.chunksLength < maxBufferLimit) {
      const remaining = state.chunks.length === 1 && state.chunks[0] !== undefined ? state.chunks[0] : state.chunks.join('');
      if (remaining.trim()) yield remaining;
    }
  } finally { cleanup(); }
}

function consumeBinaryChunk(
  rawChunk: unknown, state: BinaryStreamState, boundary: Buffer, maxBufferLimit: number, truncateAtBytes?: number,
): Buffer[] | null {
  const buf: Buffer = Buffer.isBuffer(rawChunk)
    ? rawChunk
    : Buffer.from(typeof rawChunk === 'string' || rawChunk instanceof Uint8Array ? rawChunk : String(rawChunk));
  state.chunks.push(buf);
  state.chunksLength += buf.length;
  const hasBoundary = buf.indexOf(boundary) !== -1 || (state.chunksLength > buf.length && hasCrossChunkBoundary(state.chunks, buf, boundary));
  if (hasBoundary) return drainBinaryChunks(state, boundary, maxBufferLimit, truncateAtBytes);
  if (state.droppingMassiveRecord) { retainBoundaryTailFromChunks(state, boundary.length); return null; }
  if (truncateAtBytes !== undefined && shouldTruncateBinaryTail(state.chunksLength, boundary.length, truncateAtBytes)) {
    captureChunksPrefixAndDrop(state, boundary.length, truncateAtBytes);
    return null;
  }
  if (state.chunksLength >= maxBufferLimit && (truncateAtBytes === undefined || truncateAtBytes > maxBufferLimit)) {
    console.warn(`Warning: Git binary buffer exceeded ${Math.round(maxBufferLimit / 1024 / 1024)}MB. Dropping buffer to prevent memory exhaustion.`);
    state.droppingMassiveRecord = true;
    retainBoundaryTailFromChunks(state, boundary.length);
  }
  return null;
}

export async function* spawnGitBinaryStream(
  args: string[], boundaryStr: string, stdinShas?: string,
  maxBufferLimit: number = GIT_STREAM_BUFFER_DEFAULT, cwd: string = process.cwd(), truncateAtBytes?: number,
): AsyncGenerator<Buffer, void, unknown> {
  assertValidStreamLimits(maxBufferLimit, truncateAtBytes);
  const boundaryByteLen = Buffer.byteLength(boundaryStr);
  if (boundaryByteLen === 0 || boundaryByteLen > MAX_BINARY_BOUNDARY_BYTES) {
    throw new Error(`spawnGitBinaryStream boundaryStr length must be between 1 and ${MAX_BINARY_BOUNDARY_BYTES} bytes`);
  }
  const ac = new AbortController();
  const hasStdin = Boolean(stdinShas);
  const proc = spawnGitWithEnoentGuard(args, cwd, ac.signal, hasStdin);
  if (!proc.stdout || !proc.stderr || (hasStdin && !proc.stdin)) {
    activeProcesses.delete(proc);
    try { proc.kill('SIGKILL'); } catch { /* process may have already exited */ }
    throw new Error('Missing stdio');
  }
  if (stdinShas && proc.stdin) writeStdinShas(proc.stdin, stdinShas);
  const { resetTimeout, processComplete, getStreamError, cleanup } = setupGitProcessLifecycle(proc, ac, 'spawnGitBinaryStream', cwd);
  const state: BinaryStreamState = { chunks: [], chunksLength: 0, droppingMassiveRecord: false, cappedPrefix: null };
  const boundary = Buffer.from(boundaryStr);
  try {
    try {
      for await (const rawChunk of proc.stdout) {
        const streamError = getStreamError();
        if (streamError) throw streamError;
        resetTimeout();
        const emitted = consumeBinaryChunk(rawChunk, state, boundary, maxBufferLimit, truncateAtBytes);
        if (emitted) yield* emitted;
      }
    } catch (err: unknown) {
      const streamError = getStreamError();
      if (streamError) throw streamError;
      if (err instanceof Error && err.message === 'Premature close') await processComplete;
      else throw err;
    }
    await processComplete;
    if (state.droppingMassiveRecord) { if (state.cappedPrefix) { yield state.cappedPrefix; state.cappedPrefix = null; } }
    else if (state.chunksLength > 0) {
      const finalBuf = state.chunks.length === 1 && state.chunks[0] !== undefined ? state.chunks[0] : Buffer.concat(state.chunks, state.chunksLength);
      if (truncateAtBytes !== undefined && finalBuf.length > truncateAtBytes) {
        const sliced = finalBuf.subarray(0, truncateAtBytes);
        yield finalBuf.buffer.byteLength > truncateAtBytes * 2 ? Buffer.from(sliced) : sliced;
      } else {
        yield finalBuf;
      }
    }
  } finally { cleanup(); }
}
