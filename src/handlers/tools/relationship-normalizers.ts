/**
 * Single-pass alias/conflict normalizers for `link_entries`, `unlink_entries`,
 * and `visualize_relationships`, eliminating double Zod `.parse()` overhead while
 * preserving strict `*Schema` validation.
 * [BOUNDARY] Returns `raw` untouched (bypassing alias promotion and conflict checks)
 * when `getRequestContext()?.agentHealing === false` so strict schemas fail closed.
 * [AGENT-HINT] Alias lists, conflict checks, and coercion rules mirror `relationship-schemas.ts`
 * and `relationship-unlink-schemas.ts`; keep them in lockstep.
 */

import { ValidationError } from '../../types/errors.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { normalizeRelationshipTypeInput } from './schemas/entry-constants.js'

function normalizeRelType(raw: unknown): unknown {
    if (typeof raw !== 'string') return raw
    return normalizeRelationshipTypeInput(raw)
}

function coerceRelaxedScalar(v: unknown): unknown {
    if (v === undefined || typeof v === 'number') return v
    if (typeof v !== 'string') return v
    const trimmed = v.trim()
    if (trimmed === '') return Number.NaN
    if (!/^-?(?:0|[1-9]\d*)$/.test(trimmed)) return Number.NaN
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : Number.NaN
}

function coercePositiveId(v: unknown): unknown {
    if (v === undefined) return undefined
    if (typeof v === 'string') {
        if (v.trim() === '') return Number.NaN
        return parsePositiveProjectNumber(v) ?? Number.NaN
    }
    if (typeof v === 'number') {
        return parsePositiveProjectNumber(v) ?? Number.NaN
    }
    return v
}

function assertNoDefinedConflict(values: readonly unknown[], message: string): void {
    const defined = values.filter((v) => v !== undefined)
    if (defined.length > 1 && defined.some((v) => !Object.is(v, defined[0]))) {
        throw new ValidationError(message)
    }
}

function hasAnyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((k) => Object.hasOwn(obj, k))
}

const LINK_ALIASES = [
    'from',
    'to',
    'from_id',
    'to_id',
    'source_id',
    'target_id',
    'type',
    'rel',
    'message',
    'text',
] as const

const LINK_ALIAS_SET = new Set<string>(LINK_ALIASES)
export function normalizeLinkEntriesInput(raw: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return raw
    if (!isRecord(raw)) return raw
    const rawRelType = raw['relationship_type']
    const normalizedRelType =
        typeof rawRelType === 'string' ? normalizeRelationshipTypeInput(rawRelType) : rawRelType
    const needsNorm =
        hasAnyKey(raw, LINK_ALIASES) ||
        typeof raw['from_entry_id'] === 'string' ||
        typeof raw['to_entry_id'] === 'string' ||
        typeof raw['project_number'] === 'string' ||
        typeof raw['target_project_number'] === 'string' ||
        normalizedRelType !== rawRelType
    if (!needsNorm) return raw

    const fromCandidates = [raw['from_entry_id'], raw['from_id'], raw['from'], raw['source_id']].map(
        coercePositiveId
    )
    if (raw['from_id'] !== undefined || raw['from'] !== undefined || raw['source_id'] !== undefined) {
        assertNoDefinedConflict(
            fromCandidates,
            "Conflicting values provided for 'from_entry_id' and its aliases."
        )
    }
    const toCandidates = [raw['to_entry_id'], raw['to_id'], raw['to'], raw['target_id']].map(
        coercePositiveId
    )
    if (raw['to_id'] !== undefined || raw['to'] !== undefined || raw['target_id'] !== undefined) {
        assertNoDefinedConflict(
            toCandidates,
            "Conflicting values provided for 'to_entry_id' and its aliases."
        )
    }
    const relCandidates = [
        normalizedRelType,
        raw['type'] !== undefined ? normalizeRelType(raw['type']) : undefined,
        raw['rel'] !== undefined ? normalizeRelType(raw['rel']) : undefined,
    ]
    if (raw['type'] !== undefined || raw['rel'] !== undefined) {
        assertNoDefinedConflict(
            relCandidates,
            "Conflicting values provided for 'relationship_type' and its aliases."
        )
    }
    if (raw['message'] !== undefined || raw['text'] !== undefined) {
        assertNoDefinedConflict(
            [raw['description'], raw['message'], raw['text']],
            "Conflicting values provided for 'description', 'message', or 'text'."
        )
    }

    const out: Record<string, unknown> = createNullProtoRecord()
    for (const k in raw) {
        if (Object.hasOwn(raw, k) && !LINK_ALIAS_SET.has(k)) out[k] = raw[k]
    }
    const fromVal = fromCandidates.find((v) => v !== undefined)
    if (fromVal !== undefined) out['from_entry_id'] = fromVal
    const toVal = toCandidates.find((v) => v !== undefined)
    if (toVal !== undefined) out['to_entry_id'] = toVal
    const relVal = relCandidates.find((v) => v !== undefined)
    if (relVal !== undefined) out['relationship_type'] = relVal
    const descVal = raw['description'] ?? raw['message'] ?? raw['text']
    if (descVal !== undefined) out['description'] = descVal
    if (raw['project_number'] !== undefined) {
        out['project_number'] = coercePositiveId(raw['project_number'])
    }
    if (raw['target_project_number'] !== undefined) {
        out['target_project_number'] = coercePositiveId(raw['target_project_number'])
    }
    return out
}

const UNLINK_ALIASES = [
    'from',
    'to',
    'from_id',
    'to_id',
    'source_id',
    'target_id',
    'type',
    'rel',
] as const

const UNLINK_ALIAS_SET = new Set<string>(UNLINK_ALIASES)

export function normalizeUnlinkEntriesInput(raw: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return raw
    if (!isRecord(raw)) return raw
    const rawRelType = raw['relationship_type']
    const normalizedRelType =
        typeof rawRelType === 'string' ? normalizeRelationshipTypeInput(rawRelType) : rawRelType
    const needsNorm =
        hasAnyKey(raw, UNLINK_ALIASES) ||
        typeof raw['from_entry_id'] === 'string' ||
        typeof raw['to_entry_id'] === 'string' ||
        typeof raw['project_number'] === 'string' ||
        typeof raw['target_project_number'] === 'string' ||
        normalizedRelType !== rawRelType
    if (!needsNorm) return raw

    const fromCandidates = [raw['from_entry_id'], raw['from_id'], raw['from'], raw['source_id']].map(
        coercePositiveId
    )
    if (raw['from_id'] !== undefined || raw['from'] !== undefined || raw['source_id'] !== undefined) {
        assertNoDefinedConflict(
            fromCandidates,
            "Conflicting values provided for 'from_entry_id' and its aliases."
        )
    }
    const toCandidates = [raw['to_entry_id'], raw['to_id'], raw['to'], raw['target_id']].map(
        coercePositiveId
    )
    if (raw['to_id'] !== undefined || raw['to'] !== undefined || raw['target_id'] !== undefined) {
        assertNoDefinedConflict(
            toCandidates,
            "Conflicting values provided for 'to_entry_id' and its aliases."
        )
    }
    const relCandidates = [
        normalizedRelType,
        raw['type'] !== undefined ? normalizeRelType(raw['type']) : undefined,
        raw['rel'] !== undefined ? normalizeRelType(raw['rel']) : undefined,
    ]
    if (raw['type'] !== undefined || raw['rel'] !== undefined) {
        assertNoDefinedConflict(
            relCandidates,
            "Conflicting values provided for 'relationship_type' and its aliases."
        )
    }

    const out: Record<string, unknown> = createNullProtoRecord()
    for (const k in raw) {
        if (Object.hasOwn(raw, k) && !UNLINK_ALIAS_SET.has(k)) out[k] = raw[k]
    }
    const fromVal = fromCandidates.find((v) => v !== undefined)
    if (fromVal !== undefined) out['from_entry_id'] = fromVal
    const toVal = toCandidates.find((v) => v !== undefined)
    if (toVal !== undefined) out['to_entry_id'] = toVal
    const relVal = relCandidates.find((v) => v !== undefined)
    if (relVal !== undefined) out['relationship_type'] = relVal
    if (raw['project_number'] !== undefined) {
        out['project_number'] = coercePositiveId(raw['project_number'])
    }
    if (raw['target_project_number'] !== undefined) {
        out['target_project_number'] = coercePositiveId(raw['target_project_number'])
    }
    return out
}

const VISUALIZE_ALIASES = ['id', 'q', 'text', 'message', 'description', 'type', 'rel', 'path', 'keep'] as const

const VISUALIZE_ALIAS_SET = new Set<string>(VISUALIZE_ALIASES)

function needsVisualizeNorm(raw: Record<string, unknown>, normalizedRelType: unknown): boolean {
    if (hasAnyKey(raw, VISUALIZE_ALIASES)) return true
    if (
        typeof raw['entry_id'] === 'string' ||
        typeof raw['depth'] === 'string' ||
        typeof raw['limit'] === 'string' ||
        typeof raw['project_number'] === 'string'
    ) {
        return true
    }
    if (typeof raw['limit'] === 'number' && raw['limit'] > 500) return true
    if (normalizedRelType !== raw['relationship_type']) return true
    const fmt = raw['format']
    if (typeof fmt === 'string' && fmt !== fmt.trim().toLowerCase()) return true
    const src = raw['source']
    return typeof src === 'string' && src !== src.trim().toLowerCase()
}

function resolveVisualTagAlias(raw: Record<string, unknown>): unknown {
    const queryAliases = [raw['q'], raw['text'], raw['message'], raw['description']].filter(
        (v) => v !== undefined
    )
    if (queryAliases.length > 0) {
        assertNoDefinedConflict(queryAliases, 'Conflicting tag filter query aliases.')
        const tags = raw['tags']
        if (
            tags !== undefined &&
            queryAliases[0] !== undefined &&
            (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== queryAliases[0])
        ) {
            throw new ValidationError("Conflicting values provided for 'tags' and tag query alias.")
        }
        if (tags === undefined && queryAliases[0] !== undefined) return [queryAliases[0]]
    }
    return raw['tags']
}

/**
 * Single-pass normalizer for `visualize_relationships`, returning `raw` untouched
 * when `getRequestContext()?.agentHealing === false` or when already canonical.
 */
export function normalizeVisualizeRelationshipsInput(raw: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return raw
    if (!isRecord(raw)) return raw
    const rawRelType = raw['relationship_type']
    const normalizedRelType =
        typeof rawRelType === 'string' ? normalizeRelationshipTypeInput(rawRelType) : rawRelType
    if (!needsVisualizeNorm(raw, normalizedRelType)) return raw
    if (raw['id'] !== undefined) {
        assertNoDefinedConflict(
            [coercePositiveId(raw['entry_id']), coercePositiveId(raw['id'])],
            "Conflicting values provided for 'entry_id' and 'id'."
        )
    }
    const relCandidates = [
        normalizedRelType,
        raw['type'] !== undefined ? normalizeRelType(raw['type']) : undefined,
        raw['rel'] !== undefined ? normalizeRelType(raw['rel']) : undefined,
    ]
    if (raw['type'] !== undefined || raw['rel'] !== undefined) {
        assertNoDefinedConflict(
            relCandidates,
            "Conflicting values provided for 'relationship_type', 'type', or 'rel'."
        )
    }
    if (raw['path'] !== undefined) {
        assertNoDefinedConflict(
            [coerceRelaxedScalar(raw['depth']), coerceRelaxedScalar(raw['path'])],
            "Conflicting values provided for 'depth' and 'path'."
        )
    }
    if (raw['keep'] !== undefined) {
        assertNoDefinedConflict(
            [coerceRelaxedScalar(raw['limit']), coerceRelaxedScalar(raw['keep'])],
            "Conflicting values provided for 'limit' and 'keep'."
        )
    }
    const extractedTags = resolveVisualTagAlias(raw)
    const out: Record<string, unknown> = createNullProtoRecord()
    for (const k in raw) {
        if (Object.hasOwn(raw, k) && !VISUALIZE_ALIAS_SET.has(k)) out[k] = raw[k]
    }
    if (raw['entry_id'] !== undefined || raw['id'] !== undefined) {
        out['entry_id'] = coercePositiveId(raw['entry_id'] ?? raw['id'])
    }
    const relVal = relCandidates.find((v) => v !== undefined)
    if (relVal !== undefined) out['relationship_type'] = relVal
    if (raw['depth'] !== undefined || raw['path'] !== undefined) {
        out['depth'] = coerceRelaxedScalar(raw['depth'] ?? raw['path'])
    }
    const numLimit = coerceRelaxedScalar(raw['limit'] ?? raw['keep'])
    if (numLimit !== undefined) {
        out['limit'] =
            typeof numLimit === 'number' && Number.isSafeInteger(numLimit) && numLimit >= 1
                ? Math.min(numLimit, 500)
                : numLimit
    }
    if (raw['project_number'] !== undefined) out['project_number'] = coercePositiveId(raw['project_number'])
    if (extractedTags !== undefined) out['tags'] = extractedTags
    if (typeof raw['format'] === 'string') out['format'] = raw['format'].trim().toLowerCase()
    if (typeof raw['source'] === 'string') out['source'] = raw['source'].trim().toLowerCase()
    return out
}
