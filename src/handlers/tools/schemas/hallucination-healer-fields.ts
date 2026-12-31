/**
 * Field-level payload healers (`title`, `auto_context`, `session-summary`, `relationships`,
 * `sort_by`, `include_archived`, `cursor`/`offset`, and `include_relationships`) plus `anchors` re-exports.
 */

import {
    hasAccomplishedLikeHeader,
    healAutoContext,
    healSessionSummaryContent,
    logNormalizerDebug,
} from '../../../codemode/normalizers/shared-utils.js'
import {
    RELATIONSHIP_TARGET_KEYS,
    RELATIONSHIP_TYPE_KEYS,
    pickRecordField,
    safeString,
} from './entry-constants.js'
import { isRecord } from '../../../utils/type-guards.js'

function isUnknownArray(val: unknown): val is unknown[] {
    return Array.isArray(val)
}

const TITLE_KEYS = ['title', 'heading', 'subject', 'name'] as const

/** Fold title/heading/subject/name aliases into the content as a markdown heading. */
function healTitleField(obj: Record<string, unknown>): boolean {
    let firstTitle: string | undefined
    for (const k of TITLE_KEYS) {
        const val = obj[k]
        if (val === undefined) continue
        if (typeof val !== 'string') return false
        const trimmed = val.trim()
        if (trimmed === '') return false
        if (firstTitle === undefined) firstTitle = trimmed
        else if (trimmed !== firstTitle) return false
    }
    if (firstTitle === undefined) return false
    const cleanTitle = firstTitle.replace(/^#+\s*/, '')
    const currentContent = safeString(obj['content']).trim()
    const hasNoContent =
        !('content' in obj) ||
        obj['content'] === undefined ||
        obj['content'] === null ||
        currentContent === ''
    if (hasNoContent) {
        // [INVARIANT] Update payloads (entry_id/id) fully overwrite content, so a
        // bare title must never synthesize a replacement body.
        if (!('query' in obj) && !isUpdatePayload(obj)) obj['content'] = `# ${cleanTitle}`
    } else if (!currentContent.startsWith(`# ${cleanTitle}`)) {
        obj['content'] = `# ${cleanTitle}\n\n${currentContent}`
    }
    delete obj['title']
    delete obj['heading']
    delete obj['subject']
    delete obj['name']
    return true
}

function repairSingleQuotedJson(raw: string): string | undefined {
    try {
        JSON.parse(raw)
        return undefined
    } catch {
        // Proceed to single-quote repair below.
    }
    try {
        const fixed = raw.replace(/'/g, '"')
        const parsed: unknown = JSON.parse(fixed)
        return JSON.stringify(parsed)
    } catch (err) {
        logNormalizerDebug('Could not repair single-quoted auto_context JSON', {
            module: 'HallucinationHealer',
            error: err instanceof Error ? err.message : String(err),
        })
        return undefined
    }
}

function isEmptyAutoContextJson(rawStr: string): boolean {
    const trimmed = rawStr.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
    try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!isRecord(parsed)) return false
        const rec = parsed
        const keys = Object.keys(rec)
        if (keys.length === 0) return true
        if (keys.length === 1 && keys[0] === 'commits') {
            return Array.isArray(rec['commits']) && rec['commits'].length === 0
        }
        return false
    } catch {
        // Leave non-JSON strings untouched so downstream Zod validation reports a structured error.
        return false
    }
}

/** Normalise object-valued, key-aliased, or single-quoted `auto_context` into a JSON string (or drop empties). */
function healAutoContextField(obj: Record<string, unknown>): boolean {
    if (!('auto_context' in obj)) return false
    let modified = false

    const rawAutoContext = obj['auto_context']
    if (isRecord(rawAutoContext)) {
        obj['auto_context'] = { ...rawAutoContext }
        healAutoContext(obj)
        try {
            obj['auto_context'] = JSON.stringify(obj['auto_context'])
            modified = true
        } catch (err) {
            logNormalizerDebug('Could not stringify auto_context object', {
                module: 'HallucinationHealer',
                error: err instanceof Error ? err.message : String(err),
            })
        }
    } else if (typeof obj['auto_context'] === 'string') {
        const beforeStr = obj['auto_context']
        healAutoContext(obj)
        if (obj['auto_context'] !== beforeStr) modified = true
    }
    if (typeof obj['auto_context'] !== 'string') return modified

    let rawStr = obj['auto_context']
    const trimmedLower = rawStr.trim().toLowerCase()
    if (trimmedLower.startsWith('{') && trimmedLower.includes("'")) {
        const repaired = repairSingleQuotedJson(rawStr)
        if (repaired !== undefined) {
            obj['auto_context'] = repaired
            rawStr = repaired
            modified = true
        }
    }

    const ac = rawStr.trim().toLowerCase()
    if (ac === 'none' || ac === '{}' || ac === '{"commits":[]}' || isEmptyAutoContextJson(rawStr)) {
        delete obj['auto_context']
        return true
    }

    return modified
}

/** Set `entry_type` to `'retrospective'` and normalize 4-header structure for `session-summary`-tagged direct MCP calls (stripping the tag on consolidation summaries). */
export function healSessionSummaryPayload(obj: Record<string, unknown>): boolean {
    if ('query' in obj || !Array.isArray(obj['tags']) || !obj['tags'].includes('session-summary')) {
        return false
    }
    if (
        obj['tags'].includes('semantic-summary') ||
        obj['tags'].includes('cms-02-nrem-consolidation')
    ) {
        obj['tags'] = obj['tags'].filter((t: unknown) => t !== 'session-summary')
        return true
    }
    let modified = false
    const isUpdate = isUpdatePayload(obj)
    if (!isUpdate && obj['entry_type'] === undefined) {
        obj['entry_type'] = 'retrospective'
        modified = true
    }
    if (typeof obj['content'] === 'string' && /^#+\s+/m.test(obj['content'])) {
        if (!isUpdate || hasAccomplishedLikeHeader(obj['content'])) {
            const healed = healSessionSummaryContent(obj['content'], {
                normalizeSynonyms: true,
                usePeriodOnNone: true,
            })
            if (healed !== obj['content']) {
                obj['content'] = healed
                modified = true
            }
        }
    }
    return modified
}

export function healTitleAndAutoContext(obj: Record<string, unknown>): boolean {
    const titleModified = healTitleField(obj)
    const autoContextModified = healAutoContextField(obj)
    return titleModified || autoContextModified
}

const RELATION_KEY_MAP: Record<string, string> = {
    evolves_from: 'evolves_from',
    evolvesFrom: 'evolves_from',
    builds_on: 'evolves_from',
    buildsOn: 'evolves_from',
    continues: 'evolves_from',
    evolves: 'evolves_from',
    supersedes: 'evolves_from',
    follows: 'evolves_from',
    references: 'references',
    implements: 'implements',
    clarifies: 'clarifies',
    response_to: 'response_to',
    responseTo: 'response_to',
    blocked_by: 'blocked_by',
    blockedBy: 'blocked_by',
    resolved: 'resolved',
    resolves: 'resolved',
    caused: 'caused',
    caused_by: 'caused_by',
    causedBy: 'caused_by',
    relates_to: 'references',
    relatesTo: 'references',
    related_to: 'references',
    relatedTo: 'references',
    duplicates: 'references',
    depends_on: 'blocked_by',
    dependsOn: 'blocked_by',
}

/** Update payloads identify an existing entry; their `content` replaces the stored body. */
export function isUpdatePayload(obj: Record<string, unknown>): boolean {
    return 'entry_id' in obj || 'entryId' in obj || 'id' in obj
}

function appendLabeledContent(obj: Record<string, unknown>, label: string, value: string): void {
    const trimmed = value.trim()
    if (trimmed === '') return
    const currentContent = safeString(obj['content']).trim()
    if (currentContent === '' && isUpdatePayload(obj)) return
    obj['content'] = currentContent !== '' ? `${currentContent}\n\n**${label}:** ${trimmed}` : trimmed
}

function readRelationshipItem(
    item: unknown,
    canonicalType: string
): { targetId?: number; relType: string } {
    if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0) {
        return { targetId: item, relType: canonicalType }
    }
    if (typeof item === 'string') {
        const trimmed = item.trim()
        if (/^[1-9]\d*$/.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && String(parsed) === trimmed) {
                return { targetId: parsed, relType: canonicalType }
            }
        }
    }
    if (!isRecord(item)) return { relType: canonicalType }
    const itemObj = item
    const rawId = pickRecordField(itemObj, RELATIONSHIP_TARGET_KEYS)
    let targetId: number | undefined
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) targetId = rawId
    else if (typeof rawId === 'string') {
        const trimmed = rawId.trim()
        if (/^[1-9]\d*$/.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && String(parsed) === trimmed) targetId = parsed
        }
    }
    const explicitType = pickRecordField(itemObj, RELATIONSHIP_TYPE_KEYS)
    const relType =
        typeof explicitType === 'string' && explicitType.trim() !== ''
            ? explicitType.trim()
            : canonicalType
    return targetId !== undefined ? { targetId, relType } : { relType }
}

function pushUniqueRelationship(
    obj: Record<string, unknown>,
    targetId: number,
    relType: string
): void {
    const existing = obj['relationships']
    const relList: unknown[] = isUnknownArray(existing) ? [...existing] : []
    obj['relationships'] = relList
    const alreadyExists = relList.some(
        (r) =>
            isRecord(r) &&
            RELATIONSHIP_TARGET_KEYS.some((k) => r[k] === targetId) &&
            RELATIONSHIP_TYPE_KEYS.some((k) => r[k] === relType)
    )
    if (!alreadyExists) relList.push({ targetId, relationType: relType })
}

/** Fold top-level relationship parameters (evolves_from, references, implements, etc.) into the relationships array. */
export function healRelationshipFields(obj: Record<string, unknown>): boolean {
    let modified = false

    if (obj['relationship'] !== undefined && obj['relationships'] === undefined) {
        obj['relationships'] = Array.isArray(obj['relationship']) ? obj['relationship'] : [obj['relationship']]
        Reflect.deleteProperty(obj, 'relationship')
        modified = true
    }

    for (const key in obj) {
        if (!Object.hasOwn(obj, key) || !Object.hasOwn(RELATION_KEY_MAP, key)) continue
        const canonicalType = RELATION_KEY_MAP[key]
        if (canonicalType === undefined) continue
        const val = obj[key]

        if (
            key === 'references' &&
            typeof val === 'string' &&
            val.trim() !== '' &&
            !/^-?\d+$/.test(val.trim())
        ) {
            Reflect.deleteProperty(obj, key)
            appendLabeledContent(obj, 'References', val)
            modified = true
            continue
        }

        const items = Array.isArray(val) ? val : [val]
        if (items.length === 0) continue
        if (obj['relationships'] !== undefined && !isUnknownArray(obj['relationships'])) {
            continue
        }
        let hasInvalidItem = false
        for (const item of items) {
            const parsed = readRelationshipItem(item, canonicalType)
            if (parsed.targetId !== undefined) {
                pushUniqueRelationship(obj, parsed.targetId, parsed.relType)
                modified = true
            } else if (
                typeof item === 'string' &&
                item.trim() !== '' &&
                !/^-?\d+$/.test(item.trim())
            ) {
                appendLabeledContent(obj, key, item)
                modified = true
            } else {
                hasInvalidItem = true
            }
        }
        if (!hasInvalidItem) {
            Reflect.deleteProperty(obj, key)
            modified = true
        }
    }

    return modified
}

export { coerceAnchorStatusAlias, healAnchorsField } from './hallucination-healer-anchors.js'

const SORT_BY_ALIAS_MAP: Record<string, 'timestamp' | 'importance'> = {
    timestamp: 'timestamp',
    date: 'timestamp',
    created_at: 'timestamp',
    created: 'timestamp',
    updated_at: 'timestamp',
    updated: 'timestamp',
    time: 'timestamp',
    recent: 'timestamp',
    newest: 'timestamp',
    latest: 'timestamp',
    chronological: 'timestamp',
    id: 'timestamp',
    importance: 'importance',
    score: 'importance',
    relevance: 'importance',
    rank: 'importance',
    impact: 'importance',
    impact_score: 'importance',
    trust: 'importance',
    trust_score: 'importance',
    priority: 'importance',
    significance: 'importance',
}

export function normalizeEntrySortByValue(raw: unknown): 'timestamp' | 'importance' | undefined {
    if (typeof raw !== 'string') return undefined
    const cleaned = raw.trim().toLowerCase().replace(/_(?:asc|desc)$/i, '')
    return Object.hasOwn(SORT_BY_ALIAS_MAP, cleaned) ? SORT_BY_ALIAS_MAP[cleaned] : undefined
}

const SORT_BY_ALIAS_KEYS = ['sortBy', 'order_by', 'sort', 'order'] as const

type CanonicalSortMode = 'timestamp' | 'importance' | 'blended'

function resolveCanonicalSortMode(raw: unknown): CanonicalSortMode | undefined {
    if (typeof raw !== 'string') return undefined
    if (raw.trim().toLowerCase() === 'blended') return 'blended'
    return normalizeEntrySortByValue(raw)
}

/** Normalise common `sort_by` values and unambiguous `sortBy`/`order_by`/`sort`/`order` aliases while preserving conflicts fail-closed. */
export function healSortByField(obj: Record<string, unknown>): boolean {
    let modified = false
    if (Object.hasOwn(obj, 'sort_by') && typeof obj['sort_by'] === 'string') {
        const mapped = normalizeEntrySortByValue(obj['sort_by'])
        if (mapped !== undefined && mapped !== obj['sort_by']) {
            obj['sort_by'] = mapped
            modified = true
        }
    }
    const matched: [string, CanonicalSortMode][] = []
    for (const key of SORT_BY_ALIAS_KEYS) {
        if (!Object.hasOwn(obj, key)) continue
        const mode = resolveCanonicalSortMode(obj[key])
        if (mode !== undefined) matched.push([key, mode])
    }
    if (matched.length === 0) return modified
    const hasCanonical = Object.hasOwn(obj, 'sort_by') && obj['sort_by'] !== undefined
    const target = hasCanonical ? resolveCanonicalSortMode(obj['sort_by']) : matched[0]?.[1]
    if (target === undefined) return modified
    if (!hasCanonical) {
        if (matched.some(([, m]) => m !== target)) return modified
        obj['sort_by'] = target
        modified = true
    }
    for (const [key, mode] of matched) {
        if (mode === target) {
            Reflect.deleteProperty(obj, key)
            modified = true
        }
    }
    return modified
}

/** Normalise `is_archived`, `isArchived`, `archived`, and `includeArchived` into `include_archived` on read/search payloads. */
export function healIncludeArchivedField(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const aliasKey of ['is_archived', 'isArchived', 'archived', 'includeArchived'] as const) {
        if (!(aliasKey in obj)) continue
        const rawVal = obj[aliasKey]
        if (typeof rawVal !== 'boolean') continue
        if (obj['include_archived'] === undefined) {
            obj['include_archived'] = rawVal
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
            continue
        }
        if (obj['include_archived'] === rawVal) {
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
        }
    }
    return modified
}

/** Promote a non-negative integer `cursor` string into `offset` or strip redundant duplicates. */
export function healCursorOffsetField(obj: Record<string, unknown>): boolean {
    if (typeof obj['cursor'] !== 'string') return false
    const trimmed = obj['cursor'].trim()
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return false
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || String(parsed) !== trimmed) return false
    const existingOffset = obj['offset']
    if (existingOffset === undefined) {
        obj['offset'] = parsed
        Reflect.deleteProperty(obj, 'cursor')
        return true
    }
    const offsetStr =
        typeof existingOffset === 'string' || typeof existingOffset === 'number'
            ? String(existingOffset).trim()
            : undefined
    if (offsetStr === trimmed) {
        Reflect.deleteProperty(obj, 'cursor')
        return true
    }
    return false
}

const INCLUDE_RELATIONSHIPS_ALIAS_KEYS = [
    'include_relations',
    'includeRelations',
    'includeRelationships',
] as const

/** Promote boolean `include_relations` / camelCase aliases into `include_relationships`, preserving conflicts fail-closed. */
export function healIncludeRelationshipsField(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const aliasKey of INCLUDE_RELATIONSHIPS_ALIAS_KEYS) {
        if (!Object.hasOwn(obj, aliasKey)) continue
        const rawVal = obj[aliasKey]
        if (typeof rawVal !== 'boolean') continue
        const canonicalVal = Object.hasOwn(obj, 'include_relationships')
            ? obj['include_relationships']
            : undefined
        if (canonicalVal === undefined) {
            obj['include_relationships'] = rawVal
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
            continue
        }
        if (canonicalVal === rawVal) {
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
        }
    }
    return modified
}
