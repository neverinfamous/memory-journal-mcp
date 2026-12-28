/**
 * Shared Constants and Primitive Validators for Tool Handlers
 */

import { z } from 'zod'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import { MAX_TAG_LENGTH, TAG_CONTROL_CHAR_RE } from '../../../types/entities.js'
import {
    FROM_ENTRY_ID_RELATIONSHIP_ERROR,
    hasRelationshipSourceKey,
    preprocessRelationshipItem as rawPreprocessRelationshipItem,
} from './entry-constants.js'
export {
    ENTRY_TYPES,
    SOURCE_FORMATS,
    SIGNIFICANCE_TYPES,
    normalizeSignificanceValue,
    coerceSignificanceAlias,
    safeString,
    MAX_CONTENT_LENGTH,
    MAX_QUERY_LIMIT,
    MAX_BATCH_SIZE,
    DATE_MIN_SENTINEL,
    DATE_MAX_SENTINEL,
    DATE_FORMAT_REGEX,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    RELATIONSHIP_TARGET_KEYS,
    RELATIONSHIP_TYPE_KEYS,
    CAUSED_BY_RELATIONSHIP_ERROR,
    FROM_ENTRY_ID_RELATIONSHIP_ERROR,
    hasRelationshipSourceKey,
    relationshipTypeEnumError,
    pickRecordField,
    KEY_ALIAS_MAP,
    CONTENT_ALIASES,
    PASSED_VALIDATION_ALIASES,
    FAILED_VALIDATION_ALIASES,
    NONE_VALIDATION_ALIASES,
    SESSION_SUMMARY_TAG_ALIASES,
    TECHNICAL_NOTE_ALIASES,
    BUG_FIX_ALIASES,
} from './entry-constants.js'

/** Normalize relationship items during default healing; return raw input untouched when `--no-agent-healing` is active. */
export function preprocessRelationshipItem(item: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return item
    return rawPreprocessRelationshipItem(item)
}

/** Reject relationship items that pass `from_entry_id`/`source_id` without `targetId` (create_entry is always the source). */
export function rejectRelationshipSourceOnlyKey(item: unknown, ctx: z.RefinementCtx): void {
    if (isRecord(item) && item['targetId'] === undefined && hasRelationshipSourceKey(item)) {
        ctx.addIssue({
            code: 'custom',
            path: ['targetId'],
            message: FROM_ENTRY_ID_RELATIONSHIP_ERROR,
        })
    }
}

/** Reject any non-negative integer `cursor` (use `offset` instead) or any non-empty `cursor` paired with a positive `offset`. */
export function rejectConflictingCursorOffset(
    data: { readonly cursor?: string | undefined; readonly offset: number },
    ctx: z.RefinementCtx
): void {
    const c = data.cursor
    if (c !== undefined && c !== '' && (/^(?:0|[1-9]\d*)$/.test(c.trim()) || data.offset > 0)) {
        ctx.addIssue({
            code: 'custom',
            message: 'Conflicting cursor and offset values specified',
            path: ['cursor'],
        })
    }
}

/**
 * Relaxed numeric schema for MCP SDK inputSchema registration.
 */
export const relaxedNumber = (): z.ZodUnion<[z.ZodNumber, z.ZodString]> =>
    z.union([z.number(), z.string()])

/**
 * Relaxed boolean schema for MCP SDK inputSchema registration.
 */
export const relaxedBoolean = (): z.ZodUnion<[z.ZodBoolean, z.ZodString]> =>
    z.union([z.boolean(), z.string()])

/** Non-throwing boolean string preprocessor for strict boolean handler schemas (parity with `parseBriefingConfigValue`). */
export function coerceBoolString(val: unknown): unknown {
    if (typeof val === 'boolean') return val
    if (typeof val !== 'string') return val
    const trimmed = val.trim().toLowerCase()
    if (trimmed === 'true' || trimmed === '1') return true
    if (trimmed === 'false' || trimmed === '0') return false
    return val
}

/** Non-throwing numeric string preprocessor for strict float/finite handler schemas. */
export function coerceFiniteNumberString(val: unknown): unknown {
    if (typeof val === 'number') return Object.is(val, -0) ? 0 : val
    if (typeof val !== 'string') return val
    const trimmed = val.trim()
    if (trimmed === '' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
        return val
    }
    const n = Number(trimmed)
    return Number.isFinite(n) && !Object.is(n, -0) ? n : val
}

/** Non-throwing integer string preprocessor for strict integer handler schemas. */
export function coerceIntString(val: unknown): unknown {
    if (typeof val === 'number') return Object.is(val, -0) ? 0 : val
    if (typeof val !== 'string') return val
    const trimmed = val.trim()
    if (!/^(?:0|-?[1-9]\d*)$/.test(trimmed)) return val
    const n = Number(trimmed)
    return Number.isSafeInteger(n) && String(n) === trimmed ? n : val
}

/**
 * Strict required schema for project_number validation.
 */
export const RequiredProjectNumberSchema = z.preprocess(
    coerceIntString,
    z
        .number({
            error:
                'Missing project_number. You MUST provide a valid project_number (e.g., 1) to associate this action with a specific project context.',
        })
        .int({
            error: 'Invalid project_number. Expected a positive integer (e.g., 1).',
        })
        .positive({
            error: 'Invalid project_number. Expected a positive integer (e.g., 1).',
        })
)

/**
 * Strict optional schema for project_number validation.
 */
export const StrictProjectNumberSchema = RequiredProjectNumberSchema.optional()

/** Strict non-empty, non-whitespace string validator for handler boundaries. */
export const strictNonBlankString = (fieldName: string, maxLen: number): z.ZodString =>
    z
        .string()
        .max(maxLen)
        .refine((v) => v.trim().length > 0, {
            error: `${fieldName} cannot be empty or whitespace.`,
        })

/** Strict non-empty, non-whitespace workspace identifier validator for handler boundaries. */
export const StrictWorkspaceIdSchema = strictNonBlankString('workspace_id', 255)

/** Strict tag-name validator for tag-mutation boundaries (trimmed, 1-100 chars, no control characters). */
export const StrictTagNameSchema = z
    .string()
    .trim()
    .min(1, 'Tag name cannot be empty or whitespace.')
    .max(MAX_TAG_LENGTH, `Tag name must be at most ${String(MAX_TAG_LENGTH)} characters.`)
    .refine((v) => !TAG_CONTROL_CHAR_RE.test(v), {
        error: 'Tag names must not contain control characters',
    })
