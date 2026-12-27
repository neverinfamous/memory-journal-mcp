/** Batch creation workflow for `team_batch_create_entries` (plus `resolveTeamCreateAuthor` re-export). */

import type { z } from 'zod'
import type { ToolContext, ToolHandlerConfig } from '../../../../types/index.js'
import { sanitizeAuthor } from '../../../../utils/security-utils.js'
import {
    findCanonicalRegistryKey,
    resolveProjectContext,
} from '../../../../utils/workspace-resolver.js'
import { activeProjectRegistry, pairStoredScope } from '../../../../utils/write-scope.js'
import { sendProgress } from '../../../../utils/progress-utils.js'
import { collectIndexWorkspaces, indexBatchEntries } from '../../batch-indexing.js'
import { linkRequestedRelationships } from '../../relationship-linking.js'
import {
    applyDeterministicAutoLinksForEntry,
    prefetchBatchAutoLinkAnchorPeers,
    prefetchBatchAutoLinkSessions,
} from '../../core/create-entry-helpers.js'
import { resolveWriteWorkspaceId } from '../../write-workspace.js'
import { assertCanonicalFallbackToolAllowed, triggerTeamNotifications } from '../helpers.js'
import type { TeamBatchCreateEntriesSchema } from '../schemas.js'
import type { TeamDbInstance } from './batch-delete-helpers.js'
import { runTeamBatchTx } from './batch-prefetch-helpers.js'
import {
    buildTeamBatchCreateInputs,
    type ResolvedTeamBatchCreateItem,
} from './batch-create-hydration.js'

type TeamBatchCreateInput = z.infer<typeof TeamBatchCreateEntriesSchema>
type TeamBatchCreateItem = TeamBatchCreateInput['entries'][number]

import { resolveTeamCreateAuthor } from './create-author-helper.js'
import { inheritBatchProjectNumber } from '../../admin/batch-vector-helpers.js'

export { resolveTeamCreateAuthor }

type ResolvedBatchCreateItem = ResolvedTeamBatchCreateItem

function resolveBatchItemProjectNumber(
    namedWorkspace: string | undefined,
    effectiveProject: number | undefined,
    config: ToolHandlerConfig | undefined
): number | undefined {
    const callerWorkspace =
        namedWorkspace !== undefined && namedWorkspace.trim() !== '*'
            ? namedWorkspace
            : undefined
    const callerRegistry = activeProjectRegistry(config?.projectRegistry, config)
    const canonicalCaller =
        callerWorkspace !== undefined
            ? (findCanonicalRegistryKey(callerWorkspace, callerRegistry) ?? callerWorkspace)
            : undefined
    return (
        effectiveProject ??
        (canonicalCaller !== undefined ? callerRegistry?.[canonicalCaller]?.project_number : undefined)
    )
}

function validateRootBatchScope(
    input: TeamBatchCreateInput,
    config: ToolHandlerConfig | undefined
): { errorResponse: Record<string, unknown> } | undefined {
    if (input.workspace_id?.trim() === '*') {
        return {
            errorResponse: {
                success: false,
                error: "workspace_id '*' is a read-only wildcard and cannot be used to create team entries.",
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion: 'Pass a concrete workspace_id or a project_number.',
                recoverable: true,
            },
        }
    }
    if (input.workspace_id !== undefined && input.project_number !== undefined) {
        const registry = activeProjectRegistry(config?.projectRegistry, config)
        const explicitDefault = input.workspace_id.trim().toLowerCase() === 'default'
        const resolved = resolveProjectContext(
            { workspace_id: input.workspace_id, project_number: input.project_number },
            config
        )
        const rootWs = resolveWriteWorkspaceId(
            explicitDefault
                ? 'default'
                : resolved.workspaceId !== 'default'
                  ? resolved.workspaceId
                  : input.workspace_id,
            input.project_number,
            config
        )
        pairStoredScope(rootWs, input.project_number, registry)
    }
    return undefined
}

function resolveTeamBatchItemScope(
    e: TeamBatchCreateInput['entries'][number],
    input: TeamBatchCreateInput,
    config: ToolHandlerConfig | undefined,
    registry: ReturnType<typeof activeProjectRegistry>,
    scopeCache: Map<string, { targetWorkspaceId: string; projectNumber: number }>
):
    | { errorResponse: Record<string, unknown> }
    | { targetWorkspaceId: string; projectNumber: number } {
    const namedWorkspace = e.workspace_id ?? input.workspace_id
    const inheritedProject = inheritBatchProjectNumber(
        e.workspace_id,
        e.project_number,
        input.workspace_id,
        input.project_number
    )
    const effectiveProject = typeof inheritedProject === 'number' ? inheritedProject : undefined
    const scopeKey = JSON.stringify([namedWorkspace ?? null, effectiveProject ?? null])
    const cachedScope = scopeCache.get(scopeKey)
    if (cachedScope !== undefined) return cachedScope

    const resolved = resolveProjectContext(
        { workspace_id: namedWorkspace, project_number: effectiveProject },
        config
    )
    const projectNumber = resolveBatchItemProjectNumber(namedWorkspace, effectiveProject, config)
    if (projectNumber === undefined || projectNumber === null) {
        return {
            errorResponse: {
                success: false,
                error: 'Missing project_number. Each entry in the batch MUST provide a valid project_number or name a registered workspace.',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion: 'Specify the project_number for every entry, or name a registered workspace whose project is already known.',
                recoverable: true,
            },
        }
    }
    const explicitDefault = namedWorkspace?.trim().toLowerCase() === 'default'
    const workspaceId = resolveWriteWorkspaceId(
        explicitDefault ? 'default' : resolved.workspaceId !== 'default' ? resolved.workspaceId : namedWorkspace,
        projectNumber,
        config
    )
    const paired = pairStoredScope(workspaceId, projectNumber, registry)
    const computed = {
        targetWorkspaceId: paired.workspaceId ?? workspaceId,
        projectNumber: paired.projectNumber ?? projectNumber,
    }
    scopeCache.set(scopeKey, computed)
    return computed
}

function validateTeamBatchCreateEntries(
    input: TeamBatchCreateInput,
    teamDb: TeamDbInstance,
    config: ToolHandlerConfig | undefined
): { errorResponse: Record<string, unknown> } | { resolvedEntries: ResolvedBatchCreateItem[] } {
    const rootError = validateRootBatchScope(input, config)
    if (rootError !== undefined) return rootError

    const registry = activeProjectRegistry(config?.projectRegistry, config)
    const scopeCache = new Map<string, { targetWorkspaceId: string; projectNumber: number }>()
    const authorCache = new Map<string, ReturnType<typeof resolveTeamCreateAuthor>>()
    const resolvedEntries: ResolvedBatchCreateItem[] = []
    for (const e of input.entries) {
        if (e.workspace_id?.trim() === '*') {
            return {
                errorResponse: {
                    success: false,
                    error: "workspace_id '*' is a read-only wildcard and cannot be used to create team entries.",
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Pass a concrete workspace_id or a project_number.',
                    recoverable: true,
                },
            }
        }
        const scopeRes = resolveTeamBatchItemScope(e, input, config, registry, scopeCache)
        if ('errorResponse' in scopeRes) return scopeRes
        const { targetWorkspaceId, projectNumber: resolvedProjectNumber } = scopeRes
        const authorCacheKey = JSON.stringify([e.author ?? null, targetWorkspaceId])
        let authorResult = authorCache.get(authorCacheKey)
        if (authorResult === undefined) {
            authorResult = resolveTeamCreateAuthor(e.author, teamDb, config, targetWorkspaceId)
            authorCache.set(authorCacheKey, authorResult)
        }
        if ('errorResponse' in authorResult) return authorResult

        resolvedEntries.push({
            e,
            author: authorResult.author,
            projectNumber: resolvedProjectNumber,
            workspaceId: targetWorkspaceId,
        })
    }
    return { resolvedEntries }
}

function linkBatchCreatedRelationships(
    teamDb: TeamDbInstance,
    results: ReturnType<TeamDbInstance['createEntries']>['created'],
    createdSourceIndices: number[],
    rawEntries: TeamBatchCreateItem[],
    inputs: Parameters<TeamDbInstance['createEntries']>[0]
): string[] {
    const idsByWs = new Map<string | undefined, Set<number>>()
    for (let i = 0; i < results.length; i++) {
        const sourceIdx = createdSourceIndices[i] ?? i
        if (inputs[sourceIdx]?.projectNumber === undefined) continue
        const rels = rawEntries[sourceIdx]?.relationships
        if (rels === undefined || rels.length === 0) continue
        const ws = inputs[sourceIdx]?.workspaceId
        let idSet = idsByWs.get(ws)
        if (idSet === undefined) {
            idSet = new Set<number>()
            idsByWs.set(ws, idSet)
        }
        for (const rel of rels) idSet.add(rel.targetId)
    }
    const prefetchedByWs = new Map<string | undefined, Map<number, { projectNumber?: number | null }>>()
    if (typeof teamDb.getEntriesByIds === 'function') {
        for (const [ws, idSet] of idsByWs.entries()) {
            if (idSet.size > 0) {
                prefetchedByWs.set(ws, teamDb.getEntriesByIds(Array.from(idSet), ws))
            }
        }
    }

    const relationshipWarnings: string[] = []
    for (let i = 0; i < results.length; i++) {
        const createdEntry = results[i]
        const sourceIdx = createdSourceIndices[i] ?? i
        if (createdEntry) {
            const ws = inputs[sourceIdx]?.workspaceId
            relationshipWarnings.push(
                ...linkRequestedRelationships(
                    teamDb,
                    createdEntry.id,
                    rawEntries[sourceIdx]?.relationships,
                    ws,
                    inputs[sourceIdx]?.projectNumber,
                    prefetchedByWs.get(ws)
                )
            )
        }
    }
    return relationshipWarnings
}

function assertTeamBatchCreateLinksAllowed(
    context: ToolContext,
    entries: TeamBatchCreateInput['entries']
): void {
    const requestsLinking = entries.some(
        (e) => (e.relationships !== undefined && e.relationships.length > 0) || e.auto_link === true
    )
    if (requestsLinking) {
        assertCanonicalFallbackToolAllowed('team_link_entries', 'team', context, false)
    }
}

function applyTeamBatchAutoLinks(
    _context: ToolContext,
    teamDb: TeamDbInstance,
    results: ReturnType<TeamDbInstance['createEntries']>['created'],
    createdSourceIndices: number[],
    rawEntries: TeamBatchCreateItem[],
    inputs: Parameters<TeamDbInstance['createEntries']>[0],
    relationshipWarnings: string[]
): number {
    const prefetchRequests: { wsId: string; sessionId: string | undefined }[] = []
    const anchorPrefetchRequests: {
        entryId: number
        wsId: string
        projectNumber: number | undefined
        sessionId: string | undefined
    }[] = []
    for (let i = 0; i < results.length; i++) {
        const createdEntry = results[i]
        if (createdEntry === undefined) continue
        const sourceIdx = createdSourceIndices[i] ?? i
        const rawEntry = rawEntries[sourceIdx]
        if (
            rawEntry?.auto_link !== true ||
            (rawEntry.relationships !== undefined && rawEntry.relationships.length > 0) ||
            rawEntry.tags.includes('commit-narrative')
        ) {
            continue
        }
        const prepInput = inputs[sourceIdx]
        const wsId = prepInput?.workspaceId ?? 'default'
        prefetchRequests.push({ wsId, sessionId: rawEntry.session_id })
        if (prepInput?.anchors !== undefined && prepInput.anchors.length > 0) {
            anchorPrefetchRequests.push({
                entryId: createdEntry.id,
                wsId,
                projectNumber: prepInput.projectNumber,
                sessionId: rawEntry.session_id,
            })
        }
    }
    const prefetchedSessionEntries = prefetchBatchAutoLinkSessions(teamDb, prefetchRequests)
    const prefetchedAnchorPeers = prefetchBatchAutoLinkAnchorPeers(
        teamDb,
        anchorPrefetchRequests,
        prefetchedSessionEntries
    )
    let linked = 0
    for (let i = 0; i < results.length; i++) {
        const createdEntry = results[i]
        if (createdEntry === undefined) continue
        const sourceIdx = createdSourceIndices[i] ?? i
        const rawEntry = rawEntries[sourceIdx]
        if (rawEntry?.auto_link !== true) continue
        const prepInput = inputs[sourceIdx]
        linked += applyDeterministicAutoLinksForEntry({
            db: teamDb,
            createdEntry,
            wsId: prepInput?.workspaceId ?? 'default',
            projectNumber: prepInput?.projectNumber,
            sessionId: rawEntry.session_id,
            relationshipWarnings,
            tags: rawEntry.tags,
            hasExplicitRelationships:
                rawEntry.relationships !== undefined && rawEntry.relationships.length > 0,
            hasAnchors: prepInput?.anchors !== undefined && prepInput.anchors.length > 0,
            prefetchedSessionEntries,
            prefetchedAnchorPeers,
        })
    }
    return linked
}

function applyTeamBatchLinksInTx(
    context: ToolContext,
    teamDb: TeamDbInstance,
    results: ReturnType<TeamDbInstance['createEntries']>['created'],
    createdSourceIndices: number[],
    rawEntries: TeamBatchCreateItem[],
    inputs: Parameters<TeamDbInstance['createEntries']>[0]
): string[] {
    const { relationshipWarnings, autoLinkedCount } = runTeamBatchTx(teamDb, () => {
        const warnings = linkBatchCreatedRelationships(
            teamDb,
            results,
            createdSourceIndices,
            rawEntries,
            inputs
        )
        const linked = applyTeamBatchAutoLinks(
            context,
            teamDb,
            results,
            createdSourceIndices,
            rawEntries,
            inputs,
            warnings
        )
        return { relationshipWarnings: warnings, autoLinkedCount: linked }
    })
    if (autoLinkedCount > 0) teamDb.flushSave()
    return relationshipWarnings
}

/**
 * [INVARIANT] Gate links pre-write (`assertTeamBatchCreateLinksAllowed`) and align `createdSourceIndices` across partial failures.
 * [SIDE-EFFECT] Notify subscribers before throwing `AggregateError`.
 */
export async function executeTeamBatchCreate(
    context: ToolContext,
    teamDb: TeamDbInstance,
    input: TeamBatchCreateInput
): Promise<Record<string, unknown>> {
    const validation = validateTeamBatchCreateEntries(input, teamDb, context.config)
    if ('errorResponse' in validation) return validation.errorResponse
    assertTeamBatchCreateLinksAllowed(context, input.entries)

    const inputs = await buildTeamBatchCreateInputs(validation.resolvedEntries, context)
    await sendProgress(context.progress, 0, 2, 'Creating team entries...')
    const { created: results, errors } = teamDb.createEntries(inputs)
    const failedIndices = new Set(errors.map((err) => err.index))
    const createdSourceIndices = inputs.flatMap((_, idx) => (failedIndices.has(idx) ? [] : [idx]))

    const relationshipWarnings = applyTeamBatchLinksInTx(
        context,
        teamDb,
        results,
        createdSourceIndices,
        input.entries,
        inputs
    )
    const entries = results.map((r, i) => {
        const rawAuthor = inputs[createdSourceIndices[i] ?? i]?.author
        return {
            ...r,
            author: rawAuthor !== undefined ? sanitizeAuthor(rawAuthor) : undefined,
        }
    })
    await sendProgress(context.progress, 1, 2, `Created ${String(entries.length)} team entries...`)

    const skipIndexIds = new Set<number>()
    for (let i = 0; i < entries.length; i++) {
        const created = entries[i]
        const sourceIdx = createdSourceIndices[i] ?? i
        if (created !== undefined && input.entries[sourceIdx]?.auto_index === false) {
            skipIndexIds.add(created.id)
        }
    }

    const { indexStatuses, indexErrors } = await indexBatchEntries({
        progress: context.progress,
        vectorManager: context.teamVectorManager,
        db: teamDb,
        autoIndex: input.auto_index,
        entryIds: entries.map((e) => e.id),
        entries,
        errorPrefix: 'Team entry',
        doneMessage: 'Team batch create complete',
        ...(skipIndexIds.size > 0 ? { shouldIndex: (id: number) => !skipIndexIds.has(id) } : {}),
        workspaceByEntryId: collectIndexWorkspaces(entries),
    })

    const allErrors = [
        ...errors.map((e) => new Error(`Item at index ${String(e.index)} failed: ${e.error.message}`)),
        ...indexErrors,
    ]
    if (entries.length > 0) {
        triggerTeamNotifications(context)
    }
    if (allErrors.length > 0) {
        throw new AggregateError(
            allErrors,
            `Team batch create partially failed: ${String(allErrors.length)} operations failed`
        )
    }

    const failedVectorCount = indexStatuses.filter((s) => s === 'failed').length
    const warnings: string[] = [
        ...(failedVectorCount > 0
            ? [`Vector indexing failed for ${String(failedVectorCount)} team entry(ies).`]
            : []),
        ...relationshipWarnings,
    ]

    return {
        success: true,
        count: entries.length,
        entries,
        indexStatuses,
        ...(relationshipWarnings.length > 0 ? { relationshipWarnings } : {}),
        ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    }
}
