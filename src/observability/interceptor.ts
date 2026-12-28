/**
 * Metrics Interceptor
 *
 * Wraps a tool handler invocation to capture:
 *   - Wall-clock duration (using performance.now())
 *   - Input token estimate (from serialized args)
 *   - Output token estimate (from serialized result)
 *   - Error detection ({success: false} shape or thrown exceptions)
 *
 * Design rules:
 *   - NEVER throws from metrics recording — accumulator/recorder errors are caught and logged via logger.error/logger.debug (handler exceptions re-throw unchanged)
 *   - ALWAYS returns the original handler result unchanged
 *   - Does NOT mutate the result (token injection happens separately in callTool)
 */

import { performance } from 'node:perf_hooks'
import { estimatePayloadTokens } from './token-estimator.js'
import { extractSandboxMetricsFromResult } from './sandbox-metrics.js'
import type { MetricsAccumulator } from './metrics.js'
import { logger } from '../utils/logger.js'
import { logAgentIssue } from '../utils/issue-logger.js'
import { getAuthContext } from '../auth/auth-context.js'
import { isSilentTeamProbeActive } from '../codemode/rpc-context.js'
import { isRecord } from '../utils/type-guards.js'

/** Handler function signature that the interceptor wraps */
export type ToolHandlerFn = (args: Record<string, unknown>) => Promise<unknown>

/**
 * Detect whether a tool result is a structured error response.
 * Matches the {success: false, error: string} shape used by formatHandlerError().
 */
function isErrorResult(result: unknown): boolean {
    if (!isRecord(result)) return false
    return result['success'] === false && typeof result['error'] === 'string'
}

function recordMetricsUser(accumulator: MetricsAccumulator): void {
    try {
        const sub = getAuthContext()?.claims?.sub
        if (sub !== undefined && sub !== '') accumulator.recordUser(sub)
    } catch (err) {
        logger.debug('Failed to record metrics user', {
            module: 'Metrics',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

function recordInvocationMetrics(
    accumulator: MetricsAccumulator,
    toolName: string,
    durationMs: number,
    args: Record<string, unknown>,
    getOutputTokens: () => number,
    isError: boolean,
    errorContext: 'error' | 'result'
): void {
    try {
        accumulator.record({
            toolName,
            durationMs,
            inputTokens: estimatePayloadTokens(args),
            outputTokens: getOutputTokens(),
            isError,
        })
    } catch (err) {
        const msg =
            errorContext === 'error'
                ? 'Accumulator failed to record metrics error'
                : 'Accumulator failed to record metrics:'
        logger.error(msg, {
            module: 'Metrics',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

const NOT_FOUND_THROTTLE_WINDOW_MS = 60_000
const NOT_FOUND_MAX_WRITES_PER_WINDOW = 3
const NOT_FOUND_THROTTLED_TOOLS = new Set(['get_entry_by_id', 'team_get_entry_by_id'])
const notFoundIssueTimestamps = new Map<string, number[]>()

function isResourceNotFoundErrorResult(result: unknown): boolean {
    return isRecord(result) && result['code'] === 'RESOURCE_NOT_FOUND'
}

function shouldThrottleNotFoundIssue(toolName: string, result: unknown): boolean {
    if (!NOT_FOUND_THROTTLED_TOOLS.has(toolName) || !isResourceNotFoundErrorResult(result)) {
        return false
    }
    const now = Date.now()
    const cutoff = now - NOT_FOUND_THROTTLE_WINDOW_MS
    const recent = (notFoundIssueTimestamps.get(toolName) ?? []).filter((ts) => ts >= cutoff)
    if (recent.length >= NOT_FOUND_MAX_WRITES_PER_WINDOW) {
        notFoundIssueTimestamps.set(toolName, recent)
        return true
    }
    recent.push(now)
    notFoundIssueTimestamps.set(toolName, recent)
    return false
}

function reportToolErrorIssue(
    toolName: string,
    args: Record<string, unknown>,
    result: unknown
): void {
    try {
        if (shouldThrottleNotFoundIssue(toolName, result)) return
        const errField = isRecord(result) ? result['error'] : undefined
        const errorMessage = typeof errField === 'string' ? errField : JSON.stringify(errField)
        logAgentIssue({
            source: 'MCP',
            action: toolName,
            input: args,
            error: errorMessage,
        })
    } catch (err) {
        logger.debug('Failed to log agent error issue', {
            module: 'Metrics',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

/**
 * Wrap a tool handler with metrics collection.
 *
 * @param toolName  - Name of the tool being intercepted
 * @param handler   - The original tool handler function
 * @param accumulator - The MetricsAccumulator to record into
 * @returns A new async function with identical signature that records metrics
 * [SIDE-EFFECT] Persists `logAgentIssue` errors with a 3-per-60s `RESOURCE_NOT_FOUND` throttle on `get_entry_by_id`/`team_get_entry_by_id`; `isSilentTeamProbeActive()` suppresses error metrics and `reportToolErrorIssue` only for returned `RESOURCE_NOT_FOUND` results (not thrown exceptions or other tool errors).
 */
export function wrapWithMetrics(
    toolName: string,
    handler: ToolHandlerFn,
    accumulator: MetricsAccumulator
): ToolHandlerFn {
    return async (args: Record<string, unknown>): Promise<unknown> => {
        const start = performance.now()
        recordMetricsUser(accumulator)

        let result: unknown
        let isError: boolean
        try {
            result = await handler(args)
            isError = isErrorResult(result)
        } catch (err) {
            const durationMs = Math.round(performance.now() - start)
            recordInvocationMetrics(accumulator, toolName, durationMs, args, () => 0, true, 'error')
            try {
                logAgentIssue(
                    {
                        source: 'MCP',
                        action: toolName,
                        input: args,
                        error: err instanceof Error ? err.message : String(err),
                    },
                    err
                )
            } catch (logErr) {
                logger.debug('Failed to log agent exception issue', {
                    module: 'Metrics',
                    error: logErr instanceof Error ? logErr.message : String(logErr),
                })
            }
            throw err
        }

        const durationMs = Math.round(performance.now() - start)
        const suppressSilentProbe =
            isError && isSilentTeamProbeActive() && isResourceNotFoundErrorResult(result)
        recordInvocationMetrics(
            accumulator,
            toolName,
            durationMs,
            args,
            () => estimatePayloadTokens(result),
            suppressSilentProbe ? false : isError,
            'result'
        )
        if (toolName === 'mj_execute_code') {
            try {
                const sandboxMetrics = extractSandboxMetricsFromResult(result)
                if (sandboxMetrics !== undefined) {
                    accumulator.recordSandboxExecution(sandboxMetrics)
                }
            } catch (err) {
                logger.error('Accumulator failed to record sandbox metrics', {
                    module: 'Metrics',
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
        if (isError && !suppressSilentProbe) {
            reportToolErrorIssue(toolName, args, result)
        }
        return result
    }
}
