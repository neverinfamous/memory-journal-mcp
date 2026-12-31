import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import type { ToolFilterConfig } from '../../../types/filtering.js'
import { createSandboxPool, type ISandboxPool } from '../../../codemode/sandbox-factory.js'
import { WorkerSandboxPool } from '../../../codemode/worker-sandbox-pool.js'
import { CodeModeSecurityManager } from '../../../codemode/security.js'
import { createJournalApi, getCachedSandboxSchemas, type JournalApi } from '../../../codemode/api/journal-api.js'
import type { RegistryOpsConfig } from '../../../codemode/api/types.js'
import { isFilterEffectivelyReadOnly, isToolVisibleForFilter } from '../../../filtering/tool-filter.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import {
    deepFreezeProjectRegistry,
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../../utils/project-registry-guards.js'
import { createNullProtoRecord, isRecord } from '../../../utils/type-guards.js'
import { getRequestContext } from '../../../utils/request-context.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../../utils/workspace-resolver.js'
import { clearBriefingAssuranceCache } from '../../resources/core/briefing/audit-section.js'
import {
    applyDefaultsChange,
    assertValidProjectedScope,
    syncActiveSessionAfterRegistryChange,
    syncContextScopeFromConfigManager,
} from '../admin/project-registry-merge.js'
import { createContextualSecureDispatcher } from './secure-dispatcher.js'
import { getCodemodeInvocationState } from './invocation-store.js'

import { getCoreTools, getStalenessTools } from '../core/index.js'
import { getSearchTools } from '../search/index.js'
import { getAnalyticsTools } from '../analytics.js'
import { getRelationshipTools } from '../relationships.js'
import { getIoTools } from '../io/index.js'
import { getAdminTools } from '../admin/index.js'
import { getGitHubTools } from '../github.js'
import { getGitTools } from '../git.js'
import { getBackupTools } from '../backup.js'
import { getTeamTools } from '../team/index.js'

let globalSandboxPool: ISandboxPool | null = null

// [INVARIANT] Disposed WorkerSandboxPool singletons are recreated lazily rather than reused.
export function getSandboxPool(): ISandboxPool {
    if (
        globalSandboxPool === null ||
        (globalSandboxPool instanceof WorkerSandboxPool && globalSandboxPool.isDisposed)
    ) {
        globalSandboxPool = createSandboxPool()
    }
    return globalSandboxPool
}

let globalSecurityManager: CodeModeSecurityManager | null = null

export function getSecurityManager(): CodeModeSecurityManager {
    globalSecurityManager ??= new CodeModeSecurityManager()
    return globalSecurityManager
}

export interface CachedCodemodeBundle {
    tools: ToolDefinition[]
    allEnabledTools: ToolDefinition[]
    isSandboxReadonly: boolean
    journalApi: JournalApi
    apiBindings: Record<string, unknown>
    schemas: Record<string, Record<string, string>>
    contextConfig: ToolContext['config']
    filterConfig: ToolFilterConfig | null | undefined
    enabledTools: Set<string> | undefined
    rawFilter: string | undefined
    fullAccess: boolean
    healingEnabled: boolean
}

const MAX_CODEMODE_BUNDLE_ENTRIES = 16
let cachedNonCodeModeTools = new WeakMap<ToolContext, ToolDefinition[]>()
let cachedCodemodeBundles = new WeakMap<ToolContext, Map<string, CachedCodemodeBundle>>()

/**
 * Dispose the Code Mode sandbox pool and security manager (cleanup interval).
 * Safe to call when neither singleton was created; intended for server shutdown.
 */
export function disposeCodemodeResources(): void {
    const pool = globalSandboxPool
    const security = globalSecurityManager
    globalSandboxPool = null
    globalSecurityManager = null
    cachedNonCodeModeTools = new WeakMap<ToolContext, ToolDefinition[]>()
    cachedCodemodeBundles = new WeakMap<ToolContext, Map<string, CachedCodemodeBundle>>()
    pool?.dispose()
    security?.dispose()
}

/**
 * Lazily instantiate and cache non-codemode tools per ToolContext instance.
 */
export function collectNonCodeModeTools(context: ToolContext): ToolDefinition[] {
    const cached = cachedNonCodeModeTools.get(context)
    if (cached !== undefined) {
        return cached
    }

    const tools = [
        ...getCoreTools(context),
        ...getStalenessTools(context),
        ...getSearchTools(context),
        ...getAnalyticsTools(context),
        ...getRelationshipTools(context),
        ...getIoTools(context),
        ...getAdminTools(context),
        ...getGitHubTools(context),
        ...getBackupTools(context),
        ...getTeamTools(context),
        ...getGitTools(context),
    ]

    const filtered = tools.filter((t) => t.name !== 'mj_execute_code')
    cachedNonCodeModeTools.set(context, filtered)
    return filtered
}

function buildFilteredTools(
    sessionContext: ToolContext,
    context: ToolContext,
    readonlyRequested: boolean | undefined
): { tools: ToolDefinition[]; allEnabledTools: ToolDefinition[]; isSandboxReadonly: boolean } {
    let tools = collectNonCodeModeTools(sessionContext)
    const fullAccess = context.config?.codemodeInternalFullAccess === true
    if (!fullAccess && context.config?.filterConfig?.enabledTools !== undefined) {
        const enabledSet = context.config.filterConfig.enabledTools
        const rawFilter = context.config.filterConfig.raw
        tools = tools.filter(
            (t) =>
                t.name !== 'update_configuration' &&
                enabledSet.has(t.name) &&
                isToolVisibleForFilter(t.name, t.annotations?.readOnlyHint, rawFilter)
        )
    } else if (!fullAccess) {
        tools = tools.filter((t) => t.name !== 'update_configuration')
    }
    const allEnabledTools = tools
    const filterConfig = context.config?.filterConfig
    const isGlobalReadonly =
        filterConfig !== null && filterConfig !== undefined
            ? isFilterEffectivelyReadOnly(filterConfig)
            : false
    const isSandboxReadonly = Boolean(readonlyRequested) || isGlobalReadonly
    if (isSandboxReadonly) {
        tools = tools.filter((t) => t.annotations?.readOnlyHint === true)
    }
    return { tools, allEnabledTools, isSandboxReadonly }
}

function toProjectRegistryMap(
    raw: Record<string, unknown>,
    context: ToolContext
): Record<string, ProjectRegistryEntry> {
    const rawMap = createNullProtoRecord<ProjectRegistryEntry>()
    for (const [key, val] of Object.entries(raw)) {
        if (isForbiddenProjectKey(key)) continue
        if (!isRecord(val)) continue
        const auditProfile = parseAuditProfileArray(val['audit_profile'])
        const auditMatchers = parseAuditMatchersRecord(val['audit_matchers'])
        const rawProjNum = val['project_number']
        const rawId = val['id']
        const projNum =
            typeof rawProjNum === 'number' && Number.isSafeInteger(rawProjNum) && rawProjNum > 0
                ? rawProjNum
                : typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
                  ? rawId
                  : undefined
        const entry: ProjectRegistryEntry = {
            path: typeof val['path'] === 'string' ? val['path'] : '',
            ...(projNum !== undefined ? { project_number: projNum } : {}),
            ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
            ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
        }
        rawMap[key] = entry
    }
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    const filtered =
        filterRegistryForNetworkTransport(
            rawMap,
            isNetwork,
            isNetwork ? (context.config?.allowedIoRoots ?? []) : undefined
        ) ?? rawMap
    return deepFreezeProjectRegistry(filtered)
}

function buildRegistryOpsConfig(context: ToolContext): RegistryOpsConfig {
    const cfgMgr = context.config?.runtime?.configManager
    return {
        getConfigFilePath: (): string | undefined =>
            cfgMgr instanceof ConfigManager ? cfgMgr.getConfigFilePath() : undefined,
        ...(context.config?.allowedIoRoots !== undefined
            ? { allowedIoRoots: context.config.allowedIoRoots }
            : {}),
        get networkTransport(): boolean {
            return isEffectiveNetworkTransport(context.config?.runtime)
        },
        findHiddenNetworkConflict: (name, projectNumber): string | undefined => {
            if (!isEffectiveNetworkTransport(context.config?.runtime) || !(cfgMgr instanceof ConfigManager)) {
                return undefined
            }
            const conflict = cfgMgr.findHiddenNetworkScopeConflict(name, projectNumber)
            if (conflict === undefined) return undefined
            return conflict.kind === 'workspace_id'
                ? 'Project name conflicts with an existing out-of-sandbox registration.'
                : `Project number ${String(conflict.projectNumber ?? projectNumber)} is already assigned to an out-of-sandbox registration.`
        },
        validateBeforeSave: (nextRegistry, diskConfig, change): void => {
            const typed = toProjectRegistryMap(nextRegistry, context)
            assertValidProjectedScope(context, typed, change, diskConfig)
        },
        onRegistryUpdate: (nextRegistry, diskConfig, change, diskDefaultsChanged): void => {
            clearBriefingAssuranceCache()
            if (context.config === undefined) return
            const typed = toProjectRegistryMap(nextRegistry, context)
            context.config.projectRegistry = typed
            applyDefaultsChange(context.config, change)
            if (context.config.briefingConfig !== undefined) {
                context.config.briefingConfig.projectRegistry = typed
                applyDefaultsChange(context.config.briefingConfig, change)
            }
            syncActiveSessionAfterRegistryChange(context.config.runtime, change)
            if (cfgMgr instanceof ConfigManager) {
                cfgMgr.recordExternalDiskWrite({
                    diskConfig,
                    visibleRegistry: typed,
                    change,
                    diskDefaultsChanged: diskDefaultsChanged === true,
                })
                syncContextScopeFromConfigManager(context.config, cfgMgr)
            }
        },
    }
}

function createCodemodeBundle(
    sessionContext: ToolContext,
    context: ToolContext,
    readonlyRequested: boolean | undefined,
    fullAccess: boolean,
    healingEnabled: boolean,
    rawFilter: string | undefined
): CachedCodemodeBundle {
    const filterConfig = context.config?.filterConfig
    const filtered = buildFilteredTools(sessionContext, context, readonlyRequested)
    const contextualDispatcher = createContextualSecureDispatcher(filtered.tools)
    // [INVARIANT] Cached bundles are reused across invocations via cachedCodemodeBundles; registry and progress callbacks must read getCodemodeInvocationState() lazily per call to avoid freezing or leaking stale request state.
    const journalApi = createJournalApi(
        filtered.tools,
        contextualDispatcher,
        () => {
            const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
            return resolveEffectiveProjectRegistry(
                getCodemodeInvocationState()?.projectRegistry ?? context.config?.projectRegistry,
                context.config?.runtime,
                isNetwork ? (context.config?.allowedIoRoots ?? []) : context.config?.allowedIoRoots
            )
        },
        buildRegistryOpsConfig(context),
        healingEnabled
    )
    const apiBindings = journalApi.createSandboxBindings(
        () => getCodemodeInvocationState()?.sessionContext.progress
    )
    // [INTENT] Readonly sandboxes populate schemas from allEnabledTools so api-proxy-trap.ts distinguishes readonly-blocked tools from unknown methods.
    const schemas = filtered.isSandboxReadonly
        ? getCachedSandboxSchemas(filtered.allEnabledTools, healingEnabled)
        : journalApi.createSandboxSchemas()

    return {
        tools: filtered.tools,
        allEnabledTools: filtered.allEnabledTools,
        isSandboxReadonly: filtered.isSandboxReadonly,
        journalApi,
        apiBindings,
        schemas,
        contextConfig: context.config,
        filterConfig,
        enabledTools: filterConfig?.enabledTools,
        rawFilter,
        fullAccess,
        healingEnabled,
    }
}

/**
 * Retrieve or build a memoized JournalApi, sandbox bindings, and schema map per
 * session context and active filter/readonly configuration so WorkerSandbox RPC
 * method metadata and schema caches remain warm across invocations.
 */
export function getOrCreateCodemodeBundle(
    sessionContext: ToolContext,
    context: ToolContext,
    readonlyRequested: boolean | undefined
): CachedCodemodeBundle {
    const filterConfig = context.config?.filterConfig
    const fullAccess = context.config?.codemodeInternalFullAccess === true
    const isGlobalReadonly =
        filterConfig !== null && filterConfig !== undefined
            ? isFilterEffectivelyReadOnly(filterConfig)
            : false
    const isSandboxReadonly = Boolean(readonlyRequested) || isGlobalReadonly
    const healingEnabled = context.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false
    const rawFilter = filterConfig?.raw
    const key = `${fullAccess ? '1' : '0'}:${isSandboxReadonly ? '1' : '0'}:${healingEnabled ? '1' : '0'}:${rawFilter ?? ''}`

    let byConfig = cachedCodemodeBundles.get(sessionContext)
    if (byConfig === undefined) {
        byConfig = new Map<string, CachedCodemodeBundle>()
        cachedCodemodeBundles.set(sessionContext, byConfig)
    } else {
        const existing = byConfig.get(key)
        if (
            existing !== undefined &&
            existing.contextConfig === context.config &&
            existing.filterConfig === filterConfig &&
            existing.enabledTools === filterConfig?.enabledTools &&
            existing.rawFilter === rawFilter &&
            existing.fullAccess === fullAccess &&
            existing.healingEnabled === healingEnabled
        ) {
            byConfig.delete(key)
            byConfig.set(key, existing)
            return existing
        }
    }

    const bundle = createCodemodeBundle(
        sessionContext,
        context,
        readonlyRequested,
        fullAccess,
        healingEnabled,
        rawFilter
    )
    byConfig.delete(key)
    if (byConfig.size >= MAX_CODEMODE_BUNDLE_ENTRIES) {
        const oldestKey = byConfig.keys().next().value
        if (oldestKey !== undefined) byConfig.delete(oldestKey)
    }
    byConfig.set(key, bundle)
    return bundle
}
