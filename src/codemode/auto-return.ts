/**
 * memory-journal-mcp — Code Mode Auto-Return Transform
 *
 * [INTENT] Transforms user code so the last expression statement is implicitly
 * returned from the async IIFE wrapper.  Mimics Node REPL / Chrome
 * DevTools semantics where bare expressions surface their value.
 *
 * [INVARIANT] The transform is intentionally heuristic (string-based, not AST)
 * because the code runs in a sandboxed `vm.Script` that already
 * handles syntax errors.  Edge-case misfires are safe — they either
 * produce a benign `return` of the last expression or leave the code
 * unchanged (returning `undefined`, the previous behavior).
 *
 * [BOUNDARY] Worker-thread safe (imports only ./security-stripper.js; bundled into dist/worker-script.js).
 */

import {
    isJsLineTerminator,
    findNextJsLineTerminator,
    skipRegexLiteralBody,
    canStartRegexLiteral,
    createContinuationMemo,
    markLineTerminator,
    memoizedNextTokenContinuesExpression,
    onQuotedLiteralAsync,
    pruneConciseArrows,
    resetPendingAsyncFlags,
    flushPendingArrowOnNonBrace,
    scanIdentifierWord,
    scanJsNumericLiteral,
    trackIdentifierToken,
    trackPunctuationToken,
    trackTwoCharOperatorToken,
    createDelimiterState,
    skipLineOrBlockComment,
} from './security-stripper.js'

// Hot-loop local bindings avoid ESM live export namespace lookup overhead on character scans
const _isJsLineTerminator = isJsLineTerminator
const _findNextJsLineTerminator = findNextJsLineTerminator
const _skipRegexLiteralBody = skipRegexLiteralBody
const _canStartRegexLiteral = canStartRegexLiteral
const _markLineTerminator = markLineTerminator
const _memoNextContinues = memoizedNextTokenContinuesExpression
const _onQuotedLiteralAsync = onQuotedLiteralAsync
const _pruneConciseArrows = pruneConciseArrows
const _resetPendingAsyncFlags = resetPendingAsyncFlags
const _flushPendingArrowOnNonBrace = flushPendingArrowOnNonBrace
const _scanIdentifierWord = scanIdentifierWord
const _scanJsNumericLiteral = scanJsNumericLiteral
const _trackIdentifierToken = trackIdentifierToken
const _trackPunctuationToken = trackPunctuationToken
const _trackTwoCharOperatorToken = trackTwoCharOperatorToken
const _createDelimiterState = createDelimiterState
const _skipLineOrBlockComment = skipLineOrBlockComment

function isAsciiDigit(code: number): boolean {
    return code >= 0x30 && code <= 0x39
}

function isAsciiIdentChar(code: number): boolean {
    return (
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        code === 0x5f ||
        code === 0x24
    )
}

function isBoundaryWsChar(code: number, ch: string): boolean {
    return code === 0x20 || code === 0x09 || code === 0x0b || code === 0x0c || (code > 0x7f && /\s/.test(ch))
}

// Statements that must NOT be prefixed with `return`
const NON_RETURNABLE =
    /^\s*(?:return\b|throw\b|const\b|let\b|var\b|if\b|else\b|for\b|while\b|do\b|switch\b|try\b|catch\b|finally\b|class\b|async[ \t]+function\b|function\b|\/\/|\/\*|\{|\}|[A-Za-z_$][A-Za-z0-9_$]*[ \t]*:)/
const CONTINUATION_START =
    /^(?:\.(?!\.\.)|\?\.|&&|\|\||\?\?|[?:,*%<>]|==|!=|&|\||\^|(?:in|instanceof)(?![A-Za-z0-9_$]))/
const CONTINUATION_PREV_TOKENS = new Set([
    '=', ',', '.', '?.', '=>', '?', ':', '+', '-', '*', '/', '%', '**', '!', '~',
    '+=', '-=', '*=', '/=', '%=', '??=', '&&=', '||=', '&&', '||', '??',
    '&', '|', '^', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>',
    'in', 'instanceof', 'return', 'await', 'throw', 'typeof', 'void', 'delete', 'new', 'case', 'extends', 'of', '++pre', '--pre',
])
const STMT_START_PREV_TOKENS = new Set([
    '', ';', ':label', '{', '}block', ')ctrl', 'else', 'do', 'try', 'finally', 'export', 'break', 'continue', 'debugger',
])

function scanStringStep(
    trimmed: string,
    i: number,
    inString: string,
    isEscaped: boolean,
    state: ReturnType<typeof createDelimiterState>
): { inString: string | null; isEscaped: boolean; next: number; prevToken?: string } {
    const ch = trimmed[i] ?? ''
    if (ch === '\\') return { inString, isEscaped: !isEscaped, next: i + 1 }
    if (inString === '`' && !isEscaped && ch === '$' && trimmed[i + 1] === '{') {
        state.templateBraces.push(0)
        return { inString: null, isEscaped: false, next: i + 2, prevToken: '(' }
    }
    if (ch === inString && !isEscaped) {
        return { inString: null, isEscaped: false, next: i + 1, prevToken: inString }
    }
    return { inString, isEscaped: false, next: i + 1 }
}

function isTwoCharBoundaryOperator(trimmed: string, i: number, ch: string): boolean {
    const next = trimmed[i + 1] ?? ''
    return (
        (ch === '+' && next === '+') ||
        (ch === '-' && next === '-') ||
        (ch === '=' && next === '>') ||
        (ch === '?' && next === '?') ||
        (ch === '?' && next === '.' && !isAsciiDigit(trimmed.charCodeAt(i + 2)))
    )
}

function isBoundaryIdentStart(trimmed: string, i: number, ch: string): boolean {
    const code = trimmed.charCodeAt(i)
    if (isAsciiIdentChar(code) || (ch === '\\' && trimmed[i + 1] === 'u')) return true
    if (code <= 0x7f) return false
    const cp = trimmed.codePointAt(i) ?? 0
    return cp > 0x7f && /[\p{ID_Start}\p{ID_Continue}$_]/u.test(String.fromCodePoint(cp))
}

interface BoundaryScanState {
    inString: string | null
    isEscaped: boolean
    lastBoundary: number
    depth: number
    prevToken: string
    lineOnlyWsOrComments: boolean
    strCursorFor: string | null
    strBs: number
    strEndQ: number
    strInterp: number
    readonly contMemo: ReturnType<typeof createContinuationMemo>
    readonly delim: ReturnType<typeof createDelimiterState>
}

function stepBoundaryPunctuationOrWs(
    trimmed: string,
    i: number,
    ch: string,
    s: BoundaryScanState
): void {
    const closingInterp =
        ch === '}' && s.delim.templateBraces.length > 0 && s.delim.templateBraces.at(-1) === 0
    if (closingInterp) {
        s.delim.templateBraces.pop()
        _pruneConciseArrows(
            '}tpl',
            s.delim.asyncTracker,
            s.delim.braceStack.length,
            s.delim.parenKind.length,
            s.delim.templateBraces.length
        )
        _resetPendingAsyncFlags(s.delim.asyncTracker)
        s.inString = '`'
        s.isEscaped = false
        s.lineOnlyWsOrComments = false
        return
    }
    if (ch === '{' || ch === '[' || ch === '(') s.depth++
    else if (ch === '}' || ch === ']' || ch === ')') s.depth--
    if (s.depth === 0 && s.delim.templateBraces.length === 0) {
        const allowCallOrIndex = !STMT_START_PREV_TOKENS.has(s.prevToken) && !s.delim.canAsiRegex
        if (
            ch === ';' ||
            (_isJsLineTerminator(ch) &&
                !CONTINUATION_PREV_TOKENS.has(s.prevToken) &&
                !_memoNextContinues(s.contMemo, trimmed, i + 1, allowCallOrIndex))
        ) {
            s.lastBoundary = i
        }
    }
    if (_isJsLineTerminator(ch)) {
        s.lineOnlyWsOrComments = true
        _markLineTerminator(s.delim, undefined, _memoNextContinues(s.contMemo, trimmed, i + 1))
    } else if (!isBoundaryWsChar(trimmed.charCodeAt(i), ch)) {
        s.prevToken = _trackPunctuationToken(ch, s.prevToken, s.delim)
        s.lineOnlyWsOrComments = false
    }
}

function stepBoundaryCodeChar(trimmed: string, i: number, ch: string, s: BoundaryScanState): number {
    if (ch === "'" || ch === '"' || ch === '`') {
        _flushPendingArrowOnNonBrace(
            s.delim.asyncTracker,
            s.delim.braceStack.length,
            s.delim.parenKind.length,
            s.delim.templateBraces.length
        )
        if (ch === "'" || ch === '"') _onQuotedLiteralAsync(s.prevToken, s.delim.asyncTracker)
        else _resetPendingAsyncFlags(s.delim.asyncTracker)
        s.inString = ch
        s.lineOnlyWsOrComments = false
        return i
    }
    if (ch === '/' && trimmed[i + 1] !== '/' && trimmed[i + 1] !== '*' && _canStartRegexLiteral(s.prevToken, s.delim)) {
        _flushPendingArrowOnNonBrace(
            s.delim.asyncTracker,
            s.delim.braceStack.length,
            s.delim.parenKind.length,
            s.delim.templateBraces.length
        )
        s.prevToken = '/'
        s.delim.canAsiRegex = false
        s.lineOnlyWsOrComments = false
        return _skipRegexLiteralBody(trimmed, i + 1) - 1
    }
    if (ch === '.' && trimmed[i + 1] === '.' && trimmed[i + 2] === '.') {
        s.prevToken = _trackPunctuationToken('...', s.prevToken, s.delim)
        s.lineOnlyWsOrComments = false
        return i + 2
    }
    if (isTwoCharBoundaryOperator(trimmed, i, ch)) {
        s.prevToken = _trackTwoCharOperatorToken(ch + (trimmed[i + 1] ?? ''), s.prevToken, s.delim)
        s.lineOnlyWsOrComments = false
        return i + 1
    }
    const chCode = trimmed.charCodeAt(i)
    if (isAsciiDigit(chCode) || chCode === 0x2e) {
        const num = _scanJsNumericLiteral(trimmed, i)
        if (num !== null) {
            s.prevToken = _trackIdentifierToken(num.word, s.prevToken, s.delim)
            s.lineOnlyWsOrComments = false
            return num.next - 1
        }
    }
    if (isBoundaryIdentStart(trimmed, i, ch)) {
        const ident = _scanIdentifierWord(trimmed, i)
        s.prevToken = _trackIdentifierToken(ident.word, s.prevToken, s.delim)
        s.lineOnlyWsOrComments = false
        return ident.next - 1
    }
    stepBoundaryPunctuationOrWs(trimmed, i, ch, s)
    return i
}

function findNextStringSpecialCached(trimmed: string, i: number, inString: string, s: BoundaryScanState): number {
    if (s.strCursorFor !== inString) {
        s.strCursorFor = inString
        s.strBs = trimmed.indexOf('\\', i)
        s.strEndQ = trimmed.indexOf(inString, i)
        s.strInterp = inString === '`' ? trimmed.indexOf('${', i) : -1
    } else {
        if (s.strBs !== -1 && s.strBs < i) s.strBs = trimmed.indexOf('\\', i)
        if (s.strEndQ !== -1 && s.strEndQ < i) s.strEndQ = trimmed.indexOf(inString, i)
        if (inString === '`' && s.strInterp !== -1 && s.strInterp < i) s.strInterp = trimmed.indexOf('${', i)
    }
    let min = s.strBs === -1 ? s.strEndQ : s.strEndQ === -1 ? s.strBs : s.strBs < s.strEndQ ? s.strBs : s.strEndQ
    if (inString === '`' && s.strInterp !== -1 && (min === -1 || s.strInterp < min)) min = s.strInterp
    return min
}

function findLastStatementBoundary(trimmed: string): number {
    const s: BoundaryScanState = {
        inString: null,
        isEscaped: false,
        lastBoundary: -1,
        depth: 0,
        prevToken: '',
        lineOnlyWsOrComments: true,
        strCursorFor: null,
        strBs: -1,
        strEndQ: -1,
        strInterp: -1,
        contMemo: createContinuationMemo(),
        delim: _createDelimiterState(),
    }

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i] ?? ''
        if (s.inString !== null) {
            if (!s.isEscaped) {
                const jump = findNextStringSpecialCached(trimmed, i, s.inString, s)
                if (jump === -1) break
                i = jump
            }
            const step = scanStringStep(trimmed, i, s.inString, s.isEscaped, s.delim)
            if (step.inString === null) s.strCursorFor = null
            s.inString = step.inString
            s.isEscaped = step.isEscaped
            if (step.prevToken !== undefined) {
                s.prevToken = step.prevToken
                s.delim.canAsiRegex = false
            }
            s.lineOnlyWsOrComments = false
            i = step.next - 1
            continue
        }
        const comment = _skipLineOrBlockComment(trimmed, i, s.lineOnlyWsOrComments)
        if (comment !== null) {
            if (comment.hasNewline === true) {
                const allowCallOrIndex = !STMT_START_PREV_TOKENS.has(s.prevToken) && !s.delim.canAsiRegex
                if (
                    comment.next < trimmed.length &&
                    s.depth === 0 &&
                    s.delim.templateBraces.length === 0 &&
                    !CONTINUATION_PREV_TOKENS.has(s.prevToken) &&
                    !_memoNextContinues(s.contMemo, trimmed, comment.next, allowCallOrIndex)
                ) {
                    s.lastBoundary = comment.next - 1
                }
                s.lineOnlyWsOrComments = true
                _markLineTerminator(s.delim, undefined, _memoNextContinues(s.contMemo, trimmed, comment.next))
            }
            if (comment.next === trimmed.length && _findNextJsLineTerminator(trimmed, i) === -1) break
            i = comment.next - 1
            continue
        }
        i = stepBoundaryCodeChar(trimmed, i, ch, s)
    }
    return s.lastBoundary
}

/**
 * Transform user code so the last expression statement gets an
 * implicit `return`, enabling the IIFE wrapper to propagate the value.
 *
 * Examples:
 *   `mj.help()`                       → `return mj.help()`
 *   `const r = await foo(); r`        → `const r = await foo();\nreturn r`
 *   `return 42`                       → `return 42`          (no change)
 *   `for (const x of xs) { ... }`    → unchanged             (control flow)
 */
export function transformAutoReturn(code: string): string {
    let trimmed = code.trimEnd()
    if (!trimmed) return code

    // Strip trailing semicolons so the final statement isn't empty
    while (trimmed.endsWith(';')) {
        trimmed = trimmed.slice(0, -1).trimEnd()
    }

    const lastBoundary = findLastStatementBoundary(trimmed)
    const lastStmt = (lastBoundary >= 0 ? trimmed.slice(lastBoundary + 1) : trimmed).trim()
    if (!lastStmt || NON_RETURNABLE.test(lastStmt) || CONTINUATION_START.test(lastStmt)) return code

    return lastBoundary >= 0
        ? `${trimmed.slice(0, lastBoundary + 1)}\nreturn ${lastStmt}`
        : `return ${trimmed}`
}
