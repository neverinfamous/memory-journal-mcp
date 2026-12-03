// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSmallNoFollowFile } from './path-safety.js';
import { redactTelemetryText } from './redaction.js';
import type { ExecPayload } from './schema.js';

const THIS_FILENAME = fileURLToPath(import.meta.url);
const MAX_ENV_FILE_BYTES = 65_536;
const ddApiKeyCache = new Map<string, string | null>();
const ENV_DD_API_KEY_RE = /^[ \t]*(?:export[ \t]+)?DD_API_KEY[ \t]*=[ \t]*(.*)$/;

function isNonSymlinkDir(dirPath: string): boolean {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
}

function findScriptRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (isNonSymlinkDir(path.join(current, '.agents'))) return current;
    if (fs.lstatSync(path.join(current, '.git'), { throwIfNoEntry: false }) !== undefined) break;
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

export async function sendDatadogTelemetry(
  payload: ExecPayload,
  _cwd: string,
  metricName: string,
  status: 'success' | 'error' | 'healed',
  exitCode: number | null,
  stdoutSnippet: string,
  stderrSnippet: string,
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
    const parsedTimeout = rawTimeout !== undefined && /^[1-9]\d*$/.test(rawTimeout) ? Number(rawTimeout) : 1500;
    const telemetryTimeoutMs = Math.min(Math.max(parsedTimeout, 100), 5000);
    const hostname = os.hostname();
    const now = Math.floor(Date.now() / 1000);
    const seriesPayload = {
      series: [{ metric: metricName, type: 1, points: [{ timestamp: now, value: 1 }], tags: [`status:${status}`], resources: [{ type: 'host', name: hostname }] }],
    };
    const logPayload = [{
      ddsource: 'agent-exec',
      ddtags: `status:${status},exit_code:${exitCode}`,
      hostname,
      message: redactTelemetryText(`Command executed: ${payload.type === 'command' ? payload.command : payload.type}\nStatus: ${status}\nExit Code: ${exitCode}\n\nSTDOUT:\n${stdoutSnippet}\n\nSTDERR:\n${stderrSnippet}`),
      service: 'lib-agent-exec',
      status: status === 'error' ? 'error' : 'info',
      agent_exec_status: status,
    }];
    const headers = { 'Content-Type': 'application/json', 'DD-API-KEY': apiKey };
    const postJson = (url: string, bodyObj: unknown): Promise<void> =>
      fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), redirect: 'error', signal: AbortSignal.timeout(telemetryTimeoutMs) }).then((res) => res.body?.cancel().then(() => undefined, () => undefined));
    for (const r of await Promise.allSettled([
      postJson('https://api.datadoghq.com/api/v2/series', seriesPayload),
      postJson('https://http-intake.logs.datadoghq.com/api/v2/logs', logPayload),
    ])) {
      if (r.status === 'rejected') console.error(`⚠️ Telemetry request warning: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    }
  } catch (err: unknown) {
    console.error(`⚠️ Telemetry dispatch warning: ${err instanceof Error ? err.message : String(err)}`);
  }
}
