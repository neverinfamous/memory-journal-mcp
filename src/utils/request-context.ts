import { AsyncLocalStorage } from 'node:async_hooks'
import type { ProjectRegistryEntry } from '../types/index.js'
import type { ProgressContext } from './progress-utils.js'

export interface RequestContext {
    ip?: string | undefined
    sessionId?: string | undefined
    useTestDb?: boolean | undefined
    progress?: ProgressContext | undefined
    agentHealing?: boolean | undefined
    ephemeralSessionProject?: { workspaceId?: string; projectNumber?: number } | undefined
    hasProjectRegistry?: boolean | undefined
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined
    networkTransport?: boolean | undefined
    /** Per-request 128-bit lowercase hex nonce used for `<untrusted_remote_content_<nonce>>` egress fencing. */
    fenceNonce?: string | undefined
}

export const requestContextStorage = new AsyncLocalStorage<RequestContext>()

export function getRequestContext(): RequestContext | undefined {
    return requestContextStorage.getStore()
}
