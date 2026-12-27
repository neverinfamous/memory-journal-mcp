/**
 * [INTENT]: Tool result inspection, error/sandbox-metrics sanitization, and error-envelope
 * token estimation helpers for audit entries.
 */

import { logger } from '../utils/logger.js'
import { isRecord } from '../utils/type-guards.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { scrubBoundedLogString } from '../utils/sanitize-value-helpers.js'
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
                    error = scrubBoundedLogString(errField, sanitizeErrorForLogging)
                }
            }
        } catch (err: unknown) {
            logger.debug('Tool result getter threw during audit inspection', {
                module: 'Audit',
                error: scrubBoundedLogString(err instanceof Error ? err.message : String(err), sanitizeErrorForLogging),
            })
        }
    }

    // Compute token estimate from result (uses WeakMap cache when metrics interceptor already computed it)
    if (computeTokens) {
        try {
            if (typeof result === 'object' && result !== null) {
                tokenEstimate = estimatePayloadTokens(result)
            } else if (typeof result === 'string') {
                tokenEstimate = estimateTokens(result, 'prose')
            }
        } catch (err: unknown) {
            logger.debug('Tool result token estimation threw during audit inspection', {
                module: 'Audit',
                error: scrubBoundedLogString(err instanceof Error ? err.message : String(err), sanitizeErrorForLogging),
            })
        }
    }

    let sandboxMetrics: SandboxAuditMetrics | undefined
    if (toolName !== undefined && isExecuteCodeAuditToolName(toolName)) {
        try {
            sandboxMetrics = extractSandboxMetricsFromResult(result)
        } catch (err: unknown) {
            logger.debug('Sandbox metrics extraction threw during audit inspection', {
                module: 'Audit',
                error: scrubBoundedLogString(err instanceof Error ? err.message : String(err), sanitizeErrorForLogging),
            })
        }
    }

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
