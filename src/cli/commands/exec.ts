import type { Command } from 'commander'
import { initializeDependencies } from '../../server/mcp-server/initialization.js'
import { buildBaseToolConfig, closeServerResources, teardownVectorManagers } from '../../server/mcp-server/core-helpers.js'
import { resolveActiveBriefingConfig } from '../../server/mcp-server/tool-registration/register-tools-helpers.js'
import { callTool } from '../../handlers/tools/index.js'
import { disposeCodemodeResources } from '../../handlers/tools/codemode/singleton-state.js'
import { closeCrossTeamAdapters } from '../../handlers/tools/search/cross-team.js'
import { flushAgentIssues } from '../../utils/issue-logger.js'
import type { ToolHandlerConfig } from '../../types/index.js'
import type { ServerContext } from '../../server/mcp-server/types.js'
import { ConfigResolver } from '../../utils/config-resolver.js'
import { findCanonicalRegistryKey } from '../../utils/workspace-resolver.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from '../../utils/write-scope.js'
import { buildServerOptions } from '../server-options-builder.js'
import { dumpConfigAndExit } from '../dump-config.js'
import { type z } from 'zod'
import { execOptionsSchema } from '../schemas.js'
import { readBoundedCliInputFile } from './cli-input-reader.js'
import { formatCliError, writeCliResult } from './cli-output.js'

export const execSchema = execOptionsSchema
type ExecOptions = z.infer<typeof execSchema>

interface PreparedExecConfig {
    serverOptions: ReturnType<typeof buildServerOptions>['serverOptions']
    execWorkspaceId: string | undefined
    explicitDefaultProject: boolean
}

// [SIDE-EFFECT] Mutates `serverOptions.defaultWorkspaceId` and clears `serverOptions.defaultProjectNumber` in place when `--workspace` switches away from the configured default workspace.
function validateExecScope(
    options: ExecOptions,
    command: Command,
    serverOptions: PreparedExecConfig['serverOptions'],
    configErrors: string[]
): { execWorkspaceId: string | undefined; explicitDefaultProject: boolean } {
    if (options.workspace?.trim() === '') {
        configErrors.push("Invalid --workspace '': expected a non-empty workspace identifier.")
    } else if (options.workspace !== undefined && isForbiddenProjectKey(options.workspace)) {
        configErrors.push("Invalid --workspace: forbidden identifier, control characters, or exceeds 255 characters.")
    }
    if (options.defaultWorkspaceId?.trim() === '') {
        configErrors.push("Invalid --default-workspace-id '': expected a non-empty workspace identifier.")
    } else if (options.defaultWorkspaceId !== undefined && isForbiddenProjectKey(options.defaultWorkspaceId)) {
        configErrors.push("Invalid --default-workspace-id: forbidden identifier, control characters, or exceeds 255 characters.")
    }
    if (options.workspace?.trim() === '*' || options.defaultWorkspaceId?.trim() === '*') {
        configErrors.push("Wildcard '*' is not allowed for --workspace or --default-workspace-id.")
    }
    const execWorkspaceId =
        options.workspace !== undefined && options.workspace.trim() !== ''
            ? options.workspace.trim()
            : undefined
    const explicitDefaultProject =
        options.defaultProject !== undefined ||
        command.getOptionValueSource('defaultProject') === 'cli'
    if (execWorkspaceId !== undefined && execWorkspaceId !== '*') {
        const prevDefaultWs = serverOptions.defaultWorkspaceId
        serverOptions.defaultWorkspaceId = execWorkspaceId
        if (!explicitDefaultProject && execWorkspaceId.toLowerCase() !== prevDefaultWs?.trim().toLowerCase()) {
            serverOptions.defaultProjectNumber = undefined
        }
        const preCheckProj =
            options.defaultProject ??
            (explicitDefaultProject ? serverOptions.defaultProjectNumber : undefined)
        if (preCheckProj !== undefined) {
            try {
                pairStoredScope(execWorkspaceId, preCheckProj, activeProjectRegistry(serverOptions.projectRegistry))
            } catch (err) {
                configErrors.push(err instanceof Error ? err.message : String(err))
            }
        }
    }
    return { execWorkspaceId, explicitDefaultProject }
}

async function prepareExecServerOptions(
    options: ExecOptions,
    command: Command
): Promise<PreparedExecConfig | null> {
    let resolver: ConfigResolver
    const configErrors: string[] = []
    try {
        resolver = new ConfigResolver(command, options, options.config)
    } catch (err) {
        configErrors.push(err instanceof Error ? err.message : String(err))
        resolver = new ConfigResolver(command, {}, undefined, { skipConfigFile: true })
    }
    const { serverOptions, dumpConfigPayload } = buildServerOptions(resolver, options, command, configErrors)
    const { execWorkspaceId, explicitDefaultProject } = validateExecScope(
        options,
        command,
        serverOptions,
        configErrors
    )
    if (configErrors.length > 0) {
        process.stderr.write('Startup Configuration Errors:\n')
        configErrors.forEach((err) => process.stderr.write(` - ${formatCliError(err)}\n`))
        process.exit(1)
    }
    // Override config-sourced test databases for exec unless explicitly passed on the CLI
    if (options.testDb === undefined) serverOptions.testDbPath = undefined
    if (options.testTeamDb === undefined) serverOptions.testTeamDbPath = undefined
    if (options.dumpConfig === true) {
        dumpConfigPayload['defaultWorkspaceId'] = serverOptions.defaultWorkspaceId
        dumpConfigPayload['defaultProjectNumber'] = serverOptions.defaultProjectNumber
        dumpConfigPayload['testDbPath'] = serverOptions.testDbPath
        dumpConfigPayload['testTeamDbPath'] = serverOptions.testTeamDbPath
        await dumpConfigAndExit(dumpConfigPayload)
        return null
    }
    return { serverOptions, execWorkspaceId, explicitDefaultProject }
}

function readExecScriptOrExit(scriptPath: string): string {
    try {
        return readBoundedCliInputFile(scriptPath, 'script')
    } catch (err) {
        process.stderr.write(`Failed to read script: ${formatCliError(err)}\n`)
        process.exit(1)
    }
}

function buildExecToolConfig(
    context: ServerContext,
    serverOptions: PreparedExecConfig['serverOptions'],
    options: ExecOptions,
    execWorkspaceId: string | undefined,
    explicitDefaultProject: boolean
): ToolHandlerConfig {
    const currentConfig = context.configManager.getConfig()
    const briefingConfig = resolveActiveBriefingConfig(
        currentConfig.briefingConfig,
        context.allowedIoRoots
    )
    const effectiveRegistry = serverOptions.projectRegistry ?? briefingConfig.projectRegistry
    let resolvedDefaultProj = serverOptions.defaultProjectNumber ?? briefingConfig.defaultProjectNumber
    if (execWorkspaceId !== undefined) {
        const canonicalExecWs = findCanonicalRegistryKey(execWorkspaceId, effectiveRegistry) ?? execWorkspaceId
        const registryExecProj = effectiveRegistry?.[canonicalExecWs]?.project_number
        const briefingMatchesExecWs =
            briefingConfig.defaultWorkspaceId?.trim().toLowerCase() === canonicalExecWs.toLowerCase()
        resolvedDefaultProj = explicitDefaultProject
            ? (options.defaultProject ?? serverOptions.defaultProjectNumber)
            : (serverOptions.defaultProjectNumber ??
                  registryExecProj ??
                  (briefingMatchesExecWs ? briefingConfig.defaultProjectNumber : undefined))
        if (resolvedDefaultProj !== undefined) {
            pairStoredScope(canonicalExecWs, resolvedDefaultProj, activeProjectRegistry(effectiveRegistry))
        }
    }
    const customToolHandlerConfig: ToolHandlerConfig = {
        ...buildBaseToolConfig(
            serverOptions,
            context.runtime,
            context.allowedIoRoots,
            currentConfig.toolFilterConfig
        ),
        defaultProjectNumber: resolvedDefaultProj,
        defaultWorkspaceId:
            execWorkspaceId ?? serverOptions.defaultWorkspaceId ?? briefingConfig.defaultWorkspaceId,
        projectRegistry: effectiveRegistry,
        briefingConfig,
    }
    return customToolHandlerConfig
}

async function cleanupExecResources(context: ServerContext): Promise<boolean> {
    let teardownFailed = false
    const runStep = (name: string, fn: () => void): void => {
        try {
            fn()
        } catch (err: unknown) {
            teardownFailed = true
            process.stderr.write(`Exec teardown warning (${name}): ${formatCliError(err)}\n`)
        }
    }
    const runAsyncStep = async (name: string, fn: () => Promise<void>): Promise<void> => {
        try {
            await fn()
        } catch (err: unknown) {
            teardownFailed = true
            process.stderr.write(`Exec teardown warning (${name}): ${formatCliError(err)}\n`)
        }
    }

    runStep('stopBackgroundTasks', () => {
        context.runtime.stopBackgroundTasks?.()
    })
    runStep('configManager.close', () => {
        context.configManager.close()
    })
    const asyncTeardown: Promise<void>[] = [runAsyncStep('flushAgentIssues', flushAgentIssues)]
    if (context.runtime.auditLogger) {
        const auditLogger = context.runtime.auditLogger
        asyncTeardown.push(runAsyncStep('auditLogger.close', () => auditLogger.close()))
    }
    if (context.activeMetricsPath) {
        const metricsPath = context.activeMetricsPath
        asyncTeardown.push(
            runAsyncStep('metrics.saveToFile', () => context.runtime.metrics.saveToFile(metricsPath))
        )
    }
    await Promise.all(asyncTeardown)
    runStep('disposeCodemodeResources', () => {
        disposeCodemodeResources()
    })
    await runAsyncStep('teardownVectorManagers', () => teardownVectorManagers(context.runtime))
    runStep('closeServerResources', () => {
        closeServerResources([context.db, context.testDb, context.teamDb, context.testTeamDb])
    })
    runStep('closeCrossTeamAdapters', () => {
        closeCrossTeamAdapters()
    })
    return teardownFailed
}

export async function execAction(scriptPath: string, options: ExecOptions, command: Command): Promise<void> {
    const prepared = await prepareExecServerOptions(options, command)
    if (prepared === null) return
    const { serverOptions, execWorkspaceId, explicitDefaultProject } = prepared
    const scriptContent = readExecScriptOrExit(scriptPath)
    const context = await initializeDependencies(serverOptions)

    let exitCode = 0
    let shuttingDown = false
    const onSignal = (signal: NodeJS.Signals): void => {
        if (shuttingDown) return
        shuttingDown = true
        void cleanupExecResources(context).then((teardownFailed) => {
            process.exit(teardownFailed ? 1 : signal === 'SIGINT' ? 130 : 143)
        })
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
        const customToolHandlerConfig = buildExecToolConfig(
            context,
            serverOptions,
            options,
            execWorkspaceId,
            explicitDefaultProject
        )
        const execProjectNumber =
            options.defaultProject ??
            (execWorkspaceId !== undefined ? customToolHandlerConfig.defaultProjectNumber : undefined)
        const result = await callTool(
            'mj_execute_code',
            {
                code: scriptContent,
                ...(execWorkspaceId !== undefined ? { workspace_id: execWorkspaceId } : {}),
                ...(execProjectNumber !== undefined ? { project_number: execProjectNumber } : {}),
            },
            context.db,
            context.vectorManager,
            context.github,
            customToolHandlerConfig,
            undefined,
            context.teamDb ?? undefined,
            context.teamVectorManager ?? undefined
        )
        if (typeof result === 'object' && result !== null && 'success' in result && result.success === false) {
            exitCode = 1
        }
        const execSummary =
            exitCode === 0
                ? 'Execution completed (status: success).'
                : 'Execution failed (status: error).'
        if (exitCode !== 0 && options.json === false) {
            const errDetail =
                typeof result === 'object' &&
                result !== null &&
                'error' in result &&
                typeof result.error === 'string' &&
                result.error.trim() !== ''
                    ? ` (${formatCliError(result.error)})`
                    : ''
            process.stderr.write(`Execution failed (status: error)${errDetail}.\n`)
        } else {
            writeCliResult(result, options.json, execSummary)
        }
    } catch (error) {
        process.stderr.write(`Execution failed: ${formatCliError(error)}\n`)
        exitCode = 1
    } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        if (!shuttingDown) {
            const teardownFailed = await cleanupExecResources(context)
            if (teardownFailed) exitCode = 1
        }
    }
    if (!shuttingDown) {
        process.exitCode = exitCode
    }
}
