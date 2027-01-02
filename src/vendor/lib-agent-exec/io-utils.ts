// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { hasUnsafeWin32PathSyntax, openSafeOutputStreamFd } from './path-safety.js';
import { type ExecPayload } from './schema.js';
import { renderWebhookTemplate } from './webhook-template.js';
import { ANSI_OK, ANSI_RESET } from './ansi.js';
import {
  recordAgentIssue,
  redactTelemetryText,
  replaceIntegrationContext,
  resolvePinnedWebhookTarget,
  sendPinnedWebhookRequest,
  validateWebhookUrl,
  type PinnedWebhookRequestInit,
} from './utils.js';

export function hasWebhookStream(payload: ExecPayload): boolean {
  return [payload.stdoutFile, payload.stderrFile].some((f) => {
    if (typeof f !== 'string') return false;
    try {
      const expanded = replaceIntegrationContext(f, payload, 1024);
      return /^https?:\/\//i.test(expanded);
    } catch {
      // [INTENT]: Template expansion errors are reported by createConfiguredOutputStream; returning false only falls back to the 2000ms close timeout.
      return false;
    }
  });
}

export function createConfiguredOutputStream(
  kind: 'STDOUT' | 'STDERR',
  rawPath: string,
  payload: ExecPayload,
  cwd: string,
  isJson: boolean,
): fs.WriteStream | Writable | undefined {
  const safeFileForLog = redactTelemetryText(rawPath);
  try {
    const expanded = replaceIntegrationContext(rawPath, payload, 1024);
    let stream: fs.WriteStream | Writable;
    if (/^https?:\/\//i.test(expanded)) {
      if (validateWebhookUrl(expanded) === null) throw new Error('Invalid or unsafe webhook stream URL.');
      stream = createWebhookStream(expanded, payload, kind);
    } else {
      if (hasUnsafeWin32PathSyntax(expanded)) {
        throw new Error(`Unsafe ${kind} path syntax.`);
      }
      const outPath = path.resolve(cwd, expanded);
      // [BOUNDARY]: Static stdoutFile/stderrFile paths may target outside cwd; {{...}}-interpolated paths derive from integrationContext and must stay confined to cwd.
      const interpolated = rawPath.includes('{{') && expanded !== rawPath;
      const fd = openSafeOutputStreamFd(outPath, interpolated ? cwd : undefined);
      stream = fs.createWriteStream('', { fd });
    }
    stream.on('error', (err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isJson) recordAgentIssue('IO_STREAM_ERROR', `${kind} File Stream Error: ${errMsg}`, payload, { file: safeFileForLog });
      else console.error(`❌ ${kind} File Stream Error: ${errMsg}. Agent execution will continue, but output capturing to file may be incomplete.`);
      stream.destroy();
    });
    if (!isJson) console.error(`\n${ANSI_OK}✅ ${kind} successfully streaming to ${redactTelemetryText(expanded).replace(/[\r\n]+/g, ' ')}${ANSI_RESET}`);
    return stream;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isJson) recordAgentIssue('IO_STREAM_ERROR', `${kind} File Setup Error: ${msg}`, payload, { file: safeFileForLog });
    else console.error(`❌ ${kind} File Setup Error: ${msg}. Output will not be captured to file.`);
    return undefined;
  }
}

export const WEBHOOK_FLUSH_INTERVAL_MS = 100;
export const TAIL_MAX_LENGTH = 2048;
export const TAIL_TRIM_LENGTH = 1024;
export const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
export const INFINITE_MAX_BUFFER = 1024 * 1024 * 1024;

export interface EnvelopeMatch {
  parsed: Record<string, unknown>;
  start: number;
  end: number;
}

export function isEnvelopeObject(obj: unknown): obj is Record<string, unknown> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj) || !('status' in obj)) return false;
  if (obj.status !== 'success' && obj.status !== 'error') return false;
  if ('exit_code' in obj && obj.exit_code !== undefined) {
    return typeof obj.exit_code === 'number' && Number.isSafeInteger(obj.exit_code);
  }
  return true;
}

export function appendOutputTail(currentTail: string, chunk: string): string {
  if (chunk.length >= TAIL_TRIM_LENGTH) return chunk.slice(-TAIL_TRIM_LENGTH);
  const next = currentTail + chunk;
  return next.length > TAIL_MAX_LENGTH ? next.slice(-TAIL_TRIM_LENGTH) : next;
}

const ANSI_TUI_MODES: ReadonlySet<string> = new Set(['47', '1047', '1049', '2004']);
const CSI_DEC_ESC_PREFIX = `${String.fromCharCode(0x1b)}[?`;
const CSI_DEC_C1_PREFIX = `${String.fromCharCode(0x9b)}?`;

function matchesCsiDecModeAt(tail: string, modeStart: number): { matched: boolean; nextIdx: number } {
  let j = modeStart;
  let segStart = modeStart;
  let sawTuiMode = false;
  while (j < tail.length) {
    const code = tail.charCodeAt(j);
    if (code >= 48 && code <= 57) { j++; continue; }
    if (code === 59 || code === 104) {
      if (j === segStart) return { matched: false, nextIdx: j + 1 };
      if (!sawTuiMode && ANSI_TUI_MODES.has(tail.slice(segStart, j))) sawTuiMode = true;
      if (code === 104) return { matched: sawTuiMode, nextIdx: j + 1 };
      segStart = j + 1;
      j++;
      continue;
    }
    return { matched: false, nextIdx: j + 1 };
  }
  return { matched: false, nextIdx: tail.length };
}

const CSI_DEC_PREFIXES = [CSI_DEC_ESC_PREFIX, CSI_DEC_C1_PREFIX] as const;

export function hasAnsiTuiSequence(tail: string): boolean {
  if (!tail.includes(CSI_DEC_ESC_PREFIX) && !tail.includes(CSI_DEC_C1_PREFIX)) return false;
  for (const prefix of CSI_DEC_PREFIXES) {
    let idx = tail.indexOf(prefix);
    while (idx !== -1) {
      const scan = matchesCsiDecModeAt(tail, idx + prefix.length);
      if (scan.matched) return true;
      idx = tail.indexOf(prefix, scan.nextIdx);
    }
  }
  return false;
}

export function pauseStreamUntilDrained(
  source: NodeJS.ReadableStream | null | undefined,
  targets: Writable[],
): void {
  if (!source || targets.length === 0) return;
  const activeTargets = targets.filter((t) => !t.destroyed && !t.writableEnded);
  if (activeTargets.length === 0 || ('isPaused' in source && typeof source.isPaused === 'function' && source.isPaused())) {
    return;
  }
  source.pause();
  let drainCount = activeTargets.length;
  activeTargets.forEach((target) => {
    let handled = false;
    const resumeIfDone = (): void => {
      if (handled) return;
      handled = true;
      target.removeListener('drain', resumeIfDone);
      target.removeListener('close', resumeIfDone);
      target.removeListener('error', resumeIfDone);
      drainCount--;
      if (drainCount === 0) source.resume();
    };
    target.once('drain', resumeIfDone);
    target.once('close', resumeIfDone);
    target.once('error', resumeIfDone);
  });
}

function tryParseEnvelopeCandidate(tail: string, start: number, end: number): EnvelopeMatch | null {
  const stIdx = tail.indexOf('"status"', start);
  const hasStatusKey = stIdx !== -1 && stIdx < end;
  if (!hasStatusKey) {
    const escIdx = tail.indexOf('\\u', start);
    if (escIdx === -1 || escIdx >= end) return null;
  }
  try {
    const parsed: unknown = JSON.parse(tail.slice(start, end));
    if (isEnvelopeObject(parsed)) {
      return { parsed, start, end };
    }
  } catch {
    // Ignore invalid JSON brace spans
  }
  return null;
}

function isLineStartAt(text: string, idx: number): boolean {
  return idx === 0 || text[idx - 1] === '\n' || text[idx - 1] === '\r';
}

const MAX_ENVELOPE_LINE_STARTS = 64;

function isCompleteBraceSpanEndingAt(tail: string, startIdx: number, lastIdx: number): boolean {
  let braceCount = 0;
  let inString = false;
  let escape = false;
  for (let i = startIdx; i <= lastIdx; i++) {
    const ch = tail[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (braceCount > 0 && ch === '"') { inString = true; continue; }
    if (ch === '{') {
      braceCount++;
    } else if (ch === '}' && braceCount > 0) {
      braceCount--;
      if (braceCount === 0) return i === lastIdx;
    }
  }
  return false;
}

function skipHorizontalWs(text: string, idx: number, limit: number): number {
  let i = idx;
  while (i <= limit && (text[i] === ' ' || text[i] === '\t' || text[i] === '\uFEFF')) i += 1;
  return i;
}

function stepBackLineStart(text: string, lineStart: number): number {
  let scanFrom = lineStart - 1;
  if (text[scanFrom] === '\n') scanFrom -= 1;
  if (scanFrom >= 0 && text[scanFrom] === '\r') scanFrom -= 1;
  const prevNl = scanFrom >= 0 ? text.lastIndexOf('\n', scanFrom) : -1;
  const prevCr = scanFrom >= 0 ? text.lastIndexOf('\r', scanFrom) : -1;
  const prevBreak = Math.max(prevNl, prevCr);
  return prevBreak === -1 ? 0 : prevBreak + 1;
}

export function extractEnvelope(tail: string): EnvelopeMatch | null {
  let lastIdx = tail.length - 1;
  while (lastIdx >= 0) {
    const ch = tail[lastIdx];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n' && ch !== '\uFEFF') break;
    lastIdx -= 1;
  }
  if (lastIdx < 0 || tail[lastIdx] !== '}') return null;

  const lineStart = Math.max(tail.lastIndexOf('\n', lastIdx), tail.lastIndexOf('\r', lastIdx)) + 1;
  const firstNonWs = skipHorizontalWs(tail, lineStart, lastIdx);
  if (tail[firstNonWs] === '{') {
    const singleLine = tryParseEnvelopeCandidate(tail, firstNonWs, lastIdx + 1);
    if (singleLine !== null) return singleLine;
  }
  if (lineStart === 0) return null;

  // Scan backwards across line-start '{' (ignoring leading horizontal whitespace) so prior unmatched braces cannot poison trailing multi-line envelopes.
  let searchPos = stepBackLineStart(tail, lineStart);
  let candidatesTried = 0;
  while (searchPos >= 0 && candidatesTried < MAX_ENVELOPE_LINE_STARTS) {
    const bracePos = skipHorizontalWs(tail, searchPos, lastIdx);
    if (tail[bracePos] === '{' && isLineStartAt(tail, searchPos)) {
      candidatesTried += 1;
      if (isCompleteBraceSpanEndingAt(tail, bracePos, lastIdx)) {
        const match = tryParseEnvelopeCandidate(tail, bracePos, lastIdx + 1);
        if (match !== null) return match;
      }
    }
    if (searchPos === 0) break;
    searchPos = stepBackLineStart(tail, searchPos);
  }
  return null;
}

export function parseEnvelopeFromTail(tailStr: string): Record<string, unknown> | null {
  if (tailStr.length === 0) return null;
  const result = extractEnvelope(tailStr);
  return result ? result.parsed : null;
}

interface WebhookStreamConfig {
  method: string;
  sendBody: boolean;
  headers: Record<string, string>;
  timeoutMs: number;
}

function buildWebhookStreamConfig(payload: ExecPayload): WebhookStreamConfig {
  const method = payload.webhookMethod || 'POST';
  const upperMethod = method.toUpperCase();
  const headers: Record<string, string> = { ...payload.webhookHeaders };
  if (payload.webhookPayloadTemplate && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  return {
    method,
    sendBody: upperMethod !== 'GET' && upperMethod !== 'HEAD',
    headers,
    timeoutMs: payload.webhookTimeoutMs ?? 5000,
  };
}

function dispatchWebhookChunk(
  filePath: string,
  payload: ExecPayload,
  kind: 'STDOUT' | 'STDERR',
  data: Buffer | string,
  inFlightReqs: Set<Promise<void>>,
  pinnedTargetPromise: Promise<Awaited<ReturnType<typeof resolvePinnedWebhookTarget>>>,
  config: WebhookStreamConfig,
): Promise<void> {
  const req = (async (): Promise<void> => {
    let bodyPayload: string | Uint8Array = data;
    if (payload.webhookPayloadTemplate) {
      const chunkStr = typeof data === 'string' ? data : data.toString('utf8');
      bodyPayload = renderWebhookTemplate(
        payload.webhookPayloadTemplate,
        'integrationContext' in payload ? payload.integrationContext : null,
        { stdout: kind === 'STDOUT' ? chunkStr : '', stderr: kind === 'STDERR' ? chunkStr : '', success: true, code: null, signal: null },
      );
    }
    const reqInit: PinnedWebhookRequestInit = { method: config.method, headers: config.headers, timeoutMs: config.timeoutMs };
    if (config.sendBody) reqInit.body = bodyPayload;

    const pinnedTarget = await pinnedTargetPromise;
    if (pinnedTarget === null) {
      recordAgentIssue('WEBHOOK_DELIVERY_FAILED', 'Invalid or unsafe webhook stream URL', payload, { targetUrl: filePath, method: config.method });
      return;
    }
    const res = await sendPinnedWebhookRequest(pinnedTarget, reqInit);
    if (!res.ok) {
      recordAgentIssue('WEBHOOK_DELIVERY_FAILED', `Webhook stream returned HTTP ${res.status}`, payload, { targetUrl: filePath, method: config.method });
    }
  })().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    recordAgentIssue('WEBHOOK_DELIVERY_FAILED', `Webhook stream request failed: ${msg}`, payload, { targetUrl: filePath, method: config.method });
  });
  inFlightReqs.add(req);
  void req.finally(() => inFlightReqs.delete(req));
  return req;
}

const MAX_IN_FLIGHT_WEBHOOK_CHUNKS = 8;
const MAX_WEBHOOK_BATCH_BYTES = 256 * 1024;

// [BOUNDARY]: Streams stdout/stderr via SSRF-pinned DNS with bounded batch size (`MAX_WEBHOOK_BATCH_BYTES`) and in-flight cap (`MAX_IN_FLIGHT_WEBHOOK_CHUNKS`).
export function createWebhookStream(filePath: string, payload: ExecPayload, kind: 'STDOUT' | 'STDERR' = 'STDOUT'): Writable {
  let buffer: Buffer[] = [];
  let bufferedBytes = 0;
  let timer: NodeJS.Timeout | null = null;
  const inFlightReqs = new Set<Promise<void>>();
  const webhookConfig = buildWebhookStreamConfig(payload);
  const pinnedTargetPromise = resolvePinnedWebhookTarget(filePath, webhookConfig.timeoutMs);
  const utf8Decoder = payload.webhookPayloadTemplate ? new StringDecoder('utf8') : null;

  const clearFlushTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const sendChunk = (data: Buffer | string): Promise<void> => dispatchWebhookChunk(filePath, payload, kind, data, inFlightReqs, pinnedTargetPromise, webhookConfig);
  const flushBuffered = (flushDecoder = false): Promise<void> | null => {
    clearFlushTimer();
    if (buffer.length === 0) {
      const tail = flushDecoder && utf8Decoder !== null ? utf8Decoder.end() : '';
      return tail.length > 0 ? sendChunk(tail) : null;
    }
    const data = Buffer.concat(buffer);
    buffer = [];
    bufferedBytes = 0;
    if (utf8Decoder !== null) {
      const decoded = utf8Decoder.write(data) + (flushDecoder ? utf8Decoder.end() : '');
      return decoded.length > 0 ? sendChunk(decoded) : null;
    }
    return sendChunk(data);
  };

  return new Writable({
    write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
      buffer.push(chunk);
      bufferedBytes += chunk.length;
      if (bufferedBytes >= MAX_WEBHOOK_BATCH_BYTES) {
        void flushBuffered();
      } else if (!timer) {
        timer = setTimeout(() => {
          void flushBuffered();
        }, WEBHOOK_FLUSH_INTERVAL_MS);
      }
      if (inFlightReqs.size >= MAX_IN_FLIGHT_WEBHOOK_CHUNKS) {
        void Promise.race(Array.from(inFlightReqs)).finally(() => callback());
        return;
      }
      callback();
    },
    final(callback) {
      clearFlushTimer();
      const finish = (): void => {
        const flushed = flushBuffered(true);
        if (flushed !== null) {
          void flushed.finally(() => callback());
          return;
        }
        callback();
      };
      if (inFlightReqs.size > 0) void Promise.all(Array.from(inFlightReqs)).finally(finish);
      else finish();
    },
    destroy(err, callback) {
      clearFlushTimer();
      buffer = [];
      callback(err);
    },
  });
}

export async function closeStreamsWithTimeout(streams: readonly (Writable | undefined)[], timeoutMs: number): Promise<void> {
  const active = streams.filter((s): s is Writable => s !== undefined && !s.destroyed && !s.writableFinished);
  if (active.length === 0) return;
  const closePromises = active.map((stream) => (
    new Promise<void>((resolve) => {
      const done = (): void => {
        stream.off('finish', done);
        stream.off('error', done);
        stream.off('close', done);
        resolve();
      };
      stream.once('finish', done);
      stream.once('error', done);
      stream.once('close', done);
      stream.end();
    })
  ));
  let timeoutId: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.all(closePromises),
      new Promise<void>((resolve) => { timeoutId = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs); }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (timedOut) {
      for (const s of active) {
        if (!s.destroyed && !s.writableFinished) destroyStreamSafely(s);
      }
    }
  }
}

function destroyStreamSafely(stream: Writable): void {
  try {
    stream.destroy();
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ERR_STREAM_DESTROYED' && code !== 'EPIPE' && code !== 'ENOENT') {
      console.error(`⚠️ Stream destroy warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
