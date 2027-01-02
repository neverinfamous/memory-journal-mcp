/**
 * Lexical escape, comment, regex, and string literal scanning helpers for `security-stripper.ts`.
 * [BOUNDARY] Worker-thread safe (zero npm imports).
 * [INVARIANT] Decodes `\u`/`\x`/octal escapes and NFKC-normalizes `<= 64`-char literals before matching `SENSITIVE_STRING_CONTENT` (65-char cap) so obfuscated prototype keys cannot bypass the stripper.
 */

const SENSITIVE_STRING_CONTENT = /^(?:constructor|__proto__|prototype)$/i

export function isJsLineTerminator(ch: string | undefined): boolean {
    return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

export function findNextJsLineTerminator(src: string, from: number): number {
    for (let i = from; i < src.length; i++) {
        if (isJsLineTerminator(src[i])) return i
    }
    return -1
}

function isAsciiDigit(ch: string): boolean {
    return ch >= '0' && ch <= '9'
}

function scanDigitsWithSep(code: string, start: number, pred: (c: string) => boolean): number {
    let i = start
    while (i < code.length) {
        const c = code[i] ?? ''
        if (pred(c) || (c === '_' && i > start && pred(code[i - 1] ?? '') && pred(code[i + 1] ?? ''))) {
            i++
        } else {
            break
        }
    }
    return i
}

/**
 * Scans a full JS numeric literal (decimal, scientific exponent, hex/bin/octal, or BigInt)
 * so `.` / `+` / `-` inside `1.5` or `1e-2` do not split tokens across method headers.
 */
export function scanJsNumericLiteral(
    code: string,
    start: number
): { word: string; next: number } | null {
    const ch = code[start] ?? ''
    const next = code[start + 1] ?? ''
    if (!isAsciiDigit(ch) && !(ch === '.' && isAsciiDigit(next))) return null
    let i = start
    if (ch === '0' && (next === 'x' || next === 'X')) {
        i = scanDigitsWithSep(code, start + 2, (c) => /^[0-9a-fA-F]$/.test(c))
        if (code[i] === 'n') i++
        return { word: code.slice(start, i), next: i }
    }
    if (ch === '0' && (next === 'b' || next === 'B')) {
        i = scanDigitsWithSep(code, start + 2, (c) => c === '0' || c === '1')
        if (code[i] === 'n') i++
        return { word: code.slice(start, i), next: i }
    }
    if (ch === '0' && (next === 'o' || next === 'O')) {
        i = scanDigitsWithSep(code, start + 2, (c) => c >= '0' && c <= '7')
        if (code[i] === 'n') i++
        return { word: code.slice(start, i), next: i }
    }
    if (isAsciiDigit(ch)) {
        i = scanDigitsWithSep(code, start, isAsciiDigit)
        if (code[i] === 'n') {
            i++
            return { word: code.slice(start, i), next: i }
        }
    }
    if (code[i] === '.') {
        i++
        if (isAsciiDigit(code[i] ?? '')) i = scanDigitsWithSep(code, i, isAsciiDigit)
    }
    const exp = code[i] ?? ''
    if (exp === 'e' || exp === 'E') {
        const afterExp = code[i + 1] ?? ''
        const signOffset = afterExp === '+' || afterExp === '-' ? 2 : 1
        if (isAsciiDigit(code[i + signOffset] ?? '')) {
            i = scanDigitsWithSep(code, i + signOffset, isAsciiDigit)
        }
    }
    return { word: code.slice(start, i), next: i }
}

function decodeUnicodeEscape(code: string, slashIdx: number): { ch: string; next: number } | null {
    const len = code.length
    if (code[slashIdx + 2] === '{') {
        let end = slashIdx + 3
        while (end < len && /^[0-9a-fA-F]$/.test(code[end] ?? '')) end++
        if (end <= slashIdx + 3 || end >= len || code[end] !== '}') return null
        const hex = code.slice(slashIdx + 3, end)
        const sig = hex.replace(/^0+/, '') || '0'
        if (sig.length > 6) return null
        const cp = Number.parseInt(sig, 16)
        return cp <= 0x10ffff ? { ch: String.fromCodePoint(cp), next: end + 1 } : null
    }
    if (slashIdx + 6 > len) return null
    const hex = code.slice(slashIdx + 2, slashIdx + 6)
    return /^[0-9a-fA-F]{4}$/.test(hex)
        ? { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: slashIdx + 6 }
        : null
}

export function decodeEscapeAt(
    code: string,
    slashIdx: number,
    allowStringEscapes: boolean
): { ch: string; next: number } {
    const len = code.length
    if (slashIdx + 1 >= len) return { ch: '', next: slashIdx + 1 }
    const esc = code[slashIdx + 1] ?? ''
    if (esc === 'u') {
        const decoded = decodeUnicodeEscape(code, slashIdx)
        if (decoded !== null) return decoded
    } else if (allowStringEscapes) {
        if (isJsLineTerminator(esc)) {
            if (esc === '\r' && code[slashIdx + 2] === '\n') {
                return { ch: '', next: slashIdx + 3 }
            }
            return { ch: '', next: slashIdx + 2 }
        }
        if (esc === 'x' && slashIdx + 4 <= len) {
            const hex = code.slice(slashIdx + 2, slashIdx + 4)
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                return { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: slashIdx + 4 }
            }
        }
        if (/^[0-7]$/.test(esc)) {
            const maxDigits = esc <= '3' ? 3 : 2
            let end = slashIdx + 2
            const cap = Math.min(len, slashIdx + 1 + maxDigits)
            while (end < cap && /^[0-7]$/.test(code[end] ?? '')) end++
            const oct = code.slice(slashIdx + 1, end)
            return { ch: String.fromCharCode(Number.parseInt(oct, 8)), next: end }
        }
    }
    return { ch: esc, next: slashIdx + 2 }
}

/**
 * Skips a regex literal body starting just after the opening `/`.
 * Returns the index after the closing `/` and its flags (or at the line end if unterminated).
 */
export function skipRegexLiteralBody(code: string, start: number): number {
    const len = code.length
    let i = start
    let inCharClass = false
    while (i < len) {
        const c = code[i] ?? ''
        if (c === '\\') {
            i += i + 1 < len ? 2 : 1
            continue
        }
        if (c === '[') {
            inCharClass = true
        } else if (c === ']') {
            inCharClass = false
        } else if (c === '/' && !inCharClass) {
            i++
            while (i < len && /[dgimsuvy]/.test(code[i] ?? '')) {
                i++
            }
            break
        } else if (isJsLineTerminator(c)) {
            break
        }
        i++
    }
    return i
}

/**
 * Applies Unicode NFKC normalization only when non-ASCII code units (`> 0x7f`) are present,
 * avoiding V8 -> ICU boundary crossings on pure ASCII tokens (invariant under UAX #15 NFKC).
 */
export function normalizeNfkcIfNonAscii(value: string): string {
    for (let i = 0; i < value.length; i++) {
        if (value.charCodeAt(i) > 0x7f) return value.normalize('NFKC')
    }
    return value
}

const MAX_SENSITIVE_SCAN_CHARS = 65

interface BoundedLiteralState {
    body: string
    pendingWs: string
    pendingWsLen: number
    tooLong: boolean
}

function appendBoundedLiteralChunk(state: BoundedLiteralState, ch: string): void {
    if (state.tooLong || ch.length === 0) return
    if (state.body.length === 0) {
        const leadingTrimmed = ch.trimStart()
        if (leadingTrimmed.length === 0) return
        const core = leadingTrimmed.trimEnd()
        if (core.length > MAX_SENSITIVE_SCAN_CHARS) {
            state.tooLong = true
            state.body = ''
            return
        }
        state.body = core
        const trailLen = leadingTrimmed.length - core.length
        if (trailLen > 0) {
            state.pendingWs = leadingTrimmed.slice(core.length)
            state.pendingWsLen = trailLen
        }
        return
    }
    const trimmed = ch.trim()
    if (trimmed.length === 0) {
        state.pendingWsLen += ch.length
        if (state.body.length + state.pendingWsLen <= MAX_SENSITIVE_SCAN_CHARS) {
            state.pendingWs += ch
        }
        return
    }
    const leadTrim = ch.trimStart()
    const leadWsLen = ch.length - leadTrim.length
    const core = leadTrim.trimEnd()
    const totalPending = state.pendingWsLen + leadWsLen
    if (state.body.length + totalPending + core.length > MAX_SENSITIVE_SCAN_CHARS) {
        state.tooLong = true
        state.body = ''
        state.pendingWs = ''
        return
    }
    state.body += state.pendingWs + ch.slice(0, leadWsLen + core.length)
    const trail = leadTrim.slice(core.length)
    state.pendingWs = trail
    state.pendingWsLen = trail.length
}

function feedPlainSpanToLiteralState(
    code: string,
    start: number,
    end: number,
    state: BoundedLiteralState
): void {
    if (state.tooLong || end <= start) return
    if (end - start <= 256) {
        appendBoundedLiteralChunk(state, code.slice(start, end))
        return
    }
    let firstNonWs = start
    while (firstNonWs < end && code.charCodeAt(firstNonWs) <= 0x20) firstNonWs++
    if (firstNonWs === end) {
        if (state.body.length > 0) state.pendingWsLen += end - start
        return
    }
    let lastNonWs = end
    while (lastNonWs > firstNonWs && code.charCodeAt(lastNonWs - 1) <= 0x20) lastNonWs--
    if (lastNonWs - firstNonWs > MAX_SENSITIVE_SCAN_CHARS) {
        state.tooLong = true
        state.body = ''
        state.pendingWs = ''
        return
    }
    appendBoundedLiteralChunk(state, code.slice(start, end))
}

/**
 * Scans a quoted string literal starting just after its opening `quote` character.
 * Returns bounded, trimmed text (NFKC-normalized when `<= 64` chars; `''` when trimmed length exceeds 65 chars),
 * the index after the closing quote, and the sensitivity flag.
 */
export function scanQuotedLiteral(
    code: string,
    start: number,
    quote: string
): { content: string; next: number; sensitive: boolean } {
    const len = code.length
    let i = start
    let bs = code.indexOf('\\', i)
    let q = code.indexOf(quote, i)
    const literalState: BoundedLiteralState = { body: '', pendingWs: '', pendingWsLen: 0, tooLong: false }
    while (i < len) {
        if (bs !== -1 && bs < i) bs = code.indexOf('\\', i)
        if (q !== -1 && q < i) q = code.indexOf(quote, i)
        const nextSpecial = bs === -1 ? q : q === -1 ? bs : bs < q ? bs : q
        const spanEnd = nextSpecial === -1 ? len : nextSpecial
        feedPlainSpanToLiteralState(code, i, spanEnd, literalState)
        i = spanEnd
        if (i >= len) break
        if (code[i] === '\\') {
            const dec = decodeEscapeAt(code, i, !literalState.tooLong)
            appendBoundedLiteralChunk(literalState, dec.ch)
            i = dec.next
            continue
        }
        i++
        break
    }
    if (literalState.tooLong) {
        return { content: '', next: i, sensitive: false }
    }
    const rawTrimmed = literalState.body
    const trimmed = rawTrimmed.length <= 64 ? normalizeNfkcIfNonAscii(rawTrimmed) : rawTrimmed
    const sensitive = trimmed.length <= 64 && SENSITIVE_STRING_CONTENT.test(trimmed)
    return { content: trimmed, next: i, sensitive }
}

function formatSensitiveTemplateSegment(literalState: BoundedLiteralState): string {
    if (literalState.tooLong) return ''
    const rawTrimmed = literalState.body
    const trimmed = rawTrimmed.length <= 64 ? normalizeNfkcIfNonAscii(rawTrimmed) : rawTrimmed
    return trimmed.length <= 64 && SENSITIVE_STRING_CONTENT.test(trimmed) ? trimmed : ''
}

/**
 * Scans a template literal segment starting just after the opening backtick (or the
 * closing `}` of a `${...}` interpolation when `resumed` is true).
 */
export function scanTemplateLiteral(
    code: string,
    start: number,
    resumed: boolean,
    braceDepthStack: number[]
): { out: string; next: number; lastToken: string | undefined } {
    const len = code.length
    let out = resumed ? ')`' : '`'
    let i = start
    let bs = code.indexOf('\\', i)
    let bt = code.indexOf('`', i)
    let interp = code.indexOf('${', i)
    let lastToken: string | undefined

    const literalState: BoundedLiteralState = { body: '', pendingWs: '', pendingWsLen: 0, tooLong: false }
    while (i < len) {
        if (bs !== -1 && bs < i) bs = code.indexOf('\\', i)
        if (bt !== -1 && bt < i) bt = code.indexOf('`', i)
        if (interp !== -1 && interp < i) interp = code.indexOf('${', i)
        let nextSpecial = bs === -1 ? bt : bt === -1 ? bs : bs < bt ? bs : bt
        if (interp !== -1 && (nextSpecial === -1 || interp < nextSpecial)) nextSpecial = interp
        const spanEnd = nextSpecial === -1 ? len : nextSpecial
        feedPlainSpanToLiteralState(code, i, spanEnd, literalState)
        i = spanEnd
        if (i >= len) break
        const c = code[i] ?? ''
        if (c === '\\') {
            const dec = decodeEscapeAt(code, i, !literalState.tooLong)
            appendBoundedLiteralChunk(literalState, dec.ch)
            i = dec.next
            continue
        }
        if (c === '$') {
            out += `${formatSensitiveTemplateSegment(literalState)}\`+(`
            braceDepthStack.push(0)
            lastToken = '('
            i += 2
            break
        }
        out += `${formatSensitiveTemplateSegment(literalState)}\``
        lastToken = '`'
        i++
        break
    }
    return { out, next: i, lastToken }
}

/**
 * [INVARIANT] Multi-line block comments preserve `\n` in `out` and set `hasNewline: true`
 * because ECMA-262 treats them as `LineTerminator` for ASI and `-->` line-start checks.
 */
export function skipLineOrBlockComment(
    code: string,
    start: number,
    allowHtmlClose?: boolean
): { out: string; next: number; unterminated?: boolean; hasNewline?: boolean } | null {
    const ch = code[start] ?? ''
    const next = start + 1 < code.length ? (code[start + 1] ?? '') : ''
    if (ch === '/' && next === '/') {
        let i = start + 2
        while (i < code.length && !isJsLineTerminator(code[i])) i++
        return { out: ' ', next: i, ...(i >= code.length ? { unterminated: true } : {}) }
    }
    if (ch === '<' && code.slice(start, start + 4) === '<!--') {
        let i = start + 4
        while (i < code.length && !isJsLineTerminator(code[i])) i++
        return { out: ' ', next: i, ...(i >= code.length ? { unterminated: true } : {}) }
    }
    if (ch === '-' && code.slice(start, start + 3) === '-->') {
        let canCloseHtml = allowHtmlClose
        if (canCloseHtml === undefined) {
            let pos = start - 1
            while (pos >= 0 && !isJsLineTerminator(code[pos]) && /\s/.test(code[pos] ?? '')) pos--
            canCloseHtml = pos < 0 || isJsLineTerminator(code[pos])
        }
        if (canCloseHtml) {
            let i = start + 3
            while (i < code.length && !isJsLineTerminator(code[i])) i++
            return { out: ' ', next: i, ...(i >= code.length ? { unterminated: true } : {}) }
        }
    }
    if (ch === '/' && next === '*') {
        let out = ' '
        let hasNewline = false
        let i = start + 2
        while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
            if (isJsLineTerminator(code[i])) {
                out += '\n'
                hasNewline = true
            }
            i++
        }
        const closed = i < code.length
        if (closed) i += 2
        return { out, next: i, ...(hasNewline ? { hasNewline } : {}), ...(!closed ? { unterminated: true } : {}) }
    }
    return null
}
