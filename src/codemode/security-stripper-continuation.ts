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

/**
 * Returns true if the next non-whitespace, non-comment token at or after `start`
 * continues an expression across a line terminator rather than terminating via ASI.
 */
export function nextTokenContinuesExpression(
    code: string,
    start: number,
    allowCallOrIndex = true
): boolean {
    let lineOnlyWs = false
    for (let j = start; j < code.length; j++) {
        const ch = code[j] ?? ''
        if (isJsLineTerminator(ch)) {
            lineOnlyWs = true
            continue
        }
        if (/\s/.test(ch)) continue
        const comment = skipLineOrBlockComment(code, j, lineOnlyWs)
        if (comment !== null) {
            if (comment.hasNewline === true) lineOnlyWs = true
            j = comment.next - 1
            continue
        }
        if (!allowCallOrIndex && (ch === '(' || ch === '[' || ch === '`')) return false
        const next = code[j + 1] ?? ''
        if (isContinuationOperator(code, j, ch, next)) return true
        if (code.startsWith('in', j)) {
            const afterIn = code[j + 2]
            if (afterIn === undefined || !/[A-Za-z0-9_$]/.test(afterIn)) return true
        }
        if (code.startsWith('instanceof', j)) {
            const afterInst = code[j + 10]
            if (afterInst === undefined || !/[A-Za-z0-9_$]/.test(afterInst)) return true
        }
        return false
    }
    return false
}
