/**
 * Helpers for `createServerInstance` (instruction generation, mutation
 * notifications, error formatting, briefing config resolution).
 */

import { readResource } from '../../../handlers/resources/index.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import type { DEFAULT_BRIEFING_CONFIG } from '../../../handlers/resources/shared.js'
import { getSerializedPayloadJson } from '../../../observability/token-estimator.js'
import { markResourceReadTelemetryRecorded } from '../../resource-query-registration.js'
import {
    findCanonicalRegistryKey,
    getActiveSessionProject,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import { isRegistryDeeplyFrozen } from '../../../utils/workspace-registry-match.js'
import {
    filterRegistryForNetworkTransport,
    stripRemovedNetworkDefaultScope,
} from '../../../utils/project-registry-guards.js'
import {
    activeProjectRegistry,
    isForbiddenProjectKey,
    pairStoredScope,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../utils/write-scope.js'
import {
    attachStdioCloseCleanup,
    formatToolFailure,
    mapResourceReadError,
    normalizeRfc3339,
    notifyMutationSubscribers,
} from './resource-read-errors.js'
export { attachStdioCloseCleanup, formatToolFailure, notifyMutationSubscribers }
import type { ResourceReadHandler } from '../../registration.js'
import type { ServerContext, ServerOptions } from '../types.js'
export {
    buildServerInstructions,
    getCachedReadOnlyHints,
} from './server-instructions-cache.js'
export {
    isStandardSchemaWithJson,
    relaxInputSchemaForMcp,
    relaxOutputSchemaForMcp,
} from './schema-relaxation.js'

function resolveDefaultBriefingProject(params: {
    canonicalWs: string | undefined
    canonicalConfigWs: string | undefined
    registryProject: number | undefined
    applicableDefaultProj: number | undefined
    resolvedRegistry: typeof DEFAULT_BRIEFING_CONFIG['projectRegistry']
    sessionCtx: { workspaceId?: string; projectNumber?: number }
    isNetworkTransport?: boolean
}): number | undefined {
    const {
        canonicalWs,
        canonicalConfigWs,
        registryProject,
        applicableDefaultProj,
        resolvedRegistry,
        sessionCtx,
        isNetworkTransport,
    } = params

    if (canonicalConfigWs !== undefined && applicableDefaultProj !== undefined) {
        return (
            pairStoredScope(
                canonicalConfigWs,
                applicableDefaultProj,
                activeProjectRegistry(resolvedRegistry, isNetworkTransport === true)
            ).projectNumber ?? undefined
        )
    }

    const sessionMatchesWs =
        sessionCtx.workspaceId === undefined
            ? canonicalWs === undefined || canonicalWs.toLowerCase() === 'default'
            : canonicalWs === undefined ||
              sameWorkspaceScope(sessionCtx.workspaceId, canonicalWs, resolvedRegistry)
    const candidateProj =
        registryProject ?? applicableDefaultProj ?? (sessionMatchesWs ? sessionCtx.projectNumber : undefined)
    const claimedElsewhere =
        canonicalWs !== undefined &&
        candidateProj !== undefined &&
        resolvedRegistry !== undefined &&
        Object.entries(resolvedRegistry).some(
            ([k, v]) =>
                v.project_number === candidateProj &&
                !sameWorkspaceScope(k, canonicalWs, resolvedRegistry)
        )
    if (canonicalConfigWs === undefined && claimedElsewhere) return registryProject

    if (
        canonicalConfigWs !== undefined &&
        registryProject === undefined &&
        sessionCtx.projectNumber !== undefined &&
        candidateProj === sessionCtx.projectNumber &&
        claimedElsewhere
    ) {
        return undefined
    }

    if (canonicalWs?.toLowerCase() === 'default' && registryProject === undefined) {
        if (applicableDefaultProj !== undefined) {
            return applicableDefaultProj
        }
        return sessionCtx.workspaceId === undefined ||
            sessionCtx.workspaceId.toLowerCase() === 'default'
            ? sessionCtx.projectNumber
            : undefined
    }
    return candidateProj
}

const NETWORK_BRIEFING_CACHE_TTL_MS = 1000

const activeBriefingConfigCache = new WeakMap<
    object,
    { rootsKey: string; network: boolean; expiresAt: number; resolved: typeof DEFAULT_BRIEFING_CONFIG }
>()

function sanitizeScopeWorkspaceId(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined
    const trimmed = raw.trim()
    return trimmed !== '' && trimmed !== '*' && !isForbiddenProjectKey(raw) ? trimmed : undefined
}

function resolveActiveScopeDefaults(
    scopeInput: {
        projectRegistry?: typeof DEFAULT_BRIEFING_CONFIG['projectRegistry'] | undefined
        defaultWorkspaceId?: string | undefined
        defaultProjectNumber?: number | undefined
    },
    sessionCtx: { workspaceId?: string; projectNumber?: number },
    isNetworkTransport = false
): {
    resolvedDefaultWs: string | undefined
    resolvedDefaultProj: number | undefined
} {
    const resolvedRegistry = scopeInput.projectRegistry
    const configuredWs = sanitizeScopeWorkspaceId(scopeInput.defaultWorkspaceId)
    const sessionWs = sanitizeScopeWorkspaceId(sessionCtx.workspaceId)
    const configuredProjectWs =
        configuredWs === undefined && scopeInput.defaultProjectNumber !== undefined
            ? uniqueWorkspaceForProject(scopeInput.defaultProjectNumber, resolvedRegistry)
            : undefined
    const resolvedDefaultWs = configuredWs ?? configuredProjectWs ?? sessionWs
    const canonicalWs =
        resolvedDefaultWs !== undefined
            ? (findCanonicalRegistryKey(resolvedDefaultWs, resolvedRegistry) ??
              (resolvedDefaultWs.toLowerCase() === 'default' ? 'default' : resolvedDefaultWs))
            : undefined
    const canonicalConfigWs =
        configuredWs !== undefined
            ? (findCanonicalRegistryKey(configuredWs, resolvedRegistry) ??
              (configuredWs.toLowerCase() === 'default' ? 'default' : configuredWs))
            : undefined
    const effectiveDefaultOwnerWs =
        canonicalConfigWs ??
        (resolvedRegistry !== undefined
            ? (findCanonicalRegistryKey('default', resolvedRegistry) ?? 'default')
            : 'default')
    const briefingDefaultApplies =
        canonicalWs === undefined ||
        sameWorkspaceScope(effectiveDefaultOwnerWs, canonicalWs, resolvedRegistry)
    const registryProject =
        canonicalWs !== undefined &&
        resolvedRegistry !== undefined &&
        Object.hasOwn(resolvedRegistry, canonicalWs)
            ? resolvedRegistry[canonicalWs]?.project_number
            : undefined
    const applicableDefaultProj = briefingDefaultApplies
        ? scopeInput.defaultProjectNumber
        : undefined
    const resolvedDefaultProj = resolveDefaultBriefingProject({
        canonicalWs,
        canonicalConfigWs,
        registryProject,
        applicableDefaultProj,
        resolvedRegistry,
        sessionCtx,
        isNetworkTransport,
    })
    return { resolvedDefaultWs: canonicalWs, resolvedDefaultProj }
}

function scopeBriefingConfigForNetwork(
    briefingConfig: typeof DEFAULT_BRIEFING_CONFIG,
    allowedIoRoots: string[],
    effectiveNetwork: boolean
): {
    projectRegistry: typeof DEFAULT_BRIEFING_CONFIG['projectRegistry']
    defaultWorkspaceId: string | undefined
    defaultProjectNumber: number | undefined
} {
    if (!effectiveNetwork) {
        return {
            projectRegistry: briefingConfig.projectRegistry,
            defaultWorkspaceId: briefingConfig.defaultWorkspaceId,
            defaultProjectNumber: briefingConfig.defaultProjectNumber,
        }
    }
    const resolvedRegistry = filterRegistryForNetworkTransport(
        briefingConfig.projectRegistry,
        true,
        allowedIoRoots
    )
    const stripped = stripRemovedNetworkDefaultScope(
        briefingConfig.projectRegistry,
        resolvedRegistry,
        briefingConfig.defaultWorkspaceId,
        briefingConfig.defaultProjectNumber
    )
    return {
        projectRegistry: resolvedRegistry,
        defaultWorkspaceId: stripped.defaultWorkspaceId,
        defaultProjectNumber: stripped.defaultProjectNumber,
    }
}

/**
 * Merge live briefing config with server-level defaults.
 * [INVARIANT] Sticky session context is only consulted when `sessionRuntime` is explicitly
 * supplied (e.g., direct scoped callers or unit tests). Tool calls, `createResourceReadHandler`
 * (see below), and `registerPrompts` all pass `undefined` so sticky session state never mutates
 * shared `customToolHandlerConfig`.
 * `registryProject` takes precedence when `canonicalConfigWs` is unset
 * (`registryProject ?? applicableDefaultProj`), and `pairStoredScope` validates compatibility
 * when `canonicalConfigWs` is set.
 */
export function resolveActiveBriefingConfig(
    briefingConfig: typeof DEFAULT_BRIEFING_CONFIG,
    allowedIoRoots: string[],
    sessionRuntime?: object | null,
    isNetworkTransport?: boolean
): typeof DEFAULT_BRIEFING_CONFIG {
    const effectiveNetwork = isNetworkTransport === true || isEffectiveNetworkTransport(sessionRuntime)
    const sessionCtx: { workspaceId?: string; projectNumber?: number } =
        sessionRuntime !== undefined ? getActiveSessionProject(sessionRuntime) : {}
    const hasSessionOverride =
        sessionCtx.workspaceId !== undefined || sessionCtx.projectNumber !== undefined
    const rootsKey = allowedIoRoots.join('\0')
    const canCache =
        !hasSessionOverride &&
        (briefingConfig.projectRegistry === undefined ||
            isRegistryDeeplyFrozen(briefingConfig.projectRegistry))
    const now = Date.now()
    if (canCache) {
        const cached = activeBriefingConfigCache.get(briefingConfig)
        if (
            cached?.rootsKey === rootsKey &&
            cached.network === effectiveNetwork &&
            (!effectiveNetwork ||
                (now < cached.expiresAt && cached.expiresAt - now <= NETWORK_BRIEFING_CACHE_TTL_MS))
        ) {
            return cached.resolved
        }
    }
    const scopedInput = scopeBriefingConfigForNetwork(
        briefingConfig,
        allowedIoRoots,
        effectiveNetwork
    )
    const resolvedRegistry = scopedInput.projectRegistry
    const { resolvedDefaultWs, resolvedDefaultProj } = resolveActiveScopeDefaults(
        scopedInput,
        sessionCtx,
        effectiveNetwork
    )
    const nextConfig: typeof DEFAULT_BRIEFING_CONFIG = {
        commitCount: briefingConfig.commitCount,
        entryCount: briefingConfig.entryCount,
        ...(briefingConfig.summaryCount !== undefined ? { summaryCount: briefingConfig.summaryCount } : {}),
        includeTeam: briefingConfig.includeTeam,
        issueCount: briefingConfig.issueCount,
        prCount: briefingConfig.prCount,
        prStatusBreakdown: briefingConfig.prStatusBreakdown,
        ...(briefingConfig.milestoneCount !== undefined ? { milestoneCount: briefingConfig.milestoneCount } : {}),
        ...(briefingConfig.rulesFilePath !== undefined ? { rulesFilePath: briefingConfig.rulesFilePath } : {}),
        ...(briefingConfig.skillsDirPath !== undefined ? { skillsDirPath: briefingConfig.skillsDirPath } : {}),
        workflowCount: briefingConfig.workflowCount,
        workflowStatusBreakdown: briefingConfig.workflowStatusBreakdown,
        copilotReviews: briefingConfig.copilotReviews,
        ...(briefingConfig.workflowSummary !== undefined ? { workflowSummary: briefingConfig.workflowSummary } : {}),
        ...(briefingConfig.briefingImportanceThreshold !== undefined
            ? { briefingImportanceThreshold: briefingConfig.briefingImportanceThreshold }
            : {}),
        ...(briefingConfig.graphPivots !== undefined ? { graphPivots: briefingConfig.graphPivots } : {}),
        ...(briefingConfig.insights !== undefined ? { insights: briefingConfig.insights } : {}),
        ...(briefingConfig.instructionLevel !== undefined ? { instructionLevel: briefingConfig.instructionLevel } : {}),
        allowedIoRoots,
        ...(resolvedDefaultProj !== undefined ? { defaultProjectNumber: resolvedDefaultProj } : {}),
        ...(resolvedRegistry !== undefined ? { projectRegistry: resolvedRegistry } : {}),
        ...(resolvedDefaultWs !== undefined ? { defaultWorkspaceId: resolvedDefaultWs } : {}),
    }
    if (canCache) {
        activeBriefingConfigCache.set(briefingConfig, {
            rootsKey,
            network: effectiveNetwork,
            expiresAt: effectiveNetwork ? now + NETWORK_BRIEFING_CACHE_TTL_MS : Number.POSITIVE_INFINITY,
            resolved: nextConfig,
        })
    }
    return nextConfig
}

/**
 * Synchronize live runtime config & resolved briefing defaults onto a shared `ToolHandlerConfig`.
 */
export function syncLiveHandlerConfig(
    target: ToolHandlerConfig,
    liveConfig: ReturnType<ServerContext['configManager']['getConfig']>,
    _options: ServerOptions,
    liveBriefing: ReturnType<typeof resolveActiveBriefingConfig>
): void {
    if (target.briefingConfig !== liveBriefing) {
        target.briefingConfig = liveBriefing
    }
    if (target.filterConfig !== liveConfig.toolFilterConfig) {
        target.filterConfig = liveConfig.toolFilterConfig
    }
    const nextFullAccess = liveConfig.codemodeInternalFullAccess
    if (target.codemodeInternalFullAccess !== nextFullAccess) {
        target.codemodeInternalFullAccess = nextFullAccess
    }
    if (target.defaultProjectNumber !== liveBriefing.defaultProjectNumber) {
        target.defaultProjectNumber = liveBriefing.defaultProjectNumber
    }
    if (target.defaultWorkspaceId !== liveBriefing.defaultWorkspaceId) {
        target.defaultWorkspaceId = liveBriefing.defaultWorkspaceId
    }
    if (target.projectRegistry !== liveBriefing.projectRegistry) {
        target.projectRegistry = liveBriefing.projectRegistry
    }
    const dbScope = target.runtime?.dbScopeConfig
    if (dbScope !== null && dbScope !== undefined) {
        dbScope.defaultProjectNumber = liveBriefing.defaultProjectNumber
        dbScope.defaultWorkspaceId = liveBriefing.defaultWorkspaceId
        dbScope.projectRegistry = liveBriefing.projectRegistry
    }
}

/**
 * Create the MCP resource read callback bound to live config and runtime metrics.
 */
export function createResourceReadHandler(
    context: ServerContext,
    options: ServerOptions
): ResourceReadHandler {
    const { configManager, db, teamDb, vectorManager, teamVectorManager, github, allowedIoRoots, runtime } =
        context
    return async (uri: URL, mimeType: string) => {
        const currentConfig = configManager.getConfig()
        // [INVARIANT] Keep operator briefing defaults pure on resource reads; `readResource`
        // receives `runtime` separately and consults sticky session state only for unscoped reads.
        const baseBriefing = resolveActiveBriefingConfig(
            currentConfig.briefingConfig,
            allowedIoRoots,
            undefined,
            options.transport === 'http' ||
            options.statelessHttp === true ||
            isEffectiveNetworkTransport(runtime)
        )
        const activeBriefingConfig =
            options.instructionLevel !== undefined
                ? { ...baseBriefing, instructionLevel: options.instructionLevel }
                : baseBriefing

        try {
            const result = await readResource(
                uri.href,
                db,
                vectorManager,
                currentConfig.toolFilterConfig,
                github,
                teamDb ?? undefined,
                activeBriefingConfig,
                runtime,
                teamVectorManager
            )

            const dataStr =
                typeof result.data === 'string'
                    ? result.data
                    : getSerializedPayloadJson(result.data)
            const normalizedAnnotations =
                result.annotations !== undefined
                    ? {
                          ...result.annotations,
                          ...(result.annotations.lastModified !== undefined
                              ? { lastModified: normalizeRfc3339(result.annotations.lastModified) }
                              : {}),
                      }
                    : undefined

            runtime.metrics.recordResourceRead(uri.href, false)
            markResourceReadTelemetryRecorded()

            return {
                contents: [
                    {
                        uri: uri.href,
                        mimeType: result.mimeType ?? mimeType,
                        text: dataStr,
                        ...(normalizedAnnotations !== undefined
                            ? { annotations: normalizedAnnotations }
                            : {}),
                    },
                ],
            }
        } catch (error) {
            runtime.metrics.recordResourceRead(uri.href, true)
            markResourceReadTelemetryRecorded()
            mapResourceReadError(error)
        }
    }
}
