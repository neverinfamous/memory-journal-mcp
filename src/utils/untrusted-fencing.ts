/**
 * Per-response 128-bit nonce untrusted-content egress fencing.
 *
 * [BOUNDARY] Wraps untrusted external/DB strings in `<untrusted_remote_content_<32-hex>>` when
 * `RequestContext.fenceNonce` is active across MCP tools, resources, prompts, and Code Mode,
 * falling back to static `<untrusted_remote_content>` outside an MCP request context so direct
 * unit tests remain backwards-compatible. Foreign nonces are never trusted as already-fenced.
 */

import { randomBytes } from 'node:crypto'
import { SecurityError } from './path-safety.js'
import { getRequestContext } from './request-context.js'

const FENCE_BASE_TAG = 'untrusted_remote_content'
const FENCE_NONCE_RE = /^[0-9a-f]{32}$/
const MAX_NONCE_COLLISION_ATTEMPTS = 16

// C0/C1 control chars excluding horizontal tab (\t), LF (\n), and CR (\r), plus Unicode line/paragraph separators.
const UNTRUSTED_CONTROL_CHARS_RE = new RegExp(
    `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}\\u007F-\\u009F\\u2028\\u2029]+`,
    'g'
)
const ENCODED_FENCE_TAG_RE = /&lt;\/?untrusted_remote_content/i
const UNSAFE_REF_ALLOW_SPACES_RE = /[<>&\t\r\n\u2028\u2029]/
const UNSAFE_REF_STRICT_RE = /[<>&\r\n\u2028\u2029\s]/

/** Returns true when `nonce` is a canonical 32-char lowercase hex fence nonce. */
export function isValidFenceNonce(nonce: unknown): nonce is string {
    return typeof nonce === 'string' && FENCE_NONCE_RE.test(nonce)
}

/** Zero-allocation case-insensitive ASCII check for a 32-char lowercase hex `nonce` in `haystack`. */
export function containsFenceNonce(haystack: string, lowerHexNonce: string): boolean {
    const nLen = lowerHexNonce.length
    if (nLen === 0 || haystack.length < nLen) return false
    const limit = haystack.length - nLen
    const first = lowerHexNonce.charCodeAt(0)
    for (let i = 0; i <= limit; i++) {
        const c0 = haystack.charCodeAt(i)
        const lc0 = c0 >= 0x41 && c0 <= 0x46 ? c0 + 32 : c0
        if (lc0 !== first) continue
        let matched = true
        for (let j = 1; j < nLen; j++) {
            const cj = haystack.charCodeAt(i + j)
            const lcj = cj >= 0x41 && cj <= 0x46 ? cj + 32 : cj
            if (lcj !== lowerHexNonce.charCodeAt(j)) {
                matched = false
                break
            }
        }
        if (matched) return true
    }
    return false
}

/**
 * Generate a 128-bit (32 lowercase hex char) fence nonce, redrawing up to 16 times if the nonce
 * appears case-insensitively in any `avoidContents` string and failing closed with `SecurityError`.
 */
export function generateFenceNonce(avoidContents?: readonly string[]): string {
    for (let attempt = 0; attempt < MAX_NONCE_COLLISION_ATTEMPTS; attempt++) {
        const nonce = randomBytes(16).toString('hex')
        if (
            avoidContents === undefined ||
            avoidContents.length === 0 ||
            !avoidContents.some((s) => containsFenceNonce(s, nonce))
        ) {
            return nonce
        }
    }
    throw new SecurityError(
        'Failed to generate collision-free untrusted-content fence nonce after 16 attempts',
        'FENCE_NONCE_COLLISION'
    )
}

/** Resolve the expected active tag name (`untrusted_remote_content` or `untrusted_remote_content_<nonce>`). */
export function getExpectedFenceTagName(): string {
    const ctxNonce = getRequestContext()?.fenceNonce
    return isValidFenceNonce(ctxNonce) ? `${FENCE_BASE_TAG}_${ctxNonce}` : FENCE_BASE_TAG
}

/**
 * Resolve the tag name to emit for `avoidContents`, redrawing a fresh collision-free nonce
 * when an active `RequestContext.fenceNonce` occurs inside the payload.
 */
export function resolveFenceTagNameForContent(avoidContents?: readonly string[]): string {
    const ctxNonce = getRequestContext()?.fenceNonce
    if (!isValidFenceNonce(ctxNonce)) return FENCE_BASE_TAG
    if (
        avoidContents !== undefined &&
        avoidContents.length > 0 &&
        avoidContents.some((s) => containsFenceNonce(s, ctxNonce))
    ) {
        return `${FENCE_BASE_TAG}_${generateFenceNonce(avoidContents)}`
    }
    return `${FENCE_BASE_TAG}_${ctxNonce}`
}

function hasUntrustedControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i)
        if (
            c <= 8 ||
            c === 11 ||
            c === 12 ||
            (c >= 14 && c <= 31) ||
            (c >= 127 && c <= 159) ||
            c === 0x2028 ||
            c === 0x2029
        ) {
            return true
        }
    }
    return false
}

function stripUntrustedControlChars(value: string): string {
    if (!hasUntrustedControlChars(value)) return value
    return value.replace(UNTRUSTED_CONTROL_CHARS_RE, '')
}

const UNESCAPE_ENTITY_RE = /&(?:lt|gt|amp);/g
const ESCAPE_HTML_RE = /[&<>]/g
const UNESCAPE_ENTITY_MAP: Readonly<Record<string, string>> = {
    '&lt;': '<',
    '&gt;': '>',
    '&amp;': '&',
}
const ESCAPE_HTML_MAP: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
}

function unescapeFenceEntities(value: string): string {
    return value.replace(UNESCAPE_ENTITY_RE, (m) => UNESCAPE_ENTITY_MAP[m] ?? m)
}

function stripAndEscapeUntrustedMarkup(value: string, trimAfterStrip: boolean): string {
    if (!value.includes('&') && !value.includes('<') && !value.includes('>')) {
        return value
    }
    let result = stripNestedFenceTags(value)
    if (result.includes('&')) {
        const unescaped = unescapeFenceEntities(result)
        if (unescaped !== result) {
            result = stripNestedFenceTags(unescaped)
        }
    }
    if (trimAfterStrip) {
        result = result.trim()
        if (!result) return ''
    }
    return result.replace(ESCAPE_HTML_RE, (ch) => ESCAPE_HTML_MAP[ch] ?? ch)
}

const NESTED_FENCE_TAG_RE =
    /&lt;\/?untrusted_remote_content[^&¦\r\n<>]*&gt;|<\/?untrusted_remote_content[^<>¦\r\n]*>/gi
const INLINE_LINEBREAK_RE = /[\r\n\u2028\u2029]+/g

function hasInlineLinebreak(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i)
        if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) return true
    }
    return false
}

/**
 * [BOUNDARY] Strip literal and entity-encoded `<untrusted_remote_content>` and
 * `<untrusted_remote_content_*>` tags in a bounded fixed-point loop so split/nested or
 * foreign-nonce tags cannot reconstruct themselves or cross `¦` list separators.
 */
export function stripNestedFenceTags(value: string): string {
    let current = value
    for (let pass = 0; pass < 8; pass++) {
        const stripped = current.replace(NESTED_FENCE_TAG_RE, '')
        if (stripped === current) break
        current = stripped
    }
    return current
}

function hasDisallowedInlineInnerChars(inner: string): boolean {
    for (let i = 0; i < inner.length; i++) {
        const c = inner.charCodeAt(i)
        if (
            c === 0x3c || // <
            c === 0x3e || // >
            c === 0x0a || // \n
            c === 0x0d || // \r
            c === 0x2028 ||
            c === 0x2029
        ) {
            return true
        }
    }
    return false
}

function hasDisallowedBlockInnerChars(inner: string): boolean {
    for (let i = 0; i < inner.length; i++) {
        const c = inner.charCodeAt(i)
        if (c === 0x3c || c === 0x3e || c === 0x2028 || c === 0x2029) {
            return true
        }
    }
    return false
}

/**
 * If `value` is wrapped in the **active** inline fence tag (with no nested tags, control chars,
 * or inner active-nonce collision), return its entity-escaped inner payload; otherwise `undefined`.
 */
export function extractActiveInlineFenceInner(value: string): string | undefined {
    const ctxNonce = getRequestContext()?.fenceNonce
    const hasNonce = isValidFenceNonce(ctxNonce)
    const tagName = hasNonce ? `${FENCE_BASE_TAG}_${ctxNonce}` : FENCE_BASE_TAG
    const openTag = `<${tagName}>`
    const closeTag = `</${tagName}>`
    if (
        value.length < openTag.length + closeTag.length ||
        !value.startsWith(openTag) ||
        !value.endsWith(closeTag)
    ) {
        return undefined
    }
    const inner = value.slice(openTag.length, value.length - closeTag.length)
    if (
        hasDisallowedInlineInnerChars(inner) ||
        ENCODED_FENCE_TAG_RE.test(inner) ||
        hasUntrustedControlChars(inner) ||
        (hasNonce && containsFenceNonce(inner, ctxNonce))
    ) {
        return undefined
    }
    return inner
}

/** Return true when `value` already has a single unescaped active inline `<untrusted_remote_content*>` wrapper. */
export function isAlreadyInlineFencedUntrustedContent(value: string): boolean {
    return extractActiveInlineFenceInner(value) !== undefined
}

/** Return true when `value` already has a single unescaped active block or inline `<untrusted_remote_content*>` wrapper. */
export function isAlreadyFencedUntrustedContent(value: string): boolean {
    const ctxNonce = getRequestContext()?.fenceNonce
    const hasNonce = isValidFenceNonce(ctxNonce)
    const tagName = hasNonce ? `${FENCE_BASE_TAG}_${ctxNonce}` : FENCE_BASE_TAG
    const openTag = `<${tagName}>`
    const closeTag = `</${tagName}>`
    if (
        value.length < openTag.length + closeTag.length ||
        !value.startsWith(openTag) ||
        !value.endsWith(closeTag)
    ) {
        return false
    }
    const inner = value.slice(openTag.length, value.length - closeTag.length)
    const isBlock = inner.length >= 2 && inner.startsWith('\n') && inner.endsWith('\n')
    if (!isBlock && (inner.includes('\r') || inner.includes('\n'))) {
        return false
    }
    return (
        !hasDisallowedBlockInnerChars(inner) &&
        !ENCODED_FENCE_TAG_RE.test(inner) &&
        !hasUntrustedControlChars(inner) &&
        !(hasNonce && containsFenceNonce(inner, ctxNonce))
    )
}

export function markUntrustedContent(content: string | undefined | null): string {
    if (!content) return ''
    let trimmed = stripUntrustedControlChars(content).trim()
    if (!trimmed) return ''
    if (isAlreadyFencedUntrustedContent(trimmed)) return trimmed

    trimmed = stripAndEscapeUntrustedMarkup(trimmed, true)
    if (!trimmed) return ''

    const tagName = resolveFenceTagNameForContent([trimmed])
    return `<${tagName}>\n${trimmed}\n</${tagName}>`
}

function escapeCleanedInlineInner(cleaned: string): string {
    return stripAndEscapeUntrustedMarkup(cleaned, false)
}

/**
 * Sanitize an inline string down to its escaped inner content (stripping control chars, newlines,
 * and nested/foreign fence tags without adding outer fence tags). Used by `markUntrustedContentInline`
 * and `fenceUntrustedList`.
 */
export function sanitizeUntrustedInlineInner(content: string | undefined | null): string {
    if (!content) return ''
    const normalized = hasInlineLinebreak(content) ? content.replace(INLINE_LINEBREAK_RE, ' ') : content
    const cleaned = stripUntrustedControlChars(normalized)
    const activeInner = extractActiveInlineFenceInner(cleaned)
    if (activeInner !== undefined) return activeInner
    return escapeCleanedInlineInner(cleaned)
}

/** Wrap pre-sanitized inline inner content in a single collision-free active fence tag. */
export function wrapSanitizedInlineInner(sanitizedInner: string): string {
    const tagName = resolveFenceTagNameForContent([sanitizedInner])
    return `<${tagName}>${sanitizedInner}</${tagName}>`
}

/** Format remote/untrusted content safely for single-line inline contexts. */
export function markUntrustedContentInline(content: string | undefined | null): string {
    if (!content) return ''
    const normalized = hasInlineLinebreak(content) ? content.replace(INLINE_LINEBREAK_RE, ' ') : content
    const cleaned = stripUntrustedControlChars(normalized)
    if (isAlreadyInlineFencedUntrustedContent(cleaned)) return cleaned
    return wrapSanitizedInlineInner(escapeCleanedInlineInner(cleaned))
}

/** Fence non-canonical git refs, branch names, or dynamic map keys containing markup/control chars. */
export function fenceNonCanonicalRefOrKey(value: string, allowSpaces = false): string {
    const needsFence =
        (allowSpaces ? UNSAFE_REF_ALLOW_SPACES_RE.test(value) : UNSAFE_REF_STRICT_RE.test(value)) ||
        hasUntrustedControlChars(value)
    if (!needsFence) return value
    return isAlreadyInlineFencedUntrustedContent(value)
        ? value
        : markUntrustedContentInline(value)
}
