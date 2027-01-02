/**
 * Centralized Error Helpers for Memory Journal MCP
 *
 * Provides consistent error formatting across all tool handlers.
 * All errors return structured responses instead of throwing
 * uncaught exceptions.
 */

import { ZodError } from 'zod'
import { MemoryJournalMcpError } from '../types/errors.js'
import type { ErrorResponse } from '../types/error-types.js'
import { matchSuggestion } from './errors/suggestions.js'
import { SENSITIVE_KEY_RE, sanitizeErrorForLogging } from './security-utils.js'
import {
    isCrossRealmDate,
    isCrossRealmError,
    MAX_LOG_SCRUB_ARRAY_ITEMS,
    MAX_LOG_SCRUB_OBJECT_KEYS,
    MAX_LOG_SCRUB_TOTAL_NODES,
    redactUrlPassword,
    type ScrubBudget,
    scrubBoundedLogString,
    tryResolveToJson,
} from './sanitize-value-helpers.js'
import { createNullProtoRecord, isRecord } from './type-guards.js'
import { getRequestContext } from './request-context.js'

const AUTONOMOUS_HEALING_PREFIX = '🛠️ AUTONOMOUS HEALING: '
const HEALING_BANNER_ERROR_KEYS = ['error', 'suggestion'] as const

function cloneWithoutForbiddenKeys(src: Record<string, unknown>): Record<string, unknown> {
    const out = createNullProtoRecord()
    for (const key in src) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        if (Object.hasOwn(src, key)) out[key] = src[key]
    }
    return out
}

/**
 * Strips the `🛠️ AUTONOMOUS HEALING: ` prefix when `--no-agent-healing` is active.
 */
export function stripHealingBannerIfDisabled(
    message: string,
    healingEnabled = getRequestContext()?.agentHealing !== false
): string {
    if (healingEnabled) return message
    return message.includes(AUTONOMOUS_HEALING_PREFIX)
        ? message.replaceAll(AUTONOMOUS_HEALING_PREFIX, '')
        : message
}

/**
 * Strips the `🛠️ AUTONOMOUS HEALING: ` prefix from structured `{ success: false }` error payloads
 * (`error`, `suggestion`, `aggregated_errors[].message`) when `--no-agent-healing` is active.
 */
export function stripHealingBannerFromErrorObject(
    value: unknown,
    healingEnabled = getRequestContext()?.agentHealing !== false
): unknown {
    if (
        healingEnabled ||
        !isRecord(value) ||
        !Object.hasOwn(value, 'success') ||
        value['success'] !== false
    ) {
        return value
    }
    let next: Record<string, unknown> | undefined
    for (const k of HEALING_BANNER_ERROR_KEYS) {
        if (!Object.hasOwn(value, k) || typeof value[k] !== 'string') continue
        const stripped = stripHealingBannerIfDisabled(value[k], false)
        if (stripped !== value[k]) {
            next ??= cloneWithoutForbiddenKeys(value)
            next[k] = stripped
        }
    }
    if (Object.hasOwn(value, 'aggregated_errors') && Array.isArray(value['aggregated_errors'])) {
        const agg = value['aggregated_errors']
        let nextAgg: unknown[] | undefined
        for (let i = 0; i < agg.length; i++) {
            const item: unknown = agg[i]
            if (!isRecord(item) || !Object.hasOwn(item, 'message') || typeof item['message'] !== 'string') {
                continue
            }
            const stripped = stripHealingBannerIfDisabled(item['message'], false)
            if (stripped === item['message']) continue
            nextAgg ??= agg.slice()
            const clonedItem = cloneWithoutForbiddenKeys(item)
            clonedItem['message'] = stripped
            nextAgg[i] = clonedItem
        }
        if (nextAgg !== undefined) {
            next ??= cloneWithoutForbiddenKeys(value)
            next['aggregated_errors'] = nextAgg
        }
    }
    return next ?? value
}

const MAX_ERROR_DETAILS_SCRUB_DEPTH = 6
// [INVARIANT] Require non-word boundary before Windows drive letters and reject `://` schemes
// so MCP/web URIs like `memory://briefing/<repo>` and `https://...` are never corrupted.
export const HOST_FILESYSTEM_PATH_RE =
    /(?<![\w]:\/\/)(?:(?<![\w])[A-Za-z]:(?:\\|\/(?!\/))[\w./\\-]+|\\\\[\w.-]+\\[\w./\\-]+|(?<![\w:/])\/(?:Users|home|var|tmp|private|etc|opt|mnt|root|app|data|srv)\/[\w./-]+)/g

function scrubObjectRecord(
    value: object,
    depth: number,
    seen: WeakSet<object>,
    budget: ScrubBudget = { count: 0 }
): Record<string, unknown> {
    if (depth === 0 && !isCrossRealmError(value)) {
        const jsonRes = tryResolveToJson(value)
        if (jsonRes.resolved) {
            const inner = scrubDetailsValue(jsonRes.value, depth + 1, seen, budget)
            if (isRecord(inner)) {
                return inner
            }
            const wrapped = createNullProtoRecord()
            wrapped['value'] = inner
            return wrapped
        }
    }
    const out = createNullProtoRecord()
    if (isCrossRealmError(value)) {
        out['name'] = scrubBoundedLogString(value.name, sanitizeErrorForLogging)
        out['message'] = sanitizeErrorMessageForResponse(value.message)
    }
    if (isRecord(value)) {
        let count = 0
        let extra = 0
        for (const k in value) {
            if (!Object.hasOwn(value, k)) continue
            const v = value[k]
            if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON' || typeof v === 'function') {
                continue
            }
            if (count >= MAX_LOG_SCRUB_OBJECT_KEYS) {
                extra++
                continue
            }
            count++
            const safeKey = scrubBoundedLogString(k, sanitizeErrorForLogging)
            out[safeKey] =
                SENSITIVE_KEY_RE.test(k) || (safeKey !== k && SENSITIVE_KEY_RE.test(safeKey))
                    ? '[REDACTED]'
                    : scrubDetailsValue(v, depth + 1, seen, budget)
        }
        if (extra > 0) {
            out['_truncatedKeys'] = extra
        }
    }
    return out
}

function scrubDetailsValue(
    value: unknown,
    depth: number,
    seen: WeakSet<object>,
    budget: ScrubBudget
): unknown {
    if (typeof value === 'string') {
        return sanitizeErrorMessageForResponse(value)
    }
    if (typeof value === 'function') return '[Function]'
    if (typeof value === 'bigint') return value.toString()
    if (value === null || typeof value !== 'object') return value
    if (isCrossRealmDate(value)) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }
    if (value instanceof URL) {
        if (value.protocol === 'file:') {
            return 'file://<sanitized_path>'
        }
        return sanitizeErrorMessageForResponse(redactUrlPassword(value))
    }
    if (seen.has(value)) return '[Circular]'
    if (depth >= MAX_ERROR_DETAILS_SCRUB_DEPTH || budget.count >= MAX_LOG_SCRUB_TOTAL_NODES) {
        return '[Truncated]'
    }
    budget.count++
    seen.add(value)
    try {
        if (Array.isArray(value)) {
            const out = value
                .slice(0, MAX_LOG_SCRUB_ARRAY_ITEMS)
                .map((item) => scrubDetailsValue(item, depth + 1, seen, budget))
            if (value.length > MAX_LOG_SCRUB_ARRAY_ITEMS) {
                out.push(`...[+${String(value.length - MAX_LOG_SCRUB_ARRAY_ITEMS)} more]`)
            }
            return out
        }
        if (!isCrossRealmError(value)) {
            const jsonRes = tryResolveToJson(value)
            if (jsonRes.resolved) return scrubDetailsValue(jsonRes.value, depth + 1, seen, budget)
        }
        return scrubObjectRecord(value, depth, seen, budget)
    } finally {
        seen.delete(value)
    }
}

/**
 * Extract human-readable messages from a ZodError instead of raw JSON array.
 * Maps each Zod issue to its path + message for clear validation feedback.
 */
export function formatZodError(error: ZodError): string {
    return error.issues
        .map((issue) => {
            const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
            return `${path}${issue.message}`
        })
        .join('; ')
}

// [INVARIANT] Single-pass matcher preserves `https?://` and `memory://` URIs verbatim while scrubbing
// Windows drive, UNC, and generic absolute POSIX paths (including roots outside HOST_FILESYSTEM_PATH_RE).
const RESPONSE_PATH_OR_URI_RE =
    /(?:https?|memory):\/\/[^\s'"<>]+|(?<![\w])(?:[A-Za-z]:(?:\\|\/(?!\/))[\w.-]*(?:[\\/][\w.-]+)*[\\/]?|\\\\[\w.-]+\\[\w./\\-]+|(?<![:\w])\/(?:[\w.-]+\/)+[\w.-]*)/g

export function sanitizeErrorMessageForResponse(message: string): string {
    return scrubBoundedLogString(message, sanitizeErrorForLogging).replace(
        RESPONSE_PATH_OR_URI_RE,
        (match) =>
            match.startsWith('http://') || match.startsWith('https://') || match.startsWith('memory://')
                ? match
                : '<sanitized_path>'
    )
}

function formatUnknownHandlerError(err: unknown): ErrorResponse {
    let extractedMessage: string | undefined
    if (
        typeof err === 'object' &&
        err !== null &&
        'message' in err &&
        typeof err.message === 'string'
    ) {
        extractedMessage = err.message
    }
    const isErr = isCrossRealmError(err)
    const message = isErr ? err.message : (extractedMessage ?? String(err))
    const matched = matchSuggestion(message)
    const sanitizedMessage = sanitizeErrorMessageForResponse(message)

    const healingEnabled = getRequestContext()?.agentHealing !== false
    const isAutonomousHealing = healingEnabled && message.includes('🛠️ AUTONOMOUS HEALING:')
    const isRuntimeError = isErr || extractedMessage !== undefined
    const rawDisplayError =
        isAutonomousHealing || isRuntimeError || matched !== undefined
            ? sanitizedMessage
            : 'An internal error occurred during tool execution. Please check the server logs for more details.'

    return {
        success: false,
        error: stripHealingBannerIfDisabled(rawDisplayError, healingEnabled),
        code:
            matched?.code ??
            (isAutonomousHealing || isRuntimeError ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR'),
        category: isAutonomousHealing || isRuntimeError ? 'validation' : 'internal',
        recoverable: isAutonomousHealing || isRuntimeError || matched !== undefined,
        ...(matched?.suggestion
            ? { suggestion: healingEnabled ? matched.suggestion : stripHealingBannerIfDisabled(matched.suggestion, false) }
            : {}),
        ...(process.env['DEBUG'] === 'true'
            ? { details: { internal_message: stripHealingBannerIfDisabled(sanitizedMessage, healingEnabled) } }
            : {}),
    }
}

function formatMcpErrorResponse(err: MemoryJournalMcpError): ErrorResponse {
    const response = err.toResponse()
    response.error = stripHealingBannerIfDisabled(sanitizeErrorMessageForResponse(response.error))
    const budget: ScrubBudget = { count: 0 }
    if (Array.isArray(response.aggregated_errors)) {
        response.aggregated_errors = response.aggregated_errors
            .slice(0, MAX_LOG_SCRUB_ARRAY_ITEMS)
            .map((entry) => {
                const scrubbed = scrubObjectRecord(entry, 0, new WeakSet([entry]), budget)
                return {
                    ...scrubbed,
                    message: stripHealingBannerIfDisabled(sanitizeErrorMessageForResponse(entry.message)),
                }
            })
    }
    if (response.details !== undefined) {
        response.details = scrubObjectRecord(
            response.details,
            0,
            new WeakSet([response.details]),
            budget
        )
    }
    if (!err.hasExplicitSuggestion) {
        const matched = matchSuggestion(err.message)
        if (matched?.suggestion !== undefined) {
            response.suggestion = stripHealingBannerIfDisabled(matched.suggestion)
        }
    } else if (response.suggestion !== undefined) {
        response.suggestion = stripHealingBannerIfDisabled(sanitizeErrorMessageForResponse(response.suggestion))
    }
    return response
}

/**
 * Format any caught error into an enriched ErrorResponse.
 *
 * Returns structured error information including code, category,
 * suggestion, and recoverable flag. Handles MemoryJournalMcpError
 * (full context), AggregateError, ZodError (validation), and raw errors
 * (validation for Error/message objects, internal for opaque thrown values,
 * with pattern-matched suggestions from ERROR_SUGGESTIONS).
 *
 * Use as the single catch block for all tool handlers:
 *
 * ```typescript
 * handler: async (params) => {
 *   try {
 *     const parsed = Schema.parse(params);
 *     // ... domain logic ...
 *     return { success: true, ... };
 *   } catch (err) {
 *     return formatHandlerError(err);
 *   }
 * }
 * ```
 */
export function formatHandlerError(err: unknown): ErrorResponse {
    // MemoryJournalMcpError and subclasses (OAuthError, SecurityError, etc.)
    if (err instanceof MemoryJournalMcpError) {
        return formatMcpErrorResponse(err)
    }

    if (typeof AggregateError !== 'undefined' && err instanceof AggregateError) {
        const healingEnabled = getRequestContext()?.agentHealing !== false
        const aggregatedErrors = err.errors.slice(0, MAX_LOG_SCRUB_ARRAY_ITEMS).map((e: unknown) => ({
            message: stripHealingBannerIfDisabled(
                sanitizeErrorMessageForResponse(
                    isCrossRealmError(e) ? e.message : String(e)
                )
            ),
            ...(isCrossRealmError(e) && e.name
                ? { name: scrubBoundedLogString(e.name, sanitizeErrorForLogging) }
                : {}),
        }))
        const healingSubError = healingEnabled
            ? aggregatedErrors.find((sub) => sub.message.includes('AUTONOMOUS HEALING:'))
            : undefined
        const baseMsg = stripHealingBannerIfDisabled(sanitizeErrorMessageForResponse(err.message))
        return {
            success: false,
            error:
                healingSubError !== undefined && !baseMsg.includes('AUTONOMOUS HEALING:')
                    ? `${baseMsg} ${healingSubError.message}`
                    : baseMsg,
            code: 'AGGREGATE_ERROR',
            category: 'internal',
            recoverable: healingSubError !== undefined,
            ...(healingSubError !== undefined ? { suggestion: healingSubError.message } : {}),
            aggregated_errors: aggregatedErrors,
        }
    }

    if (err instanceof ZodError) {
        const formatted = stripHealingBannerIfDisabled(sanitizeErrorMessageForResponse(formatZodError(err)))
        const matched = matchSuggestion(formatted)
        return {
            success: false,
            error: formatted,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion:
                matched?.suggestion !== undefined
                    ? stripHealingBannerIfDisabled(matched.suggestion)
                    : 'Check input parameters against the tool schema',
            recoverable: false,
        }
    }

    return formatUnknownHandlerError(err)
}
