// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getAgentExecReadmeUrl } from './resolver-flag.js';
import {
  applyCliOverrides, collectPluginPaths, loadPayloadContent, registerPayloadCleanup, resolveRawPayloadArg,
} from './cli-payload-loader.js';
import { sanitizeBannerToken } from './ansi.js';
import type { AgentExecCliArgs, ExecPayload } from './schema.js';
import {
  clonePayloadShallow, formatUnknownOptionMessage, getMaxPayloadBytes, hasTopLevelCliFlag,
  loadWorkspacePlugins, normalizeTopLevelVersionArg,
  printVersionAndExit, resolveAndValidateCwd, splitRawCommandInvocation,
} from './cli-loader.js';
import {
  CliExitError, STRICT_CLI_OPTIONS, isCliExitError, parseOrHealRawPayload, recordJsonFatalIssue,
} from './cli-runner-helpers.js';

let payloadPath = '';
let readStdinJson = false;
let hasExplicitPayloadFlag = false;
let interceptorsPaths: string[] = [];
let parsedFlags: AgentExecCliArgs = {};
let positionals: string[] = [];
const cliArgv = process.argv.slice(2);
let isJson = hasTopLevelCliFlag(cliArgv, (tok) => tok === '--json');

function fatalError(msg: string, details?: readonly string[], alreadyLogged = false, preformatted = false): never {
  throw new CliExitError(msg, isJson, false, alreadyLogged, preformatted, details);
}

function failCli(message: string, jsonFlag: boolean, alreadyLogged = false, preformatted = false, details?: readonly string[]): never {
  throw new CliExitError(message, jsonFlag, false, alreadyLogged, preformatted, details);
}

function emitFatalAndExit(msg: string, details?: readonly string[], preformatted = false): never {
  if (isJson) {
    console.log(JSON.stringify({ status: 'error', message: msg, details }));
  } else {
    // [BOUNDARY]: preformatted = true bypasses sanitizeBannerToken and prefixing; callers must pre-sanitize untrusted tokens before calling fatalError/emitFatalAndExit.
    console.error(preformatted ? msg : `❌ Error: ${sanitizeBannerToken(msg)}`);
    if (details) {
      for (const d of details) console.error(`  - ${sanitizeBannerToken(d)}`);
    }
  }
  process.exit(1);
}

try {
  const rawArgv = normalizeTopLevelVersionArg(cliArgv);
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    const { flagArgs, rawPositionals } = splitRawCommandInvocation(rawArgv);
    const parsed = parseArgs({ args: flagArgs, options: STRICT_CLI_OPTIONS, strict: true, allowPositionals: rawPositionals === null });
    values = parsed.values;
    positionals = rawPositionals ?? parsed.positionals;
    if (values['json'] === true) isJson = true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Unknown option')) {
      fatalError(formatUnknownOptionMessage(msg, isJson, getAgentExecReadmeUrl()), undefined, false, !isJson);
    }
    throw err;
  }
  if (values['version'] === true) {
    printVersionAndExit(isJson, import.meta.url);
  }
  if (values['help'] === true) {
    const { showHelp } = await import('./help.js');
    showHelp(isJson);
  }
  const hasCandidateInput = typeof values['base64'] === 'string'
    || typeof values['payload'] === 'string'
    || typeof values['payloadPath'] === 'string'
    || values['stdin-json'] === true
    || positionals.some(p => p.trim().length > 0);
  if (!hasCandidateInput) {
    const { showUsageError } = await import('./help.js');
    showUsageError('Missing path to JSON payload file.', isJson);
    process.exit(1);
  }
  // [INTENT]: Reject blank payload flags before agentExecCliArgsSchema.safeParse so error messages match bin/agent-exec.ts and skip eager Zod import.
  if (typeof values['base64'] === 'string' && values['base64'].trim().length === 0) {
    fatalError('Invalid --base64 value: must not be empty.');
  }
  if (typeof values['payload'] === 'string' && values['payload'].trim().length === 0) {
    fatalError('Invalid --payload value: must not be empty.');
  }
  if (typeof values['payloadPath'] === 'string' && values['payloadPath'].trim().length === 0) {
    fatalError('Invalid --payloadPath value: must not be empty.');
  }
  if (Object.keys(values).length > 0) {
    const { agentExecCliArgsSchema } = await import('./schema.js');
    const parsed = agentExecCliArgsSchema.safeParse(values);
    if (!parsed.success) {
      fatalError(parsed.error.message);
    }
    parsedFlags = parsed.data;
  }
  if (parsedFlags['stdin-json'] === true) {
    if (
      parsedFlags.base64 !== undefined
      || parsedFlags.payload !== undefined
      || parsedFlags.payloadPath !== undefined
      || positionals.length > 0
    ) {
      fatalError('Flag --stdin-json cannot be combined with --base64, --payload, --payloadPath, or positional arguments.');
    }
    readStdinJson = true;
    hasExplicitPayloadFlag = true;
  } else {
    payloadPath = await resolveRawPayloadArg({ ...parsedFlags, json: isJson }, positionals, failCli);
    hasExplicitPayloadFlag = parsedFlags.payload !== undefined || parsedFlags.payloadPath !== undefined;
  }
  interceptorsPaths = collectPluginPaths(parsedFlags);
} catch (err: unknown) {
  if (err instanceof CliExitError) {
    if (err.silent) process.exit(1);
    if (isJson && !err.alreadyLogged) {
      const { recordAgentIssue } = await import('./issue-log.js');
      recordAgentIssue('EXECUTION_ERROR', err.message);
    }
    emitFatalAndExit(err.message, err.details, err.preformatted);
  }
  const { showUsageError } = await import('./help.js');
  showUsageError(err instanceof Error ? err.message : String(err), isJson);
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

  let payloadStr: string;
  let isFile = false;
  let absPayloadForExt = '';
  let preParsed: Record<string, unknown> | undefined;
  if (readStdinJson) {
    const { readBoundedStdinPayload } = await import('./stdin-payload.js');
    try {
      const stdinBuf = await readBoundedStdinPayload(getMaxPayloadBytes());
      payloadStr = utilsMod.decodePayloadBuffer(stdinBuf);
    } catch (err: unknown) {
      fatalError(err instanceof Error ? err.message : String(err));
    }
  } else {
    const loaded = loadPayloadContent(payloadPath, positionals, isJson, utilsMod, failCli, isCliExitError, hasExplicitPayloadFlag);
    payloadStr = loaded.content;
    isFile = loaded.isFileOnDisk;
    absPayloadForExt = loaded.absPayloadPath;
    preParsed = loaded.preParsed;
  }
  const rawPayload: unknown = preParsed !== undefined
    ? preParsed
    : await parseOrHealRawPayload({
      payloadContent: payloadStr,
      isFileOnDisk: isFile,
      payloadPath,
      absPayloadPath: absPayloadForExt,
      positionals,
      isJson,
      hasExplicitPayloadFlag,
      isStdinJson: readStdinJson,
      onRawParseContext: (ctx) => { rawParseContext = ctx; },
      failCli,
      onSilentExit: () => { throw new CliExitError('', isJson, true); },
    });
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
  isJson = isJson || Boolean(payload.expectJsonEnvelope);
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
    (resolvedPath) => fatalError(`Interceptor plugin not found: ${resolvedPath}`),
  );
  if (payload.type === 'eval') {
    evalHealerFns = await import('./eval-healer.js');
  }
  applyCliOverrides(payload, parsedFlags, isJson, normalizeTarget, failCli);

  activeExecPayload = payload;
  currentPayload = payload;
  preInterceptorSnapshot = clonePayloadShallow(payload);

  registerPayloadCleanup(isFile, absPayloadForExt, payload, utilsMod.errorCodeOf);

  const cwd = resolveAndValidateCwd(payload, (badCwd) => fatalError(`The provided cwd '${badCwd}' does not exist or is not a directory.`));
  const { cmd, args, tempScriptPath, envOverrides, resolvedCwd } = buildCommand(payload, cwd, isJson, (msg) => fatalError(msg), () => { throw new CliExitError('', isJson, true); });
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
    if (isJson && !err.alreadyLogged) await recordJsonFatalIssue(err.message, activeExecPayload ?? currentPayload, preInterceptorSnapshot);
    emitFatalAndExit(err.message, err.details, err.preformatted);
  }
  const msg = `Error executing agent-exec: ${err instanceof Error ? err.message : String(err)}`;
  if (isJson) await recordJsonFatalIssue(msg, activeExecPayload ?? currentPayload, preInterceptorSnapshot);
  emitFatalAndExit(msg);
}
