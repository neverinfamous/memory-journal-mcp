/**
 * Search Group — Post-Pagination Result Enrichment
 *
 * Handles `compact` projection, surrogate-safe `max_content_chars` truncation,
 * universal `include_highlights` hydration across FTS/trigram/hybrid modes,
 * and store-partitioned 1-hop `include_neighbors` attachment with preview fencing.
 */

import type { IDatabaseAdapter, NeighborSummary } from '../../../database/core/interfaces.js'
import { extractPreview } from '../../resources/core/briefing/preview-helpers.js'
import { sliceUntrustedInline } from '../../resources/fencing-helpers.js'
import { sanitizeAuthor } from '../../../utils/security-utils.js'
import type { EntryWithSource } from './helpers.js'

const TERM_SPLIT_RE = /[\s"'`.,:;()[\]{}<>/\\|!?]+/
const DEFAULT_COMPACT_MAX_CHARS = 300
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

export interface SearchHighlight {
    id: number
    snippet: string
    source?: 'personal' | 'team' | undefined
}

/** Strip non-tab/newline C0/C1 and Unicode line/paragraph separators from highlight snippets. */
export function sanitizeHighlightSnippet(snippet: string): string {
    let out = ''
    for (let i = 0; i < snippet.length; i++) {
        const code = snippet.charCodeAt(i)
        const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d
        const isControl =
            (code <= 0x1f && !isAllowedWhitespace) ||
            (code >= 0x7f && code <= 0x9f) ||
            code === 0x2028 ||
            code === 0x2029
        if (!isControl) out += snippet[i] ?? ''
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

/** Build a bounded term-window excerpt with `«term»` markers for semantic-only hits. */
export function buildBoundedTermExcerpt(content: string, query: string, maxChars = 240): string {
    const clean = sanitizeHighlightSnippet(content)
    const terms = extractQueryTerms(query)
    if (terms.length === 0) {
        const sliced = truncateSurrogateSafe(clean, maxChars)
        return clean.length > sliced.length ? `${sliced}…` : sliced
    }
    const lower = clean.toLowerCase()
    let bestIdx = -1
    for (const term of terms) {
        const idx = lower.indexOf(term.toLowerCase())
        if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx
    }
    const half = Math.floor(maxChars / 2)
    let start = bestIdx === -1 ? 0 : Math.max(0, bestIdx - half)
    if (start > 0) {
        const code = clean.charCodeAt(start)
        if (code >= 0xdc00 && code <= 0xdfff) start += 1
    }
    const windowRaw = truncateSurrogateSafe(clean.slice(start), maxChars)
    const pattern = [...terms]
        .sort((a, b) => b.length - a.length)
        .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|')
    const highlighted = windowRaw.replace(new RegExp(pattern, 'gi'), (m) => `«${m}»`)
    const prefix = start > 0 ? '…' : ''
    const suffix = start + windowRaw.length < clean.length ? '…' : ''
    return `${prefix}${highlighted}${suffix}`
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
    const out: SearchHighlight[] = []
    for (const entry of entries) {
        const id = entry['id']
        if (typeof id !== 'number') continue
        const key = `${entry.source}:${String(id)}`
        const existing = byKey.get(key)
        const snippet =
            existing !== undefined && existing !== ''
                ? existing
                : buildBoundedTermExcerpt(entry.content, query)
        out.push({ id, snippet, source: entry.source })
    }
    return out
}

/** Apply `compact` field stripping and/or surrogate-safe `max_content_chars` truncation. */
export function applyCompactAndTruncation(
    entries: readonly EntryWithSource[],
    options: { compact?: boolean | undefined; maxContentChars?: number | undefined }
): EntryWithSource[] {
    const isCompact = options.compact === true
    const maxChars =
        options.maxContentChars ?? (isCompact ? DEFAULT_COMPACT_MAX_CHARS : undefined)
    if (!isCompact && maxChars === undefined) return [...entries]

    return entries.map((entry) => {
        const next: EntryWithSource = { ...entry }
        if (isCompact) {
            for (const key of COMPACT_STRIPPABLE_NULL_KEYS) {
                if (next[key] === null || next[key] === undefined) {
                    Reflect.deleteProperty(next, key)
                }
            }
        }
        if (maxChars !== undefined && next.content.length > maxChars) {
            const fullLen = next.content.length
            next.content = `${truncateSurrogateSafe(next.content, maxChars)}…`
            next['contentLength'] = fullLen
            next['truncated'] = true
        }
        return next
    })
}

export interface NeighborStores {
    personalDb?: IDatabaseAdapter | undefined
    teamDb?: IDatabaseAdapter | undefined
    additionalTeamAdapters?: ReadonlyMap<string, IDatabaseAdapter> | undefined
}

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
            NEIGHBOR_PREVIEW_MAX_CHARS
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
