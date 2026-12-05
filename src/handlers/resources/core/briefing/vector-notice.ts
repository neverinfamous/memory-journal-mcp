import { logger } from '../../../../utils/logger.js'
import { canAccessTeamSilently, isTeamFilterAllowed } from '../../../tools/search/team-search-helpers.js'
import type { DEFAULT_BRIEFING_CONFIG, ResourceContext } from '../../shared.js'
import { hasCodemodeFullAccess, resolveHintCodemodeAccess } from '../instructions.js'
import { resolveToolHintName } from './graph-pivots-section.js'

export interface StaleVectorUpgradeNotice {
    scope: 'personal' | 'team' | 'both'
    itemCount: number
    personalToolHint?: string | undefined
    teamToolHint?: string | undefined
}

const VECTOR_NOTICE_TTL_MS = 60_000
let staleCountCache = new WeakMap<object, { at: number; count: number }>()

export function __resetVectorNoticeCacheForTests(): void {
    staleCountCache = new WeakMap()
}

function readStaleCount(vm: ResourceContext['vectorManager'], label: string): number {
    if (vm === undefined || vm === null) return 0
    const now = Date.now()
    try {
        // [INVARIANT] The cheap `isFormatVersionStale()` probe gates the `COUNT(*)`-backed `getStats()` and is
        // never cached; managers lacking the probe bypass the TTL cache so an upgrade is never masked for 60s.
        const hasProbe = typeof vm.isFormatVersionStale === 'function'
        if (hasProbe && !vm.isFormatVersionStale()) {
            staleCountCache.delete(vm)
            return 0
        }
        const cached = hasProbe ? staleCountCache.get(vm) : undefined
        if (cached !== undefined && now - cached.at < VECTOR_NOTICE_TTL_MS) {
            return cached.count
        }
        const stats = vm.getStats()
        const count =
            !stats.formatVersionStale || stats.rebuildInProgress
                ? 0
                : stats.itemCount !== null && stats.itemCount > 0
                  ? stats.itemCount
                  : 0
        if (hasProbe) staleCountCache.set(vm, { at: now, count })
        return count
    } catch (error: unknown) {
        logger.debug('Skipping stale vector briefing notice after stats read error', {
            module: 'BRIEFING',
            target: label,
            error: error instanceof Error ? error.message : String(error),
        })
        return 0
    }
}

export function collectStaleVectorUpgradeNotice(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    workspaceId: string,
    teamContextResolved?: boolean
): StaleVectorUpgradeNotice | undefined {
    const personalCount = readStaleCount(context.vectorManager, 'personal')
    const codemodeFullAccess = hasCodemodeFullAccess(context)
    const hasTeamVm = context.teamVectorManager !== undefined && context.teamVectorManager !== null
    // [INVARIANT] Probe cheap in-memory filter + `readStaleCount` (`isFormatVersionStale()`) BEFORE
    // `canAccessTeamSilently` so steady-state v2 deployments execute zero `teamDb` RBAC SQLite queries.
    const rawTeamStaleCount =
        hasTeamVm &&
        context.teamDb !== undefined &&
        isTeamFilterAllowed('team_get_vector_index_stats', {
            filterConfig: context.filterConfig,
            codemodeInternalFullAccess: codemodeFullAccess,
        })
            ? readStaleCount(context.teamVectorManager, 'team')
            : 0
    const teamAllowed =
        rawTeamStaleCount > 0 &&
        context.teamDb !== undefined &&
        (teamContextResolved === true ||
            canAccessTeamSilently(
                'search_entries',
                {
                    teamDb: context.teamDb,
                    config: {
                        ...(config.defaultWorkspaceId !== undefined
                            ? { defaultWorkspaceId: config.defaultWorkspaceId }
                            : {}),
                        ...(config.defaultProjectNumber !== undefined
                            ? { defaultProjectNumber: config.defaultProjectNumber }
                            : {}),
                        ...(config.projectRegistry !== undefined
                            ? { projectRegistry: config.projectRegistry }
                            : {}),
                        teamDefaultRole: context.runtime?.teamDefaultRole ?? 'denied',
                        codemodeInternalFullAccess: codemodeFullAccess,
                        ...(context.filterConfig !== undefined
                            ? { filterConfig: context.filterConfig }
                            : {}),
                    },
                },
                workspaceId
            ))
    const teamCount = teamAllowed ? rawTeamStaleCount : 0
    if (personalCount === 0 && teamCount === 0) return undefined
    const scope =
        personalCount > 0 && teamCount > 0
            ? 'both'
            : personalCount > 0
              ? 'personal'
              : 'team'
    const hintFullAccess = resolveHintCodemodeAccess(context)
    const personalToolHint = resolveToolHintName(
        context.filterConfig,
        'rebuild_vector_index',
        'mj.admin.rebuildVectorIndex',
        'rebuild_vector_index',
        hintFullAccess
    )
    const teamToolHint = resolveToolHintName(
        context.filterConfig,
        'team_rebuild_vector_index',
        'mj.team.teamRebuildVectorIndex',
        'team_rebuild_vector_index',
        hintFullAccess
    )
    return {
        scope,
        itemCount: personalCount + teamCount,
        ...(personalToolHint !== '' ? { personalToolHint } : {}),
        ...(teamToolHint !== '' ? { teamToolHint } : {}),
    }
}
