// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from './path-safety.js';
import { redactTelemetryText } from './redaction.js';
import type { ExecPayload } from './schema.js';

const THIS_FILENAME = fileURLToPath(import.meta.url);
const MAX_ENV_FILE_BYTES = 65_536;
const ddApiKeyCache = new Map<string, string | null>();
const ENV_DD_API_KEY_RE = /^[ \t]*(?:export[ \t]+)?DD_API_KEY[ \t]*=[ \t]*(.*)$/;

function safeLstat(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function isNonSymlinkDir(dirPath: string): boolean {
  const st = safeLstat(dirPath);
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function findScriptRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (isNonSymlinkDir(path.join(current, '.agents'))) return current;
    if (safeLstat(path.join(current, '.git')) !== undefined) break;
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
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    else {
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
    if (raw !== null) apiKey = extractEnvVarFromText(raw);
  }
  if (ddApiKeyCache.size >= 64) ddApiKeyCache.clear();
  ddApiKeyCache.set(envFile, apiKey);
  return apiKey;
}

export interface TelemetryMetadata {
  durationMs?: number;
  target?: string;
  command?: string;
  healingType?: string;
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
  return normalized.length > MAX_TAG_VALUE_LENGTH
    ? normalized.slice(0, MAX_TAG_VALUE_LENGTH)
    : normalized;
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
    if (safeLstat(path.join(current, '.git')) !== undefined) {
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

function buildTelemetryPayloads(
  payload: ExecPayload,
  cwd: string,
  metricName: string,
  status: 'success' | 'error' | 'healed',
  exitCode: number | null,
  stdoutSnippet: string,
  stderrSnippet: string,
  meta?: TelemetryMetadata,
): { series: unknown[]; logs: unknown[] } {
  const hostname = CACHED_HOSTNAME;
  const now = Math.floor(Date.now() / 1000);
  const repo = resolveRepoTag(cwd);
  const rawCmd = meta?.command !== undefined && meta.command.length > 0
    ? path.basename(meta.command)
    : (payload.type === 'command' ? path.basename(payload.command) : payload.type);
  const command = sanitizeTagValue(rawCmd, payload.type);
  const target = sanitizeTagValue(meta?.target ?? payload.target ?? 'windows', 'windows');
  const healingType = meta?.healingType !== undefined
    ? sanitizeTagValue(meta.healingType, 'healed')
    : undefined;
  const durationMs =
    typeof meta?.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs >= 0
      ? Math.round(meta.durationMs)
      : undefined;

  const tags = [`status:${status}`, `repo:${repo}`, `command:${command}`, `target:${target}`];
  if (healingType !== undefined) tags.push(`healing_type:${healingType}`);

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

  const logEntry: Record<string, unknown> = {
    ddsource: 'agent-exec',
    ddtags: [...tags, `exit_code:${String(exitCode)}`].join(','),
    hostname,
    message: redactTelemetryText(`Command executed: ${payload.type === 'command' ? payload.command : payload.type}\nStatus: ${status}\nExit Code: ${String(exitCode)}\n\nSTDOUT:\n${stdoutSnippet}\n\nSTDERR:\n${stderrSnippet}`),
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

  return { series, logs: [logEntry] };
}

const pendingTelemetryPromises = new Set<Promise<void>>();

export function trackTelemetryPromise(p: Promise<void>): void {
  pendingTelemetryPromises.add(p);
  void p.finally(() => {
    pendingTelemetryPromises.delete(p);
  });
}

export async function flushPendingTelemetry(): Promise<void> {
  if (pendingTelemetryPromises.size === 0) return;
  await Promise.allSettled([...pendingTelemetryPromises]);
}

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
    if (apiKey === null) return;
    const rawTimeout = process.env['AGENT_EXEC_TELEMETRY_TIMEOUT_MS'];
    const defaultTimeoutMs = status === 'success' ? 500 : 1500;
    const parsedTimeout = rawTimeout !== undefined && /^[1-9]\d*$/.test(rawTimeout) ? Number(rawTimeout) : defaultTimeoutMs;
    const telemetryTimeoutMs = Math.min(Math.max(parsedTimeout, 100), 5000);
    const { series, logs } = buildTelemetryPayloads(
      payload,
      cwd,
      metricName,
      status,
      exitCode,
      stdoutSnippet,
      stderrSnippet,
      meta,
    );
    const headers = { 'Content-Type': 'application/json', 'DD-API-KEY': apiKey };
    const postJson = async (url: string, bodyObj: unknown): Promise<void> => {
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), redirect: 'error', signal: AbortSignal.timeout(telemetryTimeoutMs) });
      await res.body?.cancel().then(() => undefined, () => undefined);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
    };
    for (const r of await Promise.allSettled([
      postJson('https://api.datadoghq.com/api/v2/series', { series }),
      postJson('https://http-intake.logs.datadoghq.com/api/v2/logs', logs),
    ])) {
      if (r.status === 'rejected') console.error(`⚠️ Telemetry request warning: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    }
  } catch (err: unknown) {
    console.error(`⚠️ Telemetry dispatch warning: ${err instanceof Error ? err.message : String(err)}`);
  }
}
