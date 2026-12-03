// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './process-manager.js';
import { ensureSafeTempDir, getScopedTempDirPath, hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from './path-safety.js';
import { runAsyncUntil } from './utils.js';

export type ValidationLockKind = 'build' | 'typecheck' | 'playwright' | 'full-lint' | 'full-test' | 'check';
export interface ValidationClassification { kind: ValidationLockKind; label: string; }
export interface ValidationLockHandle { lockPath: string; scopeKey: string; kind: ValidationLockKind; release: () => void; }
export interface AcquireValidationLockOptions {
  projectDir: string;
  classification: ValidationClassification;
  timeoutMs?: number;
  lockDir?: string;
  staleTtlMs?: number;
  isJson?: boolean;
  env?: Record<string, string | undefined>;
  isPidAliveFn?: (pid: number) => boolean;
}
interface ValidationLockRecord { pid: number; token: string; kind: string; label: string; cwd: string; acquiredAt: number; }

const DEFAULT_LOCK_DIR = getScopedTempDirPath('agent-exec-validation-locks');
const DEFAULT_STALE_TTL_MS = 1_800_000;
const CORRUPT_LOCK_GRACE_MS = 10_000;
const RUNNER_CMDS = new Set(['pnpm', 'pnpx', 'bun', 'bunx', 'npm', 'npx', 'yarn']);
const RUNNER_VALUE_FLAGS = new Set(['-C', '--dir', '--cwd', '--prefix', '--filter', '-F', '--filter-prod', '--workspace-concurrency', '--test-pattern', '-c', '--call', '--userconfig', '-p', '--package', '--store-dir', '--loglevel', '--reporter', '--env-file', '--preload', '--config', '--tsconfig-override', '--define', '--registry', '--cache', '--globalconfig', '--mutex', '--network-timeout', '--conditions']);
const NPM_RUNNER_VALUE_FLAGS = new Set([...RUNNER_VALUE_FLAGS, '-w', '--workspace']);
const BUN_RUNNER_VALUE_FLAGS = new Set([...RUNNER_VALUE_FLAGS, '-r', '-d', '-L', '--loader', '--port', '--shell', '--elide-lines', '--console-depth', '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent']);
const NODE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C', '--input-type', '--env-file', '--env-file-if-exists', '--title', '-e', '--eval', '-p', '--print', '--diagnostic-dir', '--icu-data-dir', '--redirect-warnings', '--report-directory', '--report-dir', '--report-filename', '--report-signal', '--dns-result-order', '--disable-warning', '--max-http-header-size', '--max-old-space-size', '--max-old-space-size-percentage', '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit', '--max-semi-space-size', '--cpu-prof-interval', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval', '--tls-cipher-list', '--secure-heap', '--secure-heap-min', '--tls-keylog', '--localstorage-file', '--snapshot-blob', '--build-snapshot-config', '--experimental-sea-config', '--watch-kill-signal', '--unhandled-rejections', '--trace-event-categories', '--trace-event-file-pattern', '--debug-port', '--v8-pool-size', '--import-map', '--openssl-config', '--watch-path', '--experimental-policy', '--policy-integrity']);
const DIRECT_NODE_TOOLS = new Set(['tsc', 'tsup', 'vitest', 'playwright', 'eslint', 'esbuild', 'vite', 'next']);
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const ESLINT_VALUE_FLAGS = new Set(['-c', '--config', '-f', '--format', '--ext', '--rulesdir', '-o', '--output-file', '--cache-location', '--cache-strategy', '--parser', '--parser-options', '--plugin', '--rule', '--env', '--global', '--resolve-plugins-relative-to', '--ignore-path', '--ignore-pattern', '--max-warnings']);
const TEST_VALUE_FLAGS = new Set(['-c', '--config', '--configLoader', '--config-loader', '--project', '--reporter', '--reporters', '--reporter-outfile', '-r', '-t', '--test-name-pattern', '--testNamePattern', '--shard', '--timeout', '--test-timeout', '--testTimeout', '--hook-timeout', '--hookTimeout', '--teardown-timeout', '--teardownTimeout', '--bail', '--maxWorkers', '--minWorkers', '--max-workers', '--min-workers', '--maxThreads', '--minThreads', '--max-threads', '--min-threads', '--concurrency', '--maxConcurrency', '--environment', '--environmentOptions', '--environment-options', '--env', '--root', '--dir', '--cwd', '--mode', '--outputFile', '--output-file', '--pool', '--preload', '--tsconfig', '--filter', '-n', '--exclude', '--include', '--rerun-each', '--max-concurrency', '--retry', '--seed', '--sequence.seed', '--sequence.hooks', '--sequence.setupFiles', '--sequence.groupOrder', '--slowTestThreshold', '--slow-test-threshold', '--coverage.provider', '--coverage.reporter', '--coverage-reporter', '--coverage-dir', '--coverage.reportsDirectory', '--coverage.include', '--coverage.exclude', '--coverage.extension', '--coverage.processingConcurrency', '--coverage.thresholds.lines', '--coverage.thresholds.statements', '--coverage.thresholds.functions', '--coverage.thresholds.branches', '--browser.name', '--browser.provider', '--setupFiles', '--changed', '--diff', '--merge-reports', '--mergeReports', '--typecheck.tsconfig', '--typecheck.checker', '--api', '--execArgv', '--attachments', '--expect.poll.interval', '--expect.poll.timeout', '--inspect', '--inspect-brk', '--inspectBrk', '--inspect-port', '--inspectPort', '--env-file', '--tsconfig-override', '--grep', '-d', '--define', '--conditions', '-L', '--loader', '--port', '--shell', '--elide-lines', '--console-depth', '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent']);
const VITE_NEXT_VALUE_FLAGS = new Set(['-c', '--config', '-m', '--mode', '--base', '--outDir', '--logLevel', '-l', '-H', '--hostname', '-p', '--port', '--root', '--assetsDir']);

function normalizeCmdBasename(rawCmd: string): string {
  return path.basename(rawCmd.trim()).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
}

function skipLeadingFlags(args: readonly string[], startIdx: number, valueFlags: ReadonlySet<string>): number {
  let i = startIdx;
  while (i < args.length) {
    const token = args[i];
    if (token === undefined || token === '--' || !token.startsWith('-')) return i;
    i += !token.includes('=') && valueFlags.has(token) ? 2 : 1;
  }
  return args.length;
}

function unwrapNestedBin(bin: string, rest: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  const baseName = normalizeCmdBasename(bin);
  const atIdx = baseName.indexOf('@');
  const normBin = (atIdx > 0 ? baseName.slice(0, atIdx) : baseName).replace(/\.(?:mjs|cjs|js)$/i, '');
  if (normBin === 'node' || RUNNER_CMDS.has(normBin)) return unwrapRunnerCommand(normBin, rest, depth + 1);
  return { tool: normBin, rest };
}

function resolveRunScriptTarget(scriptName: string | undefined, restArgs: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  if (scriptName === undefined || scriptName.length === 0) return null;
  const normScript = normalizeCmdBasename(scriptName).replace(/\.(?:mjs|cjs|js)$/i, '');
  if (normScript === 'node' || RUNNER_CMDS.has(normScript) || scriptName.includes('/') || scriptName.includes('\\')) return unwrapNestedBin(scriptName, restArgs, depth);
  return { tool: scriptName, rest: restArgs };
}

function unwrapNodeInvocation(args: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === undefined) return null;
    if (token === '--') { idx += 1; break; }
    if (token === '--run') return resolveRunScriptTarget(args[idx + 1], args.slice(idx + 2), depth);
    if (token.startsWith('--run=')) return resolveRunScriptTarget(token.slice(6), args.slice(idx + 1), depth);
    if (!token.startsWith('-')) break;
    idx += !token.includes('=') && NODE_VALUE_FLAGS.has(token) ? 2 : 1;
  }
  const script = args[idx];
  if (script === undefined) return null;
  const scriptBase = path.basename(script).toLowerCase().replace(/\.(?:mjs|cjs|js)$/i, '');
  return DIRECT_NODE_TOOLS.has(scriptBase) ? { tool: scriptBase, rest: args.slice(idx + 1) } : null;
}

function unwrapRunnerCommand(cmd: string, args: readonly string[], depth = 0): { tool: string; rest: readonly string[] } | null {
  if (depth > 4) return null;
  const base = normalizeCmdBasename(cmd);
  if (base === 'node') return unwrapNodeInvocation(args, depth);
  if (!RUNNER_CMDS.has(base)) return { tool: base, rest: args };
  const runnerFlags = base === 'bun' ? BUN_RUNNER_VALUE_FLAGS : (base === 'npm' ? NPM_RUNNER_VALUE_FLAGS : RUNNER_VALUE_FLAGS);
  const idx = skipLeadingFlags(args, 0, runnerFlags);
  const first = args[idx];
  if (first === undefined) return null;
  if (base === 'yarn' && first === 'workspace' && idx + 2 < args.length) {
    return unwrapRunnerCommand('yarn', args.slice(idx + 2), depth + 1);
  }
  if ((base === 'pnpm' && (first === 'exec' || first === 'dlx')) || (base === 'yarn' && (first === 'exec' || first === 'dlx')) || (base === 'npm' && first === 'exec') || (base === 'bun' && first === 'x')) {
    let toolIdx = skipLeadingFlags(args, idx + 1, runnerFlags);
    if (args[toolIdx] === '--') toolIdx += 1;
    const bin = args[toolIdx];
    return bin !== undefined ? unwrapNestedBin(bin, args.slice(toolIdx + 1), depth) : null;
  }
  if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
    let binIdx = idx;
    let bin = first;
    if (bin === '--') {
      binIdx = idx + 1;
      bin = args[binIdx] ?? '';
      if (bin.length === 0) return null;
    }
    return unwrapNestedBin(bin, args.slice(binIdx + 1), depth);
  }
  if (first === 'run' || first === 'run-script') {
    let scriptIdx = skipLeadingFlags(args, idx + 1, runnerFlags);
    if (args[scriptIdx] === '--') scriptIdx += 1;
    const scriptName = args[scriptIdx];
    if (scriptName === undefined) return null;
    const normScript = normalizeCmdBasename(scriptName).replace(/\.(?:mjs|cjs|js)$/i, '');
    if (normScript === 'node' || RUNNER_CMDS.has(normScript) || scriptName.includes('/') || scriptName.includes('\\')) return unwrapNestedBin(scriptName, args.slice(scriptIdx + 1), depth);
    return { tool: scriptName, rest: args.slice(scriptIdx + 1) };
  }
  if ((base === 'npm' || base === 'pnpm') && (first === 't' || first === 'tst')) return { tool: 'test', rest: args.slice(idx + 1) };
  if (base === 'bun' && first === 'test') return { tool: 'bun-test', rest: args.slice(idx + 1) };
  if (first.includes('/') || first.includes('\\')) return unwrapNestedBin(first, args.slice(idx + 1), depth);
  return { tool: first, rest: args.slice(idx + 1) };
}

function hasPositionalTargetPaths(args: readonly string[], valueFlags: ReadonlySet<string>, requireCodeExt: boolean): boolean {
  let i = 0;
  let seenDoubleDash = false;
  let matchedCount = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === undefined) break;
    if (!seenDoubleDash && token === '--') { seenDoubleDash = true; i += 1; continue; }
    if (!seenDoubleDash && token.startsWith('-')) { i += !token.includes('=') && valueFlags.has(token) ? 2 : 1; continue; }
    if (token.includes('*') || token.includes('?')) return false;
    if (requireCodeExt) {
      // [INVARIANT]: Mixed directory + file eslint runs (e.g. `eslint src/ foo.test.ts`) lint an entire directory tree and must acquire `full-lint`.
      if (!CODE_FILE_EXT_RE.test(token)) return false;
      matchedCount += 1;
    } else {
      const normTok = path.posix.normalize(token.replace(/\\/g, '/')).replace(/\/+$/, '') || '.';
      if (normTok === '.' || normTok === '..' || normTok === '*' || normTok === '**' || normTok === './*' || normTok === '**/*') return false;
      matchedCount += 1;
    }
    i += 1;
  }
  return matchedCount > 0;
}

const MNT_DRIVE_EXACT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/i;
const E2E_TOOL_RE = /^pretest:e2e$|^test:e2e(?::.*)?$|^test-e2e(?:-.*)?$/;
const BUILD_TOOL_RE = /^(?:build(?::.*|-.*)?|compile)$/;
const TYPECHECK_TOOL_RE = /^typecheck(?::.*|-.*)?$/;
const LINT_TOOL_RE = /^lint(?::.*|-.*)?$/;
const TEST_BENCH_TOOL_RE = /^(?:test(?::(?:coverage|unit|integration|vendor|zod|all))?|bench)$/;

/** [INTENT]: Classify whether a command requires per-repo validation serialization or can run lock-free. */
export function classifyValidationCommand(cmd: string, args: readonly string[]): ValidationClassification | null {
  const unwrapped = unwrapRunnerCommand(cmd, args);
  if (unwrapped === null) return null;
  const { tool, rest } = unwrapped;
  const lowerTool = tool.toLowerCase();

  if (lowerTool === 'playwright' || E2E_TOOL_RE.test(lowerTool)) return { kind: 'playwright', label: tool };
  if (lowerTool === 'tsc') return rest.some((a) => a === '-b' || a === '--build' || a.startsWith('--build=')) ? { kind: 'build', label: 'tsc -b' } : { kind: 'typecheck', label: 'tsc' };
  if (lowerTool === 'tsup' || lowerTool === 'esbuild') return { kind: 'build', label: lowerTool };
  if (lowerTool === 'vite' || lowerTool === 'next') return rest[skipLeadingFlags(rest, 0, VITE_NEXT_VALUE_FLAGS)] === 'build' ? { kind: 'build', label: `${lowerTool} build` } : null;
  if (lowerTool === 'eslint') return hasPositionalTargetPaths(rest, ESLINT_VALUE_FLAGS, true) ? null : { kind: 'full-lint', label: 'eslint' };
  if (lowerTool === 'bun-test') return hasPositionalTargetPaths(rest, TEST_VALUE_FLAGS, false) ? null : { kind: 'full-test', label: 'bun test' };
  if (lowerTool === 'vitest') {
    const subIdx = skipLeadingFlags(rest, 0, TEST_VALUE_FLAGS);
    const sub = rest[subIdx];
    if (sub === 'bench') return { kind: 'full-test', label: 'vitest bench' };
    if (sub === 'typecheck') return { kind: 'typecheck', label: 'vitest typecheck' };
    const targetArgs = sub === 'run' || sub === 'watch' || sub === 'dev' ? rest.slice(subIdx + 1) : rest;
    return hasPositionalTargetPaths(targetArgs, TEST_VALUE_FLAGS, false) ? null : { kind: 'full-test', label: 'vitest' };
  }
  if (BUILD_TOOL_RE.test(lowerTool)) return { kind: 'build', label: tool };
  if (TYPECHECK_TOOL_RE.test(lowerTool)) return { kind: 'typecheck', label: tool };
  if (LINT_TOOL_RE.test(lowerTool)) return { kind: 'full-lint', label: tool };
  if (TEST_BENCH_TOOL_RE.test(lowerTool)) return { kind: 'full-test', label: tool };
  if (lowerTool === 'check') return { kind: 'check', label: 'check' };
  return null;
}

/** [INTENT]: Derive a deterministic, case-normalized SHA-256 scope key for a project working directory. */
export function resolveValidationScopeKey(projectDir: string): { scopeKey: string; normalizedDir: string } {
  const mntMatch = process.platform === 'win32' ? MNT_DRIVE_EXACT_RE.exec(projectDir) : null;
  if (process.platform === 'win32' && ((projectDir.startsWith('/') && mntMatch === null) || projectDir === '~' || projectDir.startsWith('~/'))) {
    let normPosix = path.posix.normalize(projectDir);
    while (normPosix.length > 1 && normPosix.endsWith('/')) normPosix = normPosix.slice(0, -1);
    return { scopeKey: crypto.createHash('sha256').update(normPosix).digest('hex').slice(0, 16), normalizedDir: normPosix };
  }
  let hostTarget = projectDir;
  if (mntMatch?.[1] !== undefined) {
    hostTarget = `${mntMatch[1].toUpperCase()}:\\${(mntMatch[2] ?? '').replace(/\//g, '\\')}`;
  }
  if (hasUnsafeWin32PathSyntax(hostTarget)) {
    const trimmed = process.platform === 'win32' ? hostTarget.toLowerCase() : hostTarget;
    return { scopeKey: crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16), normalizedDir: trimmed };
  }
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(hostTarget);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Validation scope realpath warning (${hostTarget}): ${err instanceof Error ? err.message : String(err)}`);
    }
    resolved = path.resolve(hostTarget);
  }
  const root = path.parse(resolved).root;
  let trimmed = resolved;
  while (trimmed.length > root.length && (trimmed.endsWith('\\') || trimmed.endsWith('/'))) trimmed = trimmed.slice(0, -1);
  const normalizedDir = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  return { scopeKey: crypto.createHash('sha256').update(normalizedDir).digest('hex').slice(0, 16), normalizedDir };
}

/** [INTENT]: Allow explicit opt-out via `AGENT_EXEC_VALIDATION_LOCK=0` or `false`. */
export function isValidationLockDisabled(env?: Record<string, string | undefined>): boolean {
  const cleaned = (env?.['AGENT_EXEC_VALIDATION_LOCK'] ?? process.env['AGENT_EXEC_VALIDATION_LOCK'] ?? '').trim().toLowerCase();
  return cleaned === '0' || cleaned === 'false';
}

function parseLockRecord(rawText: string): ValidationLockRecord | null {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    if (!('pid' in parsed) || typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (!('token' in parsed) || typeof parsed.token !== 'string' || parsed.token.length === 0) return null;
    if (!('kind' in parsed) || typeof parsed.kind !== 'string' || !('label' in parsed) || typeof parsed.label !== 'string' || !('cwd' in parsed) || typeof parsed.cwd !== 'string') return null;
    if (!('acquiredAt' in parsed) || typeof parsed.acquiredAt !== 'number' || !Number.isFinite(parsed.acquiredAt)) return null;
    return { pid: parsed.pid, token: parsed.token, kind: parsed.kind, label: parsed.label, cwd: parsed.cwd, acquiredAt: parsed.acquiredAt };
  } catch {
    return null;
  }
}

function isIgnorableLockFsError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EBUSY';
}

function probeLockState(lockPath: string, staleTtlMs: number, isPidAliveFn: (pid: number) => boolean): 'missing' | 'stale' | 'active' {
  const rawText = readSmallNoFollowFile(lockPath, 4096);
  if (rawText === null) {
    const lst = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lst === undefined) return 'missing';
    if (lst.isSymbolicLink()) return 'stale';
    if (lst.isDirectory() || lst.size > 4096) return Date.now() - lst.mtimeMs > CORRUPT_LOCK_GRACE_MS ? 'stale' : 'active';
    return 'active';
  }
  const record = parseLockRecord(rawText);
  const now = Date.now();
  if (record === null) {
    const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (stat === undefined) return 'missing';
    return now - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS ? 'stale' : 'active';
  }
  return !isPidAliveFn(record.pid) || now - record.acquiredAt > staleTtlMs ? 'stale' : 'active';
}

function tryClearStalePruneFlag(pruneFlag: string, isPidAliveFn: (pid: number) => boolean): void {
  const pStat = fs.lstatSync(pruneFlag, { throwIfNoEntry: false });
  if (pStat === undefined) return;
  const raw = readSmallNoFollowFile(pruneFlag, 64)?.trim() ?? '';
  const pid = /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
  if ((pid !== null && !isPidAliveFn(pid)) || Date.now() - pStat.mtimeMs > 5000) {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) { if (!isIgnorableLockFsError(err)) console.error(`⚠️ Reclaim prune cleanup error: ${err instanceof Error ? err.message : String(err)}`); }
  }
}

function isReclaimOwnerStale(reclaimDir: string, mtimeMs: number, isPidAliveFn: (pid: number) => boolean): boolean {
  if (Date.now() - mtimeMs > 5000) return true;
  const raw = readSmallNoFollowFile(`${reclaimDir}.owner`, 64)?.trim() ?? '';
  if (!/^[1-9]\d*$/.test(raw)) return false;
  return !isPidAliveFn(Number(raw));
}

function unlinkReclaimOwner(reclaimDir: string, isJson?: boolean): void {
  try {
    fs.unlinkSync(`${reclaimDir}.owner`);
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) {
      console.error(`⚠️ Reclaim owner cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function pruneStaleReclaimDir(reclaimDir: string, isPidAliveFn: (pid: number) => boolean): void {
  const rStat = fs.lstatSync(reclaimDir, { throwIfNoEntry: false });
  if (rStat === undefined || !isReclaimOwnerStale(reclaimDir, rStat.mtimeMs, isPidAliveFn)) return;
  const pruneFlag = `${reclaimDir}.prune`;
  try {
    fs.writeFileSync(pruneFlag, String(process.pid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'EEXIST') tryClearStalePruneFlag(pruneFlag, isPidAliveFn);
    else if (!isIgnorableLockFsError(err)) console.error(`⚠️ Reclaim prune lock error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    const curStat = fs.lstatSync(reclaimDir, { throwIfNoEntry: false });
    if (curStat !== undefined && isReclaimOwnerStale(reclaimDir, curStat.mtimeMs, isPidAliveFn)) {
      unlinkReclaimOwner(reclaimDir);
      fs.rmdirSync(reclaimDir);
    }
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err)) console.error(`⚠️ Reclaim mutex prune error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) { if (!isIgnorableLockFsError(err)) console.error(`⚠️ Reclaim prune unlink error: ${err instanceof Error ? err.message : String(err)}`); }
  }
}

function tryAcquireReclaimMutex(reclaimDir: string, isPidAliveFn: (pid: number) => boolean): boolean {
  try {
    fs.mkdirSync(reclaimDir, { mode: 0o700 });
    unlinkReclaimOwner(reclaimDir);
    try { fs.writeFileSync(`${reclaimDir}.owner`, String(process.pid), { encoding: 'utf8', flag: 'wx', mode: 0o600 }); }
    catch (ownerErr: unknown) { if (!isIgnorableLockFsError(ownerErr)) console.error(`⚠️ Reclaim owner write error: ${ownerErr instanceof Error ? ownerErr.message : String(ownerErr)}`); }
    return true;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== undefined && code !== 'EEXIST') {
      console.error(`⚠️ Reclaim mutex error: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    pruneStaleReclaimDir(reclaimDir, isPidAliveFn);
    return false;
  }
}

function tryReclaimStaleLock(lockPath: string, staleTtlMs: number, isPidAliveFn: (pid: number) => boolean): boolean {
  const initialState = probeLockState(lockPath, staleTtlMs, isPidAliveFn);
  if (initialState === 'missing') return true;
  if (initialState === 'active') return false;
  const reclaimDir = `${lockPath}.reclaim`;
  if (!tryAcquireReclaimMutex(reclaimDir, isPidAliveFn)) return false;
  try {
    const lockedState = probeLockState(lockPath, staleTtlMs, isPidAliveFn);
    if (lockedState === 'missing') return true;
    if (lockedState === 'active') return false;
    const lst = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lst?.isDirectory()) fs.rmSync(lockPath, { recursive: true, force: true });
    else fs.unlinkSync(lockPath);
    return true;
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err)) {
      console.error(`⚠️ Validation lock reclaim error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  } finally {
    unlinkReclaimOwner(reclaimDir);
    try {
      fs.rmdirSync(reclaimDir);
    } catch (err: unknown) {
      if (!isIgnorableLockFsError(err)) {
        console.error(`⚠️ Reclaim dir cleanup error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

const RELEASE_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncBrief(ms: number): void {
  try {
    Atomics.wait(RELEASE_SLEEP_VIEW, 0, 0, ms);
  } catch { /* fallback no-op if Atomics unavailable */ }
}

function unlinkOwnedLockIfMatched(lockPath: string, token: string): void {
  const lockText = readSmallNoFollowFile(lockPath, 4096);
  const record = lockText !== null ? parseLockRecord(lockText) : null;
  if (record !== null && record.token === token && record.pid === process.pid) {
    fs.unlinkSync(lockPath);
  }
}

function createOwnershipRelease(lockPath: string, token: string, isPidAliveFn: (pid: number) => boolean = isPidAlive, isJson?: boolean): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const reclaimDir = `${lockPath}.reclaim`;
    let acquiredReclaim = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (tryAcquireReclaimMutex(reclaimDir, isPidAliveFn)) { acquiredReclaim = true; break; }
      sleepSyncBrief(15);
    }
    if (!acquiredReclaim) {
      if (isJson !== true) {
        console.error(`⚠️ Validation lock release skipped: reclaim mutex busy for ${path.basename(lockPath)}.`);
      }
      return;
    }
    try {
      unlinkOwnedLockIfMatched(lockPath, token);
    } catch (err: unknown) {
      if (!isIgnorableLockFsError(err) && isJson !== true) {
        console.error(`⚠️ Lock ownership release error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      unlinkReclaimOwner(reclaimDir, isJson);
      try { fs.rmdirSync(reclaimDir); }
      catch (err: unknown) {
        if (!isIgnorableLockFsError(err) && isJson !== true) {
          console.error(`⚠️ Reclaim dir cleanup error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };
}

function tryAcquireLockStep(
  lockPath: string,
  payload: string,
  staleTtlMs: number,
  isPidAliveFn: (pid: number) => boolean,
  isJson: boolean | undefined,
): 'acquired' | 'fatal' | 'retry' | 'reclaimed' {
  try {
    fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return 'acquired';
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'EEXIST') {
      if (isJson !== true) console.error(`⚠️ Validation lock write failed: ${err instanceof Error ? err.message : String(err)}`);
      return 'fatal';
    }
    return tryReclaimStaleLock(lockPath, staleTtlMs, isPidAliveFn) ? 'reclaimed' : 'retry';
  }
}

/** [INTENT]: Acquire an exclusive per-repo validation lock file, queuing cleanly behind active same-repo runs. */
export async function acquireValidationLock(options: AcquireValidationLockOptions): Promise<ValidationLockHandle | null> {
  if (isValidationLockDisabled(options.env)) return null;
  const lockDir = options.lockDir ?? DEFAULT_LOCK_DIR;
  try {
    ensureSafeTempDir(lockDir);
  } catch (err: unknown) {
    if (options.isJson !== true) console.error(`⚠️ Validation lock dir creation failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const { scopeKey, normalizedDir } = resolveValidationScopeKey(options.projectDir);
  const lockPath = path.join(lockDir, `${scopeKey}.lock`);
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const token = crypto.randomUUID();
  const baseRecord = {
    pid: process.pid,
    token,
    kind: options.classification.kind,
    label: options.classification.label,
    cwd: normalizedDir,
  };
  const deadlineMs = Date.now() + (options.timeoutMs ?? 90_000);
  let loggedWait = false;
  let reclaimAttempts = 0;

  return runAsyncUntil<ValidationLockHandle | null>(async () => {
    const payload = JSON.stringify({ ...baseRecord, acquiredAt: Date.now() });
    const step = tryAcquireLockStep(lockPath, payload, staleTtlMs, isPidAliveFn, options.isJson);
    if (step === 'acquired') {
      return {
        done: true,
        value: { lockPath, scopeKey, kind: options.classification.kind, release: createOwnershipRelease(lockPath, token, isPidAliveFn, options.isJson) },
      };
    }
    if (step === 'fatal') return { done: true, value: null };
    if (step === 'reclaimed') {
      if (reclaimAttempts < 2) {
        reclaimAttempts += 1;
        return { done: false };
      }
      reclaimAttempts = 0;
    }
    if (Date.now() >= deadlineMs) {
      if (options.isJson !== true) {
        console.error(`⚠️ Timed out waiting for validation lock (${options.classification.label}); proceeding fail-open.`);
      }
      return { done: true, value: null };
    }
    if (!loggedWait && options.isJson !== true) {
      loggedWait = true;
      console.error(`⏳ Waiting for active ${options.classification.kind} validation lock in ${normalizedDir}...`);
    }
    await new Promise((r) => setTimeout(r, 150 + Math.random() * 150));
    if (Date.now() < deadlineMs) return { done: false };
    if (options.isJson !== true) {
      console.error(`⚠️ Timed out waiting for validation lock (${options.classification.label}); proceeding fail-open.`);
    }
    return { done: true, value: null };
  });
}
