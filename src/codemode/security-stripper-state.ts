/**
 * Delimiter, contextual keyword, ASI, and wrapper-balance state tracking for
 * `security-stripper.ts`, `auto-return.ts`, and `code-healer-rewrites.ts`.
 * Worker-thread safe (zero npm imports).
 */

import {
    type AsyncBodyTracker, createAsyncBodyTracker, flushPendingArrowOnNonBrace,
    handleAsyncPunctuation, handleParenOrBracePunctuation, isInAsyncBody,
    isValidForOfLhsBeforeOf, onArrowAsync, onCloseBraceAsync, onIdentifierAsync,
    onLineTerminatorAsync, onOpenBraceAsync, onTernaryColonAsync, onTernaryQuestionAsync,
    pruneConciseArrows, resetPendingAsyncFlags,
} from './security-stripper-async.js'

const REGEX_PRECEDING_KEYWORDS =
    /^(?:return|typeof|instanceof|in|void|delete|throw|new|case|yield|else|do|break|continue|debugger)$/
const STATEMENT_PRECEDING_TOKENS = new Set([
    '', ';', ':label', '{', '}block', ')ctrl', 'else', 'do', 'try', 'finally', 'export',
])
const BLOCK_PRECEDING_TOKENS = new Set([
    '', ';', ':label', '{', '}block', ')ctrl', ')decl', '=>', 'else', 'do', 'try', 'catch', 'finally',
])
const CLASS_EXTENDS_OBJ_PRECEDING = new Set(['extends', '=', '(', '[', ',', '?', ':', '&&', '||', '??'])
const CLASS_MEMBER_NAME_PRECEDING = new Set(['{', '}block', ';', 'static', 'async', 'get', 'set', '*'])

export { hasUnbalancedClosingDelimiter } from './security-stripper-delimiters.js'

export interface BraceFrame {
    stmtInterior: boolean
    closesAsBlock: boolean
    isClassBody: boolean
    isSwitchBody: boolean
    popsAsyncBody: boolean
}

export interface PendingClassFrame {
    isDecl: boolean
    braceDepth: number
    parenDepth: number
    inExtends: boolean
}

export type ParenKind = 'for' | 'ctrl' | 'decl' | 'expr'

export interface DelimiterState {
    templateBraces: number[]
    parenCtrl: boolean[]
    parenKind: ParenKind[]
    parenBraceDepth: number[]
    parenFnDecl: boolean[]
    parenFnExpr: boolean[]
    parenIsSwitch: boolean[]
    braceStack: BraceFrame[]
    pendingClasses: PendingClassFrame[]
    awaitingForParen: boolean
    pendingFnDecl: boolean
    pendingFnExpr: boolean
    lastParenWasFnExpr: boolean
    pendingAsyncStmt: boolean
    pendingSwitchOpen: boolean
    pendingLabel: boolean
    inCaseClause: boolean
    caseTernaryDepth: number
    caseBraceDepth: number
    caseParenDepth: number
    prevPrevToken: string
    lastToken: string
    ofIsForOf: boolean
    pendingAsiStmtKeyword: 'break' | 'continue' | 'var_let' | null
    identAfterAsiKeyword: boolean
    canAsiRegex: boolean
    asyncTracker: AsyncBodyTracker
}

export function createDelimiterState(): DelimiterState {
    return {
        templateBraces: [],
        parenCtrl: [],
        parenKind: [],
        parenBraceDepth: [],
        parenFnDecl: [],
        parenFnExpr: [],
        parenIsSwitch: [],
        braceStack: [],
        pendingClasses: [],
        awaitingForParen: false,
        pendingFnDecl: false,
        pendingFnExpr: false,
        lastParenWasFnExpr: false,
        pendingAsyncStmt: false,
        pendingSwitchOpen: false,
        pendingLabel: false,
        inCaseClause: false,
        caseTernaryDepth: 0,
        caseBraceDepth: 0,
        caseParenDepth: 0,
        prevPrevToken: '',
        lastToken: '',
        ofIsForOf: false,
        pendingAsiStmtKeyword: null,
        identAfterAsiKeyword: false,
        canAsiRegex: false,
        asyncTracker: createAsyncBodyTracker(),
    }
}

export function markLineTerminator(state: DelimiterState, lastToken = state.lastToken, nextStartsContinuation = false): void {
    if (
        state.pendingAsiStmtKeyword === 'break' ||
        state.pendingAsiStmtKeyword === 'continue' ||
        (state.pendingAsiStmtKeyword === 'var_let' && state.identAfterAsiKeyword)
    ) {
        state.canAsiRegex = true
    }
    state.pendingAsiStmtKeyword = null
    state.identAfterAsiKeyword = false
    state.pendingAsyncStmt = false
    const { asyncTracker, braceStack, parenKind, templateBraces } = state
    onLineTerminatorAsync(lastToken, asyncTracker, braceStack.length, parenKind.length, nextStartsContinuation, templateBraces.length)
}

export function canStartRegexLiteral(
    prev: string,
    inControlOrState: boolean | DelimiterState = false
): boolean {
    const state = typeof inControlOrState === 'object' ? inControlOrState : undefined
    if (state?.canAsiRegex === true) return true
    if (!prev || prev === '}block' || prev === ')ctrl' || prev === '=>' || prev === ':label' || prev === '...') return true
    if (prev === 'of') {
        return state !== undefined ? state.parenKind.at(-1) === 'for' && state.ofIsForOf : inControlOrState === true
    }
    if (prev === 'await') {
        return state === undefined || isInAsyncBody(state.asyncTracker)
    }
    if (/^(?:[([{:;,=!?&|+\-~*%^<>]|\?\?|\*\*|&&|\|\|)$/.test(prev)) return true
    return REGEX_PRECEDING_KEYWORDS.test(prev)
}

function isStatementContext(prevToken: string, state: DelimiterState): boolean {
    if (state.braceStack.at(-1)?.stmtInterior === false) return false
    return STATEMENT_PRECEDING_TOKENS.has(prevToken)
}

function isAtPendingClassTop(state: DelimiterState): PendingClassFrame | undefined {
    const top = state.pendingClasses.at(-1)
    if (top === undefined) return undefined
    return state.braceStack.length === top.braceDepth && state.parenKind.length === top.parenDepth
        ? top
        : undefined
}

function updateAsiTrackingOnIdentifier(word: string, stmtStart: boolean, state: DelimiterState): void {
    state.canAsiRegex = false
    if (stmtStart && (word === 'break' || word === 'continue')) {
        state.pendingAsiStmtKeyword = word
        state.identAfterAsiKeyword = false
        return
    }
    if (stmtStart && (word === 'let' || word === 'var')) {
        state.pendingAsiStmtKeyword = 'var_let'
        state.identAfterAsiKeyword = false
        return
    }
    if (state.pendingAsiStmtKeyword !== null && !state.identAfterAsiKeyword) {
        state.identAfterAsiKeyword = true
        return
    }
    state.pendingAsiStmtKeyword = null
    state.identAfterAsiKeyword = false
}

function resetNonMemberPendingFlags(state: DelimiterState): void {
    state.awaitingForParen = false
    state.pendingFnDecl = false
    state.pendingFnExpr = false
    state.pendingAsyncStmt = false
    state.pendingSwitchOpen = false
    state.pendingLabel = false
    state.lastParenWasFnExpr = false
}

/** Updates delimiter/ASI state across two-character operators (`++`, `--`, `=>`, `??`, `?.`). */
export function trackTwoCharOperatorToken(
    op: string,
    prevToken: string,
    state: DelimiterState
): string {
    const emittedOp =
        (op === '++' || op === '--') && canStartRegexLiteral(prevToken, state) ? `${op}pre` : op
    state.prevPrevToken = prevToken
    state.canAsiRegex = false
    state.ofIsForOf = false
    state.pendingAsiStmtKeyword = null
    state.identAfterAsiKeyword = false
    resetNonMemberPendingFlags(state)
    if (op === '=>') {
        onArrowAsync(prevToken, state.asyncTracker)
    } else {
        flushArrowNonBrace(state)
        resetPendingAsyncFlags(state.asyncTracker)
    }
    state.lastToken = emittedOp
    return emittedOp
}

function flushArrowNonBrace(state: DelimiterState): void {
    flushPendingArrowOnNonBrace(
        state.asyncTracker,
        state.braceStack.length,
        state.parenKind.length,
        state.templateBraces.length
    )
}

function updateIdentifierKeywordState(word: string, prevToken: string, stmtStart: boolean, clsTop: DelimiterState['pendingClasses'][number] | undefined, state: DelimiterState): void {
    if (word === 'case' && state.braceStack.at(-1)?.stmtInterior === true) {
        state.inCaseClause = true
        state.caseTernaryDepth = 0
        state.caseBraceDepth = state.braceStack.length
        state.caseParenDepth = state.parenKind.length
    }
    if (word === 'async') {
        state.pendingAsyncStmt = stmtStart
        state.pendingFnDecl = false
        state.pendingFnExpr = false
        return
    }
    if (word === 'function') {
        const isDeclFn = stmtStart || (prevToken === 'async' && state.pendingAsyncStmt)
        state.pendingFnDecl = isDeclFn
        state.pendingFnExpr = !isDeclFn
        state.pendingAsyncStmt = false
        return
    }
    if (word === 'class') {
        const inClassMemberSlot =
            state.braceStack.at(-1)?.isClassBody === true &&
            CLASS_MEMBER_NAME_PRECEDING.has(prevToken)
        if (!inClassMemberSlot) {
            state.pendingClasses.push({
                isDecl: stmtStart,
                braceDepth: state.braceStack.length,
                parenDepth: state.parenKind.length,
                inExtends: false,
            })
        }
        state.pendingFnDecl = false
        state.pendingFnExpr = false
        state.pendingAsyncStmt = false
        return
    }
    if (prevToken !== 'function') {
        state.pendingFnDecl = false
        state.pendingFnExpr = false
    }
    state.pendingAsyncStmt = false
    if (word === 'extends' && clsTop !== undefined) clsTop.inExtends = true
    else if ((word === 'catch' || word === 'finally' || word === 'try' || word === 'else') && clsTop !== undefined) {
        state.pendingClasses.pop()
    }
}

export function trackIdentifierToken(word: string, prevToken: string, state: DelimiterState): string {
    const prevPrev = state.prevPrevToken
    state.prevPrevToken = prevToken
    flushArrowNonBrace(state)
    if (prevToken === '.' || prevToken === '?.' || prevToken === '.#') {
        resetNonMemberPendingFlags(state)
        resetPendingAsyncFlags(state.asyncTracker)
        state.pendingAsiStmtKeyword = null
        state.identAfterAsiKeyword = false
        state.canAsiRegex = false
        state.ofIsForOf = false
        state.lastToken = '$prop'
        return '$prop'
    }
    onIdentifierAsync(word, prevToken, state.asyncTracker)
    state.pendingSwitchOpen = false
    state.lastParenWasFnExpr = false
    const stmtStart = isStatementContext(prevToken, state)
    const clsTop = isAtPendingClassTop(state)
    const inSwitchBody = state.braceStack.at(-1)?.isSwitchBody === true
    state.ofIsForOf =
        word === 'of' &&
        state.parenKind.at(-1) === 'for' &&
        state.braceStack.length === state.parenBraceDepth.at(-1) &&
        isValidForOfLhsBeforeOf(prevToken, prevPrev)
    state.awaitingForParen = prevToken === 'for' && word === 'await'
    state.pendingLabel =
        word === 'default'
            ? inSwitchBody
            : stmtStart && word !== 'else' && word !== 'do' && word !== 'try' && word !== 'finally'
    updateAsiTrackingOnIdentifier(word, stmtStart, state)
    updateIdentifierKeywordState(word, prevToken, stmtStart, clsTop, state)
    state.lastToken = word
    return word
}

function handleOpenBrace(prevToken: string, state: DelimiterState): string {
    if (state.templateBraces.length > 0) {
        const topIdx = state.templateBraces.length - 1
        state.templateBraces[topIdx] = (state.templateBraces[topIdx] ?? 0) + 1
    }
    const parentFrame = state.braceStack.at(-1)
    const clsTop = isAtPendingClassTop(state)
    const isExtendsObjLiteral = clsTop !== undefined && clsTop.inExtends && CLASS_EXTENDS_OBJ_PRECEDING.has(prevToken)
    const isClassBody = clsTop !== undefined && !isExtendsObjLiteral
    if (isClassBody) state.pendingClasses.pop()

    const isSwitchBody = prevToken === ')ctrl' && state.pendingSwitchOpen
    const isStaticBlock = prevToken === 'static' && parentFrame?.isClassBody === true
    const isMethodOrFnExprBody =
        !isClassBody &&
        prevToken === ')' &&
        (state.lastParenWasFnExpr || parentFrame?.stmtInterior === false)
    const isAsiStmtBlockAfterParen =
        !isClassBody && !isStaticBlock && !isMethodOrFnExprBody && prevToken === ')'
    const isNestedStmtBlock = prevToken === '{' && parentFrame?.stmtInterior === true
    const isStdBlock =
        isAsiStmtBlockAfterParen ||
        (BLOCK_PRECEDING_TOKENS.has(prevToken) && (prevToken !== '{' || isNestedStmtBlock))
    const stmtInterior = isClassBody ? false : isStaticBlock || isMethodOrFnExprBody || isStdBlock
    const closesAsBlock = isClassBody
        ? clsTop.isDecl
        : isMethodOrFnExprBody
          ? parentFrame?.isClassBody === true && !state.lastParenWasFnExpr
          : isStaticBlock || isStdBlock
    const popsAsyncBody = onOpenBraceAsync(
        prevToken,
        isClassBody,
        isStaticBlock,
        isMethodOrFnExprBody,
        state.asyncTracker
    )

    state.braceStack.push({ stmtInterior, closesAsBlock, isClassBody, isSwitchBody, popsAsyncBody })
    resetNonMemberPendingFlags(state)
    return '{'
}

function handleColonOrSemicolon(ch: string, state: DelimiterState): string {
    state.pendingSwitchOpen = false
    state.lastParenWasFnExpr = false
    if (ch === ':') {
        const atCaseTop =
            state.inCaseClause &&
            state.braceStack.length === state.caseBraceDepth &&
            state.parenKind.length === state.caseParenDepth
        if (atCaseTop && state.caseTernaryDepth > 0) {
            state.caseTernaryDepth--
            state.pendingLabel = false
            return ':'
        }
        const isLabelOrCase = state.pendingLabel || atCaseTop
        state.pendingLabel = false
        if (atCaseTop) {
            state.inCaseClause = false
            state.caseTernaryDepth = 0
        }
        state.awaitingForParen = false
        state.pendingFnDecl = false
        state.pendingFnExpr = false
        state.pendingAsyncStmt = false
        if (isAtPendingClassTop(state) !== undefined) state.pendingClasses.pop()
        return isLabelOrCase ? ':label' : ':'
    }
    if (state.parenKind.at(-1) === 'for' && state.braceStack.length === state.parenBraceDepth.at(-1)) {
        state.parenKind[state.parenKind.length - 1] = 'ctrl'
    }
    if (isAtPendingClassTop(state) !== undefined) state.pendingClasses.pop()
    return ';'
}

function trackColonOrQuestionToken(ch: string, state: DelimiterState): string | null {
    const tLen = state.templateBraces.length
    if (ch === '?') {
        onTernaryQuestionAsync(state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        if (state.inCaseClause && state.braceStack.length === state.caseBraceDepth && state.parenKind.length === state.caseParenDepth) {
            state.caseTernaryDepth++
            resetNonMemberPendingFlags(state)
            return ch
        }
        return null
    }
    if (ch === ':') {
        const colonTok = handleColonOrSemicolon(ch, state)
        if (colonTok === ':') onTernaryColonAsync(state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        else pruneConciseArrows(';', state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        return colonTok
    }
    if (ch === ';') handleColonOrSemicolon(ch, state)
    return null
}

function trackPunctuationTokenInner(ch: string, prevToken: string, state: DelimiterState): string {
    state.prevPrevToken = prevToken
    state.canAsiRegex = false
    state.ofIsForOf = false
    state.pendingAsiStmtKeyword = null
    state.identAfterAsiKeyword = false
    if (ch !== '{') flushArrowNonBrace(state)
    if (ch === '#' && (prevToken === '.' || prevToken === '?.')) {
        resetNonMemberPendingFlags(state)
        resetPendingAsyncFlags(state.asyncTracker)
        return '.#'
    }
    if (ch === '*' && prevToken === 'function' && (state.pendingFnDecl || state.pendingFnExpr)) {
        state.pendingLabel = false
        state.pendingSwitchOpen = false
        state.lastParenWasFnExpr = false
        return 'function'
    }
    if (ch === '{') return handleOpenBrace(prevToken, state)
    const pb = handleParenOrBracePunctuation(
        ch,
        prevToken,
        state,
        () => {
            const popped = state.braceStack.pop()
            onCloseBraceAsync(state.asyncTracker, popped?.popsAsyncBody === true, state.braceStack.length)
            return popped?.closesAsBlock === true
        },
        () => isAtPendingClassTop(state)
    )
    if (pb !== null) return pb
    const bLen = state.braceStack.length
    const pLen = state.parenKind.length
    const tLen = state.templateBraces.length
    if (!handleAsyncPunctuation(ch, prevToken, state.asyncTracker, bLen, pLen, tLen)) {
        resetPendingAsyncFlags(state.asyncTracker)
    }
    if (ch === ';' || ch === ',') pruneConciseArrows(ch, state.asyncTracker, bLen, pLen, tLen)
    if (ch === '=' || ch === ',') {
        const clsTop = isAtPendingClassTop(state)
        if (clsTop !== undefined && !clsTop.inExtends) state.pendingClasses.pop()
    }
    const cq = trackColonOrQuestionToken(ch, state)
    if (cq !== null) return cq
    resetNonMemberPendingFlags(state)
    return ch
}

export function trackPunctuationToken(ch: string, prevToken: string, state: DelimiterState): string {
    const tok = trackPunctuationTokenInner(ch, prevToken, state)
    state.lastToken = tok
    return tok
}
