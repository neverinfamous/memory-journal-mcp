import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

/** [INVARIANT] Stored under gitignored `.test-output/` so an aborted sync never dirties `src/vendor/`. */
export const SYNC_LOCK_REL_PATH = join('.test-output', 'sync-vendor.lock');

const MAX_FOREIGN_PREVIEW = 10;
const GIT_STATUS_MAX_BUFFER = 10 * 1024 * 1024;

export const SyncLockRecordSchema = z.object({
  pid: z.number().int().positive().refine((n) => Number.isSafeInteger(n), 'Invalid lock PID'),
  libs: z.array(z.string().min(1)),
  createdAt: z.string().min(1),
});

export type SyncLockRecord = z.infer<typeof SyncLockRecordSchema>;

function getErrCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function foldOsPathCase(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return getErrCode(err) !== 'ESRCH';
  }
}

/**
 * Parse NUL-delimited `git status --porcelain=v1 -z --untracked-files=all` output
 * into normalized forward-slash repo-relative paths, preserving both rename/copy paths.
 */
export function parseGitPorcelainZ(raw: string): string[] {
  const paths: string[] = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined || token.length < 4) continue;
    const status = token.slice(0, 2);
    const primary = token.slice(3).replace(/\\/g, '/');
    if (primary !== '') paths.push(primary);
    if (status.includes('R') || status.includes('C')) {
      const sourceToken = tokens[++i];
      if (sourceToken !== undefined) {
        const sourcePath = sourceToken.replace(/\\/g, '/');
        if (sourcePath !== '') paths.push(sourcePath);
      }
    }
  }
  return paths;
}

/**
 * [BOUNDARY] Allow dirty-worktree writes only on `src/vendor/VENDOR.json` or inside
 * `src/vendor/<lib>/` for the libraries currently selected for sync.
 */
export function isAllowedVendorSyncPath(repoRelPath: string, libsToSync: readonly string[]): boolean {
  const folded = foldOsPathCase(repoRelPath.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (folded === foldOsPathCase('src/vendor/VENDOR.json')) return true;
  return libsToSync.some((lib) => folded.startsWith(foldOsPathCase(`src/vendor/${lib.replace(/\\/g, '/')}/`)));
}

function tryWriteLockExclusive(lockPath: string, recordJson: string): boolean {
  try {
    writeFileSync(lockPath, recordJson, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err: unknown) {
    if (getErrCode(err) === 'EEXIST') return false;
    throw err;
  }
}

function unlinkIgnoreEnoent(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err: unknown) {
    if (getErrCode(err) !== 'ENOENT') throw err;
  }
}

function parseLockRecord(raw: string): SyncLockRecord | null {
  try {
    const parsed = SyncLockRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function inspectAndClearStaleLock(
  cwd: string,
  lockPath: string,
  isPidAlive: (pid: number) => boolean
): void {
  assertNoSymlinkInSubpath(cwd, lockPath, 'sync lock');
  const st = lstatSync(lockPath, { throwIfNoEntry: false });
  if (st === undefined) return;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing non-regular sync lock at ${lockPath}`);
  let existingRaw: string;
  try {
    existingRaw = readFileSync(lockPath, 'utf8');
  } catch (err: unknown) {
    if (getErrCode(err) === 'ENOENT') return;
    throw err;
  }
  const record = parseLockRecord(existingRaw);
  if (record === null) {
    throw new Error(`Malformed sync lock at ${lockPath}; inspect or remove manually before retrying.`);
  }
  if (isPidAlive(record.pid)) {
    throw new Error(
      `Another sync-vendor process (PID ${String(record.pid)}, libs: [${record.libs.join(', ')}], created: ${record.createdAt}) holds ${lockPath}.`
    );
  }
  let currentRaw: string;
  try {
    currentRaw = readFileSync(lockPath, 'utf8');
  } catch (err: unknown) {
    if (getErrCode(err) === 'ENOENT') return;
    throw err;
  }
  if (currentRaw !== existingRaw) {
    throw new Error(`Concurrent lock modification detected at ${lockPath}; retry after active sync finishes.`);
  }
  unlinkIgnoreEnoent(lockPath);
}

/**
 * Acquire an exclusive PID-guarded lock under `.test-output/sync-vendor.lock`.
 * Fails closed on live foreign PIDs, symlinks, malformed lock JSON, or contention.
 */
export function acquireSyncVendorLock(
  cwd: string,
  libsToSync: readonly string[],
  options?: { isPidAlive?: (pid: number) => boolean }
): () => void {
  const lockPath = resolve(cwd, SYNC_LOCK_REL_PATH);
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
  assertNoSymlinkInSubpath(cwd, lockPath, 'sync lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  const recordJson =
    JSON.stringify({ pid: process.pid, libs: [...libsToSync], createdAt: new Date().toISOString() }, null, 2) + '\n';

  if (!tryWriteLockExclusive(lockPath, recordJson)) {
    inspectAndClearStaleLock(cwd, lockPath, isPidAlive);
    if (!tryWriteLockExclusive(lockPath, recordJson)) {
      throw new Error(`Concurrent lock contention at ${lockPath}; retry after active sync finishes.`);
    }
  }

  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    assertNoSymlinkInSubpath(cwd, lockPath, 'sync lock');
    const st = lstatSync(lockPath, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) return;
    let raw: string;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch (err: unknown) {
      if (getErrCode(err) === 'ENOENT') return;
      throw err;
    }
    const record = parseLockRecord(raw);
    if (record !== null && record.pid === process.pid) unlinkIgnoreEnoent(lockPath);
  };
}

function hasGitMarkerUpTree(startDir: string): boolean {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function resolveGitDirFast(cwd: string): string | null {
  if (
    process.env['GIT_DIR'] !== undefined ||
    process.env['GIT_WORK_TREE'] !== undefined ||
    process.env['GIT_COMMON_DIR'] !== undefined
  ) {
    return null;
  }
  const gitPath = join(cwd, '.git');
  const gitStat = lstatSync(gitPath, { throwIfNoEntry: false });
  if (gitStat === undefined || gitStat.isSymbolicLink() || !gitStat.isDirectory()) return null;
  const headStat = lstatSync(join(gitPath, 'HEAD'), { throwIfNoEntry: false });
  if (headStat === undefined || headStat.isSymbolicLink() || !headStat.isFile()) return null;
  return gitPath;
}

/**
 * Reject symlinks anywhere along `rootDir` -> `targetPath` (inclusive) so an intermediate
 * symlinked directory cannot bypass leaf `lstatSync` containment checks.
 */
export function assertNoSymlinkInSubpath(rootDir: string, targetPath: string, label: string): Stats | undefined {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(`Path escapes containment root (${label}): ${targetPath}`);
  }
  const rootStat = lstatSync(resolvedRoot, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink() === true) {
    throw new Error(`Refusing symbolic link at ${label} root: ${resolvedRoot}`);
  }
  if (rel === '') return rootStat;
  let current = resolvedRoot;
  let leafStat: Stats | undefined;
  for (const segment of rel.split(sep)) {
    if (segment === '' || segment === '.') continue;
    current = join(current, segment);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st === undefined) return undefined;
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link in ${label}: ${current}`);
    }
    leafStat = st;
  }
  return leafStat;
}

/**
 * Return a copy of `process.env` with all `GIT_*` overrides stripped so subprocess probes
 * target the intended repository rather than a caller-injected `GIT_DIR`/`GIT_WORK_TREE`.
 */
export function getSanitizedVendorGitEnv(readOnly = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_/i.test(key)) continue;
    env[key] = value;
  }
  if (readOnly) {
    env['GIT_OPTIONAL_LOCKS'] = '0';
  }
  return env;
}

/**
 * Refuse syncing from upstream library directories that contain uncommitted changes unless
 * `--allow-dirty` is set, preventing WIP edits from being stamped with an unrelated `HEAD` SHA.
 */
export function assertCleanUpstreamLibPaths(
  upstreamRoot: string,
  sourceDirs: readonly string[],
  allowDirty: boolean
): void {
  if (allowDirty || sourceDirs.length === 0) return;
  const normalizedDirs = [...new Set(sourceDirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '')))];
  const rawStatus = execFileSync(
    'git',
    ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...normalizedDirs],
    {
      cwd: upstreamRoot,
      encoding: 'utf8',
      maxBuffer: GIT_STATUS_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: getSanitizedVendorGitEnv(true),
    }
  );
  const dirtySet = new Set(parseGitPorcelainZ(rawStatus));
  if (dirtySet.size === 0) return;

  const sorted = [...dirtySet].sort();
  const extra = sorted.length > MAX_FOREIGN_PREVIEW ? ` (+ ${String(sorted.length - MAX_FOREIGN_PREVIEW)} more)` : '';
  throw new Error(
    `Refusing vendor sync: upstream source paths contain uncommitted changes (${sorted.slice(0, MAX_FOREIGN_PREVIEW).join(', ')}${extra}). Commit or stash upstream WIP, or pass --allow-dirty.`
  );
}

/**
 * Refuse vendor writes while `.git/index.lock` is active or when uncommitted changes
 * touch files outside `src/vendor/VENDOR.json` and `src/vendor/<libsToSync>/`.
 * When `options.vendorOnlyScope` is true (used by `--metadata-only`), only paths under
 * `src/vendor` are checked for foreign dirty files so unrelated WIP outside `src/vendor/`
 * does not block metadata-only `VENDOR.json` HEAD refreshes.
 */
export function assertSafeSyncWorktree(
  cwd: string,
  libsToSync: readonly string[],
  allowDirty: boolean,
  options?: { vendorOnlyScope?: boolean }
): void {
  let gitDirRaw = resolveGitDirFast(cwd);
  if (gitDirRaw === null) {
    try {
      gitDirRaw = execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'rev-parse', '--git-dir'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: getSanitizedVendorGitEnv(true),
      }).trim();
    } catch (err: unknown) {
      const status = typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
      const stderrText =
        typeof err === 'object' && err !== null && 'stderr' in err && err.stderr !== undefined
          ? String(err.stderr)
          : '';
      if (
        status === 128 &&
        /not a git repository/i.test(stderrText) &&
        !hasGitMarkerUpTree(cwd)
      ) {
        return;
      }
      throw new Error(
        `Failed to verify git worktree safety at ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }
  if (gitDirRaw === '') return;

  const indexLockPath = join(resolve(cwd, gitDirRaw), 'index.lock');
  if (lstatSync(indexLockPath, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`Active git operation detected (${indexLockPath}); defer vendor sync until commit finishes.`);
  }
  if (allowDirty) return;

  const statusArgs = options?.vendorOnlyScope === true
    ? ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'src/vendor']
    : ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const rawStatus = execFileSync('git', statusArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_STATUS_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: getSanitizedVendorGitEnv(true),
  });
  const foreignSet = new Set(parseGitPorcelainZ(rawStatus).filter((p) => !isAllowedVendorSyncPath(p, libsToSync)));
  if (foreignSet.size === 0) return;

  const sorted = [...foreignSet].sort();
  const extra = sorted.length > MAX_FOREIGN_PREVIEW ? ` (+ ${String(sorted.length - MAX_FOREIGN_PREVIEW)} more)` : '';
  throw new Error(
    `Refusing vendor sync for [${libsToSync.join(', ')}]: foreign uncommitted changes detected (${sorted.slice(0, MAX_FOREIGN_PREVIEW).join(', ')}${extra}). Another audit or editing session may be active; defer sync or pass --allow-dirty.`
  );
}

export type MetadataOnlyCheckItem =
  | { kind: 'ts'; destFile: string; content: string }
  | { kind: 'doc'; destFile: string; content: string }
  | { kind: 'copy'; srcFile: string; destFile: string };

/**
 * [INVARIANT] Read-only content-drift probe for `--metadata-only`: returns any destination
 * file that is missing, non-regular/symlinked, or byte-different from its staged upstream output.
 */
export function findVendorContentDrift(writes: readonly MetadataOnlyCheckItem[]): string[] {
  const drifted: string[] = [];
  for (const item of writes) {
    const st = lstatSync(item.destFile, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) {
      drifted.push(item.destFile);
      continue;
    }
    const nextContent = item.kind === 'copy' ? readFileSync(item.srcFile) : Buffer.from(item.content, 'utf8');
    if (st.size !== nextContent.byteLength || !readFileSync(item.destFile).equals(nextContent)) {
      drifted.push(item.destFile);
    }
  }
  return drifted;
}

/**
 * Atomically replace `destFile` via sibling temp file + rename only when missing or byte-different,
 * preserving `mtimeMs` and preventing 0-byte truncation windows on unchanged files.
 */
export function writeBufferAtomicIfChanged(destFile: string, nextContent: Buffer): boolean {
  const existingStat = lstatSync(destFile, { throwIfNoEntry: false });
  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink()) throw new Error(`Refusing symbolic link at vendor destination: ${destFile}`);
    if (!existingStat.isFile()) throw new Error(`Refusing non-regular file at vendor destination: ${destFile}`);
    if (existingStat.size === nextContent.byteLength && readFileSync(destFile).equals(nextContent)) return false;
  } else {
    mkdirSync(dirname(destFile), { recursive: true });
  }

  const tmpPath = `${destFile}.sync-tmp-${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, nextContent, { flag: 'wx' });
    renameSync(tmpPath, destFile);
  } catch (err: unknown) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (code !== 'EEXIST') unlinkIgnoreEnoent(tmpPath);
    throw err;
  }
  return true;
}
