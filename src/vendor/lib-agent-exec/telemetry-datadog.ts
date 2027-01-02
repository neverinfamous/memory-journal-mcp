// @ts-nocheck
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile, safeLstatSync } from './path-safety.js';
import { redactTelemetryTail, redactTelemetryText } from './redaction.js';
import { isTimeoutReason, normalizeDurationMs, normalizeTraceId, resolveOtlpEndpoint, sendOtlpTelemetry } from './telemetry-otlp.js';
import type { ExecPayload } from './schema.js';

const THIS_FILENAME = fileURLToPath(import.meta.url);
const MAX_ENV_FILE_BYTES = 65_536;
const ddApiKeyCache = new Map<string, string | null>();
const warnedUnreadableEnvFiles = new Set<string>();
const warnedInvalidSites = new Set<string>();
const ENV_DD_API_KEY_RE = /^[ \t]*(?:export[ \t]+)?DD_API_KEY[ \t]*=[ \t]*(.*)$/;
const ALLOWED_DD_SITES: ReadonlySet<string> = new Set([
  'datadoghq.com',
  'datadoghq.eu',
  'us3.datadoghq.com',
  'us5.datadoghq.com',
  'ap1.datadoghq.com',
  'ap2.datadoghq.com',
  'uk1.datadoghq.com',
  'ddog-gov.com',
]);

function isNonSymlinkDir(dirPath: string): boolean {
  const st = safeLstatSync(dirPath);
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function findScriptRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (isNonSymlinkDir(path.join(current, '.agents'))) return current;
    if (safeLstatSync(path.join(current, '.git')) !== undefined) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function extractEnvVarFromText(rawContent: string): string | null {
  const clean = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
  for (const rawLine of clean.split(/\r?\n/)) {
    const m = ENV_DD_API_KEY_RE.exec(rawLine);
    if (m?.[1] === undefined) continue;
    let val = m[1].trim();
    if (val.length === 0) return null;
    if (val.startsWith('"') || val.startsWith("'")) {
      const closeIdx = val.indexOf(val[0] ?? '"', 1);
      val = closeIdx !== -1 ? val.slice(1, closeIdx) : val.slice(1);
    } else {
      const c = val.indexOf(' #');
      if (c !== -1) val = val.slice(0, c).trimEnd();
    }
    return val.length > 0 ? val : null;
  }
  return null;
}

/**
 * [INTENT]: Resolve Datadog API key solely from process env, explicit AGENT_EXEC_ENV_FILE, or install-root secrets.env.
 * [INVARIANT]: Never read secrets.env from untrusted `cwd` directories; read via O_NOFOLLOW with bounded size.
 */
export function resolveDatadogApiKey(): string | null {
  const directKey = process.env['DD_API_KEY']?.trim();
  if (directKey !== undefined && directKey.length > 0) return directKey;
  const envFile = process.env['AGENT_EXEC_ENV_FILE']?.trim() ?? '';
  const cached = ddApiKeyCache.get(envFile);
  if (cached !== undefined) return cached;
  let apiKey: string | null = null;
  let envPath: string | undefined = envFile.length > 0 ? envFile : undefined;
  if (envPath === undefined) {
    const scriptRoot = findScriptRoot(path.dirname(THIS_FILENAME));
    if (scriptRoot !== null) envPath = path.join(scriptRoot, 'secrets.env');
  }
  if (envPath !== undefined) {
    const raw = readSmallNoFollowFile(envPath, MAX_ENV_FILE_BYTES);
    if (raw !== null) {
      apiKey = extractEnvVarFromText(raw);
    } else if (envFile.length > 0 && !warnedUnreadableEnvFiles.has(envFile)) {
      if (warnedUnreadableEnvFiles.size >= 16) warnedUnreadableEnvFiles.clear();
      warnedUnreadableEnvFiles.add(envFile);
      console.error(`⚠️ Ignoring unreadable AGENT_EXEC_ENV_FILE (missing, symlink, or >64 KiB): ${redactTelemetryText(envFile)}`);
    }
  }
  if (ddApiKeyCache.size >= 64) ddApiKeyCache.clear();
  ddApiKeyCache.set(envFile, apiKey);
  return apiKey;
}

/**
 * [INTENT]: Resolve Datadog intake site from `DD_SITE`, pinned to official Datadog hostnames.
 */
export function resolveDatadogSite(): string {
  const raw = process.env['DD_SITE']?.trim().toLowerCase();
  if (raw === undefined || raw.length === 0) return 'datadoghq.com';
  if (ALLOWED_DD_SITES.has(raw)) return raw;
  if (!warnedInvalidSites.has(raw)) {
    if (warnedInvalidSites.size >= 16) warnedInvalidSites.clear();
    warnedInvalidSites.add(raw);
    console.error(`⚠️ Invalid DD_SITE '${redactTelemetryText(raw)}'; falling back to datadoghq.com`);
  }
  return 'datadoghq.com';
}

export interface TelemetryMetadata {
  durationMs?: number;
  target?: string;
  command?: string;
  healingType?: string;
  timedOut?: boolean;
  traceId?: string;
}

const MAX_TAG_VALUE_LENGTH = 64;
const CACHED_HOSTNAME = os.hostname();
const REPO_TAG_CACHE_MAX = 64;
const repoTagCache = new Map<string, string>();

/**
 * [INTENT]: Normalize arbitrary tag values (repo, command, target, healingType) into safe Datadog tag tokens.
 */
export function sanitizeTagValue(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (normalized.length === 0) return fallback;
  const truncated = normalized.length > MAX_TAG_VALUE_LENGTH
    ? normalized.slice(0, MAX_TAG_VALUE_LENGTH).replace(/_+$/, '')
    : normalized;
  return truncated.length === 0 ? fallback : truncated;
}

/**
 * [INTENT]: Redact and reduce raw command strings (including space-delimited flags without `/`) to a safe executable tag.
 */
export function sanitizeCommandTag(rawCommand: string, fallback: string): string {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) return sanitizeTagValue(fallback, fallback);
  const hasWhitespace = /\s/.test(trimmed);
  const candidate = !hasWhitespace || safeLstatSync(trimmed) !== undefined
    ? trimmed
    : (trimmed.split(/\s+/, 1)[0] ?? trimmed);
  const redacted = redactTelemetryText(candidate);
  return sanitizeTagValue(path.basename(redacted), fallback);
}

/**
 * [INTENT]: Resolve repository name by walking up at most 6 directories for `.git`, falling back to `path.basename(cwd)`.
 */
export function resolveRepoTag(cwd: string): string {
  if (hasUnsafeWin32PathSyntax(cwd)) return 'unknown';
  const resolved = path.resolve(cwd);
  const cacheKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const cached = repoTagCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let current = resolved;
  let result: string | undefined;
  for (let depth = 0; depth < 6; depth++) {
    if (safeLstatSync(path.join(current, '.git')) !== undefined) {
      result = sanitizeTagValue(path.basename(current), 'unknown');
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const finalTag = result ?? sanitizeTagValue(path.basename(resolved), 'unknown');
  if (repoTagCache.size >= REPO_TAG_CACHE_MAX) repoTagCache.clear();
  repoTagCache.set(cacheKey, finalTag);
  return finalTag;
}

function buildDatadogSeries(
  metricName: string,
  now: number,
  tags: string[],
  hostname: string,
  durationMs: number | undefined,
): unknown[] {
  const series: unknown[] = [
    { metric: metricName, type: 1, points: [{ timestamp: now, value: 1 }], tags, resources: [{ type: 'host', name: hostname }] },
  ];
  if (durationMs !== undefined) {
    series.push({
      metric: 'agent_exec.command.duration_ms',
      type: 3,
      points: [{ timestamp: now, value: durationMs }],
      tags,
      resources: [{ type: 'host', name: hostname }],
    });
  }
  return series;
}

function buildDatadogLogEntry(
  tags: string[],
  hostname: string,
  message: string,
  status: 'success' | 'error' | 'healed',
  exitCode: number | null,
  repo: string,
  command: string,
  target: string,
  durationMs: number | undefined,
  healingType: string | undefined,
  meta?: TelemetryMetadata,
): Record<string, unknown> {
  const logEntry: Record<string, unknown> = {
    ddsource: 'agent-exec',
    ddtags: [...tags, `exit_code:${String(exitCode)}`].join(','),
    hostname,
    message,
    service: 'lib-agent-exec',
    status: status === 'error' ? 'error' : 'info',
    agent_exec_status: status,
    exit_code: exitCode,
    repo,
    command,
    target,
  };
  if (durationMs !== undefined) logEntry['duration_ms'] = durationMs;
  if (healingType !== undefined) logEntry['healing_type'] = healingType;
  if (meta?.timedOut === true) logEntry['timed_out'] = true;
  const validTraceId = normalizeTraceId(meta?.traceId);
  if (validTraceId !== undefined) logEntry['trace_id'] = validTraceId;
  return logEntry;
}

export function buildTelemetryPayloads(
  payload: ExecPayload,
  cwd: string,
  metricName: string,
  status: 'success' | 'error' | 'healed',
  exitCode: number | null,
  stdoutSnippet: string,
  stderrSnippet: string,
  meta?: TelemetryMetadata,
): {
  series: unknown[];
  logs: unknown[];
  otlpEvent: {
    metricName: string;
    status: 'success' | 'error' | 'healed';
    exitCode: number | null;
    repo: string;
    command: string;
    target: string;
    hostname: string;
    durationMs?: number;
    healingType?: string;
    timedOut?: boolean;
    traceId?: string;
    message: string;
  };
} {
  const hostname = CACHED_HOSTNAME;
  const now = Math.floor(Date.now() / 1000);
  const repo = resolveRepoTag(cwd);
  const rawCmd = meta?.command !== undefined && meta.command.length > 0
    ? meta.command
    : (payload.type === 'command' ? payload.command : payload.type);
  const command = sanitizeCommandTag(rawCmd, payload.type);
  const target = sanitizeTagValue(meta?.target ?? payload.target ?? 'windows', 'windows');
  const healingType = meta?.healingType !== undefined
    ? sanitizeTagValue(meta.healingType, 'healed')
    : undefined;
  const durationMs = normalizeDurationMs(meta?.durationMs);
  const validOtlpTraceId = normalizeTraceId(meta?.traceId, true);

  const tags = [`status:${status}`, `repo:${repo}`, `command:${command}`, `target:${target}`];
  if (healingType !== undefined) tags.push(`healing_type:${healingType}`);
  if (meta?.timedOut === true) tags.push('timed_out:true');

  const series = buildDatadogSeries(metricName, now, tags, hostname, durationMs);
  const boundedStdout = redactTelemetryTail(stdoutSnippet, 900);
  const boundedStderr = redactTelemetryTail(stderrSnippet, 900);
  const message = redactTelemetryText(
    `Command executed: ${payload.type === 'command' ? payload.command : payload.type}\nStatus: ${status}\nExit Code: ${String(exitCode)}\n\nSTDOUT:\n${boundedStdout}\n\nSTDERR:\n${boundedStderr}`,
  );
  const logEntry = buildDatadogLogEntry(tags, hostname, message, status, exitCode, repo, command, target, durationMs, healingType, meta);

  return {
    series,
    logs: [logEntry],
    otlpEvent: {
      metricName,
      status,
      exitCode,
      repo,
      command,
      target,
      hostname,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(healingType !== undefined ? { healingType } : {}),
      ...(meta?.timedOut === true ? { timedOut: true } : {}),
      ...(validOtlpTraceId !== undefined ? { traceId: validOtlpTraceId } : {}),
      message,
    },
  };
}

const pendingTelemetryPromises = new Set<Promise<void>>();

export function trackTelemetryPromise(p: Promise<void>): void {
  pendingTelemetryPromises.add(p);
  p.finally(() => {
    pendingTelemetryPromises.delete(p);
  }).catch(() => undefined);
}

export function hasPendingTelemetry(): boolean {
  return pendingTelemetryPromises.size > 0;
}

export async function flushPendingTelemetry(): Promise<void> {
  if (pendingTelemetryPromises.size === 0) return;
  await Promise.allSettled([...pendingTelemetryPromises]);
}

/**
 * [INTENT]: Parse `AGENT_EXEC_TELEMETRY_TIMEOUT_MS` strictly and clamp to `[100, 5000]` ms (default `1500`).
 */
export function resolveTelemetryTimeoutMs(): number {
  const rawTimeout = process.env['AGENT_EXEC_TELEMETRY_TIMEOUT_MS'];
  const defaultTimeoutMs = 1500;
  const parsedTimeout = rawTimeout !== undefined && /^[1-9]\d*$/.test(rawTimeout) ? Number(rawTimeout) : defaultTimeoutMs;
  return Math.min(Math.max(parsedTimeout, 100), 5000);
}

// [SIDE-EFFECT]: Honors test/silent/disable opt-outs, clamps timeout to 100-5000ms, dispatches Datadog+OTLP, and silences success timeouts unless debug is set.
export async function sendDatadogTelemetry(
  payload: ExecPayload,
  cwd: string,
  metricName: string,
  status: 'success' | 'error' | 'healed',
  exitCode: number | null,
  stdoutSnippet: string,
  stderrSnippet: string,
  meta?: TelemetryMetadata,
): Promise<void> {
  if (
    process.env['NODE_ENV'] === 'test' ||
    process.env['BUN_ENV'] === 'test' ||
    process.env['AGENT_EXEC_SILENT'] === '1' ||
    process.env['AGENT_EXEC_DISABLE_TELEMETRY'] === '1'
  ) return;
  try {
    const apiKey = resolveDatadogApiKey();
    const otlpEndpoint = resolveOtlpEndpoint();
    if (apiKey === null && otlpEndpoint === null) return;
    const telemetryTimeoutMs = resolveTelemetryTimeoutMs();
    const { series, logs, otlpEvent } = buildTelemetryPayloads(
      payload,
      cwd,
      metricName,
      status,
      exitCode,
      stdoutSnippet,
      stderrSnippet,
      meta,
    );
    const dispatches: Promise<void>[] = [];
    if (apiKey !== null) {
      const site = resolveDatadogSite();
      const headers = { 'Content-Type': 'application/json', 'DD-API-KEY': apiKey };
      const postJson = async (url: string, bodyObj: unknown): Promise<void> => {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), redirect: 'error', signal: AbortSignal.timeout(telemetryTimeoutMs) });
        await res.body?.cancel().then(() => undefined, () => undefined);
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      };
      dispatches.push(
        postJson(`https://api.${site}/api/v2/series`, { series }),
        postJson(`https://http-intake.logs.${site}/api/v2/logs`, logs),
      );
    }
    if (otlpEndpoint !== null) {
      dispatches.push(sendOtlpTelemetry(otlpEvent, telemetryTimeoutMs));
    }
    const debugTelemetry = process.env['AGENT_EXEC_TELEMETRY_DEBUG'] === '1';
    for (const r of await Promise.allSettled(dispatches)) {
      if (r.status === 'rejected') {
        if (status === 'success' && !debugTelemetry && isTimeoutReason(r.reason)) continue;
        const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
        console.error(`⚠️ Telemetry request warning: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`⚠️ Telemetry dispatch warning: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
  }
}
