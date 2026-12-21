// @ts-nocheck
/**
 * [INTENT]: Zero-friction daytime test execution receipt recorder for Vitest, Playwright, and Bun test runs.
 * [SIDE-EFFECT]: Appends validated JSONL receipts to `<gitCommonDir>/info/test-receipts.jsonl` (natively ignored by Git).
 * [BOUNDARY]: Fails closed on subset/filtered runs (`-t`, `--grep`, `--project` (except Playwright `--project=api`), `file:line`), `> 200` dirty files,
 * `> 5 MB` dirty files, symlinks, or git errors; never throws or corrupts agent-exec exit codes/stdout.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRealPathContained, readBoundedNoFollowBuffer, readSmallNoFollowFile } from './path-safety.js';
import type { ExecPayload } from './schema.js';
import { skipLeadingFlags, TEST_VALUE_FLAGS, unwrapRunnerCommand } from './validation-lock-classifier.js';

export type TestReceiptRunner = 'vitest' | 'playwright' | 'bun';

export interface TestReceiptRecord {
  v: 1;
  timestamp: string;
  runner: TestReceiptRunner;
  headSha: string;
  testFiles: string[];
  dirtyHashes: Record<string, string>;
  durationMs: number;
  promotedFromSha?: string;
}

const MAX_DIRTY_FILES = 200;
const MAX_DIRTY_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LEDGER_BYTES = 2 * 1024 * 1024;
const KEEP_COMPACT_LINES = 1000;
const GIT_TIMEOUT_MS = 3000;
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const LINE_FILTER_SUFFIX_RE = /:\d+(?::\d+)?$/;
const TEST_FILE_EXT_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i;
const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.wrangler', '.next', '.test-output', 'coverage']);

const SUBSET_REJECT_FLAGS = new Set([
  '-t', '--test-name-pattern', '--testNamePattern',
  '-g', '--grep', '-gv', '--grep-invert',
  '--shard', '--only', '--last-failed', '--only-failures',
  '--bail', '-x', '--max-failures', '--watch',
  '--changed', '--related', '--todo', '--passWithNoTests', '--pass-with-no-tests',
  '--typecheck.only', '--list', '--exclude', '--include', '--filter', '--diff',
  '--dir', '--root', '-c', '--config',
]);

function getSanitizedGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    Reflect.deleteProperty(env, k);
  }
  return env;
}

function tokenizeSimpleShellCmd(script: string): string[] | null {
  if (/[&|;<>`\r\n]/.test(script)) return null;
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i] ?? '';
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (quote !== null) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens.length > 0 ? tokens : null;
}

function lookupPackageTestScript(cwd: string, scriptName: string): { tool: string; rest: readonly string[] } | null {
  const pkgPath = path.join(cwd, 'package.json');
  const raw = readSmallNoFollowFile(pkgPath, 256 * 1024);
  if (raw === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || !('scripts' in parsed)) return null;
  const scripts = parsed.scripts;
  if (typeof scripts !== 'object' || scripts === null || !Object.hasOwn(scripts, scriptName)) return null;
  const scriptVal: unknown = Reflect.get(scripts, scriptName);
  if (typeof scriptVal !== 'string' || scriptVal.trim().length === 0) return null;
  const toks = tokenizeSimpleShellCmd(scriptVal.trim());
  if (toks === null || toks.length === 0) return null;
  return unwrapRunnerCommand(toks[0] ?? '', toks.slice(1));
}

export function extractTestInvocation(
  cmd: string,
  args: readonly string[],
  cwd: string,
): { runner: TestReceiptRunner; rawTargets: string[]; isFullSuite: boolean } | null {
  const firstUnwrapped = unwrapRunnerCommand(cmd, args);
  if (firstUnwrapped === null) return null;
  let tool = firstUnwrapped.tool.toLowerCase();
  let rest = firstUnwrapped.rest;

  if (tool === 'test' || tool.startsWith('test:') || tool.startsWith('test-')) {
    const expanded = lookupPackageTestScript(cwd, firstUnwrapped.tool);
    if (expanded === null) return null;
    tool = expanded.tool.toLowerCase();
    const forwardedRest = rest[0] === '--' ? rest.slice(1) : rest;
    rest = [...expanded.rest, ...forwardedRest];
  }

  let runner: TestReceiptRunner;
  let scanArgs: readonly string[];
  if (tool === 'vitest') {
    runner = 'vitest';
    const subIdx = skipLeadingFlags(rest, 0, TEST_VALUE_FLAGS);
    const sub = rest[subIdx];
    if (sub === 'bench' || sub === 'typecheck' || sub === 'watch' || sub === 'dev') return null;
    scanArgs = sub === 'run' ? [...rest.slice(0, subIdx), ...rest.slice(subIdx + 1)] : rest;
  } else if (tool === 'playwright') {
    runner = 'playwright';
    const subIdx = skipLeadingFlags(rest, 0, TEST_VALUE_FLAGS);
    if (rest[subIdx] !== 'test') return null;
    scanArgs = [...rest.slice(0, subIdx), ...rest.slice(subIdx + 1)];
  } else if (tool === 'bun-test') {
    runner = 'bun';
    scanArgs = rest;
  } else {
    return null;
  }

  const rawTargets: string[] = [];
  let seenDoubleDash = false;
  for (let i = 0; i < scanArgs.length; i++) {
    const tok = scanArgs[i];
    if (tok === undefined) break;
    if (!seenDoubleDash && tok === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flag = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
      if (SUBSET_REJECT_FLAGS.has(flag)) return null;
      if (flag === '--project') {
        const projVal = inlineVal ?? scanArgs[i + 1];
        if (runner !== 'playwright' || projVal !== 'api') return null;
        if (inlineVal === undefined) i++;
        continue;
      }
      if (inlineVal === undefined && TEST_VALUE_FLAGS.has(flag)) i++;
      continue;
    }
    if (tok.startsWith('-') || tok.includes('*') || tok.includes('?') || LINE_FILTER_SUFFIX_RE.test(tok)) return null;
    rawTargets.push(tok);
  }
  return { runner, rawTargets, isFullSuite: rawTargets.length === 0 };
}

function collectTestFilesUnderDir(absDir: string, repoRoot: string, runner: TestReceiptRunner, out: Set<string>): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_SCAN_DIRS.has(entry.name)) collectTestFilesUnderDir(full, repoRoot, runner, out);
    } else if (entry.isFile() && TEST_FILE_EXT_RE.test(entry.name)) {
      const isSpec = /\.spec\./i.test(entry.name);
      if (runner === 'playwright' && !isSpec) continue;
      if (runner !== 'playwright' && isSpec) continue;
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) out.add(rel);
    }
  }
}

function resolveConcreteTestFiles(
  cwd: string,
  repoRoot: string,
  runner: TestReceiptRunner,
  rawTargets: readonly string[],
  isFullSuite: boolean,
): string[] {
  const out = new Set<string>();
  if (isFullSuite) {
    collectTestFilesUnderDir(repoRoot, repoRoot, runner, out);
    return Array.from(out).sort();
  }
  for (const raw of rawTargets) {
    const abs = path.resolve(cwd, raw);
    const relFromRoot = path.relative(repoRoot, abs);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) continue;
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink() || !isRealPathContained(abs, repoRoot)) continue;
    if (st.isDirectory()) {
      collectTestFilesUnderDir(abs, repoRoot, runner, out);
    } else if (st.isFile() && TEST_FILE_EXT_RE.test(abs)) {
      out.add(relFromRoot.replace(/\\/g, '/'));
    }
  }
  return Array.from(out).sort();
}

function resolveGitRepoMeta(cwd: string): { repoRoot: string; gitCommonDir: string; headSha: string } | null {
  try {
    const out = execFileSync(
      'git',
      ['--no-optional-locks', 'rev-parse', '--show-toplevel', '--git-common-dir', '--verify', 'HEAD^{commit}'],
      { cwd, env: getSanitizedGitEnv(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 3) return null;
    const repoRoot = path.resolve(lines[0] ?? '');
    const rawCommon = lines[1] ?? '';
    const gitCommonDir = path.isAbsolute(rawCommon) ? path.resolve(rawCommon) : path.resolve(cwd, rawCommon);
    const headSha = (lines[2] ?? '').trim().toLowerCase();
    if (!HEX_SHA_40_RE.test(headSha)) return null;
    return { repoRoot, gitCommonDir, headSha };
  } catch {
    return null;
  }
}

function hashRegularFileNoFollow(abs: string): string | null {
  const buf = readBoundedNoFollowBuffer(abs, MAX_DIRTY_FILE_BYTES);
  if (buf === null) return null;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectDirtyFileHashes(repoRoot: string): Record<string, string> | null {
  let rawStatus: Buffer;
  try {
    rawStatus = execFileSync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'],
      { cwd: repoRoot, env: getSanitizedGitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    return null;
  }
  const tokens = rawStatus.toString('utf8').split('\0');
  const dirtyPaths = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok.length < 4) continue;
    const xy = tok.slice(0, 2);
    const filePath = tok.slice(3).replace(/\\/g, '/');
    if (filePath.length > 0) dirtyPaths.add(filePath);
    if (xy.includes('R') || xy.includes('C')) {
      const oldPath = tokens[i + 1]?.replace(/\\/g, '/');
      if (xy.includes('R') && oldPath !== undefined && oldPath.length > 0) dirtyPaths.add(oldPath);
      i++;
    }
  }
  if (dirtyPaths.size > MAX_DIRTY_FILES) return null;
  const hashes: Record<string, string> = {};
  Object.setPrototypeOf(hashes, null);
  for (const relPath of Array.from(dirtyPaths).sort()) {
    const abs = path.resolve(repoRoot, relPath);
    const relCheck = path.relative(repoRoot, abs);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (st === undefined) {
      hashes[relPath] = '__DELETED__';
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DIRTY_FILE_BYTES) return null;
    if (!isRealPathContained(abs, repoRoot)) return null;
    const digest = hashRegularFileNoFollow(abs);
    if (digest === null) return null;
    hashes[relPath] = digest;
  }
  return hashes;
}

function compactLedgerAtomically(ledgerPath: string, line: string): boolean {
  try {
    const rawBuf = readBoundedNoFollowBuffer(ledgerPath, MAX_LEDGER_BYTES + 1024 * 1024);
    if (rawBuf === null) return false;
    const kept = rawBuf.toString('utf8').trim().split('\n').slice(-(KEEP_COMPACT_LINES - 1));
    kept.push(line.trim());
    const tmpPath = `${ledgerPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, `${kept.join('\n')}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, ledgerPath);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch { /* best-effort temp cleanup */ }
    }
    return true;
  } catch {
    return false;
  }
}

function appendReceiptAtomically(gitCommonDir: string, receipt: TestReceiptRecord): void {
  const infoDir = path.join(gitCommonDir, 'info');
  const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat !== undefined) {
    if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return;
  } else {
    fs.mkdirSync(infoDir, { recursive: true });
  }
  if (!isRealPathContained(infoDir, gitCommonDir)) return;
  const ledgerPath = path.join(infoDir, 'test-receipts.jsonl');
  const existingStat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
  if (existingStat !== undefined && (existingStat.isSymbolicLink() || !existingStat.isFile())) return;
  const line = `${JSON.stringify(receipt)}\n`;
  if (existingStat !== undefined && existingStat.size >= MAX_LEDGER_BYTES) {
    if (compactLedgerAtomically(ledgerPath, line)) return;
  }
  const fd = fs.openSync(ledgerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return;
    if (existingStat !== undefined && (fstat.dev !== existingStat.dev || fstat.ino !== existingStat.ino)) return;
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * [INTENT]: Best-effort zero-syscall-fast-path hook invoked from `process-telemetry.ts` on command completion.
 */
export function recordTestReceiptBestEffort(opts: {
  payload: ExecPayload;
  cwd: string;
  cmd: string;
  status: 'success' | 'error';
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
}): void {
  if (opts.status !== 'success' || opts.exitCode !== 0 || opts.timedOut || opts.payload.type !== 'command') return;
  if (process.env['AGENT_EXEC_DISABLE_TEST_RECEIPTS'] === '1') return;
  try {
    const logicalCmd = opts.payload.command.trim();
    const logicalArgs = opts.payload.args ?? [];
    if (logicalCmd.length === 0) return;
    const invocation = extractTestInvocation(logicalCmd, logicalArgs, opts.cwd);
    if (invocation === null) return;
    const gitMeta = resolveGitRepoMeta(opts.cwd);
    if (gitMeta === null) return;
    const testFiles = resolveConcreteTestFiles(opts.cwd, gitMeta.repoRoot, invocation.runner, invocation.rawTargets, invocation.isFullSuite);
    if (testFiles.length === 0) return;
    const dirtyHashes = collectDirtyFileHashes(gitMeta.repoRoot);
    if (dirtyHashes === null) return;
    appendReceiptAtomically(gitMeta.gitCommonDir, {
      v: 1,
      timestamp: new Date().toISOString(),
      runner: invocation.runner,
      headSha: gitMeta.headSha,
      testFiles,
      dirtyHashes,
      durationMs: opts.durationMs,
    });
  } catch {
    // Receipt recording is strictly best-effort and must never fail or pollute proxied command output.
  }
}
