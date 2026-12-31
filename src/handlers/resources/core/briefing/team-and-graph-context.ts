/**
 * Briefing — Team and Graph Context Section Builders
 */

import { sliceUntrustedInline, type BriefingConfig, type ResourceContext } from '../../shared.js'
import { logger } from '../../../../utils/logger.js'
import { createNullProtoRecord, isRecord } from '../../../../utils/type-guards.js'
import { resolveEffectiveProjectRegistry } from '../../../../utils/workspace-resolver.js'
import { canAccessTeamSilently, isTeamFilterAllowed } from '../../../tools/search/helpers.js'
import type { JournalEntry } from '../../../../types/index.js'
import {
    buildPersonalMirrorIndex,
    isTeamMirrorOf,
    type MirrorCandidate,
} from '../../../../utils/team-mirror.js'
import { cleanPreview, extractEntries } from './context-section.js'
import { previewLabel } from './graph-pivots-section.js'
import { hasCodemodeFullAccess } from '../instructions.js'

const TEAM_PREVIEW_LENGTH = 60

export interface TeamContext {
    teamInfo: { totalEntries: number; latestPreview: string | null }
    teamLatestEntries?: { id: number; timestamp: string; type: string; preview: string }[] | undefined
}

function hydratePersonalMirrorCandidates(
    personalDb: ResourceContext['db'] | undefined,
    teamWorkspace: string,
    fetchCap: number,
    projectNumber: number | null | undefined,
    commitCount: number,
    teamCandidates: readonly JournalEntry[],
    origins: ReadonlyMap<number, number> | undefined,
    personalCandidates: readonly MirrorCandidate[] | undefined
): MirrorCandidate[] {
    const combined: MirrorCandidate[] = personalCandidates ? [...personalCandidates] : []
    if (!personalDb || teamCandidates.length === 0) return combined
    const seenIds = new Set(combined.map((c) => c.id))
    const missingOriginIds: number[] = []
    let hasUnstampedTeamRow = false
    for (const e of teamCandidates) {
        const explicitOrigin =
            'originPersonalId' in e &&
            typeof e.originPersonalId === 'number' &&
            Number.isSafeInteger(e.originPersonalId) &&
            e.originPersonalId > 0
                ? e.originPersonalId
                : undefined
        const originId = origins?.get(e.id) ?? explicitOrigin
        if (originId !== undefined) {
            if (!seenIds.has(originId)) {
                seenIds.add(originId)
                missingOriginIds.push(originId)
            }
        } else {
            hasUnstampedTeamRow = true
        }
    }
    if (missingOriginIds.length > 0 && typeof personalDb.getEntriesByIds === 'function') {
        const hydrated = personalDb.getEntriesByIds(missingOriginIds, teamWorkspace)
        for (const entry of hydrated.values()) {
            combined.push({
                id: entry.id,
                content: entry.content,
                timestamp: entry.timestamp,
                ...(entry.workspaceId !== undefined ? { workspaceId: entry.workspaceId } : {}),
            })
        }
    }
    if (hasUnstampedTeamRow && commitCount > 0 && typeof personalDb.searchEntries === 'function') {
        const cnEntries = extractEntries(
            personalDb.searchEntries('', {
                limit: fetchCap,
                workspaceId: teamWorkspace,
                ...(typeof projectNumber === 'number' ? { projectNumber } : {}),
                tags: ['commit-narrative'],
                sortBy: 'timestamp',
                skipImportanceAttachment: true,
            })
        )
        for (const entry of cnEntries) {
            if (seenIds.has(entry.id)) continue
            seenIds.add(entry.id)
            combined.push({
                id: entry.id,
                content: entry.content,
                timestamp: entry.timestamp,
                ...(entry.workspaceId !== undefined ? { workspaceId: entry.workspaceId } : {}),
            })
        }
    }
    return combined
}

function fetchDistinctTeamBriefingEntries(
    teamDb: NonNullable<ResourceContext['teamDb']>,
    personalDb: ResourceContext['db'] | undefined,
    teamWorkspace: string,
    fetchCap: number,
    projectNumber: number | null | undefined,
    commitCount: number,
    personalCandidates: readonly MirrorCandidate[] | undefined
): JournalEntry[] {
    const teamCandidates =
        typeof projectNumber === 'number'
            ? extractEntries(
                  teamDb.searchEntries('', {
                      limit: fetchCap,
                      projectNumber,
                      workspaceId: teamWorkspace,
                      skipImportanceAttachment: true,
                  })
              )
            : extractEntries(
                  teamDb.getRecentEntries(
                      fetchCap,
                      undefined,
                      'timestamp',
                      undefined,
                      false,
                      teamWorkspace
                  )
              )
    if (teamCandidates.length === 0) return []
    const origins = teamDb.getMirrorOrigins?.(teamCandidates.map((e) => e.id))
    const combinedPersonal = hydratePersonalMirrorCandidates(
        personalDb,
        teamWorkspace,
        fetchCap,
        projectNumber,
        commitCount,
        teamCandidates,
        origins,
        personalCandidates
    )
    if (combinedPersonal.length === 0) return teamCandidates
    const personalIdx = buildPersonalMirrorIndex(combinedPersonal)

    return teamCandidates.filter((e) => {
        const explicitOrigin =
            'originPersonalId' in e &&
            typeof e.originPersonalId === 'number' &&
            Number.isSafeInteger(e.originPersonalId) &&
            e.originPersonalId > 0
                ? e.originPersonalId
                : undefined
        const originId = origins?.get(e.id) ?? explicitOrigin
        return !isTeamMirrorOf(
            {
                id: e.id,
                content: e.content,
                timestamp: e.timestamp,
                ...(e.workspaceId !== undefined ? { workspaceId: e.workspaceId } : {}),
                ...(originId !== undefined ? { originPersonalId: originId } : {}),
            },
            personalIdx
        )
    })
}

// [BOUNDARY] Fails closed silently (returns false to omit team section) when team_search is filtered out, projectNumber is missing under an active registry, or canAccessTeamSilently denies access.
function canBuildScopedTeamContext(
    teamDb: NonNullable<ResourceContext['teamDb']>,
    config: BriefingConfig,
    teamWorkspace: string,
    projectNumber: number | null | undefined,
    runtime: ResourceContext['runtime'],
    filterConfig: ResourceContext['filterConfig'],
    codemodeFullAccess: boolean
): boolean {
    if (
        !isTeamFilterAllowed('team_search', {
            filterConfig,
            codemodeInternalFullAccess: codemodeFullAccess,
        })
    ) {
        return false
    }
    const resolvedRegistry = resolveEffectiveProjectRegistry(
        config.projectRegistry,
        runtime,
        config.allowedIoRoots
    )
    const hasActiveRegistry =
        resolvedRegistry !== undefined && Object.keys(resolvedRegistry).length > 0
    if (typeof projectNumber !== 'number' && hasActiveRegistry) {
        return false
    }
    const accessAllowed = canAccessTeamSilently(
        'search_entries',
        {
            teamDb,
            config: {
                ...(config.defaultWorkspaceId !== undefined
                    ? { defaultWorkspaceId: config.defaultWorkspaceId }
                    : {}),
                ...(config.defaultProjectNumber !== undefined
                    ? { defaultProjectNumber: config.defaultProjectNumber }
                    : {}),
                ...(resolvedRegistry !== undefined ? { projectRegistry: resolvedRegistry } : {}),
                ...(config.allowedIoRoots !== undefined ? { allowedIoRoots: config.allowedIoRoots } : {}),
                ...(runtime !== undefined ? { runtime } : {}),
                teamDefaultRole: runtime?.teamDefaultRole ?? 'denied',
                codemodeInternalFullAccess: codemodeFullAccess,
                ...(filterConfig !== undefined ? { filterConfig } : {}),
            },
        },
        teamWorkspace
    )
    return accessAllowed
}

export function buildTeamContext(
    context: ResourceContext,
    config: BriefingConfig,
    projectNumber?: number | null,
    activeWorkspaceId?: string,
    personalCandidates?: readonly MirrorCandidate[]
): TeamContext | undefined {
    if (!context.teamDb) return undefined

    try {
        const teamWorkspace = activeWorkspaceId ?? config.defaultWorkspaceId ?? 'default'
        if (
            !canBuildScopedTeamContext(
                context.teamDb,
                config,
                teamWorkspace,
                projectNumber,
                context.runtime,
                context.filterConfig,
                hasCodemodeFullAccess(context)
            )
        ) {
            return undefined
        }

        const scopedProject = typeof projectNumber === 'number' ? projectNumber : undefined
        const teamTotalEntries =
            scopedProject !== undefined
                ? context.teamDb.getActiveEntryCount(teamWorkspace, scopedProject)
                : context.teamDb.getActiveEntryCount(teamWorkspace)
        // [INVARIANT] Skip team entry query when the workspace has 0 team entries or `briefingEntries: 0`.
        const fetchCap = Math.max((config.entryCount ?? 3) * 3, 10)
        const distinctTeam =
            teamTotalEntries <= 0 || (config.entryCount ?? 3) <= 0
                ? []
                : fetchDistinctTeamBriefingEntries(
                      context.teamDb,
                      context.db,
                      teamWorkspace,
                      fetchCap,
                      projectNumber,
                      config.commitCount ?? 0,
                      personalCandidates
                  )

        const teamLatestEntry = distinctTeam[0]
        const teamLatest = teamLatestEntry
            ? `#${String(teamLatestEntry.id)}: ${sliceUntrustedInline(cleanPreview(teamLatestEntry.content, TEAM_PREVIEW_LENGTH), TEAM_PREVIEW_LENGTH + 1)}`
            : null
        const teamInfo = {
            totalEntries: teamTotalEntries,
            latestPreview: teamLatest,
        }

        const teamLatestEntries = config.includeTeam
            ? distinctTeam.slice(0, config.entryCount ?? 3).map((e) => ({
                  id: e.id,
                  timestamp: e.timestamp,
                  type: e.entryType,
                  preview: sliceUntrustedInline(
                      cleanPreview(e.content, TEAM_PREVIEW_LENGTH),
                      TEAM_PREVIEW_LENGTH + 1
                  ),
              }))
            : undefined

        return { teamInfo, teamLatestEntries }
    } catch (error) {
        logger.debug('Failed to build team context', {
            module: 'BRIEFING',
            operation: 'team-context',
            error: error instanceof Error ? error.message : String(error),
        })
        return undefined
    }
}

export interface GraphSummary {
    totalRelationships: number
    density: number
    causalMetrics: Record<string, number>
    topHubs: { id: number; preview: string; count: number }[]
    orphanRatio?: number | undefined
    degraded?: boolean | undefined
}

function parseRelationshipComplexity(
    val: unknown
): { totalRelationships: number; avgPerEntry: number } | undefined {
    if (!isRecord(val)) return undefined
    const total = val['totalRelationships']
    const avg = val['avgPerEntry']
    if (typeof total !== 'number' || typeof avg !== 'number') return undefined
    return { totalRelationships: total, avgPerEntry: avg }
}

function parseCausalMetrics(val: unknown): Record<string, number> | undefined {
    if (!isRecord(val)) return undefined
    const out: Record<string, number> = createNullProtoRecord<number>()
    for (const [k, v] of Object.entries(val)) {
        if (typeof v === 'number') {
            out[k] = v
        }
    }
    return out
}

function loadGraphSummaryMetrics(
    db: ResourceContext['db'],
    targetWs: string,
    totalActiveEntries: number
): {
    comp: { totalRelationships: number; avgPerEntry: number }
    causal: Record<string, number>
} | undefined {
    if (typeof db.getGraphSummaryStats === 'function') {
        const narrow = db.getGraphSummaryStats(targetWs, totalActiveEntries)
        return {
            comp: { totalRelationships: narrow.totalRelationships, avgPerEntry: narrow.avgPerEntry },
            causal: narrow.causalMetrics,
        }
    }
    const stats = db.getStatistics('week', undefined, undefined, false, targetWs)
    const comp = parseRelationshipComplexity(stats['relationshipComplexity'])
    const causal = parseCausalMetrics(stats['causalMetrics'])
    return comp && causal ? { comp, causal } : undefined
}

function buildEmptyGraphSummary(): GraphSummary {
    return {
        totalRelationships: 0,
        density: 0,
        causalMetrics: { blocked_by: 0, resolved: 0, caused: 0 },
        topHubs: [],
        orphanRatio: undefined,
    }
}

export function buildGraphContext(
    context: ResourceContext,
    workspaceId?: string,
    precomputedActiveCount?: number,
    options?: { includeHubs?: boolean; includeOrphanRatio?: boolean }
): GraphSummary | undefined {
    try {
        const targetWs = workspaceId ?? 'default'
        const totalActiveEntries =
            precomputedActiveCount ?? context.db.getActiveEntryCount(targetWs)
        if (totalActiveEntries <= 0) return buildEmptyGraphSummary()
        const metrics = loadGraphSummaryMetrics(context.db, targetWs, totalActiveEntries)
        if (!metrics) return undefined
        const { comp, causal } = metrics

        let topHubs: { id: number; preview: string; count: number }[] = []
        let orphanRatio: number | undefined
        let degraded = false
        const includeHubs = options?.includeHubs ?? true
        const includeOrphanRatio = options?.includeOrphanRatio ?? true

        if (comp.totalRelationships === 0) {
            if (includeOrphanRatio && totalActiveEntries > 0) orphanRatio = 1
            return {
                totalRelationships: comp.totalRelationships,
                density: comp.avgPerEntry,
                causalMetrics: causal,
                topHubs,
                orphanRatio,
            }
        }

        if (includeHubs) {
            try {
                topHubs = context.db.getRelationshipHubs(3, targetWs).map((hub) => ({
                    id: hub.entryId,
                    count: hub.totalLinks,
                    // [INTENT] Previews let agents judge whether a hub is worth expanding (bare IDs cannot).
                    preview: previewLabel(hub.content),
                }))
            } catch (error) {
                degraded = true
                logger.warning('Graph hub query failed', {
                    module: 'BRIEFING',
                    operation: 'graph-context',
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
        if (includeOrphanRatio && totalActiveEntries > 0) {
            try {
                orphanRatio = context.db.getOrphanCount(targetWs) / totalActiveEntries
            } catch (error) {
                degraded = true
                logger.warning('Graph orphan-count query failed', {
                    module: 'BRIEFING',
                    operation: 'graph-context',
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }

        return {
            totalRelationships: comp.totalRelationships,
            density: comp.avgPerEntry,
            causalMetrics: causal,
            topHubs,
            orphanRatio,
            ...(degraded ? { degraded: true } : {}),
        }
    } catch (error) {
        logger.debug('Failed to build graph context', {
            module: 'BRIEFING',
            operation: 'graph-context',
            error: error instanceof Error ? error.message : String(error),
        })
        return undefined
    }
}
