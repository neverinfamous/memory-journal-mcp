import { logger } from '../../../../utils/logger.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { resolveEffectiveProjectRegistry } from '../../../../utils/workspace-resolver.js'
import type { ToolHandlerConfig } from '../../../../types/index.js'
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
let staleCountCache = new WeakMap<object, Map<string, { at: number; count: number }>>()

/** Clear cached stale-vector counts (e.g. after `restore_backup` replaces database contents). */
export function clearBriefingVectorNoticeCache(): void {
    staleCountCache = new WeakMap()
}

export function __resetVectorNoticeCacheForTests(): void {
    clearBriefingVectorNoticeCache()
}

function resolveVectorNoticeCacheKey(
    db: ResourceContext['db'] | ResourceContext['teamDb'] | undefined
): string {
    const lane = getRequestContext()?.useTestDb === true ? 'test' : 'primary'
    const dbPathKey = typeof db?.getDbPath === 'function' ? db.getDbPath() : ''
    return `${lane}\0${dbPathKey}`
}

function readStaleCount(
    vm: ResourceContext['vectorManager'],
    db: ResourceContext['db'] | ResourceContext['teamDb'] | undefined,
    label: string
): number {
    if (vm === undefined || vm === null) return 0
    const now = Date.now()
    const cacheKey = resolveVectorNoticeCacheKey(db)
    try {
        // [INVARIANT] The cheap `isFormatVersionStale()` probe gates the `COUNT(*)`-backed `getStats()` and is
        // never cached; managers lacking the probe bypass the TTL cache so an upgrade is never masked for 60s.
        const hasProbe = typeof vm.isFormatVersionStale === 'function'
        if (hasProbe && !vm.isFormatVersionStale()) {
            staleCountCache.get(vm)?.delete(cacheKey)
            return 0
        }
        const cached = hasProbe ? staleCountCache.get(vm)?.get(cacheKey) : undefined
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
        if (hasProbe) {
            let inner = staleCountCache.get(vm)
            if (inner === undefined) {
                inner = new Map()
                staleCountCache.set(vm, inner)
            }
            inner.set(cacheKey, { at: now, count })
        }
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

function buildSilentTeamNoticeConfig(
    config: typeof DEFAULT_BRIEFING_CONFIG,
    context: ResourceContext,
    codemodeFullAccess: boolean
): ToolHandlerConfig {
    return {
        ...(config.defaultWorkspaceId !== undefined
            ? { defaultWorkspaceId: config.defaultWorkspaceId }
            : {}),
        ...(config.defaultProjectNumber !== undefined
            ? { defaultProjectNumber: config.defaultProjectNumber }
            : {}),
        ...(config.projectRegistry !== undefined
            ? {
                  projectRegistry: resolveEffectiveProjectRegistry(
                      config.projectRegistry,
                      context.runtime,
                      config.allowedIoRoots
                  ),
              }
            : {}),
        ...(config.allowedIoRoots !== undefined ? { allowedIoRoots: config.allowedIoRoots } : {}),
        ...(context.runtime !== undefined ? { runtime: context.runtime } : {}),
        teamDefaultRole: context.runtime?.teamDefaultRole ?? 'denied',
        codemodeInternalFullAccess: codemodeFullAccess,
        ...(context.filterConfig !== undefined ? { filterConfig: context.filterConfig } : {}),
    }
}

export function collectStaleVectorUpgradeNotice(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    workspaceId: string,
    teamContextResolved?: boolean
): StaleVectorUpgradeNotice | undefined {
    const personalCount = readStaleCount(context.vectorManager, context.db, 'personal')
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
            ? readStaleCount(context.teamVectorManager, context.teamDb, 'team')
            : 0
    const teamAllowed =
        rawTeamStaleCount > 0 &&
        context.teamDb !== undefined &&
        (teamContextResolved === true ||
            canAccessTeamSilently(
                'search_entries',
                {
                    teamDb: context.teamDb,
                    config: buildSilentTeamNoticeConfig(config, context, codemodeFullAccess),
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
