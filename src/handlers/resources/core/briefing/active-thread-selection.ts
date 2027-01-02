/**
 * Briefing — Active-Thread Deduplication & Tiered Selection
 */

import type { ActiveThreadRow } from '../../../../database/sqlite-adapter/graph-pivots.js'
import { clipPreview, extractPreview } from './preview-helpers.js'

/** Maximum active threads rendered in the Graph row. */
export const ACTIVE_THREAD_LIMIT = 3
/** Preview length for active-thread labels. */
export const THREAD_PREVIEW_LENGTH = 60

/** Maximum raw first-line length inspected before active-thread dedup normalization. */
const ACTIVE_THREAD_DEDUP_SCAN_LENGTH = 240
const BACKTICK_HEX_SHA_RE = /`([0-9a-f]{4,40})(…?)`/g
const WORD_HEX_TOKEN_RE = /\b[0-9a-f]{7,40}\b/g
const ASCII_DIGIT_RE = /\d/
const PROVENANCE_SEGMENT_SET = new Set<string>([
    '#',
    '##',
    'commit #',
    'commits #',
    'sha #',
    'entry ##',
    'journal ##',
    'linked to ##',
    '#-#-#',
])

/** Minimum normalized preview key length before cross-section `Latest:`/`Summary:` seeding suppresses active threads. */
const ACTIVE_THREAD_CROSS_SECTION_MIN_KEY_LEN = 12

function isProvenanceParenSegment(rawSegment: string, workspaceLower: string): boolean {
    const cleaned = rawSegment
        .replaceAll('`', '')
        .replace(/…+$/, '')
        .replace(/\s+/g, ' ')
        .trim()
    if (cleaned === '') return false
    if (PROVENANCE_SEGMENT_SET.has(cleaned)) return true
    // [INVARIANT] Operates on pre-masked tokens from `maskDedupDigitsAndHex` (digits/SHAs collapsed to `#`); do not add raw literals.
    if (cleaned === '#-#-#-audit-pass#') return true
    return workspaceLower !== '' && workspaceLower !== 'default' && cleaned === workspaceLower
}

/**
 * Strip a trailing `(...)` parenthetical in linear `O(N)` time only when every delimited segment
 * is provenance metadata (commit SHA, entry ref, date, or active workspace name), preserving
 * semantic qualifiers such as `(oauth #.#)` vs `(session cookies)`.
 */
export function stripTrailingProvenanceParens(text: string, workspaceLower: string): string {
    const trimmed = text.replace(/:+$/, '').trimEnd()
    if (!trimmed.endsWith(')')) return trimmed
    let openIdx = -1
    for (let i = trimmed.length - 2; i >= 0; i--) {
        const ch = trimmed[i]
        if (ch === ')') return trimmed
        if (ch === '(') {
            openIdx = i
            break
        }
    }
    if (openIdx <= 0) return trimmed
    const prefix = trimmed.slice(0, openIdx).trimEnd()
    if (prefix.length === 0) return trimmed
    const segments = trimmed.slice(openIdx + 1, -1).split(/[,;/]/)
    for (const seg of segments) {
        if (!isProvenanceParenSegment(seg, workspaceLower)) return trimmed
    }
    return prefix
}

function stripClippedTrailingEllipsis(clipped: string): string {
    if (clipped.endsWith('…')) return clipped.slice(0, -1).trimEnd()
    let tickEnd = clipped.length
    while (tickEnd > 0 && clipped.charCodeAt(tickEnd - 1) === 96) tickEnd--
    if (tickEnd < clipped.length && tickEnd > 0 && clipped[tickEnd - 1] === '…') {
        return `${clipped.slice(0, tickEnd - 1)}${clipped.slice(tickEnd)}`
    }
    return clipped
}

function maskDedupDigitsAndHex(raw: string): string {
    return raw
        .toLowerCase()
        .replace(BACKTICK_HEX_SHA_RE, (full, hex: string, ellipsis: string) =>
            hex.length >= 7 || (ellipsis === '…' && ASCII_DIGIT_RE.test(hex))
                ? `\`#${ellipsis}\``
                : full
        )
        .replace(WORD_HEX_TOKEN_RE, (token) => (ASCII_DIGIT_RE.test(token) ? '#' : token))
        .replace(/\d+/g, '#')
        .replace(/\s+/g, ' ')
        .trim()
}

export function normalizeActiveThreadDedupKey(content: string, workspaceId?: string): string {
    const rawFirstLine = extractPreview(content, ACTIVE_THREAD_DEDUP_SCAN_LENGTH, {
        firstLineOnly: true,
    })
    if (rawFirstLine === '') return ''
    const masked = maskDedupDigitsAndHex(rawFirstLine)
    const rawWsLower = (workspaceId ?? '').trim().toLowerCase()
    const maskedWs =
        rawWsLower === '' || rawWsLower === 'default' ? rawWsLower : maskDedupDigitsAndHex(rawWsLower)
    const effectiveWs = maskedWs === '#' ? '' : maskedWs
    const stripped = stripTrailingProvenanceParens(masked, effectiveWs)
    return stripClippedTrailingEllipsis(clipPreview(stripped, THREAD_PREVIEW_LENGTH))
}

/**
 * Pick up to `ACTIVE_THREAD_LIMIT` active threads, preferring hubs neither shown in
 * `Latest:`/`Summary:` nor superseded (`evolves_from` / `resolved`) by a shown entry, and
 * collapsing hubs whose normalized pre-clip previews match after clipping to `THREAD_PREVIEW_LENGTH` (60 chars; `shownPreviewSeeds` suppresses
 * non-shown fallback candidates only; `seenActivePreviews` deduplicates across all tiers).
 */
export function selectActiveThreads(
    rawThreads: readonly ActiveThreadRow[],
    shownIds: ReadonlySet<number>,
    workspaceId?: string,
    shownUnfencedTexts?: readonly string[],
    supersededIds?: ReadonlySet<number>
): ActiveThreadRow[] {
    const tier0: ActiveThreadRow[] = []
    const tier1Superseded: ActiveThreadRow[] = []
    const tier2Shown: ActiveThreadRow[] = []
    for (const t of rawThreads) {
        if (shownIds.has(t.entryId)) {
            tier2Shown.push(t)
        } else if (supersededIds?.has(t.entryId) === true || t.superseded === true) {
            tier1Superseded.push(t)
        } else {
            tier0.push(t)
        }
    }
    const ordered = [...tier0, ...tier1Superseded, ...tier2Shown]
    const shownPreviewSeeds = new Set<string>()
    if (shownUnfencedTexts !== undefined) {
        for (const rawText of shownUnfencedTexts) {
            const seedKey = normalizeActiveThreadDedupKey(rawText, workspaceId)
            if (seedKey.length >= ACTIVE_THREAD_CROSS_SECTION_MIN_KEY_LEN) {
                shownPreviewSeeds.add(seedKey)
            }
        }
    }
    const seenActivePreviews = new Set<string>()
    const selected: ActiveThreadRow[] = []
    for (const thread of ordered) {
        const key = normalizeActiveThreadDedupKey(thread.content, workspaceId)
        if (key.length > 0) {
            const isShownFallback = shownIds.has(thread.entryId)
            if (seenActivePreviews.has(key) || (!isShownFallback && shownPreviewSeeds.has(key))) {
                continue
            }
            seenActivePreviews.add(key)
        }
        selected.push(thread)
        if (selected.length >= ACTIVE_THREAD_LIMIT) break
    }
    return selected
}
