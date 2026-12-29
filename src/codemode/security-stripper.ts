/**
 * Single-pass lexical comment, regex, and string literal stripper for Code Mode
 * security validation and recovery heuristics.
 * [BOUNDARY] Worker-thread safe (zero npm imports).
 */

import {
    decodeEscapeAt,
    findNextJsLineTerminator,
    isJsLineTerminator,
    normalizeNfkcIfNonAscii,
    scanJsNumericLiteral,
    scanQuotedLiteral,
    scanTemplateLiteral,
    skipLineOrBlockComment,
    skipRegexLiteralBody,
} from './security-stripper-escapes.js'
import {
    canStartRegexLiteral,
    createDelimiterState,
    hasUnbalancedClosingDelimiter,
    markLineTerminator,
    trackIdentifierToken,
    trackPunctuationToken,
    trackTwoCharOperatorToken,
    type DelimiterState,
} from './security-stripper-state.js'
import {
    flushPendingArrowOnNonBrace,
    onQuotedLiteralAsync,
    pruneConciseArrows,
    resetPendingAsyncFlags,
} from './security-stripper-async.js'
import {
    createContinuationMemo,
    memoizedNextTokenContinuesExpression,
    nextTokenContinuesExpression,
    type ContinuationMemo,
} from './security-stripper-continuation.js'

export {
    canStartRegexLiteral,
    createContinuationMemo,
    createDelimiterState,
    decodeEscapeAt,
    findNextJsLineTerminator,
    flushPendingArrowOnNonBrace,
    hasUnbalancedClosingDelimiter,
    isJsLineTerminator,
    markLineTerminator,
    memoizedNextTokenContinuesExpression,
    nextTokenContinuesExpression,
    onQuotedLiteralAsync,
    pruneConciseArrows,
    resetPendingAsyncFlags,
    scanJsNumericLiteral,
    skipLineOrBlockComment,
    skipRegexLiteralBody,
    trackIdentifierToken,
    trackPunctuationToken,
    trackTwoCharOperatorToken,
    type ContinuationMemo,
    type DelimiterState,
}

// Local bindings avoid repeated ESM namespace export-getter lookups in hot-loop lexical scans.
const canStartRegex = canStartRegexLiteral
const newDelimiterState = createDelimiterState
const markLineTerm = markLineTerminator
const scanQuoted = scanQuotedLiteral
const scanNumericLit = scanJsNumericLiteral
const scanTemplateLit = scanTemplateLiteral
const skipComment = skipLineOrBlockComment
const skipRegex = skipRegexLiteralBody
const trackIdent = trackIdentifierToken
const trackPunct = trackPunctuationToken
const trackTwoCharOp = trackTwoCharOperatorToken
const flushArrowOnNonBrace = flushPendingArrowOnNonBrace
const onQuotedAsync = onQuotedLiteralAsync
const pruneArrows = pruneConciseArrows
const resetAsyncFlags = resetPendingAsyncFlags
const memoNextContinuesExpr = memoizedNextTokenContinuesExpression
const decodeEscAt = decodeEscapeAt

function isAsciiIdentCode(cc: number): boolean {
    return (
        (cc >= 0x61 && cc <= 0x7a) ||
        (cc >= 0x41 && cc <= 0x5a) ||
        (cc >= 0x30 && cc <= 0x39) ||
        cc === 0x5f ||
        cc === 0x24
    )
}

function scanIdentifierWord(
    code: string,
    start: number
): { word: string; next: number; changed: boolean } {
    let fastEnd = start
    while (fastEnd < code.length && isAsciiIdentCode(code.charCodeAt(fastEnd))) {
        fastEnd++
    }
    const stopCode = fastEnd < code.length ? code.charCodeAt(fastEnd) : 0
    if (stopCode !== 0x5c && stopCode <= 0x7f) {
        return { word: code.slice(start, fastEnd), next: fastEnd, changed: false }
    }
    let word = code.slice(start, fastEnd)
    let j = fastEnd
    while (j < code.length) {
        const cc = code.charCodeAt(j)
        if (isAsciiIdentCode(cc)) {
            word += code[j] ?? ''
            j++
            continue
        }
        if (cc === 0x5c && code[j + 1] === 'u') {
            const dec = decodeEscAt(code, j, false)
            word += dec.ch
            j = dec.next
            continue
        }
        if (cc <= 0x7f) break
        const cp = code.codePointAt(j)
        if (cp === undefined) break
        const ch = String.fromCodePoint(cp)
        if (!/[\p{ID_Continue}$_]/u.test(ch)) break
        word += ch
        j += ch.length
    }
    const normalized = normalizeNfkcIfNonAscii(word)
    return { word: normalized, next: j, changed: normalized !== code.slice(start, j) }
}

export { scanIdentifierWord }

function isTwoCharStripperOperator(code: string, i: number, ch: string, next: string): boolean {
    return (
        (ch === '+' && next === '+') ||
        (ch === '-' && next === '-') ||
        (ch === '=' && next === '>') ||
        (ch === '?' && next === '?') ||
        (ch === '?' && next === '.' && !isAsciiDigitCode(code.charCodeAt(i + 2)))
    )
}

function isAsciiDigitCode(cc: number): boolean {
    return cc >= 0x30 && cc <= 0x39
}

function isStripperIdentStart(code: string, i: number, ch: string, next: string): boolean {
    const cc = code.charCodeAt(i)
    if (isAsciiIdentCode(cc) || (ch === '\\' && next === 'u')) return true
    if (cc <= 0x7f) return false
    const cp = code.codePointAt(i)
    return cp !== undefined && /[\p{ID_Start}\p{ID_Continue}$_]/u.test(String.fromCodePoint(cp))
}

function stepStripperTemplate(
    code: string,
    i: number,
    ch: string,
    state: ReturnType<typeof createDelimiterState>,
    lastNonWsToken: string
): { out: string; next: number; lastToken: string } | null {
    const closingInterp =
        ch === '}' && state.templateBraces.length > 0 && state.templateBraces.at(-1) === 0
    if (ch !== '`' && !closingInterp) return null
    resetAsyncFlags(state.asyncTracker)
    if (ch === '}') {
        state.templateBraces.pop()
        pruneArrows(
            '}tpl',
            state.asyncTracker,
            state.braceStack.length,
            state.parenKind.length,
            state.templateBraces.length
        )
    }
    const scanned = scanTemplateLit(code, i + 1, ch === '}', state.templateBraces)
    state.canAsiRegex = false
    return {
        out: scanned.out,
        next: scanned.next,
        lastToken: scanned.lastToken ?? lastNonWsToken,
    }
}

function matchMultiCharStripperOperator(code: string, i: number, ch: string, next: string): string | null {
    if (ch === '.' && next === '.' && code[i + 2] === '.') return '...'
    return isTwoCharStripperOperator(code, i, ch, next) ? ch + next : null
}

function isLineBreakChar(ch: string): boolean {
    return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function maybeSkipComment(
    code: string,
    i: number,
    ch: string,
    allowHtmlClose: boolean
): ReturnType<typeof skipLineOrBlockComment> {
    return ch === '/' || ch === '<' || ch === '-'
        ? skipComment(code, i, allowHtmlClose)
        : null
}

function isInlineWhitespace(code: string, i: number, ch: string): boolean {
    const cc = code.charCodeAt(i)
    return cc === 0x20 || cc === 0x09 || cc === 0x0b || cc === 0x0c || (cc > 0x7f && /\s/.test(ch))
}

function scanLiteralOrTemplateToken(
    code: string,
    i: number,
    ch: string,
    next: string,
    lastNonWsToken: string,
    state: DelimiterState
): { out: string; next: number; lastToken: string } | null {
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex(lastNonWsToken, state)) {
        if (state.asyncTracker.pendingArrowBodyAsync !== null) {
            flushArrowOnNonBrace(
                state.asyncTracker,
                state.braceStack.length,
                state.parenKind.length,
                state.templateBraces.length
            )
        }
        state.canAsiRegex = false
        return { out: '/ /', next: skipRegex(code, i + 1), lastToken: '/' }
    }
    if (ch === '"' || ch === "'") {
        if (state.asyncTracker.pendingArrowBodyAsync !== null) {
            flushArrowOnNonBrace(
                state.asyncTracker,
                state.braceStack.length,
                state.parenKind.length,
                state.templateBraces.length
            )
        }
        onQuotedAsync(lastNonWsToken, state.asyncTracker)
        const scanned = scanQuoted(code, i + 1, ch)
        state.canAsiRegex = false
        return { out: scanned.sensitive ? `${ch}${scanned.content}${ch}` : `${ch}${ch}`, next: scanned.next, lastToken: ch }
    }
    if (ch === '`' && state.asyncTracker.pendingArrowBodyAsync !== null) {
        flushArrowOnNonBrace(
            state.asyncTracker,
            state.braceStack.length,
            state.parenKind.length,
            state.templateBraces.length
        )
    }
    const tpl = stepStripperTemplate(code, i, ch, state, lastNonWsToken)
    if (tpl !== null) {
        return tpl
    }
    return null
}

interface StripperStepCursor {
    next: number
    lastToken: string
    lineReset: boolean
    isInlineWs: boolean
    identWord: string | undefined
}

function advanceNonLiteralToken(
    code: string,
    i: number,
    ch: string,
    next: string,
    lastNonWsToken: string,
    state: ReturnType<typeof newDelimiterState>,
    contMemo: ContinuationMemo,
    step: StripperStepCursor
): void {
    step.lineReset = false
    step.isInlineWs = false
    step.identWord = undefined
    const multiOp = matchMultiCharStripperOperator(code, i, ch, next)
    if (multiOp !== null) {
        step.next = i + multiOp.length
        step.lastToken =
            multiOp === '...'
                ? trackPunct('...', lastNonWsToken, state)
                : trackTwoCharOp(multiOp, lastNonWsToken, state)
        return
    }
    const chCode = code.charCodeAt(i)
    if ((chCode >= 0x30 && chCode <= 0x39) || chCode === 0x2e) {
        const num = scanNumericLit(code, i)
        if (num !== null) {
            step.next = num.next
            step.lastToken = trackIdent(num.word, lastNonWsToken, state)
            return
        }
    }
    if (isStripperIdentStart(code, i, ch, next)) {
        const ident = scanIdentifierWord(code, i)
        step.next = ident.next
        step.lastToken = trackIdent(ident.word, lastNonWsToken, state)
        if (ident.changed) step.identWord = ident.word
        return
    }
    if (isLineBreakChar(ch)) {
        markLineTerm(state, lastNonWsToken, memoNextContinuesExpr(contMemo, code, i + 1))
        step.next = i + 1
        step.lastToken = lastNonWsToken
        step.lineReset = true
        return
    }
    step.next = i + 1
    if (isInlineWhitespace(code, i, ch)) {
        step.isInlineWs = true
        step.lastToken = lastNonWsToken
    } else {
        step.lastToken = trackPunct(ch, lastNonWsToken, state)
    }
}

/**
 * Single-pass lexical scanner that strips JS comments and string literal contents
 * in a single left-to-right pass while preserving `${...}` interpolations,
 * sensitive prototype property strings, and regex literal boundaries.
 * [INVARIANT] `${...}` interpolations and sensitive prototype property strings must remain intact so downstream `blockedPatterns` cannot be bypassed.
 */
export function stripCommentsAndStrings(code: string): string {
    const len = code.length
    let out = ''
    let sliceStart = 0
    let i = 0
    let lastNonWsToken = ''
    let lineOnlyWsOrComments = true
    const state = newDelimiterState()
    const contMemo = createContinuationMemo()
    const step: StripperStepCursor = {
        next: 0,
        lastToken: '',
        lineReset: false,
        isInlineWs: false,
        identWord: undefined,
    }

    while (i < len) {
        const ch = code[i] ?? ''
        const next = i + 1 < len ? (code[i + 1] ?? '') : ''

        const comment = maybeSkipComment(code, i, ch, lineOnlyWsOrComments)
        if (comment !== null) {
            if (sliceStart < i) out += code.slice(sliceStart, i)
            out += comment.out
            if (comment.hasNewline === true) {
                lineOnlyWsOrComments = true
                markLineTerm(state, lastNonWsToken, memoNextContinuesExpr(contMemo, code, comment.next))
            }
            i = comment.next
            sliceStart = i
            continue
        }
        const lit = scanLiteralOrTemplateToken(code, i, ch, next, lastNonWsToken, state)
        if (lit !== null) {
            if (sliceStart < i) out += code.slice(sliceStart, i)
            out += lit.out
            i = lit.next
            sliceStart = i
            lastNonWsToken = lit.lastToken
            state.lastToken = lit.lastToken
            lineOnlyWsOrComments = false
            continue
        }
        advanceNonLiteralToken(code, i, ch, next, lastNonWsToken, state, contMemo, step)
        if (step.identWord !== undefined) {
            if (sliceStart < i) out += code.slice(sliceStart, i)
            out += step.identWord
            sliceStart = step.next
        }
        lastNonWsToken = step.lastToken
        if (step.lineReset) lineOnlyWsOrComments = true
        else if (step.lastToken !== '' && !step.isInlineWs) lineOnlyWsOrComments = false
        i = step.next
    }

    if (sliceStart === 0) return code
    return sliceStart < len ? `${out}${code.slice(sliceStart)}` : out
}
