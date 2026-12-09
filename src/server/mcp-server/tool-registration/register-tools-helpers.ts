import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { readResource } from '../../../handlers/resources/index.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import {
    AuthorizationError,
    ConfigurationError,
    PermissionError,
    ResourceNotFoundError,
    ValidationError,
} from '../../../types/errors.js'
import { InsufficientScopeError } from '../../../auth/errors.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import type { DEFAULT_BRIEFING_CONFIG } from '../../../handlers/resources/shared.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { logger } from '../../../utils/logger.js'
import { isRecord } from '../../../utils/type-guards.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { formatHandlerError, formatZodError } from '../../../utils/error-helpers.js'
import { getSerializedPayloadJson } from '../../../observability/token-estimator.js'
import { markResourceReadTelemetryRecorded } from '../../resource-query-registration.js'
import { findCanonicalRegistryKey, getActiveSessionProject } from '../../../utils/workspace-resolver.js'
import {
    activeProjectRegistry,
    isForbiddenProjectKey,
    pairStoredScope,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../utils/write-scope.js'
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

/**
 * Helpers extracted from `createServerInstance` (instruction generation, mutation
 * notifications, error formatting, briefing config resolution).
 */

export const MUTATING_TOOLS = new Set([
    'create_entry',
    'update_entry',
    'delete_entry',
    'restore_entry',
    'batch_create_entries',
    'batch_update_entries',
    'batch_delete_entries',
    'team_add_member',
    'team_update_member_role',
    'team_remove_member',
])

/** Notify resource subscribers after a successful state-mutating tool call. */
export function notifyMutationSubscribers(
    toolName: string,
    toolArgs?: unknown,
    result?: unknown,
    subscriptionManager?: ToolHandlerConfig['subscriptionManager']
): void {
    const argsRecord = isRecord(toolArgs) ? toolArgs : {}
    const resultRecord = isRecord(result) ? result : {}
    if (
        argsRecord['dry_run'] === true ||
        resultRecord['simulated'] === true ||
        resultRecord['dryRun'] === true ||
        resultRecord['dry_run'] === true
    ) {
        return
    }

    const subMgr = subscriptionManager ?? globalSubscriptionManager
    const logSubErr = (err: unknown): void => {
        logger.debug('Subscription notification failed', { error: err })
    }
    void subMgr.notifyResourceUpdated('memory://briefing').catch(logSubErr)
    void subMgr.notifyResourceUpdated('memory://recent').catch(logSubErr)

    const teamWriteSkipped =
        resultRecord['sharedWithTeam'] === false ||
        typeof resultRecord['teamSkippedReason'] === 'string'
    const touchesTeamStore =
        toolName.startsWith('team_') ||
        (!teamWriteSkipped &&
            (argsRecord['share_with_team'] === true ||
                argsRecord['target'] === 'team' ||
                argsRecord['target'] === 'both' ||
                resultRecord['sharedWithTeam'] === true ||
                (typeof resultRecord['sharedWithTeamCount'] === 'number' &&
                    resultRecord['sharedWithTeamCount'] > 0) ||
                (Array.isArray(argsRecord['entries']) &&
                    argsRecord['entries'].some(
                        (e) => isRecord(e) && e['share_with_team'] === true
                    ))))
    if (touchesTeamStore) {
        void subMgr.notifyResourceUpdated('memory://team/recent').catch(logSubErr)
        void subMgr.notifyResourceUpdated('memory://team/statistics').catch(logSubErr)
    }
}

/** Convert a thrown tool error into the structured error payload and log it for agent healing. */
export function formatToolFailure(
    error: unknown,
    toolName: string,
    args: unknown
): Record<string, unknown> {
    const formatted = formatHandlerError(error)
    const errorResult: Record<string, unknown> = { ...formatted }

    logAgentIssue(
        {
            source: 'MCP',
            action: toolName,
            input: args,
            error: formatted.error,
        },
        error
    )
    return errorResult
}

function resolveDefaultBriefingProject(params: {
    canonicalWs: string | undefined
    canonicalConfigWs: string | undefined
    registryProject: number | undefined
    applicableDefaultProj: number | undefined
    resolvedRegistry: typeof DEFAULT_BRIEFING_CONFIG['projectRegistry']
    sessionCtx: { workspaceId?: string; projectNumber?: number }
}): number | undefined {
    const {
        canonicalWs,
        canonicalConfigWs,
        registryProject,
        applicableDefaultProj,
        resolvedRegistry,
        sessionCtx,
    } = params

    if (canonicalConfigWs !== undefined && applicableDefaultProj !== undefined) {
        return (
            pairStoredScope(
                canonicalConfigWs,
                applicableDefaultProj,
                activeProjectRegistry(resolvedRegistry)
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

const activeBriefingConfigCache = new WeakMap<
    object,
    { roots: string[]; resolved: typeof DEFAULT_BRIEFING_CONFIG }
>()

function sanitizeScopeWorkspaceId(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined
    const trimmed = raw.trim()
    return trimmed !== '' && trimmed !== '*' && !isForbiddenProjectKey(trimmed) ? trimmed : undefined
}

function resolveActiveScopeDefaults(
    briefingConfig: typeof DEFAULT_BRIEFING_CONFIG,
    sessionCtx: { workspaceId?: string; projectNumber?: number }
): {
    resolvedDefaultWs: string | undefined
    resolvedDefaultProj: number | undefined
} {
    const resolvedRegistry = briefingConfig.projectRegistry
    const configuredWs = sanitizeScopeWorkspaceId(briefingConfig.defaultWorkspaceId)
    const sessionWs = sanitizeScopeWorkspaceId(sessionCtx.workspaceId)
    const configuredProjectWs =
        configuredWs === undefined && briefingConfig.defaultProjectNumber !== undefined
            ? uniqueWorkspaceForProject(briefingConfig.defaultProjectNumber, resolvedRegistry)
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
        ? briefingConfig.defaultProjectNumber
        : undefined
    const resolvedDefaultProj = resolveDefaultBriefingProject({
        canonicalWs,
        canonicalConfigWs,
        registryProject,
        applicableDefaultProj,
        resolvedRegistry,
        sessionCtx,
    })
    return { resolvedDefaultWs: canonicalWs, resolvedDefaultProj }
}

/**
 * Merge live briefing config with server-level defaults.
 * [INVARIANT] Sticky session context is only consulted when `sessionRuntime` is supplied
 * (ephemeral, per-read resource/prompt resolution). Tool calls pass `undefined` so session
 * state is never written onto the shared `customToolHandlerConfig`.
 * Explicit configured `defaultProjectNumber` wins over the registry-derived project.
 */
export function resolveActiveBriefingConfig(
    briefingConfig: typeof DEFAULT_BRIEFING_CONFIG,
    allowedIoRoots: string[],
    sessionRuntime?: object | null
): typeof DEFAULT_BRIEFING_CONFIG {
    const sessionCtx: { workspaceId?: string; projectNumber?: number } =
        sessionRuntime !== undefined ? getActiveSessionProject(sessionRuntime) : {}
    const hasSessionOverride =
        sessionCtx.workspaceId !== undefined || sessionCtx.projectNumber !== undefined
    if (!hasSessionOverride) {
        const cached = activeBriefingConfigCache.get(briefingConfig)
        if (cached !== undefined) {
            if (cached.roots === allowedIoRoots) return cached.resolved
        }
    }
    const resolvedRegistry = briefingConfig.projectRegistry
    const { resolvedDefaultWs, resolvedDefaultProj } = resolveActiveScopeDefaults(
        briefingConfig,
        sessionCtx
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
    if (!hasSessionOverride) {
        activeBriefingConfigCache.set(briefingConfig, {
            roots: allowedIoRoots,
            resolved: nextConfig,
        })
    }
    return nextConfig
}

/** Wrap `server.close` and `server.server.onclose` so non-HTTP `stdio` subscriptions release on close. */
export function attachStdioCloseCleanup(
    server: Parameters<typeof globalSubscriptionManager.registerServer>[1] & {
        close?: () => Promise<void>
        server?: { onclose?: (() => void) | undefined }
    }
): void {
    const unregister = (): void => {
        globalSubscriptionManager.unregisterServerIfMatch('stdio', server)
    }
    if (typeof server.close === 'function') {
        const boundClose = server.close.bind(server)
        server.close = async () => {
            unregister()
            return boundClose()
        }
    }
    const inner = server.server
    if (inner !== undefined && typeof inner === 'object') {
        const prevOnClose = inner.onclose
        inner.onclose = () => {
            unregister()
            prevOnClose?.()
        }
    }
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
}

function normalizeRfc3339(ts: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`
    }
    return ts
}

/**
 * Map domain/validation resource-read exceptions to JSON-RPC ProtocolError codes.
 */
function mapResourceReadError(error: unknown): never {
    if (
        error instanceof ProtocolError ||
        error instanceof InsufficientScopeError ||
        error instanceof PermissionError ||
        error instanceof AuthorizationError ||
        error instanceof ConfigurationError
    ) {
        throw error
    }
    if (error instanceof ResourceNotFoundError) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            sanitizeErrorForLogging(error.message)
        )
    }
    if (error instanceof ValidationError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(error.message)
        )
    }
    if (error instanceof z.ZodError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(formatZodError(error))
        )
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, formatHandlerError(error).error)
}

/**
 * Create the MCP resource read callback bound to live config and runtime metrics.
 */
export function createResourceReadHandler(
    context: ServerContext,
    options: ServerOptions
): (
    uri: URL,
    mimeType: string
) => Promise<{
    contents: {
        uri: string
        mimeType: string
        text: string
        annotations?: Record<string, unknown>
    }[]
}> {
    const { configManager, db, teamDb, vectorManager, teamVectorManager, github, allowedIoRoots, runtime } =
        context
    return async (uri: URL, mimeType: string) => {
        const currentConfig = configManager.getConfig()
        // [INVARIANT] Keep operator briefing defaults pure on resource reads; `readResource`
        // receives `runtime` separately and consults sticky session state only for unscoped reads.
        const baseBriefing = resolveActiveBriefingConfig(
            currentConfig.briefingConfig,
            allowedIoRoots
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
