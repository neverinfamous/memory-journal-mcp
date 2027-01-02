// @ts-nocheck
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { CommitEntry } from './schema.js';
import type { CliArgs } from './cli.js';
import {
  DEFAULT_MAX_PATCH_LEN, GIT_CMD_MAX_BUFFER, GIT_TIMEOUT_MS,
  flattenString, truncateSafely, wantsPatchOutput,
} from './constants.js';
import { isGitTimeoutError } from './git-process-lifecycle.js';
import { buildSafeUncommittedGitContext, buildSafeUncommittedGitContextAsync } from './security-git.js';
import {
  assertValidDiffContext, registerActiveProcess,
  sanitizeLogText, scrubCredentialUrls, unregisterActiveProcess,
} from './security-utils.js';
import {
  parseGitUserConfig, parseUncommittedFiles, parseUncommittedFilesAsync, parseUncommittedNumstat,
  type UncommittedFilesResult,
} from './uncommitted-files.js';

const execFileAsync = promisify(execFile);
// [INTENT]: 8 workers keeps a typical 6–8 repo multi-repo scan in a single wave; each worker steps through repos sequentially while getUncommittedStateAsync bounds per-repo git/file concurrency.
export const MULTI_REPO_CONCURRENCY = 8;
const UNBORN_HEAD_REGEX = /unknown revision|ambiguous argument 'HEAD'|bad revision 'HEAD'|needed a single revision/i;
const UNCOMMITTED_STATUS_PREFIX = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=', '-c', 'color.ui=false', '-c', 'color.status=false', '-c', 'status.submoduleSummary=false', '-c', 'diff.ignoreSubmodules=all', 'status', '-z', '--porcelain', '--ignore-submodules=all'] as const;
const UNCOMMITTED_DIFF_PREFIX = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=', '-c', 'diff.orderFile=/dev/null', '-c', 'diff.external=', '-c', 'diff.submodule=short', '-c', 'diff.ignoreSubmodules=all', '-c', 'color.ui=false', '-c', 'color.diff=false', 'diff', '--submodule=short', '--ignore-submodules=all', '--no-ext-diff', '--no-textconv', '--no-color'] as const;

export function formatGitStatusFailure(err: unknown, status?: number | null, stderr?: string, cwd?: string): Error {
  // [BOUNDARY]: Gate GitExecutableNotFound on spawn/spawnSync git syscall and existsSync(cwd) so non-spawn or missing-cwd ENOENT is not misreported as missing git.
  const syscall: unknown = err instanceof Error ? Reflect.get(err, 'syscall') : undefined;
  if (
    err instanceof Error &&
    'code' in err &&
    err.code === 'ENOENT' &&
    (syscall === 'spawn git' || syscall === 'spawnSync git') &&
    (cwd === undefined || existsSync(cwd))
  ) {
    return new Error(JSON.stringify({ error: 'GitExecutableNotFound', message: 'The git binary is missing from the environment PATH.' }), { cause: err });
  }
  if (err instanceof Error) {
    if (isGitTimeoutError(err)) {
      return new Error(`Git status timed out after ${GIT_TIMEOUT_MS}ms (large working tree; pass --path <subdir> to scope the scan).`, { cause: err });
    }
    const stderrProp = 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : '';
    return new Error(`Git status failed: ${sanitizeLogText(scrubCredentialUrls(stderrProp || err.message))}`, { cause: err });
  }
  const errDetail = typeof err === 'string' || typeof err === 'number' || typeof err === 'boolean'
    ? String(err)
    : (err !== undefined && err !== null ? (JSON.stringify(err) ?? 'unknown error') : 'unknown error');
  const detail = stderr?.trim() || (err !== undefined && err !== null ? errDetail : 'unknown error');
  return new Error(`Git status failed with code ${status ?? 'unknown'}: ${sanitizeLogText(scrubCredentialUrls(detail))}`);
}

function isUnbornHeadError(text: string): boolean {
  return UNBORN_HEAD_REGEX.test(text);
}

function extractSettledRejectionText(reason: unknown): string {
  if (reason instanceof Error) {
    const stderrProp = 'stderr' in reason && typeof reason.stderr === 'string' ? reason.stderr : '';
    const combined = stderrProp && stderrProp !== reason.message ? `${stderrProp} ${reason.message}` : (stderrProp || reason.message);
    return scrubCredentialUrls(combined);
  }
  return scrubCredentialUrls(String(reason));
}



function resolveMaxPatchLen(args: CliArgs): number {
  const parsedMax = args['max-patch-length'];
  return parsedMax !== undefined && Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_MAX_PATCH_LEN;
}

interface BoundedDiffResult { patch: string; capped: boolean; }

function applyUncommittedPatchBounds(
  rawPatch: string | undefined, maxPatchLen: number, forceTruncated = false,
): { patch?: string; isPatchTruncated?: boolean } {
  if (!rawPatch) return {};
  if (rawPatch.length > maxPatchLen) {
    return { patch: flattenString(truncateSafely(rawPatch, maxPatchLen, '\n...[patch truncated due to length]')), isPatchTruncated: true };
  }
  if (forceTruncated) return { patch: `${rawPatch}\n...[patch truncated due to length]`, isPatchTruncated: true };
  return { patch: rawPatch };
}

function finalizeUncommittedEntry(
  filesResult: UncommittedFilesResult, patch: string | undefined, userConfigRaw: string, maxPatchLen: number, forceTruncated = false,
): CommitEntry {
  const { author, email } = parseGitUserConfig(userConfigRaw);
  const { patch: boundedPatch, isPatchTruncated } = applyUncommittedPatchBounds(patch, maxPatchLen, forceTruncated);
  return {
    commit: 'UNCOMMITTED', author: flattenString(author), email: flattenString(email),
    date: new Date().toISOString(), subject: 'Uncommitted Changes', cleanSubject: 'Uncommitted Changes',
    ...(filesResult.files.length > 0 ? { files: filesResult.files } : {}),
    ...(filesResult.isFilesTruncated ? { isFilesTruncated: true } : {}),
    fileCount: filesResult.fileCount, totalInsertions: filesResult.totalInsertions, totalDeletions: filesResult.totalDeletions,
    ...(boundedPatch !== undefined ? { patch: boundedPatch } : {}),
    ...(isPatchTruncated ? { isPatchTruncated: true } : {}),
  };
}

function runSyncDiffWithUnbornFallback(
  headArgs: string[], cachedArgs: string[],
  execOpts: { cwd: string; encoding: 'utf-8'; stdio: ('ignore' | 'pipe')[]; maxBuffer: number; timeout: number; windowsHide: true; env?: NodeJS.ProcessEnv },
): string | undefined {
  const res = spawnSync('git', headArgs, execOpts);
  if (!res.error && res.status === 0) return res.stdout;
  const errText = typeof res.stderr === 'string' ? res.stderr : '';
  if (isUnbornHeadError(errText)) {
    const fallback = spawnSync('git', cachedArgs, execOpts);
    if (!fallback.error && fallback.status === 0) return fallback.stdout;
    const fbErr = typeof fallback.stderr === 'string' ? fallback.stderr : '';
    console.warn(`[lib-git-history] Warning: git diff --cached failed: ${sanitizeLogText(scrubCredentialUrls(fbErr || fallback.error?.message || `exit ${fallback.status}`))}`);
  } else {
    console.warn(`[lib-git-history] Warning: git diff failed: ${sanitizeLogText(scrubCredentialUrls(errText || res.error?.message || `exit ${res.status}`))}`);
  }
  return undefined;
}

export function getUncommittedState(args: CliArgs, cwd: string = process.cwd()): CommitEntry {
  const diffContext = assertValidDiffContext(args['diff-context']);
  const { env, userConfigRaw } = buildSafeUncommittedGitContext(cwd);
  const execOpts = { cwd, env, encoding: 'utf-8' as const, stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe')[], maxBuffer: GIT_CMD_MAX_BUFFER, timeout: GIT_TIMEOUT_MS, windowsHide: true as const };
  const pathFilter = args.path ? ['--', args.path] : [];
  const untrackedFlag = args['no-body'] ? '-uno' : '-uall';
  const statusRes = spawnSync('git', [...UNCOMMITTED_STATUS_PREFIX, untrackedFlag, ...pathFilter], execOpts);
  if (statusRes.error || statusRes.status !== 0) {
    throw formatGitStatusFailure(statusRes.error, statusRes.status, typeof statusRes.stderr === 'string' ? statusRes.stderr : '', cwd);
  }
  const nameStatus = statusRes.stdout;
  const filesOnly = Boolean(args['files-only']);
  const skipDiffs = Boolean(args['no-body']) || nameStatus === '';
  const skipNumstat = skipDiffs || filesOnly;
  const numstat = skipNumstat ? '' : (runSyncDiffWithUnbornFallback(
    [...UNCOMMITTED_DIFF_PREFIX, '--numstat', '-z', 'HEAD', ...pathFilter],
    [...UNCOMMITTED_DIFF_PREFIX, '--cached', '--numstat', '-z', ...pathFilter], execOpts) ?? '');
  const wantPatch = !skipDiffs && !filesOnly && wantsPatchOutput(args);
  const diffCtx = diffContext !== undefined ? [`-U${diffContext}`] : [];
  const patch = wantPatch ? runSyncDiffWithUnbornFallback(
    [...UNCOMMITTED_DIFF_PREFIX, ...diffCtx, 'HEAD', ...pathFilter],
    [...UNCOMMITTED_DIFF_PREFIX, '--cached', ...diffCtx, ...pathFilter], execOpts) : undefined;
  const filesResult = args['no-body']
    ? { files: [], fileCount: 0, totalInsertions: 0, totalDeletions: 0 }
    : parseUncommittedFiles(cwd, nameStatus, parseUncommittedNumstat(numstat), Boolean(args.summary), filesOnly);
  return finalizeUncommittedEntry(filesResult, patch, userConfigRaw, resolveMaxPatchLen(args));
}

function runGitDiffBoundedAsync(gitArgs: string[], cwd: string, maxPatchLen: number, env?: NodeJS.ProcessEnv): Promise<BoundedDiffResult> {
  const maxBytes = Math.min(GIT_CMD_MAX_BUFFER, maxPatchLen * 3 + 256);
  return new Promise((resolve, reject) => {
    const child = spawn('git', gitArgs, { cwd, ...(env ? { env } : {}), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    registerActiveProcess(child);
    const chunks: Buffer[] = [];
    let totalBytes = 0, errText = '', capped = false, timedOut = false, settled = false;
    let stderrEnded = child.stderr === null || child.stderr === undefined;
    let resolveStderr: (() => void) | undefined;
    const stderrSettled = new Promise<void>((r) => { if (stderrEnded) r(); else resolveStderr = r; });
    const finishStderr = (): void => { if (!stderrEnded) { stderrEnded = true; resolveStderr?.(); } };
    const killChild = (): void => { try { child.kill('SIGKILL'); } catch { /* process may have already exited */ } };
    const timer = setTimeout(() => { timedOut = true; killChild(); }, GIT_TIMEOUT_MS);
    timer.unref();
    const finish = (err: Error | null, res?: BoundedDiffResult): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); unregisterActiveProcess(child);
      if (err) reject(err);
      else resolve(res ?? { patch: '', capped: false });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (capped) return;
      const rem = maxBytes - totalBytes;
      if (chunk.length >= rem) {
        chunks.push(chunk.length === rem ? chunk : chunk.subarray(0, rem));
        totalBytes += rem; capped = true; clearTimeout(timer); child.stdout?.destroy(); killChild(); return;
      }
      chunks.push(chunk); totalBytes += chunk.length;
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (errText.length < 4096) errText += c.toString('utf-8').slice(0, 4096 - errText.length);
    });
    child.stderr?.once('end', finishStderr).once('close', finishStderr).once('error', finishStderr);
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (!capped && timedOut) { finish(new Error(`git diff timed out after ${GIT_TIMEOUT_MS}ms`)); return; }
      if (!capped && code !== 0) {
        // [INVARIANT]: Read errText after stderrSettled so unborn-HEAD stderr draining behind child close is never dropped.
        const buildErr = (): Error => {
          const cleanErr = scrubCredentialUrls(errText.trim()) || `git diff exited ${code ?? 'unknown'}`;
          return Object.assign(new Error(cleanErr), { stderr: cleanErr });
        };
        if (stderrEnded) { finish(buildErr()); return; }
        let dt: ReturnType<typeof setTimeout> | undefined;
        const cap = new Promise<void>((r) => { dt = setTimeout(r, 2000); dt.unref(); });
        void Promise.race([stderrSettled, cap]).finally(() => { if (dt !== undefined) clearTimeout(dt); })
          .then(() => finish(buildErr()));
        return;
      }
      const firstChunk = chunks.length === 1 ? chunks[0] : undefined;
      const patch = chunks.length === 0 ? '' : firstChunk !== undefined ? firstChunk.toString('utf-8') : Buffer.concat(chunks, totalBytes).toString('utf-8');
      finish(null, { patch, capped });
    });
  });
}

/** [INTENT]: Concurrent async `getUncommittedState` avoiding Windows `git.exe` spawn waterfalls via `Promise.allSettled`. */
export async function getUncommittedStateAsync(args: CliArgs, cwd: string = process.cwd()): Promise<CommitEntry> {
  const diffContext = assertValidDiffContext(args['diff-context']);
  const { env, userConfigRaw } = await buildSafeUncommittedGitContextAsync(cwd);
  const execOpts = { cwd, env, encoding: 'utf-8' as const, maxBuffer: GIT_CMD_MAX_BUFFER, timeout: GIT_TIMEOUT_MS, windowsHide: true };
  const pathFilter = args.path ? ['--', args.path] : [];
  const filesOnly = Boolean(args['files-only']);
  const skipDiffs = Boolean(args['no-body']);
  const skipNumstat = skipDiffs || filesOnly;
  const untrackedFlag = skipDiffs ? '-uno' : '-uall';
  const wantPatch = !skipDiffs && !filesOnly && wantsPatchOutput(args);
  const diffCtx = diffContext !== undefined ? [`-U${diffContext}`] : [];
  const maxPatchLen = resolveMaxPatchLen(args);
  const runGit = (gitArgs: string[]): Promise<string> => execFileAsync('git', gitArgs, execOpts).then(r => r.stdout);

  const [statusRes, numstatRes, patchRes] = await Promise.allSettled([
    runGit([...UNCOMMITTED_STATUS_PREFIX, untrackedFlag, ...pathFilter]),
    skipNumstat ? Promise.resolve('') : runGit([...UNCOMMITTED_DIFF_PREFIX, '--numstat', '-z', 'HEAD', ...pathFilter]),
    wantPatch ? runGitDiffBoundedAsync([...UNCOMMITTED_DIFF_PREFIX, ...diffCtx, 'HEAD', ...pathFilter], cwd, maxPatchLen, env) : Promise.resolve<BoundedDiffResult | undefined>(undefined),
  ]);
  if (statusRes.status === 'rejected') throw formatGitStatusFailure(statusRes.reason, undefined, undefined, cwd);

  const warnDiff = (op: string, r: unknown): void => console.warn(`[lib-git-history] Warning: ${op} failed: ${sanitizeLogText(extractSettledRejectionText(r).trim())}`);
  const needsNumstatFallback = !skipNumstat && numstatRes.status === 'rejected' && isUnbornHeadError(extractSettledRejectionText(numstatRes.reason));
  const needsPatchFallback = wantPatch && patchRes.status === 'rejected' && isUnbornHeadError(extractSettledRejectionText(patchRes.reason));
  let numstat = numstatRes.status === 'fulfilled' ? numstatRes.value : '';
  let patchResult = patchRes.status === 'fulfilled' ? patchRes.value : undefined;

  if (needsNumstatFallback || needsPatchFallback) {
    const [cachedNumstat, cachedPatch] = await Promise.allSettled([
      needsNumstatFallback ? runGit([...UNCOMMITTED_DIFF_PREFIX, '--cached', '--numstat', '-z', ...pathFilter]) : Promise.resolve(numstat),
      needsPatchFallback ? runGitDiffBoundedAsync([...UNCOMMITTED_DIFF_PREFIX, '--cached', ...diffCtx, ...pathFilter], cwd, maxPatchLen, env) : Promise.resolve(patchResult),
    ]);
    if (needsNumstatFallback) {
      if (cachedNumstat.status === 'fulfilled') numstat = cachedNumstat.value;
      else warnDiff('git diff --cached --numstat', cachedNumstat.reason);
    }
    if (needsPatchFallback) {
      if (cachedPatch.status === 'fulfilled') patchResult = cachedPatch.value;
      else warnDiff('git diff --cached patch', cachedPatch.reason);
    }
  }
  if (!skipNumstat && !needsNumstatFallback && numstatRes.status === 'rejected') warnDiff('git diff --numstat', numstatRes.reason);
  if (wantPatch && !needsPatchFallback && patchRes.status === 'rejected') warnDiff('git diff patch', patchRes.reason);

  const filesResult = skipDiffs
    ? { files: [], fileCount: 0, totalInsertions: 0, totalDeletions: 0 }
    : await parseUncommittedFilesAsync(cwd, statusRes.value, parseUncommittedNumstat(numstat), Boolean(args.summary), filesOnly);
  return finalizeUncommittedEntry(filesResult, patchResult?.patch, userConfigRaw, maxPatchLen, Boolean(patchResult?.capped));
}

export type MultiRepoUncommittedItem =
  | { cwd: string; ok: true; entry: CommitEntry }
  | { cwd: string; ok: false; error: string };

/** [INTENT]: Bounded-concurrency multi-repo `--uncommitted` batch runner avoiding N separate Bun process startups. */
export async function getMultiRepoUncommittedStatesAsync(
  args: CliArgs, cwds: readonly string[],
): Promise<MultiRepoUncommittedItem[]> {
  const results = new Array<MultiRepoUncommittedItem>(cwds.length);
  const nextRef = { i: 0 };
  const worker = async (): Promise<void> => {
    const step = async (): Promise<void> => {
      if (nextRef.i >= cwds.length) return;
      const idx = nextRef.i++;
      const repoCwd = cwds[idx];
      if (repoCwd === undefined) return;
      try {
        results[idx] = { cwd: repoCwd, ok: true, entry: await getUncommittedStateAsync(args, repoCwd) };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        results[idx] = { cwd: repoCwd, ok: false, error: sanitizeLogText(scrubCredentialUrls(msg)) };
      }
      await step();
    };
    await step();
  };
  await Promise.allSettled(Array.from({ length: Math.min(MULTI_REPO_CONCURRENCY, cwds.length) }, worker));
  return results;
}
