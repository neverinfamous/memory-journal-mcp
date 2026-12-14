import { z } from 'zod'
import type { ToolHandlerConfig } from '../../../types/index.js'
import {
    ConfigManager,
    type BriefingConfigurableKey,
    type MutatedConfigFields,
} from '../../../utils/config-manager.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    setActiveSessionProject,
} from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry, exactRegistryKey, pairStoredScope } from '../../../utils/write-scope.js'
import { ValidationError } from '../../../types/errors.js'
import {
    findCaseInsensitiveKeyConflict,
    findProjectNumberConflict,
    isForbiddenProjectKey,
    stripRemovedNetworkDefaultScope,
} from '../../../utils/project-registry-guards.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../../utils/config-manager-baselines.js'
import { readProjectRegistryFile } from '../../../utils/registry-config-file.js'
import { readRegistryObject } from './project-read-tools.js'
import { filterValidDiskRegistry, omitRegistryEntries } from './project-registry-merge.js'
import {
    coerceBoolString,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedBoolean,
    relaxedNumber,
} from '../schemas.js'
import { sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { MAX_BRIEFING_COUNT } from '../../../handlers/resources/briefing-config.js'
import { preprocessUpdateConfig } from './update-configuration-preprocess.js'

export const updateConfigurationSchema = z.preprocess(
    preprocessUpdateConfig,
    z
        .object({
            tool_filter: z
                .string()
                .max(2048)
                .optional()
                .describe(
                    'A comma-separated list of tool groups to enable, or a preset ("full", "starter", "essential", "readonly", "codemode")'
                ),
            briefing_entries: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_commits: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_importance_threshold: z
                .preprocess(coerceFiniteNumberString, z.number().min(0).max(1))
                .optional(),
            briefing_insights: z
                .preprocess(coerceBoolString, z.boolean())
                .optional()
                .describe('Show the Insights row (GitHub repo stats/traffic + analytics digest); false skips those calls'),
            briefing_summaries: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_include_team: z.preprocess(coerceBoolString, z.boolean()).optional(),
            briefing_issues: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_prs: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_pr_status: z.preprocess(coerceBoolString, z.boolean()).optional(),
            briefing_milestones: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_workflows: z.preprocess(coerceIntString, z.number().int().min(0).max(MAX_BRIEFING_COUNT)).optional(),
            briefing_workflow_status: z.preprocess(coerceBoolString, z.boolean()).optional(),
            briefing_copilot: z.preprocess(coerceBoolString, z.boolean()).optional(),
            briefing_graph: z
                .preprocess(coerceBoolString, z.boolean())
                .optional()
                .describe('Show graph/git pivots (entry link degree, commit→entry refs, active threads) in the briefing'),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            workspace_id: z.string().max(255).optional(),
        })
        .strict()
        .describe(
            'Updates the active MCP server configuration. Provide parameters as flat keys (e.g. tool_filter: "codemode"). Do NOT nest them inside a "config" object.'
        )
)

export const updateConfigurationSchemaMcp = z.preprocess(
    preprocessUpdateConfig,
    z
        .object({
            tool_filter: z
                .string()
                .optional()
                .describe(
                    'A comma-separated list of tool groups to enable, or a preset ("full", "starter", "essential", "readonly", "codemode")'
                ),
            briefing_entries: relaxedNumber().optional(),
            briefing_commits: relaxedNumber().optional(),
            briefing_importance_threshold: relaxedNumber().optional(),
            briefing_insights: relaxedBoolean()
                .optional()
                .describe('Show the Insights row (GitHub repo stats/traffic + analytics digest); false skips those calls'),
            briefing_summaries: relaxedNumber().optional(),
            briefing_include_team: relaxedBoolean().optional(),
            briefing_issues: relaxedNumber().optional(),
            briefing_prs: relaxedNumber().optional(),
            briefing_pr_status: relaxedBoolean().optional(),
            briefing_milestones: relaxedNumber().optional(),
            briefing_workflows: relaxedNumber().optional(),
            briefing_workflow_status: relaxedBoolean().optional(),
            briefing_copilot: relaxedBoolean().optional(),
            briefing_graph: relaxedBoolean()
                .optional()
                .describe('Show graph/git pivots (entry link degree, commit→entry refs, active threads) in the briefing'),
            project_number: relaxedNumber().optional(),
            workspace_id: z.string().max(255).optional(),
        })
        .strict()
        .describe(
            'Updates the active MCP server configuration. Provide parameters as flat keys (e.g. tool_filter: "codemode"). Do NOT nest them inside a "config" object.'
        )
)

export type UpdateConfigurationArgs = z.infer<typeof updateConfigurationSchema>

type BriefingArgKey = Extract<keyof UpdateConfigurationArgs, `briefing_${string}`>

/** [INVARIANT] One row per `briefing_*` arg; keep in parity with `BRIEFING_CONFIG_KEY_MAP`. */
const BRIEFING_ARG_TARGETS: readonly (readonly [BriefingArgKey, BriefingConfigurableKey])[] = [
    ['briefing_commits', 'commitCount'],
    ['briefing_entries', 'entryCount'],
    ['briefing_summaries', 'summaryCount'],
    ['briefing_include_team', 'includeTeam'],
    ['briefing_issues', 'issueCount'],
    ['briefing_prs', 'prCount'],
    ['briefing_pr_status', 'prStatusBreakdown'],
    ['briefing_milestones', 'milestoneCount'],
    ['briefing_workflows', 'workflowCount'],
    ['briefing_workflow_status', 'workflowStatusBreakdown'],
    ['briefing_copilot', 'copilotReviews'],
    ['briefing_importance_threshold', 'briefingImportanceThreshold'],
    ['briefing_graph', 'graphPivots'],
    ['briefing_insights', 'insights'],
]

type StoredBriefingConfig = NonNullable<
    Parameters<ConfigManager['updateConfig']>[0]['briefingConfig']
>

function validateScopeConfigurationInputs(args: UpdateConfigurationArgs): string | undefined {
    if (args.workspace_id?.trim() === '*') {
        throw new ValidationError(
            "workspace_id '*' is a read-only wildcard and cannot be configured as a write workspace."
        )
    }
    if (args.workspace_id?.trim() === '') {
        throw new ValidationError('workspace_id cannot be empty.')
    }
    if (args.workspace_id !== undefined && isForbiddenProjectKey(args.workspace_id)) {
        throw new ValidationError(`Invalid workspace_id '${args.workspace_id}'.`)
    }
    if (
        args.project_number !== undefined &&
        (!Number.isInteger(args.project_number) || args.project_number <= 0)
    ) {
        throw new ValidationError('project_number must be a positive integer.')
    }
    const trimmedInputWs = args.workspace_id?.trim()
    if (trimmedInputWs === undefined) return undefined
    return trimmedInputWs.toLowerCase() === 'default' ? 'default' : trimmedInputWs
}

function resolveScopeWorkspaceAndProject(
    args: UpdateConfigurationArgs,
    normalizedInputWs: string | undefined,
    registry: ToolHandlerConfig['projectRegistry'],
    newBc: StoredBriefingConfig,
    updatedKeys: string[],
    isNetwork: boolean
): { nextWorkspaceId: string | undefined; nextProjectNumber: number | undefined } {
    let nextWorkspaceId = newBc.defaultWorkspaceId
    let nextProjectNumber = newBc.defaultProjectNumber

    if (normalizedInputWs !== undefined && args.project_number !== undefined) {
        const canonical = findCanonicalRegistryKey(normalizedInputWs, registry) ?? normalizedInputWs
        const exactKey = exactRegistryKey(canonical, activeProjectRegistry(registry, isNetwork)) ?? canonical
        const regProjNum = registry?.[exactKey]?.project_number
        if (regProjNum !== undefined && args.project_number !== regProjNum) {
            throw new ValidationError(
                `workspace '${exactKey}' uses project_number ${String(regProjNum)}, not ${String(args.project_number)}.`
            )
        }
    }

    if (args.project_number !== undefined) {
        nextProjectNumber = args.project_number
        if (normalizedInputWs === undefined) {
            const matches = Object.entries(registry ?? {}).filter(
                ([, entry]) => entry.project_number === args.project_number
            )
            if (matches.length > 1) {
                throw new ValidationError(
                    `project_number ${String(args.project_number)} is ambiguous across multiple workspaces.`
                )
            }
            if (matches[0] !== undefined) nextWorkspaceId = matches[0][0]
        }
        updatedKeys.push('project_number')
    }

    if (normalizedInputWs !== undefined) {
        const canonical =
            normalizedInputWs === 'default'
                ? 'default'
                : (findCanonicalRegistryKey(normalizedInputWs, registry) ?? normalizedInputWs)
        const exactKey =
            normalizedInputWs === 'default'
                ? 'default'
                : (exactRegistryKey(canonical, activeProjectRegistry(registry, isNetwork)) ?? canonical)
        nextWorkspaceId = exactKey
        if (args.project_number === undefined) {
            // [INVARIANT] Switching to an unnumbered workspace must clear the stale default
            // project so later writes are not paired with the previous project's number.
            nextProjectNumber = registry?.[exactKey]?.project_number
        }
        updatedKeys.push('workspace_id')
    }

    return { nextWorkspaceId, nextProjectNumber }
}

function assertNoHiddenScopeCollision(
    hiddenRegistry: ToolHandlerConfig['projectRegistry'],
    workspaceId: string | undefined,
    projectNumber: number | null | undefined
): void {
    if (hiddenRegistry === undefined) return
    if (
        workspaceId !== undefined &&
        (Object.hasOwn(hiddenRegistry, workspaceId) ||
            findCaseInsensitiveKeyConflict(hiddenRegistry, workspaceId) !== undefined)
    ) {
        throw new ValidationError('workspace_id conflicts with a restricted host project entry.')
    }
    if (
        typeof projectNumber === 'number' &&
        findProjectNumberConflict(hiddenRegistry, projectNumber, []) !== undefined
    ) {
        throw new ValidationError(
            `project_number ${String(projectNumber)} is already assigned to a restricted host project.`
        )
    }
}

function validateNetworkDiskScopePersistence(
    configManager: unknown,
    config: ToolHandlerConfig,
    paired: { workspaceId?: string | undefined; projectNumber?: number | null | undefined }
): boolean {
    const cfgPath =
        configManager instanceof ConfigManager ? configManager.getConfigFilePath() : undefined
    if (cfgPath === undefined || cfgPath.trim() === '') return false
    const diskConfig = readProjectRegistryFile(cfgPath).config
    const rawDiskReg = readRegistryObject(diskConfig['projectRegistry'])
    const fullDiskReg = filterValidDiskRegistry(rawDiskReg) ?? {}
    const visibleDiskReg = filterValidDiskRegistry(rawDiskReg, config.allowedIoRoots ?? []) ?? {}
    const hiddenDiskReg = omitRegistryEntries(fullDiskReg, Object.keys(visibleDiskReg))
    assertNoHiddenScopeCollision(hiddenDiskReg, paired.workspaceId, paired.projectNumber)
    const wsEntry = readFileDefaultWorkspaceEntry(diskConfig)
    const diskDefaultWs =
        typeof wsEntry.value === 'string' &&
        !isForbiddenProjectKey(wsEntry.value) &&
        wsEntry.value.trim() !== ''
            ? wsEntry.value.trim()
            : undefined
    const diskDefaultProj = parseFileDefaultProjectNumber(
        readFileDefaultProjectEntry(diskConfig).value
    )
    const strippedDisk = stripRemovedNetworkDefaultScope(
        fullDiskReg,
        visibleDiskReg,
        diskDefaultWs,
        diskDefaultProj
    )
    if (
        strippedDisk.defaultWorkspaceId !== diskDefaultWs ||
        strippedDisk.defaultProjectNumber !== diskDefaultProj
    ) {
        return false
    }
    pairStoredScope(
        paired.workspaceId,
        typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined,
        activeProjectRegistry(fullDiskReg, false)
    )
    return true
}

/** Validate and apply workspace_id / project_number scope updates without deep nesting. */
function applyScopeConfigurationUpdate(
    args: UpdateConfigurationArgs,
    newBc: StoredBriefingConfig,
    config: ToolHandlerConfig,
    updatedKeys: string[],
    configManager: unknown
): { changed: boolean; persistScopeToDisk: boolean } {
    const normalizedInputWs = validateScopeConfigurationInputs(args)
    if (args.workspace_id === undefined && args.project_number === undefined) {
        return { changed: false, persistScopeToDisk: false }
    }

    const isNetwork = isEffectiveNetworkTransport(config.runtime)
    const rawRegistry = newBc.projectRegistry ?? config.projectRegistry
    const registry = resolveEffectiveProjectRegistry(
        rawRegistry,
        config.runtime,
        config.allowedIoRoots
    )
    const { nextWorkspaceId, nextProjectNumber } = resolveScopeWorkspaceAndProject(
        args,
        normalizedInputWs,
        registry,
        newBc,
        updatedKeys,
        isNetwork
    )

    const paired = pairStoredScope(
        nextWorkspaceId,
        nextProjectNumber,
        activeProjectRegistry(registry, isNetwork)
    )
    let persistScopeToDisk = true
    if (isNetwork) {
        if (rawRegistry !== undefined) {
            const hiddenInMem = omitRegistryEntries(rawRegistry, Object.keys(registry ?? {}))
            assertNoHiddenScopeCollision(hiddenInMem, paired.workspaceId, paired.projectNumber)
        }
        persistScopeToDisk = validateNetworkDiskScopePersistence(configManager, config, paired)
    }
    if (paired.workspaceId !== undefined) {
        newBc.defaultWorkspaceId = paired.workspaceId
    } else {
        delete newBc.defaultWorkspaceId
    }
    if (typeof paired.projectNumber === 'number') {
        newBc.defaultProjectNumber = paired.projectNumber
    } else {
        delete newBc.defaultProjectNumber
    }
    return { changed: true, persistScopeToDisk }
}

function commitScopeConfigurationToRuntime(
    newBc: StoredBriefingConfig,
    config: ToolHandlerConfig
): void {
    if (newBc.defaultWorkspaceId !== undefined) {
        config.defaultWorkspaceId = newBc.defaultWorkspaceId
    } else {
        delete config.defaultWorkspaceId
    }
    if (typeof newBc.defaultProjectNumber === 'number') {
        config.defaultProjectNumber = newBc.defaultProjectNumber
    } else {
        delete config.defaultProjectNumber
    }
    setActiveSessionProject(newBc.defaultWorkspaceId, newBc.defaultProjectNumber ?? null, config.runtime)
}

interface ConfigManagerLike {
    getConfig: () => { briefingConfig: StoredBriefingConfig }
    updateConfig: ConfigManager['updateConfig']
}

function isConfigManager(val: unknown): val is ConfigManagerLike {
    if (val instanceof ConfigManager) return true
    return (
        isRecord(val) &&
        typeof val['getConfig'] === 'function' &&
        typeof val['updateConfig'] === 'function'
    )
}

export function handleUpdateConfiguration(
    args: UpdateConfigurationArgs,
    config: ToolHandlerConfig
): Promise<{ success: boolean; updated: string[] }> {
    if (!config.runtime) throw new Error('Runtime is not available')
    const rawMgr = config.runtime.configManager

    if (!isConfigManager(rawMgr)) {
        throw new Error('ConfigManager is not initialized in this runtime')
    }
    const configManager = rawMgr

    const updates: Partial<Parameters<ConfigManager['updateConfig']>[0]> = {}
    const updatedKeys: string[] = []
    const mutatedBriefingKeys: BriefingConfigurableKey[] = []
    const mutatedFields: MutatedConfigFields = {}

    if (args.tool_filter !== undefined) {
        updates.rawToolFilter = args.tool_filter
        updatedKeys.push('tool_filter')
        mutatedFields.rawToolFilter = true
    }

    const currentBriefingConfig = configManager.getConfig().briefingConfig
    const newBc = { ...currentBriefingConfig }
    for (const [argKey, target] of BRIEFING_ARG_TARGETS) {
        const value = args[argKey]
        if (value === undefined) continue
        Object.assign(newBc, { [target]: value })
        updatedKeys.push(argKey)
        mutatedBriefingKeys.push(target)
    }
    let bcChanged = mutatedBriefingKeys.length > 0
    if (mutatedBriefingKeys.length > 0) {
        mutatedFields.briefingKeys = mutatedBriefingKeys
    }
    const { changed: scopeChanged, persistScopeToDisk } = applyScopeConfigurationUpdate(
        args,
        newBc,
        config,
        updatedKeys,
        configManager
    )
    const nonScopeChanged = args.tool_filter !== undefined || mutatedBriefingKeys.length > 0
    if (scopeChanged) {
        bcChanged = true
        if (!persistScopeToDisk) {
            mutatedFields.defaultWorkspaceId = false
            mutatedFields.defaultProjectNumber = false
        } else if (args.workspace_id !== undefined || args.project_number !== undefined) {
            mutatedFields.defaultWorkspaceId = true
            mutatedFields.defaultProjectNumber = true
        }
    }

    if (bcChanged) {
        updates.briefingConfig = newBc
    }

    const shouldPersist = nonScopeChanged || (scopeChanged && persistScopeToDisk)
    const persistError =
        Object.keys(updates).length > 0
            ? configManager.updateConfig(updates, shouldPersist, { mutatedFields })
            : undefined
    if (scopeChanged) {
        commitScopeConfigurationToRuntime(newBc, config)
    }

    return Promise.resolve({
        success: true,
        updated: updatedKeys,
        ...(updatedKeys.length === 0
            ? { warning: 'No recognized configuration keys were supplied; nothing was changed.' }
            : {}),
        ...(persistError !== undefined
            ? {
                  persisted: false,
                  warning: sanitizeErrorMessageForResponse(
                      `Configuration applied to the running server but could not be written to the config file: ${persistError}`
                  ),
              }
            : {}),
    })
}
