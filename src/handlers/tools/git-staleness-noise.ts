/**
 * Non-semantic conventional commit subject classifier for anchor staleness checks.
 *
 * [INTENT] Doc-only, comment-hygiene, formatting, and badge-chore commits churn
 * file modification timestamps without changing runtime behavior, so ignoring them
 * prevents noisy false-positive `stale` anchor ratcheting in `check_entry_staleness`.
 */

/**
 * Effective commit-counting baseline for an anchor: the later of the entry timestamp and the anchor's
 * `reviewedAt` stamp. Unparsable or absent review stamps fall back to the entry timestamp.
 */
export function resolveStalenessBaseline(
    entryTimestamp: string,
    reviewedAt: string | null | undefined
): string {
    if (reviewedAt === undefined || reviewedAt === null) return entryTimestamp
    const reviewedMs = Date.parse(reviewedAt)
    if (!Number.isFinite(reviewedMs)) return entryTimestamp
    const entryMs = Date.parse(entryTimestamp)
    return !Number.isFinite(entryMs) || reviewedMs > entryMs ? reviewedAt : entryTimestamp
}

/** Newest-commit scan window for the live (non-prefetched) staleness path. */
export const SEMANTIC_COMMIT_SCAN_CAP = 500

/**
 * Count semantic commits among the fetched subjects, capped at `reportCap`.
 * [INVARIANT] Filter-then-count over a capped fetch can hide older semantic commits behind a wall of
 * `docs`/`style` commits; when the scan window is exhausted with zero semantic hits the result fails
 * closed (`>= 1`) so a stale anchor is never wrongly reverted to `valid`.
 */
export function countSemanticCommits(
    subjects: readonly string[],
    fetchCap: number,
    reportCap: number
): number {
    let semantic = 0
    for (const subject of subjects) {
        if (!isNonSemanticCommitSubject(subject)) semantic++
    }
    if (semantic === 0 && subjects.length >= fetchCap) return Math.max(1, reportCap)
    return Math.min(semantic, Math.max(1, reportCap))
}

const NON_SEMANTIC_TYPES: ReadonlySet<string> = new Set(['docs', 'style'])
const NON_SEMANTIC_CHORE_SCOPES: ReadonlySet<string> = new Set(['docs', 'badges'])

/**
 * Single-pass conventional-commit subject parser returning `true` for
 * `docs(...)?: ...`, `style(...)?: ...`, and `chore(docs|badges): ...` (with optional `!`).
 */
export function isNonSemanticCommitSubject(subject: string): boolean {
    const s = subject.trimStart().toLowerCase()
    const len = s.length
    let i = 0
    while (i < len) {
        const code = s.charCodeAt(i)
        if (code < 97 || code > 122) break
        i++
    }
    if (i === 0 || i >= len) return false
    const type = s.slice(0, i)

    let scope: string | undefined
    if (s[i] === '(') {
        const closeIdx = s.indexOf(')', i + 1)
        if (closeIdx === -1) return false
        const inner = s.slice(i + 1, closeIdx).trim()
        if (inner === '' || inner.includes('\n') || inner.includes(':')) return false
        scope = inner
        i = closeIdx + 1
    }

    if (i < len && s[i] === '!') {
        i++
    }
    if (i >= len || s[i] !== ':') return false

    if (NON_SEMANTIC_TYPES.has(type)) return true
    return type === 'chore' && scope !== undefined && NON_SEMANTIC_CHORE_SCOPES.has(scope)
}
