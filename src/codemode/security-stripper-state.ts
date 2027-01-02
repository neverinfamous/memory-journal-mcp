/**
 * Delimiter, contextual keyword, ASI, and wrapper-balance state tracking for
 * `security-stripper.ts`, `auto-return.ts`, and `code-healer-rewrites.ts`.
 * [BOUNDARY] Worker-thread safe (zero npm imports).
 * [INVARIANT] Regex-vs-division and ASI state transitions must remain accurate so comments, strings, and regexes cannot mis-lex and bypass stripping.
 */

import {
    flushPendingArrowOnNonBrace, handleAsyncPunctuation, handleParenOrBracePunctuation,
    isInAsyncBody, isValidForOfLhsBeforeOf, onArrowAsync, onCloseBraceAsync, onIdentifierAsync,
    onLineTerminatorAsync, onOpenBraceAsync, onTernaryColonAsync, onTernaryQuestionAsync,
    pruneConciseArrows, resetPendingAsyncFlags,
} from './security-stripper-async.js'
import { ASYNC_LINE_CONTINUATION_TOKENS } from './security-stripper-continuation.js'
import {
    type BraceFrame, type DelimiterState, type DepthTuple, type ParenKind,
    type PendingClassFrame, captureDepthTuple, createDelimiterState, matchesDepthTuple,
} from './security-stripper-types.js'

export {
    type BraceFrame, type DelimiterState, type DepthTuple, type ParenKind,
    type PendingClassFrame, createDelimiterState,
}

// Local bindings avoid repeated ESM namespace export-getter lookups in hot-loop token tracking.
const flushArrowAsync = flushPendingArrowOnNonBrace
const handleAsyncPunct = handleAsyncPunctuation
const handleParenOrBrace = handleParenOrBracePunctuation
const isAsyncBody = isInAsyncBody
const isForOfLhs = isValidForOfLhsBeforeOf
const onArrow = onArrowAsync
const onCloseBrace = onCloseBraceAsync
const onIdentAsync = onIdentifierAsync
const onLineTermAsync = onLineTerminatorAsync
const onOpenBrace = onOpenBraceAsync
const onTernaryColon = onTernaryColonAsync
const onTernaryQ = onTernaryQuestionAsync
const pruneArrows = pruneConciseArrows
const resetAsyncFlags = resetPendingAsyncFlags
const asyncContinuationTokens = ASYNC_LINE_CONTINUATION_TOKENS
const captureDepth = captureDepthTuple
const matchesDepth = matchesDepthTuple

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
    if (
        state.varLetDecl !== null &&
        (state.canAsiRegex ||
            (matchesDepth(state.varLetDecl, state) &&
                !nextStartsContinuation &&
                !asyncContinuationTokens.has(lastToken)))
    ) {
        state.varLetDecl = null
    }
    const { asyncTracker, braceStack, parenKind, templateBraces } = state
    onLineTermAsync(lastToken, asyncTracker, braceStack.length, parenKind.length, nextStartsContinuation, templateBraces.length)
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
        return state === undefined || isAsyncBody(state.asyncTracker)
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
    return matchesDepth(top, state) ? top : undefined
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
        state.varLetDecl = captureDepth(state)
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
        onArrow(prevToken, state.asyncTracker)
    } else {
        flushArrowNonBrace(state)
        resetAsyncFlags(state.asyncTracker)
    }
    state.lastToken = emittedOp
    return emittedOp
}

function flushArrowNonBrace(state: DelimiterState): void {
    if (state.asyncTracker.pendingArrowBodyAsync === null) return
    flushArrowAsync(
        state.asyncTracker,
        state.braceStack.length,
        state.parenKind.length,
        state.templateBraces.length
    )
}

function updateIdentifierKeywordState(word: string, prevToken: string, stmtStart: boolean, clsTop: DelimiterState['pendingClasses'][number] | undefined, state: DelimiterState): void {
    if (word === 'case' && state.braceStack.at(-1)?.stmtInterior === true) {
        state.caseStack.push({
            braceDepth: state.braceStack.length,
            parenDepth: state.parenKind.length,
            ternaryDepth: 0,
        })
    }
    if (word === 'async') {
        state.pendingAsyncStmt = prevToken !== 'function' && stmtStart
        if (prevToken !== 'function') {
            state.pendingFnDecl = false
            state.pendingFnExpr = false
        }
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
            state.pendingClasses.push({ isDecl: stmtStart, ...captureDepth(state), inExtends: false })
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

/**
 * [INVARIANT] Callers must thread the returned synthetic token back as `prevToken`, never the raw lexeme
 * (`trackIdentifierToken` returns `'$prop'` or `word`; `'++pre'`, `'--pre'`, `':label'`, `')ctrl'`, `')decl'`, `'}block'`, `'}expr'`, `'.#'`, `'function'` come from `trackPunctuationToken`/state helpers).
 */
export function trackIdentifierToken(word: string, prevToken: string, state: DelimiterState): string {
    const prevPrev = state.prevPrevToken
    state.prevPrevToken = prevToken
    flushArrowNonBrace(state)
    if (prevToken === '.' || prevToken === '?.' || prevToken === '.#') {
        resetNonMemberPendingFlags(state)
        resetAsyncFlags(state.asyncTracker)
        state.pendingAsiStmtKeyword = null
        state.identAfterAsiKeyword = false
        state.canAsiRegex = false
        state.ofIsForOf = false
        state.lastToken = '$prop'
        return '$prop'
    }
    onIdentAsync(word, prevToken, state.asyncTracker)
    state.pendingSwitchOpen = false
    state.lastParenWasFnExpr = false
    const stmtStart = isStatementContext(prevToken, state)
    const clsTop = isAtPendingClassTop(state)
    const inSwitchBody = state.braceStack.at(-1)?.isSwitchBody === true
    state.ofIsForOf =
        word === 'of' &&
        state.parenKind.at(-1) === 'for' &&
        state.braceStack.length === state.parenBraceDepth.at(-1) &&
        isForOfLhs(prevToken, prevPrev)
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
    const popsAsyncBody = onOpenBrace(
        prevToken,
        isClassBody,
        isStaticBlock,
        isMethodOrFnExprBody,
        state.asyncTracker
    )

    state.braceStack.push({
        stmtInterior,
        closesAsBlock,
        isClassBody,
        isSwitchBody,
        popsAsyncBody,
        inPropValue: false,
        parenDepth: state.parenKind.length,
        bracketDepth: state.asyncTracker.bracketDepth,
        templateDepth: state.templateBraces.length,
    })
    resetNonMemberPendingFlags(state)
    return '{'
}

function handleColonOrSemicolon(ch: string, state: DelimiterState): string {
    state.pendingSwitchOpen = false
    state.lastParenWasFnExpr = false
    if (ch === ':') {
        const caseTop = state.caseStack.at(-1)
        const atCaseTop =
            caseTop?.braceDepth === state.braceStack.length &&
            state.parenKind.length === caseTop.parenDepth
        if (atCaseTop && caseTop.ternaryDepth > 0) {
            caseTop.ternaryDepth--
            state.pendingLabel = false
            return ':'
        }
        const isLabelOrCase = state.pendingLabel || atCaseTop
        state.pendingLabel = false
        if (atCaseTop) state.caseStack.pop()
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
        onTernaryQ(state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        const caseTop = state.caseStack.at(-1)
        if (caseTop?.braceDepth === state.braceStack.length && state.parenKind.length === caseTop.parenDepth) {
            caseTop.ternaryDepth++
            resetNonMemberPendingFlags(state)
            return ch
        }
        return null
    }
    if (ch === ':') {
        const colonTok = handleColonOrSemicolon(ch, state)
        if (colonTok === ':') onTernaryColon(state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        else pruneArrows(';', state.asyncTracker, state.braceStack.length, state.parenKind.length, tLen)
        return colonTok
    }
    if (ch === ';') handleColonOrSemicolon(ch, state)
    return null
}

function closeBraceForPunct(state: DelimiterState): boolean {
    const popped = state.braceStack.pop()
    while ((state.caseStack.at(-1)?.braceDepth ?? -1) > state.braceStack.length) {
        state.caseStack.pop()
    }
    if ((state.varLetDecl?.braceDepth ?? -1) > state.braceStack.length) state.varLetDecl = null
    onCloseBrace(state.asyncTracker, popped?.popsAsyncBody === true, state.braceStack.length)
    return popped?.closesAsBlock === true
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
        resetAsyncFlags(state.asyncTracker)
        return '.#'
    }
    if (ch === '*' && prevToken === 'function' && (state.pendingFnDecl || state.pendingFnExpr)) {
        state.pendingLabel = false
        state.pendingSwitchOpen = false
        state.lastParenWasFnExpr = false
        return 'function'
    }
    if (ch === '{') return handleOpenBrace(prevToken, state)
    if (ch === '(' || ch === ')' || ch === '}') {
        const pb = handleParenOrBrace(
            ch,
            prevToken,
            state,
            closeBraceForPunct,
            isAtPendingClassTop
        )
        if (pb !== null) return pb
    }
    const bLen = state.braceStack.length
    const pLen = state.parenKind.length
    const tLen = state.templateBraces.length
    if (!handleAsyncPunct(ch, prevToken, state.asyncTracker, bLen, pLen, tLen)) {
        resetAsyncFlags(state.asyncTracker)
    }
    if (ch === ';' || ch === ',') pruneArrows(ch, state.asyncTracker, bLen, pLen, tLen)
    if (ch === ',' && matchesDepth(state.varLetDecl, state)) {
        state.pendingAsiStmtKeyword = 'var_let'
        state.identAfterAsiKeyword = false
    }
    if (ch === ';' && matchesDepth(state.varLetDecl, state)) state.varLetDecl = null
    if (ch === '=' || ch === ',') {
        const clsTop = isAtPendingClassTop(state)
        if (clsTop !== undefined && !clsTop.inExtends) state.pendingClasses.pop()
    }
    const cq = trackColonOrQuestionToken(ch, state)
    if (cq !== null) return cq
    resetNonMemberPendingFlags(state)
    return ch
}

function updateObjectPropValueState(tok: string, state: DelimiterState): void {
    const top = state.braceStack.at(-1)
    if (
        top === undefined ||
        top.stmtInterior ||
        top.isClassBody ||
        state.parenKind.length !== top.parenDepth ||
        state.asyncTracker.bracketDepth !== top.bracketDepth ||
        state.templateBraces.length !== top.templateDepth
    ) {
        return
    }
    if (tok === ':' || tok === '=' || tok === '...') top.inPropValue = true
    else if (tok === ',') top.inPropValue = false
}

export function trackPunctuationToken(ch: string, prevToken: string, state: DelimiterState): string {
    const tok = trackPunctuationTokenInner(ch, prevToken, state)
    updateObjectPropValueState(tok, state)
    state.lastToken = tok
    return tok
}
