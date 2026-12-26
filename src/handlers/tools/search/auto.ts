/**
 * Search Group — Auto-Mode Query Classifier
 *
 * Heuristic that inspects a query string and selects `'fts'` or `'hybrid'`
 * (`'semantic'` is only selected when explicitly requested via `resolveSearchMode()`).
 *
 * This is the core of the `mode: 'auto'` default in `search_entries`.
 */

export type SearchMode = 'auto' | 'fts' | 'semantic' | 'hybrid'

const QUOTED_PHRASE_PATTERN = /"[^"]+"/

/** Classify a query as `'fts'` (quoted or <=2 words) or `'hybrid'` (3+ words). */
export function classifyQuery(query: string): Exclude<SearchMode, 'auto'> {
    const trimmed = query.trim()

    if (trimmed.length === 0) {
        return 'fts'
    }

    if (QUOTED_PHRASE_PATTERN.test(trimmed)) {
        return 'fts'
    }

    const words = trimmed.split(/\s+/)
    const wordCount = words.length

    if (wordCount <= 2) {
        return 'fts'
    }

    return 'hybrid'
}

/** Resolve explicit search modes as-is, or delegate `'auto'` to `classifyQuery()`. */
export function resolveSearchMode(
    mode: SearchMode,
    query: string
): { resolvedMode: Exclude<SearchMode, 'auto'>; isAuto: boolean } {
    if (mode === 'auto') {
        return { resolvedMode: classifyQuery(query), isAuto: true }
    }
    return { resolvedMode: mode, isAuto: false }
}
