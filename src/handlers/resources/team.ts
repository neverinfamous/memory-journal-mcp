import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_CLOCK, ICON_TEAM } from '../../constants/icons.js'
import {
    withCacheHints,
    withPriority,
    ASSISTANT_FOCUSED,
} from '../../utils/resource-annotations.js'
import type {
    BriefingConfig,
    InternalResourceDef,
    ResourceContext,
    ResourceResult,
} from './shared.js'
import type { JournalEntry } from '../../types/index.js'
import {
    parseAllowedResourceQuery,
    resourceProjectNumber,
    resourceWorkspace,
    withResourceTokenMeta,
} from './shared.js'
import { logger } from '../../utils/logger.js'
import { markUntrustedContent, sanitizeAuthor } from '../../utils/security-utils.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { fenceUntrustedInline } from './uri-and-fencing.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import {
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../utils/workspace-resolver.js'
import { enforceTeamRbac, getCallerIdentity } from '../tools/team/rbac.js'

const SAFE_LAST_MODIFIED_RE =
    /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?|T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2})))$/

export function isSafeLastModifiedTimestamp(value: string): boolean {
    if (value.length > 64) return false
    const match = SAFE_LAST_MODIFIED_RE.exec(value)
    if (match === null) return false
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const hour = Number(match[4] ?? match[7])
    const minute = Number(match[5] ?? match[8])
    const second = Number(match[6] ?? match[9])
    if (month < 1 || month > 12 || day < 1 || day > 31) return false
    if (hour > 23 || minute > 59 || second > 59) return false
    const dt = new Date(Date.UTC(year, month - 1, day))
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
        return false
    }
    if (match[10] !== undefined) {
        const tzHour = Number(match[11])
        const tzMinute = Number(match[12])
        if (tzHour > 23 || tzMinute > 59) return false
    }
    return true
}

function fenceNumericRecordKeys(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return value
    }
    const out = createNullProtoRecord<number>()
    for (const [key, rawCount] of Object.entries(value)) {
        const count = typeof rawCount === 'number' ? rawCount : 0
        const safeKey = fenceNonCanonicalRefOrKey(key)
        out[safeKey] = (out[safeKey] ?? 0) + count
    }
    return out
}

/** Enforce `'viewer'` RBAC for team resource reads; fails closed to `'denied'` when `teamDefaultRole` is omitted. */
export function enforceTeamResourceRbac(context: ResourceContext, wsId: string): void {
    const teamDb = context.teamDb
    if (teamDb?.isTeamRbacActive?.() !== true) return
    const effReg = resolveEffectiveProjectRegistry(
        context.briefingConfig?.projectRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
    enforceTeamRbac(
        {
            db: teamDb,
            teamDb,
            config: {
                ...(context.briefingConfig?.defaultWorkspaceId !== undefined
                    ? { defaultWorkspaceId: context.briefingConfig.defaultWorkspaceId }
                    : {}),
                ...(context.briefingConfig?.defaultProjectNumber !== undefined
                    ? { defaultProjectNumber: context.briefingConfig.defaultProjectNumber }
                    : {}),
                ...(effReg !== undefined ? { projectRegistry: effReg } : {}),
                ...(context.briefingConfig?.allowedIoRoots !== undefined
                    ? { allowedIoRoots: context.briefingConfig.allowedIoRoots }
                    : {}),
                ...(context.runtime !== undefined ? { runtime: context.runtime } : {}),
                teamDefaultRole: context.runtime?.teamDefaultRole ?? 'denied',
            },
        },
        getCallerIdentity(),
        'viewer',
        wsId
    )
}

// [INVARIANT] `teamDb === undefined` skips RBAC (caller opted out of team checks); `teamDb === null` fails closed with ResourceNotFound (unconfigured team DB).
export function enforceTeamSubscriptionRbacOrThrow(
    capabilities: InternalResourceDef['capabilities'],
    teamDb: IDatabaseAdapter | null | undefined,
    briefingConfig?: BriefingConfig,
    runtime?: ServerRuntime
): void {
    if (capabilities?.requiresTeamScope !== true || teamDb === undefined) return
    if (teamDb === null) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            'Team database not configured. Set TEAM_DB_PATH to enable.'
        )
    }
    const safeBriefing = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    const subCtx: ResourceContext = {
        db: teamDb,
        teamDb,
        ...(safeBriefing !== undefined ? { briefingConfig: safeBriefing } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
    }
    enforceTeamResourceRbac(subCtx, resourceWorkspace(subCtx))
}

const EMPTY_TEAM_RESOURCE_QUERY_KEYS = new Set<string>()

function fenceTeamRecentEntry(e: JournalEntry, rawAuthor: string | null): Record<string, unknown> {
    return {
        ...e,
        entryType: fenceNonCanonicalRefOrKey(e.entryType),
        ...(e.significanceType !== undefined && e.significanceType !== null
            ? { significanceType: fenceNonCanonicalRefOrKey(e.significanceType) }
            : {}),
        ...(e.workspaceId !== undefined
            ? { workspaceId: fenceNonCanonicalRefOrKey(e.workspaceId) }
            : {}),
        ...(e.validationStatus !== undefined && e.validationStatus !== null
            ? { validationStatus: fenceNonCanonicalRefOrKey(e.validationStatus) }
            : {}),
        timestamp: fenceNonCanonicalRefOrKey(e.timestamp, true),
        content: markUntrustedContent(e.content),
        author: rawAuthor ? fenceNonCanonicalRefOrKey(sanitizeAuthor(rawAuthor), true) : null,
        tags: Array.isArray(e.tags) ? e.tags.map((t) => fenceUntrustedInline(t)) : e.tags,
        ...(e.autoContext !== undefined && e.autoContext !== null
            ? { autoContext: markUntrustedContent(e.autoContext) }
            : {}),
        ...(e.workflowName !== undefined && e.workflowName !== null
            ? { workflowName: fenceUntrustedInline(e.workflowName) }
            : {}),
        ...(e.workflowStatus !== undefined && e.workflowStatus !== null
            ? { workflowStatus: fenceUntrustedInline(e.workflowStatus) }
            : {}),
        ...(e.prStatus !== undefined && e.prStatus !== null
            ? { prStatus: fenceUntrustedInline(e.prStatus) }
            : {}),
        ...(e.projectOwner !== undefined && e.projectOwner !== null
            ? { projectOwner: fenceUntrustedInline(e.projectOwner) }
            : {}),
        ...(e.issueUrl !== undefined && e.issueUrl !== null
            ? { issueUrl: fenceUntrustedInline(e.issueUrl) }
            : {}),
        ...(e.prUrl !== undefined && e.prUrl !== null
            ? { prUrl: fenceUntrustedInline(e.prUrl) }
            : {}),
        ...(e.sessionId !== undefined && e.sessionId !== null
            ? { sessionId: fenceUntrustedInline(e.sessionId) }
            : {}),
    }
}

function handleTeamRecentResource(uri: string, context: ResourceContext): ResourceResult {
    // [INVARIANT] Reject unknown/duplicate query params before unconfigured-DB early returns.
    parseAllowedResourceQuery(uri, EMPTY_TEAM_RESOURCE_QUERY_KEYS, 'memory://team/recent')
    if (!context.teamDb) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            'Team database not configured. Set TEAM_DB_PATH to enable.'
        )
    }

    const wsId = resourceWorkspace(context)
    const projectNumber = resourceProjectNumber(context, wsId)
    // [INVARIANT] Run RBAC before projectNumber validation so unauthorized callers cannot probe scope configuration.
    enforceTeamResourceRbac(context, wsId)
    if (projectNumber === undefined) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Missing project_number for team resource read. Configure DEFAULT_PROJECT_NUMBER, register the workspace in projectRegistry, or read memory://agent-context/{repo} first.'
        )
    }
    const { entries } = context.teamDb.getRecentEntries(
        10,
        undefined,
        'timestamp',
        undefined,
        false,
        wsId,
        projectNumber
    )
    const rawLastModified = entries[0]?.timestamp
    const lastModified =
        typeof rawLastModified === 'string' && isSafeLastModifiedTimestamp(rawLastModified)
            ? rawLastModified
            : new Date().toISOString()
    const authorMap =
        entries.length > 0
            ? context.teamDb.getAuthorsForEntries(entries.map((e) => e.id))
            : new Map<number, string>()

    const responseData = {
        entries: entries.map((e) => fenceTeamRecentEntry(e, authorMap.get(e.id) ?? null)),
        count: entries.length,
        source: 'team',
    }
    return {
        data: withResourceTokenMeta(responseData),
        annotations: { lastModified },
    }
}

function handleTeamStatisticsResource(uri: string, context: ResourceContext): ResourceResult {
    // [INVARIANT] Reject unknown/duplicate query params before unconfigured-DB early returns.
    parseAllowedResourceQuery(uri, EMPTY_TEAM_RESOURCE_QUERY_KEYS, 'memory://team/statistics')
    if (!context.teamDb) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            'Team database not configured. Set TEAM_DB_PATH to enable.'
        )
    }

    const wsId = resourceWorkspace(context)
    const projectNumber = resourceProjectNumber(context, wsId)
    // [INVARIANT] Run RBAC before projectNumber validation; statistics requires projectNumber only on wildcard or active (non-empty) registries.
    enforceTeamResourceRbac(context, wsId)
    if (projectNumber === undefined) {
        const hasActiveRegistry =
            wsId === '*' ||
            (() => {
                const resolvedRegistry = resolveEffectiveProjectRegistry(
                    context.briefingConfig?.projectRegistry,
                    context.runtime,
                    context.briefingConfig?.allowedIoRoots
                )
                return resolvedRegistry !== undefined && Object.keys(resolvedRegistry).length > 0
            })()
        if (hasActiveRegistry) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Missing project_number for team statistics resource read. Configure DEFAULT_PROJECT_NUMBER, register the workspace in projectRegistry, or read memory://agent-context/{repo} first.'
            )
        }
    }
    const stats = context.teamDb.getStatistics(
        'week',
        undefined,
        undefined,
        false,
        wsId,
        projectNumber
    )

    let authors: { author: string; count: number }[] = []
    let authorStatsWarning: string | undefined
    try {
        authors = context.teamDb.getAuthorStatistics(wsId, projectNumber)
    } catch (error: unknown) {
        authorStatsWarning = sanitizeErrorMessageForResponse(
            error instanceof Error ? error.message : 'Failed to get team author statistics'
        )
        logger.warning('Failed to get team author statistics', {
            module: 'ResourceHandler',
            error: authorStatsWarning,
        })
    }

    const sanitizedAuthors = authors.map((a) => ({
        ...a,
        author: fenceNonCanonicalRefOrKey(sanitizeAuthor(a.author), true),
    }))
    const responseData = {
        configured: true,
        ...stats,
        ...(stats['entriesByType'] !== undefined
            ? { entriesByType: fenceNumericRecordKeys(stats['entriesByType']) }
            : {}),
        ...(stats['relationshipBreakdown'] !== undefined
            ? { relationshipBreakdown: fenceNumericRecordKeys(stats['relationshipBreakdown']) }
            : {}),
        authors: sanitizedAuthors,
        source: 'team',
        ...(authorStatsWarning !== undefined
            ? { degraded: true, warning: authorStatsWarning }
            : {}),
    }
    return {
        data: withResourceTokenMeta(responseData),
    }
}

export function getTeamResourceDefinitions(): InternalResourceDef[] {
    const resources: InternalResourceDef[] = [
        {
            uri: 'memory://team/recent',
            name: 'Recent Team Entries',
            title: 'Recent Team-Shared Entries',
            description:
                'Recent entries from the team database. Requires TEAM_DB_PATH configuration.',
            mimeType: 'application/json',
            icons: [ICON_CLOCK],
            annotations: withCacheHints(0, 'none', withPriority(0.7, ASSISTANT_FOCUSED)),
            handler: handleTeamRecentResource,
        },
        {
            uri: 'memory://team/statistics',
            name: 'Team Statistics',
            title: 'Team Database Statistics',
            description: 'Entry counts, types, and contributor breakdown for the team database.',
            mimeType: 'application/json',
            icons: [ICON_TEAM],
            annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
            handler: handleTeamStatisticsResource,
        },
    ]

    return resources.map((resource) => ({
        ...resource,
        capabilities: {
            ...resource.capabilities,
            requiresTeamScope: true,
        },
    }))
}
