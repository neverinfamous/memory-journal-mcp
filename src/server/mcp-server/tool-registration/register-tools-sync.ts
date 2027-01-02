/**
 * Briefing & live handler config sync cache for registered MCP tool execution.
 */

import type { ToolHandlerConfig } from '../../../types/index.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { isRegistryDeeplyFrozen } from '../../../utils/workspace-registry-match.js'
import type { ServerContext, ServerOptions } from '../types.js'
import {
    resolveActiveBriefingConfig,
    syncLiveHandlerConfig,
} from './register-tools-helpers.js'

const NETWORK_BRIEFING_CACHE_TTL_MS = 1000

export interface SyncBriefingCache {
    rawConfig?: unknown
    rootsKey?: string
    resolvedBriefing?: ReturnType<typeof resolveActiveBriefingConfig>
    isNetwork?: boolean
    expiresAt?: number
}

// [INVARIANT] Network transports expire cached briefing config after NETWORK_BRIEFING_CACHE_TTL_MS (1s); unfrozen projectRegistry always bypasses cache.
export function syncBriefingConfigIfNeeded(
    context: ServerContext,
    options: ServerOptions,
    customToolHandlerConfig: ToolHandlerConfig,
    syncCache: SyncBriefingCache
): ReturnType<typeof resolveActiveBriefingConfig> {
    const { configManager, allowedIoRoots } = context
    const currentConfig = configManager.getConfig()
    const isNetwork =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(context.runtime)
    const rootsKey = allowedIoRoots.join('\0')
    const now = Date.now()
    const hasUnfrozenRegistry =
        currentConfig.briefingConfig.projectRegistry !== undefined &&
        !isRegistryDeeplyFrozen(currentConfig.briefingConfig.projectRegistry)
    const networkExpired =
        isNetwork &&
        (syncCache.expiresAt === undefined ||
            now >= syncCache.expiresAt ||
            syncCache.expiresAt - now > NETWORK_BRIEFING_CACHE_TTL_MS)
    if (
        syncCache.resolvedBriefing === undefined ||
        syncCache.rawConfig !== currentConfig ||
        syncCache.rootsKey !== rootsKey ||
        customToolHandlerConfig.briefingConfig !== syncCache.resolvedBriefing ||
        syncCache.isNetwork !== isNetwork ||
        networkExpired ||
        hasUnfrozenRegistry
    ) {
        const nextBriefing = resolveActiveBriefingConfig(
            currentConfig.briefingConfig,
            allowedIoRoots,
            undefined,
            isNetwork
        )
        syncLiveHandlerConfig(customToolHandlerConfig, currentConfig, options, nextBriefing)
        syncCache.rawConfig = currentConfig
        syncCache.rootsKey = rootsKey
        syncCache.resolvedBriefing = nextBriefing
        syncCache.isNetwork = isNetwork
        syncCache.expiresAt = isNetwork ? now + NETWORK_BRIEFING_CACHE_TTL_MS : Number.POSITIVE_INFINITY
        return nextBriefing
    }
    return syncCache.resolvedBriefing
}
