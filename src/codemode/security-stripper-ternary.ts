/**
 * Ternary scope tracking and concise-arrow pruning for `security-stripper-async.ts`.
 * [BOUNDARY] Worker-thread safe: zero host or npm imports.
 */

import type { AsyncBodyTracker } from './security-stripper-async.js'

export interface TernaryScopeFrame {
    braceDepth: number
    parenDepth: number
    bracketDepth: number
    templateDepth: number
}

export function onTernaryQuestionAsync(
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth = 0
): void {
    tracker.ternaryScopes.push({
        braceDepth,
        parenDepth,
        bracketDepth: tracker.bracketDepth,
        templateDepth,
    })
}

export function onTernaryColonAsync(
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth = 0
): void {
    const top = tracker.ternaryScopes.at(-1)
    if (
        top?.braceDepth === braceDepth &&
        top.parenDepth === parenDepth &&
        top.bracketDepth === tracker.bracketDepth &&
        top.templateDepth === templateDepth
    ) {
        tracker.ternaryScopes.pop()
        pruneConciseArrows(':', tracker, braceDepth, parenDepth, templateDepth)
    }
}

export function pruneTernaryScopes(
    ch: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth: number
): void {
    while (tracker.ternaryScopes.length > 0) {
        const tTop = tracker.ternaryScopes[tracker.ternaryScopes.length - 1]
        if (!tTop) break
        const closedOuter =
            tTop.braceDepth > braceDepth ||
            tTop.parenDepth > parenDepth ||
            tTop.bracketDepth > tracker.bracketDepth ||
            tTop.templateDepth > templateDepth
        const closedSemi =
            ch === ';' &&
            tTop.braceDepth === braceDepth &&
            tTop.parenDepth === parenDepth &&
            tTop.bracketDepth === tracker.bracketDepth &&
            tTop.templateDepth === templateDepth
        if (!closedOuter && !closedSemi) break
        tracker.ternaryScopes.pop()
    }
}

/**
 * [INVARIANT] Closing a `${...}` template interpolation requires `'}tpl'` (not `'}'`) after popping `templateBraces`;
 * `braceDepth`/`parenDepth`/`templateDepth` must be post-pop counts while `bracketDepth` is read from `tracker`.
 */
export function pruneConciseArrows(
    ch: string,
    tracker: AsyncBodyTracker,
    braceDepth: number,
    parenDepth: number,
    templateDepth = 0
): void {
    pruneTernaryScopes(ch, tracker, braceDepth, parenDepth, templateDepth)
    while (tracker.scopeStack.length > 1) {
        const top = tracker.scopeStack[tracker.scopeStack.length - 1]
        if (top?.kind !== 'concise') break
        const sameScope =
            braceDepth <= top.braceDepth &&
            parenDepth <= top.parenDepth &&
            tracker.bracketDepth <= top.bracketDepth &&
            templateDepth <= top.templateDepth
        const closedDelimiter =
            (ch === ')' &&
                braceDepth <= top.braceDepth &&
                parenDepth < top.parenDepth &&
                templateDepth <= top.templateDepth) ||
            (ch === ']' &&
                braceDepth <= top.braceDepth &&
                parenDepth <= top.parenDepth &&
                tracker.bracketDepth < top.bracketDepth &&
                templateDepth <= top.templateDepth) ||
            (ch === '}' && braceDepth < top.braceDepth) ||
            (ch === '}tpl' &&
                braceDepth <= top.braceDepth &&
                parenDepth <= top.parenDepth &&
                tracker.bracketDepth <= top.bracketDepth &&
                templateDepth < top.templateDepth)
        const closedTernary = ch === ':' && sameScope && top.ternaryDepth > tracker.ternaryScopes.length
        const stmtOrListEnd = (ch === ';' || ch === ',') && sameScope
        if (!closedDelimiter && !closedTernary && !stmtOrListEnd) break
        tracker.scopeStack.pop()
    }
}
