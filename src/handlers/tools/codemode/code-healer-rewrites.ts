/**
 * Low-level string literal inspection and lexical span scanning helpers for `code-healer.ts`
 * (syntax validation, delimiter escaping, and context rewrites live in `code-healer-rewrite-helpers.ts`;
 * module import/export rewrites live in `code-healer-module-rewrites.ts` — both re-exported here).
 * [INVARIANT] Uses a single-pass JS lexical span scanner (strings, templates, nested `${}`, regex literals, ASI).
 */

import {
    canStartRegexLiteral,
    createContinuationMemo,
    createDelimiterState,
    flushPendingArrowOnNonBrace,
    markLineTerminator,
    memoizedNextTokenContinuesExpression,
    onQuotedLiteralAsync,
    pruneConciseArrows,
    resetPendingAsyncFlags,
    scanIdentifierWord,
    scanJsNumericLiteral,
    skipRegexLiteralBody,
    trackIdentifierToken,
    trackPunctuationToken,
    trackTwoCharOperatorToken,
} from '../../../codemode/security-stripper.js'
import { skipLineOrBlockComment } from '../../../codemode/security-stripper-escapes.js'
export { rewriteModuleImportsAndExports } from './code-healer-module-rewrites.js'
export {
    escapeDelimiterChar,
    isValidJsScript,
    replaceOutsideNonCode,
    rewriteContextJsonParseCalls,
} from './code-healer-rewrite-helpers.js'

export type NonCodeSpan = readonly [number, number]

const _canStartRegexLiteral = canStartRegexLiteral
const _createDelimiterState = createDelimiterState
const _flushPendingArrowOnNonBrace = flushPendingArrowOnNonBrace
const _markLineTerminator = markLineTerminator
const _memoNextContinues = memoizedNextTokenContinuesExpression
const _onQuotedLiteralAsync = onQuotedLiteralAsync
const _pruneConciseArrows = pruneConciseArrows
const _resetPendingAsyncFlags = resetPendingAsyncFlags
const _scanIdentifierWord = scanIdentifierWord
const _scanJsNumericLiteral = scanJsNumericLiteral
const _skipRegexLiteralBody = skipRegexLiteralBody
const _trackIdentifierToken = trackIdentifierToken
const _trackPunctuationToken = trackPunctuationToken
const _trackTwoCharOperatorToken = trackTwoCharOperatorToken
const _skipLineOrBlockComment = skipLineOrBlockComment

function isHealerAsciiDigit(code: number): boolean {
    return code >= 0x30 && code <= 0x39
}

function isHealerAsciiIdent(code: number): boolean {
    return (
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        code === 0x5f ||
        code === 0x24
    )
}

function isHealerWs(code: number, ch: string): boolean {
    return code === 0x20 || code === 0x09 || code === 0x0b || code === 0x0c || (code > 0x7f && /\s/.test(ch))
}

function findNextHealerStringSpecial(
    code: string,
    i: number,
    inString: string,
    scan: LexicalScanState
): number {
    if (scan.strCursorFor !== inString) {
        scan.strCursorFor = inString
        scan.strBs = code.indexOf('\\', i)
        scan.strEndQ = code.indexOf(inString, i)
        scan.strInterp = inString === '`' ? code.indexOf('${', i) : -1
    } else {
        if (scan.strBs !== -1 && scan.strBs < i) scan.strBs = code.indexOf('\\', i)
        if (scan.strEndQ !== -1 && scan.strEndQ < i) scan.strEndQ = code.indexOf(inString, i)
        if (inString === '`' && scan.strInterp !== -1 && scan.strInterp < i) {
            scan.strInterp = code.indexOf('${', i)
        }
    }
    let min =
        scan.strBs === -1
            ? scan.strEndQ
            : scan.strEndQ === -1
              ? scan.strBs
              : scan.strBs < scan.strEndQ
                ? scan.strBs
                : scan.strEndQ
    if (inString === '`' && scan.strInterp !== -1 && (min === -1 || scan.strInterp < min)) {
        min = scan.strInterp
    }
    return min
}

function advanceStringLiteralStep(
    code: string,
    i: number,
    inString: string,
    isEscaped: boolean,
    state: ReturnType<typeof createDelimiterState>,
    stopLimit: number
): { inString: string | null; isEscaped: boolean; next: number; prevToken?: string } {
    const ch = code[i]
    if (ch === '\\') return { inString, isEscaped: !isEscaped, next: i + 1 }
    if (inString === '`' && !isEscaped && ch === '$' && code[i + 1] === '{' && i + 1 < stopLimit) {
        state.templateBraces.push(0)
        return { inString: null, isEscaped: false, next: i + 2, prevToken: '(' }
    }
    if (ch === inString && !isEscaped) {
        return { inString: null, isEscaped: false, next: i + 1, prevToken: inString }
    }
    return { inString, isEscaped: false, next: i + 1 }
}

interface LexicalScanState {
    inString: string | null
    spanStart: number
    isEscaped: boolean
    prevToken: string
    lineOnlyWsOrComments: boolean
    abortState: 'code' | 'regex' | null
    strCursorFor: string | null
    strBs: number
    strEndQ: number
    strInterp: number
    readonly contMemo: ReturnType<typeof createContinuationMemo>
}

function isLineBreakChar(ch: string): boolean {
    return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function maybeSkipComment(
    code: string,
    i: number,
    allowHtmlClose: boolean
): ReturnType<typeof skipLineOrBlockComment> {
    const ch = code[i]
    return ch === '/' || ch === '<' || ch === '-'
        ? _skipLineOrBlockComment(code, i, allowHtmlClose)
        : null
}

function isTwoCharHealerOperator(code: string, i: number, ch: string): boolean {
    const next = code[i + 1] ?? ''
    return (
        (ch === '+' && next === '+') ||
        (ch === '-' && next === '-') ||
        (ch === '=' && next === '>') ||
        (ch === '?' && next === '?') ||
        (ch === '?' && next === '.' && !isHealerAsciiDigit(code.charCodeAt(i + 2)))
    )
}

function isHealerIdentStart(code: string, i: number, ch: string): boolean {
    const codeUnit = code.charCodeAt(i)
    if (isHealerAsciiIdent(codeUnit) || (ch === '\\' && code[i + 1] === 'u')) return true
    if (codeUnit <= 0x7f) return false
    const cp = code.codePointAt(i) ?? 0
    return cp > 0x7f && /[\p{ID_Start}\p{ID_Continue}$_]/u.test(String.fromCodePoint(cp))
}

function stepCodeQuotedOrRegex(
    code: string,
    i: number,
    ch: string,
    limit: number,
    scan: LexicalScanState,
    delim: ReturnType<typeof _createDelimiterState>,
    spans?: NonCodeSpan[]
): number | null {
    if (ch === "'" || ch === '"' || ch === '`') {
        _flushPendingArrowOnNonBrace(delim.asyncTracker, delim.braceStack.length, delim.parenKind.length, delim.templateBraces.length)
        if (ch === "'" || ch === '"') _onQuotedLiteralAsync(scan.prevToken, delim.asyncTracker)
        else _resetPendingAsyncFlags(delim.asyncTracker)
        scan.inString = ch
        scan.spanStart = i
        scan.lineOnlyWsOrComments = false
        return i
    }
    if (ch === '/' && code[i + 1] !== '/' && code[i + 1] !== '*' && _canStartRegexLiteral(scan.prevToken, delim)) {
        _flushPendingArrowOnNonBrace(delim.asyncTracker, delim.braceStack.length, delim.parenKind.length, delim.templateBraces.length)
        const endRegex = _skipRegexLiteralBody(code, i + 1)
        if (limit < code.length && endRegex > limit) {
            scan.abortState = 'regex'
            return i
        }
        spans?.push([i, endRegex])
        scan.prevToken = '/'
        delim.lastToken = '/'
        delim.canAsiRegex = false
        scan.lineOnlyWsOrComments = false
        return endRegex - 1
    }
    return null
}

function stepCodeLexicalChar(
    code: string,
    i: number,
    limit: number,
    scan: LexicalScanState,
    delim: ReturnType<typeof _createDelimiterState>,
    spans?: NonCodeSpan[]
): number {
    const ch = code[i] ?? ''
    const literalNext = stepCodeQuotedOrRegex(code, i, ch, limit, scan, delim, spans)
    if (literalNext !== null) return literalNext
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
        scan.prevToken = _trackPunctuationToken('...', scan.prevToken, delim)
        scan.lineOnlyWsOrComments = false
        return i + 2
    }
    if (isTwoCharHealerOperator(code, i, ch)) {
        scan.prevToken = _trackTwoCharOperatorToken(ch + (code[i + 1] ?? ''), scan.prevToken, delim)
        scan.lineOnlyWsOrComments = false
        return i + 1
    }
    const chCode = code.charCodeAt(i)
    if (isHealerAsciiDigit(chCode) || chCode === 0x2e) {
        const num = _scanJsNumericLiteral(code, i)
        if (num !== null) {
            scan.prevToken = _trackIdentifierToken(num.word, scan.prevToken, delim)
            scan.lineOnlyWsOrComments = false
            return num.next - 1
        }
    }
    if (isHealerIdentStart(code, i, ch)) {
        const ident = _scanIdentifierWord(code, i)
        scan.prevToken = _trackIdentifierToken(ident.word, scan.prevToken, delim)
        scan.lineOnlyWsOrComments = false
        return ident.next - 1
    }
    if (ch === '}' && delim.templateBraces.length > 0 && delim.templateBraces.at(-1) === 0) {
        delim.templateBraces.pop()
        _pruneConciseArrows(
            '}tpl',
            delim.asyncTracker,
            delim.braceStack.length,
            delim.parenKind.length,
            delim.templateBraces.length
        )
        _resetPendingAsyncFlags(delim.asyncTracker)
        scan.inString = '`'
        scan.spanStart = i
        scan.isEscaped = false
        scan.lineOnlyWsOrComments = false
        return i
    }
    if (isLineBreakChar(ch)) {
        scan.lineOnlyWsOrComments = true
        _markLineTerminator(delim, scan.prevToken, _memoNextContinues(scan.contMemo, code, i + 1))
    } else if (!isHealerWs(chCode, ch)) {
        scan.prevToken = _trackPunctuationToken(ch, scan.prevToken, delim)
        scan.lineOnlyWsOrComments = false
    }
    return i
}

function scanLexicalSpans(
    code: string,
    stopAtOffset?: number
): { stateAtOffset: 'code' | 'string' | 'comment' | 'regex'; spans: NonCodeSpan[] } {
    const limit = stopAtOffset ?? code.length
    const spans: NonCodeSpan[] = []
    const delim = _createDelimiterState()
    const scan: LexicalScanState = {
        inString: null,
        spanStart: -1,
        isEscaped: false,
        prevToken: '',
        lineOnlyWsOrComments: true,
        abortState: null,
        strCursorFor: null,
        strBs: -1,
        strEndQ: -1,
        strInterp: -1,
        contMemo: createContinuationMemo(),
    }

    for (let i = 0; i < limit; i++) {
        if (scan.inString !== null) {
            if (!scan.isEscaped) {
                const jump = findNextHealerStringSpecial(code, i, scan.inString, scan)
                if (jump === -1 || jump >= limit) {
                    break
                }
                i = jump
            }
            const step = advanceStringLiteralStep(code, i, scan.inString, scan.isEscaped, delim, limit)
            scan.inString = step.inString
            scan.isEscaped = step.isEscaped
            if (step.prevToken !== undefined) {
                scan.prevToken = step.prevToken
                delim.lastToken = step.prevToken
                delim.canAsiRegex = false
            }
            scan.lineOnlyWsOrComments = false
            if (scan.inString === null && stopAtOffset === undefined && scan.spanStart >= 0) {
                spans.push([scan.spanStart, step.next])
                scan.spanStart = -1
            }
            i = step.next - 1
            continue
        }
        const comment = maybeSkipComment(code, i, scan.lineOnlyWsOrComments)
        if (comment !== null) {
            if (
                stopAtOffset !== undefined &&
                (comment.next > limit || (comment.next === code.length && comment.unterminated === true))
            ) {
                return { stateAtOffset: 'comment', spans }
            }
            if (stopAtOffset === undefined) spans.push([i, comment.next])
            if (comment.hasNewline === true) {
                scan.lineOnlyWsOrComments = true
                _markLineTerminator(delim, scan.prevToken, _memoNextContinues(scan.contMemo, code, comment.next))
            }
            i = comment.next - 1
            continue
        }
        i = stepCodeLexicalChar(
            code,
            i,
            limit,
            scan,
            delim,
            stopAtOffset === undefined ? spans : undefined
        )
        if (scan.abortState !== null) return { stateAtOffset: scan.abortState, spans }
    }
    if (stopAtOffset === undefined && scan.inString !== null && scan.spanStart >= 0) {
        spans.push([scan.spanStart, limit])
    }
    return { stateAtOffset: scan.inString !== null ? 'string' : 'code', spans }
}

/** Collects non-code (string/template/comment/regex) ranges in one linear pass for O(log K) offset checks. */
export function buildNonCodeSpans(code: string): readonly NonCodeSpan[] {
    return scanLexicalSpans(code).spans
}

/** Binary-searches sorted non-code spans produced by `buildNonCodeSpans`. */
export function isOffsetInNonCodeSpan(spans: readonly NonCodeSpan[], offset: number): boolean {
    let lo = 0
    let hi = spans.length - 1
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const span = spans[mid]
        if (span === undefined) break
        if (offset < span[0]) hi = mid - 1
        else if (offset >= span[1]) lo = mid + 1
        else return true
    }
    return false
}

export function isInsideStringLiteral(code: string, offset: number): boolean {
    return scanLexicalSpans(code, offset).stateAtOffset === 'string'
}

export function isInsideStringOrComment(code: string, offset: number): boolean {
    return scanLexicalSpans(code, offset).stateAtOffset !== 'code'
}
