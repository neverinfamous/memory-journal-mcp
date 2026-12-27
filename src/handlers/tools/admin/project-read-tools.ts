import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    MAX_AUDIT_MATCHER_KEYS,
    MAX_AUDIT_MATCHER_PREFIXES,
    MAX_AUDIT_PROFILE_ITEMS,
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../../utils/project-registry-guards.js'
import { PROTOTYPE_POLLUTION_KEYS, createNullProtoRecord, isRecord } from '../../../utils/type-guards.js'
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
import { GetProjectSchemaMcp, ListProjectsSchemaMcp, ProjectOutputSchema } from './schemas.js'
import { READ_ONLY } from '../../../utils/annotations.js'

type RawRegistryEntry = ProjectRegistryEntry & { id?: number; description?: string }
type RawRegistry = Record<string, RawRegistryEntry>

export interface ProjectReadToolDeps {
    loadConfig: () => Record<string, unknown>
    coerceRegistryProjectNumber: (raw: number | string | undefined) => number | undefined
}

export type RegistryMap = Record<string, ProjectRegistryEntry>

export interface RegistryKeyChange {
    from: string
    to?: string | undefined
    previousProjectNumber?: number | undefined
    projectNumber?: number | null | undefined
}

export function projectValidationError(
    error: string,
    suggestion = 'Check project parameters and try again.'
): Record<string, unknown> {
    return {
        success: false,
        error,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        suggestion,
        recoverable: true,
    }
}

export function projectInvalidNameError(rawName: string): Record<string, unknown> {
    const detail = PROJECT_KEY_CONTROL_CHAR_RE.test(rawName)
        ? 'Invalid project name: project names must not contain control characters.'
        : `Invalid project name: '${rawName}'`
    return projectValidationError(
        detail,
        'Provide a non-empty project name other than "*" or reserved keys.'
    )
}

export function projectInvalidPathError(
    rawPath: string,
    suggestion: string
): Record<string, unknown> {
    const detail = PROJECT_KEY_CONTROL_CHAR_RE.test(rawPath)
        ? 'Invalid or unsafe project path: project paths must not contain control characters.'
        : `Invalid or unsafe project path: '${rawPath}'`
    return projectValidationError(detail, suggestion)
}

export function projectNotFoundError(name: string): Record<string, unknown> {
    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: Project not found: '${name}'`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        suggestion:
            'Call list_projects (or mj.admin.listProjects()) to verify the project name or project_number and try again.',
        recoverable: true,
    }
}

export function projectConflictError(error: string): Record<string, unknown> {
    return {
        success: false,
        error,
        code: 'CONFLICT',
        category: 'conflict',
        suggestion:
            'Use update_project to modify the existing project or choose a unique project name and project_number.',
        recoverable: true,
    }
}

export function validateOptionalAuditProfile(
    raw: readonly string[] | undefined
): { profile?: string[]; error?: Record<string, unknown> } {
    if (raw === undefined) return {}
    const parsed = parseAuditProfileArray(raw)
    if (parsed === undefined) {
        return {
            error: projectValidationError(
                `Invalid audit_profile: expected 1..${String(MAX_AUDIT_PROFILE_ITEMS)} lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/.`,
                'Pass 1..32 lowercase hyphenated audit slugs (e.g. ["doc-audit", "briefing-audit"]).'
            ),
        }
    }
    return { profile: parsed }
}

export function validateOptionalAuditMatchers(
    raw: Readonly<Record<string, readonly string[]>> | null | undefined
): { matchers?: Record<string, string[]>; clear?: boolean; error?: Record<string, unknown> } {
    if (raw === undefined) return {}
    if (raw === null) return { clear: true }
    const parsed = parseAuditMatchersRecord(raw)
    if (parsed === undefined) {
        return {
            error: projectValidationError(
                `Invalid audit_matchers: expected 1..${String(MAX_AUDIT_MATCHER_KEYS)} non-core audit slugs mapped to 1..${String(MAX_AUDIT_MATCHER_PREFIXES)} repo-relative POSIX path prefixes.`,
                'Pass non-core audit_profile slugs mapped to relative POSIX paths (no wildcards, "..", or Big Four slugs).'
            ),
        }
    }
    return { matchers: parsed }
}

function toRawRegistryEntry(val: unknown): RawRegistryEntry | undefined {
    if (!isRecord(val)) return undefined
    const entry: RawRegistryEntry = {
        path: typeof val['path'] === 'string' ? val['path'] : '',
    }
    for (const k in val) {
        if (!Object.hasOwn(val, k)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(k)) continue
        if (
            k === 'path' ||
            k === 'project_number' ||
            k === 'id' ||
            k === 'description' ||
            k === 'audit_profile' ||
            k === 'audit_matchers'
        ) {
            continue
        }
        Object.defineProperty(entry, k, {
            value: val[k],
            enumerable: true,
            writable: true,
            configurable: true,
        })
    }
    if (
        typeof val['project_number'] === 'number' &&
        Number.isSafeInteger(val['project_number']) &&
        val['project_number'] > 0
    ) {
        entry.project_number = val['project_number']
    }
    if (typeof val['id'] === 'number') {
        entry.id = val['id']
        if (entry.project_number === undefined && Number.isSafeInteger(val['id']) && val['id'] > 0) {
            entry.project_number = val['id']
        }
    }
    if (typeof val['description'] === 'string') entry.description = val['description']
    const profile = parseAuditProfileArray(val['audit_profile'])
    if (profile !== undefined) entry.audit_profile = profile
    const matchers = parseAuditMatchersRecord(val['audit_matchers'])
    if (matchers !== undefined) entry.audit_matchers = matchers
    return entry
}

export function readRegistryObject(value: unknown): RawRegistry | undefined {
    if (!isRecord(value)) return undefined
    const out: RawRegistry = createNullProtoRecord<RawRegistryEntry>()
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const parsed = toRawRegistryEntry(value[key])
        if (parsed !== undefined) {
            out[key] = parsed
        }
    }
    return out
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
    const rawLive =
        readManagerRegistry(mgr) ??
        readRegistryObject(context.config?.briefingConfig?.projectRegistry) ??
        readRegistryObject(context.config?.projectRegistry)
    const live =
        rawLive !== undefined && inMemoryRoots !== undefined
            ? filterValidDiskRegistry(rawLive, inMemoryRoots)
            : rawLive
    const isTestEnv = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true'
    const hasExplicitFile = hasExplicitRegistryConfigFile(context)
    const canReadDisk = isNetwork ? hasExplicitFile : hasExplicitFile || !isTestEnv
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
            id: resolvedId,
            project_number: resolvedId,
            ...match.projectInfo,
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
