// @ts-nocheck
import crypto from 'node:crypto';
import { redactTelemetryText } from './redaction.js';
import { resolvePinnedWebhookTargetDetailed, sendPinnedWebhookRequest, validateWebhookUrl } from './webhook-client.js';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'host.docker.internal',
]);
const DURATION_BOUNDS_MS: readonly number[] = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function hasUnsafeHeaderValueChars(val: string): boolean {
  for (let i = 0; i < val.length; i++) {
    const code = val.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i;
const VALID_TRACE_ID_32_RE = /^[0-9a-f]{32}$/i;
const VALID_TRACE_ID_ANY_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const ALL_ZERO_TRACE_ID_RE = /^0+$/;

/**
 * [INTENT]: Normalize and validate a trace ID (16-hex or 32-hex lowercase; strict 32-hex for OTLP ProtoJSON).
 */
export function normalizeTraceId(raw: string | undefined, require32Hex = false): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || ALL_ZERO_TRACE_ID_RE.test(trimmed)) return undefined;
  const pattern = require32Hex ? VALID_TRACE_ID_32_RE : VALID_TRACE_ID_ANY_RE;
  return pattern.test(trimmed) ? trimmed.toLowerCase() : undefined;
}
const MAX_OTLP_HEADERS = 16;
const ENDPOINT_CACHE_MAX = 16;
const endpointCache = new Map<string, { endpoint: string; isLoopback: boolean } | null>();
const warnedInvalidEndpoints = new Set<string>();

export interface OtlpTelemetryEvent {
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
}

interface OtlpKeyValue {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean };
}

function kvStr(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: value } };
}

/**
 * [INTENT]: Generate a 128-bit W3C trace ID, honoring valid `TRACEPARENT` env context when present.
 */
export function generateTraceId(): string {
  const tp = process.env['TRACEPARENT']?.trim();
  if (tp !== undefined) {
    const m = TRACEPARENT_RE.exec(tp);
    const tid = m?.[1]?.toLowerCase();
    if (tid !== undefined && tid !== '00000000000000000000000000000000') {
      return tid;
    }
  }
  return crypto.randomBytes(16).toString('hex');
}

function warnInvalidEndpointOnce(raw: string, reason: string): void {
  if (warnedInvalidEndpoints.has(raw)) return;
  if (warnedInvalidEndpoints.size >= 16) warnedInvalidEndpoints.clear();
  warnedInvalidEndpoints.add(raw);
  console.error(`⚠️ Ignoring invalid OTLP endpoint (${reason}): ${redactTelemetryText(raw)}`);
}

function normalizeOtlpBaseUrl(href: string): string {
  return href.replace(/\/+$/, '').replace(/\/v1\/(?:metrics|logs|traces)$/i, '');
}

/**
 * [INTENT]: Validate and normalize `OTEL_EXPORTER_OTLP_ENDPOINT` (or `AGENT_EXEC_OTLP_ENDPOINT`).
 * [INVARIANT]: Allow `http:` only for loopback/`host.docker.internal`; require `https:` otherwise, and non-loopback `https:` endpoints must also pass `validateWebhookUrl` (blocking private, metadata, and unsafe hosts); reject URL credentials.
 */
function resolveOtlpEndpointInfo(): { endpoint: string; isLoopback: boolean } | null {
  const primary = process.env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim() ?? '';
  const raw = primary.length > 0 ? primary : (process.env['AGENT_EXEC_OTLP_ENDPOINT']?.trim() ?? '');
  if (raw.length === 0) return null;
  const cached = endpointCache.get(raw);
  if (cached !== undefined) return cached;

  let normalized: { endpoint: string; isLoopback: boolean } | null = null;
  try {
    const parsed = new URL(raw);
    parsed.search = '';
    parsed.hash = '';
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (parsed.username !== '' || parsed.password !== '') {
      warnInvalidEndpointOnce(raw, 'credentials not allowed in URL');
    } else if (parsed.protocol === 'https:') {
      if (isLoopback || validateWebhookUrl(parsed.href) !== null) {
        normalized = { endpoint: normalizeOtlpBaseUrl(parsed.href), isLoopback };
      } else {
        warnInvalidEndpointOnce(raw, 'unsafe or private OTLP host');
      }
    } else if (parsed.protocol === 'http:' && isLoopback) {
      normalized = { endpoint: normalizeOtlpBaseUrl(parsed.href), isLoopback: true };
    } else {
      warnInvalidEndpointOnce(raw, 'http requires loopback or host.docker.internal');
    }
  } catch {
    warnInvalidEndpointOnce(raw, 'malformed URL');
  }

  if (endpointCache.size >= ENDPOINT_CACHE_MAX) endpointCache.clear();
  endpointCache.set(raw, normalized);
  return normalized;
}

export function resolveOtlpEndpoint(): string | null {
  return resolveOtlpEndpointInfo()?.endpoint ?? null;
}

/**
 * [INTENT]: Parse `OTEL_EXPORTER_OTLP_HEADERS` (`k=v,k2=v2`), capping at 16 headers and never echoing values.
 */
export function parseOtlpHeaders(rawHeaders: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  Object.setPrototypeOf(out, null);
  if (rawHeaders === undefined || rawHeaders.trim().length === 0) return out;
  let count = 0;
  for (const part of rawHeaders.split(',')) {
    if (count >= MAX_OTLP_HEADERS) break;
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!HEADER_NAME_RE.test(name) || val.length === 0 || hasUnsafeHeaderValueChars(val)) continue;
    if (name === '__proto__' || name === 'constructor' || name === 'prototype' || Object.hasOwn(Object.prototype, name)) continue;
    if (name.toLowerCase() === 'content-type') continue;
    out[name] = val;
    count += 1;
  }
  return out;
}

function buildDurationBuckets(durationMs: number): string[] {
  const counts = new Array<string>(DURATION_BOUNDS_MS.length + 1).fill('0');
  let placed = false;
  for (let i = 0; i < DURATION_BOUNDS_MS.length; i++) {
    const bound = DURATION_BOUNDS_MS[i];
    if (bound !== undefined && durationMs <= bound) {
      counts[i] = '1';
      placed = true;
      break;
    }
  }
  if (!placed) counts[DURATION_BOUNDS_MS.length] = '1';
  return counts;
}

/**
 * [INTENT]: Normalize duration to a non-negative safe integer (prevents OTLP ProtoJSON int64 scientific notation).
 */
export function normalizeDurationMs(durationMs: number | undefined): number | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs > Number.MAX_SAFE_INTEGER) return undefined;
  const rounded = Math.round(durationMs);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

function buildOtlpMetricsPayload(event: OtlpTelemetryEvent, timeNano: string): unknown {
  const safeDurationMs = normalizeDurationMs(event.durationMs);
  const baseAttrs: OtlpKeyValue[] = [
    kvStr('repo', event.repo),
    kvStr('command', event.command),
    kvStr('target', event.target),
  ];
  const metrics: unknown[] = [];
  if (event.metricName === 'agent_exec.healing.count') {
    const attrs = [...baseAttrs];
    if (event.healingType !== undefined) attrs.push(kvStr('healing_type', event.healingType));
    metrics.push({
      name: 'agent_exec.healing',
      unit: '',
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [{ attributes: attrs, startTimeUnixNano: timeNano, timeUnixNano: timeNano, asInt: '1' }],
      },
    });
  } else {
    const cmdAttrs = [kvStr('status', event.status), ...baseAttrs];
    if (event.timedOut === true) cmdAttrs.push(kvStr('timed_out', 'true'));
    metrics.push({
      name: 'agent_exec.command',
      unit: '',
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [{ attributes: cmdAttrs, startTimeUnixNano: timeNano, timeUnixNano: timeNano, asInt: '1' }],
      },
    });
  }

  if (safeDurationMs !== undefined) {
    const durAttrs = [kvStr('status', event.status), ...baseAttrs];
    if (event.timedOut === true) durAttrs.push(kvStr('timed_out', 'true'));
    metrics.push({
      name: 'agent_exec.command.duration_ms',
      // [INVARIANT]: Keep unit empty so otelcol.exporter.prometheus does not append _milliseconds to duration_ms.
      unit: '',
      histogram: {
        aggregationTemporality: 1,
        dataPoints: [
          {
            attributes: durAttrs,
            startTimeUnixNano: timeNano,
            timeUnixNano: timeNano,
            count: '1',
            sum: safeDurationMs,
            bucketCounts: buildDurationBuckets(safeDurationMs),
            explicitBounds: [...DURATION_BOUNDS_MS],
          },
        ],
      },
    });
  }

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [kvStr('service.name', 'lib-agent-exec'), kvStr('host.name', event.hostname)],
        },
        scopeMetrics: [{ scope: { name: 'lib-agent-exec' }, metrics }],
      },
    ],
  };
}

function buildOtlpLogsPayload(event: OtlpTelemetryEvent, timeNano: string): unknown {
  const attrs: OtlpKeyValue[] = [
    kvStr('repo', event.repo),
    kvStr('command', event.command),
    kvStr('target', event.target),
    kvStr('agent_exec_status', event.status),
  ];
  const safeDurationMs = normalizeDurationMs(event.durationMs);
  if (event.exitCode !== null && Number.isSafeInteger(event.exitCode)) {
    attrs.push({ key: 'exit_code', value: { intValue: String(event.exitCode) } });
  }
  if (safeDurationMs !== undefined) {
    attrs.push({ key: 'duration_ms', value: { intValue: String(safeDurationMs) } });
  }
  if (event.healingType !== undefined) attrs.push(kvStr('healing_type', event.healingType));
  if (event.timedOut === true) attrs.push({ key: 'timed_out', value: { boolValue: true } });

  const validTraceId = normalizeTraceId(event.traceId, true);
  const isError = event.status === 'error';
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [kvStr('service.name', 'lib-agent-exec'), kvStr('host.name', event.hostname)],
        },
        scopeLogs: [
          {
            scope: { name: 'lib-agent-exec' },
            logRecords: [
              {
                timeUnixNano: timeNano,
                observedTimeUnixNano: timeNano,
                severityNumber: isError ? 17 : 9,
                severityText: isError ? 'ERROR' : 'INFO',
                body: { stringValue: redactTelemetryText(event.message) },
                attributes: attrs,
                ...(validTraceId !== undefined ? { traceId: validTraceId } : {}),
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface OtlpTransportOverrides {
  resolvePinnedTarget?: typeof resolvePinnedWebhookTargetDetailed;
  sendPinnedRequest?: typeof sendPinnedWebhookRequest;
}

/**
 * [INTENT]: Structurally detect timeout/abort rejections across realms (e.g. `DOMException`).
 */
export function isTimeoutReason(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null || !('name' in reason)) return false;
  return reason.name === 'TimeoutError' || reason.name === 'AbortError';
}

/**
 * [INTENT]: Dispatch OTLP/JSON metrics and logs to configured collector endpoint with bounded timeout and redacted errors.
 */
export async function sendOtlpTelemetry(
  event: OtlpTelemetryEvent,
  timeoutMs: number,
  transport?: OtlpTransportOverrides,
): Promise<void> {
  const info = resolveOtlpEndpointInfo();
  if (info === null) return;
  const clampedTimeoutMs = Math.min(Math.max(Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : 1500, 100), 5000);
  const { endpoint, isLoopback } = info;
  const timeNano = (BigInt(Date.now()) * 1_000_000n).toString();
  const customHeaders = parseOtlpHeaders(process.env['OTEL_EXPORTER_OTLP_HEADERS']);
  const headers: Record<string, string> = { ...customHeaders, 'Content-Type': 'application/json' };
  const debugTelemetry = process.env['AGENT_EXEC_TELEMETRY_DEBUG'] === '1';
  const resolvePinnedTarget = transport?.resolvePinnedTarget ?? resolvePinnedWebhookTargetDetailed;
  const sendPinnedRequest = transport?.sendPinnedRequest ?? sendPinnedWebhookRequest;
  const dnsStartMs = Date.now();
  // [BOUNDARY]: Non-loopback OTLP endpoints use DNS-pinned transport to prevent DNS-rebinding SSRF and deduct DNS lookup latency from clampedTimeoutMs (100-5000ms clamp, 1500ms default, 100ms post-DNS floor).
  const resolvedTarget = isLoopback ? null : await resolvePinnedTarget(endpoint, clampedTimeoutMs);
  if (!isLoopback && resolvedTarget?.target === null) {
    if (resolvedTarget.reason === 'dns_timeout') {
      if (event.status === 'success' && !debugTelemetry) return;
      console.error(`⚠️ OTLP telemetry warning: ${redactTelemetryText('OTLP DNS lookup timed out')}`);
      return;
    }
    const reasonMsg = resolvedTarget.reason === 'dns_error'
      ? 'OTLP DNS lookup failed'
      : 'OTLP target rejected by SSRF guard';
    console.error(`⚠️ OTLP telemetry warning: ${redactTelemetryText(reasonMsg)}`);
    return;
  }
  const pinnedBase = resolvedTarget?.target ?? null;
  const remainingTimeoutMs = Math.max(100, clampedTimeoutMs - (Date.now() - dnsStartMs));

  const postOtlp = async (suffix: string, bodyObj: unknown): Promise<void> => {
    const targetUrl = `${endpoint}${suffix}`;
    const serialized = JSON.stringify(bodyObj);
    if (isLoopback) {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: serialized,
        redirect: 'error',
        signal: AbortSignal.timeout(clampedTimeoutMs),
      });
      await res.body?.cancel().then(() => undefined, () => undefined);
      if (!res.ok) throw new Error(`OTLP HTTP ${String(res.status)}`);
      return;
    }
    if (pinnedBase === null) throw new Error('OTLP target rejected by SSRF guard');
    const url = new URL(targetUrl);
    const pinnedTarget = { ...pinnedBase, url };
    const res = await sendPinnedRequest(pinnedTarget, {
      method: 'POST',
      headers,
      body: serialized,
      timeoutMs: remainingTimeoutMs,
    });
    if (!res.ok) throw new Error(`OTLP HTTP ${String(res.status)}`);
  };

  for (const r of await Promise.allSettled([
    postOtlp('/v1/metrics', buildOtlpMetricsPayload(event, timeNano)),
    postOtlp('/v1/logs', buildOtlpLogsPayload(event, timeNano)),
  ])) {
    if (r.status === 'rejected') {
      const isTimeout = isTimeoutReason(r.reason);
      if (event.status === 'success' && !debugTelemetry && isTimeout) continue;
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
      console.error(`⚠️ OTLP telemetry warning: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
    }
  }
}
