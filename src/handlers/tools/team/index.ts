/**
 * Team Tool Group - 40 tools
 *
 * Barrel re-export composing all team tool sub-modules (each sub-module owns its tool list).
 * Requires TEAM_DB_PATH to be configured; tools return structured errors when unavailable.
 */

import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { wrapWithRbac } from './rbac.js'
import { getTeamCoreTools } from './core-tools.js'
import { getTeamSearchTools } from './search-tools.js'
import { getTeamAdminTools } from './admin-tools/index.js'
import { getTeamAnalyticsTools } from './analytics-tools.js'
import { getTeamRelationshipTools } from './relationship-tools.js'
import { getTeamExportTools } from './export-tools.js'
import { getTeamIoTools } from './io-tools.js'
import { getTeamBackupTools } from './backup-tools.js'
import { getTeamVectorTools } from './vector-tools.js'
import { getTeamMemberTools } from './member-tools.js'
import { getTeamAliasTools } from './alias-tools.js'

/**
 * Get all team tool definitions (40 tools).
 */
export function getTeamTools(context: ToolContext): ToolDefinition[] {
    const tools = [
        ...getTeamCoreTools(context),
        ...getTeamSearchTools(context),
        ...getTeamAdminTools(context),
        ...getTeamAnalyticsTools(context),
        ...getTeamRelationshipTools(context),
        ...getTeamExportTools(context),
        ...getTeamIoTools(context),
        ...getTeamBackupTools(context),
        ...getTeamVectorTools(context),
        ...getTeamMemberTools(context),
        ...getTeamAliasTools(context),
    ]

    return wrapWithRbac(context, tools)
}

