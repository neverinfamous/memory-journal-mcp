/**
 * Memory Journal MCP Server - AutoContext boundary validation
 */

import { z } from 'zod'
import { logger } from '../utils/logger.js'

/**
 * Session Commit Context Schema
 */
export const SessionCommitContextSchema = z
    .object({
        commits: z.array(z.string().regex(/^[0-9a-fA-F]{7,40}$/)).max(500),
        branch: z.string().optional(),
        pr: z.number().int().positive().optional(),
        repo: z.string().optional(),
    })
    .loose()

export type SessionCommitContext = z.infer<typeof SessionCommitContextSchema>

/**
 * Versioned Envelope Schema for explicit typing
 */
export const VersionedEnvelopeSchema = z
    .object({
        version: z.string(),
        data: z.unknown(),
    })
    .loose()

export type VersionedEnvelope = z.infer<typeof VersionedEnvelopeSchema>

/**
 * Union schema for known structured AutoContext payloads.
 * (`parseAutoContext` falls back to `FreeformRecordSchema` for any plain JSON object when this union misses.)
 */
export const AutoContextSchema = z.union([
    VersionedEnvelopeSchema,
    SessionCommitContextSchema,
])

const FreeformRecordSchema = z.record(z.string(), z.unknown())

/**
 * Helper to safely parse and validate autoContext JSON (falls back to any plain JSON object when `AutoContextSchema` misses).
 * Returns the parsed object, or null if invalid/omitted.
 */
export function parseAutoContext(
    autoContext: string | null | undefined
): Record<string, unknown> | null {
    if (!autoContext) return null

    try {
        const parsed = JSON.parse(autoContext) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return null
        }

        const result = AutoContextSchema.safeParse(parsed)
        if (result.success) {
            return result.data
        }

        logger.debug('AutoContext schema miss', {
            module: 'Validator',
            issues: result.error.issues,
        })

        const freeform = FreeformRecordSchema.safeParse(parsed)
        return freeform.success ? freeform.data : null
    } catch (error: unknown) {
        logger.warning('Failed to parse auto_context JSON', {
            module: 'Validator',
            error: error instanceof Error ? error.message : 'Unknown error',
        })
        return null
    }
}

/**
 * Safe extractor specifically for Session Commit entries.
 */
export function parseSessionCommitContext(
    autoContext: string | null | undefined
): SessionCommitContext | null {
    const parsed = parseAutoContext(autoContext)
    if (parsed === null) return null

    const result = SessionCommitContextSchema.safeParse(parsed)
    return result.success ? result.data : null
}
