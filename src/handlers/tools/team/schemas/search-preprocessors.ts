/**
 * Preprocessors and alias normalizers for Team Search and Link Zod schemas.
 */

import {
    healSortByField,
    healIncludeArchivedField,
    healCursorOffsetField,
} from '../../schemas/hallucination-healer-fields.js'
import { healSearchPayload } from '../../schemas.js'
import { parseCanonicalPositiveInt } from '../../../../utils/safe-positive-int.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { SDK_PREPROCESSED_ARGS } from '../../../../server/mcp-server/tool-registration/healed-args-marker.js'
import { isRecord } from '../../../../utils/type-guards.js'

const TEAM_SEARCH_QUERY_ALIASES = ['q', 'text', 'message', 'description', 'content'] as const
const TEAM_SEMANTIC_QUERY_ALIASES = ['q', 'text', 'message', 'description'] as const

/** Preprocessor for team_get_recent: normalizes `sort_by`, `include_archived`, and numeric/offset `cursor` aliases. */
export function preprocessTeamSortByOnly(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val
    const rawSortBy = val['sort_by']
    const needsSortHeal =
        val['sort'] !== undefined ||
        val['order'] !== undefined ||
        val['order_by'] !== undefined ||
        val['sortBy'] !== undefined ||
        (rawSortBy !== undefined &&
            rawSortBy !== 'timestamp' &&
            rawSortBy !== 'importance' &&
            rawSortBy !== 'blended') ||
        val['archived'] !== undefined ||
        val['is_archived'] !== undefined ||
        val['isArchived'] !== undefined ||
        val['includeArchived'] !== undefined ||
        (val['include_archived'] !== undefined && typeof val['include_archived'] !== 'boolean') ||
        typeof val['cursor'] === 'string'
    if (!needsSortHeal) return val
    const obj: Record<string, unknown> = { ...val }
    let modified = false
    if (healSortByField(obj)) modified = true
    if (healIncludeArchivedField(obj)) modified = true
    if (healCursorOffsetField(obj)) modified = true
    return modified ? obj : val
}

function foldFirstQueryAlias(
    healed: unknown,
    aliases: readonly string[]
): unknown {
    if (!isRecord(healed)) return healed
    if (healed['query'] !== undefined) return healed
    for (const key of aliases) {
        if (healed[key] !== undefined) {
            const obj: Record<string, unknown> = { ...healed, query: healed[key] }
            Reflect.deleteProperty(obj, key)
            return obj
        }
    }
    return healed
}

/** Preprocessor for team_search: delegates search filter healing and folds query aliases without 'keep'/'path'/'mode'. */
export function preprocessTeamSearchQuery(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    return foldFirstQueryAlias(healSearchPayload(val), TEAM_SEARCH_QUERY_ALIASES)
}

/** Preprocessor for team_search_by_date_range: delegates search filter healing and maps start/end aliases. */
export function preprocessDateRange(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    const healed = healSearchPayload(val)
    if (!isRecord(healed)) return healed
    const needStart = healed['start'] !== undefined && healed['start_date'] === undefined
    const needEnd = healed['end'] !== undefined && healed['end_date'] === undefined
    if (!needStart && !needEnd) return healed
    const obj: Record<string, unknown> = { ...healed }
    if (needStart) {
        obj['start_date'] = obj['start']
        Reflect.deleteProperty(obj, 'start')
    }
    if (needEnd) {
        obj['end_date'] = obj['end']
        Reflect.deleteProperty(obj, 'end')
    }
    return obj
}

/** Preprocessor for team_semantic_search: delegates search filter healing and folds query aliases. */
export function preprocessSemanticSearchQuery(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    return foldFirstQueryAlias(healSearchPayload(val), TEAM_SEMANTIC_QUERY_ALIASES)
}

/** Map legacy relationship aliases used in team_link_entries, team_unlink_entries, and team_visualize_relationships to canonical relationship types (bypassed when request context sets agentHealing: false). */
export function normalizeTeamLinkRelationshipType(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (val === 'resolves') return 'resolved'
    if (val === 'relates_to' || val === 'related_to' || val === 'duplicates') return 'references'
    if (val === 'depends_on') return 'blocked_by'
    if (val === 'builds_on' || val === 'continues' || val === 'evolves' || val === 'supersedes') {
        return 'evolves_from'
    }
    return val
}

function coerceLinkEndpointId(val: unknown): unknown {
    if (typeof val === 'string') {
        const trimmed = val.trim()
        return parseCanonicalPositiveInt(trimmed) ?? val
    }
    return val
}

function normalizeAliasGroup(
    source: Record<string, unknown>,
    getTarget: () => Record<string, unknown>,
    canonicalKey: string,
    aliasKeys: readonly string[],
    transformVal: (val: unknown) => unknown
): void {
    let hasFirst = false
    let firstVal: unknown
    let hasAnyAlias = false
    let canonicalModified = false

    const rawCanon = source[canonicalKey]
    if (rawCanon !== undefined) {
        firstVal = transformVal(rawCanon)
        hasFirst = true
        canonicalModified = !Object.is(firstVal, rawCanon)
    }

    for (const alias of aliasKeys) {
        const rawAlias = source[alias]
        if (rawAlias === undefined) continue
        hasAnyAlias = true
        const transformed = transformVal(rawAlias)
        if (!hasFirst) {
            firstVal = transformed
            hasFirst = true
        } else if (!Object.is(transformed, firstVal)) {
            // [INVARIANT] Leave conflicting aliases intact so downstream `.strict()` validation fails closed.
            return
        }
    }

    if (!hasFirst || (!hasAnyAlias && !canonicalModified)) return
    const target = getTarget()
    for (const alias of aliasKeys) {
        Reflect.deleteProperty(target, alias)
    }
    target[canonicalKey] = firstVal
}

/** Preprocessor for TeamLinkEntriesSchema & TeamLinkEntriesSchemaMcp (`.loose()` passes conflicting/unknown keys through so downstream strict handler parsing fails closed). */
export function preprocessTeamLinkEntries(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    let cloned: Record<string, unknown> | undefined
    const getTarget = (): Record<string, unknown> => (cloned ??= { ...val })
    normalizeAliasGroup(val, getTarget, 'from_entry_id', ['from_id', 'from', 'source_id'], coerceLinkEndpointId)
    normalizeAliasGroup(val, getTarget, 'to_entry_id', ['to_id', 'to', 'target_id'], coerceLinkEndpointId)
    normalizeAliasGroup(val, getTarget, 'relationship_type', ['type', 'rel'], normalizeTeamLinkRelationshipType)
    normalizeAliasGroup(val, getTarget, 'description', ['message', 'text'], (v) => v)
    return cloned ?? val
}

/** Preprocessor for TeamUnlinkEntriesSchema & TeamUnlinkEntriesSchemaMcp: normalizes endpoint and relationship_type aliases. */
export function preprocessTeamUnlinkEntries(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    let cloned: Record<string, unknown> | undefined
    const getTarget = (): Record<string, unknown> => (cloned ??= { ...val })
    normalizeAliasGroup(val, getTarget, 'from_entry_id', ['from_id', 'from', 'source_id'], coerceLinkEndpointId)
    normalizeAliasGroup(val, getTarget, 'to_entry_id', ['to_id', 'to', 'target_id'], coerceLinkEndpointId)
    normalizeAliasGroup(val, getTarget, 'relationship_type', ['type', 'rel'], normalizeTeamLinkRelationshipType)
    return cloned ?? val
}

/** Preprocessor for TeamVisualizeRelationshipsSchema: coerces positive-int `limit` strings and caps upper bound at 500, normalizes `format`, and canonicalizes `relationship_type` aliases while preserving unknown keys for `.strict()`. */
export function preprocessTeamVisualizeRelationships(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    let cloned: Record<string, unknown> | undefined
    const getTarget = (): Record<string, unknown> => (cloned ??= { ...val })

    normalizeAliasGroup(val, getTarget, 'relationship_type', ['type', 'rel'], normalizeTeamLinkRelationshipType)
    if (typeof val['format'] === 'string') {
        const cleanFmt = val['format'].trim().toLowerCase()
        if (cleanFmt !== val['format']) {
            getTarget()['format'] = cleanFmt
        }
    }

    const rawLimit = val['limit']
    if (typeof rawLimit === 'string') {
        const parsed = parseCanonicalPositiveInt(rawLimit.trim())
        if (parsed !== undefined) {
            getTarget()['limit'] = Math.min(parsed, 500)
        }
    } else if (typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 500) {
        getTarget()['limit'] = 500
    }
    return cloned ?? val
}
