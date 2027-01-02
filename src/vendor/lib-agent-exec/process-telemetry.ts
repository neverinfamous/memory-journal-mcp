// @ts-nocheck
import { appendExecutionEventLog, recordAgentIssue } from './issue-log.js';
import { redactTelemetryText } from './redaction.js';
import type { ExecPayload } from './schema.js';
import { flushPendingTelemetry, hasPendingTelemetry, resolveRepoTag, resolveTelemetryTimeoutMs, sanitizeCommandTag, sanitizeTagValue, sendDatadogTelemetry, trackTelemetryPromise } from './telemetry-datadog.js';
import { generateTraceId, normalizeDurationMs, normalizeTraceId } from './telemetry-otlp.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import { recordTestReceiptBestEffort } from './test-receipt-recorder.js';

export interface ProcessTelemetryOptions {
  payload: ExecPayload;
  cwd: string;
  cmd: string;
  status: 'success' | 'error';
  exitCode: number | null;
  stdoutTail: string;
  stderrTail: string;
  durationMs: number;
  timedOut: boolean;
  traceId?: string;
  skipEventLog?: boolean;
}

/**
 * [INTENT]: Resolve logical command name from payload so WSL2/shell wrappers do not collapse distinct commands.
 */
export function resolveLogicalCommand(payload: ExecPayload, fallbackCmd: string): string {
  if (payload.type === 'command' && typeof payload.command === 'string' && payload.command.trim().length > 0) {
    return payload.command.trim();
  }
  if (payload.type !== 'command') return payload.type;
  return fallbackCmd;
}

/**
 * [INTENT]: Bound telemetry flush during crash/fatal exits so network stalls never hang process termination.
 */
export async function flushTelemetryBounded(timeoutMs?: number): Promise<void> {
  if (!hasPendingTelemetry()) return;
  const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(timeoutMs, 5000)
    : resolveTelemetryTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      flushPendingTelemetry(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, effectiveTimeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * [INTENT]: Append synchronous execution event JSONL when `AGENT_EXEC_EVENTS_LOG` is configured.
 * [SIDE-EFFECT]: Unconditionally invokes `recordTestReceiptBestEffort(opts)` before checking `AGENT_EXEC_EVENTS_LOG`.
 */
export function recordExecutionEventLog(opts: ProcessTelemetryOptions, traceId: string): void {
  recordTestReceiptBestEffort(opts);
  if (!process.env['AGENT_EXEC_EVENTS_LOG']?.trim()) return;
  const logicalCmd = resolveLogicalCommand(opts.payload, opts.cmd);
  const target = opts.payload.target ?? 'windows';
  const safeDurationMs = normalizeDurationMs(opts.durationMs);
  const validTraceId = normalizeTraceId(traceId);
  appendExecutionEventLog({
    timestamp: new Date().toISOString(),
    agent_exec_status: opts.status,
    repo: resolveRepoTag(opts.cwd),
    command: sanitizeCommandTag(logicalCmd, opts.payload.type),
    target: sanitizeTagValue(target, 'windows'),
    exit_code: opts.exitCode,
    ...(safeDurationMs !== undefined ? { duration_ms: safeDurationMs } : {}),
    ...(opts.timedOut ? { timed_out: true } : {}),
    ...(validTraceId !== undefined ? { trace_id: validTraceId } : {}),
    message: redactTelemetryText(`Command executed: ${logicalCmd} (status=${opts.status}, exit=${String(opts.exitCode)})`),
  });
}

/**
 * [INTENT]: Emit command telemetry (Datadog + OTLP) and optional execution event JSONL with correlated trace_id.
 */
export function dispatchProcessTelemetry(opts: ProcessTelemetryOptions): Promise<void> {
  const traceId = opts.traceId ?? generateTraceId();
  const logicalCmd = resolveLogicalCommand(opts.payload, opts.cmd);
  const target = opts.payload.target ?? 'windows';
  if (opts.skipEventLog !== true) {
    recordExecutionEventLog(opts, traceId);
  }
  return sendDatadogTelemetry(
    opts.payload,
    opts.cwd,
    'agent_exec.command.count',
    opts.status,
    opts.exitCode,
    opts.stdoutTail,
    opts.stderrTail,
    {
      durationMs: opts.durationMs,
      target,
      command: logicalCmd,
      timedOut: opts.timedOut,
      traceId,
    },
  );
}

/**
 * [INTENT]: Record and emit autonomous-healing telemetry for transient `wsl.exe` exit-255 retries.
 */
export function reportWslRetryTelemetry(payload: ExecPayload, cwd: string, isJson: boolean): void {
  if (isJson) {
    const traceId = generateTraceId();
    const healMsg = "🛠️ AUTONOMOUS HEALING: 'wsl.exe' exited with code 255; automatically retrying command in WSL2 after 500ms...";
    recordAgentIssue('AUTONOMOUS_HEALING_TRIGGERED', healMsg, payload, { trace_id: traceId });
    trackTelemetryPromise(
      sendDatadogTelemetry(payload, cwd, 'agent_exec.healing.count', 'healed', null, '', healMsg, {
        target: payload.target ?? 'windows',
        healingType: 'AUTONOMOUS_HEALING_TRIGGERED',
        traceId,
      }),
    );
    return;
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'wsl.exe' exited with code 255 (transient WSL VM startup/pipe issue).${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically retrying command in WSL2 after 500ms... (Frictionless Recovery)${ANSI_RESET}`);
}
