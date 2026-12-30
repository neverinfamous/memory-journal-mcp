/**
 * Search Group — Post-Pagination Result Enrichment
 *
 * Handles `compact` projection, surrogate-safe `max_content_chars` and code-point-safe
 * `max_content_bytes` truncation, universal `include_highlights` hydration across
 * FTS/trigram/semantic/hybrid modes, and store-partitioned 1-hop `include_neighbors` attachment.
 */

import type { IDatabaseAdapter, NeighborSummary } from '../../../database/core/interfaces.js'
import { extractPreview } from '../../resources/core/briefing/preview-helpers.js'
import { sliceUntrustedInline } from '../../resources/fencing-helpers.js'
import { sanitizeAuthor } from '../../../utils/security-utils.js'
import { truncateUtf8BytesSafe, utf8ByteLength } from '../../../utils/utf8-budget.js'
import type { EntryWithSource } from './helpers.js'

const TERM_SPLIT_RE = /[\s"'`.,:;()[\]{}<>/\\|!?]+/
const DEFAULT_COMPACT_MAX_CHARS = 300
const TRUNCATION_ELLIPSIS = '…'
const TRUNCATION_ELLIPSIS_UTF8_BYTES = 3
const MAX_NEIGHBORS_PER_ENTRY = 5
const MAX_TOTAL_NEIGHBORS = 100
const NEIGHBOR_PREVIEW_MAX_CHARS = 120

const COMPACT_STRIPPABLE_NULL_KEYS = [
    'significanceType',
    'autoContext',
    'flagMetadata',
    'deletedAt',
    'projectOwner',
    'issueNumber',
    'issueUrl',
    'prNumber',
    'prUrl',
    'prStatus',
    'workflowRunId',
    'workflowName',
    'workflowStatus',
    'sessionId',
] as const

const COMPACT_STRIPPABLE_NULL_KEY_SET = new Set<string>(COMPACT_STRIPPABLE_NULL_KEYS)

export interface SearchHighlight {
    id: number
    snippet: string
    source?: 'personal' | 'team' | undefined
}

function isDisallowedControlCode(code: number): boolean {
    const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d
    return (
        (code <= 0x1f && !isAllowedWhitespace) ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029
    )
}

/** Strip non-tab/newline C0/C1 and Unicode line/paragraph separators from highlight snippets. */
export function sanitizeHighlightSnippet(snippet: string): string {
    let firstBad = -1
    for (let i = 0; i < snippet.length; i++) {
        if (isDisallowedControlCode(snippet.charCodeAt(i))) {
            firstBad = i
            break
        }
    }
    if (firstBad === -1) return snippet
    let out = snippet.slice(0, firstBad)
    for (let i = firstBad + 1; i < snippet.length; i++) {
        if (!isDisallowedControlCode(snippet.charCodeAt(i))) {
            out += snippet[i] ?? ''
        }
    }
    return out
}

/** Truncate a UTF-16 string to at most `maxChars` code units without splitting surrogate pairs. */
export function truncateSurrogateSafe(value: string, maxChars: number): string {
    if (value.length <= maxChars) return value
    if (maxChars <= 0) return ''
    const lastCode = value.charCodeAt(maxChars - 1)
    const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars
    return value.slice(0, end)
}

function extractQueryTerms(query: string): string[] {
    const seen = new Set<string>()
    const terms: string[] = []
    const trimmed = query.trim()
    if (trimmed === '') return terms
    for (const rawToken of trimmed.split(/\s+/)) {
        const cleaned = rawToken.replace(/^["'`()[\]{}<>]+|["'`()[\]{}<>,;:!?]+$/g, '')
        const lower = cleaned.toLowerCase()
        if (lower.length >= 2 && !seen.has(lower)) {
            seen.add(lower)
            terms.push(cleaned)
            if (terms.length >= 8) return terms
        }
    }
    for (const raw of trimmed.split(TERM_SPLIT_RE)) {
        const lower = raw.toLowerCase()
        if (lower.length < 2 || seen.has(lower)) continue
        seen.add(lower)
        terms.push(raw)
        if (terms.length >= 8) break
    }
    return terms
}

interface CompiledHighlightQuery {
    lowerTerms: string[]
    highlightRe: RegExp | null
}

function compileHighlightQuery(query: string): CompiledHighlightQuery {
    const terms = extractQueryTerms(query)
    if (terms.length === 0) return { lowerTerms: [], highlightRe: null }
    const lowerTerms = terms.map((t) => t.toLowerCase())
    const pattern = [...terms]
        .sort((a, b) => b.length - a.length)
        .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|')
    return { lowerTerms, highlightRe: new RegExp(pattern, 'gi') }
}

function buildExcerptFromCompiled(
    content: string,
    compiled: CompiledHighlightQuery,
    maxChars = 240
): string {
    const clean = sanitizeHighlightSnippet(content)
    if (compiled.lowerTerms.length === 0 || compiled.highlightRe === null) {
        const sliced = truncateSurrogateSafe(clean, maxChars)
        return clean.length > sliced.length ? `${sliced}…` : sliced
    }
    const lower = clean.toLowerCase()
    let bestIdx = -1
    for (const termLower of compiled.lowerTerms) {
        const idx = lower.indexOf(termLower)
        if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx
    }
    const half = Math.floor(maxChars / 2)
    let start = bestIdx === -1 ? 0 : Math.max(0, bestIdx - half)
    if (start > 0) {
        const code = clean.charCodeAt(start)
        if (code >= 0xdc00 && code <= 0xdfff) start += 1
    }
    const windowRaw = truncateSurrogateSafe(clean.slice(start), maxChars)
    compiled.highlightRe.lastIndex = 0
    const highlighted = windowRaw.replace(compiled.highlightRe, (m) => `«${m}»`)
    const prefix = start > 0 ? '…' : ''
    const suffix = start + windowRaw.length < clean.length ? '…' : ''
    return `${prefix}${highlighted}${suffix}`
}

/** Build a bounded term-window excerpt with `«term»` markers for semantic-only hits. */
export function buildBoundedTermExcerpt(content: string, query: string, maxChars = 240): string {
    return buildExcerptFromCompiled(content, compileHighlightQuery(query), maxChars)
}

/** Hydrate universal highlights for final paged entries (reusing FTS snippets when present). */
export function buildUniversalHighlights(
    entries: readonly EntryWithSource[],
    query: string,
    existingHighlights?: readonly SearchHighlight[]
): SearchHighlight[] {
    const byKey = new Map<string, string>()
    for (const h of existingHighlights ?? []) {
        const key = `${h.source ?? 'personal'}:${String(h.id)}`
        if (h.snippet.trim() !== '') {
            byKey.set(key, sanitizeHighlightSnippet(h.snippet))
        }
    }
    let compiled: CompiledHighlightQuery | undefined
    const out: SearchHighlight[] = []
    for (const entry of entries) {
        const id = entry['id']
        if (typeof id !== 'number') continue
        const key = `${entry.source}:${String(id)}`
        const existing = byKey.get(key)
        let snippet: string
        if (existing !== undefined && existing !== '') {
            snippet = existing
        } else {
            compiled ??= compileHighlightQuery(query)
            snippet = buildExcerptFromCompiled(entry.content, compiled)
        }
        out.push({ id, snippet, source: entry.source })
    }
    return out
}

export interface CompactAndTruncationOptions {
    compact?: boolean | undefined
    maxContentChars?: number | undefined
    maxContentBytes?: number | undefined
}

// [INVARIANT] `candidate.length * 3` is a sound O(1) UTF-8 upper bound; reserves `TRUNCATION_ELLIPSIS_UTF8_BYTES` (3 bytes) for `…`.
function applyContentTruncation(
    next: Record<string, unknown>,
    originalContent: string,
    maxChars: number | undefined,
    maxBytes: number | undefined
): void {
    let candidate = originalContent
    let wasTruncated = false

    if (maxChars !== undefined && candidate.length > maxChars) {
        candidate = truncateSurrogateSafe(candidate, maxChars)
        wasTruncated = true
    }
    if (maxBytes !== undefined) {
        if (!wasTruncated && candidate.length * 3 > maxBytes && utf8ByteLength(candidate) > maxBytes) {
            wasTruncated = true
        }
        if (wasTruncated) {
            const bodyByteBudget = Math.max(0, maxBytes - TRUNCATION_ELLIPSIS_UTF8_BYTES)
            if (candidate.length * 3 > bodyByteBudget) {
                candidate = truncateUtf8BytesSafe(candidate, bodyByteBudget)
            }
        }
    }
    if (wasTruncated) {
        next['content'] = `${candidate}${TRUNCATION_ELLIPSIS}`
        next['contentLength'] = originalContent.length
        next['truncated'] = true
    }
}

export function formatSingleCompactOrTruncatedEntry(
    entry: object,
    options: CompactAndTruncationOptions & { omitSource?: boolean }
): Record<string, unknown> {
    const isCompact = options.compact === true
    const maxChars =
        options.maxContentChars ?? (isCompact ? DEFAULT_COMPACT_MAX_CHARS : undefined)
    const maxBytes = options.maxContentBytes
    const content: unknown = Reflect.get(entry, 'content')
    const timestamp: unknown = Reflect.get(entry, 'timestamp')
    if (typeof content !== 'string' || typeof timestamp !== 'string') {
        return { ...entry }
    }
    if (!isCompact && maxChars === undefined && maxBytes === undefined) {
        return { ...entry }
    }

    const next: Record<string, unknown> = isCompact
        ? {
              content,
              timestamp,
              ...(options.omitSource === true ? {} : { source: Reflect.get(entry, 'source') }),
          }
        : {}
    for (const [key, val] of Object.entries(entry)) {
        if (isCompact) {
            if (key === 'content' || key === 'timestamp' || key === 'source') continue
            if (COMPACT_STRIPPABLE_NULL_KEY_SET.has(key) && (val === null || val === undefined)) {
                continue
            }
        } else if (options.omitSource === true && key === 'source') {
            continue
        }
        next[key] = val
    }
    applyContentTruncation(next, content, maxChars, maxBytes)
    return next
}

/** Apply `compact` field stripping and/or surrogate-safe char + UTF-8 byte content truncation. */
export function applyCompactAndTruncation(
    entries: EntryWithSource[],
    options: CompactAndTruncationOptions
): EntryWithSource[] {
    const isCompact = options.compact === true
    const maxChars =
        options.maxContentChars ?? (isCompact ? DEFAULT_COMPACT_MAX_CHARS : undefined)
    const maxBytes = options.maxContentBytes
    if (!isCompact && maxChars === undefined && maxBytes === undefined) return entries

    return entries.map((entry) => {
        let next: EntryWithSource
        if (isCompact) {
            const rebuilt: EntryWithSource = {
                content: entry.content,
                timestamp: entry.timestamp,
                source: entry.source,
            }
            for (const key in entry) {
                if (!Object.hasOwn(entry, key)) continue
                if (key === 'content' || key === 'timestamp' || key === 'source') continue
                const val = entry[key]
                if (COMPACT_STRIPPABLE_NULL_KEY_SET.has(key) && (val === null || val === undefined)) {
                    continue
                }
                rebuilt[key] = val
            }
            next = rebuilt
        } else {
            next = { ...entry }
        }
        applyContentTruncation(next, entry.content, maxChars, maxBytes)
        return next
    })
}

export interface NeighborStores {
    personalDb?: IDatabaseAdapter | undefined
    teamDb?: IDatabaseAdapter | undefined
    additionalTeamAdapters?: ReadonlyMap<string, IDatabaseAdapter> | undefined
}

// [INVARIANT] `MAX_TOTAL_NEIGHBORS` (100) caps unique peers in `seenPeers`; `MAX_NEIGHBORS_PER_ENTRY` (5) caps per-entry fan-out.
function formatNeighborSummaries(
    rawNeighbors: readonly NeighborSummary[],
    storeKey: string,
    isTeamStore: boolean,
    seenPeers: Set<string>
): NeighborSummary[] {
    const formatted: NeighborSummary[] = []
    for (const n of rawNeighbors) {
        if (formatted.length >= MAX_NEIGHBORS_PER_ENTRY) break
        const peerKey = `${storeKey}:${String(n.id)}`
        if (!seenPeers.has(peerKey)) {
            if (seenPeers.size >= MAX_TOTAL_NEIGHBORS) continue
            seenPeers.add(peerKey)
        }
        const preview = sliceUntrustedInline(
            extractPreview(n.preview, NEIGHBOR_PREVIEW_MAX_CHARS, { firstLineOnly: true }),
            NEIGHBOR_PREVIEW_MAX_CHARS + 1
        )
        formatted.push({
            id: n.id,
            direction: n.direction,
            relationshipType: n.relationshipType,
            entryType: n.entryType,
            preview,
            timestamp: n.timestamp,
            ...(isTeamStore && typeof n.author === 'string'
                ? { author: sanitizeAuthor(n.author) }
                : {}),
        })
    }
    return formatted
}

/**
 * Attach store-partitioned 1-hop causal neighbors strictly onto final paged entries.
 * Enforces `MAX_NEIGHBORS_PER_ENTRY = 5` and `MAX_TOTAL_NEIGHBORS = 100` unique peer IDs.
 */
export function attachOneHopNeighbors(
    entries: readonly EntryWithSource[],
    stores: NeighborStores,
    opts: {
        workspaceId?: string | undefined
        projectNumber?: number | undefined
        includeArchived?: boolean | undefined
    }
): EntryWithSource[] {
    if (entries.length === 0) return [...entries]

    const personalIds: number[] = []
    const primaryTeamIds: number[] = []
    const extraTeamIds = new Map<string, number[]>()

    for (const entry of entries) {
        const id = entry['id']
        if (typeof id !== 'number') continue
        if (entry.source === 'personal') {
            personalIds.push(id)
        } else if (entry.team_db === undefined) {
            primaryTeamIds.push(id)
        } else {
            const list = extraTeamIds.get(entry.team_db) ?? []
            list.push(id)
            extraTeamIds.set(entry.team_db, list)
        }
    }

    const queryStore = (
        adapter: IDatabaseAdapter | undefined,
        ids: number[],
        isTeamStore: boolean
    ): Map<number, NeighborSummary[]> => {
        if (
            adapter === undefined ||
            ids.length === 0 ||
            typeof adapter.getNeighborSummariesForEntries !== 'function'
        ) {
            return new Map()
        }
        return adapter.getNeighborSummariesForEntries(ids, {
            workspaceId: opts.workspaceId,
            projectNumber: opts.projectNumber,
            includeArchived: opts.includeArchived,
            maxPerEntry: MAX_NEIGHBORS_PER_ENTRY,
            isTeamStore,
        })
    }

    const personalMap = queryStore(stores.personalDb, personalIds, false)
    const primaryTeamMap = queryStore(stores.teamDb, primaryTeamIds, true)
    const extraTeamMaps = new Map<string, Map<number, NeighborSummary[]>>()
    for (const [label, ids] of extraTeamIds.entries()) {
        extraTeamMaps.set(label, queryStore(stores.additionalTeamAdapters?.get(label), ids, true))
    }

    const seenPeers = new Set<string>()
    return entries.map((entry) => {
        const id = entry['id']
        if (typeof id !== 'number') return entry
        const isTeam = entry.source === 'team'
        const storeKey = isTeam
            ? entry.team_db !== undefined
                ? `team:${entry.team_db}`
                : 'team'
            : 'personal'
        const raw =
            entry.source === 'personal'
                ? personalMap.get(id)
                : entry.team_db === undefined
                  ? primaryTeamMap.get(id)
                  : extraTeamMaps.get(entry.team_db)?.get(id)
        if (raw === undefined || raw.length === 0) return entry
        const neighbors = formatNeighborSummaries(raw, storeKey, isTeam, seenPeers)
        return neighbors.length > 0 ? { ...entry, neighbors } : entry
    })
}
