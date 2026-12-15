import * as path from 'node:path'
import type { AuditConfig } from '../audit/index.js'
import type { CliCommandLike, ConfigResolver } from '../utils/config-resolver.js'
import { defaultDbPath } from './default-paths.js'
import { logger } from '../utils/logger.js'
import { parseByteSizeValue } from '../codemode/shared-context-parsers.js'
import type { ServerOptions } from '../server/mcp-server/types.js'
import {
    assertAdditionalTeamDbIsNotSymlink,
    parseAdditionalTeamDbsOption,
    parseAllowedIoRootsOption,
    parseImportanceThresholdOption,
    parseLogLevelOption,
    resolveTransportOption,
} from './server-options-parsers.js'

import {
    buildLifecycleOptionsGroup,
    buildOAuthOptionsGroup,
    collectCliEnvBriefingOverrides,
    collectCliEnvServerBaseline,
    resolveDatabasePaths,
    resolveInstructionLevelOption,
    resolveMaxToolInputElementsOption,
    resolveNonBlankStringOption,
    resolveTeamDefaultRoleOption,
    type CatchConfig,
} from './server-options-groups.js'
import { MAX_BRIEFING_COUNT } from '../handlers/resources/briefing-config.js'
import {
    resolveConfiguredDefaultScope,
    resolveServerHostOption,
    resolveStartupProjectRegistry,
    resolveToolFilterOption,
} from './server-options-scope.js'

export { assertAdditionalTeamDbIsNotSymlink }

function resolveOptionalPathOption(
    resolver: ConfigResolver,
    cliKey: string,
    envKey: string
): string | undefined {
    const val = resolver.resolve(cliKey, envKey)
    if (val === undefined || val === null) return undefined
    if (typeof val !== 'string') {
        throw new Error(`Invalid ${cliKey}: expected string, got ${typeof val}`)
    }
    const trimmed = val.trim()
    if (trimmed === '') {
        if (resolver.isCliProvided(cliKey) || resolver.hasConfigFileKey(cliKey)) {
            throw new Error(`Invalid blank ${cliKey} path.`)
        }
        return undefined
    }
    return path.resolve(process.cwd(), trimmed)
}

/**
 * [INTENT] `briefingCopilot` historically read `BRIEFING_COPILOT_REVIEWS`; accept the key-aligned
 * `BRIEFING_COPILOT` too. The legacy name wins when both are non-blank (no behavior change).
 */
function resolveCopilotEnvKey(env: NodeJS.ProcessEnv): string {
    const legacy = env['BRIEFING_COPILOT_REVIEWS']
    if (legacy !== undefined && legacy.trim() !== '') return 'BRIEFING_COPILOT_REVIEWS'
    const aligned = env['BRIEFING_COPILOT']
    return aligned !== undefined && aligned.trim() !== '' ? 'BRIEFING_COPILOT' : 'BRIEFING_COPILOT_REVIEWS'
}

function resolveBriefingPrCount(resolver: ConfigResolver): number {
    // [INVARIANT] Primary `briefingPrs` beats legacy `briefingPrCount` on CLI and config file.
    if (resolver.isCliProvided('briefingPrs')) {
        return resolver.resolveInt('briefingPrs', undefined, 0, MAX_BRIEFING_COUNT) ?? 0
    }
    if (resolver.isCliProvided('briefingPrCount')) {
        return resolver.resolveInt('briefingPrCount', undefined, 0, MAX_BRIEFING_COUNT) ?? 0
    }
    const envVal = (resolver.env ?? process.env)['BRIEFING_PR_COUNT']
    if (envVal !== undefined && envVal.trim() !== '') {
        return resolver.resolveInt('briefingPrCount', 'BRIEFING_PR_COUNT', 0, MAX_BRIEFING_COUNT) ?? 0
    }
    if (resolver.hasConfigFileKey('briefingPrs')) {
        return resolver.resolveInt('briefingPrs', undefined, 0, MAX_BRIEFING_COUNT) ?? 0
    }
    return (
        resolver.resolveInt('briefingPrCount', undefined, 0, MAX_BRIEFING_COUNT) ??
        resolver.resolveInt('briefingPrs', 'BRIEFING_PR_COUNT', 0, MAX_BRIEFING_COUNT) ??
        0
    )
}

function buildBriefingConfigOptions(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    defaultProjectNumber: number | undefined,
    defaultWorkspaceId: string | undefined,
    projectRegistry: ServerOptions['projectRegistry']
): NonNullable<ServerOptions['briefingConfig']> {
    const rejectBlankThreshold =
        resolver.isCliProvided('briefingImportanceThreshold') ||
        resolver.hasConfigFileKey('briefingImportanceThreshold')
    return {
        commitCount: catchConfig(() => resolver.resolveInt('briefingCommits', 'BRIEFING_COMMIT_COUNT', 0, MAX_BRIEFING_COUNT) ?? 3, 3),
        entryCount: catchConfig(() => resolver.resolveInt('briefingEntries', 'BRIEFING_ENTRY_COUNT', 0, MAX_BRIEFING_COUNT) ?? 3, 3),
        summaryCount: catchConfig(() => resolver.resolveInt('briefingSummaries', 'BRIEFING_SUMMARY_COUNT', 0, MAX_BRIEFING_COUNT) ?? 1, 1),
        includeTeam: catchConfig(() => resolver.resolveBool('briefingIncludeTeam', 'BRIEFING_INCLUDE_TEAM') ?? false, false),
        issueCount: catchConfig(() => resolver.resolveInt('briefingIssues', 'BRIEFING_ISSUE_COUNT', 0, MAX_BRIEFING_COUNT) ?? 0, 0),
        prCount: catchConfig(() => resolveBriefingPrCount(resolver), 0),
        prStatusBreakdown: catchConfig(() => resolver.resolveBool('briefingPrStatus', 'BRIEFING_PR_STATUS') ?? false, false),
        milestoneCount: catchConfig(() => resolver.resolveInt('briefingMilestones', 'BRIEFING_MILESTONE_COUNT', 0, MAX_BRIEFING_COUNT) ?? 3, 3),
        rulesFilePath: catchConfig(() => resolveOptionalPathOption(resolver, 'rulesFile', 'RULES_FILE_PATH'), undefined),
        skillsDirPath: catchConfig(() => resolveOptionalPathOption(resolver, 'skillsDir', 'SKILLS_DIR_PATH'), undefined),
        workflowCount: catchConfig(() => resolver.resolveInt('briefingWorkflows', 'BRIEFING_WORKFLOW_COUNT', 0, MAX_BRIEFING_COUNT) ?? 0, 0),
        workflowStatusBreakdown: catchConfig(() => resolver.resolveBool('briefingWorkflowStatus', 'BRIEFING_WORKFLOW_STATUS') ?? false, false),
        copilotReviews: catchConfig(
            () => resolver.resolveBool('briefingCopilot', resolveCopilotEnvKey(resolver.env ?? process.env)) ?? false,
            false
        ),
        graphPivots: catchConfig(() => resolver.resolveBool('briefingGraph', 'BRIEFING_GRAPH') ?? true, true),
        insights: catchConfig(() => resolver.resolveBool('briefingInsights', 'BRIEFING_INSIGHTS') ?? true, true),
        workflowSummary: catchConfig(() => resolveNonBlankStringOption(resolver, 'workflowSummary', 'MEMORY_JOURNAL_WORKFLOW_SUMMARY'), undefined),
        defaultProjectNumber,
        defaultWorkspaceId,
        projectRegistry,
        briefingImportanceThreshold: catchConfig(
            () =>
                parseImportanceThresholdOption(
                    resolver.resolve(
                        'briefingImportanceThreshold',
                        'BRIEFING_IMPORTANCE_THRESHOLD'
                    ),
                    'briefingImportanceThreshold',
                    0.3,
                    { rejectBlank: rejectBlankThreshold }
                ),
            0.3
        ),
    }
}

function resolveEnvironmentOverrides(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): {
    envUpdates: Record<string, string>
    logLevel: ReturnType<typeof parseLogLevelOption> | undefined
    codemodeMaxResultSize: number | undefined
    authScopes: string | undefined
} {
    const envUpdates: Record<string, string> = {}
    const rejectBlankMaxResult =
        resolver.isCliProvided('codemodeMaxResultSize') ||
        (resolver.hasConfigFileKey('codemodeMaxResultSize') &&
            ((resolver.env ?? process.env)['CODE_MODE_MAX_RESULT_SIZE']?.trim() ?? '') === '')
    const codemodeMaxResultSize = catchConfig(() => {
        const raw = resolver.resolveStringOrNumber(
            'codemodeMaxResultSize',
            'CODE_MODE_MAX_RESULT_SIZE'
        )
        if (raw === undefined || raw === null) return undefined
        if (typeof raw === 'string' && raw.trim() === '') {
            if (rejectBlankMaxResult) throw new Error('Invalid blank --codemode-max-result-size.')
            return undefined
        }
        const parsed = parseByteSizeValue(raw)
        if (parsed === undefined) {
            throw new Error(
                `Invalid codemodeMaxResultSize '${String(raw)}'. Expected a positive byte count or size string (e.g. '64kb', '2mb').`
            )
        }
        return Math.min(parsed, 50 * 1024 * 1024)
    }, undefined)
    if (codemodeMaxResultSize !== undefined) {
        envUpdates['CODE_MODE_MAX_RESULT_SIZE'] = String(codemodeMaxResultSize)
    }

    const metricsPort = catchConfig(
        () => resolver.resolveStringOrNumber('metricsPort', 'MJ_METRICS_PORT'),
        undefined
    )
    if (metricsPort !== undefined && String(metricsPort).trim() !== '') {
        envUpdates['MJ_METRICS_PORT'] = String(metricsPort).trim()
    }

    const rejectBlankAuthScopes =
        resolver.isCliProvided('authScopes') ||
        (resolver.hasConfigFileKey('authScopes') &&
            ((resolver.env ?? process.env)['MCP_AUTH_SCOPES']?.trim() ?? '') === '')
    const authScopes = catchConfig(() => {
        const val = resolver.resolveString('authScopes', 'MCP_AUTH_SCOPES')
        if (val === undefined) return undefined
        if (val.trim() === '') {
            if (rejectBlankAuthScopes) throw new Error('Invalid blank --auth-scopes.')
            return undefined
        }
        return val
    }, undefined)
    if (authScopes !== undefined) {
        envUpdates['MCP_AUTH_SCOPES'] = authScopes.trim()
    }

    const logLevel = catchConfig(
        () => parseLogLevelOption(resolver.resolve('logLevel', 'LOG_LEVEL')),
        undefined
    )
    return {
        envUpdates,
        logLevel,
        codemodeMaxResultSize,
        authScopes: authScopes?.trim(),
    }
}

function parseAuditLogPathOption(val: unknown): string {
    if (typeof val !== 'string') {
        throw new Error(`Invalid --audit-log: expected string path, got ${typeof val}.`)
    }
    const trimmed = val.trim()
    if (trimmed === '') {
        throw new Error('Invalid blank --audit-log path.')
    }
    return trimmed
}

function buildAuditConfigOption(resolver: ConfigResolver, catchConfig: CatchConfig): AuditConfig | undefined {
    const auditLogPath = catchConfig(
        () =>
            resolver.resolve<string>('auditLog', 'AUDIT_LOG_PATH', parseAuditLogPathOption) ??
            resolver.resolve<string>('auditLog', 'MEMORY_JOURNAL_AUDIT_LOG', parseAuditLogPathOption),
        undefined
    )
    if (!auditLogPath) return undefined
    return {
        enabled: true,
        logPath: auditLogPath,
        redact: catchConfig(() => resolver.resolveBool('auditRedact', 'AUDIT_REDACT') ?? true, true),
        auditReads: catchConfig(() => resolver.resolveBool('auditReads', 'AUDIT_READS') ?? false, false),
        maxSizeBytes: catchConfig(() => resolver.resolveInt('auditLogMaxSize', 'AUDIT_LOG_MAX_SIZE', 1024, 1024 * 1024 * 1024) ?? 10485760, 10485760),
    }
}

function resolveRawWithWhitespaceEnvGuard(
    resolver: ConfigResolver,
    key: string,
    envKey: string
): unknown {
    if (!resolver.isCliProvided(key)) {
        const rawEnv = (resolver.env ?? process.env)[envKey]
        if (rawEnv !== undefined && rawEnv !== '' && rawEnv.trim() === '') {
            return rawEnv
        }
    }
    return resolver.resolve(key, envKey)
}

function hasExplicitCliOrConfigWithoutEnv(
    resolver: ConfigResolver,
    key: string,
    envKey: string
): boolean {
    if (resolver.isCliProvided(key)) return true
    const rawEnv = (resolver.env ?? process.env)[envKey]
    if (rawEnv !== undefined && rawEnv !== '') return true
    return resolver.hasConfigFileKey(key)
}

function buildPathListOptionsGroup(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): {
    additionalTeamDbs: Record<string, string> | undefined
    allowedIoRoots: string[] | undefined
} {
    return {
        additionalTeamDbs: catchConfig(
            () =>
                parseAdditionalTeamDbsOption(
                    resolveRawWithWhitespaceEnvGuard(
                        resolver,
                        'additionalTeamDbs',
                        'ADDITIONAL_TEAM_DBS'
                    ),
                    {
                        rejectBlank: hasExplicitCliOrConfigWithoutEnv(
                            resolver,
                            'additionalTeamDbs',
                            'ADDITIONAL_TEAM_DBS'
                        ),
                    }
                ),
            undefined
        ),
        allowedIoRoots: catchConfig(
            () =>
                parseAllowedIoRootsOption(
                    resolveRawWithWhitespaceEnvGuard(
                        resolver,
                        'allowedIoRoots',
                        'ALLOWED_IO_ROOTS'
                    ),
                    {
                        rejectBlank: hasExplicitCliOrConfigWithoutEnv(
                            resolver,
                            'allowedIoRoots',
                            'ALLOWED_IO_ROOTS'
                        ),
                    }
                ),
            undefined
        ),
    }
}

function assembleServerOptions(params: {
    resolver: ConfigResolver
    catchConfig: CatchConfig
    transport: 'stdio' | 'http'
    statelessHttp: boolean
    host: string | undefined
    db: string | undefined
    testDb: string | undefined
    teamDb: string | undefined
    testTeamDb: string | undefined
    instructionLevel: 'essential' | 'detailed' | 'full' | undefined
    projectRegistry: ServerOptions['projectRegistry']
    defaultWorkspaceId: string | undefined
    defaultProjectNumber: number | undefined
    toolFilter: string | undefined
    pathListGroup: ReturnType<typeof buildPathListOptionsGroup>
    briefingConfig: NonNullable<ServerOptions['briefingConfig']>
    briefingOverrides: ServerOptions['briefingOverrides']
    cliEnvBaseline: NonNullable<ServerOptions['cliEnvBaseline']>
}): ServerOptions {
    const {
        resolver, catchConfig, transport, statelessHttp, host, db, testDb, teamDb, testTeamDb,
        instructionLevel, projectRegistry, defaultWorkspaceId, defaultProjectNumber,
        toolFilter, pathListGroup, briefingConfig, briefingOverrides, cliEnvBaseline,
    } = params
    return {
        transport,
        port: catchConfig(() => resolver.resolveInt('port', 'PORT', 1, 65535) ?? 3000, 3000),
        host,
        statelessHttp,
        dbPath: db ?? defaultDbPath,
        testDbPath: testDb,
        teamDbPath: teamDb,
        testTeamDbPath: testTeamDb,
        teamDefaultRole: resolveTeamDefaultRoleOption(resolver, catchConfig),
        teamAdmin: catchConfig(() => resolveNonBlankStringOption(resolver, 'teamAdmin', 'TEAM_ADMIN'), undefined),
        toolFilter,
        defaultProjectNumber,
        defaultWorkspaceId,
        autoRebuildIndex: catchConfig(() => resolver.resolveBool('autoRebuildIndex', 'AUTO_REBUILD_INDEX') ?? false, false),
        autoUpgradeVectors: catchConfig(() => resolver.resolveBool('autoUpgradeVectors', 'AUTO_UPGRADE_VECTORS') ?? false, false),
        codemodeInternalFullAccess: catchConfig(() => resolver.resolveBool('codemodeInternalFullAccess', 'CODEMODE_INTERNAL_FULL_ACCESS') ?? false, false),
        projectRegistry,
        ...pathListGroup,
        briefingConfig,
        ...(briefingOverrides !== undefined ? { briefingOverrides } : {}),
        cliEnvBaseline,
        auditConfig: buildAuditConfigOption(resolver, catchConfig),
        embeddingModel: catchConfig(() => resolveNonBlankStringOption(resolver, 'embeddingModel', 'EMBEDDING_MODEL'), undefined),
        ...(instructionLevel !== undefined ? { instructionLevel } : {}),
        configFilePath: catchConfig(() => resolver.loadedConfigPath, undefined),
        maxToolInputElements: resolveMaxToolInputElementsOption(resolver, catchConfig),
        agentHealing: catchConfig(() => resolver.resolveBool('agentHealing', 'MCP_AGENT_HEALING') ?? true, true),
        ...buildOAuthOptionsGroup(resolver, catchConfig),
        ...buildLifecycleOptionsGroup(resolver, catchConfig),
    }
}

function resolveServerOptionsCore(
    activeResolver: ConfigResolver,
    command: CliCommandLike,
    catchConfig: CatchConfig,
    transport: 'http' | 'stdio',
    statelessHttp: boolean,
    isNetworkTransport: boolean,
    buildOptions?: { preValidatedProjectRegistry?: ServerOptions['projectRegistry'] }
): {
    serverOptions: ServerOptions
    db: string | undefined
    teamDb: string | undefined
    host: string | undefined
    envUpdates: Record<string, string>
    logLevel: ReturnType<typeof parseLogLevelOption> | undefined
    codemodeMaxResultSize: number | undefined
    authScopes: string | undefined
} {
    const host = resolveServerHostOption(activeResolver, catchConfig)
    const { db, testDb, teamDb, testTeamDb } = resolveDatabasePaths(activeResolver, catchConfig)
    const { envUpdates, logLevel, codemodeMaxResultSize, authScopes } = resolveEnvironmentOverrides(activeResolver, catchConfig)
    const instructionLevel = resolveInstructionLevelOption(activeResolver, catchConfig)
    const pathListGroup = buildPathListOptionsGroup(activeResolver, catchConfig)
    const httpAllowedRoots = isNetworkTransport ? (pathListGroup.allowedIoRoots ?? []) : undefined
    const { projectRegistry, cliEnvProjectRegistry, unfilteredProjectRegistry } =
        resolveStartupProjectRegistry(activeResolver, catchConfig, buildOptions, envUpdates, httpAllowedRoots)
    const { defaultWorkspaceId, defaultProjectNumber } = resolveConfiguredDefaultScope(
        activeResolver,
        command,
        catchConfig,
        projectRegistry,
        { unfilteredProjectRegistry, isHttpTransport: isNetworkTransport }
    )
    const toolFilter = resolveToolFilterOption(activeResolver, catchConfig)
    const briefingConfig = buildBriefingConfigOptions(
        activeResolver,
        catchConfig,
        defaultProjectNumber,
        defaultWorkspaceId,
        projectRegistry
    )
    const briefingOverrides = collectCliEnvBriefingOverrides(activeResolver, briefingConfig)
    const cliEnvBaseline = collectCliEnvServerBaseline(activeResolver, command, {
        toolFilter,
        defaultWorkspaceId,
        defaultProjectNumber,
        projectRegistry: cliEnvProjectRegistry,
        briefingOverrides,
    })
    const serverOptions = assembleServerOptions({
        resolver: activeResolver, catchConfig, transport, statelessHttp, host, db, testDb, teamDb, testTeamDb,
        instructionLevel, projectRegistry, defaultWorkspaceId, defaultProjectNumber,
        toolFilter, pathListGroup, briefingConfig, briefingOverrides, cliEnvBaseline,
    })
    return { serverOptions, db, teamDb, host, envUpdates, logLevel, codemodeMaxResultSize, authScopes }
}

export function buildServerOptions(
    resolver: ConfigResolver,
    options: Record<string, unknown> & { team?: boolean | undefined },
    command: CliCommandLike,
    configErrors: string[],
    buildOptions?: { preValidatedProjectRegistry?: ServerOptions['projectRegistry']; applyEnvUpdates?: boolean }
): {
    serverOptions: ServerOptions
    dumpConfigPayload: Record<string, unknown>
    envUpdates: Record<string, string>
    logLevel: ReturnType<typeof parseLogLevelOption> | undefined
    transport: string
    db: string | undefined
    teamDb?: string | undefined
    host?: string | undefined
} {
    const catchConfig: CatchConfig = <T>(fn: () => T, fallback: T): T => {
        try {
            return fn()
        } catch (e) {
            configErrors.push(e instanceof Error ? e.message : String(e))
            return fallback
        }
    }

    const transport = resolveTransportOption(resolver, catchConfig)
    const statelessHttp = catchConfig(() => resolver.resolveBool('stateless', 'STATELESS') ?? false, false)
    const isNetworkTransport = transport === 'http' || statelessHttp
    const activeResolver =
        isNetworkTransport && !resolver.isExplicitConfig ? resolver.cloneWithoutConfigFile() : resolver

    const { serverOptions, db, teamDb, host, envUpdates, logLevel, codemodeMaxResultSize, authScopes } =
        resolveServerOptionsCore(
            activeResolver, command, catchConfig, transport, statelessHttp, isNetworkTransport, buildOptions
        )

    const dumpConfigPayload: Record<string, unknown> = {
        ...serverOptions,
        ...(logLevel !== undefined ? { logLevel } : {}),
        ...(codemodeMaxResultSize !== undefined ? { codemodeMaxResultSize } : {}),
        ...(authScopes !== undefined ? { authScopes } : {}),
    }

    if (buildOptions?.applyEnvUpdates !== false && options['dumpConfig'] !== true && configErrors.length === 0) {
        const targetEnv = resolver.env ?? process.env
        for (const [envKey, envVal] of Object.entries(envUpdates)) {
            targetEnv[envKey] = envVal
        }
        if (logLevel !== undefined) logger.setLevel(logLevel)
    }
    return { serverOptions, dumpConfigPayload, envUpdates, logLevel, transport, db, teamDb, host }
}
