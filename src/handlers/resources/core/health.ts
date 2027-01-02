import * as path from 'node:path'
import { getAuthContext } from '../../../auth/auth-context.js'
import { hasScope, SCOPES } from '../../../auth/scopes.js'
import { getGrantedAuthScopes } from '../../../auth/validation.js'
import { getAllToolNames } from '../../../filtering/tool-filter.js'
import { ICON_HEALTH } from '../../../constants/icons.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../../utils/resource-annotations.js'
import { isRecord } from '../../../utils/type-guards.js'
import { logger } from '../../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import type { VectorRebuildProgress } from '../../../vector/vector-search-manager/types.js'
import { isTeamFilterAllowed } from '../../tools/search/team-search-helpers.js'
import { canReadTeamEntriesRbac } from '../../tools/team/rbac.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from '../shared.js'
import { parseAllowedResourceQuery, withResourceTokenMeta } from '../shared.js'
import { redactHomePaths } from './briefing/preview-helpers.js'
import { hasCodemodeFullAccess } from './instructions.js'

const EMPTY_HEALTH_QUERY_KEYS = new Set<string>()

function sanitizeSingleHealthPath(rawPath: string, collapseToBasename: boolean): string {
    if (rawPath === '' || rawPath === ':memory:') return rawPath
    if (collapseToBasename) {
        const base = path.win32.basename(rawPath.replace(/\\/g, '/'))
        return base !== '' ? base : '<redacted>'
    }
    return redactHomePaths(rawPath)
}

export function sanitizeHealthStatusPaths(
    status: unknown,
    collapseToBasename: boolean
): Record<string, unknown> {
    if (!isRecord(status)) return {}
    const out: Record<string, unknown> = { ...status }
    if (isRecord(out['database']) && typeof out['database']['path'] === 'string') {
        out['database'] = {
            ...out['database'],
            path: sanitizeSingleHealthPath(out['database']['path'], collapseToBasename),
        }
    }
    if (isRecord(out['backups']) && typeof out['backups']['directory'] === 'string') {
        out['backups'] = {
            ...out['backups'],
            directory: sanitizeSingleHealthPath(out['backups']['directory'], collapseToBasename),
        }
    }
    return out
}

function getTotalToolCount(): number {
    return getAllToolNames().length
}

function collectVectorHealth(vectorManager: ResourceContext['vectorManager']): {
    available: boolean
    itemCount: number | null
    modelName: string | null
    isReady: boolean
    formatVersionStale: boolean
    rebuildInProgress: boolean
    rebuildProgress?: VectorRebuildProgress
} | null {
    if (!vectorManager) return null
    try {
        const stats = vectorManager.getStats()
        return {
            available: true,
            itemCount: stats.itemCount,
            modelName: stats.modelName,
            isReady: stats.isReady,
            formatVersionStale: stats.formatVersionStale,
            rebuildInProgress: stats.rebuildInProgress,
            ...(stats.rebuildProgress !== undefined
                ? { rebuildProgress: stats.rebuildProgress }
                : {}),
        }
    } catch (err: unknown) {
        logger.debug('Failed to collect vector health stats; returning degraded status', {
            module: 'HealthResource',
            error: sanitizeErrorMessageForResponse(err instanceof Error ? err.message : String(err)),
        })
        return {
            available: false,
            itemCount: 0,
            modelName: null,
            isReady: false,
            formatVersionStale: false,
            rebuildInProgress: false,
        }
    }
}

function collectMetricsSummary(runtime: ResourceContext['runtime']): {
    totalCalls: number
    totalErrors: number
    totalOutputTokens: number
    upSince: string
} | null {
    try {
        const s = runtime?.metrics.getSummary()
        if (!s) return null
        return {
            totalCalls: s.totalCalls,
            totalErrors: s.totalErrors,
            totalOutputTokens: s.totalOutputTokens,
            upSince: s.upSince,
        }
    } catch (err: unknown) {
        logger.debug('Failed to collect metrics summary; returning null', {
            module: 'HealthResource',
            error: sanitizeErrorMessageForResponse(err instanceof Error ? err.message : String(err)),
        })
        return null
    }
}

// [BOUNDARY] Non-admin callers on authenticated/network transports must satisfy SCOPES.TEAM, tool-filter visibility, and team RBAC.
function canExposeTeamHealthDetails(context: ResourceContext, isAdmin: boolean): boolean {
    if (isAdmin) return true
    const auth = getAuthContext()
    const isNetwork = isEffectiveNetworkTransport(context.runtime)
    if (auth !== undefined || isNetwork) {
        if (auth?.authenticated !== true) return false
        const granted = getGrantedAuthScopes(auth)
        if (!hasScope(granted, SCOPES.TEAM)) return false
    }
    if (
        !isTeamFilterAllowed('team_get_vector_index_stats', {
            filterConfig: context.filterConfig,
            codemodeInternalFullAccess: hasCodemodeFullAccess(context),
        })
    ) {
        return false
    }
    if (context.teamDb?.isTeamRbacActive?.() === true) {
        return canReadTeamEntriesRbac(
            context.teamDb,
            { teamDefaultRole: context.runtime?.teamDefaultRole ?? 'denied' },
            '*'
        )
    }
    return true
}

function handleHealthResource(uri: string, context: ResourceContext): ResourceResult {
    parseAllowedResourceQuery(uri, EMPTY_HEALTH_QUERY_KEYS, 'memory://health')
    const auth = getAuthContext()
    const grantedScopes = getGrantedAuthScopes(auth)
    const isAdmin =
        auth?.authenticated === true &&
        (hasScope(grantedScopes, SCOPES.ADMIN) || hasScope(grantedScopes, SCOPES.FULL))
    // [BOUNDARY] Collapse host DB/backup paths to basenames for non-admin callers on network transports to prevent filesystem layout disclosure.
    const collapseNetworkPaths = isEffectiveNetworkTransport(context.runtime) && !isAdmin
    const dbHealth = sanitizeHealthStatusPaths(context.db.getHealthStatus(), collapseNetworkPaths)
    const vectorIndex = collectVectorHealth(context.vectorManager)
    const totalTools = getTotalToolCount()
    const toolFilter = {
        active: context.filterConfig !== null && context.filterConfig !== undefined,
        enabledCount: context.filterConfig?.enabledTools.size ?? totalTools,
        totalCount: totalTools,
        filterString: context.filterConfig?.raw ?? null,
    }
    const lastModified = new Date().toISOString()
    const allowTeamDetails = canExposeTeamHealthDetails(context, isAdmin)

    const payloadData = {
        ...dbHealth,
        vectorIndex,
        toolFilter,
        teamDatabase: context.teamDb
            ? allowTeamDetails
                ? {
                      configured: true,
                      ...sanitizeHealthStatusPaths(
                          context.teamDb.getHealthStatus(),
                          collapseNetworkPaths
                      ),
                      vectorIndex: collectVectorHealth(context.teamVectorManager),
                  }
                : { configured: true }
            : { configured: false },
        audit: context.runtime?.auditLogger
            ? {
                  droppedCount: context.runtime.auditLogger.droppedCount,
                  status: context.runtime.auditLogger.droppedCount > 0 ? 'degraded' : 'ok',
              }
            : { status: 'unknown' },
        metrics: collectMetricsSummary(context.runtime),
        timestamp: lastModified,
    }

    return {
        data: withResourceTokenMeta(payloadData),
        annotations: { lastModified },
    }
}

export const healthResource: InternalResourceDef = {
    uri: 'memory://health',
    name: 'Server Health',
    title: 'Server Health & Diagnostics',
    description:
        'Server health status including database, backups, vector index (real-time stats), and tool filter status',
    mimeType: 'application/json',
    icons: [ICON_HEALTH],
    annotations: withCacheHints(0, 'none', withPriority(0.9, ASSISTANT_FOCUSED)),
    handler: handleHealthResource,
}
