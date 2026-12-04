import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import { logger } from '../../../utils/logger.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { isToolVisibleForFilter } from '../../../filtering/tool-filter.js'
import { isTargetExcludedByRules } from '../dummy-filter-helpers.js'
import { canReadTeamEntriesRbac } from '../team/rbac.js'

/**
 * Return true when an optional team database adapter is defined and initialized.
 * Guards implicit personal+team search merges when `use_test_db=true` and `TEST_TEAM_DB_PATH` is unset.
 */
export function isTeamDbReady(teamDb: IDatabaseAdapter | undefined): teamDb is IDatabaseAdapter {
    if (teamDb === undefined) return false
    const candidate: {
        getEntriesByIds: IDatabaseAdapter['getEntriesByIds']
        isInitialized?: () => boolean
    } = teamDb
    return typeof candidate.isInitialized === 'function' ? candidate.isInitialized() : true
}

/** Return true if active `--tool-filter` rules permit team search/read operations. */
export function isTeamFilterAllowed(
    teamToolName: string,
    config:
        | {
              filterConfig?: ToolHandlerConfig['filterConfig']
              codemodeInternalFullAccess?: boolean | undefined
          }
        | undefined,
    allowCodemodeProxy = false
): boolean {
    const filterCfg = config?.filterConfig
    if (filterCfg === undefined || filterCfg === null) return true
    if (
        isTargetExcludedByRules([teamToolName, 'team'], filterCfg) ||
        !isToolVisibleForFilter(teamToolName, true, filterCfg.raw)
    ) {
        return false
    }
    return (
        config?.codemodeInternalFullAccess === true ||
        filterCfg.enabledTools.has(teamToolName) ||
        (allowCodemodeProxy && filterCfg.enabledTools.has('mj_execute_code'))
    )
}

/** Return true if team boundary access passes without triggering denial audit logs. */
export function canAccessTeamSilently(
    toolName = 'search_entries',
    context?: {
        teamDb?: IDatabaseAdapter | undefined
        config?: ToolHandlerConfig | undefined
    },
    workspaceId?: string
): boolean {
    try {
        enforceAccessBoundary(toolName, 'tool', { requiresTeamScope: true })
        const filterTool = toolName.startsWith('team_') ? toolName : 'team_search'
        if (!isTeamFilterAllowed(filterTool, context?.config)) return false
        if (context?.teamDb !== undefined) {
            if (!isTeamDbReady(context.teamDb)) return false
            if (context.teamDb.isTeamRbacActive?.()) {
                return canReadTeamEntriesRbac(context.teamDb, context.config, workspaceId)
            }
        }
        return true
    } catch (err: unknown) {
        logger.debug('Silent team access check denied', {
            module: 'TeamSearchHelpers',
            toolName,
            error: err instanceof Error ? err.message : String(err),
        })
        return false
    }
}
