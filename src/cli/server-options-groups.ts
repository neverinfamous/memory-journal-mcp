import * as path from 'node:path'
import { z } from 'zod'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import type { ServerOptions } from '../server/mcp-server/types.js'
import type {
    BriefingConfigurableKey,
    ConfigCliEnvBaseline,
} from '../utils/config-manager-helpers.js'
import type { CliCommandLike, ConfigResolver } from '../utils/config-resolver.js'
import { isPlaceholderAuthToken } from '../utils/security-utils.js'
import { defaultDbPath, defaultTeamDbPath } from './default-paths.js'
import { isSafeCliPath } from '../utils/config-file-safety.js'
import { parseImportanceThresholdOption } from './server-options-parsers.js'
import { resolveCorsOriginsOption, resolveOAuthJwksUriOption } from './server-options-scope.js'
import { resolvePublicOriginOption } from './server-options-paths.js'

export type CatchConfig = <T>(fn: () => T, fallback: T) => T

const teamDefaultRoleSchema = z.enum(['admin', 'member', 'viewer', 'denied'])
export type TeamDefaultRole = z.infer<typeof teamDefaultRoleSchema>

export { CANONICAL_SERVER_ENV_KEYS } from './server-env-keys.js'

function resolveValidatedDatabaseKey(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    cliKey: string,
    envKey?: string,
    fallback?: string
): string | undefined {
    const label = resolver.isCliProvided(cliKey)
        ? `--${cliKey.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
        : cliKey
    return catchConfig(() => {
        const val = resolver.resolve(cliKey, envKey)
        if (val === undefined) return fallback
        if (typeof val !== 'string') {
            throw new Error(`Invalid ${label}: expected string path, got ${typeof val}.`)
        }
        if (val !== ':memory:' && val.trim() !== '' && !isSafeCliPath(val)) {
            throw new Error(`Invalid unsafe ${label} database path.`)
        }
        const trimmed = val.trim()
        if (trimmed === '') {
            throw new Error(`Invalid blank ${label} database path.`)
        }
        return trimmed
    }, fallback)
}

function resolvePrimaryDatabasePath(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    primaryKey: string,
    aliasKey: string,
    envKey: string,
    configPathKey: string,
    defaultPath: string | undefined
): string | undefined {
    if (resolver.isCliProvided(primaryKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, primaryKey, undefined, defaultPath)
    }
    if (resolver.isCliProvided(aliasKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, aliasKey, undefined, defaultPath)
    }
    const rawEnv = (resolver.env ?? process.env)[envKey]
    // [INVARIANT] Whitespace-only DB path env vars intentionally fall through to config/default.
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
        return resolveValidatedDatabaseKey(resolver, catchConfig, primaryKey, envKey, defaultPath)
    }
    if (resolver.hasConfigFileKey(primaryKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, primaryKey, undefined, defaultPath)
    }
    if (resolver.hasConfigFileKey(aliasKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, aliasKey, undefined, defaultPath)
    }
    if (resolver.hasConfigFileKey(configPathKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, configPathKey, undefined, defaultPath)
    }
    return defaultPath
}

function resolveOptionalDatabasePath(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    cliKey: string,
    envKey: string,
    configPathKey: string
): string | undefined {
    if (resolver.isCliProvided(cliKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, cliKey)
    }
    const rawEnv = (resolver.env ?? process.env)[envKey]
    // [INVARIANT] Whitespace-only DB path env vars intentionally fall through to config/default.
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
        return resolveValidatedDatabaseKey(resolver, catchConfig, cliKey, envKey)
    }
    if (resolver.hasConfigFileKey(cliKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, cliKey)
    }
    if (resolver.hasConfigFileKey(configPathKey)) {
        return resolveValidatedDatabaseKey(resolver, catchConfig, configPathKey)
    }
    return undefined
}

export function resolveDatabasePaths(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): { db: string | undefined; testDb: string | undefined; teamDb: string | undefined; testTeamDb: string | undefined } {
    return {
        db: resolvePrimaryDatabasePath(resolver, catchConfig, 'db', 'database', 'DB_PATH', 'dbPath', defaultDbPath),
        testDb: resolveOptionalDatabasePath(resolver, catchConfig, 'testDb', 'TEST_DB_PATH', 'testDbPath'),
        teamDb: resolvePrimaryDatabasePath(resolver, catchConfig, 'teamDb', 'teamDatabase', 'TEAM_DB_PATH', 'teamDbPath', defaultTeamDbPath),
        testTeamDb: resolveOptionalDatabasePath(resolver, catchConfig, 'testTeamDb', 'TEST_TEAM_DB_PATH', 'testTeamDbPath'),
    }
}

/**
 * Resolves `authToken`, throwing directly on whitespace-only CLI/env/config tokens,
 * empty CLI `--auth-token ""`, and placeholder tokens while treating exact `""` in
 * env/config as unset so downstream HTTP/metrics startup checks fail closed.
 */
export function resolveAuthTokenOption(resolver: ConfigResolver): string | undefined {
    if (resolver.isCliProvided('authToken')) {
        const cliVal = resolver.resolveString('authToken')
        if (cliVal !== undefined) {
            if (cliVal.trim() === '') {
                throw new Error('FATAL: Authentication token cannot be empty or whitespace-only.')
            }
            if (isPlaceholderAuthToken(cliVal)) {
                throw new Error(
                    'FATAL: Default or placeholder authentication token detected. Please configure a secure token.'
                )
            }
            return cliVal
        }
    }
    const rawEnv = (resolver.env ?? process.env)['MCP_AUTH_TOKEN']
    if (rawEnv !== undefined && rawEnv !== '') {
        if (rawEnv.trim() === '') {
            throw new Error('FATAL: Authentication token cannot be whitespace-only.')
        }
        if (isPlaceholderAuthToken(rawEnv)) {
            throw new Error(
                'FATAL: Default or placeholder MCP_AUTH_TOKEN detected. Please configure a secure token.'
            )
        }
        return rawEnv
    }
    // [INVARIANT] Treat exact "" in config like unset MCP_AUTH_TOKEN for stdio/CLI/OAuth-only configs;
    // whitespace-only values and placeholders still fail closed here, and unauthenticated HTTP binds fail in assertHttpBindIsSafe.
    const cfgVal = resolver.resolveString('authToken')
    if (typeof cfgVal === 'string' && cfgVal !== '') {
        if (cfgVal.trim() === '') {
            throw new Error('FATAL: Authentication token cannot be empty or whitespace-only.')
        }
        if (isPlaceholderAuthToken(cfgVal)) {
            throw new Error(
                'FATAL: Default or placeholder authentication token detected in config. Please configure a secure token.'
            )
        }
        return cfgVal
    }
    return undefined
}

export function resolveNonBlankStringOption(
    resolver: ConfigResolver,
    cliKey: string,
    envKey: string
): string | undefined {
    const raw = resolver.resolve(cliKey, envKey)
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') {
        throw new Error(`Invalid ${cliKey}: expected string, got ${typeof raw}`)
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
        if (resolver.isCliProvided(cliKey) || resolver.hasConfigFileKey(cliKey)) {
            throw new Error(`Invalid blank ${cliKey} value.`)
        }
        return undefined
    }
    return trimmed
}

const GITHUB_OWNER_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/

export function resolveDefaultOrgOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): string | undefined {
    return catchConfig(() => {
        const val = resolveNonBlankStringOption(resolver, 'defaultOrg', 'DEFAULT_ORG')
        if (val !== undefined && !GITHUB_OWNER_SLUG_RE.test(val)) {
            throw new Error(
                'Invalid defaultOrg: expected a valid GitHub owner or organization slug (1-39 alphanumeric/hyphen characters).'
            )
        }
        return val
    }, undefined)
}

export function buildOAuthOptionsGroup(resolver: ConfigResolver, catchConfig: CatchConfig): {
    corsOrigins: string[] | undefined
    enableHSTS: boolean
    authToken: string | undefined
    oauthEnabled: boolean
    oauthIssuer: string | undefined
    oauthAudience: string | undefined
    oauthJwksUri: string | undefined
    oauthClockTolerance: number
    allowPlaintextLoopbackOAuth: boolean
    trustProxy: boolean
    publicOrigin: string | undefined
} {
    return {
        corsOrigins: catchConfig(() => resolveCorsOriginsOption(resolver), undefined),
        enableHSTS: catchConfig(() => resolver.resolveBool('enableHsts', 'MCP_ENABLE_HSTS') ?? false, false),
        authToken: catchConfig(() => resolveAuthTokenOption(resolver), undefined),
        oauthEnabled: catchConfig(() => resolver.resolveBool('oauthEnabled', 'OAUTH_ENABLED') ?? false, false),
        oauthIssuer: catchConfig(() => resolveNonBlankStringOption(resolver, 'oauthIssuer', 'OAUTH_ISSUER'), undefined),
        oauthAudience: catchConfig(() => resolveNonBlankStringOption(resolver, 'oauthAudience', 'OAUTH_AUDIENCE'), undefined),
        oauthJwksUri: catchConfig(() => resolveOAuthJwksUriOption(resolver), undefined),
        oauthClockTolerance: catchConfig(() => resolver.resolveInt('oauthClockTolerance', 'OAUTH_CLOCK_TOLERANCE', 0, 3600) ?? 60, 60),
        allowPlaintextLoopbackOAuth: catchConfig(() => resolver.resolveBool('oauthAllowPlaintextLoopback', 'OAUTH_ALLOW_PLAINTEXT_LOOPBACK') ?? false, false),
        trustProxy: catchConfig(() => resolver.resolveBool('trustProxy', 'TRUST_PROXY') ?? false, false),
        publicOrigin: catchConfig(() => resolvePublicOriginOption(resolver), undefined),
    }
}

const BRIEFING_CLI_ENV_SOURCES: readonly {
    target: BriefingConfigurableKey
    cliKeys: readonly string[]
    envKeys: readonly string[]
}[] = [
    { target: 'commitCount', cliKeys: ['briefingCommits'], envKeys: ['BRIEFING_COMMIT_COUNT'] },
    { target: 'entryCount', cliKeys: ['briefingEntries'], envKeys: ['BRIEFING_ENTRY_COUNT'] },
    { target: 'summaryCount', cliKeys: ['briefingSummaries'], envKeys: ['BRIEFING_SUMMARY_COUNT'] },
    { target: 'includeTeam', cliKeys: ['briefingIncludeTeam'], envKeys: ['BRIEFING_INCLUDE_TEAM'] },
    { target: 'issueCount', cliKeys: ['briefingIssues'], envKeys: ['BRIEFING_ISSUE_COUNT'] },
    { target: 'prCount', cliKeys: ['briefingPrs', 'briefingPrCount'], envKeys: ['BRIEFING_PR_COUNT'] },
    { target: 'prStatusBreakdown', cliKeys: ['briefingPrStatus'], envKeys: ['BRIEFING_PR_STATUS'] },
    { target: 'milestoneCount', cliKeys: ['briefingMilestones'], envKeys: ['BRIEFING_MILESTONE_COUNT'] },
    { target: 'workflowCount', cliKeys: ['briefingWorkflows'], envKeys: ['BRIEFING_WORKFLOW_COUNT'] },
    { target: 'workflowStatusBreakdown', cliKeys: ['briefingWorkflowStatus'], envKeys: ['BRIEFING_WORKFLOW_STATUS'] },
    { target: 'copilotReviews', cliKeys: ['briefingCopilot'], envKeys: ['BRIEFING_COPILOT_REVIEWS', 'BRIEFING_COPILOT'] },
    { target: 'briefingImportanceThreshold', cliKeys: ['briefingImportanceThreshold'], envKeys: ['BRIEFING_IMPORTANCE_THRESHOLD'] },
    { target: 'graphPivots', cliKeys: ['briefingGraph'], envKeys: ['BRIEFING_GRAPH'] },
    { target: 'insights', cliKeys: ['briefingInsights'], envKeys: ['BRIEFING_INSIGHTS'] },
]

export function collectCliEnvBriefingOverrides(
    resolver: ConfigResolver,
    briefingConfig: BriefingConfig
): Partial<Record<BriefingConfigurableKey, number | boolean>> | undefined {
    const overrides: Partial<Record<BriefingConfigurableKey, number | boolean>> = {}
    let hasAny = false
    for (const { target, cliKeys, envKeys } of BRIEFING_CLI_ENV_SOURCES) {
        const fromCli = cliKeys.some((k) => resolver.isCliProvided(k))
        const fromEnv = envKeys.some((k) => {
            const raw = (resolver.env ?? process.env)[k]
            return raw !== undefined && raw.trim() !== ''
        })
        if (!fromCli && !fromEnv) continue
        const val = briefingConfig[target]
        if (typeof val === 'number' || typeof val === 'boolean') {
            overrides[target] = val
            hasAny = true
        }
    }
    return hasAny ? overrides : undefined
}

export function resolveInstructionLevelOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): 'essential' | 'detailed' | 'full' | undefined {
    return catchConfig((): 'essential' | 'detailed' | 'full' | undefined => {
        const raw = resolver.resolve('instructionLevel', 'INSTRUCTION_LEVEL')
        if (raw === undefined || raw === null) return undefined
        if (typeof raw !== 'string') {
            throw new Error(`Invalid --instruction-level: expected string, got ${typeof raw}. Use essential, detailed, or full.`)
        }
        const trimmed = raw.trim()
        if (trimmed === '') {
            throw new Error('Invalid blank --instruction-level. Use essential, detailed, or full.')
        }
        if (trimmed === 'essential' || trimmed === 'detailed' || trimmed === 'full') return trimmed
        throw new Error(`Invalid --instruction-level '${raw}'. Use essential, detailed, or full.`)
    }, undefined)
}

export function resolveTeamDefaultRoleOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): TeamDefaultRole {
    return catchConfig((): TeamDefaultRole => {
        const raw = resolver.resolveString('teamDefaultRole', 'TEAM_DEFAULT_ROLE') ?? 'denied'
        const parsed = teamDefaultRoleSchema.safeParse(raw)
        if (!parsed.success) {
            throw new Error(`Invalid team default role '${raw}'. Use admin, member, viewer, or denied.`)
        }
        return parsed.data
    }, 'denied')
}

export function resolvePruneImportanceThresholdOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): number {
    const rejectBlank =
        resolver.isCliProvided('pruneImportanceThreshold') ||
        (resolver.hasConfigFileKey('pruneImportanceThreshold') &&
            ((resolver.env ?? process.env)['PRUNE_IMPORTANCE_THRESHOLD']?.trim() ?? '') === '')
    return catchConfig(
        () =>
            parseImportanceThresholdOption(
                resolver.resolve('pruneImportanceThreshold', 'PRUNE_IMPORTANCE_THRESHOLD'),
                'pruneImportanceThreshold',
                0.15,
                { rejectBlank }
            ),
        0.15
    )
}

export function resolveMetricsExportOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): 'prometheus' | undefined {
    const rejectBlank =
        resolver.isCliProvided('metricsExport') ||
        (resolver.hasConfigFileKey('metricsExport') &&
            ((resolver.env ?? process.env)['METRICS_EXPORT']?.trim() ?? '') === '')
    return catchConfig<'prometheus' | undefined>(() => {
        const raw = resolver.resolveString('metricsExport', 'METRICS_EXPORT')
        if (raw === undefined) return undefined
        const trimmed = raw.trim()
        if (trimmed === '') {
            if (rejectBlank) throw new Error('Invalid blank --metrics-export.')
            return undefined
        }
        if (trimmed !== 'prometheus') throw new Error(`Unsupported metrics export format: ${raw}`)
        return 'prometheus'
    }, undefined)
}

export function resolveMaxToolInputElementsOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): number | undefined {
    return catchConfig(() => {
        const raw = resolver.resolve('maxToolInputElements', 'MAX_TOOL_INPUT_ELEMENTS')
        if (raw === undefined || raw === null) return undefined
        if (raw === Infinity || (typeof raw === 'string' && raw.trim().toLowerCase() === 'infinity')) {
            return Infinity
        }
        return resolver.resolveInt('maxToolInputElements', 'MAX_TOOL_INPUT_ELEMENTS', 0)
    }, undefined)
}

function resolveMetricsPathOption(resolver: ConfigResolver): string | undefined {
    const val = resolver.resolve('metricsPath', 'METRICS_PATH')
    if (val === undefined || val === null) return undefined
    if (typeof val !== 'string') {
        throw new Error(`Invalid metricsPath: expected string, got ${typeof val}`)
    }
    if (val !== '' && val.trim() !== '' && !isSafeCliPath(val)) {
        throw new Error('Invalid unsafe metricsPath.')
    }
    const trimmed = val.trim()
    if (trimmed === '') {
        if (val !== '' || resolver.isCliProvided('metricsPath') || resolver.hasConfigFileKey('metricsPath')) {
            throw new Error('Invalid blank metricsPath.')
        }
        return undefined
    }
    return path.resolve(process.cwd(), trimmed)
}

export function buildLifecycleOptionsGroup(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    preResolved?: { metricsPort: number | undefined }
): {
    archiveOlderThanDays: number
    pruneOlderThanDays: number
    hardDeleteOlderThanDays: number
    pruneImportanceThreshold: number
    pruneDryRun: boolean
    pruneExcludeTags: string[] | undefined
    metricsExport: ServerOptions['metricsExport']
    persistMetrics: boolean
    metricsPath: string | undefined
    metricsPort: number | undefined
} {
    return {
        archiveOlderThanDays: catchConfig(() => resolver.resolveInt('archiveOlderThanDays', 'ARCHIVE_OLDER_THAN_DAYS', 0, 36_500) ?? 0, 0),
        pruneOlderThanDays: catchConfig(() => resolver.resolveInt('pruneOlderThanDays', 'PRUNE_OLDER_THAN_DAYS', 0, 36_500) ?? 0, 0),
        hardDeleteOlderThanDays: catchConfig(() => resolver.resolveInt('hardDeleteOlderThanDays', 'HARD_DELETE_OLDER_THAN_DAYS', 0, 36_500) ?? 0, 0),
        pruneImportanceThreshold: resolvePruneImportanceThresholdOption(resolver, catchConfig),
        pruneDryRun: catchConfig(() => resolver.resolveBool('pruneDryRun', 'PRUNE_DRY_RUN') ?? false, false),
        pruneExcludeTags: catchConfig(() => resolver.resolveStringArray('pruneExcludeTags', 'PRUNE_EXCLUDE_TAGS'), undefined),
        metricsExport: resolveMetricsExportOption(resolver, catchConfig),
        persistMetrics: catchConfig(() => resolver.resolveBool('persistMetrics', 'PERSIST_METRICS') ?? false, false),
        metricsPath: catchConfig(() => resolveMetricsPathOption(resolver), undefined),
        // [INTENT] Port 0 requests an OS-assigned ephemeral port.
        metricsPort:
            preResolved !== undefined
                ? preResolved.metricsPort
                : catchConfig(() => resolver.resolveInt('metricsPort', 'MJ_METRICS_PORT', 0, 65535), undefined),
    }
}

export function resolveAuditLogEnvKey(env: NodeJS.ProcessEnv): string {
    const primary = env['AUDIT_LOG_PATH']
    if (primary !== undefined && primary.trim() !== '') return 'AUDIT_LOG_PATH'
    const fallback = env['MEMORY_JOURNAL_AUDIT_LOG']
    return fallback !== undefined && fallback.trim() !== '' ? 'MEMORY_JOURNAL_AUDIT_LOG' : 'AUDIT_LOG_PATH'
}

export function collectCliEnvServerBaseline(
    resolver: ConfigResolver,
    command: CliCommandLike,
    resolved: {
        toolFilter: string | undefined
        defaultWorkspaceId: string | undefined
        defaultProjectNumber: number | undefined
        projectRegistry: ServerOptions['projectRegistry']
        briefingOverrides: Partial<Record<BriefingConfigurableKey, number | boolean>> | undefined
    }
): ConfigCliEnvBaseline {
    const commandName = command.name()
    const allowWorkspaceAsDefault = commandName === 'serve' || commandName === 'memory-journal-mcp'
    const hasNonBlankEnv = (key: string): boolean => {
        const v = (resolver.env ?? process.env)[key]
        return v !== undefined && v.trim() !== ''
    }
    const toolFilterFromCliOrEnv =
        resolver.isCliProvided('toolFilter') || hasNonBlankEnv('MEMORY_JOURNAL_MCP_TOOL_FILTER')
    const wsFromCliOrEnv =
        resolver.isCliProvided('defaultWorkspaceId') ||
        (allowWorkspaceAsDefault && resolver.isCliProvided('workspace')) ||
        hasNonBlankEnv('DEFAULT_WORKSPACE_ID')
    const projFromCliOrEnv =
        resolver.isCliProvided('defaultProject') ||
        resolver.isCliProvided('defaultProjectNumber') ||
        hasNonBlankEnv('DEFAULT_PROJECT_NUMBER')
    const regFromCliOrEnv =
        resolver.isCliProvided('projectRegistry') || hasNonBlankEnv('PROJECT_REGISTRY')
    return {
        ...(toolFilterFromCliOrEnv && resolved.toolFilter !== undefined
            ? { rawToolFilter: resolved.toolFilter }
            : {}),
        ...(wsFromCliOrEnv && resolved.defaultWorkspaceId !== undefined
            ? { defaultWorkspaceId: resolved.defaultWorkspaceId }
            : {}),
        ...(projFromCliOrEnv && resolved.defaultProjectNumber !== undefined
            ? { defaultProjectNumber: resolved.defaultProjectNumber }
            : {}),
        ...(regFromCliOrEnv && resolved.projectRegistry !== undefined
            ? { projectRegistry: resolved.projectRegistry }
            : {}),
        ...(resolved.briefingOverrides !== undefined
            ? { briefingOverrides: resolved.briefingOverrides }
            : {}),
    }
}
