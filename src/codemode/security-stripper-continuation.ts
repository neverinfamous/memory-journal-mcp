/**
 * Expression-continuation lookahead for concise-arrow ASI pruning.
 * Worker-thread safe (zero npm imports).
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

/**
 * Returns true if the next non-whitespace, non-comment token at or after `start`
 * continues an expression across a line terminator rather than terminating via ASI.
 */
export function nextTokenContinuesExpression(
    code: string,
    start: number,
    allowCallOrIndex = true
): boolean {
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
        if (!allowCallOrIndex && (ch === '(' || ch === '[' || ch === '`')) return false
        const next = code[j + 1] ?? ''
        if (isContinuationOperator(code, j, ch, next)) return true
        if (code.startsWith('in', j)) {
            const afterIn = code.charCodeAt(j + 2)
            if (Number.isNaN(afterIn) || !isAsciiIdentCharCode(afterIn)) return true
        }
        if (code.startsWith('instanceof', j)) {
            const afterInst = code.charCodeAt(j + 10)
            if (Number.isNaN(afterInst) || !isAsciiIdentCharCode(afterInst)) return true
        }
        return false
    }
    return false
}
