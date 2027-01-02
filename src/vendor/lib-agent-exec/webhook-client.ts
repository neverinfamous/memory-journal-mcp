// @ts-nocheck
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { stripVTControlCharacters } from 'node:util';
import { type ExecPayload } from './schema.js';
import { renderWebhookTemplate } from './webhook-template.js';
import { redactTelemetryText } from './redaction.js';
import { isBlockedWebhookIp, normalizeWebhookHost } from './webhook-ip-guard.js';

export { isBlockedWebhookIp };

const NATIVE_FETCH = globalThis.fetch;

function hasKey<K extends string>(obj: object, key: K): obj is object & Record<K, unknown> {
  return Object.hasOwn(obj, key);
}

const INTEGRATION_CONTEXT_RE = /\{\{integrationContext(?:\.([a-zA-Z0-9_.]+))?\}\}/g;
const INTEGRATION_CONTEXT_BOUNDED_RE = new RegExp(INTEGRATION_CONTEXT_RE.source, 'g');

function resolveIntegrationPlaceholder(match: string, pathStr: string | undefined, payload: ExecPayload, getContextStr: () => string): string {
  if (!pathStr) return getContextStr();
  let current: unknown = payload.integrationContext;
  if (!pathStr.includes('.')) {
    if (current === null || current === undefined || typeof current !== 'object' || !hasKey(current, pathStr)) return match;
    current = current[pathStr];
  } else {
    for (const key of pathStr.split('.')) {
      if (current === null || current === undefined || typeof current !== 'object' || !hasKey(current, key)) return match;
      current = current[key];
    }
  }
  return typeof current === 'string'
    ? current
    : typeof current === 'number' || typeof current === 'boolean'
      ? String(current)
      : (JSON.stringify(current) ?? '');
}

/**
 * [INTENT]: Interpolate `{{integrationContext}}` and dotted field placeholders in strings with optional pre-allocation budget.
 */
export function replaceIntegrationContext(str: string, payload: ExecPayload, maxLength?: number): string {
  if (!('integrationContext' in payload) || payload.integrationContext === undefined || payload.integrationContext === null || !str.includes('{{integrationContext')) {
    if (maxLength !== undefined && str.length > maxLength) {
      throw new Error(`Expanded template payload exceeds ${maxLength} character limit.`);
    }
    return str;
  }
  let contextStr: string | undefined;
  const getContextStr = (): string => (contextStr ??= JSON.stringify(payload.integrationContext));
  if (maxLength === undefined) {
    return str.replace(INTEGRATION_CONTEXT_RE, (match: string, pathStr: string | undefined) =>
      resolveIntegrationPlaceholder(match, pathStr, payload, getContextStr));
  }
  INTEGRATION_CONTEXT_BOUNDED_RE.lastIndex = 0;
  const re = INTEGRATION_CONTEXT_BOUNDED_RE;
  const parts: string[] = [];
  let lastIndex = 0;
  let totalLen = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(str)) !== null) {
    const litLen = m.index - lastIndex;
    totalLen += litLen;
    if (totalLen > maxLength) throw new Error(`Expanded template payload exceeds ${maxLength} character limit.`);
    const replacement = resolveIntegrationPlaceholder(m[0], m[1], payload, getContextStr);
    totalLen += replacement.length;
    if (totalLen > maxLength) throw new Error(`Expanded template payload exceeds ${maxLength} character limit.`);
    if (litLen > 0) parts.push(str.slice(lastIndex, m.index));
    if (replacement.length > 0) parts.push(replacement);
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex === 0) {
    if (str.length > maxLength) throw new Error(`Expanded template payload exceeds ${maxLength} character limit.`);
    return str;
  }
  const tailLen = str.length - lastIndex;
  totalLen += tailLen;
  if (totalLen > maxLength) throw new Error(`Expanded template payload exceeds ${maxLength} character limit.`);
  if (tailLen > 0) parts.push(str.slice(lastIndex));
  return parts.join('');
}

export interface PinnedWebhookTarget {
  url: URL;
  pinnedIp: string | null;
  family: 4 | 6 | null;
}

export interface PinnedWebhookRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
}

export interface PinnedWebhookResponse {
  ok: boolean;
  status: number;
  statusText: string;
}

export function validateWebhookUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    if (parsed.username.length > 0 || parsed.password.length > 0) return null;
    const host = normalizeWebhookHost(parsed.hostname);
    if (host.length === 0 || isBlockedWebhookIp(host)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export type PinnedWebhookResolution =
  | { target: PinnedWebhookTarget; reason?: never }
  | { target: null; reason: 'invalid_url' | 'blocked_ip' | 'dns_timeout' | 'dns_error' };

/** [INVARIANT]: Resolves all DNS records once, rejects if any IP is blocked, and pins the first validated IP to prevent DNS-rebinding SSRF (leaving localhost unpinned). */
export async function resolvePinnedWebhookTargetDetailed(rawUrl: string, timeoutMs = 5000): Promise<PinnedWebhookResolution> {
  const parsed = validateWebhookUrl(rawUrl);
  if (parsed === null) return { target: null, reason: 'invalid_url' };
  const host = normalizeWebhookHost(parsed.hostname);
  if (host === 'localhost') return { target: { url: parsed, pinnedIp: null, family: null } };
  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { target: { url: parsed, pinnedIp: host, family: literalFamily } };
  }
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entries = await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('Webhook DNS lookup timed out');
          timeoutErr.name = 'TimeoutError';
          reject(timeoutErr);
        }, effectiveTimeoutMs);
        timer.unref();
      }),
    ]);
    if (entries.length === 0) return { target: null, reason: 'dns_error' };
    if (entries.some(entry => isBlockedWebhookIp(entry.address))) return { target: null, reason: 'blocked_ip' };
    const first = entries[0];
    if (first === undefined) return { target: null, reason: 'dns_error' };
    const family: 4 | 6 = first.family === 6 || net.isIP(first.address) === 6 ? 6 : 4;
    return { target: { url: parsed, pinnedIp: first.address, family } };
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    return { target: null, reason: isTimeout ? 'dns_timeout' : 'dns_error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolvePinnedWebhookTarget(rawUrl: string, timeoutMs = 5000): Promise<PinnedWebhookTarget | null> {
  return (await resolvePinnedWebhookTargetDetailed(rawUrl, timeoutMs)).target;
}

export async function resolveAndValidateWebhookUrl(rawUrl: string): Promise<URL | null> {
  const resolved = await resolvePinnedWebhookTarget(rawUrl);
  return resolved?.url ?? null;
}

function createPinnedLookup(pinnedIp: string, family: 4 | 6): net.LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address: pinnedIp, family }]);
    } else {
      callback(null, pinnedIp, family);
    }
  };
}

// [BOUNDARY]: Enforces DNS-pinned HTTP/HTTPS transport with TLS SNI for non-IP hosts and `redirect: 'error'` on the unpinned localhost/test-stub branch.
export async function sendPinnedWebhookRequest(
  target: PinnedWebhookTarget,
  init: PinnedWebhookRequestInit,
): Promise<PinnedWebhookResponse> {
  const effectiveTimeoutMs = Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
    ? Math.min(2147483647, Math.max(1, Math.trunc(init.timeoutMs)))
    : 5000;
  // [BOUNDARY]: Localhost (pinnedIp === null) or test-stubbed globalThis.fetch bypasses DNS-pinned http/https transport; NATIVE_FETCH is captured at module load.
  if (target.pinnedIp === null || globalThis.fetch !== NATIVE_FETCH) {
    const fetchOptions: RequestInit = {
      method: init.method,
      headers: init.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    };
    if (init.body !== undefined) {
      fetchOptions.body = typeof init.body === 'string'
        ? init.body
        : (init.body.buffer instanceof ArrayBuffer
          ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
          : new Uint8Array(init.body));
    }
    const res = await fetch(target.url.href, fetchOptions);
    // [INTENT]: Best-effort drain/cancel on completed webhook response body so sockets do not leak.
    await res.body?.cancel().then(() => undefined, () => undefined);
    return { ok: res.ok, status: res.status, statusText: res.statusText };
  }

  const family: 4 | 6 = target.family ?? (net.isIP(target.pinnedIp) === 6 ? 6 : 4);
  const lookup = createPinnedLookup(target.pinnedIp, family);
  const isHttps = target.url.protocol.toLowerCase() === 'https:';
  const sniHost = normalizeWebhookHost(target.url.hostname);
  return await new Promise<PinnedWebhookResponse>((resolve, reject) => {
    const baseOpts: http.RequestOptions = {
      method: init.method,
      headers: init.headers,
      lookup,
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    };
    const httpsOpts: https.RequestOptions = net.isIP(sniHost) === 0
      ? { ...baseOpts, servername: sniHost }
      : baseOpts;
    const req = isHttps
      ? https.request(target.url, httpsOpts, handleRes)
      : http.request(target.url, baseOpts, handleRes);
    function handleRes(res: http.IncomingMessage): void {
      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? '';
      res.on('error', (resErr: Error) => {
        if (!settled) {
          settled = true;
          reject(resErr);
        }
      });
      res.destroy();
      if (status >= 300 && status < 400) {
        if (!settled) {
          settled = true;
          reject(new Error(`Redirect blocked for webhook request (HTTP ${status})`));
        }
        return;
      }
      if (!settled) {
        settled = true;
        resolve({ ok: status >= 200 && status < 300, status, statusText });
      }
    }
    let settled = false;
    req.on('error', (reqErr: Error) => {
      if (!settled) {
        settled = true;
        reject(reqErr);
      }
    });
    if (init.body !== undefined) req.end(init.body);
    else req.end();
  });
}

export type WebhookIssueReporter = (issueType: string, message: string, payload?: unknown) => void;

export type WebhookVars = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  success: boolean;
  envData: Record<string, unknown> | null;
};

function sanitizeWebhookStatusText(raw: string): string {
  const stripped = stripVTControlCharacters(raw);
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < stripped.length && out.length < 120; i++) {
    const code = stripped.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (!prevSpace && out.length > 0) { out += ' '; prevSpace = true; }
    } else {
      out += stripped.charAt(i);
      prevSpace = false;
    }
  }
  return out.trim();
}

async function deliverSingleWebhookUrl(
  u: string,
  payload: ExecPayload,
  method: string,
  headers: Record<string, string>,
  body: string,
  emitError: (msg: string) => void,
): Promise<void> {
  let targetUrl: string;
  try {
    targetUrl = replaceIntegrationContext(u, payload, 4096);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(`❌ Webhook Error: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
    return;
  }
  const rawTimeoutMs = payload.webhookTimeoutMs ?? 5000;
  const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? rawTimeoutMs : 5000;
  const dnsStartMs = performance.now();
  const pinned = await resolvePinnedWebhookTargetDetailed(targetUrl, timeoutMs);

  if (pinned.target === null) {
    if (pinned.reason === 'dns_timeout') {
      emitError(`❌ Webhook Error: DNS lookup timed out for webhook target.`);
    } else if (pinned.reason === 'dns_error') {
      emitError(`❌ Webhook Error: DNS lookup failed for webhook target.`);
    } else {
      emitError(`❌ Webhook Error: Invalid or unsafe target URL for webhook. Only public http/https endpoints allowed.`);
    }
    return;
  }
  const pinnedTarget = pinned.target;
  const remainingTimeoutMs = Math.min(
    2147483647,
    Math.max(100, Math.floor(timeoutMs - (performance.now() - dnsStartMs))),
  );
  const reqInit: PinnedWebhookRequestInit = { method, headers, timeoutMs: remainingTimeoutMs };
  if (method !== 'GET' && method !== 'HEAD') reqInit.body = body;
  try {
    const res = await sendPinnedWebhookRequest(pinnedTarget, reqInit);
    if (!res.ok) emitError(`❌ Webhook Error: HTTP ${res.status} ${sanitizeWebhookStatusText(res.statusText)}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(`❌ Webhook Error: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
  }
}

export async function sendWebhookWithReporter(
  payload: ExecPayload,
  urls: string | string[],
  vars: WebhookVars,
  isJson: boolean,
  reportIssue?: WebhookIssueReporter,
): Promise<void> {
  const method = (payload.webhookMethod || 'POST').toUpperCase();
  const omitBody = method === 'GET' || method === 'HEAD';
  const rawHeaders = payload.webhookHeaders ?? {};
  const hasExplicitContentType = Object.keys(rawHeaders).some(k => k.toLowerCase() === 'content-type');
  const headers: Record<string, string> = hasExplicitContentType || omitBody
    ? { ...rawHeaders }
    : { 'Content-Type': 'application/json', ...rawHeaders };
  const emitError = (msg: string): void => {
    if (isJson) reportIssue?.('WEBHOOK_DELIVERY_FAILED', msg, payload);
    else console.error(msg);
  };

  const urlArray = Array.isArray(urls) ? urls : [urls];
  if (urlArray.length === 0) return;
  let body: string | undefined;
  if (!omitBody) {
    try {
      body = ('webhookPayloadTemplate' in payload && payload.webhookPayloadTemplate)
        ? renderWebhookTemplate(
            payload.webhookPayloadTemplate,
            'integrationContext' in payload ? payload.integrationContext : null,
            vars,
          )
        : JSON.stringify({
            success: vars.success,
            code: vars.code,
            signal: vars.signal,
            stdout: vars.stdout,
            stderr: vars.stderr,
          });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emitError(`❌ Webhook Template Error: ${redactTelemetryText(msg).replace(/[\r\n]+/g, ' ')}`);
      return;
    }
  }

  let cursor = 0;
  const workerCount = Math.min(8, urlArray.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (cursor < urlArray.length) {
        const u = urlArray[cursor++];
        if (u === undefined) break;
        // eslint-disable-next-line no-await-in-loop -- Intentional bounded concurrency worker pool (up to 8 parallel workers, O(1) promise frames).
        await deliverSingleWebhookUrl(u, payload, method, headers, body ?? '', emitError);
      }
    }),
  );
}
