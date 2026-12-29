/**
 * Zero-dependency O(1)/bounded wrapper and JSON container heuristics.
 * [BOUNDARY] Worker-thread safe (zero dependencies).
 * [INVARIANT] 512-char head slice, 16-bracket depth, and 256-char whitespace caps bound scan cost on JSON containers while avoiding false positives on plain Markdown prose (`isQuotedStringWrapperRemainder` scans unbraced `content:`/`text:` quoted prefixes to the closing quote or end of `trimmed`).
 */

const WRAPPER_KEY_TOKENS = [
    '"content"',
    '"entry"',
    '"entries"',
    '"updates"',
    '"text"',
    "'content'",
    "'entry'",
    "'entries'",
    "'updates'",
    "'text'",
] as const
const UNBRACED_OBJECT_SUBSTRINGS = ['content', 'entry', 'entries', 'updates', 'text'] as const
const UNBRACED_TEXT_WRAPPER_KEYS: ReadonlySet<string> = new Set(['content', 'text'])
const UNBRACED_OBJECT_WRAPPER_KEYS: ReadonlySet<string> = new Set(['entry', 'entries', 'updates'])

function isWhitespaceCode(ch: number): boolean {
    return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d
}

function skipWhitespace(text: string, start: number, maxSkip = text.length): number {
    let i = start
    const end = Math.min(text.length, start + maxSkip)
    while (i < end && isWhitespaceCode(text.charCodeAt(i))) {
        i++
    }
    return i
}

function isStructuredWrapperRemainder(trimmed: string, valIdx: number, valCh: number): boolean {
    const nextIdx = skipWhitespace(trimmed, valIdx + 1, 64)
    if (nextIdx >= trimmed.length) return false
    const nextCh = trimmed.charCodeAt(nextIdx)
    if (valCh === 0x7b) {
        return nextCh === 0x22 || nextCh === 0x27 || nextCh === 0x7d
    }
    return nextCh === 0x7b || nextCh === 0x5b || nextCh === 0x22 || nextCh === 0x27 || nextCh === 0x5d
}

function isQuotedStringWrapperRemainder(trimmed: string, quoteIdx: number, quoteCh: number): boolean {
    let i = quoteIdx + 1
    let escaped = false
    let closeIdx = -1
    while (i < trimmed.length) {
        const ch = trimmed.charCodeAt(i)
        if (escaped) {
            escaped = false
        } else if (ch === 0x5c) {
            escaped = true
        } else if (ch === quoteCh) {
            closeIdx = i
            break
        }
        i++
    }
    if (closeIdx === -1) return true
    const after = skipWhitespace(trimmed, closeIdx + 1, 64)
    if (after >= trimmed.length) return true
    const nextCh = trimmed.charCodeAt(after)
    return nextCh === 0x2c || nextCh === 0x7d || nextCh === 0x5d
}

function hasUnbracedWrapperPrefix(trimmed: string): boolean {
    if (trimmed.length === 0) return false
    const first = trimmed.charCodeAt(0)
    if (
        first !== 0x22 &&
        first !== 0x27 &&
        first !== 0x63 &&
        first !== 0x65 &&
        first !== 0x74 &&
        first !== 0x75
    ) {
        return false
    }
    let i = 0
    const keyQuote = first === 0x22 || first === 0x27 ? first : 0
    if (keyQuote !== 0) i++
    const keyStart = i
    const keyLimit = Math.min(trimmed.length, keyStart + 16)
    while (i < keyLimit) {
        const ch = trimmed.charCodeAt(i)
        if (ch < 0x61 || ch > 0x7a) break
        i++
    }
    const keyLen = i - keyStart
    if (keyLen !== 4 && keyLen !== 5 && keyLen !== 7) return false
    const key = trimmed.slice(keyStart, i)
    const isTextKey = UNBRACED_TEXT_WRAPPER_KEYS.has(key)
    if (!isTextKey && !UNBRACED_OBJECT_WRAPPER_KEYS.has(key)) return false
    if (keyQuote !== 0) {
        if (i >= trimmed.length || trimmed.charCodeAt(i) !== keyQuote) return false
        i++
    }
    i = skipWhitespace(trimmed, i, 256)
    if (i >= trimmed.length || trimmed.charCodeAt(i) !== 0x3a) return false
    i = skipWhitespace(trimmed, i + 1, 256)
    if (i >= trimmed.length) return false
    if (keyQuote !== 0) return true
    const valCh = trimmed.charCodeAt(i)
    if (isTextKey && (valCh === 0x22 || valCh === 0x27)) {
        return isQuotedStringWrapperRemainder(trimmed, i, valCh)
    }
    return (valCh === 0x7b || valCh === 0x5b) && isStructuredWrapperRemainder(trimmed, i, valCh)
}

function hasOpeningObjectProperty(head: string): boolean {
    if (head.charCodeAt(0) !== 0x7b) return false
    let i = skipWhitespace(head, 1, 128)
    if (i >= head.length) return false
    const quoteCh = head.charCodeAt(i)
    if (quoteCh !== 0x22 && quoteCh !== 0x27) return false
    i++
    const limit = Math.min(head.length, i + 256)
    let escaped = false
    let closed = false
    while (i < limit) {
        const ch = head.charCodeAt(i)
        if (escaped) {
            escaped = false
        } else if (ch === 0x5c) {
            escaped = true
        } else if (ch === 0x0a || ch === 0x0d) {
            return false
        } else if (ch === quoteCh) {
            closed = true
            i++
            break
        }
        i++
    }
    if (!closed) return false
    i = skipWhitespace(head, i, 64)
    return i < head.length && head.charCodeAt(i) === 0x3a
}

function hasTokenFollowedByColon(
    head: string,
    tokens: readonly string[],
    requirePrecedingKeyBoundary: boolean
): boolean {
    for (const token of tokens) {
        let pos = head.indexOf(token)
        while (pos !== -1) {
            const prevCh = pos > 0 ? head.charCodeAt(pos - 1) : -1
            const validStart =
                !requirePrecedingKeyBoundary ||
                pos === 0 ||
                prevCh === 0x7b ||
                prevCh === 0x2c ||
                isWhitespaceCode(prevCh)
            const after = skipWhitespace(head, pos + token.length, 64)
            if (validStart && after < head.length && head.charCodeAt(after) === 0x3a) return true
            pos = head.indexOf(token, pos + token.length)
        }
    }
    return false
}

/** O(1) opening-token check so non-JSON bracket/brace Markdown bypasses structural scans. */
export function looksLikePlausibleJsonContainer(trimmed: string): boolean {
    if (trimmed.length < 2) return false
    const first = trimmed.charCodeAt(0)
    if (first === 0x7b && trimmed.endsWith('}')) {
        const next = skipWhitespace(trimmed, 1, 256)
        if (next >= trimmed.length) return false
        const ch = trimmed.charCodeAt(next)
        return ch === 0x22 || ch === 0x7d
    }
    if (first === 0x5b && trimmed.endsWith(']')) {
        const next = skipWhitespace(trimmed, 1, 256)
        if (next >= trimmed.length) return false
        const ch = trimmed.charCodeAt(next)
        if (
            ch === 0x5d ||
            ch === 0x7b ||
            ch === 0x5b ||
            ch === 0x22 ||
            ch === 0x2d ||
            (ch >= 0x30 && ch <= 0x39)
        ) {
            return true
        }
        return (
            trimmed.startsWith('true', next) ||
            trimmed.startsWith('false', next) ||
            trimmed.startsWith('null', next)
        )
    }
    return false
}

/** Detects malformed braced or unbraced JSON wrapper candidates without rejecting plain Markdown prose. */
export function looksLikeJsonWrapperCandidate(trimmed: string): boolean {
    if (hasUnbracedWrapperPrefix(trimmed)) return true
    let start = 0
    for (let depth = 0; depth < 16 && start < trimmed.length; depth++) {
        if (trimmed.charCodeAt(start) !== 0x5b) break
        start = skipWhitespace(trimmed, start + 1, 256)
    }
    if (start < trimmed.length && trimmed.charCodeAt(start) === 0x7b) {
        const head = trimmed.slice(start, start + 512)
        if (hasOpeningObjectProperty(head)) return true
        if (hasTokenFollowedByColon(head, WRAPPER_KEY_TOKENS, false)) return true
        return hasTokenFollowedByColon(head, UNBRACED_OBJECT_SUBSTRINGS, true)
    }
    if (trimmed.startsWith('[')) {
        const head = trimmed.slice(0, 512)
        return hasTokenFollowedByColon(head, WRAPPER_KEY_TOKENS, false)
    }
    return false
}
