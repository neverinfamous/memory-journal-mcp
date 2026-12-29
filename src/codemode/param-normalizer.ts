/**
 * Parameter normalization and hallucination interception pipeline for Code Mode & MCP tools.
 */

import { applyGitInterceptions } from './api/git-api.js'
import { isRecord } from './normalizers/shared-utils.js'
import { applyGenericInterceptions } from './normalizers/generic-interceptions.js'
import { applyEntryAndSearchInterceptions } from './normalizers/entry-and-search-interceptions.js'
import { applyDomainToolInterceptions } from './normalizers/domain-tool-interceptions.js'

export { isRecord }

// [INVARIANT] Stage order is git -> generic -> domain -> entry/search; `cloned` prevents mutating caller args or re-cloning.
export function applyArgInterceptions(
    methodName: string,
    args: unknown[],
    options?: { deferTeamProjectCheck?: boolean }
): { args: unknown[] } | { error: Record<string, unknown> } {
    const gitIntercept = applyGitInterceptions(methodName, args)
    if (gitIntercept) return gitIntercept

    // 1. Generic parameter aliases, metadata extraction, ID coercion, and entry mutation field synthesis
    const origFirst = args.length === 1 && isRecord(args[0]) ? args[0] : undefined
    const genericRes = applyGenericInterceptions(methodName, args)
    if ('error' in genericRes) return genericRes
    let currentArgs = genericRes.args
    let cloned = currentArgs.length === 1 && isRecord(currentArgs[0]) && currentArgs[0] !== origFirst

    // 2. Domain-specific tool hallucinations (update_configuration, IO, vector, deleted, analytics, GitHub, backup, etc.)
    const domainRes = applyDomainToolInterceptions(methodName, currentArgs, { alreadyCloned: cloned })
    if ('error' in domainRes) return domainRes
    currentArgs = domainRes.args
    cloned = currentArgs.length === 1 && isRecord(currentArgs[0]) && currentArgs[0] !== origFirst

    // 3. Entry creation/update, single-ID, batch, search, and session-summary healing
    const entrySearchRes = applyEntryAndSearchInterceptions(methodName, currentArgs, {
        ...options,
        alreadyCloned: cloned,
    })
    if ('error' in entrySearchRes) return entrySearchRes

    return entrySearchRes
}
