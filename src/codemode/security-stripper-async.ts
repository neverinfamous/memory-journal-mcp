/**
 * Async-body lexical tracking for `security-stripper-state.ts`.
 * Distinguishes async functions/arrows (where `await` is an operator) from
 * non-async functions/arrows/methods/static-blocks (where `await` is a strict-mode identifier).
 * Worker-thread safe (zero npm imports).
 */

import { ASYNC_LINE_CONTINUATION_TOKENS } from './security-stripper-continuation.js'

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

export interface AsyncScopeFrame {
    async: boolean
    kind: 'block' | 'concise'
    braceDepth: number
    parenDepth: number
    bracketDepth: number
}

export type PendingAsyncMode = 'none' | 'arrow_or_fn' | 'fn_only'
export type ParenAsyncKind = 'none' | 'arrow_only' | 'fn'

export interface AsyncBodyTracker {
    scopeStack: AsyncScopeFrame[]
    pendingAsyncMode: PendingAsyncMode
    pendingAsyncSingleParam: boolean
    parenIsAsync: ParenAsyncKind[]
    lastParenAsync: ParenAsyncKind
    pendingArrowBodyAsync: boolean | null
    bracketDepth: number
    pendingAsyncComputedDepth: number | null
}

const SYNC_ASYNC_NAME_PRECEDING = new Set(['get', 'set', '.', '?.'])

export function createAsyncBodyTracker(): AsyncBodyTracker {
    return {
        scopeStack: [{ async: true, kind: 'block', braceDepth: 0, parenDepth: 0, bracketDepth: 0 }],
        pendingAsyncMode: 'none',
        pendingAsyncSingleParam: false,
        parenIsAsync: [],
        lastParenAsync: 'none',
        pendingArrowBodyAsync: null,
        bracketDepth: 0,
        pendingAsyncComputedDepth: null,
    }
}

export function isInAsyncBody(tracker: AsyncBodyTracker): boolean {
    return tracker.scopeStack.at(-1)?.async !== false
}

export function resetPendingAsyncFlags(tracker: AsyncBodyTracker): void {
    tracker.pendingAsyncMode = 'none'
    tracker.pendingAsyncSingleParam = false
    if (
        tracker.pendingAsyncComputedDepth !== null &&
        tracker.bracketDepth <= tracker.pendingAsyncComputedDepth
    ) {
        tracker.pendingAsyncComputedDepth = null
    }
}

export function flushPendingArrowOnNonBrace(
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number
): void {
    if (tracker.pendingArrowBodyAsync === null) return
    tracker.scopeStack.push({
        async: tracker.pendingArrowBodyAsync,
        kind: 'concise',
        braceDepth,
        parenDepth,
        bracketDepth: tracker.bracketDepth,
    })
    tracker.pendingArrowBodyAsync = null
}

export function onIdentifierAsync(word: string, prevToken: string, tracker: AsyncBodyTracker): void {
    if (word === 'async') {
        if (prevToken === 'function' || prevToken === '*' || prevToken === '#') {
            tracker.pendingAsyncSingleParam = false
            return
        }
        if (SYNC_ASYNC_NAME_PRECEDING.has(prevToken)) {
            resetPendingAsyncFlags(tracker)
            return
        }
        if (prevToken === 'async' && tracker.pendingAsyncMode !== 'none') {
            tracker.pendingAsyncMode = 'fn_only'
            tracker.pendingAsyncSingleParam = true
            return
        }
        tracker.pendingAsyncMode = 'arrow_or_fn'
        tracker.pendingAsyncSingleParam = false
        return
    }
    if (word === 'function') {
        tracker.pendingAsyncMode =
            prevToken === 'async' && tracker.pendingAsyncMode !== 'none' ? 'fn_only' : 'none'
        tracker.pendingAsyncSingleParam = false
        return
    }
    if ((prevToken === '*' || prevToken === '#') && tracker.pendingAsyncMode !== 'none') {
        tracker.pendingAsyncMode = 'fn_only'
        tracker.pendingAsyncSingleParam = false
        return
    }
    if (prevToken === 'async' && tracker.pendingAsyncMode !== 'none') {
        tracker.pendingAsyncMode = 'fn_only'
        tracker.pendingAsyncSingleParam = true
        return
    }
    if (prevToken === 'function') {
        tracker.pendingAsyncSingleParam = false
        return
    }
    resetPendingAsyncFlags(tracker)
}

export function onQuotedLiteralAsync(prevToken: string, tracker: AsyncBodyTracker): void {
    if ((prevToken === 'async' || prevToken === '*') && tracker.pendingAsyncMode !== 'none') {
        tracker.pendingAsyncMode = 'fn_only'
        tracker.pendingAsyncSingleParam = false
        return
    }
    resetPendingAsyncFlags(tracker)
}

export function onOpenParenAsync(tracker: AsyncBodyTracker): void {
    const kind: ParenAsyncKind =
        tracker.pendingAsyncMode === 'fn_only'
            ? 'fn'
            : tracker.pendingAsyncMode === 'arrow_or_fn'
              ? 'arrow_only'
              : 'none'
    tracker.parenIsAsync.push(kind)
    resetPendingAsyncFlags(tracker)
}

export function onCloseParenAsync(tracker: AsyncBodyTracker): void {
    tracker.lastParenAsync = tracker.parenIsAsync.pop() ?? 'none'
}

export function onArrowAsync(prevToken: string, tracker: AsyncBodyTracker): void {
    tracker.pendingArrowBodyAsync =
        prevToken === ')' ? tracker.lastParenAsync !== 'none' : tracker.pendingAsyncSingleParam
    resetPendingAsyncFlags(tracker)
}

export function onOpenBraceAsync(
    prevToken: string,
    isClassBody: boolean,
    isStaticBlock: boolean,
    isMethodOrFnExprBody: boolean,
    tracker: AsyncBodyTracker
): boolean {
    resetPendingAsyncFlags(tracker)
    if (tracker.pendingArrowBodyAsync !== null) {
        tracker.scopeStack.push({
            async: tracker.pendingArrowBodyAsync,
            kind: 'block',
            braceDepth: 0,
            parenDepth: 0,
            bracketDepth: 0,
        })
        tracker.pendingArrowBodyAsync = null
        return true
    }
    if (isClassBody || isStaticBlock) {
        tracker.scopeStack.push({
            async: false,
            kind: 'block',
            braceDepth: 0,
            parenDepth: 0,
            bracketDepth: 0,
        })
        return true
    }
    if (isMethodOrFnExprBody || prevToken === ')decl') {
        tracker.scopeStack.push({
            async: tracker.lastParenAsync === 'fn',
            kind: 'block',
            braceDepth: 0,
            parenDepth: 0,
            bracketDepth: 0,
        })
        return true
    }
    return false
}

export function onCloseBraceAsync(
    tracker: AsyncBodyTracker,
    popsAsyncBody: boolean,
    remainingBraceDepth: number
): void {
    while (tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind !== 'concise' || top.braceDepth <= remainingBraceDepth) break
        tracker.scopeStack.pop()
    }
    if (popsAsyncBody && tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind === 'block') tracker.scopeStack.pop()
    }
}

export function onLineTerminatorAsync(
    lastToken: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    nextStartsContinuation = false
): void {
    resetPendingAsyncFlags(tracker)
    if (nextStartsContinuation || ASYNC_LINE_CONTINUATION_TOKENS.has(lastToken)) return
    while (tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind !== 'concise') break
        const sameScope =
            braceDepth <= top.braceDepth &&
            parenDepth <= top.parenDepth &&
            tracker.bracketDepth <= top.bracketDepth
        if (!sameScope) break
        tracker.scopeStack.pop()
    }
}

export function handleAsyncPunctuation(
    ch: string,
    prevToken: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number
): boolean {
    if (
        (ch === '*' || ch === '#') &&
        tracker.pendingAsyncMode !== 'none' &&
        (prevToken === 'async' || (ch === '#' && prevToken === '*'))
    ) {
        tracker.pendingAsyncMode = 'fn_only'
        return true
    }
    if (ch === '[') {
        if (
            (prevToken === 'async' || prevToken === '*') &&
            tracker.pendingAsyncMode !== 'none' &&
            tracker.pendingAsyncComputedDepth === null
        ) {
            tracker.pendingAsyncComputedDepth = tracker.bracketDepth
        }
        tracker.bracketDepth++
        resetPendingAsyncFlags(tracker)
        return true
    }
    if (ch === ']') {
        if (tracker.bracketDepth > 0) tracker.bracketDepth--
        pruneConciseArrows(']', tracker, braceDepth, parenDepth)
        if (tracker.pendingAsyncComputedDepth === tracker.bracketDepth) {
            tracker.pendingAsyncComputedDepth = null
            tracker.pendingAsyncMode = 'fn_only'
            tracker.pendingAsyncSingleParam = false
        } else {
            resetPendingAsyncFlags(tracker)
        }
        return true
    }
    return false
}

export interface ForOfStateLike {
    parenKind: ('for' | 'ctrl' | 'decl' | 'expr')[]
    braceStack: { length: number }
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

const CONTROL_HEADER_KEYWORDS = /^(?:if|while|for|with|catch|switch)$/

function handleOpenParenPunctuation(
    prevToken: string,
    state: ForOfStateLike,
    isAtPendingClassTop: () => { isDecl: boolean; braceDepth: number; parenDepth: number; inExtends: boolean } | undefined
): string {
    onOpenParenAsync(state.asyncTracker)
    const clsTop = isAtPendingClassTop()
    if (clsTop !== undefined && !clsTop.inExtends) state.pendingClasses.pop()
    const isFor = prevToken === 'for' || (state.awaitingForParen && prevToken === 'await')
    const isSwitch = prevToken === 'switch'
    const isCtrl = isFor || CONTROL_HEADER_KEYWORDS.test(prevToken)
    const isFnDecl = !isCtrl && state.pendingFnDecl
    const isFnExpr = !isCtrl && state.pendingFnExpr
    state.parenCtrl.push(isCtrl)
    state.parenKind.push(isFor ? 'for' : isCtrl ? 'ctrl' : isFnDecl ? 'decl' : 'expr')
    state.parenBraceDepth.push(state.braceStack.length)
    state.parenFnDecl.push(isFnDecl)
    state.parenFnExpr.push(isFnExpr)
    state.parenIsSwitch.push(isSwitch)
    state.awaitingForParen = false
    state.pendingFnDecl = false
    state.pendingFnExpr = false
    state.pendingAsyncStmt = false
    state.pendingSwitchOpen = false
    state.pendingLabel = false
    state.lastParenWasFnExpr = false
    return '('
}

export function handleParenOrBracePunctuation(
    ch: string,
    prevToken: string,
    state: ForOfStateLike,
    popBraceAndCheckBlock: () => boolean,
    isAtPendingClassTop: () => { isDecl: boolean; braceDepth: number; parenDepth: number; inExtends: boolean } | undefined
): string | null {
    if (ch === '(') return handleOpenParenPunctuation(prevToken, state, isAtPendingClassTop)
    if (ch === ')') {
        onCloseParenAsync(state.asyncTracker)
        state.parenCtrl.pop()
        const kind = state.parenKind.pop()
        state.parenBraceDepth.pop()
        const isFnDecl = state.parenFnDecl.pop() === true
        state.lastParenWasFnExpr = state.parenFnExpr.pop() === true
        state.pendingSwitchOpen = state.parenIsSwitch.pop() === true
        state.pendingLabel = false
        pruneConciseArrows(ch, state.asyncTracker, state.braceStack.length, state.parenKind.length)
        if (kind === 'for' || kind === 'ctrl') return ')ctrl'
        return isFnDecl ? ')decl' : ')'
    }
    if (ch === '}') {
        if (state.templateBraces.length > 0) {
            const topIdx = state.templateBraces.length - 1
            const top = state.templateBraces[topIdx] ?? 0
            if (top > 0) state.templateBraces[topIdx] = top - 1
        }
        state.awaitingForParen = false
        state.pendingFnDecl = false
        state.pendingFnExpr = false
        state.pendingAsyncStmt = false
        state.pendingSwitchOpen = false
        state.pendingLabel = false
        state.lastParenWasFnExpr = false
        resetPendingAsyncFlags(state.asyncTracker)
        const closesAsBlock = popBraceAndCheckBlock()
        pruneConciseArrows(ch, state.asyncTracker, state.braceStack.length, state.parenKind.length)
        return closesAsBlock ? '}block' : '}expr'
    }
    return null
}

export function pruneConciseArrows(
    ch: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number
): void {
    while (tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind !== 'concise') break
        const sameScope =
            braceDepth <= top.braceDepth &&
            parenDepth <= top.parenDepth &&
            tracker.bracketDepth <= top.bracketDepth
        const closedDelimiter =
            (ch === ')' && braceDepth <= top.braceDepth && parenDepth < top.parenDepth) ||
            (ch === ']' &&
                braceDepth <= top.braceDepth &&
                parenDepth <= top.parenDepth &&
                tracker.bracketDepth < top.bracketDepth) ||
            (ch === '}' && braceDepth < top.braceDepth)
        const stmtOrListEnd = (ch === ';' || ch === ',') && sameScope
        if (!closedDelimiter && !stmtOrListEnd) break
        tracker.scopeStack.pop()
    }
}
