/**
 * Shared delimiter/ASI state frames and depth-tuple matching helpers for `security-stripper`.
 * [BOUNDARY] Worker-thread safe: zero host or npm imports.
 */

import { type AsyncBodyTracker, createAsyncBodyTracker } from './security-stripper-async.js'

export interface BraceFrame {
    stmtInterior: boolean
    closesAsBlock: boolean
    isClassBody: boolean
    isSwitchBody: boolean
    popsAsyncBody: boolean
    inPropValue: boolean
    parenDepth: number
    bracketDepth: number
    templateDepth: number
}

export interface DepthTuple {
    braceDepth: number
    parenDepth: number
    bracketDepth: number
    templateDepth: number
}

export interface PendingClassFrame extends DepthTuple {
    isDecl: boolean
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
    caseStack: { braceDepth: number; parenDepth: number; ternaryDepth: number }[]
    prevPrevToken: string
    lastToken: string
    ofIsForOf: boolean
    pendingAsiStmtKeyword: 'break' | 'continue' | 'var_let' | null
    identAfterAsiKeyword: boolean
    varLetDecl: DepthTuple | null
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
        caseStack: [],
        prevPrevToken: '',
        lastToken: '',
        ofIsForOf: false,
        pendingAsiStmtKeyword: null,
        identAfterAsiKeyword: false,
        varLetDecl: null,
        canAsiRegex: false,
        asyncTracker: createAsyncBodyTracker(),
    }
}

export function captureDepthTuple(state: DelimiterState): DepthTuple {
    return {
        braceDepth: state.braceStack.length,
        parenDepth: state.parenKind.length,
        bracketDepth: state.asyncTracker.bracketDepth,
        templateDepth: state.templateBraces.length,
    }
}

export function matchesDepthTuple(frame: DepthTuple | null | undefined, state: DelimiterState): boolean {
    return (
        frame?.braceDepth === state.braceStack.length &&
        frame.parenDepth === state.parenKind.length &&
        frame.bracketDepth === state.asyncTracker.bracketDepth &&
        frame.templateDepth === state.templateBraces.length
    )
}
