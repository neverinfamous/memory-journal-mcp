/**
 * ConfigManager initialization, startup auto-prune/digest jobs, and I/O root validation.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../handlers/resources/shared.js'
import { ConfigManager } from '../../utils/config-manager.js'
import { logger } from '../../utils/logger.js'
import { sanitizeDefaultWorkspaceId } from '../../utils/workspace-registry-match.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import {
    resolveToolFilterConfig,
    runStartupAutoPrune,
    seedInitialDigest,
} from './initialization-helpers.js'
import type { ServerOptions } from './types.js'

function createServerConfigManager(
    options: ServerOptions,
    filterConfig: ReturnType<typeof resolveToolFilterConfig>
): ConfigManager {
    const rawToolFilter =
        options.toolFilter ?? process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER']

    const validDefaultWs = sanitizeDefaultWorkspaceId(options.defaultWorkspaceId)
    const validBcWs = sanitizeDefaultWorkspaceId(options.briefingConfig?.defaultWorkspaceId)
    const resolvedDefaultWs = validBcWs ?? validDefaultWs

    const explicitCliEnvBaseline =
        options.cliEnvBaseline !== undefined
            ? {
                  ...options.cliEnvBaseline,
                  ...(options.briefingOverrides !== undefined &&
                  options.cliEnvBaseline.briefingOverrides === undefined
                      ? { briefingOverrides: options.briefingOverrides }
                      : {}),
              }
            : options.configFilePath === undefined
              ? {
                    ...(rawToolFilter !== undefined ? { rawToolFilter } : {}),
                    ...(validDefaultWs !== undefined ? { defaultWorkspaceId: validDefaultWs } : {}),
                    ...(options.defaultProjectNumber !== undefined
                        ? { defaultProjectNumber: options.defaultProjectNumber }
                        : {}),
                    ...(options.projectRegistry !== undefined
                        ? { projectRegistry: options.projectRegistry }
                        : {}),
                    ...(options.briefingOverrides !== undefined
                        ? { briefingOverrides: options.briefingOverrides }
                        : {}),
                }
              : undefined

    return new ConfigManager(
        {
            rawToolFilter,
            toolFilterConfig: filterConfig,
            briefingConfig: {
                ...(options.briefingConfig ?? DEFAULT_BRIEFING_CONFIG),
                defaultWorkspaceId: resolvedDefaultWs,
                ...(options.instructionLevel !== undefined
                    ? { instructionLevel: options.instructionLevel }
                    : {}),
                ...(options.defaultProjectNumber !== undefined &&
                options.briefingConfig?.defaultProjectNumber === undefined
                    ? { defaultProjectNumber: options.defaultProjectNumber }
                    : {}),
                ...(options.projectRegistry !== undefined &&
                options.briefingConfig?.projectRegistry === undefined
                    ? { projectRegistry: options.projectRegistry }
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
    loadedBriefing: ReturnType<ConfigManager['getConfig']>['briefingConfig']
): ServerOptions {
    const effectiveDefaultWorkspaceId =
        sanitizeDefaultWorkspaceId(options.defaultWorkspaceId) ??
        sanitizeDefaultWorkspaceId(loadedBriefing.defaultWorkspaceId)
    const effectiveDefaultProjectNumber =
        options.defaultProjectNumber ?? loadedBriefing.defaultProjectNumber
    const effectiveProjectRegistry = loadedBriefing.projectRegistry ?? options.projectRegistry
    return {
        ...options,
        ...(effectiveDefaultWorkspaceId !== undefined
            ? { defaultWorkspaceId: effectiveDefaultWorkspaceId }
            : {}),
        ...(effectiveDefaultProjectNumber !== undefined
            ? { defaultProjectNumber: effectiveDefaultProjectNumber }
            : {}),
        ...(effectiveProjectRegistry !== undefined
            ? { projectRegistry: effectiveProjectRegistry }
            : {}),
    }
}

export async function initConfigAndStartupJobs(params: {
    options: ServerOptions
    db: IDatabaseAdapter
    runtime: ServerRuntime
}): Promise<{ configManager: ConfigManager; effectiveOptions: ServerOptions }> {
    const { options, db, runtime } = params
    const filterConfig = resolveToolFilterConfig(options)
    const configManager = createServerConfigManager(options, filterConfig)
    runtime.configManager = configManager

    // [INVARIANT] Auto-prune runs only after `--config` is loaded so it is scoped to the
    // effective default workspace/project.
    const loadedBriefing = configManager.getConfig().briefingConfig
    await runStartupAutoPrune(db, options, {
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

    const effectiveOptions = resolveEffectiveServerOptions(options, loadedBriefing)
    seedInitialDigest(db, effectiveOptions, runtime)

    return { configManager, effectiveOptions }
}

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
