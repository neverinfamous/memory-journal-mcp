/**
 * Expression-continuation lookahead for concise-arrow ASI pruning.
 * [BOUNDARY] Worker-thread safe (zero npm imports).
 */

import { isJsLineTerminator, skipLineOrBlockComment } from './security-stripper-escapes.js'

export const ASYNC_LINE_CONTINUATION_TOKENS = new Set([
    '+',
    '-',
    '*',
    '/',
    '%',
    '**',
    '&',
    '|',
    '^',
    '<',
    '>',
    '!',
    '~',
    '&&',
    '||',
    '??',
    '?',
    ':',
    '=',
    ',',
    '(',
    '[',
    '{',
    '.',
    '?.',
    '=>',
    'await',
    'return',
    'typeof',
    'void',
    'delete',
    'new',
    'in',
    'instanceof',
    'yield',
    'throw',
    'case',
    'else',
    'do',
    '++pre',
    '--pre',
])

function isContinuationOperator(code: string, j: number, ch: string, next: string): boolean {
    if (ch === '(' || ch === '[' || ch === '`') return true
    if (ch === '.' && !(next === '.' && code[j + 2] === '.')) return true
    if (ch === '?' && (next === '.' || next === '?')) return true
    if (ch === '&' || ch === '|' || ch === '^' || ch === '*' || ch === '%' || ch === '<' || ch === '>') {
        return true
    }
    if (ch === '/' && next !== '/' && next !== '*') return true
    if ((ch === '+' && next !== '+') || (ch === '-' && next !== '-')) return true
    if ((ch === '=' && next !== '>') || (ch === '!' && next === '=')) return true
    return ch === '?' || ch === ':'
}

const _isJsLineTerminator = isJsLineTerminator
const _skipLineOrBlockComment = skipLineOrBlockComment

function isAsciiIdentCharCode(c: number): boolean {
    return (
        (c >= 0x41 && c <= 0x5a) ||
        (c >= 0x61 && c <= 0x7a) ||
        (c >= 0x30 && c <= 0x39) ||
        c === 0x5f ||
        c === 0x24
    )
}

function isContinuationWs(code: string, idx: number, ch: string): boolean {
    const unit = code.charCodeAt(idx)
    return unit === 0x20 || unit === 0x09 || unit === 0x0b || unit === 0x0c || (unit > 0x7f && /\s/.test(ch))
}

export interface ContinuationMemo {
    untilCall: number
    valCall: boolean
    untilNoCall: number
    valNoCall: boolean
}

export function createContinuationMemo(): ContinuationMemo {
    return { untilCall: -1, valCall: false, untilNoCall: -1, valNoCall: false }
}

/**
 * Returns whether the next non-whitespace, non-comment token at or after `start`
 * continues an expression across a line terminator, along with its index so callers
 * can memoize across consecutive newlines/comments in O(1).
 */
export function nextTokenContinuesExpressionWithCursor(
    code: string,
    start: number,
    allowCallOrIndex = true
): { continues: boolean; nextTokenIndex: number } {
    let lineOnlyWs = true
    for (let j = start; j < code.length; j++) {
        const ch = code[j] ?? ''
        if (_isJsLineTerminator(ch)) {
            lineOnlyWs = true
            continue
        }
        if (isContinuationWs(code, j, ch)) continue
        const comment = _skipLineOrBlockComment(code, j, lineOnlyWs)
        if (comment !== null) {
            if (comment.hasNewline === true) lineOnlyWs = true
            j = comment.next - 1
            continue
        }
        if (!allowCallOrIndex && (ch === '(' || ch === '[' || ch === '`')) {
            return { continues: false, nextTokenIndex: j }
        }
        const next = code[j + 1] ?? ''
        if (isContinuationOperator(code, j, ch, next)) return { continues: true, nextTokenIndex: j }
        if (code.startsWith('in', j)) {
            const afterIn = code.charCodeAt(j + 2)
            if (Number.isNaN(afterIn) || !isAsciiIdentCharCode(afterIn)) {
                return { continues: true, nextTokenIndex: j }
            }
        }
        if (code.startsWith('instanceof', j)) {
            const afterInst = code.charCodeAt(j + 10)
            if (Number.isNaN(afterInst) || !isAsciiIdentCharCode(afterInst)) {
                return { continues: true, nextTokenIndex: j }
            }
        }
        return { continues: false, nextTokenIndex: j }
    }
    return { continues: false, nextTokenIndex: code.length }
}

// [INVARIANT] Requires monotonically non-decreasing start offsets on the same code string per ContinuationMemo.
export function memoizedNextTokenContinuesExpression(
    memo: ContinuationMemo,
    code: string,
    start: number,
    allowCallOrIndex = true
): boolean {
    if (allowCallOrIndex) {
        if (start < memo.untilCall) return memo.valCall
        const res = nextTokenContinuesExpressionWithCursor(code, start, true)
        memo.untilCall = res.nextTokenIndex
        memo.valCall = res.continues
        return res.continues
    }
    if (start < memo.untilNoCall) return memo.valNoCall
    const res = nextTokenContinuesExpressionWithCursor(code, start, false)
    memo.untilNoCall = res.nextTokenIndex
    memo.valNoCall = res.continues
    return res.continues
}

/**
 * Returns true if the next non-whitespace, non-comment token at or after `start`
 * continues an expression across a line terminator rather than terminating via ASI.
 */
export function nextTokenContinuesExpression(
    code: string,
    start: number,
    allowCallOrIndex = true
): boolean {
    return nextTokenContinuesExpressionWithCursor(code, start, allowCallOrIndex).continues
}
