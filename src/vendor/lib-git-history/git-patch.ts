// @ts-nocheck

import { spawnGitBinaryStream, PATCH_BOUNDARY_STR } from './git-runner.js';
import type { CliArgs } from './cli.js';
import { DEFAULT_MAX_PATCH_LEN, flattenString, GIT_EXCLUDE_PATTERNS, GIT_STREAM_BUFFER_DEFAULT, truncateSafely, wantsPatchOutput } from './constants.js';
import { extractShaFromBuffer } from './parser-utils.js';
import { GIT_LOG_SAFE_CONFIG_ARGS, GIT_LOG_SAFE_POST_ARGS } from './security-git.js';
import { assertValidDiffContext, assertValidLockedGitArgs, assertValidStdinShas } from './security-utils.js';

export { wantsPatchOutput };

const DIFF_HEADER_NL = Buffer.from('\ndiff --git ');
const DIFF_HEADER_START = Buffer.from('diff --git ');

function isWhitespaceOnlyBuffer(buf: Buffer, start: number): boolean {
  const len = buf.length;
  for (let i = start; i < len; i++) {
    const b = buf[i] ?? 0;
    if (b < 0x80) {
      if (b !== 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x0D && b !== 0x0B && b !== 0x0C) {
        return false;
      }
      continue;
    }
    let end = Math.min(len, i + 64);
    while (end < len && end < i + 67 && ((buf[end] ?? 0) & 0xC0) === 0x80) {
      end++;
    }
    if (buf.toString('utf-8', i, end).trim().length > 0) return false;
    i = end - 1;
  }
  return true;
}

function truncateOversizedPatch(
  recordBuf: Buffer,
  startOffset: number,
  maxPatchLen: number,
): { patch: string; truncated: boolean } {
  const processedDiffs: string[] = [];
  let searchStart = startOffset;
  let truncated = false;
  let remainingBudget = maxPatchLen;

  const probeEnd = Math.min(recordBuf.length, searchStart + 10 + DIFF_HEADER_START.length);
  const firstDiff = recordBuf.subarray(searchStart, probeEnd).indexOf(DIFF_HEADER_START);
  if (firstDiff !== -1 && firstDiff < 10) {
    searchStart += firstDiff;
  }

  while (searchStart < recordBuf.length) {
    if (remainingBudget <= 0) {
      truncated = true;
      processedDiffs.push('...[remaining file patches truncated due to length]');
      break;
    }

    const nextDiff = recordBuf.indexOf(DIFF_HEADER_NL, searchStart + 1);
    const diffEnd = nextDiff !== -1 ? nextDiff : recordBuf.length;

    const maxBytes = remainingBudget * 3 + 64;
    const decodeEnd = diffEnd - searchStart > maxBytes ? searchStart + maxBytes : diffEnd;
    const diffText = recordBuf.toString('utf-8', searchStart, decodeEnd).trim();

    if (decodeEnd < diffEnd || diffText.length > remainingBudget) {
      truncated = true;
      processedDiffs.push(flattenString(truncateSafely(diffText, remainingBudget, '\n...[patch truncated due to length]')));
      remainingBudget = 0;
    } else if (diffText.length > 0) {
      processedDiffs.push(diffText);
      remainingBudget -= diffText.length;
    }

    if (nextDiff === -1) break;
    searchStart = nextDiff + 1;
  }

  return { patch: processedDiffs.filter(Boolean).join('\n'), truncated };
}

function formatPatchEntry(
  recordBuf: Buffer,
  startOffset: number,
  maxPatchLen: number,
  streamCapped: boolean,
): { patch: string; truncated: boolean } {
  if (recordBuf.length - startOffset <= maxPatchLen && !streamCapped) {
    return { patch: recordBuf.toString('utf-8', startOffset).trim(), truncated: false };
  }
  if (maxPatchLen === 0 && !streamCapped && isWhitespaceOnlyBuffer(recordBuf, startOffset)) {
    return { patch: '', truncated: false };
  }
  const truncatedRes = truncateOversizedPatch(recordBuf, startOffset, maxPatchLen);
  if (streamCapped && !truncatedRes.truncated) {
    const suffix = '...[patch truncated due to length]';
    return { patch: truncatedRes.patch ? `${truncatedRes.patch}\n${suffix}` : suffix, truncated: true };
  }
  return truncatedRes;
}

function mergePatchEntry(
  existing: { patch: string; truncated: boolean },
  next: { patch: string; truncated: boolean },
  maxPatchLen: number,
): { patch: string; truncated: boolean } {
  if (!next.patch) {
    return { patch: existing.patch, truncated: existing.truncated || next.truncated };
  }
  if (!existing.patch) {
    return { patch: next.patch, truncated: existing.truncated || next.truncated };
  }
  if (existing.truncated) {
    return existing;
  }
  const remaining = maxPatchLen - existing.patch.length - 1;
  if (remaining <= 0) {
    return { patch: `${existing.patch}\n...[remaining file patches truncated due to length]`, truncated: true };
  }
  if (next.patch.length > remaining) {
    return {
      patch: `${existing.patch}\n${flattenString(truncateSafely(next.patch, remaining, '\n...[patch truncated due to length]'))}`,
      truncated: true,
    };
  }
  return { patch: `${existing.patch}\n${next.patch}`, truncated: next.truncated };
}

export async function getPatchMap(
  lockedArgs: string[],
  args: CliArgs,
  stdinShas?: string,
  cwd: string = process.cwd(),
): Promise<Map<string, { patch: string; truncated: boolean }>> {
  assertValidStdinShas(stdinShas);
  assertValidLockedGitArgs(lockedArgs);
  const diffContext = assertValidDiffContext(args['diff-context']);
  if (!wantsPatchOutput(args)) return new Map();
  const patchBaseArgs = [...lockedArgs];
  const excludes = GIT_EXCLUDE_PATTERNS;
  if (patchBaseArgs.includes('--')) {
    patchBaseArgs.push(...excludes);
  } else {
    patchBaseArgs.push('--', ...excludes);
  }
  const patchArgs = [
    '--no-pager', ...GIT_LOG_SAFE_CONFIG_ARGS,
    'log', '-p', '--submodule=short', ...GIT_LOG_SAFE_POST_ARGS,
    diffContext !== undefined ? `-U${diffContext}` : '-U1',
    `--pretty=format:${PATCH_BOUNDARY_STR}%H%x0A`,
  ];
  if (stdinShas) patchArgs.push('--stdin', '--no-walk');
  patchArgs.push(...patchBaseArgs);

  const map = new Map<string, { patch: string; truncated: boolean }>();
  const parsedMaxPatchLen = args['max-patch-length'];
  const maxPatchLen = (parsedMaxPatchLen !== undefined && !Number.isNaN(parsedMaxPatchLen) && parsedMaxPatchLen >= 0) ? parsedMaxPatchLen : DEFAULT_MAX_PATCH_LEN;
  // [INVARIANT]: Converts UTF-16 maxPatchLen to a 4x UTF-8 byte cap + 4KB header slack; recordBuf.length >= truncateAtBytes serves as the streamCapped sentinel.
  const truncateAtBytes = Math.min(GIT_STREAM_BUFFER_DEFAULT, Math.max(4096, maxPatchLen * 4 + 4096));

  for await (const recordBuf of spawnGitBinaryStream(patchArgs, PATCH_BOUNDARY_STR, stdinShas, GIT_STREAM_BUFFER_DEFAULT, cwd, truncateAtBytes)) {
    const { sha: hash, shaEnd: hashEnd } = extractShaFromBuffer(recordBuf);
    if (!hash) continue;
    const nextEntry = formatPatchEntry(recordBuf, hashEnd + 1, maxPatchLen, recordBuf.length >= truncateAtBytes);
    const existing = map.get(hash);
    map.set(hash, existing ? mergePatchEntry(existing, nextEntry, maxPatchLen) : nextEntry);
  }

  return map;
}
