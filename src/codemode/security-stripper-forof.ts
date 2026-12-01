/**
 * `for (... of ...)` LHS validation and shared state interface for `security-stripper-async.ts`.
 * Worker-thread safe (zero npm imports).
 */

import type { AsyncBodyTracker } from './security-stripper-async.js'

const FOR_OF_DECL_KEYWORDS = new Set(['var', 'let', 'const', 'using', 'await'])
const FOR_OF_NON_LHS_KEYWORDS = new Set([
    'typeof',
    'void',
    'new',
    'delete',
    'in',
    'instanceof',
    'yield',
    'throw',
    'return',
    'case',
    'else',
    'do',
])
const NON_LHS_BEFORE_IDENT = new Set([
    '=',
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
    '?',
    ':',
    ',',
    ';',
    '[',
    '{',
    'return',
    'typeof',
    'void',
    'delete',
    'throw',
    'yield',
    'case',
    'in',
    'instanceof',
])

export function isValidForOfLhsBeforeOf(prevToken: string, prevPrevToken: string): boolean {
    if (prevToken === ']' || prevToken === '}expr' || prevToken === '$prop' || prevToken === ')') {
        return true
    }
    if (!/^[A-Za-z_$][\w$]*$/.test(prevToken) && (prevToken.codePointAt(0) ?? 0) <= 0x7f) {
        return false
    }
    if (FOR_OF_DECL_KEYWORDS.has(prevToken) || FOR_OF_NON_LHS_KEYWORDS.has(prevToken)) return false
    if (FOR_OF_DECL_KEYWORDS.has(prevPrevToken) || prevPrevToken === '(') return true
    return !NON_LHS_BEFORE_IDENT.has(prevPrevToken)
}

export interface ForOfStateLike {
    parenKind: ('for' | 'ctrl' | 'decl' | 'expr')[]
    braceStack: readonly {
        stmtInterior: boolean
        isClassBody: boolean
        inPropValue: boolean
        parenDepth: number
        bracketDepth: number
        templateDepth: number
    }[]
    parenBraceDepth: number[]
    awaitingForParen: boolean
    pendingLabel: boolean
    pendingAsyncStmt: boolean
    pendingFnDecl: boolean
    pendingFnExpr: boolean
    pendingSwitchOpen: boolean
    lastParenWasFnExpr: boolean
    pendingClasses: { isDecl: boolean; braceDepth: number; parenDepth: number; inExtends: boolean }[]
    templateBraces: number[]
    parenCtrl: boolean[]
    parenFnDecl: boolean[]
    parenFnExpr: boolean[]
    parenIsSwitch: boolean[]
    asyncTracker: AsyncBodyTracker
}
