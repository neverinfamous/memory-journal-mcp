/**
 * Worker API Proxy Builder — constructs the `mj.*` proxy API for the sandbox and tests.
 *
 * Wraps the bundle-neutral core builder (`worker/worker-api-proxy-core.ts`) with host-side
 * `applyArgInterceptions` so `dist/worker-script.js` excludes normalizer bundles while direct
 * `buildApiProxy` callers and unit tests keep full argument healing.
 */

import { applyArgInterceptions } from './param-normalizer.js'
import {
    API_OWN_KEYS,
    LAZY_GROUP_METHOD_NAMES,
    LAZY_TOP_LEVEL_METHOD_NAMES,
    buildWorkerApiProxyCore,
} from './worker/worker-api-proxy-core.js'

export { API_OWN_KEYS, LAZY_GROUP_METHOD_NAMES, LAZY_TOP_LEVEL_METHOD_NAMES }

const defaultRpcArgInterceptor = (
    canonicalMethod: string,
    args: unknown[]
): ReturnType<typeof applyArgInterceptions> =>
    applyArgInterceptions(canonicalMethod, args, {
        deferTeamProjectCheck: true,
    })

/**
 * Build the `mj.*` API proxy from method and schema lists.
 */
export function buildApiProxy(
    rpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>,
    methods: Record<string, string[]>,
    schemas?: Record<string, Record<string, string>>,
    readonlyMode?: boolean,
    contextObj?: Record<string, unknown>,
    isAlreadyDeepFrozen = false,
    healingEnabled = true
): Record<string, unknown> {
    return buildWorkerApiProxyCore(
        rpcCall,
        methods,
        schemas,
        readonlyMode,
        contextObj,
        isAlreadyDeepFrozen,
        healingEnabled,
        defaultRpcArgInterceptor
    )
}
