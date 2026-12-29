/**
 * Memory Journal MCP Server - Insights Resources
 *
 * Resources for surfacing analytics snapshots on demand:
 * - memory://insights/digest — Latest analytics digest snapshot
 * - memory://insights/team-collaboration — Team collaboration matrix
 */

import { ICON_ANALYTICS } from '../../constants/icons.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../utils/resource-annotations.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from './shared.js'
import {
    parseAllowedResourceQuery,
    resourceProjectNumber,
    resourceWorkspace,
    sliceUntrustedInline,
} from './shared.js'
import { sanitizeAuthor } from '../../utils/security-utils.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import { enforceTeamResourceRbac } from './team.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { injectTokenEstimate } from '../../observability/token-estimator.js'
import { resolveCachedOrLiveDigest } from './core/briefing/insights-section.js'
import { extractPreview } from './core/briefing/preview-helpers.js'
import type { TeamCollaborationMatrixResult } from '../../database/core/vector-and-admin-interfaces.js'

const DIGEST_PREVIEW_LIMIT = 200
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const EMPTY_INSIGHTS_QUERY_KEYS = new Set<string>()
const sanitizeAndFenceAuthor = (author: string): string =>
    fenceNonCanonicalRefOrKey(sanitizeAuthor(author), true)

function sanitizeTeamCollaborationMatrix(
    matrix: TeamCollaborationMatrixResult
): TeamCollaborationMatrixResult {
    const authorCache = new Map<string, string>()
    const fenceCachedAuthor = (author: string): string => {
        const cached = authorCache.get(author)
        if (cached !== undefined) return cached
        const fenced = sanitizeAndFenceAuthor(author)
        authorCache.set(author, fenced)
        return fenced
    }
    return {
        ...matrix,
        authorActivity: Array.isArray(matrix.authorActivity)
            ? matrix.authorActivity.map((a) => ({
                  ...a,
                  ...(typeof a.author === 'string' ? { author: fenceCachedAuthor(a.author) } : {}),
              }))
            : [],
        crossAuthorLinks: Array.isArray(matrix.crossAuthorLinks)
            ? matrix.crossAuthorLinks.map((l) => ({
                  ...l,
                  ...(typeof l.fromAuthor === 'string'
                      ? { fromAuthor: fenceCachedAuthor(l.fromAuthor) }
                      : {}),
                  ...(typeof l.toAuthor === 'string'
                      ? { toAuthor: fenceCachedAuthor(l.toAuthor) }
                      : {}),
              }))
            : [],
        impactFactor: Array.isArray(matrix.impactFactor)
            ? matrix.impactFactor.map((f) => ({
                  ...f,
                  ...(typeof f.author === 'string' ? { author: fenceCachedAuthor(f.author) } : {}),
              }))
            : [],
    }
}

function sanitizeDigestSnapshot(snapshot: unknown): unknown {
    if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
        return snapshot
    }
    let changed = false
    const updates: Record<string, unknown> = {}

    if (Object.hasOwn(snapshot, 'topImportanceEntries')) {
        const rawTop: unknown = Reflect.get(snapshot, 'topImportanceEntries')
        if (Array.isArray(rawTop)) {
            changed = true
            updates['topImportanceEntries'] = rawTop.map((item: unknown) => {
                if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
                const preview: unknown = Reflect.get(item, 'preview')
                if (typeof preview !== 'string') return item
                return {
                    ...item,
                    preview: sliceUntrustedInline(
                        extractPreview(preview, DIGEST_PREVIEW_LIMIT),
                        DIGEST_PREVIEW_LIMIT + 1
                    ),
                }
            })
        }
    }

    if (Object.hasOwn(snapshot, 'staleProjects')) {
        const rawStale: unknown = Reflect.get(snapshot, 'staleProjects')
        if (Array.isArray(rawStale)) {
            changed = true
            updates['staleProjects'] = rawStale.map((item: unknown) => {
                if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
                const lastEntryDate: unknown = Reflect.get(item, 'lastEntryDate')
                if (typeof lastEntryDate !== 'string') return item
                return {
                    ...item,
                    lastEntryDate: fenceNonCanonicalRefOrKey(lastEntryDate, true),
                }
            })
        }
    }

    if (Object.hasOwn(snapshot, 'computedAt')) {
        const snapshotComputedAt: unknown = Reflect.get(snapshot, 'computedAt')
        if (typeof snapshotComputedAt === 'string') {
            changed = true
            updates['computedAt'] = fenceNonCanonicalRefOrKey(snapshotComputedAt, true)
        }
    }

    return changed ? { ...snapshot, ...updates } : snapshot
}

export const digestInsightsResource: InternalResourceDef = {
    uri: 'memory://insights/digest',
    name: 'Analytics Digest',
    title: 'Latest Analytics Digest Snapshot',
    description:
        'Full analytics digest with activity trends, significance spikes, stale projects, relationship density, and top importance entries.',
    mimeType: 'application/json',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.5, ASSISTANT_FOCUSED)),
    handler: (uri: string, context: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_INSIGHTS_QUERY_KEYS, 'memory://insights/digest')
        const lastModified = new Date().toISOString()
        const wsId = resourceWorkspace(context)

        const resolved = resolveCachedOrLiveDigest(context, wsId, { allowRawPersisted: true })
        if (resolved !== null) {
            const payload =
                resolved.source === 'computed'
                    ? {
                          success: true,
                          snapshot: sanitizeDigestSnapshot(resolved.snapshot),
                          source: 'computed',
                      }
                    : {
                          success: true,
                          snapshot: sanitizeDigestSnapshot(resolved.snapshot),
                          ...(resolved.computedAt !== undefined
                              ? { computedAt: fenceNonCanonicalRefOrKey(resolved.computedAt, true) }
                              : {}),
                          source: 'persisted',
                      }
            return {
                data: injectTokenEstimate(payload),
                annotations: {
                    lastModified:
                        resolved.source === 'persisted' &&
                        resolved.computedAt !== undefined &&
                        ISO_TIMESTAMP_RE.test(resolved.computedAt)
                            ? resolved.computedAt
                            : lastModified,
                },
            }
        }

        throw new ProtocolError(ProtocolErrorCode.InternalError,
            'No digest available for the current workspace.'
        )
    },
}

// [BOUNDARY] Runs `enforceTeamResourceRbac` before requiring `project_number` when `wsId === '*'` or a registry is active; sanitizes and fences contributor authors via `sanitizeAndFenceAuthor` (memoized per response).
export const teamCollaborationResource: InternalResourceDef = {
    uri: 'memory://insights/team-collaboration',
    name: 'Team Collaboration Matrix',
    title: 'Team Collaboration Insights',
    description:
        'Cross-author collaboration metrics: activity heatmap, cross-linking patterns, and impact factor per contributor. Requires TEAM_DB_PATH.',
    mimeType: 'application/json',
    capabilities: { requiresTeamScope: true },
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.4, ASSISTANT_FOCUSED)),
    handler: (uri: string, context: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(
            uri,
            EMPTY_INSIGHTS_QUERY_KEYS,
            'memory://insights/team-collaboration'
        )
        const lastModified = new Date().toISOString()

        if (!context.teamDb) {
            throw new ProtocolError(ProtocolErrorCode.ResourceNotFound, 'Team database not configured — set TEAM_DB_PATH to enable.')
        }

        const wsId = resourceWorkspace(context)
        const projectNumber = resourceProjectNumber(context, wsId)
        enforceTeamResourceRbac(context, wsId)
        const resolvedRegistry = resolveEffectiveProjectRegistry(
            context.briefingConfig?.projectRegistry,
            context.runtime,
            context.briefingConfig?.allowedIoRoots
        )
        const hasActiveRegistry =
            resolvedRegistry !== undefined && Object.keys(resolvedRegistry).length > 0
        if ((wsId === '*' || hasActiveRegistry) && projectNumber === undefined) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Team collaboration resource requires an explicit project_number bound to the workspace'
            )
        }

        try {
            const matrix = context.teamDb.getTeamCollaborationMatrix({
                period: 'month',
                limit: 100,
                workspaceId: wsId,
                ...(projectNumber !== undefined ? { projectNumber } : {}),
            })
            const sanitizedMatrix = sanitizeTeamCollaborationMatrix(matrix)
            const data = { success: true, matrix: sanitizedMatrix }
            return {
                data: injectTokenEstimate(data),
                annotations: { lastModified },
            }
        } catch (error) {
            if (error instanceof ProtocolError) throw error
            throw new ProtocolError(
                ProtocolErrorCode.InternalError,
                sanitizeErrorMessageForResponse(error instanceof Error ? error.message : String(error))
            )
        }
    },
}

export function getInsightResourceDefinitions(): InternalResourceDef[] {
    return [digestInsightsResource, teamCollaborationResource]
}
