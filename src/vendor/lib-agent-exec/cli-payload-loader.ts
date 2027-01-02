// @ts-nocheck
/**
 * [INTENT]: Lightweight CLI payload-loading, override application, and exit cleanup helpers for the CLI entrypoint.
 * [BOUNDARY]: Keep free of heavy parser, interceptor, Zod, `src/utils.ts`, telemetry, or networking imports so `--help`/`--version` avoid eager module evaluation.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentExecCliArgs, ExecPayload } from './schema.js';
import { readBoundedNoFollowBuffer, hasUnsafeWin32PathSyntax } from './path-safety.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import {
  formatPayloadLimit,
  getMaxPayloadBytes,
  parseTimeoutOverride,
  unwrapQuotedJsonInput,
} from './cli-loader.js';

export type CliFailFn = (
  message: string,
  isJson: boolean,
  alreadyLogged?: boolean,
  preformatted?: boolean,
) => never;

export interface PayloadLoaderRuntime {
  decodePayloadBuffer: (buf: Buffer) => string;
  errorCodeOf: (err: unknown) => string | undefined;
}

export function collectPluginPaths(flags: AgentExecCliArgs): string[] {
  const pluginPaths: string[] = [];
  if (Array.isArray(flags.interceptors)) pluginPaths.push(...flags.interceptors);
  else if (typeof flags.interceptors === 'string') pluginPaths.push(flags.interceptors);
  if (flags.plugin !== undefined) pluginPaths.push(flags.plugin);
  return pluginPaths;
}

export function assertSinglePayloadSource(
  flags: Pick<AgentExecCliArgs, 'base64' | 'payload' | 'payloadPath'>,
  positionals: readonly string[],
  onConflict: (msg: string) => never,
): void {
  const explicit: string[] = [];
  if (flags.base64 !== undefined) explicit.push('--base64');
  if (flags.payload !== undefined) explicit.push('--payload');
  if (flags.payloadPath !== undefined) explicit.push('--payloadPath');
  if (explicit.length > 1) onConflict(`Conflicting payload flags: ${explicit.join(', ')}. Specify only one.`);
  if (explicit.length === 1 && positionals.length > 0) onConflict(`Flag ${explicit[0]} cannot be combined with positional arguments.`);
}

export async function resolveRawPayloadArg(
  flags: AgentExecCliArgs,
  positionals: string[],
  failCli: CliFailFn,
): Promise<string> {
  const isJson = Boolean(flags.json);
  if (flags.base64 !== undefined && flags.base64.trim().length === 0) {
    failCli('Invalid --base64 value: must not be empty.', isJson);
  }
  if (flags.payload !== undefined && flags.payload.trim().length === 0) {
    failCli('Invalid --payload value: must not be empty.', isJson);
  }
  if (flags.payloadPath !== undefined && flags.payloadPath.trim().length === 0) {
    failCli('Invalid --payloadPath value: must not be empty.', isJson);
  }
  assertSinglePayloadSource(flags, positionals, (msg) => failCli(msg, isJson));
  let raw: string | undefined = flags.base64 !== undefined
    ? `base64:${flags.base64}`
    : (flags.payload ?? flags.payloadPath);
  if (raw === undefined && positionals.length > 0) {
    const firstPos = (positionals[0] ?? '').trim();
    const isJsonStart = /^['"]?\s*(?:\{|```)/.test(firstPos);
    raw = isJsonStart ? positionals.join(' ') : positionals[0];
  }
  if (raw === undefined || raw.trim().length === 0) {
    const { showUsageError } = await import('./help.js');
    return showUsageError('Missing path to JSON payload file.', flags.json);
  }
  return unwrapQuotedJsonInput(raw);
}

export function loadPayloadContent(
  payloadPath: string,
  positionals: string[],
  isJson: boolean,
  rt: PayloadLoaderRuntime,
  failCli: CliFailFn,
  isCliExitError: (err: unknown) => boolean,
  hasExplicitPayloadFlag = false,
): { content: string; isFileOnDisk: boolean; absPayloadPath: string; preParsed?: Record<string, unknown> } {
  const maxBytes = getMaxPayloadBytes();
  const trimmedInput = payloadPath.trim();
  if (trimmedInput.startsWith('base64:')) {
    const rawB64 = trimmedInput.slice(7);
    if (rawB64.length > Math.ceil(maxBytes * 4 / 3) + 4) failCli(`Payload exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    const normalizedB64 = rawB64.replace(/\s+/g, '');
    if (normalizedB64.length === 0 || normalizedB64.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(normalizedB64)) {
      failCli('Invalid --base64 value: input is not valid base64.', isJson);
    }
    const padIdx = normalizedB64.indexOf('=');
    const hasMisplacedPad = padIdx !== -1 && (
      normalizedB64.length % 4 !== 0 ||
      padIdx < normalizedB64.length - 2 ||
      /[^=]/.test(normalizedB64.slice(padIdx))
    );
    if (hasMisplacedPad) {
      failCli('Invalid --base64 value: input is not valid base64.', isJson);
    }
    const buf = Buffer.from(normalizedB64, 'base64');
    if (buf.length > maxBytes) failCli(`Payload exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    return { content: rt.decodePayloadBuffer(buf), isFileOnDisk: false, absPayloadPath: '' };
  }
  if (trimmedInput.startsWith('{') || trimmedInput.startsWith('```')) {
    if (Buffer.byteLength(trimmedInput, 'utf8') > maxBytes) failCli(`Payload exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    return { content: trimmedInput, isFileOnDisk: false, absPayloadPath: '' };
  }
  // [INVARIANT]: Peel leading-quote-wrapped inline JSON/fenced payloads before Win32 path validation so colons/quotes inside inline JSON are healed instead of rejected.
  if (/^['"]\s*(?:\{|```)/.test(trimmedInput)) {
    const stripped = trimmedInput.slice(1).trim();
    if (Buffer.byteLength(stripped, 'utf8') > maxBytes) failCli(`Payload exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    return { content: stripped, isFileOnDisk: false, absPayloadPath: '' };
  }
  // [INVARIANT]: A whitespace-bearing, separator-free positional is a raw command (`npm run test:unit`), not a payload path; let raw-command auto-wrapping handle it instead of rejecting its colon.
  const isRawCommandLike = !hasExplicitPayloadFlag && positionals[0] !== undefined && /\s/.test(trimmedInput) && !/[\\/]/.test(trimmedInput) && (hasUnsafeWin32PathSyntax(trimmedInput) || hasUnsafeWin32PathSyntax(payloadPath));
  if (!isRawCommandLike && (hasUnsafeWin32PathSyntax(trimmedInput) || hasUnsafeWin32PathSyntax(payloadPath))) {
    failCli(`Unsafe payload path: ${payloadPath}`, isJson);
  }
  const absPayloadPath = path.resolve(payloadPath);
  let stats: fs.Stats | undefined;
  try {
    stats = isRawCommandLike ? undefined : fs.lstatSync(absPayloadPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = rt.errorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ Payload path probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    stats = undefined;
  }
  if (stats === undefined) {
    if (hasExplicitPayloadFlag || !positionals[0] || path.extname(payloadPath).toLowerCase() === '.json') {
      failCli(`Payload file not found: ${payloadPath}`, isJson);
    }
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You passed a raw command directly to agent-exec.ts instead of a payload file.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping command into JSON payload... (Frictionless Recovery)${ANSI_RESET}`);
    return { content: '', isFileOnDisk: false, absPayloadPath: '', preParsed: { type: 'command', target: 'windows', command: positionals[0], args: positionals.slice(1) } };
  }
  try {
    if (stats.isSymbolicLink() || !stats.isFile()) failCli(`Payload path is not a regular file: ${payloadPath}`, isJson);
    if (stats.size > maxBytes) failCli(`Payload file exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    const buf = readBoundedNoFollowBuffer(absPayloadPath, maxBytes, true, stats);
    if (buf.length > maxBytes) failCli(`Payload file exceeds ${formatPayloadLimit(maxBytes)}.`, isJson);
    return { content: rt.decodePayloadBuffer(buf), isFileOnDisk: true, absPayloadPath };
  } catch (err) {
    if (isCliExitError(err)) throw err;
    failCli(`Failed to read payload file at ${payloadPath}: ${err instanceof Error ? err.message : String(err)}`, isJson);
  }
}

export function applyCliOverrides(
  payload: ExecPayload,
  flags: AgentExecCliArgs,
  flagJson: boolean,
  normalizeTargetFn: (v: string) => ExecPayload['target'] | null,
  failCli: CliFailFn,
): void {
  if (flags.target !== undefined) {
    const norm = normalizeTargetFn(flags.target);
    if (norm === null) failCli(`Invalid --target value: '${flags.target}'.`, flagJson);
    if (norm !== undefined) payload.target = norm;
  }
  if (flags.cwd !== undefined) {
    if (flags.cwd.trim().length === 0) {
      failCli('Invalid --cwd value: must not be empty.', flagJson);
    }
    payload.cwd = flags.cwd;
  }
  let parsedTimeoutMs: number | undefined;
  if (flags.timeoutMs !== undefined) {
    if (String(flags.timeoutMs).trim().length === 0) {
      failCli('Invalid --timeoutMs value: must not be empty.', flagJson);
    }
    parsedTimeoutMs = parseTimeoutOverride(flags.timeoutMs);
    if (parsedTimeoutMs === undefined) {
      failCli(`Invalid timeout value: '${String(flags.timeoutMs)}'.`, flagJson);
    }
  }
  let parsedTimeout: number | undefined;
  if (flags.timeout !== undefined) {
    if (String(flags.timeout).trim().length === 0) {
      failCli('Invalid --timeout value: must not be empty.', flagJson);
    }
    parsedTimeout = parseTimeoutOverride(flags.timeout);
    if (parsedTimeout === undefined) {
      failCli(`Invalid timeout value: '${String(flags.timeout)}'.`, flagJson);
    }
  }
  const resolvedTimeout = parsedTimeoutMs ?? parsedTimeout;
  if (resolvedTimeout !== undefined) {
    payload.timeoutMs = resolvedTimeout;
  }
}

export function registerPayloadCleanup(
  isFileOnDisk: boolean,
  absPayloadPath: string,
  payload: ExecPayload,
  errorCodeOf: (err: unknown) => string | undefined,
): void {
  if (!isFileOnDisk || payload.keepPayload === true || path.extname(absPayloadPath).toLowerCase() !== '.json') return;
  // [INVARIANT]: Register exit unlink before cwd/build so fatal errors do not leak temp .json payloads, and re-check payload.keepPayload at exit in case interceptors flip it.
  process.once('exit', () => {
    if (payload.keepPayload === true) return;
    try {
      fs.unlinkSync(absPayloadPath);
    } catch (err: unknown) {
      if (errorCodeOf(err) !== 'ENOENT') {
        console.error(`⚠️ Payload cleanup error (${absPayloadPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
}
