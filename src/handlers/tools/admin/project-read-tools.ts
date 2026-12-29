import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { isForbiddenProjectKey } from '../../../utils/project-registry-guards.js'
import { PROTOTYPE_POLLUTION_KEYS, isRecord } from '../../../utils/type-guards.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import {
    applyDefaultsChange,
    filterValidDiskRegistry,
    mergeLiveAndDiskRegistry,
    sanitizeRegistryPathsForEgress,
} from './project-registry-merge.js'
export { applyDefaultsChange }
import {
    projectConflictError,
    projectInvalidNameError,
    projectInvalidPathError,
    projectNotFoundError,
    projectValidationError,
    readRegistryObject,
    validateOptionalAuditMatchers,
    validateOptionalAuditProfile,
    type RawRegistry,
    type RawRegistryEntry,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-validation-helpers.js'
export {
    projectConflictError,
    projectInvalidNameError,
    projectInvalidPathError,
    projectNotFoundError,
    projectValidationError,
    readRegistryObject,
    validateOptionalAuditMatchers,
    validateOptionalAuditProfile,
    type RegistryKeyChange,
    type RegistryMap,
}
import { GetProjectSchemaMcp, ListProjectsSchemaMcp, ProjectOutputSchema } from './schemas.js'
import { READ_ONLY } from '../../../utils/annotations.js'

export interface ProjectReadToolDeps {
    loadConfig: () => Record<string, unknown>
    coerceRegistryProjectNumber: (raw: number | string | undefined) => number | undefined
}

function hasGetConfig(val: unknown): val is { getConfig: () => unknown } {
    return isRecord(val) && 'getConfig' in val && typeof val['getConfig'] === 'function'
}

function hasUpdateConfig(
    val: unknown
): val is { updateConfig: (cfg: Record<string, unknown>) => unknown } {
    return isRecord(val) && 'updateConfig' in val && typeof val['updateConfig'] === 'function'
}

function readManagerRegistry(manager: unknown): RawRegistry | undefined {
    if (manager instanceof ConfigManager) {
        return readRegistryObject(manager.getConfig().briefingConfig.projectRegistry)
    }
    if (hasGetConfig(manager)) {
        const cfg = manager.getConfig()
        if (isRecord(cfg) && isRecord(cfg['briefingConfig'])) {
            return readRegistryObject(cfg['briefingConfig']['projectRegistry'])
        }
    }
    return undefined
}

/** Read live in-memory projectRegistry from ConfigManager or ToolContext config. */
export function readLiveProjectRegistry(context?: ToolContext): RegistryMap {
    return (
        readManagerRegistry(context?.config?.runtime?.configManager) ??
        readRegistryObject(context?.config?.briefingConfig?.projectRegistry) ??
        readRegistryObject(context?.config?.projectRegistry) ??
        {}
    )
}

/** Propagate an updated registry and default-workspace change to ConfigManager. */
export function syncManagerRegistry(
    manager: unknown,
    reg: RegistryMap,
    change: RegistryKeyChange | undefined,
    diskConfig?: Record<string, unknown>,
    diskDefaultsChanged = false
): void {
    if (manager instanceof ConfigManager) {
        manager.recordExternalDiskWrite({
            diskConfig,
            visibleRegistry: reg,
            change,
            diskDefaultsChanged,
        })
        return
    }
    if (hasUpdateConfig(manager)) {
        const rawCfg = hasGetConfig(manager) ? manager.getConfig() : undefined
        const existingBriefing =
            isRecord(rawCfg) && isRecord(rawCfg['briefingConfig']) ? rawCfg['briefingConfig'] : {}
        const briefingConfig: Record<string, unknown> = { ...existingBriefing, projectRegistry: reg }
        applyDefaultsChange(briefingConfig, change)
        manager.updateConfig({ briefingConfig })
    }
}

export function hasExplicitRegistryConfigFile(context?: ToolContext): boolean {
    const mgr = context?.config?.runtime?.configManager
    const fromManager = mgr instanceof ConfigManager ? mgr.getConfigFilePath() : undefined
    if (fromManager !== undefined && fromManager.trim() !== '') return true
    return (process.env['MEMORY_JOURNAL_CONFIG']?.trim() ?? '') !== ''
}

/**
 * [INTENT] Prefer live in-memory projectRegistry from ConfigManager / ToolContext so runtime
 * updates made via update_configuration or register_project are immediately visible before disk.
 */
function resolveLiveRegistry(
    context: ToolContext,
    loadDiskConfig: () => Record<string, unknown>
): RawRegistry {
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    const inMemoryRoots = isNetwork ? (context.config?.allowedIoRoots ?? []) : undefined
    const mgr = context.config?.runtime?.configManager
    const isTestEnv = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true'
    const hasExplicitFile = hasExplicitRegistryConfigFile(context)
    const canReadDisk = isNetwork ? hasExplicitFile : hasExplicitFile || !isTestEnv
    if (canReadDisk && mgr instanceof ConfigManager) mgr.flushPendingReload()
    const rawLive =
        readManagerRegistry(mgr) ??
        readRegistryObject(context.config?.briefingConfig?.projectRegistry) ??
        readRegistryObject(context.config?.projectRegistry)
    const live =
        rawLive !== undefined && inMemoryRoots !== undefined
            ? filterValidDiskRegistry(rawLive, inMemoryRoots)
            : rawLive
    if (live === undefined) {
        if (!canReadDisk) return {}
        const dedupedDisk = filterValidDiskRegistry(readRegistryObject(loadDiskConfig()['projectRegistry']), undefined, isNetwork)
        return (isNetwork ? filterValidDiskRegistry(dedupedDisk, inMemoryRoots) : dedupedDisk) ?? {}
    }
    if (!canReadDisk || (mgr === undefined && Object.keys(live).length === 0)) return live
    const dedupedDisk = filterValidDiskRegistry(readRegistryObject(loadDiskConfig()['projectRegistry']), undefined, isNetwork)
    const disk = isNetwork ? filterValidDiskRegistry(dedupedDisk, inMemoryRoots) : dedupedDisk
    return disk !== undefined ? mergeLiveAndDiskRegistry(live, disk) : live
}

function formatListItems(registry: RawRegistry): Record<string, unknown>[] {
    const items: Record<string, unknown>[] = []
    for (const name in registry) {
        if (!Object.hasOwn(registry, name)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(name)) continue
        const data = registry[name]
        if (data === undefined) continue
        const desc = typeof data.description === 'string' ? data.description : ''
        const res: Record<string, unknown> = {
            ...data,
            name,
            description: desc,
            path: data.path,
        }
        const projNum = data.project_number ?? data.id
        if (typeof projNum === 'number') {
            res['project_number'] = projNum
            res['projectNumber'] = projNum
        }
        items.push(res)
    }
    return items
}

function lookupProjectByNumber(
    registry: RawRegistry,
    targetNum: number | undefined
): { foundName: string; projectInfo: RawRegistryEntry } | undefined {
    if (targetNum === undefined) return undefined
    for (const pName in registry) {
        if (!Object.hasOwn(registry, pName)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(pName)) continue
        const pData = registry[pName]
        if (pData !== undefined && (pData.project_number ?? pData.id) === targetNum) {
            return { foundName: pName, projectInfo: pData }
        }
    }
    return undefined
}

function resolveProjectMatch(
    parsed: ReturnType<typeof GetProjectSchemaMcp.parse>,
    registry: RawRegistry,
    coerceRegistryProjectNumber: ProjectReadToolDeps['coerceRegistryProjectNumber']
): { foundName?: string; projectInfo?: RawRegistryEntry; error?: Record<string, unknown> } {
    const canonicalKey = Object.hasOwn(registry, parsed.name)
        ? parsed.name
        : findCanonicalRegistryKey(parsed.name, registry)
    let foundName = canonicalKey ?? parsed.name
    let projectInfo = canonicalKey !== undefined ? registry[canonicalKey] : undefined
    const rawProjNum: unknown = parsed.project_number
    if (rawProjNum !== undefined && typeof rawProjNum !== 'number' && typeof rawProjNum !== 'string') {
        return {
            error: projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Invalid project_number: '${JSON.stringify(rawProjNum) ?? typeof rawProjNum}'`,
                'Pass a positive integer for project_number.'
            ),
        }
    }
    const parsedProjNum = coerceRegistryProjectNumber(rawProjNum)
    if (rawProjNum !== undefined && parsedProjNum === undefined) {
        return {
            error: projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Invalid project_number: '${JSON.stringify(rawProjNum) ?? typeof rawProjNum}'`,
                'Pass a positive integer for project_number.'
            ),
        }
    }
    const nameProjNum = coerceRegistryProjectNumber(parsed.name)
    if (
        projectInfo &&
        parsedProjNum !== undefined &&
        (projectInfo.project_number ?? projectInfo.id) !== parsedProjNum
    ) {
        return {
            error: projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Project '${foundName}' uses project_number ${String(projectInfo.project_number ?? projectInfo.id)}, not ${String(parsedProjNum)}.`,
                'Omit project_number or pass the matching project_number for that project.'
            ),
        }
    }
    if (!projectInfo && nameProjNum !== undefined) {
        if (parsedProjNum !== undefined && nameProjNum !== parsedProjNum) {
            return {
                error: projectValidationError(
                    `🛠️ AUTONOMOUS HEALING: Conflicting project_number values '${parsed.name}' and ${String(parsedProjNum)}.`,
                    'Pass a single consistent project name or project_number.'
                ),
            }
        }
        const matched = lookupProjectByNumber(registry, parsedProjNum ?? nameProjNum)
        if (matched !== undefined) {
            foundName = matched.foundName
            projectInfo = matched.projectInfo
        }
    }
    if (!projectInfo) {
        return { error: projectNotFoundError(parsed.name) }
    }
    return { foundName, projectInfo }
}

function executeGetProject(
    params: unknown,
    context: ToolContext,
    deps: ProjectReadToolDeps
): Record<string, unknown> {
    const parsed = GetProjectSchemaMcp.parse(params)
    if (isForbiddenProjectKey(parsed.name)) {
        return projectInvalidNameError(parsed.name)
    }
    const registry = sanitizeRegistryPathsForEgress(
        resolveLiveRegistry(context, deps.loadConfig),
        context.config?.runtime
    )
    const match = resolveProjectMatch(parsed, registry, deps.coerceRegistryProjectNumber)
    if (match.error !== undefined || match.projectInfo === undefined || match.foundName === undefined) {
        return match.error ?? projectNotFoundError(parsed.name)
    }
    const resolvedId = match.projectInfo.project_number ?? match.projectInfo.id
    return {
        success: true,
        project: {
            ...match.projectInfo,
            ...(resolvedId !== undefined ? { id: resolvedId, project_number: resolvedId } : {}),
            name: match.foundName,
        },
    }
}

export function getProjectReadTools(
    context: ToolContext,
    deps: ProjectReadToolDeps
): ToolDefinition[] {
    return [
        {
            name: 'list_projects',
            title: 'List Projects',
            description: 'List all registered projects.',
            group: 'admin',
            inputSchema: ListProjectsSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown): Promise<Record<string, unknown>> => {
                try {
                    ListProjectsSchemaMcp.parse(params ?? {})
                    const registry = sanitizeRegistryPathsForEgress(
                        resolveLiveRegistry(context, deps.loadConfig),
                        context.config?.runtime
                    )
                    const items = formatListItems(registry)
                    return Promise.resolve({ success: true, projects: registry, items, data: items })
                } catch (err) {
                    return Promise.resolve({ ...formatHandlerError(err) })
                }
            },
        },
        {
            name: 'get_project',
            title: 'Get Project',
            description: 'Get details of a specific registered project.',
            group: 'admin',
            inputSchema: GetProjectSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown): Promise<Record<string, unknown>> => {
                try {
                    return Promise.resolve(executeGetProject(params, context, deps))
                } catch (err) {
                    return Promise.resolve({ ...formatHandlerError(err) })
                }
            },
        },
    ]
}
