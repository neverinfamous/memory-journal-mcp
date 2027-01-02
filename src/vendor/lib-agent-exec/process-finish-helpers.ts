// @ts-nocheck
import path from 'node:path';
import type { ExecPayload } from './schema.js';
import { BUILT_INS, AUTONOMOUS_HEALING_MSG } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import { flushPendingTelemetry } from './telemetry-datadog.js';
import { dispatchProcessTelemetry, flushTelemetryBounded, recordExecutionEventLog, type ProcessTelemetryOptions } from './process-telemetry.js';
import { generateTraceId } from './telemetry-otlp.js';
import { analyzeExitCode1, isGracefulExitAnalysis, type ExitCodeAnalysis } from './exit-code-policy.js';

export interface ProcessFinalizeContext {
  payload: ExecPayload;
  cwd: string;
  cmd: string;
  isJson: boolean;
  spawnFailed?: boolean;
  timedOut: boolean;
  abortedInternally: boolean;
  startTimeMs: number;
  stdoutTail: string;
  stderrTail: string;
  envData: Record<string, unknown> | null;
  computedCode: number | null;
  signal: NodeJS.Signals | null;
  dispatchWebhook: (
    webhookTarget: string | string[] | undefined,
    webhookCode: number | null,
    signal: NodeJS.Signals | null,
    webhookSuccess: boolean,
    envData: Record<string, unknown> | null,
  ) => Promise<void>;
}

export async function runProcessFinalizeTelemetry(
  ctx: ProcessFinalizeContext,
): Promise<ExitCodeAnalysis | null> {
  const analysis = (!ctx.timedOut && !ctx.abortedInternally && ctx.signal === null && ctx.envData?.['status'] !== 'error' && ctx.computedCode === 1)
    ? analyzeExitCode1(ctx.payload, ctx.computedCode, ctx.stdoutTail, ctx.stderrTail)
    : null;
  const isGraceful = analysis !== null && isGracefulExitAnalysis(analysis);
  const telemetryCode = isGraceful ? 0 : ctx.computedCode;
  const webhookSuccess = isGraceful || ctx.computedCode === 0;
  const webhookTarget = webhookSuccess ? ctx.payload.onSuccess : ctx.payload.onFailure;
  const webhookCode = isGraceful ? 0 : ctx.computedCode;
  const hasWebhookTarget = webhookTarget !== undefined && webhookTarget.length > 0;
  const asyncTelemetry = process.env['AGENT_EXEC_TELEMETRY_ASYNC'] === '1';
  const telemetryOpts: ProcessTelemetryOptions = {
    payload: ctx.payload,
    cwd: ctx.cwd,
    cmd: ctx.cmd,
    status: telemetryCode === 0 ? 'success' : 'error',
    exitCode: telemetryCode,
    stdoutTail: ctx.stdoutTail,
    stderrTail: ctx.stderrTail,
    durationMs: Math.max(0, Date.now() - ctx.startTimeMs),
    timedOut: ctx.timedOut,
  };
  const traceId = generateTraceId();
  // [INTENT]: Persist local JSONL event logs synchronously even when async network telemetry is skipped.
  recordExecutionEventLog(telemetryOpts, traceId);
  const isWinBuiltInHint = !ctx.isJson && !isGraceful && ctx.computedCode !== null && ctx.computedCode !== 0 && !ctx.spawnFailed && process.platform === 'win32' && BUILT_INS.includes(ctx.cmd.toLowerCase());
  if (isWinBuiltInHint) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${ctx.cmd}' is a shell built-in, not an executable file. It should be routed through a system shell.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
  }
  // [INTENT]: Synchronous process.exit() in exitProcessJsonMode/exitProcessTextMode aborts unawaited sockets,
  // so skip dispatching doomed telemetry when AGENT_EXEC_TELEMETRY_ASYNC=1 has no webhook to await.
  if (asyncTelemetry && !hasWebhookTarget) {
    await flushTelemetryBounded();
    return analysis;
  }
  const telemetryPromise = dispatchProcessTelemetry({ ...telemetryOpts, traceId, skipEventLog: true });
  const pending: Promise<void>[] = [telemetryPromise, flushPendingTelemetry()];
  if (hasWebhookTarget) {
    pending.push(ctx.dispatchWebhook(webhookTarget, webhookCode, ctx.signal, webhookSuccess, ctx.envData));
  }
  await Promise.allSettled(pending);
  return analysis;
}

export function shouldSuppressRedundantExit(payload: ExecPayload, suppressCmds: ReadonlySet<string>): boolean {
  const rawCmdBase = payload.type === 'command' && typeof payload.command === 'string'
    ? path.basename(payload.command).replace(/\.(cmd|exe)$/i, '').toLowerCase() : '';
  return suppressCmds.has(rawCmdBase);
}
