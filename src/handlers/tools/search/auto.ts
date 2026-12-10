/**
 * Search Group — Auto-Mode Query Classifier
 *
 * Heuristic that inspects a query string and selects `'fts'` or `'hybrid'`
 * (`'semantic'` is only selected when explicitly requested via `resolveSearchMode()`).
 *
 * This is the core of the `mode: 'auto'` default in `search_entries`.
 */

/** Search mode types supported by search_entries */
export type SearchMode = 'auto' | 'fts' | 'semantic' | 'hybrid'

/** Pattern: quoted phrases indicating exact-match (FTS5) intent */
const QUOTED_PHRASE_PATTERN = /"[^"]+"/

/**
 * Classify a search query into the optimal search mode.
 *
 * Rules (applied in order):
 * 1. Quoted phrases → FTS5 (exact match intent)
 * 2. 1-2 words → FTS5 (keyword match is more precise)
 * 3. 3+ words → Hybrid RRF (natural language and technical symbol recall)
 *
 * @param query - The search query string
 * @returns The recommended search mode
 */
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

/**
 * Resolve the effective search mode from user-specified mode and query.
 *
 * - Explicit modes ('fts', 'semantic', 'hybrid') are used as-is
 * - 'auto' (default) delegates to classifyQuery()
 *
 * @param mode - User-specified search mode
 * @param query - The search query string
 * @returns The resolved search mode and whether it was auto-selected
 */
export function resolveSearchMode(
    mode: SearchMode,
    query: string
): { resolvedMode: Exclude<SearchMode, 'auto'>; isAuto: boolean } {
    if (mode === 'auto') {
        return { resolvedMode: classifyQuery(query), isAuto: true }
    }
    return { resolvedMode: mode, isAuto: false }
}
