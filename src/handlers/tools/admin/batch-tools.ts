import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { collectIndexWorkspaces, indexBatchEntries } from '../batch-indexing.js'
import { sendProgress } from '../../../utils/progress-utils.js'
import { linkRequestedRelationships } from '../relationship-linking.js'
import {
    applyDeterministicAutoLinksForEntry,
    prefetchBatchAutoLinkAnchorPeers,
    prefetchBatchAutoLinkSessions,
} from '../core/create-entry-helpers.js'
import { assertCanonicalFallbackToolAllowed } from '../team/helpers.js'
import { prepareBatchCreateInputs, shareBatchEntriesWithTeam } from './batch-create-helpers.js'
import { executeBatchUpdateEntries } from './batch-update-helpers.js'
import { executeBatchDeleteEntries } from './batch-vector-helpers.js'
import {
    BatchCreateEntriesSchema,
    BatchCreateEntriesSchemaMcp,
    BatchCreateEntriesOutputSchema,
    BatchUpdateEntriesSchemaMcp,
    BatchUpdateEntriesOutputSchema,
    BatchDeleteEntriesSchema,
    BatchDeleteEntriesSchemaMcp,
    BatchDeleteEntriesOutputSchema,
} from './schemas.js'
import { DESTRUCTIVE, WRITE } from '../../../utils/annotations.js'

function applyBatchAutoLinks(
    context: ToolContext,
    input: ReturnType<typeof BatchCreateEntriesSchema.parse>,
    prepared: Awaited<ReturnType<typeof prepareBatchCreateInputs>>,
    results: ReturnType<ToolContext['db']['createEntries']>['created'],
    createdIndexes: number[],
    relationshipWarnings: string[]
): void {
    const prefetchRequests: { wsId: string; sessionId: string | undefined }[] = []
    const anchorPrefetchRequests: {
        entryId: number
        wsId: string
        projectNumber: number | undefined
        sessionId: string | undefined
    }[] = []
    for (let i = 0; i < results.length; i++) {
        const createdEntry = results[i]
        const sourceIndex = createdIndexes[i]
        if (createdEntry === undefined || sourceIndex === undefined) continue
        const rawEntry = input.entries[sourceIndex]
        if (
            rawEntry?.auto_link !== true ||
            (rawEntry.relationships !== undefined && rawEntry.relationships.length > 0) ||
            rawEntry.tags?.includes('commit-narrative') === true
        ) {
            continue
        }
        const prep = prepared[sourceIndex]?.input
        const wsId = prep?.workspaceId ?? 'default'
        prefetchRequests.push({ wsId, sessionId: rawEntry.session_id })
        if (prep?.anchors !== undefined && prep.anchors.length > 0) {
            anchorPrefetchRequests.push({
                entryId: createdEntry.id,
                wsId,
                projectNumber: prep.projectNumber,
                sessionId: rawEntry.session_id,
            })
        }
    }
    const prefetchedSessionEntries = prefetchBatchAutoLinkSessions(context.db, prefetchRequests)
    const prefetchedAnchorPeers = prefetchBatchAutoLinkAnchorPeers(
        context.db,
        anchorPrefetchRequests,
        prefetchedSessionEntries
    )
    for (let i = 0; i < results.length; i++) {
        const createdEntry = results[i]
        const sourceIndex = createdIndexes[i]
        if (createdEntry === undefined || sourceIndex === undefined) continue
        const rawEntry = input.entries[sourceIndex]
        if (rawEntry?.auto_link !== true) continue
        const prep = prepared[sourceIndex]?.input
        applyDeterministicAutoLinksForEntry({
            db: context.db,
            vectorManager: context.vectorManager,
            createdEntry,
            wsId: prep?.workspaceId ?? 'default',
            projectNumber: prep?.projectNumber,
            sessionId: rawEntry.session_id,
            relationshipWarnings,
            tags: rawEntry.tags,
            hasExplicitRelationships:
                rawEntry.relationships !== undefined && rawEntry.relationships.length > 0,
            hasAnchors: prep?.anchors !== undefined && prep.anchors.length > 0,
            prefetchedSessionEntries,
            prefetchedAnchorPeers,
        })
    }
}

async function linkBatchEntries(
    context: ToolContext,
    input: ReturnType<typeof BatchCreateEntriesSchema.parse>,
    prepared: Awaited<ReturnType<typeof prepareBatchCreateInputs>>,
    results: ReturnType<ToolContext['db']['createEntries']>['created'],
    createdIndexes: number[]
): Promise<{ warnings: string[]; sharedCount: number }> {
    const { db } = context
    // [INVARIANT] Map prepared index -> created personal ID so team mirrors carry origin_personal_id.
    const personalIdsByIndex = new Map<number, number>()
    results.forEach((created, i) => {
        const sourceIndex = createdIndexes[i]
        if (sourceIndex !== undefined) personalIdsByIndex.set(sourceIndex, created.id)
    })
    const skipVectorIndexes = new Set<number>()
    for (const sourceIndex of createdIndexes) {
        if (input.entries[sourceIndex]?.auto_index === false) {
            skipVectorIndexes.add(sourceIndex)
        }
    }
    const teamShare = await shareBatchEntriesWithTeam(
        context,
        prepared,
        createdIndexes,
        personalIdsByIndex,
        input.auto_index,
        skipVectorIndexes
    )
    const relationshipWarnings = [...teamShare.warnings]

    const idsByWs = new Map<string | undefined, Set<number>>()
    for (let i = 0; i < results.length; i++) {
        const sourceIndex = createdIndexes[i]
        if (sourceIndex === undefined || prepared[sourceIndex]?.input.projectNumber === undefined) {
            continue
        }
        const rels = input.entries[sourceIndex]?.relationships
        if (rels === undefined || rels.length === 0) continue
        const ws = prepared[sourceIndex]?.input.workspaceId
        let idSet = idsByWs.get(ws)
        if (idSet === undefined) {
            idSet = new Set<number>()
            idsByWs.set(ws, idSet)
        }
        for (const rel of rels) idSet.add(rel.targetId)
    }

    const prefetchedByWs = new Map<string | undefined, Map<number, { projectNumber?: number | null }>>()
    if (typeof db.getEntriesByIds === 'function') {
        for (const [ws, idSet] of idsByWs.entries()) {
            if (idSet.size > 0) {
                prefetchedByWs.set(ws, db.getEntriesByIds(Array.from(idSet), ws))
            }
        }
    }

    const runLinkLoop = (): void => {
        for (let i = 0; i < results.length; i++) {
            const createdEntry = results[i]
            // [INVARIANT] Results are compacted (failed items omitted), so map back
            // through createdIndexes to the originating input/prepared index.
            const sourceIndex = createdIndexes[i]
            if (createdEntry && sourceIndex !== undefined) {
                const ws = prepared[sourceIndex]?.input.workspaceId
                relationshipWarnings.push(
                    ...linkRequestedRelationships(
                        db,
                        createdEntry.id,
                        input.entries[sourceIndex]?.relationships,
                        ws,
                        prepared[sourceIndex]?.input.projectNumber,
                        prefetchedByWs.get(ws)
                    )
                )
            }
        }
        applyBatchAutoLinks(context, input, prepared, results, createdIndexes, relationshipWarnings)
    }
    if (typeof db.executeInTransaction === 'function') {
        db.executeInTransaction(runLinkLoop)
    } else {
        runLinkLoop()
    }
    return { warnings: relationshipWarnings, sharedCount: teamShare.sharedCount }
}

// [SIDE-EFFECT] Persists created entries, team mirrors, links, and embeddings before rejecting with AggregateError on partial item/vector errors.
async function executeBatchCreateEntries(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown>> {
    const { db, vectorManager, progress } = context
    const input = BatchCreateEntriesSchema.parse(params)
    if (
        input.entries.some(
            (e) =>
                (e.relationships !== undefined && e.relationships.length > 0) ||
                e.auto_link === true
        )
    ) {
        assertCanonicalFallbackToolAllowed('link_entries', 'relationships', context, false)
    }
    const prepared = await prepareBatchCreateInputs(
        input.entries,
        input.project_number,
        context,
        input.workspace_id
    )
    await sendProgress(progress, 0, 2, 'Creating entries...')
    const { created: results, errors } = db.createEntries(prepared.map((p) => p.input))

    const failedIndexes = new Set<number>()
    for (const err of errors) failedIndexes.add(err.index)
    const createdIndexes: number[] = []
    for (let i = 0; i < input.entries.length; i++) {
        if (!failedIndexes.has(i)) createdIndexes.push(i)
    }
    const { warnings: relationshipWarnings, sharedCount: sharedWithTeamCount } =
        await linkBatchEntries(context, input, prepared, results, createdIndexes)

    await sendProgress(progress, 1, 2, `Created ${String(results.length)} entries...`)

    const skipIndexIds = new Set<number>()
    for (let i = 0; i < results.length; i++) {
        const created = results[i]
        const sourceIdx = createdIndexes[i] ?? i
        if (created !== undefined && input.entries[sourceIdx]?.auto_index === false) {
            skipIndexIds.add(created.id)
        }
    }

    const { indexStatuses, indexErrors } = await indexBatchEntries({
        progress,
        vectorManager,
        db,
        autoIndex: input.auto_index,
        entryIds: results.map((r) => r.id),
        entries: results,
        errorPrefix: 'Entry',
        doneMessage: 'Batch create complete',
        ...(skipIndexIds.size > 0 ? { shouldIndex: (id: number) => !skipIndexIds.has(id) } : {}),
        workspaceByEntryId: collectIndexWorkspaces(results),
    })

    const allErrors = [
        ...errors.map((e) => new Error(`Item at index ${String(e.index)} failed: ${e.error.message}`)),
        ...indexErrors,
    ]
    if (allErrors.length > 0) {
        throw new AggregateError(
            allErrors,
            `Batch create partially failed: ${String(allErrors.length)} operations failed`
        )
    }

    const failedVectorCount = indexStatuses.filter((s) => s === 'failed').length
    const topWarnings = [
        ...(failedVectorCount > 0
            ? [`Vector indexing failed for ${String(failedVectorCount)} entry(ies).`]
            : []),
        ...relationshipWarnings,
    ]
    return {
        success: true,
        count: results.length,
        entries: results,
        indexStatuses,
        ...(sharedWithTeamCount > 0 ? { sharedWithTeamCount } : {}),
        ...(relationshipWarnings.length > 0 ? { relationshipWarnings } : {}),
        ...(topWarnings.length > 0 ? { warning: topWarnings.join('; ') } : {}),
    }
}

export function getBatchTools(context: ToolContext): ToolDefinition[] {
    return [

        {
            name: 'batch_create_entries',
            title: 'Batch Create Entries',
            description: 'Create multiple journal entries at once. Max 50 per batch. Use this for imports or bulk creation. Select the most accurate entry_type for each. project_number is auto-resolved for registered workspaces (required only when unresolvable; extract via memory://agent-context/{+repo}). Recommended (optional): impact_score, trust_score, validation_status, and relationships: [{ targetId, relationType }] per entry.',
            group: 'admin',
            inputSchema: BatchCreateEntriesSchemaMcp,
            outputSchema: BatchCreateEntriesOutputSchema,
            annotations: WRITE,
            handler: async (params: unknown) => {
                try {
                    return await executeBatchCreateEntries(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'batch_update_entries',
            title: 'Batch Update Entries',
            description: 'Update multiple existing journal entries in a single transaction. Max 50 per batch. Pass expected_version per item for optimistic locking; project_number is optional (extract via memory://agent-context/{+repo} when scoping to a project, or omit with workspace_id: "*" for cross-project batches).',
            group: 'admin',
            inputSchema: BatchUpdateEntriesSchemaMcp,
            outputSchema: BatchUpdateEntriesOutputSchema,
            annotations: WRITE,
            handler: async (params: unknown) => {
                try {
                    return await executeBatchUpdateEntries(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'batch_delete_entries',
            title: 'Batch Delete Entries',
            description: 'Delete multiple existing journal entries (single transaction when scoped; sequential per workspace when unscoped). Max 50 per batch.',
            group: 'admin',
            inputSchema: BatchDeleteEntriesSchemaMcp,
            outputSchema: BatchDeleteEntriesOutputSchema,
            annotations: DESTRUCTIVE,
            handler: async (params: unknown) => {
                try {
                    const input = BatchDeleteEntriesSchema.parse(params)
                    return await executeBatchDeleteEntries(context, input)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ];
}
