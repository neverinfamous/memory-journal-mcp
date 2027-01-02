// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import {
  PATHSPEC_FROM_FILE_RE,
  extractGitDirWorkTreeFlags,
  matchesGitLongOpt,
  mergeGitEnv,
} from './git-add-broad-scan.js';

const SKIP_STAGED_DEL_SHORT_RE = /^-[vfuANU]*[nipe][nvfipeuANU]*$/;
const PATHSPEC_MODE_FLAGS: ReadonlySet<string> = new Set([
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);
const PATHSPEC_MODE_ENV_SET: ReadonlySet<string> = new Set([
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
]);

/**
 * [INTENT]: Keep `ctx.payload.args` synchronized with mutated `ctx.args` ahead of any AUTONOMOUS HEALING log.
 */
export function syncGitPayloadArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') {
    ctx.payload.args = ctx.args;
  }
}

/**
 * [INTENT]: Collect positional pathspec tokens following a git subcommand while skipping options before `--`.
 */
export function collectGitPathspecs(afterArgs: readonly string[]): Array<{ offset: number; value: string }> {
  const specs: Array<{ offset: number; value: string }> = [];
  let sawSeparator = false;
  for (let offset = 0; offset < afterArgs.length; offset++) {
    const a = afterArgs[offset];
    if (a === undefined) continue;
    if (!sawSeparator && a === '--') { sawSeparator = true; continue; }
    if (!sawSeparator && (a === '--chmod' || (PATHSPEC_FROM_FILE_RE.test(a) && !a.includes('=')))) { offset++; continue; }
    if (!sawSeparator && a.startsWith('-')) continue;
    specs.push({ offset, value: a });
  }
  return specs;
}

const STAGED_DEL_GLOB_META_RE = /[*?[\]]/;
const STAGED_DEL_BSLASH_RE = /\\/g;

function probeCachedTargetLstat(
  absPath: string,
  lstatCache?: Map<string, fs.Stats | null>,
): fs.Stats | null | 'error' {
  const cached = lstatCache?.get(absPath);
  if (cached !== undefined) return cached;
  try {
    const st = fs.lstatSync(absPath, { throwIfNoEntry: false }) ?? null;
    lstatCache?.set(absPath, st);
    return st;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'EINVAL' && code !== 'ENAMETOOLONG') {
      console.error(`⚠️ git staged-deletion lstat warning (${sanitizeBannerToken(absPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return 'error';
  }
}

/**
 * [INTENT]: Query git's index in one batched call to detect deleted files that are already staged as `D`.
 */
export function findAlreadyStagedGitDeletions(
  gitCwd: string,
  rawPathspecs: readonly string[],
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>,
  lstatCache?: Map<string, fs.Stats | null>,
): Set<string> {
  if (gitCwd.length === 0 || hasUnsafeWin32PathSyntax(gitCwd) || rawPathspecs.length === 0) return new Set<string>();
  let missingTargets: Array<{ original: string; relPosix: string }> | undefined;
  for (const rawPathspec of rawPathspecs) {
    const trimmed = rawPathspec.trim();
    const hasBalancedEdgeQuote = trimmed.length >= 2 && trimmed[0] === trimmed[trimmed.length - 1] && (trimmed[0] === "'" || trimmed[0] === '"');
    const cleaned = hasBalancedEdgeQuote ? trimmed.slice(1, -1) : trimmed;
    if (cleaned.length === 0 || cleaned.includes('\0') || hasUnsafeWin32PathSyntax(cleaned) || cleaned === '.' || cleaned === '..' || cleaned.startsWith(':') || STAGED_DEL_GLOB_META_RE.test(cleaned)) continue;
    const absPath = path.resolve(gitCwd, cleaned);
    if (hasUnsafeWin32PathSyntax(absPath)) continue;
    const rel = path.relative(gitCwd, absPath);
    if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (probeCachedTargetLstat(absPath, lstatCache) !== null) continue;
    (missingTargets ??= []).push({ original: rawPathspec, relPosix: rel.replace(STAGED_DEL_BSLASH_RE, '/') });
  }
  const stagedDeletions = new Set<string>();
  if (missingTargets === undefined) return stagedDeletions;
  const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const specPrefix = process.platform === 'win32' ? ':(icase,literal)' : ':(literal)';
  // [INVARIANT]: Strip PATHSPEC_MODE_FLAGS and PATHSPEC_MODE_ENV_SET before probing with :(literal)/(icase,literal) magic, which Git otherwise rejects.
  const safeOverrideFlags = gitOverrideFlags.filter(f => !PATHSPEC_MODE_FLAGS.has(f));
  const isWin = process.platform === 'win32';
  const probeEnv = Object.fromEntries(
    Object.entries(mergeGitEnv(payloadEnv)).filter(
      ([k, v]) => v !== undefined && !PATHSPEC_MODE_ENV_SET.has(isWin ? k.toUpperCase() : k),
    ),
  );
  try {
    const cachedDelRes = spawnSync(
      'git',
      ['--no-pager', '-c', 'core.fsmonitor=false', ...safeOverrideFlags, 'diff', '--cached', '--relative', '--name-only', '--diff-filter=D', '--no-renames', '-z', '--', ...missingTargets.map(m => `${specPrefix}${m.relPosix}`)],
      {
        cwd: gitCwd,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        env: probeEnv,
      },
    );
    if (cachedDelRes.error !== undefined) {
      console.error(`WARN: failed spawning staged-deletion check in '${sanitizeBannerToken(gitCwd)}': ${sanitizeBannerToken(cachedDelRes.error.message)}`);
      return stagedDeletions;
    }
    if (cachedDelRes.status !== 0 || typeof cachedDelRes.stdout !== 'string') return stagedDeletions;
    const cachedDeletedSet = new Set(cachedDelRes.stdout.split('\0').filter(Boolean).map(fold));
    for (const item of missingTargets) {
      if (cachedDeletedSet.has(fold(item.relPosix))) stagedDeletions.add(item.original);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`WARN: failed checking staged deletions in '${sanitizeBannerToken(gitCwd)}': ${sanitizeBannerToken(msg)}`);
    return stagedDeletions;
  }
  return stagedDeletions;
}

export function isAlreadyStagedGitDeletion(gitCwd: string, rawPathspec: string): boolean {
  return findAlreadyStagedGitDeletions(gitCwd, [rawPathspec]).has(rawPathspec);
}

/**
 * [INTENT]: Inject `--ignore-unmatch` into `git rm` when targets are already staged as deleted.
 */
export function healGitRmStagedDeletions(ctx: ExecutionContext, gitCwd: string, rmIdx: number): void {
  const afterRm = ctx.args.slice(rmIdx + 1);
  const ddIdx = afterRm.indexOf('--');
  const flagsBeforeDd = ddIdx === -1 ? afterRm : afterRm.slice(0, ddIdx);
  if (flagsBeforeDd.includes('--ignore-unmatch') || flagsBeforeDd.some(a => PATHSPEC_FROM_FILE_RE.test(a))) return;
  const paths = collectGitPathspecs(afterRm).map(s => s.value);
  if (paths.length === 0) return;
  const gitOverrideFlags = rmIdx === 0 ? [] : extractGitDirWorkTreeFlags(ctx.args.slice(0, rmIdx), ctx.payload.env).flags;
  if (findAlreadyStagedGitDeletions(gitCwd, paths, gitOverrideFlags, ctx.payload.env).size > 0) {
    ctx.args.splice(rmIdx + 1, 0, '--ignore-unmatch');
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Injecting '--ignore-unmatch' into 'git rm' for already-staged deletion(s)... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

/**
 * [INTENT]: Omit or turn into idempotent no-ops `git add` targets that are already staged as deleted to avoid exit 128.
 */
export function healGitAddStagedDeletions(
  ctx: ExecutionContext,
  gitCwd: string,
  addIdx: number,
  preGitOverrideFlags?: readonly string[],
  preCollectedPathspecs?: ReadonlyArray<{ offset: number; value: string }>,
  lstatCache?: Map<string, fs.Stats | null>,
): boolean {
  const args = ctx.args;
  const afterLen = args.length - (addIdx + 1);
  if (afterLen <= 0) return false;
  for (let i = addIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (
      matchesGitLongOpt(a, '--dry-run', 4) ||
      matchesGitLongOpt(a, '--interactive', 7) ||
      matchesGitLongOpt(a, '--patch', 6) ||
      matchesGitLongOpt(a, '--edit', 4) ||
      SKIP_STAGED_DEL_SHORT_RE.test(a) ||
      PATHSPEC_FROM_FILE_RE.test(a)
    ) {
      return false;
    }
  }
  const afterAdd = preCollectedPathspecs === undefined ? args.slice(addIdx + 1) : undefined;
  const rawCollected = preCollectedPathspecs ?? collectGitPathspecs(afterAdd ?? []);
  if (rawCollected.length === 0) return false;
  const specValues: string[] = [];
  for (const item of rawCollected) specValues.push(item.value);
  const gitOverrideFlags = preGitOverrideFlags ?? (addIdx === 0 ? [] : extractGitDirWorkTreeFlags(args.slice(0, addIdx), ctx.payload.env).flags);
  const stagedSet = findAlreadyStagedGitDeletions(gitCwd, specValues, gitOverrideFlags, ctx.payload.env, lstatCache);
  if (stagedSet.size === 0) return false;
  const stagedDeleted: Array<{ argIndex: number; value: string }> = [];
  for (const s of rawCollected) {
    if (stagedSet.has(s.value)) stagedDeleted.push({ argIndex: addIdx + 1 + s.offset, value: s.value });
  }
  if (rawCollected.length > stagedDeleted.length) {
    for (let idx = stagedDeleted.length - 1; idx >= 0; idx--) {
      const item = stagedDeleted[idx];
      if (item !== undefined) ctx.args.splice(item.argIndex, 1);
    }
    syncGitPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Omitting already-staged deletion(s) from 'git add' pathspecs to prevent exit 128... (Frictionless Recovery)${ANSI_RESET}`);
    return false;
  }
  const prefixFlags = ctx.args.slice(0, addIdx);
  ctx.args.splice(0, ctx.args.length, ...prefixFlags, 'ls-files', '--stage', '--', ...stagedDeleted.map(s => s.value));
  syncGitPayloadArgs(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Pathspec(s) passed to 'git add' are already staged as deleted; treating as idempotent no-op to prevent exit 128... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
