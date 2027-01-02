/**
 * Per-item scope normalization helpers for Code Mode batch dispatch.
 */

import type { ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import {
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
    sameWorkspaceScope,
} from '../../../utils/workspace-registry-match.js'
import { isUntaintedBlankString, pairStoredScope } from '../../../utils/write-scope.js'
import { lookupRegistryEntry } from './session-context.js'

export interface BatchScopeHelpersContext {
    projectId: number | string | undefined
    workspaceId: string | undefined
    explicitWorkspace?: boolean | undefined
    explicitProject?: boolean | undefined
    rpcPinnedProject?: boolean | undefined
    sessionId?: string | undefined
    toolName?: string | undefined
    sessionContext?: ToolContext | undefined
    deferWildcardCheck?: boolean | undefined
    agentHealingEnabled?: boolean | undefined
    isDefaultWorkspaceName: (value: unknown) => boolean
    coerceProjectNumberField: (
        obj: Record<string, unknown>,
        registry: NonNullable<ToolContext['config']>['projectRegistry'],
        requirePositiveInt?: boolean
    ) => { errorResult: Record<string, unknown> } | undefined
}

export interface ParentBatchScope {
    parentWs: string | undefined
    parentProjectNumber: number | undefined
    overridesSessionScope: boolean
}

// [INVARIANT] Strip untainted blank source `workspace_id` only; fail closed on blank destination `target_workspace_id`.
export function normalizeBatchItemWorkspaceFields(
    nextItem: Record<string, unknown>
): { errorResult: Record<string, unknown> } | undefined {
    const rawWs = nextItem['workspace_id']
    if (typeof rawWs === 'string') {
        if (isUntaintedBlankString(rawWs)) {
            delete nextItem['workspace_id']
        } else if (rawWs.length <= MAX_WORKSPACE_ID_LENGTH && !PROJECT_KEY_CONTROL_CHAR_RE.test(rawWs)) {
            nextItem['workspace_id'] = rawWs.trim()
        }
    }
    const rawTarget = nextItem['target_workspace_id']
    if (typeof rawTarget === 'string') {
        if (rawTarget.trim() === '') {
            return {
                errorResult: {
                    success: false,
                    error: 'target_workspace_id cannot be empty or whitespace.',
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                },
            }
        }
        if (rawTarget.length <= MAX_WORKSPACE_ID_LENGTH && !PROJECT_KEY_CONTROL_CHAR_RE.test(rawTarget)) {
            nextItem['target_workspace_id'] = rawTarget.trim()
        }
    }
    return undefined
}

export function trimmedStringField(obj: Record<string, unknown>, key: string): string | undefined {
    const raw = obj[key]
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

export function trimmedRepoField(obj: Record<string, unknown>): string | undefined {
    for (const key of ['repo', 'repo_name', 'repoName', 'repository']) {
        const val = trimmedStringField(obj, key)
        if (val !== undefined) return val
    }
    return undefined
}

export function resolveBatchItemRepoKey(
    rawRepo: string,
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): string | undefined {
    if (!reg) return undefined
    const direct = findCanonicalRegistryKey(rawRepo, reg)
    if (direct !== undefined) return direct
    if (/[/\\]/.test(rawRepo)) {
        const leaf = rawRepo.split(/[/\\]/).filter(Boolean).pop()?.trim() ?? ''
        if (leaf !== '') return findCanonicalRegistryKey(leaf, reg)
    }
    return undefined
}

export function applyBatchAliasWorkspaceOverride(
    nextItem: Record<string, unknown>,
    itemProjNum: number | undefined,
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    ctx: BatchScopeHelpersContext
): void {
    const { workspaceId, explicitWorkspace } = ctx
    if (explicitWorkspace !== true || typeof workspaceId !== 'string' || workspaceId === '*') {
        return
    }
    const rawItemWs = trimmedStringField(nextItem, 'workspace_id')
    if (rawItemWs !== undefined && !sameWorkspaceScope(rawItemWs, workspaceId, reg)) {
        throw new ValidationError(
            `Project alias resolved workspace '${rawItemWs}' does not match session workspace '${workspaceId}'.`
        )
    }
    if (itemProjNum !== undefined) pairStoredScope(workspaceId, itemProjNum, reg)
    nextItem['workspace_id'] = workspaceId
}

// [INVARIANT] Pairs target_workspace_id with destination project_number first; restricts registry project_number auto-fill to 'entries' (never 'updates') to prevent silent reassignment.
export function pairBatchItemWorkspaceProject(
    nextItem: Record<string, unknown>,
    batchArrayKey: 'entries' | 'updates',
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    ctx: BatchScopeHelpersContext,
    hasItemWs: boolean,
    itemCrossWsMove: boolean,
    itemProjNum: number | undefined,
    parentScope: { parentWs: string | undefined; overridesSessionScope: boolean },
    callerItemRepo: string | undefined
): void {
    const callerItemWs = trimmedStringField(nextItem, 'workspace_id')
    const itemTargetWs = trimmedStringField(nextItem, 'target_workspace_id')
    if (itemTargetWs !== undefined && itemProjNum !== undefined) {
        pairStoredScope(itemTargetWs, itemProjNum, reg)
    } else if (callerItemWs !== undefined && callerItemWs !== '*' && !itemCrossWsMove) {
        const wsReg = lookupRegistryEntry(reg, callerItemWs)
        if (itemProjNum !== undefined) {
            pairStoredScope(callerItemWs, itemProjNum, reg)
        } else if (
            hasItemWs &&
            batchArrayKey === 'entries' &&
            !ctx.isDefaultWorkspaceName(callerItemWs) &&
            wsReg?.project_number !== undefined &&
            nextItem['project_number'] === undefined
        ) {
            nextItem['project_number'] = wsReg.project_number
        }
    }
    if (
        !itemCrossWsMove &&
        callerItemRepo === undefined &&
        !hasItemWs &&
        itemProjNum !== undefined
    ) {
        if (parentScope.overridesSessionScope) {
            if (typeof parentScope.parentWs === 'string' && parentScope.parentWs !== '*') {
                pairStoredScope(parentScope.parentWs, itemProjNum, reg)
            }
        } else if (
            ctx.explicitWorkspace === true &&
            typeof ctx.workspaceId === 'string' &&
            ctx.workspaceId !== '*'
        ) {
            pairStoredScope(ctx.workspaceId, itemProjNum, reg)
            nextItem['workspace_id'] = ctx.workspaceId
        }
    }
}
