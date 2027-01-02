/**
 * Async-body lexical tracking for `security-stripper-state.ts`.
 * Distinguishes async functions/arrows (where `await` is an operator) from
 * non-async functions/arrows/methods/static-blocks (where `await` is a strict-mode identifier).
 * [BOUNDARY] Worker-thread safe (zero npm imports).
 * [INVARIANT] `pendingAsyncMode` transitions `none` -> `arrow_or_fn` -> `fn_only`; `pushesNonAsyncParam` pushes a temporary non-async scope for parameter defaults.
 */

import { ASYNC_LINE_CONTINUATION_TOKENS } from './security-stripper-continuation.js'
import { isValidForOfLhsBeforeOf, type ForOfStateLike } from './security-stripper-forof.js'

export { isValidForOfLhsBeforeOf, type ForOfStateLike }

export interface AsyncScopeFrame {
    async: boolean
    kind: 'block' | 'concise'
    braceDepth: number
    parenDepth: number
    bracketDepth: number
    templateDepth: number
    ternaryDepth: number
}

import {
    onTernaryQuestionAsync,
    onTernaryColonAsync,
    pruneConciseArrows,
    type TernaryScopeFrame,
} from './security-stripper-ternary.js'

export { onTernaryQuestionAsync, onTernaryColonAsync, pruneConciseArrows, type TernaryScopeFrame }

export type PendingAsyncMode = 'none' | 'arrow_or_fn' | 'fn_only'
export type ParenAsyncKind = 'none' | 'arrow_only' | 'fn'

export interface AsyncBodyTracker {
    scopeStack: AsyncScopeFrame[]
    pendingAsyncMode: PendingAsyncMode
    pendingAsyncSingleParam: boolean
    parenIsAsync: ParenAsyncKind[]
    parenPushesNonAsyncParam: boolean[]
    lastParenAsync: ParenAsyncKind
    pendingArrowBodyAsync: boolean | null
    bracketDepth: number
    pendingAsyncComputedDepths: number[]
    ternaryScopes: TernaryScopeFrame[]
}

const SYNC_ASYNC_NAME_PRECEDING = new Set(['get', 'set', '.', '?.'])

/**
 * [INVARIANT] `scopeStack[0]` is an immutable `async: true` sentinel representing
 * the top-level async IIFE wrapper and must never be popped (`scopeStack.length > 1` guards).
 */
export function createAsyncBodyTracker(): AsyncBodyTracker {
    return {
        scopeStack: [
            {
                async: true,
                kind: 'block',
                braceDepth: 0,
                parenDepth: 0,
                bracketDepth: 0,
                templateDepth: 0,
                ternaryDepth: 0,
            },
        ],
        pendingAsyncMode: 'none',
        pendingAsyncSingleParam: false,
        parenIsAsync: [],
        parenPushesNonAsyncParam: [],
        lastParenAsync: 'none',
        pendingArrowBodyAsync: null,
        bracketDepth: 0,
        pendingAsyncComputedDepths: [],
        ternaryScopes: [],
    }
}

export function isInAsyncBody(tracker: AsyncBodyTracker): boolean {
    return tracker.scopeStack.at(-1)?.async !== false
}

export function resetPendingAsyncFlags(tracker: AsyncBodyTracker): void {
    tracker.pendingAsyncMode = 'none'
    tracker.pendingAsyncSingleParam = false
    while (
        tracker.pendingAsyncComputedDepths.length > 0 &&
        (tracker.pendingAsyncComputedDepths.at(-1) ?? -1) >= tracker.bracketDepth
    ) {
        tracker.pendingAsyncComputedDepths.pop()
    }
}

export function flushPendingArrowOnNonBrace(
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth = 0
): void {
    if (tracker.pendingArrowBodyAsync === null) return
    tracker.scopeStack.push({
        async: tracker.pendingArrowBodyAsync,
        kind: 'concise',
        braceDepth,
        parenDepth,
        bracketDepth: tracker.bracketDepth,
        templateDepth,
        ternaryDepth: tracker.ternaryScopes.length,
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

export function onOpenParenAsync(tracker: AsyncBodyTracker, pushesNonAsyncParam = false): void {
    const kind: ParenAsyncKind =
        tracker.pendingAsyncMode === 'fn_only'
            ? 'fn'
            : tracker.pendingAsyncMode === 'arrow_or_fn'
              ? 'arrow_only'
              : 'none'
    tracker.parenIsAsync.push(kind)
    tracker.parenPushesNonAsyncParam.push(pushesNonAsyncParam)
    if (pushesNonAsyncParam) {
        tracker.scopeStack.push({
            async: false,
            kind: 'block',
            braceDepth: 0,
            parenDepth: 0,
            bracketDepth: 0,
            templateDepth: 0,
            ternaryDepth: 0,
        })
    }
    resetPendingAsyncFlags(tracker)
}

export function onCloseParenAsync(tracker: AsyncBodyTracker): void {
    tracker.lastParenAsync = tracker.parenIsAsync.pop() ?? 'none'
    if (tracker.parenPushesNonAsyncParam.pop() === true && tracker.scopeStack.length > 1) {
        if (tracker.scopeStack.at(-1)?.kind === 'block') tracker.scopeStack.pop()
    }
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
            templateDepth: 0,
            ternaryDepth: 0,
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
            templateDepth: 0,
            ternaryDepth: 0,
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
            templateDepth: 0,
            ternaryDepth: 0,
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
    nextStartsContinuation = false,
    templateDepth = 0
): void {
    if (tracker.pendingAsyncMode === 'fn_only') tracker.pendingAsyncSingleParam = false
    else resetPendingAsyncFlags(tracker)
    if (nextStartsContinuation || ASYNC_LINE_CONTINUATION_TOKENS.has(lastToken)) return
    while (tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind !== 'concise') break
        const sameScope =
            braceDepth <= top.braceDepth &&
            parenDepth <= top.parenDepth &&
            tracker.bracketDepth <= top.bracketDepth &&
            templateDepth <= top.templateDepth
        if (!sameScope) break
        tracker.scopeStack.pop()
    }
}

export function handleAsyncPunctuation(
    ch: string,
    prevToken: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth = 0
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
        if ((prevToken === 'async' || prevToken === '*') && tracker.pendingAsyncMode !== 'none') {
            tracker.pendingAsyncComputedDepths.push(tracker.bracketDepth)
        }
        tracker.bracketDepth++
        resetPendingAsyncFlags(tracker)
        return true
    }
    if (ch === ']') {
        if (tracker.bracketDepth > 0) tracker.bracketDepth--
        pruneConciseArrows(']', tracker, braceDepth, parenDepth, templateDepth)
        if (tracker.pendingAsyncComputedDepths.at(-1) === tracker.bracketDepth) {
            tracker.pendingAsyncComputedDepths.pop()
            tracker.pendingAsyncMode = 'fn_only'
            tracker.pendingAsyncSingleParam = false
        } else {
            resetPendingAsyncFlags(tracker)
        }
        return true
    }
    return false
}

const CONTROL_HEADER_KEYWORDS = /^(?:if|while|for|with|catch|switch)$/

function isNonAsyncObjMethodParen(state: ForOfStateLike, isCtrl: boolean): boolean {
    if (isCtrl || state.asyncTracker.pendingAsyncMode === 'fn_only') return false
    const topBrace = state.braceStack.at(-1)
    if (topBrace === undefined || topBrace.stmtInterior || topBrace.isClassBody || topBrace.inPropValue) {
        return false
    }
    return (
        state.parenKind.length === topBrace.parenDepth &&
        state.asyncTracker.bracketDepth === topBrace.bracketDepth &&
        state.templateBraces.length === topBrace.templateDepth
    )
}

function handleOpenParenPunctuation<T extends ForOfStateLike>(
    prevToken: string,
    state: T,
    isAtPendingClassTop: (state: T) => { isDecl: boolean; braceDepth: number; parenDepth: number; inExtends: boolean } | undefined
): string {
    const clsTop = isAtPendingClassTop(state)
    if (clsTop !== undefined && !clsTop.inExtends) state.pendingClasses.pop()
    const inStmtInterior = state.braceStack.at(-1)?.stmtInterior !== false
    const isFor = inStmtInterior && (prevToken === 'for' || (state.awaitingForParen && prevToken === 'await'))
    const isSwitch = inStmtInterior && prevToken === 'switch'
    const isCtrl = isFor || (inStmtInterior && CONTROL_HEADER_KEYWORDS.test(prevToken))
    const isFnDecl = !isCtrl && state.pendingFnDecl
    const isFnExpr = !isCtrl && state.pendingFnExpr
    const isNonAsyncFnParam = (isFnDecl || isFnExpr) && state.asyncTracker.pendingAsyncMode !== 'fn_only'
    const pushesNonAsyncParam = isNonAsyncFnParam || isNonAsyncObjMethodParen(state, isCtrl)
    onOpenParenAsync(state.asyncTracker, pushesNonAsyncParam)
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

export function handleParenOrBracePunctuation<T extends ForOfStateLike>(
    ch: string,
    prevToken: string,
    state: T,
    popBraceAndCheckBlock: (state: T) => boolean,
    isAtPendingClassTop: (state: T) => { isDecl: boolean; braceDepth: number; parenDepth: number; inExtends: boolean } | undefined
): string | null {
    if (ch === '(') return handleOpenParenPunctuation(prevToken, state, isAtPendingClassTop)
    if (ch === ')') {
        const kind = state.parenKind.pop()
        state.parenBraceDepth.pop()
        const isFnDecl = state.parenFnDecl.pop() === true
        state.lastParenWasFnExpr = state.parenFnExpr.pop() === true
        state.pendingSwitchOpen = state.parenIsSwitch.pop() === true
        state.pendingLabel = false
        pruneConciseArrows(
            ch,
            state.asyncTracker,
            state.braceStack.length,
            state.parenKind.length,
            state.templateBraces.length
        )
        onCloseParenAsync(state.asyncTracker)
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
        const closesAsBlock = popBraceAndCheckBlock(state)
        pruneConciseArrows(
            ch,
            state.asyncTracker,
            state.braceStack.length,
            state.parenKind.length,
            state.templateBraces.length
        )
        return closesAsBlock ? '}block' : '}expr'
    }
    return null
}
