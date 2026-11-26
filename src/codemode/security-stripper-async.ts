/**
 * Async-body lexical tracking for `security-stripper-state.ts`.
 * Distinguishes async functions/arrows (where `await` is an operator) from
 * non-async functions/arrows/methods/static-blocks (where `await` is a strict-mode identifier).
 * Worker-thread safe (zero npm imports).
 */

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

export interface ConciseArrowFrame {
    async: boolean
    braceDepth: number
    parenDepth: number
}

export interface AsyncBodyTracker {
    asyncBodyStack: boolean[]
    pendingAsyncFn: boolean
    pendingAsyncSingleParam: boolean
    parenIsAsync: boolean[]
    lastParenWasAsync: boolean
    pendingArrowBodyAsync: boolean | null
    conciseArrows: ConciseArrowFrame[]
}

export function createAsyncBodyTracker(): AsyncBodyTracker {
    return {
        asyncBodyStack: [true],
        pendingAsyncFn: false,
        pendingAsyncSingleParam: false,
        parenIsAsync: [],
        lastParenWasAsync: false,
        pendingArrowBodyAsync: null,
        conciseArrows: [],
    }
}

export function isInAsyncBody(tracker: AsyncBodyTracker): boolean {
    const concise = tracker.conciseArrows.at(-1)
    if (concise !== undefined) return concise.async
    return tracker.asyncBodyStack.at(-1) !== false
}

export function resetPendingAsyncFlags(tracker: AsyncBodyTracker): void {
    tracker.pendingAsyncFn = false
    tracker.pendingAsyncSingleParam = false
}

export function flushPendingArrowOnNonBrace(
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number
): void {
    if (tracker.pendingArrowBodyAsync === null) return
    tracker.conciseArrows.push({
        async: tracker.pendingArrowBodyAsync,
        braceDepth,
        parenDepth,
    })
    tracker.pendingArrowBodyAsync = null
}

export function onIdentifierAsync(word: string, prevToken: string, tracker: AsyncBodyTracker): void {
    if (word === 'async') {
        tracker.pendingAsyncFn = true
        tracker.pendingAsyncSingleParam = false
        return
    }
    if (word === 'function') {
        tracker.pendingAsyncFn = prevToken === 'async' && tracker.pendingAsyncFn
        tracker.pendingAsyncSingleParam = false
        return
    }
    if (prevToken === 'async' && tracker.pendingAsyncFn) {
        tracker.pendingAsyncSingleParam = true
        return
    }
    if (prevToken === 'function') {
        tracker.pendingAsyncSingleParam = false
        return
    }
    resetPendingAsyncFlags(tracker)
}

export function onOpenParenAsync(tracker: AsyncBodyTracker): void {
    tracker.parenIsAsync.push(tracker.pendingAsyncFn)
    resetPendingAsyncFlags(tracker)
}

export function onCloseParenAsync(tracker: AsyncBodyTracker): void {
    tracker.lastParenWasAsync = tracker.parenIsAsync.pop() === true
}

export function onArrowAsync(prevToken: string, tracker: AsyncBodyTracker): void {
    tracker.pendingArrowBodyAsync =
        prevToken === ')' ? tracker.lastParenWasAsync : tracker.pendingAsyncSingleParam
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
        tracker.asyncBodyStack.push(tracker.pendingArrowBodyAsync)
        tracker.pendingArrowBodyAsync = null
        return true
    }
    if (isClassBody || isStaticBlock) {
        tracker.asyncBodyStack.push(false)
        return true
    }
    if (isMethodOrFnExprBody || prevToken === ')decl') {
        tracker.asyncBodyStack.push(tracker.lastParenWasAsync)
        return true
    }
    return false
}

export function onCloseBraceAsync(tracker: AsyncBodyTracker, popsAsyncBody: boolean): void {
    if (popsAsyncBody) tracker.asyncBodyStack.pop()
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
    while (tracker.conciseArrows.length > 0) {
        const top = tracker.conciseArrows[tracker.conciseArrows.length - 1]
        if (top === undefined) break
        const sameScope = braceDepth <= top.braceDepth && parenDepth <= top.parenDepth
        const closedDelimiter =
            ((ch === ')' || ch === ']') && braceDepth <= top.braceDepth && parenDepth < top.parenDepth) ||
            (ch === '}' && braceDepth < top.braceDepth)
        const stmtOrListEnd = (ch === ';' || ch === ',') && sameScope
        if (!closedDelimiter && !stmtOrListEnd) break
        tracker.conciseArrows.pop()
    }
}
