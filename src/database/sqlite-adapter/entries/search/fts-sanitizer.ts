// ============================================================================
// FTS5 Helpers
// ============================================================================

const FTS_OPERATORS: ReadonlySet<string> = new Set(['AND', 'OR', 'NOT'])
const FTS_LEADING_OPERATORS: ReadonlySet<string> = new Set(['AND', 'OR'])

const RELAXED_STOPWORDS: ReadonlySet<string> = new Set([
    'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one',
    'our', 'out', 'has', 'his', 'how', 'man', 'new', 'now', 'old', 'see', 'two', 'way', 'who',
    'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'with', 'that', 'this', 'from',
    'they', 'been', 'have', 'were', 'what', 'when', 'your', 'said', 'each', 'tell', 'does',
    'will', 'more', 'very', 'into', 'than', 'them', 'then', 'only', 'come', 'over', 'also',
    'back', 'after', 'work', 'first', 'well', 'even', 'want', 'because', 'these', 'give',
    'most', 'where', 'why', 'which', 'would', 'could', 'should', 'about', 'there', 'their',
    'being', 'some', 'such', 'just', 'here', 'both', 'between', 'through', 'during', 'before',
    'under', 'above', 'explain', 'show', 'find', 'describe',
])

const NON_TOKEN_CHARS_RE = /[^a-zA-Z0-9_*-]/g
const NON_PHRASE_CHARS_RE = /[^a-zA-Z0-9_-]/g
const NON_ALNUM_UNDERSCORE_RE = /[^a-zA-Z0-9_]/g
const ASTERISK_RE = /\*/g
const ONLY_HYPHENS_RE = /^-+$/
const EDGE_HYPHENS_RE = /^-+|-+$/g
const NEAR_TOKEN_RE = /^NEAR\d*\*?$/i
const NEAR_WORD_RE = /\bNEAR(?:\/\d+)?\b/gi
const COMPOUND_DELIM_RE = /[./:@]/
const COMPOUND_DELIM_GLOBAL_RE = /[./:@]+/g
const COMPOUND_SPLIT_RE = /[./:@-]+/
const QUOTED_PHRASE_GLOBAL_RE = /"([^"]+)"/g
const WHITESPACE_RE = /\s+/
const HYPHEN_GLOBAL_RE = /-/g
const QUOTE_GLOBAL_RE = /"/g
const TRIGRAM_STRIP_RE = /[\p{Cc}\u2028\u2029"]/gu
const PLAIN_PROSE_WORD_RE = /^[a-z0-9]+$/i
const CAMEL_CASE_RE = /[a-z][A-Z]/
const SAFE_RELAXED_TERM_RE = /^[a-zA-Z0-9_]{3,64}$/

const MAX_TRIGRAM_TOKENS = 8
const MAX_TRIGRAM_TOKEN_CODEPOINTS = 64
const MAX_SHORT_TOKENS = 4
const MAX_RELAXED_TERMS = 8

export interface TrigramQueryPlan {
    matchExpr: string
    shortTokens: string[]
    tokenCount: number
}

/** True when a non-operator token exists at or after `startIndex` (FTS5 operators need an operand). */
function hasValidNextToken(tokens: string[], startIndex: number): boolean {
    for (let j = startIndex; j < tokens.length; j++) {
        const rawNext = tokens[j]
        if (!rawNext) continue

        let nextToken = rawNext.replace(NON_TOKEN_CHARS_RE, '')
        nextToken = nextToken.replace(ASTERISK_RE, '').replace(ONLY_HYPHENS_RE, '')
        if (nextToken && !FTS_OPERATORS.has(nextToken.toUpperCase()) && !NEAR_TOKEN_RE.test(nextToken)) {
            return true
        }
    }
    return false
}

/**
 * Extract balanced quoted phrases (sanitised) and return them with the remaining text.
 * Compound delimiters (`.`, `/`, `:`, `@`) split into space-separated phrase terms;
 * hyphens and underscores inside words are preserved.
 */
function extractQuotedPhrases(query: string): { phrases: string[]; remaining: string } {
    const phrases: string[] = []
    const remaining = query.replace(QUOTED_PHRASE_GLOBAL_RE, (_match, inner: string) => {
        const safeInner = inner
            .replace(COMPOUND_DELIM_GLOBAL_RE, ' ')
            .split(WHITESPACE_RE)
            .map((t: string) => t.replace(NON_PHRASE_CHARS_RE, ''))
            .filter((t: string) => t.length > 0)
            .join(' ')
        if (safeInner) {
            phrases.push(`"${safeInner}"`)
        }
        return ' '
    })
    return { phrases, remaining }
}

/** Expand non-quoted text into tokens, preserving compound delimiter chunks as atomic phrase candidates. */
function expandSearchTokens(rawText: string): string[] {
    const stripped = rawText
        .replace(NEAR_WORD_RE, ' ')
        .replace(QUOTE_GLOBAL_RE, ' ')
    const tokens: string[] = []
    for (const chunk of stripped.split(WHITESPACE_RE)) {
        if (!chunk) continue
        if (COMPOUND_DELIM_RE.test(chunk) && !chunk.endsWith('*')) {
            tokens.push(chunk)
        } else {
            for (const part of chunk.replace(HYPHEN_GLOBAL_RE, ' ').split(WHITESPACE_RE)) {
                if (part) tokens.push(part)
            }
        }
    }
    return tokens
}

/** Convert compound tokens (`AGENTS.md`, `@scope/pkg`, `memory://agent-id`) into phrase or single segments. */
function sanitizeCompoundSegments(token: string): string[] {
    return token
        .split(COMPOUND_SPLIT_RE)
        .map((seg: string) => seg.replace(NON_ALNUM_UNDERSCORE_RE, ''))
        .filter((seg: string) => seg.length > 0 && !NEAR_TOKEN_RE.test(seg))
}

function normalizeSingleFtsToken(
    token: string,
    tokens: string[],
    index: number,
    safeTokens: string[]
): string | null {
    if (COMPOUND_DELIM_RE.test(token) && !token.endsWith('*')) {
        const segments = sanitizeCompoundSegments(token)
        if (segments.length >= 2) return `"${segments.join(' ')}"`
        if (segments.length === 0) return null
        const single = segments[0]
        if (single !== undefined && !FTS_OPERATORS.has(single.toUpperCase())) return single
    }

    let sanitized = token
        .replace(NON_TOKEN_CHARS_RE, '')
        .replace(ASTERISK_RE, '')
        .replace(EDGE_HYPHENS_RE, '')
    if (!sanitized) return null
    if (token.endsWith('*')) sanitized += '*'
    if (NEAR_TOKEN_RE.test(sanitized)) return null
    if (sanitized.endsWith('*') && FTS_OPERATORS.has(sanitized.slice(0, -1).toUpperCase())) {
        return sanitized.toLowerCase()
    }

    const upper = sanitized.toUpperCase()
    if (!FTS_OPERATORS.has(upper)) return sanitized

    if (safeTokens.length === 0) return null
    const prevToken = safeTokens[safeTokens.length - 1]
    if (prevToken !== undefined && FTS_OPERATORS.has(prevToken)) return null
    return hasValidNextToken(tokens, index + 1) ? upper : null
}

/**
 * Rigorous FTS5 Query Sanitization
 */
export function sanitizeFtsQuery(query: string): string {
    if (!query) return ''

    const { phrases, remaining: withoutPhrases } = extractQuotedPhrases(query)
    const tokens = expandSearchTokens(withoutPhrases)
    const safeTokens: string[] = []

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        if (!token) continue
        const normalized = normalizeSingleFtsToken(token, tokens, i, safeTokens)
        if (normalized !== null) safeTokens.push(normalized)
    }

    while (safeTokens.length > 0 && FTS_OPERATORS.has(safeTokens[safeTokens.length - 1] ?? '')) {
        safeTokens.pop()
    }
    while (safeTokens.length > 0 && FTS_LEADING_OPERATORS.has(safeTokens[0] ?? '')) {
        safeTokens.shift()
    }

    return [...phrases, ...safeTokens].join(' ')
}

/**
 * Single-pass O(N) FTS5 trigram query builder.
 * Unconditionally wraps `>= 3` code-point tokens in double quotes for `fts_trigram MATCH ?`
 * (using SQLite `INDEX 32:M1` instead of unindexed `LIKE ... ESCAPE`) and returns `< 3`
 * leftover tokens for post-filtering.
 */
export function buildTrigramQuery(raw: string): TrigramQueryPlan {
    if (!raw) return { matchExpr: '', shortTokens: [], tokenCount: 0 }
    const cleaned = raw.replace(TRIGRAM_STRIP_RE, ' ').trim()
    if (cleaned === '') return { matchExpr: '', shortTokens: [], tokenCount: 0 }

    const seen = new Set<string>()
    const trigramTokens: string[] = []
    const shortTokens: string[] = []

    for (const tok of cleaned.split(WHITESPACE_RE)) {
        if (tok === '' || seen.has(tok)) continue
        seen.add(tok)
        const cps = Array.from(tok)
        if (cps.length >= 3) {
            if (trigramTokens.length < MAX_TRIGRAM_TOKENS) {
                const bounded =
                    cps.length > MAX_TRIGRAM_TOKEN_CODEPOINTS
                        ? cps.slice(0, MAX_TRIGRAM_TOKEN_CODEPOINTS).join('')
                        : tok
                trigramTokens.push(`"${bounded}"`)
            }
        } else if (shortTokens.length < MAX_SHORT_TOKENS) {
            shortTokens.push(tok)
        }
    }

    return {
        matchExpr: trigramTokens.join(' '),
        shortTokens,
        tokenCount: trigramTokens.length,
    }
}

/**
 * True when a query is `>= 4` plain alphanumeric prose words without camelCase or code delimiters,
 * where a trigram substring scan is unlikely to help and relaxed-OR FTS5 should run directly.
 */
export function isPlainProseMultiWord(raw: string): boolean {
    const trimmed = raw.trim()
    if (trimmed === '') return false
    const words = trimmed.split(WHITESPACE_RE)
    if (words.length < 4) return false
    for (const word of words) {
        if (!PLAIN_PROSE_WORD_RE.test(word) || CAMEL_CASE_RE.test(word)) {
            return false
        }
    }
    return true
}

/**
 * Single-pass O(N) relaxed-OR FTS5 query builder for multi-term queries when strict AND misses.
 * Opts out when `exactMatch === true`, when explicit quotes are present, or when explicit
 * `OR`/`NOT` operators appear in the raw query.
 */
export function buildRelaxedFtsQuery(raw: string, exactMatch?: boolean): string {
    if (exactMatch === true || !raw) return ''
    if (raw.includes('"')) return ''

    const rawParts = raw.trim().split(WHITESPACE_RE)
    if (rawParts.length < 2) return ''
    for (const part of rawParts) {
        const upper = part.toUpperCase()
        if (upper === 'OR' || upper === 'NOT') return ''
    }

    const seen = new Set<string>()
    const terms: string[] = []
    for (const chunk of rawParts) {
        for (const seg of chunk.split(COMPOUND_SPLIT_RE)) {
            const clean = seg.replace(NON_ALNUM_UNDERSCORE_RE, '')
            if (clean.length < 3) continue
            const lower = clean.toLowerCase()
            if (
                FTS_OPERATORS.has(clean.toUpperCase()) ||
                NEAR_TOKEN_RE.test(clean) ||
                RELAXED_STOPWORDS.has(lower) ||
                seen.has(lower) ||
                !SAFE_RELAXED_TERM_RE.test(clean)
            ) {
                continue
            }
            seen.add(lower)
            terms.push(clean)
            if (terms.length >= MAX_RELAXED_TERMS) break
        }
        if (terms.length >= MAX_RELAXED_TERMS) break
    }

    return terms.length >= 2 ? terms.join(' OR ') : ''
}

/**
 * Returns true when an error is a recoverable SQLite FTS5 query syntax/column/token failure
 * that should trigger a LIKE fallback across both search and facet count queries.
 */
export function isFts5QueryError(err: unknown): boolean {
    if (!(err instanceof Error)) return false
    const msg = err.message.toLowerCase()
    return (
        msg.includes('syntax error') ||
        msg.includes('no such column') ||
        msg.includes('unterminated string') ||
        msg.includes('unrecognized token')
    )
}
