/**
 * Search-payload healing helpers.
 */

import { healSortByField, healIncludeArchivedField } from './hallucination-healer-fields.js'
import { normalizeProjectFields } from './hallucination-healer-scope.js'
import { parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { SDK_PREPROCESSED_ARGS } from '../../../server/mcp-server/tool-registration/healed-args-marker.js'
import { isRecord, isUnknownArray } from '../../../utils/type-guards.js'
import { getActiveProjectRegistry } from '../../../codemode/worker/registry-state.js'
import { ENTRY_TYPES } from '../../../types/entities.js'
import {
    SESSION_SUMMARY_TAG_ALIASES,
    TECHNICAL_NOTE_ALIASES,
    BUG_FIX_ALIASES,
    isValidCalendarDate,
} from './constants-and-primitives.js'

const SEARCH_ENTRY_TYPE_SET = new Set<string>(ENTRY_TYPES)
const SEARCH_MODE_HEAL_MAP = new Map<string, string>([
    ['keyword', 'fts'],
    ['fulltext', 'fts'],
    ['full-text', 'fts'],
    ['full_text', 'fts'],
    ['fts5', 'fts'],
    ['text', 'fts'],
])

export function healTagListField(obj: Record<string, unknown>, fieldKey: string): boolean {
    let modified = false
    if (fieldKey in obj && typeof obj[fieldKey] === 'string') {
        obj[fieldKey] = obj[fieldKey]
            .split(',')
            .map((t: string) => t.trim())
            .filter(Boolean)
        modified = true
    }
    if (fieldKey in obj && Array.isArray(obj[fieldKey])) {
        let arrayChanged = false
        const healedTags = obj[fieldKey].map((t: unknown) => {
            if (typeof t === 'string') {
                const lower = t.toLowerCase().trim()
                if (SESSION_SUMMARY_TAG_ALIASES.has(lower)) {
                    if (t !== 'session-summary') arrayChanged = true
                    return 'session-summary'
                }
                if (lower === 'commit narrative' || lower === 'commit_narrative') {
                    arrayChanged = true
                    return 'commit-narrative'
                }
            }
            return t
        })
        if (arrayChanged) {
            obj[fieldKey] = healedTags
            modified = true
        }
    }
    return modified
}

export function normalizeTagsField(obj: Record<string, unknown>): boolean {
    let modified = false
    if (obj['tag'] !== undefined && obj['tags'] === undefined) {
        obj['tags'] = obj['tag']
        delete obj['tag']
        modified = true
    }
    if (healTagListField(obj, 'tags')) modified = true
    return modified
}

export function mapKnownEntryTypeAlias(
    etLower: string
): { entryType: string; tag?: string; significanceType?: string } | undefined {
    if (etLower === 'session-summary' || SESSION_SUMMARY_TAG_ALIASES.has(etLower)) {
        return { entryType: 'retrospective', tag: 'session-summary' }
    }
    if (
        etLower === 'architecture' ||
        etLower === 'architecture_decision' ||
        etLower === 'architecture-decision' ||
        etLower === 'architectural_decision' ||
        etLower === 'architectural-decision' ||
        etLower === 'adr'
    ) {
        return { entryType: 'project_decision', significanceType: 'architecture' }
    }
    if (etLower === 'decision') {
        return { entryType: 'project_decision', significanceType: 'decision' }
    }
    if (etLower === 'progress' || etLower === 'status' || etLower === 'development') {
        return { entryType: 'development_note' }
    }
    if (TECHNICAL_NOTE_ALIASES.has(etLower)) return { entryType: 'technical_note', tag: etLower }
    if (BUG_FIX_ALIASES.has(etLower)) return { entryType: 'bug_fix' }
    if (etLower === 'feature') return { entryType: 'feature_implementation' }
    if (etLower === 'meeting') return { entryType: 'meeting_notes' }
    return undefined
}

export function unpackFilterContainers(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const containerKey of ['filters', 'filter']) {
        if (!(containerKey in obj)) continue
        const val = obj[containerKey]
        if (!isRecord(val)) continue
        const nestedEntries = Object.entries(val)
        let hasConflict = false
        for (const [k, v] of nestedEntries) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                hasConflict = true
                break
            }
            if (v === undefined) continue
            if (obj[k] !== undefined && !Object.is(obj[k], v)) {
                hasConflict = true
                break
            }
        }
        if (!hasConflict) {
            for (const [k, v] of nestedEntries) {
                if (v !== undefined && obj[k] === undefined) {
                    obj[k] = v
                }
            }
            Reflect.deleteProperty(obj, containerKey)
            modified = true
        }
    }
    return modified
}

const ENTRY_ID_PREFIX_RE = /^(?:#|(?:entry|id)\s*(?:[:#_]\s*|-(?!-)|\s+))/i

/** Parse canonical positive-integer entry ID strings after stripping explicit `#` / `id:` / `entry-` prefixes (rejecting negatives). */
export function parseHealedEntryIdString(raw: string): number | undefined {
    const trimmed = raw.trim()
    if (trimmed.startsWith('-')) return undefined
    const stripped = trimmed.replace(ENTRY_ID_PREFIX_RE, '').trim()
    if (!/^[1-9]\d*$/.test(stripped)) return undefined
    return parsePositiveProjectNumber(stripped)
}

export function coerceEntryIdField(obj: Record<string, unknown>): boolean {
    if ('entry_id' in obj && typeof obj['entry_id'] === 'string') {
        const parsed = parseHealedEntryIdString(obj['entry_id'])
        if (parsed !== undefined) {
            obj['entry_id'] = parsed
            return true
        }
    }
    return false
}

const SEARCH_KEY_ALIAS_MAP: Record<string, string> = {
    id: 'entry_id',
    entryId: 'entry_id',
    project_id: 'project_number',
    projectId: 'project_number',
    projectNumber: 'project_number',
    repo: 'workspace_id',
    repository: 'workspace_id',
    repo_name: 'workspace_id',
    isPersonal: 'is_personal',
    personal: 'is_personal',
    entryType: 'entry_type',
    type: 'entry_type',
    startDate: 'start_date',
    endDate: 'end_date',
    sortBy: 'sort_by',
    includeTeam: 'include_team',
    includeArchived: 'include_archived',
    includeFacets: 'include_facets',
    includeHighlights: 'include_highlights',
    ftsWeight: 'fts_weight',
    semanticWeight: 'semantic_weight',
    fuzzyMatch: 'fuzzy_match',
    autoCorrect: 'auto_correct',
    exactMatch: 'exact_match',
    similarityThreshold: 'similarity_threshold',
    hintOnEmpty: 'hint_on_empty',
    workflowRunId: 'workflow_run_id',
    prNumber: 'pr_number',
    prStatus: 'pr_status',
    issueNumber: 'issue_number',
    excludeTags: 'exclude_tags',
    excludeTag: 'exclude_tags',
    exclude_tag: 'exclude_tags',
    excludedTags: 'exclude_tags',
    excluded_tags: 'exclude_tags',
    anchorPath: 'anchor_path',
    excludeInvalidatedAnchors: 'exclude_invalidated_anchors',
    minTrustScore: 'min_trust_score',
    validationStatus: 'validation_status',
    sessionId: 'session_id',
    maxContentChars: 'max_content_chars',
    maxContentBytes: 'max_content_bytes',
    includeNeighbors: 'include_neighbors',
}

const VALIDATION_STATUS_HEAL_MAP: ReadonlyMap<string, 'passed' | 'none' | 'failed'> = new Map([
    ['pass', 'passed'],
    ['passed', 'passed'],
    ['ok', 'passed'],
    ['verified', 'passed'],
    ['fail', 'failed'],
    ['failed', 'failed'],
    ['error', 'failed'],
    ['none', 'none'],
    ['unverified', 'none'],
    ['pending', 'none'],
])

function searchAliasValuesEquivalent(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim()
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((v, i) => searchAliasValuesEquivalent(v, b[i]))
    }
    return false
}

function healSearchSortBy(obj: Record<string, unknown>): boolean {
    if ('sort_by' in obj && typeof obj['sort_by'] === 'string') {
        const cleaned = obj['sort_by'].trim().toLowerCase()
        if (
            cleaned === 'blended' ||
            cleaned === 'blend' ||
            cleaned === 'balanced' ||
            cleaned === 'weighted' ||
            cleaned === 'combined'
        ) {
            if (obj['sort_by'] !== 'blended') {
                obj['sort_by'] = 'blended'
                return true
            }
            return false
        }
    }
    return healSortByField(obj)
}

const ISO_DATETIME_PREFIX_RE =
    /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

function normalizeIsoDateField(obj: Record<string, unknown>, key: 'start_date' | 'end_date'): boolean {
    const raw = obj[key]
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    const match = ISO_DATETIME_PREFIX_RE.exec(trimmed)
    if (match?.[1] === undefined) return false
    if (!isValidCalendarDate(match[1]) || !Number.isFinite(Date.parse(trimmed))) return false
    obj[key] = match[1]
    return true
}

const NO_REGISTRY_SENTINEL = Symbol('no-registry')
const UNMODIFIED_SEARCH_HEAL_CACHE = new WeakMap<object, unknown>()
const CANONICAL_SEARCH_KEYS = new Set([
    'query',
    'limit',
    'offset',
    'workspace_id',
    'project_number',
    'entry_type',
    'tags',
    'exclude_tags',
    'is_personal',
    'sort_by',
    'include_archived',
    'start_date',
    'end_date',
    'issue_number',
    'pr_number',
    'pr_status',
    'workflow_run_id',
    'session_id',
    'min_trust_score',
    'validation_status',
    'anchor_path',
    'exclude_invalidated_anchors',
    'mode',
    'exact_match',
    'compact',
    'max_content_chars',
    'max_content_bytes',
    'include_neighbors',
    'include_highlights',
    'include_facets',
    'skip_like_fallback',
    'semantic_weight',
    'fts_weight',
    'threshold',
])

function hasAliasableTags(val: unknown): boolean {
    if (typeof val === 'string') return true
    if (!isUnknownArray(val)) return false
    for (const item of val) {
        if (typeof item !== 'string') continue
        const lower = item.toLowerCase().trim()
        if (
            (SESSION_SUMMARY_TAG_ALIASES.has(lower) && item !== 'session-summary') ||
            lower === 'commit narrative' ||
            lower === 'commit_narrative'
        ) {
            return true
        }
    }
    return false
}

function isCanonicalDirectSearchRecord(obj: Record<string, unknown>): boolean {
    const proto: unknown = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) return false
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        if (!CANONICAL_SEARCH_KEYS.has(k)) return false
    }
    const et = obj['entry_type']
    if (et !== undefined && (typeof et !== 'string' || !SEARCH_ENTRY_TYPE_SET.has(et))) return false
    const sortBy = obj['sort_by']
    if (sortBy !== undefined && sortBy !== 'timestamp' && sortBy !== 'importance' && sortBy !== 'blended') {
        return false
    }
    const vs = obj['validation_status']
    if (vs !== undefined && vs !== 'none' && vs !== 'passed' && vs !== 'failed') return false
    const mode = obj['mode']
    if (mode !== undefined && mode !== 'auto' && mode !== 'fts' && mode !== 'semantic' && mode !== 'hybrid') {
        return false
    }
    const arch = obj['include_archived']
    if (arch !== undefined && typeof arch !== 'boolean') return false
    if (typeof obj['project_number'] === 'string') return false
    const startDate = obj['start_date']
    if (typeof startDate === 'string' && (startDate.includes('T') || startDate.includes('t'))) {
        return false
    }
    const endDate = obj['end_date']
    if (typeof endDate === 'string' && (endDate.includes('T') || endDate.includes('t'))) {
        return false
    }
    if (hasAliasableTags(obj['tags']) || hasAliasableTags(obj['exclude_tags'])) return false
    return true
}

/** Read-safe preprocessor for search schemas: normalizes search filters without synthesizing `content` or write `tags`. */
export function healSearchPayload(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val

    const activeReg = getActiveProjectRegistry() ?? NO_REGISTRY_SENTINEL
    if (UNMODIFIED_SEARCH_HEAL_CACHE.get(val) === activeReg) return val
    if (isCanonicalDirectSearchRecord(val)) {
        UNMODIFIED_SEARCH_HEAL_CACHE.set(val, activeReg)
        return val
    }

    const obj: Record<string, unknown> = { ...val }
    let modified = false

    if (unpackFilterContainers(obj)) modified = true

    for (const badKey in obj) {
        if (!Object.hasOwn(obj, badKey) || !Object.hasOwn(SEARCH_KEY_ALIAS_MAP, badKey)) continue
        const goodKey = SEARCH_KEY_ALIAS_MAP[badKey]
        if (goodKey === undefined) continue
        if (
            goodKey in obj &&
            obj[goodKey] !== undefined &&
            obj[badKey] !== undefined &&
            // [INVARIANT] Preserve conflicting alias keys so downstream .strict() Zod validation fails closed.
            !searchAliasValuesEquivalent(obj[goodKey], obj[badKey])
        ) {
            continue
        }
        if (obj[goodKey] === undefined && obj[badKey] !== undefined) obj[goodKey] = obj[badKey]
        Reflect.deleteProperty(obj, badKey)
        modified = true
    }
    if (coerceEntryIdField(obj)) modified = true
    if (normalizeTagsField(obj)) modified = true
    if (healTagListField(obj, 'exclude_tags')) modified = true
    if (normalizeIsoDateField(obj, 'start_date')) modified = true
    if (normalizeIsoDateField(obj, 'end_date')) modified = true

    if ('entry_type' in obj && typeof obj['entry_type'] === 'string') {
        const rawEntryType = obj['entry_type']
        if (!SEARCH_ENTRY_TYPE_SET.has(rawEntryType)) {
            const etLower = rawEntryType.trim().toLowerCase()
            if (SEARCH_ENTRY_TYPE_SET.has(etLower)) {
                obj['entry_type'] = etLower
                modified = true
            } else {
                const mapped = mapKnownEntryTypeAlias(etLower)
                if (mapped !== undefined && rawEntryType !== mapped.entryType) {
                    obj['entry_type'] = mapped.entryType
                    modified = true
                }
            }
        }
    }
    if ('validation_status' in obj && typeof obj['validation_status'] === 'string') {
        const healedStatus = VALIDATION_STATUS_HEAL_MAP.get(obj['validation_status'].trim().toLowerCase())
        if (healedStatus !== undefined && obj['validation_status'] !== healedStatus) {
            obj['validation_status'] = healedStatus
            modified = true
        }
    }
    if ('mode' in obj && typeof obj['mode'] === 'string') {
        const healedMode = SEARCH_MODE_HEAL_MAP.get(obj['mode'].trim().toLowerCase())
        if (healedMode !== undefined && obj['mode'] !== healedMode) {
            obj['mode'] = healedMode
            modified = true
        }
    }

    if (healSearchSortBy(obj)) modified = true
    if ('sort_order' in obj || 'sortOrder' in obj) {
        Reflect.deleteProperty(obj, 'sort_order')
        Reflect.deleteProperty(obj, 'sortOrder')
        modified = true
    }
    if (normalizeProjectFields(obj)) modified = true
    if (healIncludeArchivedField(obj)) modified = true

    if (!modified) {
        UNMODIFIED_SEARCH_HEAL_CACHE.set(val, activeReg)
        return val
    }
    return obj
}
