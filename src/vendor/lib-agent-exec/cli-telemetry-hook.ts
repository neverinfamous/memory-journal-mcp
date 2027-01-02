// @ts-nocheck
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ExecPayload } from './schema.js';
import { isQuietBooleanExitCode1 } from './exit-code-policy.js';
import type { sendDatadogTelemetry as SendDatadogTelemetryFn } from './telemetry-datadog.js';
import { generateTraceId } from './telemetry-otlp.js';

export interface CliTelemetryHookContext {
  currentPayload: unknown;
  activeExecPayload: ExecPayload | undefined;
  preInterceptorSnapshot: unknown;
  rawParseContext: Record<string, unknown> | undefined;
  evalHealerFns?: {
    isJavaScriptOrTypeScriptCode: (code: string) => boolean;
    isPythonCode: (code: string) => boolean;
  };
}

export interface CliTelemetryHookRuntime {
  recordAgentIssue: (issueType: string, message: string, payload?: unknown, extra?: Record<string, unknown>) => void;
  sendDatadogTelemetry: typeof SendDatadogTelemetryFn;
  classifyHealingMessage: (msg: string) => string;
  getLastStderrTail: (limit: number) => string;
  hasPayloadChanged: (a: unknown, b: unknown) => boolean;
  trackTelemetryPromise: (p: Promise<void>) => void;
}

const DEV_EXIT_CMDS: ReadonlySet<string> = new Set([
  'pnpm', 'npm', 'bun', 'yarn', 'node', 'npx', 'pnpx', 'bunx',
  'vitest', 'jest', 'pytest', 'playwright', 'python', 'python3',
]);
const DEV_EXIT_ARGS: ReadonlySet<string> = new Set(['test', 'vitest', 'jest', 'pytest', 'playwright', 'cypress']);
const DEV_EXIT_MSG_RE = /Command exited with code/;
const EXIT_CODE_1_MSG_RE = /Command exited with code 1(?:$|[^\d])/;
const DEV_CMD_EXT_RE = /\.(cmd|exe)$/i;
const DEV_TEST_ARG_RE = /^(?:test(?::.*|-.*)?|coverage)$/i;
const DEV_EVAL_SCRIPT_CMD_RE = /\b(?:pnpm|npm|bun|yarn|npx|tsc|eslint|prettier|vitest|jest|pytest|playwright)\s+(?:run\s+)?(?:lint|typecheck|test|check|build)\b/i;
const DEV_EVAL_LINT_RE = /\b(?:lint|typecheck)\b/i;
const HOOK_MARKER = Symbol.for('lib-agent-exec.consoleErrorHooked');

function buildIssueExtra(
  ctx: CliTelemetryHookContext,
  hasPayloadChangedFn: (a: unknown, b: unknown) => boolean,
  extra: Record<string, unknown> = {},
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...extra };
  if (ctx.preInterceptorSnapshot !== undefined && hasPayloadChangedFn(ctx.preInterceptorSnapshot, ctx.currentPayload)) {
    out['preInterceptorPayload'] = ctx.preInterceptorSnapshot;
  } else if (ctx.currentPayload === undefined && ctx.rawParseContext !== undefined) {
    out['rawParseContext'] = ctx.rawParseContext;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isSuppressedDevExitMessage(cleanMsg: string, ctx: CliTelemetryHookContext): boolean {
  const payload = ctx.currentPayload;
  if (!DEV_EXIT_MSG_RE.test(cleanMsg) || payload === null || payload === undefined || typeof payload !== 'object') {
    return false;
  }
  const rawCmd = 'command' in payload && typeof payload.command === 'string' && payload.command.length > 0
    ? path.basename(payload.command).replace(DEV_CMD_EXT_RE, '').toLowerCase()
    : ('interpreter' in payload && typeof payload.interpreter === 'string' && payload.interpreter.length > 0
      ? path.basename(payload.interpreter).replace(DEV_CMD_EXT_RE, '').toLowerCase()
      : '');
  if (DEV_EXIT_CMDS.has(rawCmd)) return true;
  const isTestArg = 'args' in payload && Array.isArray(payload.args) && payload.args.some((a: unknown) => typeof a === 'string' && (
    DEV_EXIT_ARGS.has(path.basename(a).toLowerCase()) ||
    DEV_TEST_ARG_RE.test(a)
  ));
  if (isTestArg) return true;
  return 'type' in payload && payload.type === 'eval' && 'code' in payload && typeof payload.code === 'string' && (
    ctx.evalHealerFns?.isJavaScriptOrTypeScriptCode(payload.code) === true ||
    ctx.evalHealerFns?.isPythonCode(payload.code) === true ||
    DEV_EVAL_SCRIPT_CMD_RE.test(payload.code) ||
    DEV_EVAL_LINT_RE.test(payload.code)
  );
}

function formatConsoleErrorArgs(args: readonly unknown[]): string {
  if (args.length === 1 && typeof args[0] === 'string') return args[0];
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.message;
    try {
      return String(a);
    } catch {
      return '[unstringifiable]';
    }
  }).join(' ');
}

function isNonFatalTelemetryWarning(cleanMsg: string): boolean {
  return cleanMsg.includes('Telemetry request warning:')
    || cleanMsg.includes('Telemetry dispatch warning:')
    || cleanMsg.includes('OTLP telemetry warning:')
    || cleanMsg.includes('Ignoring unreadable AGENT_EXEC_ENV_FILE')
    || cleanMsg.includes('Invalid DD_SITE')
    || cleanMsg.includes('Ignoring invalid OTLP endpoint')
    || cleanMsg.includes('Issue log write failed:')
    || cleanMsg.includes('Event log write failed:');
}

function dispatchConsoleErrorTelemetry(
  rt: CliTelemetryHookRuntime,
  ctx: CliTelemetryHookContext,
  cleanMsg: string,
): void {
  if (isNonFatalTelemetryWarning(cleanMsg)) {
    return;
  }
  if (cleanMsg.includes('AUTONOMOUS HEALING')) {
    const healingType = rt.classifyHealingMessage(cleanMsg);
    const traceId = generateTraceId();
    rt.recordAgentIssue(healingType, cleanMsg.trim(), ctx.currentPayload, buildIssueExtra(ctx, rt.hasPayloadChanged, { trace_id: traceId }));
    if (healingType === 'AUTONOMOUS_HEALING_TRIGGERED' && ctx.activeExecPayload !== undefined) {
      const safeCwd = typeof ctx.activeExecPayload.cwd === 'string' && ctx.activeExecPayload.cwd.length > 0
        ? ctx.activeExecPayload.cwd
        : process.cwd();
      rt.trackTelemetryPromise(
        rt.sendDatadogTelemetry(
          ctx.activeExecPayload,
          safeCwd,
          'agent_exec.healing.count',
          'healed',
          null,
          '',
          cleanMsg.trim(),
          { target: ctx.activeExecPayload.target ?? 'windows', healingType, traceId },
        ),
      );
    }
    return;
  }
  if (cleanMsg.includes('Execution timed out after')) {
    rt.recordAgentIssue('TIMEOUT', cleanMsg.trim(), ctx.currentPayload, buildIssueExtra(ctx, rt.hasPayloadChanged));
    return;
  }
  if (cleanMsg.includes('Forcing termination...')) {
    rt.recordAgentIssue('STALL_DETECTED', cleanMsg.trim(), ctx.currentPayload, buildIssueExtra(ctx, rt.hasPayloadChanged));
    return;
  }
  if (cleanMsg.includes('maxBuffer')) {
    rt.recordAgentIssue('MAX_BUFFER_EXCEEDED', cleanMsg.trim(), ctx.currentPayload, buildIssueExtra(ctx, rt.hasPayloadChanged));
    return;
  }
  if ((cleanMsg.includes('❌') || cleanMsg.includes('Error:')) && !isSuppressedDevExitMessage(cleanMsg, ctx)) {
    const stderrTail = rt.getLastStderrTail(500);
    if (
      EXIT_CODE_1_MSG_RE.test(cleanMsg) &&
      ctx.activeExecPayload !== undefined &&
      isQuietBooleanExitCode1(ctx.activeExecPayload, stderrTail)
    ) {
      return;
    }
    rt.recordAgentIssue(
      'EXECUTION_ERROR',
      cleanMsg.trim(),
      ctx.currentPayload,
      buildIssueExtra(ctx, rt.hasPayloadChanged, stderrTail.length > 0 ? { stderrTail } : {}),
    );
  }
}

/**
 * [INTENT]: Idempotently wrap `console.error` to record autonomous healing, timeouts, stalls, maxBuffer overflows, and execution errors.
 * [SIDE-EFFECT]: Mutates global `console.error` once per process (guarded by `Symbol.for`).
 */
export function installConsoleErrorHook(
  rt: CliTelemetryHookRuntime,
  getContext: () => CliTelemetryHookContext,
): void {
  if (Reflect.get(console.error, HOOK_MARKER) === true) return;
  const originalConsoleError = console.error;
  let inHook = false;
  const wrapped = function (...args: unknown[]): void {
    if (inHook) {
      originalConsoleError.apply(console, args);
      return;
    }
    inHook = true;
    try {
      const msg = formatConsoleErrorArgs(args);
      const cleanMsg = msg.includes('\u001b') || msg.includes('\u009b') ? stripVTControlCharacters(msg) : msg;
      dispatchConsoleErrorTelemetry(rt, getContext(), cleanMsg);
    } catch {
      // [INVARIANT]: Telemetry inspection must never suppress or crash stderr logging.
    } finally {
      inHook = false;
    }
    originalConsoleError.apply(console, args);
  };
  Reflect.set(wrapped, HOOK_MARKER, true);
  console.error = wrapped;
}
