/**
 * Shared zero-dependency context and byte-limit parsers used by both the host Code Mode
 * dispatcher (`sandbox-user-context.ts`) and worker nested execution (`nested-exec-payload.ts`).
 * [BOUNDARY] Worker-thread safe (zero host imports; bundled into `dist/worker-script.js`).
 */

import {
    looksLikeJsonWrapperCandidate,
    looksLikePlausibleJsonContainer,
} from './context-wrapper-heuristics.js'

function isPlainContextRecord(val: unknown): val is Record<string, unknown> {
    return typeof val === 'object' && val !== null && !Array.isArray(val)
}

/** [INVARIANT] Drops own `__proto__`, `constructor`, and `prototype` keys to prevent prototype pollution. */
function stripDangerousOwnKeys(record: Record<string, unknown>): Record<string, unknown> {
    const clean: Record<string, unknown> = {}
    for (const key of Object.keys(record)) {
        if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
            clean[key] = record[key]
        }
    }
    return clean
}

const BYTE_SIZE_RE = /^(\d+(?:\.\d+)?)\s*(kb|mb|bytes|b)?$/i

function scaleByteLimit(num: number, mult: number): number | undefined {
    const scaled = Math.round(num * mult)
    return Number.isSafeInteger(scaled) && scaled > 0 ? scaled : undefined
}

/**
 * Parses positive byte or kilobyte size limits (`1024`, `"64kb"`, `"2mb"`, `"512b"`).
 * Rejects non-finite numbers, overflowed products, sub-byte rounding to zero, and trailing junk.
 */
export function parseByteSizeValue(
    val: unknown,
    defaultUnit: 'b' | 'kb' = 'b'
): number | undefined {
    const defaultMult = defaultUnit === 'kb' ? 1024 : 1
    if (typeof val === 'number') {
        return Number.isFinite(val) && val > 0 ? scaleByteLimit(val, defaultMult) : undefined
    }
    if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed.length === 0 || trimmed.length > 64) return undefined
        const match = BYTE_SIZE_RE.exec(trimmed)
        if (match?.[1] !== undefined) {
            const num = Number(match[1])
            if (!Number.isFinite(num) || num <= 0) return undefined
            const unit = (match[2] ?? defaultUnit).toLowerCase()
            const mult = unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1
            return scaleByteLimit(num, mult)
        }
    }
    return undefined
}

export const MAX_CONTEXT_JSON_DEPTH = 64
export const MAX_CONTEXT_JSON_ELEMENTS = 25_000
export const MAX_NESTED_CONTEXT_JSON_DEPTH = 12
export const MAX_NESTED_CONTEXT_JSON_ELEMENTS = 2_000

/**
 * Single-pass $O(N)$ pre-`JSON.parse` structural depth and element-count check
 * so stringified `context` payloads cannot amplify past object bounds.
 * [INVARIANT] Rejects over-depth or over-element inputs before `JSON.parse` runs (DoS guard).
 */
export function checkJsonStringStructuralBounds(
    trimmed: string,
    maxDepth: number,
    maxElements: number
): { overDepth: boolean; overElements: boolean } {
    let inString = false
    let escaped = false
    let depth = 0
    let elements = 0
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed.charCodeAt(i)
        if (inString) {
            if (escaped) {
                escaped = false
            } else if (ch === 0x5c) {
                escaped = true
            } else if (ch === 0x22) {
                inString = false
            }
            continue
        }
        if (ch === 0x22) {
            inString = true
        } else if (ch === 0x7b || ch === 0x5b) {
            depth++
            if (depth > maxDepth) return { overDepth: true, overElements: false }
            elements++
            if (elements > maxElements) return { overDepth: false, overElements: true }
        } else if (ch === 0x7d || ch === 0x5d) {
            if (depth > 0) depth--
        } else if (ch === 0x2c) {
            elements++
            if (elements > maxElements) return { overDepth: false, overElements: true }
        }
    }
    return { overDepth: false, overElements: false }
}

interface BoundedStringContextOptions {
    maxDepth?: number
    maxElements?: number
    failOnOverBounds?: boolean
    rejectMalformedWrapper?: boolean
    overBoundsError?: string
}

const MALFORMED_WRAPPER_ERROR =
    'Malformed JSON string in context parameter (failed JSON.parse). Pass context as a plain JSON object (e.g., { content: "..." }) instead of a serialized string, or fix JSON escaping.'

function parseBoundedStringContext(
    raw: string,
    opts?: BoundedStringContextOptions
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
    const trimmed = raw.trim()
    const rejectMalformed = opts?.rejectMalformedWrapper === true
    if (!looksLikePlausibleJsonContainer(trimmed)) {
        if (rejectMalformed && looksLikeJsonWrapperCandidate(trimmed)) {
            return { ok: false, error: MALFORMED_WRAPPER_ERROR }
        }
        return { ok: true, value: { content: raw, text: raw, raw } }
    }
    const bounds = checkJsonStringStructuralBounds(
        trimmed,
        opts?.maxDepth ?? MAX_CONTEXT_JSON_DEPTH,
        opts?.maxElements ?? MAX_CONTEXT_JSON_ELEMENTS
    )
    if (bounds.overDepth || bounds.overElements) {
        if (opts?.failOnOverBounds === true) {
            return {
                ok: false,
                error:
                    opts.overBoundsError ??
                    'Context exceeds maximum nesting depth or element bounds.',
            }
        }
        return { ok: true, value: { content: raw, text: raw, raw } }
    }
    try {
        const parsed: unknown = JSON.parse(trimmed)
        return {
            ok: true,
            value: isPlainContextRecord(parsed)
                ? stripDangerousOwnKeys(parsed)
                : { value: parsed, raw, text: raw, content: raw },
        }
    } catch {
        if (rejectMalformed && looksLikeJsonWrapperCandidate(trimmed)) {
            return { ok: false, error: MALFORMED_WRAPPER_ERROR }
        }
        return { ok: true, value: { content: raw, text: raw, raw } }
    }
}

/** Parses stringified `context` payloads, returning structured records for JSON objects. */
export function parseStringContextPayload(
    raw: string,
    opts?: { maxDepth?: number; maxElements?: number }
): Record<string, unknown> {
    const res = parseBoundedStringContext(raw, opts)
    return res.ok ? res.value : { content: raw, text: raw, raw }
}

/**
 * Parses top-level stringified `context` payloads and fails closed on malformed
 * or unbraced JSON wrapper strings (such as `{"content":...}` or `content: "..."`)
 * or exceeded depth/element bounds so broken wrappers are not silently persisted
 * verbatim as `context.content`.
 */
export function parseTopLevelStringContextPayload(
    raw: string,
    opts?: { maxDepth?: number; maxElements?: number }
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
    return parseBoundedStringContext(raw, {
        ...opts,
        failOnOverBounds: true,
        rejectMalformedWrapper: true,
    })
}

/** Strict bounded parser for nested `executeCode` string `context` arguments. */
export function parseNestedStringContextPayload(
    raw: string
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
    return parseBoundedStringContext(raw, {
        maxDepth: MAX_NESTED_CONTEXT_JSON_DEPTH,
        maxElements: MAX_NESTED_CONTEXT_JSON_ELEMENTS,
        failOnOverBounds: true,
        rejectMalformedWrapper: true,
        overBoundsError: 'Nested context exceeds maximum nesting depth or element bounds.',
    })
}

const OPTIONAL_QUERY_SEARCH_FIELDS = [
    'tags',
    'exclude_tags',
    'mode',
    'entry_type',
    'significance_type',
    'start_date',
    'end_date',
    'sort_by',
    'sort_order',
    'is_personal',
    'offset',
    'use_semantic',
    'cursor',
    'include_team',
    'include_archived',
    'fuzzy_match',
    'auto_correct',
    'min_importance',
    'session_id',
    'compact',
    'max_content_chars',
    'max_content_bytes',
    'anchor_path',
    'exclude_invalidated_anchors',
    'min_trust_score',
    'validation_status',
    'include_highlights',
    'include_neighbors',
    'issue_number',
    'pr_number',
    'pr_status',
    'workflow_run_id',
    'include_facets',
    'fts_weight',
    'semantic_weight',
    'exact_match',
] as const

const QUERY_SEARCH_CAMEL_ALIASES: readonly (readonly [string, string])[] = [
    ['excludeTags', 'exclude_tags'],
    ['entryType', 'entry_type'],
    ['significanceType', 'significance_type'],
    ['startDate', 'start_date'],
    ['endDate', 'end_date'],
    ['sortBy', 'sort_by'],
    ['sortOrder', 'sort_order'],
    ['isPersonal', 'is_personal'],
    ['useSemantic', 'use_semantic'],
    ['includeTeam', 'include_team'],
    ['includeArchived', 'include_archived'],
    ['fuzzyMatch', 'fuzzy_match'],
    ['autoCorrect', 'auto_correct'],
    ['minImportance', 'min_importance'],
    ['sessionId', 'session_id'],
    ['maxContentChars', 'max_content_chars'],
    ['maxContentBytes', 'max_content_bytes'],
    ['anchorPath', 'anchor_path'],
    ['excludeInvalidatedAnchors', 'exclude_invalidated_anchors'],
    ['minTrustScore', 'min_trust_score'],
    ['validationStatus', 'validation_status'],
    ['includeHighlights', 'include_highlights'],
    ['includeNeighbors', 'include_neighbors'],
    ['issueNumber', 'issue_number'],
    ['prNumber', 'pr_number'],
    ['prStatus', 'pr_status'],
    ['workflowRunId', 'workflow_run_id'],
    ['includeFacets', 'include_facets'],
    ['ftsWeight', 'fts_weight'],
    ['semanticWeight', 'semantic_weight'],
    ['exactMatch', 'exact_match'],
]

/** Forwards supported `searchEntries` filters and explicit `limit` onto a synthesized query payload. */
export function appendOptionalQuerySearchFields(
    searchPayload: Record<string, unknown>,
    source: Record<string, unknown>,
    fallbackLimit?: unknown
): void {
    const rawLimit = source['limit'] !== undefined ? source['limit'] : fallbackLimit
    if (rawLimit !== undefined) {
        searchPayload['limit'] = rawLimit
    }
    for (const key of OPTIONAL_QUERY_SEARCH_FIELDS) {
        if (source[key] !== undefined && searchPayload[key] === undefined) {
            searchPayload[key] = source[key]
        }
    }
    for (const [camelKey, snakeKey] of QUERY_SEARCH_CAMEL_ALIASES) {
        if (source[snakeKey] === undefined && source[camelKey] !== undefined && searchPayload[snakeKey] === undefined) {
            searchPayload[snakeKey] = source[camelKey]
        }
    }
    if (source['use_test_db'] === true || source['useTestDb'] === true) {
        searchPayload['use_test_db'] = true
    }
}

/** Normalizes arbitrary `context` values into a mutable plain record wrapper. */
export function normalizeUserContextPayload(context: unknown): Record<string, unknown> {
    if (context === undefined || context === null) return {}
    if (isPlainContextRecord(context)) return stripDangerousOwnKeys(context)
    if (typeof context === 'string') return parseStringContextPayload(context)
    return { value: context, raw: context }
}
