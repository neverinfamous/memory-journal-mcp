import {
    isAlreadyInlineFencedUntrustedContent,
    markUntrustedContentInline,
} from '../../utils/security-utils.js'

const INLINE_UNTRUSTED_RE = /^<untrusted_remote_content>([^<>]*)<\/untrusted_remote_content>$/

/** Wrap a string in `<untrusted_remote_content>` once without double-escaping existing wrappers. */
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

/** Unwrap any existing inline fence, slice raw text to `maxLen`, and re-fence once cleanly. */
export function sliceUntrustedInline(value: string, maxLen: number, suffix = ''): string {
    const match = value.includes('<') ? INLINE_UNTRUSTED_RE.exec(value) : null
    const raw =
        match?.[1] !== undefined
            ? match[1].includes('&')
                ? match[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
                : match[1]
            : value
    const cleanRaw = hasControlOrLineBreak(raw)
        ? raw
              .replace(/[\r\n\u2028\u2029]+/g, ' ')
              .replace(/\p{Cc}/gu, (ch) => (ch === '\t' ? ch : ''))
        : raw
    let sliceEnd = maxLen
    if (cleanRaw.length > maxLen && maxLen > 0) {
        const lastCode = cleanRaw.charCodeAt(maxLen - 1)
        const nextCode = cleanRaw.charCodeAt(maxLen)
        if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
            sliceEnd = maxLen - 1
        }
    }
    const truncated = cleanRaw.length > maxLen ? `${cleanRaw.slice(0, sliceEnd)}${suffix}` : cleanRaw
    return markUntrustedContentInline(truncated)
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

/** Separator between items sharing one inline fence (cannot collide with markdown table syntax). */
export const UNTRUSTED_LIST_SEPARATOR = ' ¦ '

/**
 * Join list items (which may already carry their own inline fences) under ONE inline fence.
 * [INVARIANT] Each item is independently sanitized via `markUntrustedContentInline` and
 * unwrapped before joining, preventing custom separators (such as `' · '`) from allowing
 * cross-item nested-tag stripping or URL grafting while saving ~53 chars per extra item.
 */
export function fenceUntrustedList(items: readonly string[], separator = UNTRUSTED_LIST_SEPARATOR): string {
    const sanitized: string[] = []
    for (const item of items) {
        if (item.trim() === '') continue
        const fencedItem = markUntrustedContentInline(item)
        const match = INLINE_UNTRUSTED_RE.exec(fencedItem)
        const inner = match?.[1] ?? ''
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
    return `<untrusted_remote_content>${sanitized.join(safeSep)}</untrusted_remote_content>`
}

/** Extract base URI without query parameters or fragments for matching. */
export function getBaseUri(uri: string): string {
    // Handle memory:// URIs specially since URL parser treats the path as host
    if (uri.startsWith('memory://')) {
        const withoutScheme = uri.slice('memory://'.length)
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
