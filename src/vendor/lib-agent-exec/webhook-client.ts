// @ts-nocheck
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { stripVTControlCharacters } from 'node:util';
import { type ExecPayload } from './schema.js';
import { renderWebhookTemplate } from './webhook-template.js';
import { redactTelemetryText } from './redaction.js';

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

const METADATA_HOSTS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
]);

function normalizeWebhookHost(rawHost: string): string {
  return rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
}

function parseIPv4Octets(ip: string): [number, number, number, number] | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

function parseIPv6Groups(raw: string): number[] | null {
  if (net.isIPv6(raw) === false) return null;
  let expanded = raw;
  const lastColon = expanded.lastIndexOf(':');
  if (lastColon !== -1 && expanded.includes('.')) {
    const tailOctets = parseIPv4Octets(expanded.slice(lastColon + 1));
    if (tailOctets === null) return null;
    const hi = ((tailOctets[0] << 8) | tailOctets[1]).toString(16);
    const lo = ((tailOctets[2] << 8) | tailOctets[3]).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = expanded.split('::');
  if (halves.length > 2) return null;
  const left = (halves[0] ?? '').length > 0 ? (halves[0] ?? '').split(':') : [];
  const right = halves.length === 2 && (halves[1] ?? '').length > 0 ? (halves[1] ?? '').split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right].map(g => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

function isBlockedIPv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

/**
 * [INTENT]: Block private/CGNAT/link-local/ULA/NAT64/6to4/ISATAP/Teredo/metadata IPs while permitting loopback webhook targets.
 */
export function isBlockedWebhookIp(rawIp: string): boolean {
  const host = normalizeWebhookHost(rawIp);
  if (host.length === 0 || METADATA_HOSTS.has(host)) return true;
  const ipv4 = parseIPv4Octets(host);
  if (ipv4 !== null) return isBlockedIPv4Octets(ipv4);
  const v6 = parseIPv6Groups(host);
  if (v6 === null) return false;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = v6;
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0) {
    return w7 !== 1; // Block unspecified ::; allow loopback ::1
  }
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // Discard-Only 0100::/64
  if (w0 === 0x2001 && w1 === 0) return true; // Teredo 2001::/32
  if ((w0 !== undefined && (w0 & 0xfe00) === 0xfc00) || (w0 !== undefined && (w0 & 0xffc0) === 0xfe80)) return true;
  if (w0 !== undefined && ((w0 & 0xff00) === 0xff00 || (w0 & 0xffc0) === 0xfec0)) return true;
  if (w0 === 0x0064 && w1 === 0xff9b && ((w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) || w2 === 1)) return true;
  if ((w4 === 0x0000 || w4 === 0x0200) && w5 === 0x5efe && w6 !== undefined && w7 !== undefined) {
    return isBlockedIPv4Octets([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  const isEmbeddedV4Prefix = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && (
    (w4 === 0 && (w5 === 0 || w5 === 0xffff)) ||
    (w4 === 0xffff && w5 === 0)
  );
  if (isEmbeddedV4Prefix && w6 !== undefined && w7 !== undefined) {
    return isBlockedIPv4Octets([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  if (w0 === 0x2002 && w1 !== undefined && w2 !== undefined) {
    return isBlockedIPv4Octets([w1 >> 8, w1 & 0xff, w2 >> 8, w2 & 0xff]);
  }
  return false;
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

/** [INVARIANT]: Resolves all DNS records once, rejects if any IP is blocked, and pins the first validated IP to prevent DNS-rebinding SSRF (leaving localhost unpinned). */
export async function resolvePinnedWebhookTarget(rawUrl: string, timeoutMs = 5000): Promise<PinnedWebhookTarget | null> {
  const parsed = validateWebhookUrl(rawUrl);
  if (parsed === null) return null;
  const host = normalizeWebhookHost(parsed.hostname);
  if (host === 'localhost') return { url: parsed, pinnedIp: null, family: null };
  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url: parsed, pinnedIp: host, family: literalFamily };
  }
  const effectiveTimeoutMs = timeoutMs > 0 ? timeoutMs : 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entries = await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Webhook DNS lookup timed out')), effectiveTimeoutMs);
        timer.unref();
      }),
    ]);
    if (entries.length === 0 || entries.some(entry => isBlockedWebhookIp(entry.address))) return null;
    const first = entries[0];
    if (first === undefined) return null;
    const family: 4 | 6 = first.family === 6 || net.isIP(first.address) === 6 ? 6 : 4;
    return { url: parsed, pinnedIp: first.address, family };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

export async function sendPinnedWebhookRequest(
  target: PinnedWebhookTarget,
  init: PinnedWebhookRequestInit,
): Promise<PinnedWebhookResponse> {
  const effectiveTimeoutMs = init.timeoutMs > 0 ? init.timeoutMs : 5000;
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
    if (init.body !== undefined) req.write(init.body);
    req.end();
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
    if (code <= 0x1f || code === 0x7f) {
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
  headers: Record<string, string>,
  body: string,
  emitError: (msg: string) => void,
): Promise<void> {
  let targetUrl: string;
  try {
    targetUrl = replaceIntegrationContext(u, payload, 4096);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(`❌ Webhook Error: ${redactTelemetryText(msg)}`);
    return;
  }
  const method = payload.webhookMethod || 'POST';
  const timeoutMs = payload.webhookTimeoutMs ?? 5000;
  const dnsStartMs = Date.now();
  const pinnedTarget = await resolvePinnedWebhookTarget(targetUrl, timeoutMs);

  if (pinnedTarget === null) {
    emitError(`❌ Webhook Error: Invalid or unsafe target URL for webhook. Only public http/https endpoints allowed.`);
    return;
  }
  const remainingTimeoutMs = Math.max(100, timeoutMs - (Date.now() - dnsStartMs));
  const reqInit: PinnedWebhookRequestInit = { method, headers, timeoutMs: remainingTimeoutMs };
  if (method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') reqInit.body = body;
  try {
    const res = await sendPinnedWebhookRequest(pinnedTarget, reqInit);
    if (!res.ok) emitError(`❌ Webhook Error: HTTP ${res.status} ${sanitizeWebhookStatusText(res.statusText)}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitError(`❌ Webhook Error: ${redactTelemetryText(msg)}`);
  }
}

export async function sendWebhookWithReporter(
  payload: ExecPayload,
  urls: string | string[],
  vars: WebhookVars,
  isJson: boolean,
  reportIssue?: WebhookIssueReporter,
): Promise<void> {
  const rawHeaders = payload.webhookHeaders ?? {};
  const hasExplicitContentType = Object.keys(rawHeaders).some(k => k.toLowerCase() === 'content-type');
  const headers: Record<string, string> = hasExplicitContentType
    ? { ...rawHeaders }
    : { 'Content-Type': 'application/json', ...rawHeaders };
  const emitError = (msg: string): void => {
    if (isJson) reportIssue?.('WEBHOOK_DELIVERY_FAILED', msg, payload);
    else console.error(msg);
  };

  let body: string;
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
    emitError(`❌ Webhook Template Error: ${redactTelemetryText(msg)}`);
    return;
  }

  const urlArray = Array.isArray(urls) ? urls : [urls];
  let cursor = 0;
  const workerCount = Math.min(8, urlArray.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      const next = async (): Promise<void> => {
        const u = urlArray[cursor++];
        if (u === undefined) return;
        await deliverSingleWebhookUrl(u, payload, headers, body, emitError);
        return next();
      };
      return next();
    }),
  );
}
