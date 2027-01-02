/**
 * ConfigManager initialization, startup auto-prune/digest jobs, and I/O root validation.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../handlers/resources/shared.js'
import { ConfigManager } from '../../utils/config-manager.js'
import { logger } from '../../utils/logger.js'
import {
    filterRegistryForNetworkTransport,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from '../../utils/project-registry-guards.js'
import { sanitizeDefaultWorkspaceId } from '../../utils/workspace-registry-match.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import {
    resolveToolFilterConfig,
    runStartupAutoPrune,
    seedInitialDigest,
} from './initialization-helpers.js'
import type { ServerOptions } from './types.js'

function buildStartupCliEnvBaseline(
    options: ServerOptions,
    rawToolFilter: string | undefined,
    validDefaultWs: string | undefined,
    validDefaultProj: number | undefined,
    registryAllowedRoots: readonly string[] | undefined
): ServerOptions['cliEnvBaseline'] {
    const isNetwork = registryAllowedRoots !== undefined
    if (options.cliEnvBaseline !== undefined) {
        const filteredBaseReg =
            options.cliEnvBaseline.projectRegistry !== undefined
                ? filterRegistryForNetworkTransport(
                      options.cliEnvBaseline.projectRegistry,
                      isNetwork,
                      registryAllowedRoots
                  )
                : undefined
        const strippedBase = isNetwork
            ? stripRemovedNetworkDefaultScope(
                  options.cliEnvBaseline.projectRegistry,
                  filteredBaseReg,
                  options.cliEnvBaseline.defaultWorkspaceId,
                  options.cliEnvBaseline.defaultProjectNumber
              )
            : {
                  defaultWorkspaceId: options.cliEnvBaseline.defaultWorkspaceId,
                  defaultProjectNumber: options.cliEnvBaseline.defaultProjectNumber,
              }
        return {
            ...options.cliEnvBaseline,
            defaultWorkspaceId: strippedBase.defaultWorkspaceId,
            defaultProjectNumber: strippedBase.defaultProjectNumber,
            // [INVARIANT] Pass unfiltered baseline registry alongside registryAllowedRoots so ConfigManager retains hidden out-of-sandbox entries for conflict checks while deriving filtered visible entries.
            ...(options.cliEnvBaseline.projectRegistry !== undefined
                ? { projectRegistry: options.cliEnvBaseline.projectRegistry }
                : {}),
            ...(options.briefingOverrides !== undefined &&
            options.cliEnvBaseline.briefingOverrides === undefined
                ? { briefingOverrides: options.briefingOverrides }
                : {}),
            ...(registryAllowedRoots !== undefined ? { registryAllowedRoots } : {}),
        }
    }
    if (options.configFilePath === undefined) {
        return {
            ...(rawToolFilter !== undefined ? { rawToolFilter } : {}),
            ...(validDefaultWs !== undefined ? { defaultWorkspaceId: validDefaultWs } : {}),
            ...(validDefaultProj !== undefined
                ? { defaultProjectNumber: validDefaultProj }
                : {}),
            ...(options.projectRegistry !== undefined ? { projectRegistry: options.projectRegistry } : {}),
            ...(options.briefingOverrides !== undefined
                ? { briefingOverrides: options.briefingOverrides }
                : {}),
            ...(registryAllowedRoots !== undefined ? { registryAllowedRoots } : {}),
        }
    }
    return registryAllowedRoots !== undefined ? { registryAllowedRoots } : undefined
}

function resolveCombinedUnfilteredRegistry(options: ServerOptions): ServerOptions['projectRegistry'] {
    if (options.projectRegistry !== undefined && options.briefingConfig?.projectRegistry !== undefined) {
        return mergeLiveAndDiskRegistry(options.projectRegistry, options.briefingConfig.projectRegistry)
    }
    return options.briefingConfig?.projectRegistry ?? options.projectRegistry
}

function createServerConfigManager(
    options: ServerOptions,
    filterConfig: ReturnType<typeof resolveToolFilterConfig>,
    registryAllowedRoots?: readonly string[]
): ConfigManager {
    const rawToolFilter =
        options.toolFilter ?? process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER']
    const isNetwork = registryAllowedRoots !== undefined
    const filteredOptRegistry = filterRegistryForNetworkTransport(
        options.projectRegistry,
        isNetwork,
        registryAllowedRoots
    )
    const filteredBcRegistry = filterRegistryForNetworkTransport(
        options.briefingConfig?.projectRegistry,
        isNetwork,
        registryAllowedRoots
    )
    const unfilteredCombined = resolveCombinedUnfilteredRegistry(options)
    const filteredCombined =
        filteredOptRegistry !== undefined && filteredBcRegistry !== undefined
            ? mergeLiveAndDiskRegistry(filteredOptRegistry, filteredBcRegistry)
            : (filteredBcRegistry ?? filteredOptRegistry)
    const rawOptWs = sanitizeDefaultWorkspaceId(options.defaultWorkspaceId)
    const rawBcWs = sanitizeDefaultWorkspaceId(options.briefingConfig?.defaultWorkspaceId)
    const strippedOpt = isNetwork
        ? stripRemovedNetworkDefaultScope(unfilteredCombined, filteredCombined, rawOptWs, options.defaultProjectNumber)
        : { defaultWorkspaceId: rawOptWs, defaultProjectNumber: options.defaultProjectNumber }
    const strippedBc = isNetwork
        ? stripRemovedNetworkDefaultScope(unfilteredCombined, filteredCombined, rawBcWs, options.briefingConfig?.defaultProjectNumber)
        : { defaultWorkspaceId: rawBcWs, defaultProjectNumber: options.briefingConfig?.defaultProjectNumber }
    const validDefaultWs = strippedOpt.defaultWorkspaceId
    const resolvedDefaultWs = strippedBc.defaultWorkspaceId ?? validDefaultWs
    const resolvedDefaultProj = strippedBc.defaultProjectNumber ?? strippedOpt.defaultProjectNumber
    const explicitCliEnvBaseline = buildStartupCliEnvBaseline(
        options,
        rawToolFilter,
        validDefaultWs,
        strippedOpt.defaultProjectNumber,
        registryAllowedRoots
    )

    return new ConfigManager(
        {
            rawToolFilter,
            toolFilterConfig: filterConfig,
            briefingConfig: {
                ...(options.briefingConfig ?? DEFAULT_BRIEFING_CONFIG),
                ...(filteredBcRegistry !== undefined
                    ? { projectRegistry: filteredBcRegistry }
                    : {}),
                defaultWorkspaceId: resolvedDefaultWs,
                defaultProjectNumber: resolvedDefaultProj,
                ...(options.instructionLevel !== undefined
                    ? { instructionLevel: options.instructionLevel }
                    : {}),
                ...(filteredOptRegistry !== undefined && filteredBcRegistry === undefined
                    ? { projectRegistry: filteredOptRegistry }
                    : {}),
            },
            codemodeInternalFullAccess: options.codemodeInternalFullAccess,
        },
        options.configFilePath,
        explicitCliEnvBaseline,
        options.briefingOverrides
    )
}

function resolveEffectiveServerOptions(
    options: ServerOptions,
    loadedBriefing: ReturnType<ConfigManager['getConfig']>['briefingConfig'],
    registryAllowedRoots?: readonly string[]
): ServerOptions {
    const isNetwork = registryAllowedRoots !== undefined
    const effectiveProjectRegistry = filterRegistryForNetworkTransport(
        loadedBriefing.projectRegistry ?? options.projectRegistry,
        isNetwork,
        registryAllowedRoots
    )
    const unfilteredCombined = resolveCombinedUnfilteredRegistry(options)
    const strippedOpt = isNetwork
        ? stripRemovedNetworkDefaultScope(
              unfilteredCombined,
              effectiveProjectRegistry,
              sanitizeDefaultWorkspaceId(options.defaultWorkspaceId),
              options.defaultProjectNumber
          )
        : {
              defaultWorkspaceId: sanitizeDefaultWorkspaceId(options.defaultWorkspaceId),
              defaultProjectNumber: options.defaultProjectNumber,
          }
    const effectiveDefaultWorkspaceId =
        strippedOpt.defaultWorkspaceId ??
        sanitizeDefaultWorkspaceId(loadedBriefing.defaultWorkspaceId)
    const effectiveDefaultProjectNumber =
        strippedOpt.defaultProjectNumber ?? loadedBriefing.defaultProjectNumber
    const out: ServerOptions = { ...options }
    if (effectiveDefaultWorkspaceId !== undefined) out.defaultWorkspaceId = effectiveDefaultWorkspaceId
    else delete out.defaultWorkspaceId
    if (effectiveDefaultProjectNumber !== undefined) out.defaultProjectNumber = effectiveDefaultProjectNumber
    else delete out.defaultProjectNumber
    if (effectiveProjectRegistry !== undefined) out.projectRegistry = effectiveProjectRegistry
    else delete out.projectRegistry
    return out
}

export async function initConfigAndStartupJobs(params: {
    options: ServerOptions
    db: IDatabaseAdapter
    runtime: ServerRuntime
    allowedIoRoots?: readonly string[]
}): Promise<{ configManager: ConfigManager; effectiveOptions: ServerOptions }> {
    const { options, db, runtime, allowedIoRoots } = params
    const registryAllowedRoots =
        options.transport === 'http' || isEffectiveNetworkTransport(runtime)
            ? (allowedIoRoots ?? options.allowedIoRoots ?? [])
            : undefined
    const filterConfig = resolveToolFilterConfig(options)
    const configManager = createServerConfigManager(options, filterConfig, registryAllowedRoots)
    runtime.configManager = configManager

    // [INVARIANT] Auto-prune runs only after `--config` is loaded so it is scoped to the
    // effective default workspace/project.
    const loadedBriefing = configManager.getConfig().briefingConfig
    await runStartupAutoPrune(db, options, {
        ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
        ...(loadedBriefing.defaultWorkspaceId !== undefined
            ? { defaultWorkspaceId: loadedBriefing.defaultWorkspaceId }
            : {}),
        ...(loadedBriefing.defaultProjectNumber !== undefined
            ? { defaultProjectNumber: loadedBriefing.defaultProjectNumber }
            : {}),
        ...(loadedBriefing.projectRegistry !== undefined
            ? { projectRegistry: loadedBriefing.projectRegistry }
            : {}),
        runtime,
    })

    const effectiveOptions = resolveEffectiveServerOptions(
        options,
        loadedBriefing,
        registryAllowedRoots
    )
    seedInitialDigest(db, effectiveOptions, runtime)

    return { configManager, effectiveOptions }
}

// [BOUNDARY] Fails closed (throws) on HTTP transport without explicit ALLOWED_IO_ROOTS; stdio defaults to [] (no FS access) with a warning.
export function resolveFinalAllowedIoRoots(options: ServerOptions): string[] {
    let finalAllowedIoRoots = options.allowedIoRoots
    if (!finalAllowedIoRoots) {
        if (options.transport === 'http') {
            const errorMsg = `FATAL: Refusing to bind HTTP transport without explicit ALLOWED_IO_ROOTS. You MUST specify --allowed-io-roots (or ALLOWED_IO_ROOTS env var) to prevent ambient filesystem authority.`
            logger.error(errorMsg, { module: 'HTTP' })
            throw new Error(errorMsg)
        }
        finalAllowedIoRoots = []
        logger.warning(
            '⚠️ SECURITY WARNING: ALLOWED_IO_ROOTS not explicitly provided. Defaulting to empty array (NO filesystem access). You MUST specify --allowed-io-roots (or ALLOWED_IO_ROOTS env var) to enable filesystem tools.',
            { module: 'McpServer' }
        )
    }

    logger.info('IO sandbox configured', {
        module: 'McpServer',
        allowedRoots: finalAllowedIoRoots,
    })

    return finalAllowedIoRoots
}
