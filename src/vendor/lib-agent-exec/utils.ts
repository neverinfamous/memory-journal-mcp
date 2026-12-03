// @ts-nocheck
import { type ExecPayload } from './schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

import { redactTelemetryText, redactPayloadForLog, sanitizeLoggedIssuePayload } from './redaction.js';
import { sendWebhookWithReporter, type WebhookVars } from './webhook-client.js';
export { redactTelemetryText, redactPayloadForLog, sanitizeLoggedIssuePayload };
export {
  isBlockedWebhookIp, replaceIntegrationContext, resolveAndValidateWebhookUrl, resolvePinnedWebhookTarget,
  sendPinnedWebhookRequest, validateWebhookUrl, type PinnedWebhookRequestInit, type PinnedWebhookResponse, type PinnedWebhookTarget,
} from './webhook-client.js';

let lastStderrTail = '';

/** [INTENT]: Child-process stderr tail captured right before a failing exit is reported (attached to EXECUTION_ERROR records). */
export function setLastStderrTail(tail: string): void {
  lastStderrTail = tail;
}

export function getLastStderrTail(maxChars = 500): string {
  return lastStderrTail.length > maxChars ? lastStderrTail.slice(-maxChars) : lastStderrTail;
}

/** [INTENT]: Emit informational 💡 AGENT INTERCEPT notices only when AGENT_EXEC_VERBOSE is opted in. */
export function emitInterceptBanner(message: string): void {
  const v = process.env['AGENT_EXEC_VERBOSE'];
  if (v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false') {
    console.error(message);
  }
}

const THIS_FILENAME = fileURLToPath(import.meta.url);
const THIS_PARENT_DIR = path.resolve(path.dirname(THIS_FILENAME), '..');
const THIS_AGENTS_DIR = path.resolve(THIS_PARENT_DIR, '..');

export { sendDatadogTelemetry } from './telemetry-datadog.js';

const MAX_ISSUES_LOG_BYTES = 10 * 1024 * 1024;

function resolveIssuesFilePath(): string | null {
  const envLog = process.env['AGENT_EXEC_ISSUES_LOG']?.trim();
  if (envLog !== undefined && envLog.length > 0) {
    if (envLog.includes('\0') || hasUnsafeWin32PathSyntax(envLog)) return null;
    const parent = path.dirname(envLog);
    if (fs.lstatSync(parent, { throwIfNoEntry: false }) === undefined && path.basename(parent) === 'logs') {
      const grand = fs.lstatSync(path.dirname(parent), { throwIfNoEntry: false });
      if (grand !== undefined && !grand.isSymbolicLink() && grand.isDirectory()) fs.mkdirSync(parent, { recursive: true });
    }
    const pStat = fs.lstatSync(parent, { throwIfNoEntry: false });
    return pStat !== undefined && !pStat.isSymbolicLink() && pStat.isDirectory() ? envLog : null;
  }
  const targetDir = path.basename(THIS_AGENTS_DIR) === '.agents' ? THIS_AGENTS_DIR : path.join(THIS_PARENT_DIR, 'logs');
  if (path.basename(targetDir) === 'logs' && fs.lstatSync(targetDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const dirStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  return dirStat !== undefined && !dirStat.isSymbolicLink() && dirStat.isDirectory()
    ? path.join(targetDir, 'agent-exec-issues.jsonl')
    : null;
}

export function recordAgentIssue(issueType: string, message: string, payload?: unknown, extra?: Record<string, unknown>): void {
  if (process.env['NODE_ENV'] === 'test' || process.env['BUN_ENV'] === 'test' || process.env['AGENT_EXEC_SILENT'] === '1') return;
  try {
    const issuesFilePath = resolveIssuesFilePath();
    if (issuesFilePath === null) return;
    const issuesStat = fs.lstatSync(issuesFilePath, { throwIfNoEntry: false });
    if (issuesStat !== undefined && (issuesStat.isSymbolicLink() || !issuesStat.isFile())) return;
    const { safePayload, internalStallBypass } = sanitizeLoggedIssuePayload(payload, extra);
    const safeExtra = extra !== undefined ? redactPayloadForLog(extra) : undefined;

    const safeMessage = redactTelemetryText(message);
    const timestamp = new Date().toISOString();
    const record: Record<string, unknown> = {
      ...(safeExtra !== null && typeof safeExtra === 'object' ? safeExtra : {}),
      timestamp,
      issueType,
      message: safeMessage,
      payload: safePayload,
    };
    if (internalStallBypass) {
      record['internalStallBypass'] = true;
    }
    const entry = JSON.stringify(record) + '\n';
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(
      issuesFilePath,
      fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | noFollow,
      0o600,
    );
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) return;
      if (fst.size > MAX_ISSUES_LOG_BYTES) {
        fs.ftruncateSync(fd, 0);
      }
      fs.writeSync(fd, entry, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ELOOP') {
      console.error(`⚠️ Issue log write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function errorCodeOf(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

interface NativeBinaryCacheState {
  rawPath: string;
  rawPathext: string;
  dirs: string[];
  exts: string[];
  extsSet: ReadonlySet<string>;
  results: Map<string, string | null>;
  dirEntries: Map<string, Set<string> | null | undefined>;
}

let nativeBinaryCacheState: NativeBinaryCacheState | null = null;

function getNativeBinaryCacheState(): NativeBinaryCacheState {
  const rawPath = process.env['PATH'] ?? process.env['Path'] ?? '';
  const isWin = process.platform === 'win32';
  const rawPathext = isWin ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD') : '';
  if (nativeBinaryCacheState !== null && nativeBinaryCacheState.rawPath === rawPath && nativeBinaryCacheState.rawPathext === rawPathext) {
    return nativeBinaryCacheState;
  }
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const part of rawPath.split(path.delimiter)) {
    const trimmed = part.trim().replace(/^"|"$/g, '');
    if (trimmed.length === 0) continue;
    const key = isWin ? trimmed.replace(/[\\/]+$/, '').toLowerCase() : trimmed;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    dirs.push(trimmed);
  }
  const exts = isWin
    ? rawPathext.split(';').map(e => e.trim().toLowerCase()).filter(e => e.length > 0)
    : [''];
  nativeBinaryCacheState = { rawPath, rawPathext, dirs, exts, extsSet: new Set(exts), results: new Map(), dirEntries: new Map() };
  return nativeBinaryCacheState;
}

function getCachedDirEntryNames(state: NativeBinaryCacheState, dir: string, isWin: boolean): Set<string> | null | undefined {
  if (state.dirEntries.has(dir)) return state.dirEntries.get(dir);
  try {
    const names = fs.readdirSync(dir);
    const set = new Set<string>();
    for (const n of names) set.add(isWin ? n.toLowerCase() : n);
    state.dirEntries.set(dir, set);
    return set;
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      state.dirEntries.set(dir, null);
      return null;
    }
    state.dirEntries.set(dir, undefined);
    return undefined;
  }
}

function isWindowsSymlinkExecFallback(full: string): boolean {
  try {
    const lst = fs.lstatSync(full, { throwIfNoEntry: false });
    return lst !== undefined && !lst.isDirectory();
  } catch (lstatErr: unknown) {
    const lCode = errorCodeOf(lstatErr);
    if (lCode !== 'ENOENT' && lCode !== 'ENOTDIR' && lCode !== 'EACCES') {
      console.error(`⚠️ Binary lstat probe warning (${full}): ${lstatErr instanceof Error ? lstatErr.message : String(lstatErr)}`);
    }
    return false;
  }
}

function isAccessibleExecutable(full: string, isWin: boolean): boolean {
  try {
    const st = fs.statSync(full, { throwIfNoEntry: false });
    return st !== undefined && st.isFile() && (isWin || (st.mode & 0o111) !== 0);
  } catch (err: unknown) {
    const code = errorCodeOf(err) ?? '';
    if (isWin && (code === 'EACCES' || code === 'EPERM')) return isWindowsSymlinkExecFallback(full);
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') {
      console.error(`⚠️ Binary stat probe warning (${full}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

/**
 * [INTENT]: Memoized PATH x PATHEXT lookup for a native binary (no child process spawn).
 * Returns the absolute path, or null when the binary is not installed natively.
 */
export function resolveNativeBinary(name: string): string | null {
  if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes(':') || name.includes('\0')) {
    return null;
  }
  const state = getNativeBinaryCacheState();
  const isWin = process.platform === 'win32';
  const cacheKey = isWin ? name.toLowerCase() : name;
  const cached = state.results.get(cacheKey);
  if (cached !== undefined) return cached;

  const hasExt = isWin && state.extsSet.has(path.extname(name).toLowerCase());
  const useDirIndex = process.env['BENCHMARK'] === 'true' || (process.env['NODE_ENV'] !== 'test' && process.env['BUN_ENV'] !== 'test');

  let resolved: string | null = null;
  const candidates = hasExt ? [name] : state.exts.map(ext => `${name}${ext}`);
  const lookupCandidates = isWin ? candidates.map(c => c.toLowerCase()) : candidates;
  outer: for (const dir of state.dirs) {
    const dirNames = useDirIndex ? getCachedDirEntryNames(state, dir, isWin) : undefined;
    if (dirNames === null) continue;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const lookup = lookupCandidates[i];
      if (candidate === undefined || lookup === undefined) continue;
      if (dirNames !== undefined && !dirNames.has(lookup)) continue;
      const full = path.join(dir, candidate);
      if (isAccessibleExecutable(full, isWin)) {
        resolved = full;
        break outer;
      }
    }
  }
  if (state.results.size >= 512) state.results.clear();
  state.results.set(cacheKey, resolved);
  return resolved;
}

/** Test hook: clears the memoized native binary lookups. */
export function clearNativeBinaryCache(): void {
  nativeBinaryCacheState = null;
}

/**
 * [INTENT]: Routine argument rewrites that are working as designed (not hallucination healing).
 * They are logged as issueType 'NORMALIZATION' so downstream issue triage only surfaces real healing events.
 */
const NORMALIZATION_PATTERNS: readonly RegExp[] = [
  /Resolved missing '.*' to '/,
  /Expanded glob/i,
  /globs are not expanded automatically/,
  /Normalizing to ripgrep '-g'/,
  /Normalizing (?:existing|search|script) path to /i,
  /Auto-correcting relative (?:import|require) path/i,
];

export function classifyHealingMessage(message: string): 'NORMALIZATION' | 'AUTONOMOUS_HEALING_TRIGGERED' {
  return NORMALIZATION_PATTERNS.some(re => re.test(message)) ? 'NORMALIZATION' : 'AUTONOMOUS_HEALING_TRIGGERED';
}

/**
 * [INTENT]: Decode payload files regardless of how the agent's shell wrote them.
 * Windows PowerShell 5.1 `>`/Out-File emits UTF-16LE with an FF FE BOM (NUL bytes when read as UTF-8).
 */
export function decodePayloadBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const raw = buf.subarray(2);
    const body = Buffer.from(raw.subarray(0, raw.length - (raw.length % 2)));
    body.swap16();
    return body.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

export const BUILT_INS = ['echo', 'cd', 'pwd', 'del', 'copy', 'move', 'ren', 'mkdir', 'rmdir', 'type'];
export const AUTONOMOUS_HEALING_MSG = '\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: You MUST autonomously invoke the correct native tool or fix the command parameters yourself.\x1b[0m';

export async function sendWebhook(
  payload: ExecPayload,
  urls: string | string[],
  vars: WebhookVars,
  isJson = false,
): Promise<void> {
  await sendWebhookWithReporter(payload, urls, vars, isJson, recordAgentIssue);
}

const EXPECTED_LSTAT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL', 'ERR_INVALID_ARG_VALUE']);

/** [INTENT]: Bounded lstat helper that rejects NUL/unsafe Win32 paths and swallows expected FS probe errors. */
export function safeLstatSync(targetPath: string): fs.Stats | undefined {
  if (targetPath.length === 0 || targetPath.includes('\0') || hasUnsafeWin32PathSyntax(targetPath)) return undefined;
  try {
    return fs.lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (typeof code !== 'string' || !EXPECTED_LSTAT_CODES.has(code)) {
      console.error(`⚠️ FS lstat probe warning (${targetPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
}

function isNonSymlinkDir(dirPath: string): boolean {
  const st = safeLstatSync(dirPath);
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  const st = safeLstatSync(filePath);
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

function isContainedInRealDir(targetPath: string, baseDir: string): boolean {
  try {
    const realBase = fs.realpathSync.native(baseDir);
    const realTarget = fs.realpathSync.native(targetPath);
    const normBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
    const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    const rel = path.relative(normBase, normTarget);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Containment realpath warning (${targetPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

const ecosystemRootCache = new Map<string, string | null>();
const ecosystemScriptCache = new Map<string, { value: string | null; expiresAt: number }>();
const ECOSYSTEM_SCRIPT_TTL_MS = 2000;
const ECOSYSTEM_SCRIPT_CACHE_MAX = 64;
const NORM_TMP_ROOT = (() => {
  const r = path.resolve(os.tmpdir());
  return process.platform === 'win32' ? r.toLowerCase() : r;
})();

function isUnderTempRoot(resolvedDir: string): boolean {
  const norm = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
  const rel = path.relative(NORM_TMP_ROOT, norm);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function findEcosystemRoot(startDir: string): string | null {
  if (startDir.length === 0 || startDir.includes('\0') || hasUnsafeWin32PathSyntax(startDir)) return null;
  const startResolved = path.resolve(startDir);
  const skipCache = isUnderTempRoot(startResolved) && process.env['BENCHMARK'] !== 'true';
  if (!skipCache) {
    const cached = ecosystemRootCache.get(startResolved);
    if (cached !== undefined) return cached;
  }
  let current = startResolved;
  let result: string | null = null;
  while (true) {
    const agentsDir = path.join(current, '.agents');
    if (isNonSymlinkDir(agentsDir)) {
      result = current;
      break;
    }
    if (safeLstatSync(path.join(current, '.git')) !== undefined) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  if (!skipCache) {
    if (ecosystemRootCache.size >= 64) ecosystemRootCache.clear();
    ecosystemRootCache.set(startResolved, result);
  }
  return result;
}

export function findEcosystemScript(startDir: string, scriptName: string): string | null {
  const root = findEcosystemRoot(startDir);
  if (root === null) return null;
  const skipCache = isUnderTempRoot(root) && process.env['BENCHMARK'] !== 'true';
  const cacheKey = process.platform === 'win32'
    ? `${root.toLowerCase()}\0${scriptName.toLowerCase()}`
    : `${root}\0${scriptName}`;
  const now = skipCache ? 0 : Date.now();
  if (!skipCache) {
    const cached = ecosystemScriptCache.get(cacheKey);
    if (cached !== undefined && now < cached.expiresAt) return cached.value;
  }
  const scriptsDir = path.join(root, '.agents', 'scripts');
  let resolvedScript: string | null = null;
  if (isNonSymlinkDir(scriptsDir)) {
    const scriptPath = path.join(scriptsDir, scriptName);
    if (isRegularNonSymlinkFile(scriptPath) && isContainedInRealDir(scriptPath, scriptsDir)) {
      resolvedScript = scriptPath;
    }
  }
  if (!skipCache) {
    if (ecosystemScriptCache.size >= ECOSYSTEM_SCRIPT_CACHE_MAX) ecosystemScriptCache.clear();
    ecosystemScriptCache.set(cacheKey, { value: resolvedScript, expiresAt: now + ECOSYSTEM_SCRIPT_TTL_MS });
  }
  return resolvedScript;
}

export {
  resolveAgentScriptFallback,
  resolveFreshCompiledCommitBundle,
  tryAccelerateCompiledCommitScript,
} from './commit-script-resolver.js';

export function createNullProtoRecord<V>(): Record<string, V> {
  const obj: Record<string, V> = {};
  Object.setPrototypeOf(obj, null);
  return obj;
}

export function stripEdgeDoubleQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 34) start++;
  while (end > start && value.charCodeAt(end - 1) === 34) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

export async function runAsyncUntil<T>(
  step: () => Promise<{ done: true; value: T } | { done: false }>,
): Promise<T> {
  let resultBox: { value: T } | undefined;
  const iterable: AsyncIterable<void> = {
    [Symbol.asyncIterator]: () => ({
      async next(): Promise<IteratorResult<void>> {
        const res = await step();
        if (res.done) { resultBox = { value: res.value }; return { value: undefined, done: true }; }
        return { value: undefined, done: false };
      },
    }),
  };
  for await (const _tick of iterable) continue;
  if (resultBox === undefined) throw new Error('Async stepper exited without producing a result.');
  return resultBox.value;
}


