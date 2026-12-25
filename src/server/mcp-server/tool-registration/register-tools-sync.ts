/**
 * Briefing & live handler config sync cache for registered MCP tool execution.
 * Extracted from `register-tools.ts` to keep both modules below the 470-line watch threshold.
 */

import type { ToolHandlerConfig } from '../../../types/index.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import type { ServerContext, ServerOptions } from '../types.js'
import {
    resolveActiveBriefingConfig,
    syncLiveHandlerConfig,
} from './register-tools-helpers.js'

export interface SyncBriefingCache {
    rawConfig?: unknown
    allowedIoRoots?: string[]
    resolvedBriefing?: unknown
    isNetwork?: boolean
}

export function syncBriefingConfigIfNeeded(
    context: ServerContext,
    options: ServerOptions,
    customToolHandlerConfig: ToolHandlerConfig,
    syncCache: SyncBriefingCache
): void {
    const { configManager, allowedIoRoots } = context
    const currentConfig = configManager.getConfig()
    const isNetwork =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(context.runtime)
    if (
        syncCache.rawConfig !== currentConfig ||
        syncCache.allowedIoRoots !== allowedIoRoots ||
        customToolHandlerConfig.briefingConfig !== syncCache.resolvedBriefing ||
        syncCache.isNetwork !== isNetwork
    ) {
        const nextBriefing = resolveActiveBriefingConfig(
            currentConfig.briefingConfig,
            allowedIoRoots,
            undefined,
            isNetwork
        )
        syncLiveHandlerConfig(customToolHandlerConfig, currentConfig, options, nextBriefing)
        syncCache.rawConfig = currentConfig
        syncCache.allowedIoRoots = allowedIoRoots
        syncCache.resolvedBriefing = nextBriefing
        syncCache.isNetwork = isNetwork
    }
}
