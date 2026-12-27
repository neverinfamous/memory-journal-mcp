import {
    extractActiveInlineFenceInner,
    isAlreadyInlineFencedUntrustedContent,
    markUntrustedContentInline,
    sanitizeUntrustedInlineInner,
    stripNestedFenceTags,
    wrapSanitizedInlineInner,
} from '../../utils/security-utils.js'

/** Wrap a string in `<untrusted_remote_content*>` once without double-escaping existing active wrappers. */
export function fenceUntrustedInline(value: string): string {
    if (isAlreadyInlineFencedUntrustedContent(value)) {
        return value
    }
    return markUntrustedContentInline(value)
}

function hasControlOrLineBreak(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i)
        if (
            code < 0x20 ||
            (code >= 0x7f && code <= 0x9f) ||
            code === 0x2028 ||
            code === 0x2029
        ) {
            return true
        }
    }
    return false
}

function neutralizeOpenInlineBackticks(text: string): string {
    if (!text.includes('`')) return text
    let openRunLen = 0
    let openIndex = -1
    let i = 0
    while (i < text.length) {
        if (text.charCodeAt(i) !== 96) {
            i++
            continue
        }
        const start = i
        while (i < text.length && text.charCodeAt(i) === 96) i++
        const runLen = i - start
        if (openRunLen === 0) {
            openRunLen = runLen
            openIndex = start
        } else if (runLen === openRunLen) {
            openRunLen = 0
            openIndex = -1
        }
    }
    if (openRunLen === 0 || openIndex < 0) return text
    return `${text.slice(0, openIndex)}${text.slice(openIndex).replaceAll('`', "'")}`
}

/** Unwrap any existing active inline fence, slice raw text to `maxLen`, balance unclosed backticks, and re-fence once cleanly. */
export function sliceUntrustedInline(value: string, maxLen: number, suffix = ''): string {
    const activeInner = value.includes('<') ? extractActiveInlineFenceInner(value) : undefined
    const raw =
        activeInner !== undefined
            ? activeInner.includes('&')
                ? activeInner.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
                : activeInner
            : value.includes('<') || value.includes('&')
              ? stripNestedFenceTags(value)
              : value
    const cleanRaw = hasControlOrLineBreak(raw)
        ? raw
              .replace(/[\r\n\u2028\u2029]+/g, ' ')
              .replace(/\p{Cc}/gu, (ch) => (ch === '\t' ? ch : ''))
        : raw
    if (Number.isNaN(maxLen) || maxLen <= 0) {
        return markUntrustedContentInline('')
    }
    if (!Number.isFinite(maxLen)) {
        return markUntrustedContentInline(neutralizeOpenInlineBackticks(cleanRaw))
    }
    const cap = Math.floor(maxLen)
    if (cap <= 0) {
        return markUntrustedContentInline('')
    }
    let sliceEnd = cap
    if (cleanRaw.length > cap) {
        const lastCode = cleanRaw.charCodeAt(cap - 1)
        const nextCode = cleanRaw.charCodeAt(cap)
        if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
            sliceEnd = cap - 1
        }
    }
    const truncated = cleanRaw.length > cap ? `${cleanRaw.slice(0, sliceEnd)}${suffix}` : cleanRaw
    return markUntrustedContentInline(neutralizeOpenInlineBackticks(truncated))
}

/** Escape newlines, control chars, backslashes, and pipes for markdown table cells. */
export function escapeCell(text: string): string {
    let result = hasControlOrLineBreak(text)
        ? text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\p{Cc}/gu, '')
        : text
    if (result.includes('\\')) {
        result = result.replace(/\\/g, '\\\\')
    }
    if (result.includes('|')) {
        result = result.replace(/\|/g, '\\|')
    }
    return result
}

/** Replace square brackets inside markdown link labels with parentheses so `escapeCell` cannot double-escape and `markUntrustedContentInline` does not double-encode `&`. */
export function escapeLinkLabel(text: string): string {
    return text.replace(/\[/g, '(').replace(/\]/g, ')')
}

/**
 * Constrain echoed URI/workspace identifiers before rendering in markdown/YAML headers.
 * Maps any character outside `[A-Za-z0-9._\-/@]` to `_` (preventing `**bold**`/markdown breakout)
 * and caps length at `maxLen` (default 128). Wrap in backticks when rendering inside headings.
 */
export function sanitizeDisplayIdentifier(value: string, maxLen = 128): string {
    return value.replace(/[^A-Za-z0-9._\-/@]/g, '_').slice(0, maxLen)
}

/**
 * Sanitize user-supplied URI/token values echoed inside plain-text JSON-RPC error messages.
 * Unlike `sanitizeDisplayIdentifier` (for markdown/YAML headings), this preserves harmless
 * literal tokens such as `*` while neutralizing control chars, line separators, quotes,
 * backticks, and angle brackets, capped at `<= 128` characters.
 */
export function sanitizeErrorEchoToken(value: string, maxLen = 64): string {
    if (Number.isNaN(maxLen)) return ''
    const cap = Math.min(Math.max(Math.floor(maxLen), 0), 128)
    if (cap === 0 || value.length === 0) return ''
    let out = ''
    let pendingSpace = false
    for (let i = 0; i < value.length && out.length < cap; i++) {
        const code = value.charCodeAt(i)
        if (code === 0x0d || code === 0x0a || code === 0x2028 || code === 0x2029) {
            pendingSpace = true
            continue
        }
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
            continue
        }
        if (pendingSpace) {
            out += ' '
            pendingSpace = false
            if (out.length >= cap) break
        }
        if (code === 0x22 || code === 0x27 || code === 0x60 || code === 0x3c || code === 0x3e) {
            out += '_'
        } else {
            out += value[i] ?? ''
        }
    }
    if (pendingSpace && out.length < cap) {
        out += ' '
    }
    return out
}

/** Separator between items sharing one inline fence (cannot collide with markdown table syntax). */
export const UNTRUSTED_LIST_SEPARATOR = ' ¦ '

/**
 * Join list items (which may already carry their own inline fences) under ONE inline fence.
 * [INVARIANT] Each item is independently sanitized via `sanitizeUntrustedInlineInner` before
 * joining, preventing custom separators (such as `' · '`) from allowing cross-item nested-tag
 * stripping or URL grafting while saving ~119 chars nonce-fenced (~53 chars static fallback) per extra item.
 */
export function fenceUntrustedList(items: readonly string[], separator = UNTRUSTED_LIST_SEPARATOR): string {
    const sanitized: string[] = []
    for (const item of items) {
        if (item.trim() === '') continue
        // [INVARIANT] Replace literal U+00A6 ('¦') inside items with U+2502 ('│') so untrusted text
        // can neither forge sibling items across UNTRUSTED_LIST_SEPARATOR (' ¦ ') nor split GFM table cells.
        const inner = sanitizeUntrustedInlineInner(item).replaceAll('\u00a6', '\u2502')
        if (inner.trim() !== '') {
            sanitized.push(inner)
        }
    }
    if (sanitized.length === 0) return ''
    const safeSep = separator
        .replace(/[\r\n\u2028\u2029]+/g, ' ')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
    return wrapSanitizedInlineInner(sanitized.join(safeSep))
}

/** Extract base URI without query parameters or fragments for matching. */
export function getBaseUri(uri: string): string {
    // Strip WHATWG URL-ignored ASCII tabs/newlines before scheme check so `mem\tory://...` never falls through to `new URL()`
    const clean = uri.replace(/[\t\r\n]+/g, '').trim()
    if (/^memory:\/\//i.test(clean)) {
        const withoutScheme = clean.slice('memory://'.length)
        const queryIndex = withoutScheme.indexOf('?')
        const hashIndex = withoutScheme.indexOf('#')

        let endIndex = withoutScheme.length
        if (queryIndex !== -1 && queryIndex < endIndex) endIndex = queryIndex
        if (hashIndex !== -1 && hashIndex < endIndex) endIndex = hashIndex

        return 'memory://' + withoutScheme.slice(0, endIndex)
    }

    try {
        const url = new URL(uri)
        return `${url.protocol}//${url.host}${url.pathname}`
    } catch {
        return uri
    }
}
