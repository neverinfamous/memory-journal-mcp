// @ts-nocheck
/**
 * [INTENT]: Post-commit promotion of daytime test receipts in `<gitCommonDir>/info/test-receipts.jsonl`.
 * [INVARIANT]: 100% path-neutral (vendored into `memory-journal-mcp`). Retains still-dirty unstaged
 * `dirtyHashes` entries on partial `--only` commits and rejects promotion if any committed or dirty
 * file was not hashed at test time or diverged post-test.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hasGitDirEnvOverride } from './commit-git-paths.js';

const MAX_LEDGER_READ_BYTES = 3 * 1024 * 1024;
const MAX_LEDGER_COMPACT_BYTES = 2 * 1024 * 1024;
const KEEP_COMPACT_LINES = 1000;
const MAX_PROMOTE_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 1000;
const MAX_HASH_FILE_BYTES = 5 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const GIT_ENV_STRIP_RE =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|SHALLOW_FILE|NAMESPACE|REPLACE_REF_BASE|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS|CONFIG_GLOBAL|CONFIG_SYSTEM|OPTIONAL_LOCKS|TERMINAL_PROMPT|CONFIG_NOSYSTEM|NO_REPLACE_OBJECTS)$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ReceiptSchema = z
  .object({
    v: z.literal(1),
    timestamp: z.string().min(1).max(64),
    runner: z.enum(['vitest', 'playwright', 'bun']),
    headSha: z.string().regex(HEX_SHA_40_RE),
    testFiles: z.array(z.string().min(1).max(512)).min(1).max(5000),
    dirtyHashes: z.record(z.string().min(1).max(512).refine((k) => !k.includes('\0')), z.string().min(1).max(128)),
    durationMs: z.number().nonnegative(),
    promotedFromSha: z.string().regex(HEX_SHA_40_RE).optional(),
  })
  .strict();

// [BOUNDARY]: Sanitizes Git subprocesses (receipt probes and --amend/--rescore commands) by stripping GIT_* repo/config overrides and forcing GIT_OPTIONAL_LOCKS=0, GIT_TERMINAL_PROMPT=0, GIT_CONFIG_NOSYSTEM=1, and GIT_NO_REPLACE_OBJECTS=1 to prevent repo redirection, config injection, replace-object spoofing, prompts, and index.lock contention.
export function getSanitizedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_ENV_STRIP_RE.test(k)) {
      env[k] = v;
    }
  }
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_NO_REPLACE_OBJECTS'] = '1';
  return env;
}

function isPathOutsideRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function resolveRealPathInside(targetPath: string, rootRealPath: string): string | null {
  try {
    const resolved = fs.realpathSync.native(targetPath);
    const rel = path.relative(rootRealPath, resolved);
    return isPathOutsideRoot(rel) ? null : resolved;
  } catch {
    return null;
  }
}

function isNodeErrorCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}

function readRegularFileNoFollowBounded(
  filePath: string,
  maxBytes: number,
  knownLstat?: fs.Stats,
): Buffer | null {
  try {
    const lstat = knownLstat ?? fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (lstat === undefined || lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > maxBytes) return null;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > maxBytes || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) return null;
      const allocCap = Math.min(maxBytes, fstat.size) + 1;
      const buf = Buffer.allocUnsafe(allocCap);
      let offset = 0;
      while (offset < allocCap) {
        const n = fs.readSync(fd, buf, offset, allocCap - offset, offset);
        if (n === 0) break;
        offset += n;
        if (offset > maxBytes) return null;
      }
      if (offset !== fstat.size) return null;
      return buf.subarray(0, offset);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function resolveCurrentHeadSha(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd,
      env: getSanitizedGitEnv(),
      encoding: 'utf8',
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase();
    return HEX_SHA_40_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

// [INVARIANT]: Fast path requires no GIT_* env override and no commondir file (linked worktrees contain commondir and must fall back to git rev-parse --git-common-dir).
function resolveFastOrFallbackCommonDir(cwd: string, resolvedGitDir?: string | null): string | null {
  if (resolvedGitDir !== undefined && resolvedGitDir !== null && !hasGitDirEnvOverride()) {
    const st = fs.lstatSync(resolvedGitDir, { throwIfNoEntry: false });
    if (
      st !== undefined &&
      !st.isSymbolicLink() &&
      st.isDirectory() &&
      fs.lstatSync(path.join(resolvedGitDir, 'commondir'), { throwIfNoEntry: false }) === undefined
    ) {
      return path.resolve(resolvedGitDir);
    }
  }
  return resolveGitCommonDir(cwd);
}

export function hasTestReceiptsLedger(cwd: string, resolvedGitDir?: string | null): boolean {
  const commonDir = resolveFastOrFallbackCommonDir(cwd, resolvedGitDir);
  if (commonDir === null) return false;
  const st = fs.lstatSync(path.join(commonDir, 'info', 'test-receipts.jsonl'), { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}
function resolveGitCommonDir(cwd: string): string | null {
  try {
    const raw = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--git-common-dir'], {
      cwd,
      env: getSanitizedGitEnv(),
      encoding: 'utf8',
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (raw.length === 0) return null;
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
  } catch {
    return null;
  }
}

function listCurrentDirtyPaths(repoRoot: string): Set<string> | null {
  try {
    const buf = execFileSync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'],
      { cwd: repoRoot, env: getSanitizedGitEnv(), shell: false, timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const out = new Set<string>();
    const tokens = buf.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === undefined || tok.length < 4) continue;
      const xy = tok.slice(0, 2);
      const p = tok.slice(3).replace(/\\/g, '/');
      if (p.length > 0) out.add(p);
      if (xy.includes('R') || xy.includes('C')) {
        const oldPath = tokens[i + 1]?.replace(/\\/g, '/');
        if (xy.includes('R') && oldPath !== undefined && oldPath.length > 0) out.add(oldPath);
        i++;
      }
    }
    return out;
  } catch {
    return null;
  }
}

function listCommittedFiles(repoRoot: string, parentSha: string, newHeadSha: string): Set<string> | null {
  try {
    const buf = execFileSync(
      'git',
      ['--no-optional-locks', 'diff', '--no-renames', '--name-only', '-z', parentSha, newHeadSha],
      { cwd: repoRoot, env: getSanitizedGitEnv(), shell: false, timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const out = new Set<string>();
    for (const tok of buf.toString('utf8').split('\0')) {
      const norm = tok.replace(/\\/g, '/');
      if (norm.length > 0) out.add(norm);
    }
    return out;
  } catch {
    return null;
  }
}

function hashDiskFileOrDeleted(repoRoot: string, repoRealRoot: string, relPath: string): string | null {
  const abs = path.resolve(repoRoot, relPath);
  const rel = path.relative(repoRoot, abs);
  if (isPathOutsideRoot(rel)) return null;
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(abs, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  // [BOUNDARY]: '__DELETED__' is a wire-protocol sentinel shared with external daytime test-receipt writers for deleted-file hashes.
  if (st === undefined) return '__DELETED__';
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HASH_FILE_BYTES) return null;
  const resolvedAbs = resolveRealPathInside(abs, repoRealRoot);
  if (resolvedAbs === null) return null;
  const buf = readRegularFileNoFollowBounded(resolvedAbs, MAX_HASH_FILE_BYTES, st);
  if (buf === null) return null;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hasForbiddenDirtyKey(rawObj: unknown): boolean {
  if (typeof rawObj !== 'object' || rawObj === null) return true;
  const dirtyRaw: unknown = Reflect.get(rawObj, 'dirtyHashes');
  if (typeof dirtyRaw !== 'object' || dirtyRaw === null || Array.isArray(dirtyRaw)) return true;
  for (const k of Object.keys(dirtyRaw)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
  }
  return false;
}

function tryUnlinkBestEffort(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* best-effort temp cleanup */
  }
}

function tryCompactLedgerAtomically(
  ledgerPath: string,
  expectedStat: { dev: number; ino: number; size: number },
  existingLines: readonly string[],
  promotedLines: readonly string[],
): boolean {
  let end = existingLines.length;
  while (end > 0 && existingLines[end - 1]?.trim().length === 0) end--;
  const keepCount = Math.max(1, KEEP_COMPACT_LINES - promotedLines.length);
  const kept = existingLines.slice(Math.max(0, end - keepCount), end);
  kept.push(...promotedLines);
  const tmpPath = `${ledgerPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${kept.join('\n')}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const currentStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
    const snapshotStillCurrent =
      currentStat !== undefined &&
      !currentStat.isSymbolicLink() &&
      currentStat.isFile() &&
      currentStat.dev === expectedStat.dev &&
      currentStat.ino === expectedStat.ino &&
      currentStat.size === expectedStat.size;
    if (!snapshotStillCurrent) {
      // Concurrent writer changed the ledger since snapshot; discard compaction temp and fall back to O_APPEND.
      tryUnlinkBestEffort(tmpPath);
      return false;
    }
    fs.renameSync(tmpPath, ledgerPath);
    return true;
  } catch (err: unknown) {
    if (!isNodeErrorCode(err, 'EEXIST')) {
      tryUnlinkBestEffort(tmpPath);
    }
    return false;
  }
}

/** [SIDE-EFFECT]: Compacts ledgers >= 2 MiB to ~1,000 lines (`keepCount >= 1`, so >= 1,000 promoted lines keep 1 + batch) via 0o600 `wx` temp+rename; drift or transient rename errors fall back to `O_APPEND|O_NOFOLLOW` + `dev`/`ino` checks. */
function writePromotedLinesAtomically(
  ledgerPath: string,
  expectedStat: { dev: number; ino: number; size: number },
  existingLines: readonly string[],
  endsWithNewline: boolean,
  promotedLines: readonly string[],
): boolean {
  try {
    if (expectedStat.size >= MAX_LEDGER_COMPACT_BYTES) {
      if (tryCompactLedgerAtomically(ledgerPath, expectedStat, existingLines, promotedLines)) return true;
    }
    const existingStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
    if (existingStat === undefined || existingStat.isSymbolicLink() || !existingStat.isFile()) return false;
    const fd = fs.openSync(ledgerPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.dev !== existingStat.dev || fstat.ino !== existingStat.ino) return false;
      const prefix = !endsWithNewline ? '\n' : '';
      fs.writeSync(fd, `${prefix}${promotedLines.join('\n')}\n`, null, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function verifyCandidateHashes(
  rec: z.infer<typeof ReceiptSchema>,
  changedInCommit: ReadonlySet<string>,
  stillDirty: ReadonlySet<string>,
  repoRoot: string,
  repoRealRoot: string,
  diskHashCache: Map<string, string | null>,
): Record<string, string> | null {
  for (const committedPath of changedInCommit) {
    if (!Object.hasOwn(rec.dirtyHashes, committedPath)) return null;
  }
  for (const dirtyPath of stillDirty) {
    if (!Object.hasOwn(rec.dirtyHashes, dirtyPath)) return null;
  }
  const remainingDirty: Record<string, string> = {};
  Object.setPrototypeOf(remainingDirty, null);
  for (const [relPath, expectedHash] of Object.entries(rec.dirtyHashes)) {
    if (FORBIDDEN_KEYS.has(relPath)) return null;
    let actualHash = diskHashCache.get(relPath);
    if (actualHash === undefined) {
      actualHash = hashDiskFileOrDeleted(repoRoot, repoRealRoot, relPath);
      diskHashCache.set(relPath, actualHash);
    }
    if (actualHash !== expectedHash) return null;
    if (stillDirty.has(relPath)) {
      remainingDirty[relPath] = expectedHash;
    }
  }
  return remainingDirty;
}

function collectPromotableCandidates(
  rawLines: readonly string[],
  parentLower: string,
  nowMs: number,
): z.infer<typeof ReceiptSchema>[] {
  const candidates: z.infer<typeof ReceiptSchema>[] = [];
  // [INVARIANT]: parentLower is pre-validated against HEX_SHA_40_RE, so RegExp construction has zero metacharacters.
  const parentShaRe = new RegExp(parentLower, 'i');
  for (const rawLine of rawLines) {
    if (!parentShaRe.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let jsonObj: unknown;
    try { jsonObj = JSON.parse(trimmed); } catch { continue; }
    if (typeof jsonObj !== 'object' || jsonObj === null) continue;
    const rawTs: unknown = Reflect.get(jsonObj, 'timestamp');
    if (typeof rawTs !== 'string') continue;
    const tsMs = Date.parse(rawTs);
    if (Number.isNaN(tsMs) || tsMs > nowMs + MAX_FUTURE_SKEW_MS || nowMs - tsMs > MAX_PROMOTE_AGE_MS) continue;
    if (hasForbiddenDirtyKey(jsonObj)) continue;
    const parsed = ReceiptSchema.safeParse(jsonObj);
    if (!parsed.success || parsed.data.headSha.toLowerCase() !== parentLower) continue;
    candidates.push(parsed.data);
  }
  return candidates;
}

/**
 * [INTENT]: Promote recent pre-commit daytime test receipts onto `newHeadSha` when every committed
 * and currently dirty file was hashed at test time and still has identical bytes post-commit.
 */
export function promoteTestReceiptsAfterCommit(options: {
  cwd: string;
  repoRoot: string;
  parentSha: string | null;
  newHeadSha: string;
  resolvedGitDir?: string | null | undefined;
}): number {
  if (options.parentSha === null || !HEX_SHA_40_RE.test(options.parentSha) || !HEX_SHA_40_RE.test(options.newHeadSha)) {
    return 0;
  }
  const commonDir = resolveFastOrFallbackCommonDir(options.cwd, options.resolvedGitDir);
  if (commonDir === null) return 0;
  const infoDir = path.join(commonDir, 'info');
  const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat === undefined || infoStat.isSymbolicLink() || !infoStat.isDirectory()) return 0;
  let commonReal: string;
  try {
    commonReal = fs.realpathSync.native(commonDir);
  } catch {
    return 0;
  }
  const resolvedInfoDir = resolveRealPathInside(infoDir, commonReal);
  if (resolvedInfoDir === null) return 0;

  const ledgerPath = path.join(resolvedInfoDir, 'test-receipts.jsonl');
  const initialStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
  if (initialStat === undefined || initialStat.isSymbolicLink() || !initialStat.isFile()) return 0;
  const rawBuf = readRegularFileNoFollowBounded(ledgerPath, MAX_LEDGER_READ_BYTES, initialStat);
  if (rawBuf === null) return 0;
  const expectedStat = { dev: initialStat.dev, ino: initialStat.ino, size: rawBuf.length };
  const rawText = rawBuf.toString('utf8');
  const endsWithNewline = rawText.length === 0 || rawText.endsWith('\n');
  const rawLines = rawText.split(/\r?\n/);

  const parentLower = options.parentSha.toLowerCase();
  const newHeadLower = options.newHeadSha.toLowerCase();
  const candidates = collectPromotableCandidates(rawLines, parentLower, Date.now());
  if (candidates.length === 0) return 0;

  let repoRealRoot: string;
  try {
    repoRealRoot = fs.realpathSync.native(options.repoRoot);
  } catch {
    return 0;
  }

  const stillDirty = listCurrentDirtyPaths(options.repoRoot);
  const changedInCommit = listCommittedFiles(options.repoRoot, parentLower, newHeadLower);
  if (stillDirty === null || changedInCommit === null) return 0;

  const diskHashCache = new Map<string, string | null>();
  const promotedLines: string[] = [];
  for (const rec of candidates) {
    const remainingDirty = verifyCandidateHashes(rec, changedInCommit, stillDirty, options.repoRoot, repoRealRoot, diskHashCache);
    if (remainingDirty === null) continue;
    promotedLines.push(
      JSON.stringify({
        v: 1,
        timestamp: new Date().toISOString(),
        runner: rec.runner,
        headSha: newHeadLower,
        testFiles: rec.testFiles,
        dirtyHashes: remainingDirty,
        durationMs: rec.durationMs,
        promotedFromSha: parentLower,
      }),
    );
  }

  if (promotedLines.length === 0) return 0;
  return writePromotedLinesAtomically(ledgerPath, expectedStat, rawLines, endsWithNewline, promotedLines) ? promotedLines.length : 0;
}
