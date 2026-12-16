/**
 * Memory Journal MCP Server - Progress Notification Utilities
 *
 * Utilities for sending MCP progress notifications during long-running operations.
 * Follows MCP 2025-11-25 specification for notifications/progress.
 */

import { logger } from './logger.js'
import { getRequestContext } from './request-context.js'

/**
 * Minimal interface for sending MCP notifications.
 * Uses structural typing to avoid importing the deprecated Server class.
 */
export interface NotificationSender {
    notification(notification: {
        method: 'notifications/progress'
        params: {
            progressToken: string | number
            progress: number
            total?: number
            message?: string
        }
    }): Promise<void>
}

/** Progress token from client request _meta */
export type ProgressToken = string | number

/** Context required to send progress notifications */
export interface ProgressContext {
    /** Object with notification method for sending progress updates */
    server: NotificationSender
    /** Progress token from request _meta (if client requested progress) */
    progressToken?: ProgressToken
}

/** Optional linear scaling range for sub-step batch progress reporters. */
export interface BatchProgressScale {
    start: number
    end: number
    total: number
    finalMessage?: string
}

const NOOP_BATCH_REPORTER = (): Promise<void> => Promise.resolve()

/**
 * Send a progress notification to the client.
 *
 * Only sends if a progressToken was provided in the original request.
 * Silently no-ops if no token was provided.
 *
 * @param ctx - Progress context with server and optional token
 * @param progress - Current progress value (e.g., items processed)
 * @param total - Optional total value for percentage calculation
 * @param message - Optional human-readable status message
 */
export async function sendProgress(
    ctx: ProgressContext | undefined,
    progress: number,
    total?: number,
    message?: string
): Promise<void> {
    const effectiveCtx = ctx ?? getRequestContext()?.progress
    if (effectiveCtx === undefined) return
    if (effectiveCtx.progressToken === undefined) return
    if (typeof effectiveCtx.progressToken === 'number' && !Number.isFinite(effectiveCtx.progressToken)) {
        return
    }
    if (typeof progress !== 'number' || !Number.isFinite(progress)) return

    const validTotal = total !== undefined && Number.isFinite(total) ? total : undefined

    try {
        const notification = {
            method: 'notifications/progress' as const,
            params: {
                progressToken: effectiveCtx.progressToken,
                progress,
                ...(validTotal !== undefined && { total: validTotal }),
                ...(message !== undefined && message !== '' && { message }),
            },
        }

        await effectiveCtx.server.notification(notification)
    } catch (err: unknown) {
        // Non-critical: progress notifications are best-effort
        // Don't let notification failures break the operation
        logger.debug('Progress notification delivery failed', {
            module: 'PROGRESS',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

/**
 * Create a progress reporter function for batch operations.
 *
 * @param ctx - Progress context
 * @param total - Total number of items to process
 * @param throttle - Report every N items (default: 10)
 * @param scale - Optional linear scaling range to keep parent total constant
 * @returns Async function to call on each item processed
 */
export function createBatchProgressReporter(
    ctx: ProgressContext | undefined,
    total: number,
    throttle = 10,
    scale?: BatchProgressScale
): (current: number, message?: string) => Promise<void> {
    const effectiveCtx = ctx ?? getRequestContext()?.progress
    if (effectiveCtx?.progressToken === undefined || !Number.isFinite(total) || total <= 0) {
        return NOOP_BATCH_REPORTER
    }
    const safeThrottle = Number.isFinite(throttle) && throttle > 0 ? throttle : 1
    let lastReported = 0

    return async (current: number, message?: string) => {
        if (!Number.isFinite(current) || current <= lastReported) return
        // Report progress at throttle intervals or at completion
        if (current - lastReported >= safeThrottle || current >= total) {
            const isComplete = current >= total
            if (scale !== undefined) {
                const mappedProgress = isComplete
                    ? scale.end
                    : scale.start + ((scale.end - scale.start) * current) / total
                const mappedMessage =
                    isComplete && scale.finalMessage !== undefined ? scale.finalMessage : message
                await sendProgress(effectiveCtx, mappedProgress, scale.total, mappedMessage)
            } else {
                await sendProgress(effectiveCtx, Math.min(current, total), total, message)
            }
            lastReported = current
        }
    }
}
