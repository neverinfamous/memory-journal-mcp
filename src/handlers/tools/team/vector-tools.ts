/**
 * Team Vector Tools - 4 tools
 *
 * Tools: team_semantic_search, team_get_vector_index_stats,
 *        team_rebuild_vector_index, team_add_to_vector_index
 */

import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { relaxedNumber, StrictProjectNumberSchema, StrictWorkspaceIdSchema } from '../schemas.js'
import { TEAM_DB_ERROR_RESPONSE } from './helpers.js'
import {
    TeamSemanticSearchSchemaMcp,
    TeamSemanticSearchOutputSchema,
    TeamVectorStatsOutputSchema,
    TeamRebuildVectorIndexOutputSchema,
    TeamAddToVectorIndexSchemaMcp,
    TeamAddToVectorIndexOutputSchema,
} from './schemas.js'
import {
    executeTeamAddToVectorIndex,
    executeTeamRebuildVectorIndex,
    executeTeamSemanticSearch,
} from './vector-helpers.js'

export const TeamGetVectorIndexStatsSchemaMcp = z.object({
    workspace_id: z
        .string()
        .optional()
        .describe('Ignored (database-wide team vector index statistics).'),
    project_number: relaxedNumber()
        .optional()
        .describe('Ignored (database-wide team vector index statistics).'),
    session_id: z.string().optional().describe('Optional agent session ID for thread isolation'),
})

export const TeamRebuildVectorIndexSchemaMcp = z.object({
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha", or "*" for all workspaces). Do not use numeric project IDs or "workspace" as the key.'
        ),
    project_number: relaxedNumber()
        .optional()
        .describe('Optional numeric project ID to scope the team vector index rebuild'),
    session_id: z
        .string()
        .optional()
        .describe('Optional agent session ID for thread isolation or diagnostic logging'),
    background: z
        .boolean()
        .optional()
        .describe(
            'When true, start the team vector rebuild asynchronously in the background and return immediately. Monitor progress via team_get_vector_index_stats or memory://health.'
        ),
})

export const TeamGetVectorIndexStatsSchema = z
    .object({
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: StrictProjectNumberSchema.optional(),
        session_id: z.string().max(255).optional(),
    })
    .strict()

function executeTeamGetVectorIndexStats(
    teamDb: ToolContext['teamDb'],
    teamVectorManager: ToolContext['teamVectorManager'],
    params: unknown
): unknown {
    try {
        const parsed = TeamGetVectorIndexStatsSchema.parse(params ?? {})
        const hasScope =
            parsed.workspace_id !== undefined ||
            parsed.project_number !== undefined ||
            parsed.session_id !== undefined
        if (!teamDb) {
            return { ...TEAM_DB_ERROR_RESPONSE, available: false }
        }

        if (!teamVectorManager) {
            return {
                success: false,
                available: false,
                error: 'Team vector search not available',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion:
                    'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: false,
            }
        }

        const stats = teamVectorManager.getStats()
        return {
            success: true,
            available: true,
            itemCount: stats.itemCount,
            modelName: stats.modelName,
            dimensions: stats.dimensions,
            isReady: stats.isReady,
            formatVersionStale: stats.formatVersionStale,
            rebuildInProgress: stats.rebuildInProgress,
            ...(stats.rebuildProgress !== undefined ? { rebuildProgress: stats.rebuildProgress } : {}),
            ...(hasScope
                ? { scopeNote: 'Database-wide team vector index statistics' }
                : {}),
        }
    } catch (err) {
        return { ...formatHandlerError(err), available: false }
    }
}

export function getTeamVectorTools(context: ToolContext): ToolDefinition[] {
    const { teamDb, teamVectorManager } = context

    return [
        {
            name: 'team_semantic_search',
            title: 'Team Semantic Search',
            description:
                'Perform semantic/vector search on team entries using AI embeddings. Supports find-related-by-ID (entry_id) and metadata filters. Threshold default is 0.25 (try 0.15-0.2 for broader matches, 0.4+ for strict matches). Entries auto-indexed on creation. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamSemanticSearchSchemaMcp,
            outputSchema: TeamSemanticSearchOutputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: async (params: unknown) => executeTeamSemanticSearch(context, params),
        },
        {
            name: 'team_get_vector_index_stats',
            title: 'Team Vector Index Stats',
            description:
                'Get statistics about the team vector search index (item count, model, dimensions). Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamGetVectorIndexStatsSchemaMcp,
            outputSchema: TeamVectorStatsOutputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: (params: unknown) => executeTeamGetVectorIndexStats(teamDb, teamVectorManager, params),
        },
        {
            name: 'team_rebuild_vector_index',
            title: 'Rebuild Team Vector Index',
            description:
                'Rebuild the team semantic search vector index from all existing team entries. Requires TEAM_DB_PATH. [REQUIRES ADMIN SCOPE]',
            group: 'team',
            inputSchema: TeamRebuildVectorIndexSchemaMcp,
            outputSchema: TeamRebuildVectorIndexOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
            capabilities: {
                requiresAdminScope: true,
            },
            handler: async (params: unknown) => executeTeamRebuildVectorIndex(context, params),
        },
        {
            name: 'team_add_to_vector_index',
            title: 'Add Team Entry to Vector Index',
            description:
                'Add a specific team entry to the semantic search vector index. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamAddToVectorIndexSchemaMcp,
            outputSchema: TeamAddToVectorIndexOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: async (params: unknown) => executeTeamAddToVectorIndex(context, params),
        },
    ]
}
