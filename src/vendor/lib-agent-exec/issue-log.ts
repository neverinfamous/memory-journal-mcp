// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { redactPayloadForLog, redactTelemetryText, sanitizeLoggedIssuePayload } from './redaction.js';
import { resolveRepoTag, sanitizeCommandTag, sanitizeTagValue } from './telemetry-datadog.js';
import { normalizeTraceId } from './telemetry-otlp.js';

const THIS_FILENAME = fileURLToPath(import.meta.url);
const THIS_PARENT_DIR = path.resolve(path.dirname(THIS_FILENAME), '..');
const THIS_AGENTS_DIR = path.resolve(THIS_PARENT_DIR, '..');
const MAX_ISSUES_LOG_BYTES = 10 * 1024 * 1024;

function isTestOrSilentMode(): boolean {
  return (
    process.env['NODE_ENV'] === 'test' ||
    process.env['BUN_ENV'] === 'test' ||
    process.env['AGENT_EXEC_SILENT'] === '1'
  );
}

function resolveValidatedLogFilePath(rawEnvPath: string | undefined): string | null {
  const envLog = rawEnvPath?.trim();
  if (envLog === undefined || envLog.length === 0) return null;
  if (envLog.includes('\0') || hasUnsafeWin32PathSyntax(envLog)) return null;
  const parent = path.dirname(envLog);
  let pStat = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (pStat === undefined && path.basename(parent) === 'logs') {
    const grand = fs.lstatSync(path.dirname(parent), { throwIfNoEntry: false });
    if (grand !== undefined && !grand.isSymbolicLink() && grand.isDirectory()) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      pStat = fs.lstatSync(parent, { throwIfNoEntry: false });
    }
  }
  return pStat !== undefined && !pStat.isSymbolicLink() && pStat.isDirectory() ? envLog : null;
}

function resolveIssuesFilePath(): string | null {
  const envLog = process.env['AGENT_EXEC_ISSUES_LOG']?.trim();
  if (envLog !== undefined && envLog.length > 0) {
    return resolveValidatedLogFilePath(envLog);
  }
  const targetDir = path.basename(THIS_AGENTS_DIR) === '.agents' ? THIS_AGENTS_DIR : path.join(THIS_PARENT_DIR, 'logs');
  let dirStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (dirStat === undefined && path.basename(targetDir) === 'logs') {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    dirStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  }
  return dirStat !== undefined && !dirStat.isSymbolicLink() && dirStat.isDirectory()
    ? path.join(targetDir, 'agent-exec-issues.jsonl')
    : null;
}

function openAppendNoFollow(filePath: string): number {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  return fs.openSync(
    filePath,
    fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | noFollow,
    0o600,
  );
}

function rotateJsonlFile(filePath: string): void {
  const rotatedPath = `${filePath}.1`;
  const rotStat = fs.lstatSync(rotatedPath, { throwIfNoEntry: false });
  if (rotStat !== undefined && (rotStat.isSymbolicLink() || !rotStat.isFile())) return;
  try {
    fs.renameSync(filePath, rotatedPath);
  } catch (renameErr: unknown) {
    const rCode = renameErr !== null && typeof renameErr === 'object' && 'code' in renameErr ? renameErr.code : undefined;
    if (rCode !== 'EBUSY' && rCode !== 'EPERM' && rCode !== 'ENOENT') throw renameErr;
  }
}

/**
 * [INTENT]: Append a JSONL line with O_NOFOLLOW + 0o600 and close-before-rotate `.1` rollover on Windows/POSIX.
 */
function appendJsonlWithRotation(filePath: string, entry: string): void {
  const fileStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (fileStat !== undefined && (fileStat.isSymbolicLink() || !fileStat.isFile())) return;

  let fd = openAppendNoFollow(filePath);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || (fileStat !== undefined && (fst.dev !== fileStat.dev || fst.ino !== fileStat.ino))) return;
    if (fst.size > MAX_ISSUES_LOG_BYTES) {
      fs.closeSync(fd);
      fd = -1;
      rotateJsonlFile(filePath);
      const postRotStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (postRotStat !== undefined && (postRotStat.isSymbolicLink() || !postRotStat.isFile())) return;
      fd = openAppendNoFollow(filePath);
      const postFst = fs.fstatSync(fd);
      if (!postFst.isFile() || (postRotStat !== undefined && (postFst.dev !== postRotStat.dev || postFst.ino !== postRotStat.ino))) return;
    }
    fs.writeSync(fd, entry, undefined, 'utf8');
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

function getRecordString(obj: unknown, key: string): string | undefined {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const val: unknown = Reflect.get(obj, key);
  return typeof val === 'string' ? val : undefined;
}

function deriveIssueLabels(
  issueType: string,
  payload: unknown,
  extra?: Record<string, unknown>,
): { repo: string; command: string; target: string; agentExecStatus: string; healingType?: string; traceId?: string } {
  const rawCwd = typeof extra?.['cwd'] === 'string'
    ? extra['cwd']
    : getRecordString(payload, 'cwd');
  const rawRepo = typeof extra?.['repo'] === 'string' ? extra['repo'] : undefined;
  const repo = rawRepo !== undefined
    ? sanitizeTagValue(rawRepo, 'unknown')
    : resolveRepoTag(rawCwd ?? process.cwd());

  const rawType = getRecordString(payload, 'type') ?? 'unknown';
  const payloadCmd = getRecordString(payload, 'command');
  const rawCmd = typeof extra?.['command'] === 'string'
    ? extra['command']
    : (rawType === 'command' && payloadCmd !== undefined ? payloadCmd : rawType);
  const command = sanitizeCommandTag(rawCmd, 'unknown');

  const rawTarget = typeof extra?.['target'] === 'string'
    ? extra['target']
    : (getRecordString(payload, 'target') ?? 'windows');
  const target = sanitizeTagValue(rawTarget, 'windows');

  const rawStatus = typeof extra?.['agent_exec_status'] === 'string'
    ? extra['agent_exec_status']
    : (issueType === 'NORMALIZATION' || issueType === 'AUTONOMOUS_HEALING_TRIGGERED' ? 'healed' : 'error');
  const agentExecStatus = sanitizeTagValue(rawStatus, 'error');

  const rawHealingType = typeof extra?.['healing_type'] === 'string' && extra['healing_type'].trim().length > 0
    ? extra['healing_type']
    : (issueType === 'AUTONOMOUS_HEALING_TRIGGERED' || issueType === 'NORMALIZATION' ? issueType : undefined);
  const healingType = rawHealingType !== undefined ? sanitizeTagValue(rawHealingType, 'healed') : undefined;

  const traceId = normalizeTraceId(typeof extra?.['trace_id'] === 'string' ? extra['trace_id'] : undefined);
  return {
    repo,
    command,
    target,
    agentExecStatus,
    ...(healingType !== undefined ? { healingType } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}

/**
 * [INTENT]: Write a redacted, symlink-safe issue record to `agent-exec-issues.jsonl` with top-level Loki-indexable labels.
 */
export function recordAgentIssue(issueType: string, message: string, payload?: unknown, extra?: Record<string, unknown>): void {
  if (isTestOrSilentMode()) return;
  try {
    const issuesFilePath = resolveIssuesFilePath();
    if (issuesFilePath === null) return;
    const { safePayload, internalStallBypass } = sanitizeLoggedIssuePayload(payload, extra);
    const safeExtra = extra !== undefined ? redactPayloadForLog(extra) : undefined;
    const labels = deriveIssueLabels(issueType, payload, extra);
    const safeMessage = redactTelemetryText(message);
    const record: Record<string, unknown> = {
      ...(safeExtra !== null && typeof safeExtra === 'object' ? safeExtra : {}),
      timestamp: new Date().toISOString(),
      issueType,
      agent_exec_status: labels.agentExecStatus,
      ...(labels.healingType !== undefined ? { healing_type: labels.healingType } : {}),
      repo: labels.repo,
      command: labels.command,
      target: labels.target,
      ...(labels.traceId !== undefined ? { trace_id: labels.traceId } : {}),
      message: safeMessage,
      payload: safePayload,
    };
    if (labels.healingType === undefined) delete record['healing_type'];
    if (labels.traceId === undefined) delete record['trace_id'];
    if (internalStallBypass) record['internalStallBypass'] = true;
    else delete record['internalStallBypass'];
    appendJsonlWithRotation(issuesFilePath, JSON.stringify(record) + '\n');
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ELOOP') {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`⚠️ Issue log write failed: ${redactTelemetryText(msg)}`);
    }
  }
}

/**
 * [INTENT]: Append a redacted execution event record to `AGENT_EXEC_EVENTS_LOG` (opt-in JSONL stream for Alloy/Loki).
 */
export function appendExecutionEventLog(record: Record<string, unknown>): void {
  if (isTestOrSilentMode()) return;
  try {
    const eventsPath = resolveValidatedLogFilePath(process.env['AGENT_EXEC_EVENTS_LOG']);
    if (eventsPath === null) return;
    const safeRecord = redactPayloadForLog(record);
    appendJsonlWithRotation(eventsPath, JSON.stringify(safeRecord) + '\n');
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ELOOP') {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`⚠️ Event log write failed: ${redactTelemetryText(msg)}`);
    }
  }
}
