/**
 * Briefing — Backtick-Safe Inline Markdown & Frontmatter Stripping Helpers
 *
 * [BOUNDARY] Scanner functions are linear `O(N)`, except backtick masking (`failedRunLengths`
 * bounds repeated unmatched runs of the same length: worst-case `O(N * sqrt(N))`).
 */

const PAIRED_BOLD_RE =
    /(?<![A-Za-z0-9/\\)])\*\*(?!\s|[/\\])([^*\r\n]+?)(?<!\s|[/\\])\*\*(?![A-Za-z0-9/\\(])/g
const SESSION_SUMMARY_PREFIX_RE = /^Session Summary:\s*/i
const LINK_PRECEDING_IDENT_RE = /[A-Za-z0-9_$\\)\]]/
const YAML_KEY_LINE_RE = /^[A-Za-z0-9_-]+\s*:/
const MAX_FRONTMATTER_LINES = 120
const MAX_LINK_DEST_SCAN = 2048
const MAX_LINK_TITLE_SCAN = 512
const MAX_LINK_PAREN_DEPTH = 32

/** Mask balanced CommonMark inline backtick spans with `\0` of equal length. */
export function maskBacktickSpans(text: string): string {
    let masked = ''
    let i = 0
    let segStart = 0
    let failedRunLengths: Set<number> | undefined
    while (i < text.length) {
        if (text[i] !== '`') {
            i++
            continue
        }
        let run = 1
        while (i + run < text.length && text[i + run] === '`') run++
        if (failedRunLengths?.has(run) === true) {
            i += run
            continue
        }
        const tickSeq = '`'.repeat(run)
        let searchFrom = i + run
        let closeEnd = -1
        while (searchFrom < text.length) {
            const closeIdx = text.indexOf(tickSeq, searchFrom)
            if (closeIdx === -1) break
            let end = closeIdx + run
            while (end < text.length && text[end] === '`') end++
            if (end - closeIdx === run) {
                closeEnd = end
                break
            }
            searchFrom = end
        }
        if (closeEnd === -1) {
            failedRunLengths ??= new Set()
            failedRunLengths.add(run)
            i += run
            continue
        }
        masked += text.slice(segStart, i) + '\0'.repeat(closeEnd - i)
        i = closeEnd
        segStart = i
    }
    return segStart === 0 ? text : masked + text.slice(segStart)
}

function stripBoldOutsideBackticks(text: string): string {
    if (!text.includes('**')) return text
    if (!text.includes('`')) return text.replace(PAIRED_BOLD_RE, '$1')
    const masked = maskBacktickSpans(text)
    let out = ''
    let cursor = 0
    PAIRED_BOLD_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PAIRED_BOLD_RE.exec(masked)) !== null) {
        const start = match.index
        const end = start + match[0].length
        out += text.slice(cursor, start) + text.slice(start + 2, end - 2)
        cursor = end
    }
    return cursor === 0 ? text : out + text.slice(cursor)
}

function findQuotedTitleClose(work: string, start: number): number {
    const cap = Math.min(work.length, start + MAX_LINK_TITLE_SCAN)
    let i = start
    while (i < cap && (work[i] === ' ' || work[i] === '\t')) i++
    const quote = work[i]
    if (quote !== '"' && quote !== "'") return -1
    i++
    while (i < cap && work[i] !== quote) {
        if (work[i] === '\0' || work[i] === '\r' || work[i] === '\n') return -1
        if (work[i] === '\\' && i + 1 < cap) i++
        i++
    }
    if (i >= cap || work[i] !== quote) return -1
    i++
    while (i < cap && (work[i] === ' ' || work[i] === '\t')) i++
    return i < cap && work[i] === ')' ? i : -1
}

function findLinkDestinationEnd(work: string, start: number): number {
    const cap = Math.min(work.length, start + MAX_LINK_DEST_SCAN)
    let i = start
    while (i < cap && (work[i] === ' ' || work[i] === '\t')) i++
    let depth = 1
    let sawUrlChar = false
    while (i < cap) {
        const ch = work[i]
        if (ch === '\0' || ch === '\r' || ch === '\n') return -1
        if (ch === '\\' && i + 1 < cap) {
            sawUrlChar = true
            i += 2
            continue
        }
        if (ch === '(') {
            sawUrlChar = true
            depth++
            if (depth > MAX_LINK_PAREN_DEPTH) return -1
            i++
            continue
        }
        if (ch === ')') {
            depth--
            if (depth === 0) return sawUrlChar ? i : -1
            i++
            continue
        }
        if ((ch === ' ' || ch === '\t') && depth === 1) break
        sawUrlChar = true
        i++
    }
    if (!sawUrlChar || depth !== 1) return -1
    return findQuotedTitleClose(work, i)
}

function findLabelCloseBracket(
    work: string,
    openBracket: number
): { closeBracket: number; nestedOpen: number } {
    for (let k = openBracket + 1; k < work.length; k++) {
        const ch = work[k]
        if (ch === '\\' && k + 1 < work.length) {
            k++
            continue
        }
        if (ch === '[') return { closeBracket: -1, nestedOpen: k }
        if (ch === ']') return { closeBracket: k, nestedOpen: -1 }
    }
    return { closeBracket: -1, nestedOpen: -1 }
}

/** Unwrap inline Markdown links `!?[label](url)` outside backtick spans (`O(N)` link scan; `O(N * sqrt(N))` worst-case with backtick masking). */
export function stripMarkdownLinksOutsideBackticks(text: string): string {
    if (!text.includes('](')) return text
    const work = text.includes('`') ? maskBacktickSpans(text) : text
    const lastCloseParen = work.lastIndexOf(')')
    if (lastCloseParen === -1) return text
    let out = ''
    let segStart = 0
    let i = 0
    while (i < work.length) {
        const openBracket = work.indexOf('[', i)
        if (openBracket === -1 || openBracket >= lastCloseParen) break
        const isImage = openBracket > 0 && work[openBracket - 1] === '!'
        const tokenStart = isImage ? openBracket - 1 : openBracket
        const prevChar = tokenStart > 0 ? work[tokenStart - 1] : undefined
        if (prevChar !== undefined && LINK_PRECEDING_IDENT_RE.test(prevChar)) {
            i = openBracket + 1
            continue
        }
        const { closeBracket, nestedOpen } = findLabelCloseBracket(work, openBracket)
        if (nestedOpen !== -1) {
            i = nestedOpen
            continue
        }
        if (closeBracket === -1 || work[closeBracket + 1] !== '(') {
            i = (closeBracket === -1 ? openBracket : closeBracket) + 1
            continue
        }
        const closeParen = findLinkDestinationEnd(work, closeBracket + 2)
        const label = text.slice(openBracket + 1, closeBracket)
        if (closeParen === -1 || label.trim() === '') {
            i = closeBracket + 2
            continue
        }
        out += text.slice(segStart, tokenStart) + label
        segStart = closeParen + 1
        i = segStart
    }
    return segStart === 0 ? text : out + text.slice(segStart)
}

export function stripBoldAndSummaryPrefix(stripped: string): string {
    // [INVARIANT] Unwrap inline Markdown links and paired `**bold**` outside backtick spans without mangling globs (`**/src`, `dist/**`) or `fn[k](x)`.
    const withoutLinks = stripMarkdownLinksOutsideBackticks(stripped)
    return stripBoldOutsideBackticks(withoutLinks)
        .replace(SESSION_SUMMARY_PREFIX_RE, '')
        .trim()
}

/** Return the line index immediately after leading YAML frontmatter (`--- ... ---`), or `0`. */
export function skipYamlFrontmatter(rawLines: readonly string[]): number {
    if ((rawLines[0] ?? '').replace(/^\uFEFF/, '').trim() !== '---') return 0
    const cap = Math.min(rawLines.length, MAX_FRONTMATTER_LINES)
    let sawFirstContentLine = false
    let sawYamlKey = false
    for (let idx = 1; idx < cap; idx++) {
        const trimmed = (rawLines[idx] ?? '').trim()
        if (trimmed === '---' || trimmed === '...') {
            return sawYamlKey ? idx + 1 : 0
        }
        if (trimmed === '' || trimmed.startsWith('#')) continue
        if (!sawFirstContentLine) {
            if (!YAML_KEY_LINE_RE.test(trimmed)) return 0
            sawFirstContentLine = true
            sawYamlKey = true
        }
    }
    return 0
}
