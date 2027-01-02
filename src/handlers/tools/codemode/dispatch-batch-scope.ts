/**
 * Per-item batch parameter normalization helpers for Code Mode dispatch scope enforcement.
 */

import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { sameWorkspaceScope } from '../../../utils/workspace-registry-match.js'
import { resolveBatchItemsForBounds } from './dispatch-rpc-bounds.js'
import {
    applyBatchAliasWorkspaceOverride,
    normalizeBatchItemWorkspaceFields,
    pairBatchItemWorkspaceProject,
    resolveBatchItemRepoKey,
    trimmedRepoField,
    trimmedStringField,
    type BatchScopeHelpersContext,
    type ParentBatchScope,
} from './dispatch-batch-scope-helpers.js'
export type { BatchScopeHelpersContext }
export {
    buildPostRbacSideEffects,
    verifyWildcardUpdateSourceProject,
} from './dispatch-batch-wildcard.js'

function computeParentBatchScope(
    parentWorkspaceId: unknown,
    parentProjectNumber: unknown,
    ctx: BatchScopeHelpersContext,
    batchArrayKey: 'entries' | 'updates',
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): ParentBatchScope {
    const parentWs =
        typeof parentWorkspaceId === 'string' && parentWorkspaceId.trim() !== ''
            ? parentWorkspaceId.trim()
            : undefined
    const parentProj =
        typeof parentProjectNumber === 'number' && Number.isFinite(parentProjectNumber)
            ? parentProjectNumber
            : undefined
    const isWildcardUpdate =
        batchArrayKey === 'updates' && parentWs === '*' && ctx.workspaceId !== '*'
    const overridesSessionScope =
        isWildcardUpdate ||
        (parentWs !== undefined &&
            parentWs !== '*' &&
            (typeof ctx.workspaceId !== 'string' ||
                !sameWorkspaceScope(parentWs, ctx.workspaceId, reg))) ||
        (parentProj !== undefined &&
            (typeof ctx.projectId !== 'number' || parentProj !== ctx.projectId))
    return { parentWs, parentProjectNumber: parentProj, overridesSessionScope }
}

function isCrossWorkspaceBatchItemMove(
    itemTargetWs: string | undefined,
    callerItemWs: string | undefined,
    parentScope: ParentBatchScope,
    ctx: BatchScopeHelpersContext,
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): boolean {
    if (itemTargetWs === undefined) return false
    const effectiveSourceWs =
        callerItemWs ??
        (parentScope.parentWs !== '*' ? parentScope.parentWs : undefined) ??
        (ctx.workspaceId !== '*' ? ctx.workspaceId : undefined)
    return effectiveSourceWs === undefined || !sameWorkspaceScope(itemTargetWs, effectiveSourceWs, reg)
}

function resolveBatchItemAliasAndTarget(
    nextItem: Record<string, unknown>,
    batchArrayKey: 'entries' | 'updates',
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    ctx: BatchScopeHelpersContext,
    itemAliasDerivedWs: boolean,
    parentScope: ParentBatchScope
): { errorResult: Record<string, unknown> } | undefined {
    const itemProjNum =
        typeof nextItem['project_number'] === 'number' && Number.isFinite(nextItem['project_number'])
            ? nextItem['project_number']
            : undefined
    if (itemAliasDerivedWs) {
        applyBatchAliasWorkspaceOverride(nextItem, itemProjNum, reg, ctx)
    }
    const callerItemWs = trimmedStringField(nextItem, 'workspace_id')
    const hasItemWs = callerItemWs !== undefined && !itemAliasDerivedWs
    const itemTargetWs = trimmedStringField(nextItem, 'target_workspace_id')
    if (itemTargetWs === '*') {
        return {
            errorResult: {
                success: false,
                error: "target_workspace_id cannot be '*'. Provide a concrete destination workspace.",
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            },
        }
    }
    const callerItemRepo = trimmedRepoField(nextItem)
    const itemCrossWsMove = isCrossWorkspaceBatchItemMove(itemTargetWs, callerItemWs, parentScope, ctx, reg)
    pairBatchItemWorkspaceProject(
        nextItem, batchArrayKey, reg, ctx, hasItemWs, itemCrossWsMove, itemProjNum, parentScope, callerItemRepo
    )
    return undefined
}

function shouldApplyBatchItemDefaultProject(
    nextItem: Record<string, unknown>,
    ctx: BatchScopeHelpersContext,
    callerItemWs: string | undefined,
    callerItemRepo: string | undefined,
    itemCrossWsMove: boolean,
    parentOverridesSessionScope: boolean,
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): boolean {
    if (
        itemCrossWsMove ||
        parentOverridesSessionScope ||
        nextItem['project_number'] !== undefined ||
        typeof ctx.projectId !== 'number'
    ) {
        return false
    }
    const defaultWsAllowed =
        !ctx.isDefaultWorkspaceName(callerItemWs) ||
        (ctx.isDefaultWorkspaceName(ctx.workspaceId) && ctx.explicitWorkspace === true)
    const wsMatchesParent =
        (callerItemWs === undefined && callerItemRepo === undefined) ||
        (typeof ctx.workspaceId === 'string' &&
            callerItemWs !== undefined &&
            sameWorkspaceScope(callerItemWs, ctx.workspaceId, reg))
    return defaultWsAllowed && wsMatchesParent
}

function applyBatchItemSessionDefaults(
    nextItem: Record<string, unknown>,
    ctx: BatchScopeHelpersContext,
    itemAliasDerivedWs: boolean,
    parentScope: ParentBatchScope,
    batchArrayKey: 'entries' | 'updates',
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): void {
    const { projectId, workspaceId, explicitWorkspace, isDefaultWorkspaceName } = ctx
    const callerItemWs = trimmedStringField(nextItem, 'workspace_id')
    const callerItemRepo = trimmedRepoField(nextItem)
    const hasItemWs = (callerItemWs !== undefined && !itemAliasDerivedWs) || callerItemRepo !== undefined
    const itemTargetWs = trimmedStringField(nextItem, 'target_workspace_id')
    const itemCrossWsMove = isCrossWorkspaceBatchItemMove(itemTargetWs, callerItemWs, parentScope, ctx, reg)

    // [INVARIANT] Session workspace/project must not bleed onto items when parentScope.overridesSessionScope,
    // itemCrossWsMove, foreign repo, or explicit 'default' applies.
    if (
        !hasItemWs &&
        nextItem['project_number'] === undefined &&
        !parentScope.overridesSessionScope &&
        workspaceId !== undefined &&
        workspaceId !== '*' &&
        (!isDefaultWorkspaceName(workspaceId) || explicitWorkspace === true)
    ) {
        nextItem['workspace_id'] = workspaceId
    }
    if (
        shouldApplyBatchItemDefaultProject(
            nextItem,
            ctx,
            callerItemWs,
            callerItemRepo,
            itemCrossWsMove,
            parentScope.overridesSessionScope,
            reg
        ) &&
        typeof projectId === 'number'
    ) {
        nextItem['project_number'] = projectId
    }
    const allowAlias = ctx.agentHealingEnabled !== false
    const itemSessionVal = allowAlias
        ? (nextItem['session_id'] ?? nextItem['sessionId'])
        : nextItem['session_id']
    const itemSessionMissingOrBlank =
        itemSessionVal === undefined ||
        (typeof itemSessionVal === 'string' && itemSessionVal.trim() === '')
    if (
        batchArrayKey === 'entries' &&
        ctx.sessionId !== undefined &&
        ctx.sessionId !== '' &&
        itemSessionMissingOrBlank
    ) {
        nextItem['session_id'] = ctx.sessionId
        if (allowAlias && nextItem['sessionId'] !== undefined) Reflect.deleteProperty(nextItem, 'sessionId')
    }
}

export function parseCanonicalMoveEntryId(record: Record<string, unknown>): number | undefined {
    const raw = record['entry_id'] ?? record['entryId'] ?? record['id']
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
    }
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    const stripped = trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed
    if (!/^[1-9]\d*$/.test(stripped)) return undefined
    const parsed = Number(stripped)
    return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === stripped
        ? parsed
        : undefined
}

export function verifyBatchWildcardMoveProjects(
    batchArrayKey: 'entries' | 'updates',
    nextItems: readonly unknown[],
    parentWorkspaceId: unknown,
    ctx: BatchScopeHelpersContext
): { errorResult: Record<string, unknown> } | undefined {
    const { projectId, workspaceId, toolName, sessionContext, explicitProject, rpcPinnedProject } = ctx
    if (
        batchArrayKey !== 'updates' ||
        (explicitProject === false && rpcPinnedProject !== true) ||
        typeof projectId !== 'number'
    ) {
        return undefined
    }
    const targetDb = toolName === 'team_batch_update_entries' ? sessionContext?.teamDb : sessionContext?.db
    if (typeof targetDb?.getEntryById !== 'function') return undefined

    const parentWs = typeof parentWorkspaceId === 'string' ? parentWorkspaceId.trim() : undefined
    const wildcardIds: number[] = []
    for (const item of nextItems) {
        if (!isRecord(item)) continue
        const targetWs = trimmedStringField(item, 'target_workspace_id')
        if (targetWs === undefined) continue
        const itemWs = trimmedStringField(item, 'workspace_id')
        const effectiveSourceWs = itemWs ?? parentWs ?? workspaceId
        if (effectiveSourceWs === '*' || ctx.isDefaultWorkspaceName(effectiveSourceWs)) {
            const entryId = parseCanonicalMoveEntryId(item)
            if (entryId === undefined) {
                return {
                    errorResult: {
                        success: false,
                        error: 'Cross-workspace batch move from wildcard/default source requires a valid positive integer entry_id.',
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: true,
                    },
                }
            }
            wildcardIds.push(entryId)
        }
    }
    if (wildcardIds.length === 0) return undefined

    const prefetched =
        typeof targetDb.getEntriesByIds === 'function'
            ? targetDb.getEntriesByIds(wildcardIds, '*')
            : undefined
    for (const entryId of wildcardIds) {
        const sourceEntry =
            prefetched !== undefined ? prefetched.get(entryId) : targetDb.getEntryById(entryId, '*')
        if (sourceEntry !== null && sourceEntry !== undefined && sourceEntry.projectNumber !== projectId) {
            const prefix = ctx.agentHealingEnabled !== false ? '🛠️ AUTONOMOUS HEALING: ' : ''
            return {
                errorResult: {
                    success: false,
                    error: `Batch update aborted because entries were not found in the requested project: ${String(entryId)}. No rows were updated.`,
                    code: 'RESOURCE_NOT_FOUND',
                    category: 'resource',
                    suggestion:
                        `${prefix}Entries belong to a different project_number than the pinned project scope. Omit project_number or pass workspace_id: '*' without pinning project_number to move entries across projects.`,
                    recoverable: true,
                },
            }
        }
    }
    return undefined
}

export function normalizeBatchDispatchItems(
    batchArrayKey: 'entries' | 'updates',
    paramsObj: Record<string, unknown>,
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    ctx: BatchScopeHelpersContext
): { errorResult: Record<string, unknown> } | undefined {
    const rawItems = paramsObj[batchArrayKey]
    if (!Array.isArray(rawItems)) return undefined
    const parentWorkspaceId = paramsObj['workspace_id']
    const parentScope = computeParentBatchScope(
        parentWorkspaceId,
        paramsObj['project_number'],
        ctx,
        batchArrayKey,
        reg
    )
    const nextItems: unknown[] = []
    for (const item of rawItems) {
        if (!isRecord(item)) {
            nextItems.push(item)
            continue
        }
        const nextItem = { ...item }
        const wsErr = normalizeBatchItemWorkspaceFields(nextItem)
        if (wsErr !== undefined) return wsErr
        const itemAliasDerivedWs = nextItem['_alias_derived_workspace'] === true
        if (Object.hasOwn(nextItem, '_alias_derived_workspace')) {
            delete nextItem['_alias_derived_workspace']
        }
        if (nextItem['workspace_id'] === undefined) {
            const rawRepo = trimmedRepoField(nextItem)
            const matchedRepoWs = rawRepo !== undefined ? resolveBatchItemRepoKey(rawRepo, reg) : undefined
            if (matchedRepoWs !== undefined) nextItem['workspace_id'] = matchedRepoWs
        }

        const itemProjErr = ctx.coerceProjectNumberField(nextItem, reg, true)
        if (itemProjErr !== undefined) return itemProjErr

        const aliasErr = resolveBatchItemAliasAndTarget(
            nextItem, batchArrayKey, reg, ctx, itemAliasDerivedWs, parentScope
        )
        if (aliasErr !== undefined) return aliasErr
        applyBatchItemSessionDefaults(
            nextItem, ctx, itemAliasDerivedWs, parentScope, batchArrayKey, reg
        )
        nextItems.push(nextItem)
    }
    if (ctx.deferWildcardCheck !== true) {
        const wildcardErr = verifyBatchWildcardMoveProjects(batchArrayKey, nextItems, parentWorkspaceId, ctx)
        if (wildcardErr !== undefined) return wildcardErr
    }
    paramsObj[batchArrayKey] = nextItems
    return undefined
}

export function prepareBatchDispatch(
    tool: ToolDefinition,
    paramsObj: Record<string, unknown>,
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    baseCtx: Omit<BatchScopeHelpersContext, 'sessionId' | 'toolName' | 'deferWildcardCheck'> & {
        sessionId: string | undefined
    }
):
    | { batchArrayKey?: 'entries' | 'updates'; batchCtx?: BatchScopeHelpersContext }
    | { errorResult: Record<string, unknown> } {
    const promoteAlias = baseCtx.agentHealingEnabled !== false
    const batchArrayKey = resolveBatchItemsForBounds(tool.name, paramsObj, promoteAlias)?.key
    if (batchArrayKey === undefined || !Array.isArray(paramsObj[batchArrayKey])) return {}
    if (
        batchArrayKey === 'updates' &&
        paramsObj['project_number'] === undefined &&
        (baseCtx.explicitProject !== false || baseCtx.rpcPinnedProject === true) &&
        typeof baseCtx.projectId === 'number' &&
        (paramsObj['workspace_id'] === '*' || (paramsObj['workspace_id'] === undefined && baseCtx.workspaceId === '*'))
    ) {
        paramsObj['project_number'] = baseCtx.projectId
    }
    const rawEnvelopeSessionKey =
        trimmedStringField(paramsObj, 'session_id') !== undefined
            ? 'session_id'
            : promoteAlias && trimmedStringField(paramsObj, 'sessionId') !== undefined
              ? 'sessionId'
              : undefined
    const rawEnvelopeSessionId =
        rawEnvelopeSessionKey !== undefined ? trimmedStringField(paramsObj, rawEnvelopeSessionKey) : undefined
    const effectiveBatchSessionId = rawEnvelopeSessionId ?? baseCtx.sessionId
    const batchCtx: BatchScopeHelpersContext = {
        // [INVARIANT] Defer wildcard DB probes into `postRbacCheck` so they run after team RBAC.
        ...baseCtx, sessionId: effectiveBatchSessionId, toolName: tool.name, deferWildcardCheck: true,
    }
    const batchError = normalizeBatchDispatchItems(batchArrayKey, paramsObj, reg, batchCtx)
    if (
        batchError === undefined &&
        rawEnvelopeSessionKey !== undefined &&
        rawEnvelopeSessionId !== undefined &&
        rawEnvelopeSessionId.length <= 255
    ) {
        // [INVARIANT] Envelope `session_id` was already consumed for `entries` inheritance (and must not
        // overwrite historical ownership on `updates`); strip it before strict batch schema parsing.
        Reflect.deleteProperty(paramsObj, rawEnvelopeSessionKey)
    }
    return batchError ?? { batchArrayKey, batchCtx }
}
