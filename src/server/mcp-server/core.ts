import { type McpServer } from '@modelcontextprotocol/server'
import { getTools } from '../../handlers/tools/index.js'
import { getRequiredScope } from '../../auth/scope-map.js'
import { resolveEnvAuthScopes } from '../../auth/scopes.js'
import { getResources } from '../../handlers/resources/index.js'
import { getPrompts } from '../../handlers/prompts/index.js'
import { sanitizeDefaultWorkspaceId } from '../../utils/workspace-registry-match.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import type { ToolHandlerConfig } from '../../types/index.js'
import { toPromptDefinitions, toResourceDefinitions } from '../definition-parsers.js'

import type { ServerContext, ServerOptions } from './types.js'
import { initializeDependencies } from './initialization.js'
import { createServerInstance } from './tool-registration.js'
import { startMetricsServer } from '../../observability/metrics-server.js'
import { logger } from '../../utils/logger.js'
import { flushAgentIssues } from '../../utils/issue-logger.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import {
    buildBaseToolConfig,
    closeServerResources,
    teardownVectorManagers,
} from './core-helpers.js'
import { closeCrossTeamAdapters } from '../../handlers/tools/search/cross-team.js'
import { resolveActiveBriefingConfig } from './tool-registration/register-tools-helpers.js'
import {
    registerConfigChangeListener,
    startSelectedTransport,
} from './server-lifecycle-helpers.js'

/**
 * Starts the standalone Prometheus metrics server when allowed by auth/OAuth configuration.
 * Skips unauthenticated standalone startup if OAuth 2.1 is enabled without a static token.
 */
export function startConfiguredMetricsServer(
    runtime: ServerRuntime,
    options: Pick<ServerOptions, 'metricsExport' | 'metricsPort' | 'authToken' | 'oauthEnabled'>
): (() => Promise<void>) | undefined {
    if (options.metricsExport !== 'prometheus') {
        return undefined
    }
    const rawAuthToken = options.authToken ?? process.env['MCP_AUTH_TOKEN']
    // [INVARIANT] Leave whitespace-only tokens untrimmed so startMetricsServer fails closed instead of starting unauthenticated.
    const effectiveAuthToken =
        rawAuthToken !== undefined && rawAuthToken !== '' ? rawAuthToken : undefined
    if (options.oauthEnabled === true && effectiveAuthToken === undefined) {
        logger.warning(
            `Standalone metrics server (:${String(options.metricsPort ?? 9465)}) skipped because OAuth 2.1 is enabled without a static --auth-token / MCP_AUTH_TOKEN; scrape OAuth-protected /metrics on the HTTP transport instead.`,
            { module: 'MetricsServer' }
        )
        return undefined
    }
    return startMetricsServer(runtime, options.metricsPort, {
        ...(effectiveAuthToken !== undefined
            ? { authToken: effectiveAuthToken, authScopes: resolveEnvAuthScopes() }
            : {}),
    })
}

function buildServerToolConfigs(
    context: ServerContext,
    options: ServerOptions
): { baseConfig: ToolHandlerConfig; customToolHandlerConfig: ToolHandlerConfig } {
    const {
        runtime,
        configManager,
        allowedIoRoots,
    } = context

    const initialDynamicConfig = configManager.getConfig()
    const baseConfig: ToolHandlerConfig = buildBaseToolConfig(
        options,
        runtime,
        allowedIoRoots,
        initialDynamicConfig.toolFilterConfig
    )
    const isNetwork = options.transport === 'http' || isEffectiveNetworkTransport(runtime)
    baseConfig.briefingConfig = resolveActiveBriefingConfig(
        initialDynamicConfig.briefingConfig,
        allowedIoRoots,
        undefined,
        isNetwork
    )
    // [BOUNDARY] Network/HTTP transport must unconditionally overwrite options-derived registry and default scope with sandbox-filtered briefingConfig values.
    if (isNetwork) {
        baseConfig.projectRegistry = baseConfig.briefingConfig.projectRegistry
        baseConfig.defaultWorkspaceId = sanitizeDefaultWorkspaceId(
            baseConfig.briefingConfig.defaultWorkspaceId
        )
        baseConfig.defaultProjectNumber = baseConfig.briefingConfig.defaultProjectNumber
    }
    if (
        baseConfig.defaultProjectNumber === undefined &&
        baseConfig.briefingConfig.defaultProjectNumber !== undefined
    ) {
        baseConfig.defaultProjectNumber = baseConfig.briefingConfig.defaultProjectNumber
    }
    if (baseConfig.defaultWorkspaceId === undefined) {
        const sanitized = sanitizeDefaultWorkspaceId(baseConfig.briefingConfig.defaultWorkspaceId)
        if (sanitized !== undefined) baseConfig.defaultWorkspaceId = sanitized
    }
    if (
        baseConfig.projectRegistry === undefined &&
        baseConfig.briefingConfig.projectRegistry !== undefined
    ) {
        baseConfig.projectRegistry = baseConfig.briefingConfig.projectRegistry
    }

    const customToolHandlerConfig: ToolHandlerConfig = { ...baseConfig }
    return { baseConfig, customToolHandlerConfig }
}

async function cleanupFailedStartup(params: {
    runtime: ServerRuntime
    configManager: ServerContext['configManager']
    shutdownMetrics: (() => Promise<void>) | undefined
    closeDatabases: () => void
}): Promise<void> {
    const { runtime, configManager, shutdownMetrics, closeDatabases } = params
    try {
        runtime.stopBackgroundTasks?.()
    } catch {
        // best-effort timer teardown
    }
    try {
        configManager.close()
    } catch {
        // best-effort config watcher teardown
    }
    if (shutdownMetrics !== undefined) {
        await shutdownMetrics().catch(() => undefined)
    }
    await runtime.auditLogger?.close().catch(() => undefined)
    await flushAgentIssues().catch(() => undefined)
    await teardownVectorManagers(runtime)
    try {
        closeDatabases()
    } catch {
        // best-effort database teardown
    }
}

function loadAndValidateTools(
    context: ServerContext,
    customToolHandlerConfig: ToolHandlerConfig
): { allTools: ReturnType<typeof getTools>; allToolNames: Set<string> } {
    const { db, vectorManager, github, teamDb, teamVectorManager } = context
    const allTools = getTools(
        db,
        null,
        vectorManager,
        github,
        customToolHandlerConfig,
        teamDb ?? undefined,
        teamVectorManager ?? undefined
    )
    const allToolNames = new Set(allTools.map((t) => t.name))
    // [INVARIANT] Fail fast at startup if any registered tool lacks an explicit OAuth scope mapping.
    for (const toolName of allToolNames) getRequiredScope(toolName)
    return { allTools, allToolNames }
}

export async function createServer(options: ServerOptions): Promise<void> {
    const context = await initializeDependencies(options)
    const effectiveOptions = context.effectiveOptions ?? options
    const {
        db,
        testDb,
        teamDb,
        testTeamDb,
        runtime,
        configManager,
        allowedIoRoots,
        activeMetricsPath,
    } = context

    const closeDatabases = (): void => {
        closeServerResources([db, testDb, teamDb, testTeamDb])
        closeCrossTeamAdapters()
    }
    let shutdownMetrics: (() => Promise<void>) | undefined

    try {
        const { baseConfig, customToolHandlerConfig } = buildServerToolConfigs(context, effectiveOptions)
        const { allTools, allToolNames } = loadAndValidateTools(context, customToolHandlerConfig)

        const resources = toResourceDefinitions(getResources())
        const prompts = toPromptDefinitions(getPrompts())

        registerConfigChangeListener({
            configManager,
            options: effectiveOptions,
            allowedIoRoots,
            baseConfig,
            customToolHandlerConfig,
        })

        const getServerInstance = (): McpServer =>
            createServerInstance(
                context,
                effectiveOptions,
                prompts,
                resources,
                allTools,
                allToolNames,
                customToolHandlerConfig
            )

        shutdownMetrics = startConfiguredMetricsServer(runtime, effectiveOptions)
        await startSelectedTransport({
            options: effectiveOptions,
            getServerInstance,
            runtime,
            configManager,
            customToolHandlerConfig,
            shutdownMetrics,
            activeMetricsPath,
            closeDatabases,
        })
    } catch (startupError) {
        await cleanupFailedStartup({
            runtime,
            configManager,
            shutdownMetrics,
            closeDatabases,
        })
        throw startupError
    }
}
