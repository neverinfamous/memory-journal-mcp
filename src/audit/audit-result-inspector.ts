/**
 * [INTENT]: Tool result inspection, error/sandbox-metrics sanitization, and error-envelope
 * token estimation helpers for audit entries.
 */

import { isRecord } from '../utils/type-guards.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { estimatePayloadTokens, estimateTokens } from '../observability/token-estimator.js'
import {
    extractSandboxMetricsFromResult,
    type SandboxAuditMetrics,
} from '../observability/sandbox-metrics.js'
import { isExecuteCodeAuditToolName } from './audit-codemode-scope.js'

/** Inspect a tool result for audit success, sanitized error, token estimate, and sandbox metrics. */
export function inspectToolResult(
    result: unknown,
    computeTokens = true,
    toolName?: string
): {
    success: boolean
    error?: string
    tokenEstimate?: number
    sandboxMetrics?: SandboxAuditMetrics
} {
    let success = true
    let error: string | undefined
    let tokenEstimate: number | undefined

    if (isRecord(result)) {
        try {
            if (result['success'] === false) {
                success = false
                const errField = result['error']
                if (typeof errField === 'string') {
                    error = sanitizeErrorForLogging(sliceForLogScrub(errField))
                }
            }
        } catch {
            // Leave default success=true/error=undefined if a getter throws on result inspection
        }
    }

    // Compute token estimate from result (uses WeakMap cache when metrics interceptor already computed it)
    if (computeTokens) {
        if (typeof result === 'object' && result !== null) {
            tokenEstimate = estimatePayloadTokens(result)
        } else if (typeof result === 'string') {
            tokenEstimate = estimateTokens(result, 'prose')
        }
    }

    const sandboxMetrics =
        toolName !== undefined && isExecuteCodeAuditToolName(toolName)
            ? extractSandboxMetricsFromResult(result)
            : undefined

    return {
        success,
        ...(error !== undefined ? { error } : {}),
        ...(tokenEstimate !== undefined ? { tokenEstimate } : {}),
        ...(sandboxMetrics !== undefined ? { sandboxMetrics } : {}),
    }
}

/** Estimate JSON token count for a thrown error response envelope. */
export function estimateErrorTokens(sanitizedError: string): number {
    const errorResult = {
        success: false,
        error: sanitizedError,
        code: 'INTERNAL_ERROR',
        category: 'internal',
        recoverable: false,
    }
    const enriched = JSON.stringify({
        ...errorResult,
        _meta: { tokenEstimate: 0 },
    })
    return estimateTokens(enriched, 'json')
}
