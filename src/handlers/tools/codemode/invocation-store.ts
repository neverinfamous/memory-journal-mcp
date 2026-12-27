/**
 * Request-scoped AsyncLocalStorage store holding active Code Mode invocation state.
 * Host-only: must never be imported from worker-side Code Mode modules.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { ToolContext, ProjectRegistryEntry } from '../../../types/index.js'

export interface CodemodeInvocationState {
    sessionContext: ToolContext
    projectId: number | string | undefined
    workspaceId: string | undefined
    explicitWorkspace?: boolean | undefined
    explicitProject?: boolean | undefined
    sessionId?: string | undefined
    autoVersion: boolean
    dryRun: boolean
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined
    onMutatingDispatch?: (() => void) | undefined
}

const codemodeInvocationStorage = new AsyncLocalStorage<CodemodeInvocationState>()

/** [BOUNDARY] Host-only AsyncLocalStorage scope for the active Code Mode invocation chain. */
export function runWithCodemodeInvocation<T>(
    state: CodemodeInvocationState,
    fn: () => Promise<T>
): Promise<T> {
    return codemodeInvocationStorage.run(state, fn)
}

export function getCodemodeInvocationState(): CodemodeInvocationState | undefined {
    return codemodeInvocationStorage.getStore()
}
