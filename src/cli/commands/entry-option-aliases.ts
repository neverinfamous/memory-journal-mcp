/**
 * CLI entry option extraction, validation-flag checks, and alias normalization.
 *
 * [INTENT] Extracted from `entry-payload-helpers.ts` to keep both modules well below the
 * 470-line proactive split threshold while preserving all existing exports via re-export.
 */

import type { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { isRecord } from '../../utils/type-guards.js'
import { createEntryOptionsSchema } from '../schemas.js'
import { normalizeValidationStatus } from './entry-payload-parsers.js'

export type HealedEntryOptions = z.infer<typeof createEntryOptionsSchema> & {
    tag?: string | undefined
    contentFile?: string | undefined
    body?: string | undefined
}

export function extractLooseCliOptions<T extends z.ZodRawShape>(
    schema: z.ZodObject<T>,
    raw: unknown
): z.infer<ReturnType<z.ZodObject<T>['loose']>> {
    const looseSchema = schema.loose()
    if (!isRecord(raw)) {
        return looseSchema.parse({})
    }
    const parsed = looseSchema.safeParse(raw)
    if (parsed.success) {
        return parsed.data
    }
    for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (key === 'validationStatus' || key === 'validation_status' || key === 'validation') {
            normalizeValidationStatus(raw[key])
        }
    }
    const issueMessages = parsed.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')
    throw new ValidationError(`Invalid CLI entry options: ${issueMessages}`)
}

/** Reject unrecognized CLI validation flags stripped during loose option extraction. */
export function assertNoInvalidCliValidationOption(
    raw: unknown,
    extracted: Record<string, unknown>
): void {
    if (!isRecord(raw)) return
    for (const k of ['validationStatus', 'validation_status', 'validation'] as const) {
        const rawVal = raw[k]
        if (rawVal !== undefined && rawVal !== null && rawVal !== '' && extracted[k] === undefined) {
            normalizeValidationStatus(rawVal)
        }
    }
}

export function extractHealedEntryOptions(raw: unknown): HealedEntryOptions {
    const out: HealedEntryOptions = { ...extractLooseCliOptions(createEntryOptionsSchema, raw) }
    if (isRecord(raw)) {
        if (typeof raw['tag'] === 'string') out.tag = raw['tag']
        if (typeof raw['contentFile'] === 'string') out.contentFile = raw['contentFile']
        if (typeof raw['body'] === 'string') out.body = raw['body']
        assertNoInvalidCliValidationOption(raw, out)
    }
    return out
}

/** Normalize CLI entry flag aliases (workspace, content, validation, significance, trust/impact, session, relationship) and positional content. */
export function applyCliEntryFlagAliases(
    options: HealedEntryOptions,
    restArgs: unknown[] = []
): void {
    if (
        options.workspace_id !== undefined &&
        options.workspaceId === undefined &&
        options.workspace_id.trim() !== ''
    ) {
        options.workspaceId = options.workspace_id
    }
    if (
        options.workspace !== undefined &&
        options.workspaceId === undefined &&
        options.workspace.trim() !== ''
    ) {
        options.workspaceId = options.workspace
    }
    if (options.tag !== undefined && options.tags === undefined) options.tags = options.tag
    if (options.contentFile !== undefined && options.file === undefined) {
        options.file = options.contentFile
    }
    if (options.body !== undefined && options.content === undefined) options.content = options.body
    if (options.validation !== undefined && options.validationStatus === undefined) {
        options.validationStatus = options.validation
    }
    if (options.validation_status !== undefined && options.validationStatus === undefined) {
        options.validationStatus = options.validation_status
    }
    if (options.significance !== undefined && options.significanceType === undefined) {
        options.significanceType = options.significance
    }
    if (options.significance_type !== undefined && options.significanceType === undefined) {
        options.significanceType = options.significance_type
    }
    if (options.trust !== undefined && options.trustScore === undefined) {
        options.trustScore = options.trust
    }
    if (options.impact !== undefined && options.impactScore === undefined) {
        options.impactScore = options.impact
    }
    if (options.session !== undefined && options.sessionId === undefined) {
        options.sessionId = options.session
    }
    if (options.rel !== undefined && options.relationships === undefined) {
        options.relationships = options.rel
    }

    if (options.content === undefined && options.file === undefined && restArgs.length > 0) {
        const rawParts: unknown[] = []
        for (const arg of restArgs) {
            if (Array.isArray(arg)) {
                for (const item of arg) rawParts.push(item)
            } else {
                rawParts.push(arg)
            }
        }
        const positionalParts = rawParts.filter(
            (arg): arg is string => typeof arg === 'string' && arg.trim() !== ''
        )
        if (positionalParts.length > 0) {
            options.content = positionalParts.join(' ')
        }
    }
    if (
        options.description !== undefined &&
        options.content === undefined &&
        options.file === undefined
    ) {
        options.content = options.description
    }
    if (options.summary !== undefined && options.title === undefined) {
        options.title = options.summary
    }
}
