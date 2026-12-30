import type { ToolContext } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import {
    applyDefaultsChange,
    hasExplicitRegistryConfigFile,
    readLiveProjectRegistry,
    readRegistryObject,
    syncManagerRegistry,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-read-tools.js'
import { deepFreezeProjectRegistry } from '../../../utils/project-registry-guards.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import {
    readProjectRegistryFile,
    resolveRegistryConfigPath,
    writeProjectRegistryFile,
} from '../../../utils/registry-config-file.js'
import { clearBriefingAssuranceCache } from '../../resources/core/briefing/audit-section.js'
import {
    assertValidProjectedScope,
    filterValidDiskRegistry,
    mergeLiveAndDiskRegistry,
    omitRegistryEntries,
    syncActiveSessionAfterRegistryChange,
    syncContextScopeFromConfigManager,
} from './project-registry-merge.js'

export interface MutatingProjectRegistries {
    diskConfig: Record<string, unknown>
    visibleDiskRegistry: RegistryMap
    hiddenDiskRegistry: RegistryMap
    visibleLiveRegistry: RegistryMap
    hiddenLiveRegistry: RegistryMap
    visibleMerged: RegistryMap
    hiddenMerged: RegistryMap
    isNetwork: boolean
}

export function getRegistryConfigPath(context?: ToolContext): string | undefined {
    if (isEffectiveNetworkTransport(context?.config?.runtime) && !hasExplicitRegistryConfigFile(context)) {
        return undefined
    }
    const configManager = context?.config?.runtime?.configManager
    const fromManager = configManager instanceof ConfigManager ? configManager.getConfigFilePath() : undefined
    return resolveRegistryConfigPath(fromManager)
}

export function loadConfig(context?: ToolContext): Record<string, unknown> {
    if (context?.config?.runtime?.configManager instanceof ConfigManager) {
        context.config.runtime.configManager.flushPendingReload()
    }
    const configPath = getRegistryConfigPath(context)
    return configPath === undefined ? { projectRegistry: {} } : readProjectRegistryFile(configPath).config
}

export function resolveEffectiveProjectToolRoots(
    context: ToolContext,
    allowedRoots?: string[]
): string[] | undefined {
    const merged = allowedRoots ?? context.config?.allowedIoRoots
    return isEffectiveNetworkTransport(context.config?.runtime) ? (merged ?? []) : merged
}

/**
 * [INTENT] Persist ONLY disk registry entries to disk and propagate the merged live+disk
 * registry through in-process config (ToolContext + ConfigManager) without dumping CLI/env baselines.
 */
export function saveConfig(
    diskConfig: Record<string, unknown>,
    context?: ToolContext,
    change?: RegistryKeyChange,
    inMemoryRegistry?: RegistryMap
): void {
    const diskDefaultsChanged = change !== undefined ? applyDefaultsChange(diskConfig, change) : false
    const inMemoryAllowedRoots = isEffectiveNetworkTransport(context?.config?.runtime)
        ? (context?.config?.allowedIoRoots ?? [])
        : undefined
    const effectiveRegistry =
        inMemoryRegistry !== undefined
            ? filterValidDiskRegistry(inMemoryRegistry, inMemoryAllowedRoots)
            : filterValidDiskRegistry(
                  readRegistryObject(diskConfig['projectRegistry']),
                  inMemoryAllowedRoots
              )
    if (effectiveRegistry !== undefined) {
        assertValidProjectedScope(context, effectiveRegistry, change, diskConfig)
    }
    const configPath = getRegistryConfigPath(context)
    if (configPath !== undefined) {
        writeProjectRegistryFile(configPath, diskConfig)
    }
    clearBriefingAssuranceCache()
    if (context?.config === undefined || effectiveRegistry === undefined) return
    const frozenRegistry = deepFreezeProjectRegistry(effectiveRegistry)
    context.config.projectRegistry = frozenRegistry
    applyDefaultsChange(context.config, change)
    if (context.config.briefingConfig !== undefined) {
        context.config.briefingConfig.projectRegistry = frozenRegistry
        applyDefaultsChange(context.config.briefingConfig, change)
    }
    const runtime = context.config.runtime
    syncActiveSessionAfterRegistryChange(runtime, change)
    syncManagerRegistry(
        runtime?.configManager,
        frozenRegistry,
        change,
        diskConfig,
        diskDefaultsChanged
    )
    syncContextScopeFromConfigManager(context.config, runtime?.configManager)
}

// [BOUNDARY] Network transport partitions out-of-root registry entries into hidden* maps so callers cannot discover or wipe them while keeping collision checks.
export function resolveMutatingProjectRegistries(context: ToolContext): MutatingProjectRegistries {
    const diskConfig = loadConfig(context)
    const rawDiskReg = readRegistryObject(diskConfig['projectRegistry'])
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    const diskRegistry: RegistryMap = filterValidDiskRegistry(rawDiskReg, undefined, isNetwork) ?? {}
    const visibleDiskRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(diskRegistry, context.config?.allowedIoRoots ?? []) ?? {})
        : diskRegistry
    const hiddenDiskRegistry: RegistryMap =
        isNetwork && rawDiskReg !== undefined
            ? omitRegistryEntries(rawDiskReg, Object.keys(visibleDiskRegistry), [], true)
            : {}
    const rawLiveRegistry = readLiveProjectRegistry(context)
    const visibleLiveRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(rawLiveRegistry, context.config?.allowedIoRoots ?? []) ?? {})
        : rawLiveRegistry
    const hiddenLiveRegistry: RegistryMap = isNetwork
        ? omitRegistryEntries(rawLiveRegistry, Object.keys(visibleLiveRegistry), [], true)
        : {}
    return {
        diskConfig,
        visibleDiskRegistry,
        hiddenDiskRegistry,
        visibleLiveRegistry,
        hiddenLiveRegistry,
        visibleMerged: mergeLiveAndDiskRegistry(visibleLiveRegistry, visibleDiskRegistry),
        hiddenMerged: mergeLiveAndDiskRegistry(hiddenLiveRegistry, hiddenDiskRegistry),
        isNetwork,
    }
}
