// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readBoundedNoFollowBuffer, hasUnsafeWin32PathSyntax } from './path-safety.js';
import { getAgentExecReadmeUrl } from './resolver-flag.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import type { ExecPayload } from './schema.js';
import {
  clonePayloadShallow,
  getMaxPayloadBytes,
  hasTopLevelCliFlag,
  healDiskFileFallback,
  loadWorkspacePlugins,
  normalizeTopLevelVersionArg,
  parseTimeoutOverride,
  printVersionAndExit,
  resolveAndValidateCwd,
  splitRawCommandInvocation,
  unwrapQuotedJsonInput,
} from './cli-loader.js';

let payloadPath = '';
let hasExplicitPayloadFlag = false;
let interceptorsPaths: string[] = [];
let targetOverride: string | undefined;
let cwdOverride: string | undefined;
let timeoutOverrideRaw: string | number | undefined;
let hasBlankTimeoutMs = false;
let hasBlankTimeout = false;
let positionals: string[] = [];
let isJson = hasTopLevelCliFlag(process.argv.slice(2), (tok) => tok === '--json');

class CliExitError extends Error {
  readonly details?: string[] | undefined;
  readonly silent: boolean;
  readonly alreadyLogged: boolean;

  constructor(message: string, details?: string[], silent = false, alreadyLogged = false) {
    super(message);
    this.name = 'CliExitError';
    if (details !== undefined) this.details = details;
    this.silent = silent;
    this.alreadyLogged = alreadyLogged;
  }
}

function fatalError(msg: string, details?: string[], alreadyLogged = false): never {
  throw new CliExitError(msg, details, false, alreadyLogged);
}

function emitFatalAndExit(msg: string, details?: string[]): never {
  if (isJson) {
    console.log(JSON.stringify({ status: 'error', message: msg, details }));
  } else {
    console.error(`❌ Error: ${msg}`);
    if (details) {
      for (const d of details) console.error(`  - ${d}`);
    }
  }
  process.exit(1);
}

interface ReadPayloadResult {
  content: string;
  isFileOnDisk: boolean;
  preParsed?: unknown;
}

async function readPayloadInput(rawArg: string): Promise<ReadPayloadResult> {
  const maxPayloadSize = getMaxPayloadBytes();
  const unwrapped = unwrapQuotedJsonInput(rawArg);
  if (unwrapped.startsWith('base64:')) {
    const rawB64 = unwrapped.slice(7);
    if (rawB64.length > Math.ceil(maxPayloadSize * 4 / 3) + 4) fatalError(`Payload exceeds ${maxPayloadSize} bytes limit.`);
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length > maxPayloadSize) fatalError(`Payload exceeds ${maxPayloadSize} bytes limit.`);
    const { decodePayloadBuffer } = await import('./utils.js');
    return { content: decodePayloadBuffer(buf), isFileOnDisk: false };
  }
  if (unwrapped.startsWith('{') || unwrapped.startsWith('```')) {
    if (Buffer.byteLength(unwrapped, 'utf8') > maxPayloadSize) fatalError(`Payload exceeds ${maxPayloadSize} bytes limit.`);
    return { content: unwrapped, isFileOnDisk: false };
  }
  const trimmedPathArg = rawArg.trim();
  if (hasUnsafeWin32PathSyntax(trimmedPathArg)) {
    fatalError('Unsafe payload path.');
  }
  const absPayloadPath = path.resolve(trimmedPathArg);
  let stats: fs.Stats | undefined;
  try {
    stats = fs.lstatSync(absPayloadPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ Payload path probe warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    stats = undefined;
  }
  if (stats === undefined) {
    if (/^['"]\s*(?:\{|```)/.test(unwrapped)) {
      const stripped = unwrapped.slice(1).trim();
      if (Buffer.byteLength(stripped, 'utf8') > maxPayloadSize) fatalError(`Payload exceeds ${maxPayloadSize} bytes limit.`);
      return { content: stripped, isFileOnDisk: false };
    }
    if (hasExplicitPayloadFlag || !positionals[0] || path.extname(rawArg).toLowerCase() === '.json') {
      fatalError(`Payload file not found: ${rawArg}`);
    }
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You passed a raw command directly to agent-exec.ts instead of a payload file.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping command into JSON payload... (Frictionless Recovery)${ANSI_RESET}`);
    return { content: '', isFileOnDisk: false, preParsed: { type: 'command', target: 'windows', command: positionals[0], args: positionals.slice(1) } };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) fatalError(`Payload path must be a regular file.`);
  if (stats.size > maxPayloadSize) fatalError(`Payload file exceeds ${maxPayloadSize} bytes limit.`);
  let payloadBuf: Buffer;
  try {
    payloadBuf = readBoundedNoFollowBuffer(absPayloadPath, maxPayloadSize, true, stats);
  } catch (err) {
    fatalError(`Failed to read payload file: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (payloadBuf.length > maxPayloadSize) fatalError(`Payload file exceeds ${maxPayloadSize} bytes limit.`);
  const { decodePayloadBuffer } = await import('./utils.js');
  return { content: decodePayloadBuffer(payloadBuf), isFileOnDisk: true };
}

try {
  const rawArgv = normalizeTopLevelVersionArg(process.argv.slice(2));
  const options = {
    interceptors: { type: 'string', multiple: true },
    plugin: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
    json: { type: 'boolean' },
    payload: { type: 'string', short: 'p' },
    base64: { type: 'string' },
    payloadPath: { type: 'string' },
    target: { type: 'string', short: 't' },
    cwd: { type: 'string' },
    timeout: { type: 'string' },
    timeoutMs: { type: 'string' },
  } as const;

  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    const { flagArgs, rawPositionals } = splitRawCommandInvocation(rawArgv);
    const parsed = parseArgs({ args: flagArgs, options, strict: true, allowPositionals: rawPositionals === null });
    values = parsed.values;
    positionals = rawPositionals ?? parsed.positionals;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Unknown option')) {
      const text = isJson
        ? `You passed a CLI flag to 'agent-exec.ts' (${msg}). 'agent-exec.ts' ONLY accepts a JSON payload file. Put your command and arguments INSIDE the JSON payload file.`
        : `\n   ${ANSI_WARN}🛠️ AUTONOMOUS HEALING: You passed a CLI flag to 'agent-exec.ts' (${msg}).\n   'agent-exec.ts' ONLY accepts a JSON payload file. Put your command and arguments INSIDE the JSON payload file.\n   Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`;
      fatalError(text);
    }
    throw err;
  }
  targetOverride = typeof values['target'] === 'string' ? values['target'] : undefined;
  cwdOverride = typeof values['cwd'] === 'string' ? values['cwd'] : undefined;
  const rawTimeoutMs = values['timeoutMs'];
  const rawTimeout = values['timeout'];
  hasBlankTimeoutMs = typeof rawTimeoutMs === 'string' && rawTimeoutMs.trim().length === 0;
  hasBlankTimeout = typeof rawTimeout === 'string' && rawTimeout.trim().length === 0;
  const validTimeoutMs = typeof rawTimeoutMs === 'string' && !hasBlankTimeoutMs ? parseTimeoutOverride(rawTimeoutMs) : undefined;
  const hasInvalidSecondaryTimeout = typeof rawTimeout === 'string' && !hasBlankTimeout && parseTimeoutOverride(rawTimeout) === undefined;
  // [INTENT]: Forward an invalid secondary --timeout even when --timeoutMs is valid so later validation rejects it instead of silently ignoring it.
  timeoutOverrideRaw = typeof rawTimeoutMs === 'string' && !hasBlankTimeoutMs
    ? (validTimeoutMs === undefined ? rawTimeoutMs : (hasInvalidSecondaryTimeout ? rawTimeout : rawTimeoutMs))
    : (typeof rawTimeout === 'string' ? rawTimeout : undefined);

  if (values['version'] === true) {
    printVersionAndExit(isJson, import.meta.url);
  }
  if (values['help'] === true) {
    const { showHelp } = await import('./help.js');
    showHelp(Boolean(values['json']) || isJson);
  }
  const hasCandidateInput = typeof values['base64'] === 'string'
    || typeof values['payload'] === 'string'
    || typeof values['payloadPath'] === 'string'
    || positionals.some(p => p.trim().length > 0);
  if (!hasCandidateInput) {
    const { showUsageError } = await import('./help.js');
    showUsageError('Missing payload JSON file path.', Boolean(values['json']) || isJson);
    process.exit(1);
  }
  if (typeof values['base64'] === 'string' && values['base64'].trim().length === 0) {
    fatalError('Invalid --base64 value: must not be empty.');
  }
  if (typeof values['payload'] === 'string' && values['payload'].trim().length === 0) {
    fatalError('Invalid --payload value: must not be empty.');
  }
  if (typeof values['payloadPath'] === 'string' && values['payloadPath'].trim().length === 0) {
    fatalError('Invalid --payloadPath value: must not be empty.');
  }
  const hasCliFlags = Object.keys(values).length > 0;
  let parsedArgs: {
    json?: boolean | undefined;
    base64?: string | undefined;
    payload?: string | undefined;
    payloadPath?: string | undefined;
    interceptors?: string | string[] | undefined;
    plugin?: string | undefined;
  } = {};
  if (hasCliFlags) {
    const { agentExecCliArgsSchema } = await import('./schema.js');
    parsedArgs = agentExecCliArgsSchema.parse(values);
  }
  if (parsedArgs.json === true) isJson = true;
  const rawBase64 = typeof parsedArgs.base64 === 'string' ? `base64:${parsedArgs.base64}` : undefined;
  const firstPos = (positionals[0] ?? '').trim();
  const isJsonStart = /^['"]?\s*(?:\{|```)/.test(firstPos);
  const posInput = positionals.length > 0 ? (isJsonStart ? positionals.join(' ') : positionals[0]) : undefined;
  const resolvedInput = rawBase64 ?? parsedArgs.payload ?? parsedArgs.payloadPath ?? posInput;
  if (typeof resolvedInput !== 'string' || resolvedInput.trim().length === 0) {
    const { showUsageError } = await import('./help.js');
    showUsageError('Missing payload JSON file path.', isJson);
    process.exit(1);
  }
  const interceptors: string[] = Array.isArray(parsedArgs.interceptors)
    ? [...parsedArgs.interceptors]
    : (typeof parsedArgs.interceptors === 'string' ? [parsedArgs.interceptors] : []);
  if (typeof parsedArgs.plugin === 'string') interceptors.push(parsedArgs.plugin);

  payloadPath = resolvedInput.trim();
  hasExplicitPayloadFlag = parsedArgs.payload !== undefined || parsedArgs.payloadPath !== undefined;
  interceptorsPaths = interceptors;
} catch (err: unknown) {
  if (err instanceof CliExitError) {
    if (err.silent) process.exit(1);
    if (isJson && !err.alreadyLogged) {
      const { recordAgentIssue } = await import('./issue-log.js');
      recordAgentIssue('EXECUTION_ERROR', err.message);
    }
    emitFatalAndExit(err.message, err.details);
  }
  const { showUsageError } = await import('./help.js');
  showUsageError(err instanceof Error ? err.message : String(err), isJson);
}

async function parseOrHealRawPayload(payloadStr: string, isFile: boolean, absPayloadForExt: string): Promise<unknown> {
  try {
    return JSON.parse(payloadStr);
  } catch (parseErr) {
    const ext = isFile ? path.extname(absPayloadForExt).toLowerCase() : '';
    const diskFallback = isFile && !hasExplicitPayloadFlag
      ? healDiskFileFallback(payloadPath, absPayloadForExt, ext, positionals, isJson, fatalError, () => {
        throw new CliExitError('', undefined, true);
      })
      : undefined;
    if (diskFallback !== undefined) return diskFallback;
    if (!isFile || ext !== '.json') {
      const { tryHealJsonPayload } = await import('./command-utils.js');
      const healed: unknown = tryHealJsonPayload(payloadStr);
      if (healed !== null && healed !== undefined) {
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Malformed JSON payload detected.\n   🛠️ AUTONOMOUS HEALING: Auto-healed malformed JSON payload string... (Frictionless Recovery)${ANSI_RESET}`);
        return healed;
      }
    }
    rawParseContext = {
      inputKind: isFile ? 'file' : (payloadPath.startsWith('base64:') ? 'base64' : 'inline'),
      inputLength: payloadStr.length,
      ...(isFile ? { fileName: path.basename(absPayloadForExt) } : {}),
      inputPreview: payloadStr.slice(0, 160),
    };
    const parseErrMsg = `Invalid JSON in payload file: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
    if (isJson) {
      const { recordAgentIssue } = await import('./issue-log.js');
      recordAgentIssue('EXECUTION_ERROR', parseErrMsg, undefined, { rawParseContext });
    }
    throw new CliExitError(parseErrMsg, undefined, false, isJson);
  }
}

let evalHealerFns: {
  isJavaScriptOrTypeScriptCode: (code: string) => boolean;
  isPythonCode: (code: string) => boolean;
} | undefined;
let currentPayload: unknown;
let activeExecPayload: ExecPayload | undefined;
let preInterceptorSnapshot: unknown;
let rawParseContext: Record<string, unknown> | undefined;
let flushTelemetryBounded: (() => Promise<void>) | undefined;

async function recordJsonFatalIssue(message: string): Promise<void> {
  const [{ recordAgentIssue }, { hasPayloadChanged }] = await Promise.all([
    import('./issue-log.js'),
    import('./redaction.js'),
  ]);
  const errPayload = activeExecPayload ?? currentPayload;
  const extra = preInterceptorSnapshot !== undefined && hasPayloadChanged(preInterceptorSnapshot, errPayload)
    ? { preInterceptorPayload: preInterceptorSnapshot }
    : undefined;
  recordAgentIssue('EXECUTION_ERROR', message, errPayload, extra);
}

try {
  const [utilsMod, telemetryMod, redactionMod, hookMod, procTelMod] = await Promise.all([
    import('./utils.js'),
    import('./telemetry-datadog.js'),
    import('./redaction.js'),
    import('./cli-telemetry-hook.js'),
    import('./process-telemetry.js'),
  ]);
  flushTelemetryBounded = procTelMod.flushTelemetryBounded;
  // [INVARIANT]: Keep console.error hook installed before payload parsing, snapshot activeExecPayload/preInterceptorSnapshot before cwd/build, and throw CliExitError so bounded telemetry flush completes (parity with bin/agent-exec.ts).
  hookMod.installConsoleErrorHook(
    {
      recordAgentIssue: utilsMod.recordAgentIssue,
      sendDatadogTelemetry: utilsMod.sendDatadogTelemetry,
      classifyHealingMessage: utilsMod.classifyHealingMessage,
      getLastStderrTail: utilsMod.getLastStderrTail,
      hasPayloadChanged: redactionMod.hasPayloadChanged,
      trackTelemetryPromise: telemetryMod.trackTelemetryPromise,
    },
    () => ({
      currentPayload,
      activeExecPayload,
      preInterceptorSnapshot,
      rawParseContext,
      ...(evalHealerFns !== undefined ? { evalHealerFns } : {}),
    }),
  );

  const { content: payloadStr, isFileOnDisk: isFile, preParsed } = await readPayloadInput(payloadPath);
  const absPayloadForExt = isFile ? path.resolve(payloadPath) : '';
  const rawPayload: unknown = preParsed !== undefined
    ? preParsed
    : await parseOrHealRawPayload(payloadStr, isFile, absPayloadForExt);
  const [{ PayloadSchema, normalizeTarget }, { buildCommand }, { executeCommand }, { mergeFinalEnvironment }] = await Promise.all([
    import('./schema.js'),
    import('./command-builder.js'),
    import('./execution-engine.js'),
    import('./environment.js'),
  ]);
  currentPayload = rawPayload;
  const parseResult = PayloadSchema.safeParse(rawPayload);
  if (!parseResult.success) {
    const details = parseResult.error.issues.map(err => `${err.path.length > 0 ? err.path.join('.') : 'root'}: ${err.message}`);
    if (isJson) utilsMod.recordAgentIssue('EXECUTION_ERROR', `Payload schema validation failed: ${details.join('; ')}`, rawPayload);
    fatalError('Payload schema validation failed.', details, isJson);
  }

  const payload = parseResult.data;
  // [BOUNDARY]: Strip payload.bypassInterceptors unless host explicitly sets AGENT_EXEC_ALLOW_BYPASS=1.
  if (payload.bypassInterceptors === true && process.env['AGENT_EXEC_ALLOW_BYPASS'] !== '1') {
    delete payload.bypassInterceptors;
  }
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  await loadWorkspacePlugins(
    interceptorsPaths,
    [process.cwd(), scriptDir],
    (resolvedPath) => fatalError(`Interceptor plugin must be loaded from within the workspace: ${resolvedPath}`),
    (resolvedPath, err) => fatalError(`Failed to load interceptor plugin at ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`),
  );
  if (payload.type === 'eval') {
    evalHealerFns = await import('./eval-healer.js');
  }
  isJson = isJson || Boolean(payload.expectJsonEnvelope);
  if (targetOverride !== undefined) {
    const normalized = normalizeTarget(targetOverride);
    if (!normalized) fatalError(`Invalid --target value: '${targetOverride}'. Must be 'windows', 'wsl2', or an alias (wsl, linux, ubuntu, native, win, pwsh, cmd, bash).`);
    payload.target = normalized;
  }
  if (cwdOverride !== undefined) {
    if (cwdOverride.trim().length === 0) fatalError('Invalid --cwd value: must not be empty.');
    payload.cwd = cwdOverride;
  }
  if (hasBlankTimeoutMs) fatalError('Invalid --timeoutMs value: must not be empty.');
  if (hasBlankTimeout) fatalError('Invalid --timeout value: must not be empty.');
  if (timeoutOverrideRaw !== undefined) {
    const parsedTimeout = parseTimeoutOverride(timeoutOverrideRaw);
    if (parsedTimeout === undefined) fatalError(`Invalid timeout value: '${String(timeoutOverrideRaw)}'.`);
    payload.timeoutMs = parsedTimeout;
  }

  activeExecPayload = payload;
  currentPayload = payload;
  preInterceptorSnapshot = clonePayloadShallow(payload);

  if (isFile && payload.keepPayload !== true && path.extname(absPayloadForExt).toLowerCase() === '.json') {
    // [INVARIANT]: Register exit unlink before cwd/build so fatal errors do not leak temp .json payloads, and re-check payload.keepPayload at exit in case interceptors flip it.
    process.once('exit', () => {
      if (payload.keepPayload === true) return;
      try {
        fs.unlinkSync(absPayloadForExt);
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.error(`⚠️ Temp payload cleanup warning: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  }

  const cwd = resolveAndValidateCwd(payload, (badCwd) => fatalError(`The provided cwd '${badCwd}' does not exist or is not a directory.`));
  const { cmd, args, tempScriptPath, envOverrides, resolvedCwd } = buildCommand(payload, cwd, isJson, (msg) => fatalError(msg), () => { throw new CliExitError('', undefined, true); });
  const finalEnv = mergeFinalEnvironment(payload.env, envOverrides);

  try {
    await executeCommand(payload, resolvedCwd ?? cwd, cmd, args, finalEnv, tempScriptPath, isJson);
  } finally {
    await procTelMod.flushTelemetryBounded();
  }
} catch (err) {
  if (flushTelemetryBounded !== undefined) await flushTelemetryBounded();
  if (err instanceof CliExitError) {
    if (err.silent) process.exit(1);
    if (isJson && !err.alreadyLogged) await recordJsonFatalIssue(err.message);
    emitFatalAndExit(err.message, err.details);
  }
  const msg = `Error executing agent-exec: ${err instanceof Error ? err.message : String(err)}`;
  if (isJson) await recordJsonFatalIssue(msg);
  emitFatalAndExit(msg);
}
