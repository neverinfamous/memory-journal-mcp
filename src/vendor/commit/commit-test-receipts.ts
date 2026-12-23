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

const MAX_LEDGER_READ_BYTES = 3 * 1024 * 1024;
const MAX_LEDGER_COMPACT_BYTES = 2 * 1024 * 1024;
const KEEP_COMPACT_LINES = 1000;
const MAX_PROMOTE_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_HASH_FILE_BYTES = 5 * 1024 * 1024;
const GIT_TIMEOUT_MS = 3000;
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ReceiptSchema = z
  .object({
    v: z.literal(1),
    timestamp: z.string().min(1).max(64),
    runner: z.enum(['vitest', 'playwright', 'bun']),
    headSha: z.string().regex(HEX_SHA_40_RE),
    testFiles: z.array(z.string().min(1).max(512)).min(1).max(5000),
    dirtyHashes: z.record(z.string().min(1).max(512), z.string().min(1).max(128)),
    durationMs: z.number().nonnegative(),
    promotedFromSha: z.string().regex(HEX_SHA_40_RE).optional(),
  })
  .strict();

function getSanitizedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS|CONFIG_GLOBAL|CONFIG_SYSTEM)$/i.test(k)) {
      env[k] = v;
    }
  }
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  return env;
}

function isRealPathInside(targetPath: string, rootRealPath: string): boolean {
  try {
    const resolved = fs.realpathSync.native(targetPath);
    const rel = path.relative(rootRealPath, resolved);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function readRegularFileNoFollowBounded(filePath: string, maxBytes: number): Buffer | null {
  const lstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (lstat === undefined || lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > maxBytes) return null;
  try {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > maxBytes || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) return null;
      const buf = Buffer.alloc(fstat.size);
      let offset = 0;
      while (offset < fstat.size) {
        const n = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
        if (n === 0) break;
        offset += n;
      }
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
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase();
    return HEX_SHA_40_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

function resolveGitCommonDir(cwd: string): string | null {
  try {
    const raw = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--git-common-dir'], {
      cwd,
      env: getSanitizedGitEnv(),
      encoding: 'utf8',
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
      { cwd: repoRoot, env: getSanitizedGitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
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
      ['--no-optional-locks', 'diff', '--name-only', '-z', parentSha, newHeadSha],
      { cwd: repoRoot, env: getSanitizedGitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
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
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st === undefined) return '__DELETED__';
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HASH_FILE_BYTES) return null;
  if (!isRealPathInside(abs, repoRealRoot)) return null;
  const buf = readRegularFileNoFollowBounded(abs, MAX_HASH_FILE_BYTES);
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

function tryCompactLedgerAtomically(
  ledgerPath: string,
  expectedStat: { dev: number; ino: number; size: number },
  existingText: string,
  promotedLines: readonly string[],
): 'compacted' | 'fallback' | 'failed' {
  const kept = existingText.trim().split('\n').slice(-Math.max(1, KEEP_COMPACT_LINES - promotedLines.length));
  kept.push(...promotedLines);
  const tmpPath = `${ledgerPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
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
    try { fs.unlinkSync(tmpPath); } catch { /* best-effort temp cleanup */ }
    return 'fallback';
  }
  try {
    fs.renameSync(tmpPath, ledgerPath);
    return 'compacted';
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* best-effort temp cleanup */ }
    return 'failed';
  }
}

/** [SIDE-EFFECT]: Compacts ledgers >= 2 MiB to 1,000 lines via 0o600 `wx` temp+rename; smaller ledgers append via `O_APPEND|O_NOFOLLOW` with `dev`/`ino` checks. */
function writePromotedLinesAtomically(
  ledgerPath: string,
  expectedStat: { dev: number; ino: number; size: number },
  existingText: string,
  promotedLines: readonly string[],
): boolean {
  try {
    if (expectedStat.size >= MAX_LEDGER_COMPACT_BYTES) {
      const compactRes = tryCompactLedgerAtomically(ledgerPath, expectedStat, existingText, promotedLines);
      if (compactRes === 'compacted') return true;
      if (compactRes === 'failed') return false;
    }
    const existingStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
    if (existingStat === undefined || existingStat.isSymbolicLink() || !existingStat.isFile()) return false;
    const fd = fs.openSync(ledgerPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.dev !== existingStat.dev || fstat.ino !== existingStat.ino) return false;
      fs.writeSync(fd, `${promotedLines.join('\n')}\n`, null, 'utf8');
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

/**
 * [INTENT]: Promote recent pre-commit daytime test receipts onto `newHeadSha` when every committed
 * and currently dirty file was hashed at test time and still has identical bytes post-commit.
 */
export function promoteTestReceiptsAfterCommit(options: {
  cwd: string;
  repoRoot: string;
  parentSha: string | null;
  newHeadSha: string;
}): number {
  if (options.parentSha === null || !HEX_SHA_40_RE.test(options.parentSha) || !HEX_SHA_40_RE.test(options.newHeadSha)) {
    return 0;
  }
  const commonDir = resolveGitCommonDir(options.cwd);
  if (commonDir === null) return 0;
  const infoDir = path.join(commonDir, 'info');
  const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat === undefined || infoStat.isSymbolicLink() || !infoStat.isDirectory()) return 0;
  let commonReal: string;
  let repoRealRoot: string;
  try {
    commonReal = fs.realpathSync.native(commonDir);
    repoRealRoot = fs.realpathSync.native(options.repoRoot);
  } catch {
    return 0;
  }
  if (!isRealPathInside(infoDir, commonReal)) return 0;

  const ledgerPath = path.join(infoDir, 'test-receipts.jsonl');
  const initialStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
  if (initialStat === undefined || initialStat.isSymbolicLink() || !initialStat.isFile()) return 0;
  const rawBuf = readRegularFileNoFollowBounded(ledgerPath, MAX_LEDGER_READ_BYTES);
  if (rawBuf === null) return 0;
  const expectedStat = { dev: initialStat.dev, ino: initialStat.ino, size: rawBuf.length };
  const rawText = rawBuf.toString('utf8');

  const nowMs = Date.now();
  const parentLower = options.parentSha.toLowerCase();
  const newHeadLower = options.newHeadSha.toLowerCase();

  const candidates: z.infer<typeof ReceiptSchema>[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || !trimmed.toLowerCase().includes(parentLower)) continue;
    let jsonObj: unknown;
    try { jsonObj = JSON.parse(trimmed); } catch { continue; }
    if (typeof jsonObj !== 'object' || jsonObj === null || hasForbiddenDirtyKey(jsonObj)) continue;
    const rawTs: unknown = Reflect.get(jsonObj, 'timestamp');
    if (typeof rawTs !== 'string') continue;
    const tsMs = Date.parse(rawTs);
    if (Number.isNaN(tsMs) || nowMs - tsMs > MAX_PROMOTE_AGE_MS) continue;
    const parsed = ReceiptSchema.safeParse(jsonObj);
    if (!parsed.success || parsed.data.headSha.toLowerCase() !== parentLower) continue;
    candidates.push(parsed.data);
  }
  if (candidates.length === 0) return 0;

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
  return writePromotedLinesAtomically(ledgerPath, expectedStat, rawText, promotedLines) ? promotedLines.length : 0;
}
