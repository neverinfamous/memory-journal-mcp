/**
 * memory-journal-mcp — Base Error Classes
 *
 * Enriched error hierarchy with category, suggestion, recoverable,
 * and toResponse() for structured error handling.
 */

import type { ErrorCategory, ErrorResponse } from './error-types.js'
import { matchSuggestion, GENERIC_CODES } from '../utils/errors/suggestions.js'
import { createNullProtoRecord, PROTOTYPE_POLLUTION_KEYS } from '../utils/type-guards.js'

interface ErrorOptions {
    /** Actionable suggestion for resolving the error */
    suggestion?: string | undefined

    /** Whether `suggestion` was explicitly provided by caller rather than subclass default */
    hasExplicitSuggestion?: boolean | undefined

    /** Whether the operation can be retried */
    recoverable?: boolean | undefined

    /** Additional structured context */
    details?: Record<string, unknown> | undefined

    /** Original cause error */
    cause?: unknown
}

/**
 * Base error class for all memory-journal-mcp errors.
 * Provides structured error responses with category, suggestion,
 * and recoverable fields for agent-friendly error handling.
 *
 * Auto-refinement: when constructed with a generic code (e.g., QUERY_FAILED)
 * and the message matches a known pattern from ERROR_SUGGESTIONS, the code
 * is refined to a more specific value (e.g., TABLE_NOT_FOUND).
 */
export class MemoryJournalMcpError extends Error {
    /** Module-prefixed error code */
    readonly code: string

    /** Error category for programmatic handling */
    readonly category: ErrorCategory

    /** Actionable suggestion for resolving the error */
    readonly suggestion?: string | undefined

    /** Whether `suggestion` came from an explicit caller override rather than a subclass fallback */
    readonly hasExplicitSuggestion: boolean

    /** Whether the operation can be retried */
    readonly recoverable: boolean

    /** Additional structured context */
    readonly details?: Record<string, unknown> | undefined

    constructor(message: string, code: string, category: ErrorCategory, options?: ErrorOptions) {
        super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
        this.name = 'MemoryJournalMcpError'
        this.category = category
        this.recoverable = options?.recoverable ?? false
        this.details = options?.details
        this.hasExplicitSuggestion =
            options?.hasExplicitSuggestion ?? (options?.suggestion !== undefined)

        // Auto-refinement: refine generic codes to specific ones via pattern matching
        const matched = matchSuggestion(message)
        if (GENERIC_CODES.has(code) && matched?.code) {
            this.code = matched.code
        } else {
            this.code = code
        }

        // Apply suggestion: explicit caller suggestion > pattern-matched > subclass default > none
        this.suggestion = this.hasExplicitSuggestion
            ? options?.suggestion
            : (matched?.suggestion ?? options?.suggestion)
    }

    /**
     * Convert to a structured ErrorResponse for tool responses.
     */
    toResponse(): ErrorResponse {
        return {
            success: false,
            error: this.message,
            code: this.code,
            category: this.category,
            suggestion: this.suggestion,
            recoverable: this.recoverable,
            ...(this.details ? { details: this.details } : {}),
        }
    }
}

/**
 * Database connection or initialization error
 */
export class ConnectionError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>) {
        super(message, 'CONNECTION_FAILED', 'connection', {
            suggestion: 'Check database path and file permissions',
            hasExplicitSuggestion: false,
            recoverable: true,
            details,
        })
        this.name = 'ConnectionError'
    }
}

/**
 * Query execution error
 */
export class QueryError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>) {
        super(message, 'QUERY_FAILED', 'query', {
            suggestion: 'Check query parameters and database state',
            hasExplicitSuggestion: false,
            recoverable: false,
            details,
        })
        this.name = 'QueryError'
    }
}

/**
 * Input validation error (bad parameters, schema violations)
 */
export class ValidationError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>) {
        const explicitSuggestion =
            typeof details?.['suggestion'] === 'string' && details['suggestion'].trim() !== ''
                ? details['suggestion']
                : undefined
        super(message, 'VALIDATION_ERROR', 'validation', {
            suggestion: explicitSuggestion ?? 'Check input parameters against the tool schema',
            hasExplicitSuggestion: explicitSuggestion !== undefined,
            recoverable: false,
            details,
        })
        this.name = 'ValidationError'
    }
}

/**
 * Optimistic concurrency version conflict
 */
export class ConflictError extends MemoryJournalMcpError {
    readonly currentState: Record<string, unknown>

    constructor(message: string, currentState: Record<string, unknown>) {
        super(message, 'VERSION_CONFLICT', 'conflict', {
            suggestion: 'Re-read the entry to get the current version, then retry your update with the new expected_version',
            hasExplicitSuggestion: false,
            recoverable: true,
            details: currentState,
        })
        this.name = 'ConflictError'
        this.currentState = currentState
    }
}

/**
 * Resource not found error
 */
export class ResourceNotFoundError extends MemoryJournalMcpError {
    constructor(resourceType: string, identifier: string, suggestion?: string) {
        const explicitSuggestion =
            suggestion !== undefined && suggestion.trim() !== '' ? suggestion.trim() : undefined
        super(
            `${resourceType} not found: ${identifier}`,
            'RESOURCE_NOT_FOUND',
            'resource',
            {
                suggestion:
                    explicitSuggestion ??
                    `Verify the ${resourceType.toLowerCase()} identifier and try again`,
                hasExplicitSuggestion: explicitSuggestion !== undefined,
                recoverable: false,
                details: { resourceType, identifier },
            }
        )
        this.name = 'ResourceNotFoundError'
    }
}

/**
 * Server or service configuration error
 */
export class ConfigurationError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
        const rawCause =
            cause ??
            (details !== undefined && details['cause'] instanceof Error ? details['cause'] : undefined)
        let sanitizedDetails: Record<string, unknown> | undefined = details
        // [INVARIANT] Promote Error `details.cause` to `Error.cause` and strip `cause` + prototype-pollution keys before serialization.
        if (details !== undefined) {
            const hasCause = Object.hasOwn(details, 'cause')
            let hasProtoKey = false
            if (!hasCause) {
                for (const key of Object.keys(details)) {
                    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
                        hasProtoKey = true
                        break
                    }
                }
            }
            if (hasCause || hasProtoKey) {
                const rest = createNullProtoRecord()
                let hasKeys = false
                for (const key of Object.keys(details)) {
                    if (key !== 'cause' && !PROTOTYPE_POLLUTION_KEYS.has(key)) {
                        rest[key] = details[key]
                        hasKeys = true
                    }
                }
                sanitizedDetails = hasKeys ? rest : undefined
            }
        }
        super(message, 'CONFIGURATION_ERROR', 'configuration', {
            suggestion: 'Check server configuration and environment variables',
            hasExplicitSuggestion: false,
            recoverable: false,
            ...(sanitizedDetails !== undefined ? { details: sanitizedDetails } : {}),
            ...(rawCause !== undefined ? { cause: rawCause } : {}),
        })
        this.name = 'ConfigurationError'
    }
}

/**
 * File or database permission error
 */
export class PermissionError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>) {
        super(message, 'PERMISSION_DENIED', 'permission', {
            suggestion: 'Check file permissions and database access rights',
            hasExplicitSuggestion: false,
            recoverable: false,
            details,
        })
        this.name = 'PermissionError'
    }
}

/**
 * Authorization error (e.g. RBAC denial)
 */
export class AuthorizationError extends MemoryJournalMcpError {
    constructor(message: string, details?: Record<string, unknown>) {
        super(message, 'AUTHORIZATION_FAILED', 'authorization', {
            suggestion: 'Check your team role and permissions',
            hasExplicitSuggestion: false,
            recoverable: false,
            details,
        })
        this.name = 'AuthorizationError'
    }
}

/**
 * Aggregation of multiple errors in a multi-step operation.
 */
export class AggregateMcpError extends MemoryJournalMcpError {
    readonly errors: { message: string; [key: string]: unknown }[]

    constructor(
        message: string,
        errors: { message: string; [key: string]: unknown }[],
        details?: Record<string, unknown>
    ) {
        super(message, 'AGGREGATE_ERROR', 'internal', {
            recoverable: false,
            details,
        })
        this.name = 'AggregateMcpError'
        this.errors = errors
    }

    override toResponse(): ErrorResponse {
        const response = super.toResponse()
        response.aggregated_errors = this.errors
        return response
    }
}
