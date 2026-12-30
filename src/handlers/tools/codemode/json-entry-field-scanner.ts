/**
 * [INTENT] Linear O(n) field and delimiter scanners for fuzzy Code Mode entry recovery,
 * replacing polynomial/quadratic `[\s\S]*?` regex lookaheads on unclosed inputs.
 */

import { skipLineOrBlockComment } from '../../../codemode/security-stripper.js'
import { normalizeRelaxedJsonString } from '../../../codemode/normalizers/relaxed-json.js'

export interface FieldMatchSpan {
    content: string
    start: number
    end: number
}

type NextNonWsCursor = (pos: number) => number

function createMonotonicWsCursor(code: string): NextNonWsCursor {
    let wsStart = -1
    let wsEnd = -1
    return (pos: number): number => {
        if (pos >= wsStart && pos < wsEnd) return wsEnd
        let cur = pos
        while (cur < code.length && /\s/.test(code[cur] ?? '')) {
            cur++
        }
        wsStart = pos
        wsEnd = cur
        return cur
    }
}

const PROP_KEY_LOOKAHEAD_RE = /^[a-zA-Z_$][\w$]*\s*:/
const ALT_PROP_KEY_LOOKAHEAD_RE = /^[\w$]+\s*:/
const HEADER_SCAN_CAP = 16

function findFallbackEnd(
    code: string,
    valueStart: number,
    quote: string,
    nextNonWs: NextNonWsCursor
): { contentEnd: number; spanEnd: number } | null {
    let trailingWsStart = -1
    for (let i = valueStart; i < code.length; i++) {
        const ch = code[i] ?? ''
        if (/\s/.test(ch)) {
            if (trailingWsStart === -1) trailingWsStart = i
            continue
        }
        if (ch === quote) {
            const nextCh = code[nextNonWs(i + 1)]
            if (nextCh === ',' || nextCh === '}' || nextCh === ')') {
                return { contentEnd: i, spanEnd: i + 1 }
            }
        } else if (ch === ',') {
            const afterComma = nextNonWs(i + 1)
            if (code[afterComma] === '}') {
                return { contentEnd: i, spanEnd: i }
            }
            if (PROP_KEY_LOOKAHEAD_RE.test(code.slice(afterComma, afterComma + 128))) {
                const contentEnd = trailingWsStart !== -1 ? trailingWsStart : i
                return { contentEnd, spanEnd: contentEnd }
            }
        } else if (ch === '}') {
            return { contentEnd: i, spanEnd: i }
        }
        trailingWsStart = -1
    }
    return null
}

/** Scans unclosed or fallback `content` literals in O(n) worst-case time. */
export function scanFallbackContentField(code: string): FieldMatchSpan | null {
    const headerRe = /\bcontent\s*:\s*([`'"])/gi
    const nextNonWs = createMonotonicWsCursor(code)
    for (let attempt = 0; attempt < HEADER_SCAN_CAP; attempt++) {
        const m = headerRe.exec(code)
        if (m?.[1] === undefined) return null
        const valueStart = m.index + m[0].length
        const found = findFallbackEnd(code, valueStart, m[1], nextNonWs)
        if (found !== null) {
            return {
                content: code.slice(valueStart, found.contentEnd),
                start: m.index,
                end: found.spanEnd,
            }
        }
    }
    return null
}

function isQuotedBoundaryMatch(
    code: string,
    quotePos: number,
    boundaryMode: 'prop-or-brace' | 'prop-brace-or-paren',
    nextNonWs: NextNonWsCursor
): boolean {
    if (boundaryMode === 'prop-or-brace') {
        if (code[quotePos + 1] === ',') {
            const afterComma = nextNonWs(quotePos + 2)
            return ALT_PROP_KEY_LOOKAHEAD_RE.test(code.slice(afterComma, afterComma + 128))
        }
        return code[nextNonWs(quotePos + 1)] === '}'
    }
    const nextIdx = nextNonWs(quotePos + 1)
    const nextCh = code[nextIdx]
    if (nextCh === '}' || nextCh === ')') return true
    if (nextCh === ',') {
        const afterComma = nextNonWs(nextIdx + 1)
        return (
            code[afterComma] === '}' ||
            PROP_KEY_LOOKAHEAD_RE.test(code.slice(afterComma, afterComma + 128))
        )
    }
    return (
        nextIdx > quotePos + 1 &&
        PROP_KEY_LOOKAHEAD_RE.test(code.slice(nextIdx, nextIdx + 128))
    )
}

/** Scans a quoted field (`headerRe` capturing the opening quote) in O(n) worst-case time. */
export function scanQuotedFieldLinear(
    code: string,
    headerRe: RegExp,
    boundaryMode: 'prop-or-brace' | 'prop-brace-or-paren',
    stopOnUnescapedQuote = false
): FieldMatchSpan | null {
    const flags = headerRe.flags.includes('g') ? headerRe.flags : `${headerRe.flags}g`
    const globalRe = new RegExp(headerRe.source, flags)
    const nextNonWs = createMonotonicWsCursor(code)
    for (let attempt = 0; attempt < HEADER_SCAN_CAP; attempt++) {
        const m = globalRe.exec(code)
        if (m?.[1] === undefined) return null
        const quote = m[1]
        const valueStart = m.index + m[0].length
        for (let i = valueStart; i < code.length; i++) {
            const ch = code[i]
            if (ch === '\\') {
                i++
                continue
            }
            if (ch !== quote) continue
            if (isQuotedBoundaryMatch(code, i, boundaryMode, nextNonWs)) {
                return {
                    content: code.slice(valueStart, i),
                    start: m.index,
                    end: i + 1,
                }
            }
            if (stopOnUnescapedQuote) break
        }
    }
    return null
}

export function stripJsCommentsPreservingStrings(code: string): string {
    const out: string[] = []
    let quote: string | null = null
    let escaped = false
    for (let i = 0; i < code.length; i++) {
        const ch = code[i] ?? ''
        if (quote !== null) {
            out.push(ch)
            if (escaped) escaped = false
            else if (ch === '\\') escaped = true
            else if (ch === quote) quote = null
            continue
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch
            out.push(ch)
            continue
        }
        const comment = skipLineOrBlockComment(code, i, false)
        if (comment !== null) {
            out.push(comment.hasNewline === true ? '\n' : ' ')
            i = comment.next - 1
            continue
        }
        out.push(ch)
    }
    return out.join('')
}

export function findBalancedDelimitedBlockEnd(
    code: string,
    openIdx: number,
    openChar: string,
    closeChar: string
): number {
    let depth = 1
    let j = openIdx + 1
    let quote: string | null = null
    let escaped = false
    while (j < code.length && depth > 0) {
        const ch = code[j] ?? ''
        if (quote !== null) {
            if (escaped) escaped = false
            else if (ch === '\\') escaped = true
            else if (ch === quote) quote = null
        } else if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch
        } else if (ch === openChar) {
            depth++
        } else if (ch === closeChar) {
            depth--
        }
        j++
    }
    return j
}

const NESTED_PROP_BLOCK_RE =
    /\b(?:auto_context|autoContext|relationships|anchors|tags)\s*:\s*(?:JSON\.stringify\s*(\()|([{[]))/gi
const NESTED_NON_TAG_PROP_BLOCK_RE =
    /\b(?:auto_context|autoContext|relationships|anchors)\s*:\s*(?:JSON\.stringify\s*(\()|([{[]))/gi

// [INVARIANT] Track quoted literals (', ", `) so nested-prop scanners jump past field-like substrings inside string values.
// [BOUNDARY] Comments and template interpolations are not parsed here.
function collectQuotedStringSpans(code: string): [number, number][] {
    const spans: [number, number][] = []
    let i = 0
    while (i < code.length) {
        const ch = code[i]
        if (ch === "'" || ch === '"' || ch === '`') {
            const start = i
            i++
            let escaped = false
            while (i < code.length) {
                const cur = code[i]
                if (escaped) {
                    escaped = false
                } else if (cur === '\\') {
                    escaped = true
                } else if (cur === ch) {
                    i++
                    break
                }
                i++
            }
            spans.push([start, i])
            continue
        }
        i++
    }
    return spans
}

function advanceSpanIndex(spans: readonly [number, number][], spanIdx: number, offset: number): number {
    let idx = spanIdx
    while (idx < spans.length) {
        const span = spans[idx]
        if (span === undefined || span[1] > offset) break
        idx++
    }
    return idx
}

function isOffsetInsideStringSpan(spans: readonly [number, number][], spanIdx: number, offset: number): boolean {
    const span = spans[spanIdx]
    return span !== undefined && offset >= span[0] && offset < span[1]
}

export function stripNestedPropBlocks(code: string, includeTags = true): string {
    if (!code.includes(':')) return code
    const pattern = includeTags ? NESTED_PROP_BLOCK_RE : NESTED_NON_TAG_PROP_BLOCK_RE
    let stringSpans: [number, number][] | undefined
    let spanIdx = 0
    const out: string[] = []
    let plainStart = 0
    pattern.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = pattern.exec(code)) !== null) {
        const matchStart = m.index
        stringSpans ??= collectQuotedStringSpans(code)
        spanIdx = advanceSpanIndex(stringSpans, spanIdx, matchStart)
        if (isOffsetInsideStringSpan(stringSpans, spanIdx, matchStart)) {
            const spanEnd = stringSpans[spanIdx]?.[1] ?? matchStart + m[0].length
            pattern.lastIndex = spanEnd
            continue
        }
        if (m[1] !== undefined) {
            if (matchStart > plainStart) out.push(code.slice(plainStart, matchStart))
            const endIdx = findBalancedDelimitedBlockEnd(code, matchStart + m[0].length - 1, '(', ')')
            out.push('""')
            plainStart = endIdx
            pattern.lastIndex = endIdx
            continue
        }
        if (m[2] !== undefined) {
            if (matchStart > plainStart) out.push(code.slice(plainStart, matchStart))
            const openChar = m[2]
            const closeChar = openChar === '{' ? '}' : ']'
            const endIdx = findBalancedDelimitedBlockEnd(code, matchStart + m[0].length - 1, openChar, closeChar)
            out.push(`${openChar}${closeChar}`)
            plainStart = endIdx
            pattern.lastIndex = endIdx
        }
    }
    if (plainStart === 0) return code
    if (plainStart < code.length) out.push(code.slice(plainStart))
    return out.join('')
}

/**
 * Replaces nested `auto_context`/`relationships`/`anchors`/`tags` blocks with equal-length spaces
 * so character-offset spans extracted from the masked view slice accurately out of the original string.
 */
export function maskNestedPropBlocks(code: string): string {
    if (!code.includes(':')) return code
    let stringSpans: [number, number][] | undefined
    let spanIdx = 0
    const out: string[] = []
    let plainStart = 0
    NESTED_PROP_BLOCK_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = NESTED_PROP_BLOCK_RE.exec(code)) !== null) {
        const matchStart = m.index
        stringSpans ??= collectQuotedStringSpans(code)
        spanIdx = advanceSpanIndex(stringSpans, spanIdx, matchStart)
        if (isOffsetInsideStringSpan(stringSpans, spanIdx, matchStart)) {
            const spanEnd = stringSpans[spanIdx]?.[1] ?? matchStart + m[0].length
            NESTED_PROP_BLOCK_RE.lastIndex = spanEnd
            continue
        }
        let endIdx = -1
        if (m[1] !== undefined) {
            endIdx = findBalancedDelimitedBlockEnd(code, matchStart + m[0].length - 1, '(', ')')
        } else if (m[2] !== undefined) {
            const openChar = m[2]
            const closeChar = openChar === '{' ? '}' : ']'
            endIdx = findBalancedDelimitedBlockEnd(code, matchStart + m[0].length - 1, openChar, closeChar)
        }
        if (endIdx > matchStart) {
            if (matchStart > plainStart) out.push(code.slice(plainStart, matchStart))
            out.push(' '.repeat(endIdx - matchStart))
            plainStart = endIdx
            NESTED_PROP_BLOCK_RE.lastIndex = endIdx
        }
    }
    if (plainStart === 0) return code
    if (plainStart < code.length) out.push(code.slice(plainStart))
    return out.join('')
}

/**
 * Replaces quoted string values with `""` while preserving quoted property keys (those immediately
 * followed by `:`) so control-flag scanners never match tokens embedded inside tag/string values.
 */
export function stripNonKeyStringLiterals(code: string): string {
    const out: string[] = []
    let i = 0
    let plainStart = 0
    let sq = code.indexOf("'", 0)
    let dq = code.indexOf('"', 0)
    let bt = code.indexOf('`', 0)
    let bs = code.indexOf('\\', 0)
    while (i < code.length) {
        if (sq !== -1 && sq < i) sq = code.indexOf("'", i)
        if (dq !== -1 && dq < i) dq = code.indexOf('"', i)
        if (bt !== -1 && bt < i) bt = code.indexOf('`', i)
        let qIdx = sq === -1 ? dq : dq === -1 ? sq : sq < dq ? sq : dq
        if (bt !== -1 && (qIdx === -1 || bt < qIdx)) qIdx = bt
        if (qIdx === -1) break

        const ch = code[qIdx] ?? ''
        if (qIdx > plainStart) out.push(code.slice(plainStart, qIdx))
        let j = qIdx + 1
        let endQ = code.indexOf(ch, j)
        while (j < code.length) {
            if (bs !== -1 && bs < j) bs = code.indexOf('\\', j)
            if (endQ !== -1 && endQ < j) endQ = code.indexOf(ch, j)
            if (endQ === -1) {
                j = code.length
                break
            }
            if (bs === -1 || endQ < bs) {
                j = endQ
                break
            }
            j = bs + 2
        }
        const end = j < code.length ? j + 1 : code.length
        let k = end
        while (k < code.length && code.charCodeAt(k) <= 0x20) k++
        out.push(code[k] === ':' ? code.slice(qIdx, end) : '""')
        i = end
        plainStart = end
    }
    if (plainStart === 0) return code
    if (plainStart < code.length) out.push(code.slice(plainStart))
    return out.join('')
}

export function unescapeQuotes(value: string): string {
    return value.replace(/\\+'/g, "'").replace(/\\+"/g, '"').replace(/\\`/g, '`')
}

function toUnknownArray(arr: readonly unknown[]): unknown[] {
    const out: unknown[] = []
    for (const item of arr) out.push(item)
    return out
}

export function parseRelaxedJsonArray(rawArr: string): unknown[] | undefined {
    try {
        const parsed: unknown = JSON.parse(rawArr)
        if (Array.isArray(parsed)) return toUnknownArray(parsed)
    } catch {
        try {
            const normalized = normalizeRelaxedJsonString(rawArr, true)
            const parsed: unknown = JSON.parse(normalized)
            if (Array.isArray(parsed)) return toUnknownArray(parsed)
        } catch {
            return undefined
        }
    }
    return undefined
}

export function parseRelaxedAutoContext(rawAutoContext: string): unknown {
    try {
        return JSON.parse(rawAutoContext)
    } catch {
        try {
            const normalized = normalizeRelaxedJsonString(rawAutoContext, true)
            return JSON.parse(normalized)
        } catch {
            return undefined
        }
    }
}

export function extractBalancedArrayBlock(
    source: string,
    candidateRe: RegExp,
    startRe: RegExp,
    maxCandidates: number
): string | undefined {
    const countRe = candidateRe.global ? candidateRe : new RegExp(candidateRe.source, `${candidateRe.flags}g`)
    countRe.lastIndex = 0
    let candidateCount = 0
    while (countRe.exec(source) !== null) {
        candidateCount++
        if (candidateCount > maxCandidates) return undefined
    }
    const m = startRe.exec(source)
    if (m === null) return undefined
    const openIdx = m.index + m[0].length - 1
    const endIdx = findBalancedDelimitedBlockEnd(source, openIdx, '[', ']')
    const candidateSlice = source.slice(openIdx, endIdx)
    return candidateSlice.endsWith(']') ? candidateSlice : undefined
}
