/**
 * Lifecycle helpers for MCP server config hot-reload and transport startup/shutdown.
 */

import type { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { HttpTransport } from '../../transports/http/index.js'
import type { ToolHandlerConfig } from '../../types/index.js'
import type { DynamicConfig } from '../../utils/config-manager.js'
import { clearBriefingAssuranceCache } from '../../handlers/resources/core/briefing/audit-section.js'
import { logger } from '../../utils/logger.js'
import { flushAgentIssues } from '../../utils/issue-logger.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import { globalSubscriptionManager } from '../subscription-manager.js'
import type { ServerOptions } from './types.js'
import {
    buildHttpTransportConfig,
    logShutdownError,
    teardownVectorManagers,
} from './core-helpers.js'
import { resolveActiveBriefingConfig } from './tool-registration/register-tools-helpers.js'

export interface GracefulShutdownParams {
    label: string
    configManager: { close: () => void }
    runtime: ServerRuntime
    shutdownMetrics?: (() => Promise<void>) | undefined
    stopHttpTransport?: (() => Promise<void>) | undefined
    activeMetricsPath?: string | undefined
    closeDatabases: () => void
    detachSignals?: (() => void) | undefined
}

export async function executeGracefulShutdown(params: GracefulShutdownParams): Promise<never> {
    const {
        label,
        configManager,
        runtime,
        shutdownMetrics,
        stopHttpTransport,
        activeMetricsPath,
        closeDatabases,
    } = params
    let teardownFailed = false
    const runCheckedStep = async (stepName: string, fn: () => Promise<void> | void): Promise<void> => {
        try {
            await fn()
        } catch (err: unknown) {
            teardownFailed = true
            logShutdownError(`${label} (${stepName})`, err)
        }
    }
    try {
        logger.info('Shutting down...', { module: 'McpServer' })
        await runCheckedStep('stop background tasks', () => {
            runtime.stopBackgroundTasks?.()
        })
        await runCheckedStep('config manager close', () => {
            configManager.close()
        })
        if (shutdownMetrics) {
            await runCheckedStep('metrics server shutdown', shutdownMetrics)
        }
        if (stopHttpTransport) {
            await runCheckedStep('http transport stop', stopHttpTransport)
        }
        await runCheckedStep('audit log close', async () => {
            if (runtime.auditLogger) await runtime.auditLogger.close()
        })
        if (activeMetricsPath) {
            await runCheckedStep('metrics save', () =>
                runtime.metrics.saveToFile(activeMetricsPath)
            )
        }
    } catch (error: unknown) {
        teardownFailed = true
        logShutdownError(label, error)
    } finally {
        params.detachSignals?.()
        await flushAgentIssues().catch(() => undefined)
        await runCheckedStep('vector manager teardown', () => teardownVectorManagers(runtime))
        await runCheckedStep('database close', () => {
            closeDatabases()
        })
        // [INTENT] Preserve any non-zero exit code set earlier, and fail closed (1) if teardown errored.
        const code = teardownFailed ? 1 : typeof process.exitCode === 'number' ? process.exitCode : 0
        process.exit(code)
    }
}

export function registerConfigChangeListener(params: {
    configManager: { on: (event: 'changed', listener: (cfg: DynamicConfig) => void) => unknown }
    options: ServerOptions
    allowedIoRoots: string[]
    baseConfig: ToolHandlerConfig
    customToolHandlerConfig: ToolHandlerConfig
}): void {
    const { configManager, allowedIoRoots, baseConfig, customToolHandlerConfig } = params
    configManager.on('changed', (newConfig: DynamicConfig) => {
        clearBriefingAssuranceCache()
        const isNetwork =
            params.options.transport === 'http' ||
            params.options.statelessHttp === true ||
            isEffectiveNetworkTransport(baseConfig.runtime)
        const nextBriefing = resolveActiveBriefingConfig(
            newConfig.briefingConfig,
            allowedIoRoots,
            undefined,
            isNetwork
        )
        baseConfig.filterConfig = newConfig.toolFilterConfig
        baseConfig.briefingConfig = nextBriefing
        customToolHandlerConfig.filterConfig = newConfig.toolFilterConfig
        customToolHandlerConfig.briefingConfig = nextBriefing
        // [INVARIANT] Mirror the reloaded config exactly, clearing removed fields without POJO delete.
        for (const target of [baseConfig, customToolHandlerConfig]) {
            target.defaultProjectNumber = nextBriefing.defaultProjectNumber
            target.defaultWorkspaceId = nextBriefing.defaultWorkspaceId
            target.projectRegistry = nextBriefing.projectRegistry
            target.codemodeInternalFullAccess = newConfig.codemodeInternalFullAccess
        }
        const dbScope = baseConfig.runtime?.dbScopeConfig
        if (dbScope !== null && dbScope !== undefined) {
            dbScope.defaultProjectNumber = nextBriefing.defaultProjectNumber
            dbScope.defaultWorkspaceId = nextBriefing.defaultWorkspaceId
            dbScope.projectRegistry = nextBriefing.projectRegistry
        }
        for (const uri of [
            'memory://briefing',
            'memory://tools/available',
            'memory://instructions',
            'memory://help',
        ]) {
            void Promise.resolve(globalSubscriptionManager.notifyResourceUpdated(uri)).catch(
                (error: unknown) => {
                    logger.debug('Failed to send config resource updated notification to MCP client', {
                        module: 'McpServer',
                        uri,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
            )
        }
        for (const method of ['notifications/tools/list_changed', 'notifications/resources/list_changed']) {
            void Promise.resolve(globalSubscriptionManager.broadcastNotification(method)).catch((error: unknown) => {
                logger.debug('Failed to send list_changed notifications to MCP client', {
                    module: 'McpServer',
                    error: error instanceof Error ? error.message : String(error),
                })
            })
        }
    })
}

function wireStdioTransportCloseAndSignals(
    stdioTransport: StdioServerTransport,
    params: {
        configManager: GracefulShutdownParams['configManager']
        runtime: GracefulShutdownParams['runtime']
        shutdownMetrics: (() => Promise<void>) | undefined
        activeMetricsPath: string | undefined
        closeDatabases: () => void
    }
): () => void {
    let stdioShutdownStarted = false
    const handleStdioShutdown = (): void => {
        if (stdioShutdownStarted) return
        stdioShutdownStarted = true
        executeGracefulShutdown({
            label: 'stdio shutdown',
            configManager: params.configManager,
            runtime: params.runtime,
            shutdownMetrics: params.shutdownMetrics,
            activeMetricsPath: params.activeMetricsPath,
            closeDatabases: params.closeDatabases,
            detachSignals: () => {
                process.off('SIGINT', handleStdioShutdown)
                process.off('SIGTERM', handleStdioShutdown)
            },
        }).catch((error: unknown) => {
            logShutdownError('stdio shutdown', error)
            process.exit(1)
        })
    }

    // [INVARIANT] Bind `stdioTransport.onclose` BEFORE `server.connect(stdioTransport)` so
    // Protocol.connect wraps and preserves graceful shutdown on stdin EOF.
    const previousOnClose = stdioTransport.onclose
    stdioTransport.onclose = (): void => {
        previousOnClose?.()
        handleStdioShutdown()
    }

    return () => {
        process.on('SIGINT', handleStdioShutdown)
        process.on('SIGTERM', handleStdioShutdown)
    }
}

export async function startSelectedTransport(params: {
    options: ServerOptions
    getServerInstance: () => McpServer
    runtime: GracefulShutdownParams['runtime']
    configManager: GracefulShutdownParams['configManager']
    customToolHandlerConfig?: ToolHandlerConfig | undefined
    shutdownMetrics: (() => Promise<void>) | undefined
    activeMetricsPath: string | undefined
    closeDatabases: () => void
}): Promise<void> {
    const {
        options,
        getServerInstance,
        runtime,
        configManager,
        customToolHandlerConfig,
        shutdownMetrics,
        activeMetricsPath,
        closeDatabases,
    } = params
    if (options.transport === 'stdio') {
        const stdioTransport = new StdioServerTransport()
        const server = getServerInstance()
        const attachSignals = wireStdioTransportCloseAndSignals(stdioTransport, {
            configManager,
            runtime,
            shutdownMetrics,
            activeMetricsPath,
            closeDatabases,
        })
        await server.connect(stdioTransport)
        attachSignals()
        globalSubscriptionManager.registerServer('stdio', server)
        logger.info('MCP server started on stdio', { module: 'McpServer' })
        return
    }

    const httpTransportConfig = buildHttpTransportConfig(options)
    if (customToolHandlerConfig !== undefined) {
        httpTransportConfig.getDefaultRequestContext = () => ({
            agentHealing:
                options.agentHealing !== false && customToolHandlerConfig.agentHealing !== false,
            // [BOUNDARY] Unconditional tombstone (even when projectRegistry is undefined) blocks ALS consumers from falling back to disk config under HTTP transport.
            hasProjectRegistry: true,
            projectRegistry: customToolHandlerConfig.projectRegistry,
            networkTransport: true,
        })
    }
    const httpTransport = new HttpTransport(httpTransportConfig)
    await httpTransport.start(getServerInstance, runtime)

    let httpShutdownStarted = false
    const handleHttpShutdown = (): void => {
        if (httpShutdownStarted) return
        httpShutdownStarted = true
        executeGracefulShutdown({
            label: 'HTTP shutdown',
            configManager,
            runtime,
            shutdownMetrics,
            stopHttpTransport: () => httpTransport.stop(),
            activeMetricsPath,
            closeDatabases,
            detachSignals: () => {
                process.off('SIGINT', handleHttpShutdown)
                process.off('SIGTERM', handleHttpShutdown)
            },
        }).catch((error: unknown) => {
            logShutdownError('HTTP shutdown', error)
            process.exit(1)
        })
    }
    process.on('SIGINT', handleHttpShutdown)
    process.on('SIGTERM', handleHttpShutdown)
}
