/**
 * Uniform batch-item scope extraction helpers for audit logging.
 */

import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { isRecord, isUnknownArray } from '../utils/type-guards.js'
import {
    extractRawBatchItemScopeClasses,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    type AuditProjectArgClass,
    type AuditWorkspaceArgClass,
} from './audit-arg-scope-classes.js'

export {
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    type AuditProjectArgClass,
    type AuditWorkspaceArgClass,
}
export {
    AUDIT_URI_KEYS,
    AUDIT_URI_KEY_PAIRS,
    classifyAuditWorkspaceString,
    decodeResourceRepoSegment,
    extractProjectNumberSlotFromResourceUrl,
    extractProjectRegistryNamedProject,
    extractProjectRegistryNamedWorkspace,
    extractRepoPathFromResourceUrl,
    firstDefinedNonBlank,
    firstNonEmptyString,
    hasRawUriTraversalSegments,
    isProjectRegistryNamedCall,
    iterAuditUriEntries,
    normalizeJournalResourceTarget,
    type ExtractedUriProjectSlot,
} from './audit-line-parser.js'

const BATCH_CONTAINER_KEYS = ['entries', 'updates', 'items'] as const
const CANONICAL_DELETE_ID_RE = /^[1-9]\d*$/

export interface BatchArgsScopeResult {
    workspaceId?: string
    projectNumber?: number
    firstItemWs?: string
    firstItemProj?: number
    hasMixedWs?: boolean
    hasMixedProj?: boolean
    hasPartialWs?: boolean
    hasPartialProj?: boolean
    anyInvalidWs?: boolean
    hasBatchContainer?: boolean
    suppressedMalformedOrOversized?: boolean
    explicitWildcardWorkspace: boolean
    explicitZeroProject: boolean
    suppressFallback: boolean
}

const EMPTY_BATCH_SCOPE: BatchArgsScopeResult = {
    hasBatchContainer: false,
    suppressedMalformedOrOversized: false,
    explicitWildcardWorkspace: false,
    explicitZeroProject: false,
    suppressFallback: false,
}

const SUPPRESSED_BATCH_SCOPE: BatchArgsScopeResult = {
    hasBatchContainer: true,
    suppressedMalformedOrOversized: true,
    explicitWildcardWorkspace: false,
    explicitZeroProject: false,
    suppressFallback: true,
}

const MAX_AUDIT_BATCH_SCOPE_ITEMS = 500

function isCanonicalDeleteIdValue(val: unknown): boolean {
    if (typeof val === 'number') return parsePositiveProjectNumber(val) !== undefined
    if (typeof val !== 'string') return false
    const trimmed = val.trim()
    const clean = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
    return CANONICAL_DELETE_ID_RE.test(clean) && parsePositiveProjectNumber(clean) !== undefined
}

function resolveBatchItemsCandidate(
    args: Record<string, unknown>
): { rawItems: unknown[]; isIdDeleteList: boolean } | 'suppressed' | 'empty' {
    const presentKeys = BATCH_CONTAINER_KEYS.filter((k) => Object.hasOwn(args, k) && args[k] !== undefined)
    if (presentKeys.length === 0) return 'empty'
    if (presentKeys.length > 1) return 'suppressed'
    const batchKey = presentKeys[0]
    const candidate = batchKey !== undefined ? args[batchKey] : undefined
    if (!isUnknownArray(candidate) || batchKey === undefined) return 'suppressed'
    if (candidate.length === 0 || candidate.length > MAX_AUDIT_BATCH_SCOPE_ITEMS) return 'suppressed'
    const isIdDeleteList =
        (batchKey === 'items' || batchKey === 'entries') && candidate.every(isCanonicalDeleteIdValue)
    return { rawItems: candidate, isIdDeleteList }
}

/** Mutable fold state for `extractBatchArgsScope`. */
interface BatchScopeAccumulator {
    firstWs: string | undefined
    firstWsLower: string | undefined
    anyItemHasWs: boolean
    allItemsHaveWs: boolean
    hasMixedWs: boolean
    anyWildcardWs: boolean
    anyInvalidWs: boolean
    firstProj: number | undefined
    anyItemHasProj: boolean
    allItemsHaveProj: boolean
    hasMixedProj: boolean
    anyInvalidProj: boolean
}

function accumulateItemWorkspace(
    wsClass: AuditWorkspaceArgClass,
    state: BatchScopeAccumulator
): void {
    if (wsClass.kind === 'absent') {
        state.allItemsHaveWs = false
        return
    }
    state.anyItemHasWs = true
    if (wsClass.kind === 'wildcard') {
        state.anyWildcardWs = true
        state.allItemsHaveWs = false
        return
    }
    if (wsClass.kind === 'blank' || wsClass.kind === 'invalid') {
        state.anyInvalidWs = true
        state.allItemsHaveWs = false
        return
    }
    if (wsClass.overlong === true) state.anyInvalidWs = true
    if (state.firstWs === undefined) {
        state.firstWs = wsClass.workspaceId
        state.firstWsLower = wsClass.workspaceId.toLowerCase()
    } else if (!state.hasMixedWs && state.firstWsLower !== wsClass.workspaceId.toLowerCase()) {
        state.hasMixedWs = true
    }
}

function accumulateItemProject(
    projClass: AuditProjectArgClass,
    state: BatchScopeAccumulator
): void {
    if (projClass.kind === 'absent') {
        state.allItemsHaveProj = false
        return
    }
    state.anyItemHasProj = true
    if (projClass.kind === 'invalid') {
        state.anyInvalidProj = true
        state.allItemsHaveProj = false
        return
    }
    if (state.firstProj === undefined) state.firstProj = projClass.projectNumber
    else if (state.firstProj !== projClass.projectNumber) state.hasMixedProj = true
}

/**
 * [INTENT] Batch tools (`batch_create_entries`, `batch_update_entries`, and their team mirrors)
 * often carry `workspace_id` / `project_number` only on individual items in `entries`, `items`,
 * or `updates` rather than at the top level; extract uniform item scope so audit logs record
 * the actual target workspace/project.
 */
export function extractBatchArgsScope(args: Record<string, unknown>): BatchArgsScopeResult {
    const resolved = resolveBatchItemsCandidate(args)
    if (resolved === 'empty') return EMPTY_BATCH_SCOPE
    if (resolved === 'suppressed') return SUPPRESSED_BATCH_SCOPE
    if (resolved.isIdDeleteList) return EMPTY_BATCH_SCOPE

    const state: BatchScopeAccumulator = {
        firstWs: undefined, firstWsLower: undefined, anyItemHasWs: false, allItemsHaveWs: true, hasMixedWs: false,
        anyWildcardWs: false, anyInvalidWs: false, firstProj: undefined, anyItemHasProj: false,
        allItemsHaveProj: true, hasMixedProj: false, anyInvalidProj: false,
    }
    for (const item of resolved.rawItems) {
        if (!isRecord(item)) return SUPPRESSED_BATCH_SCOPE
        const { ws, proj } = extractRawBatchItemScopeClasses(item)
        accumulateItemWorkspace(ws, state)
        accumulateItemProject(proj, state)
    }

    const hasPartialWs = state.anyItemHasWs && !state.allItemsHaveWs
    const hasPartialProj = state.anyItemHasProj && !state.allItemsHaveProj
    const uniformWs = !state.hasMixedWs && state.allItemsHaveWs && !state.anyWildcardWs && !state.anyInvalidWs ? state.firstWs : undefined
    const uniformProj =
        !state.hasMixedProj && !state.hasMixedWs && state.allItemsHaveProj && !state.anyInvalidProj && !state.anyInvalidWs && !hasPartialWs
            ? state.firstProj
            : undefined
    return {
        ...(uniformWs !== undefined ? { workspaceId: uniformWs } : {}),
        ...(uniformProj !== undefined ? { projectNumber: uniformProj } : {}),
        ...(state.firstWs !== undefined ? { firstItemWs: state.firstWs } : {}),
        ...(state.firstProj !== undefined ? { firstItemProj: state.firstProj } : {}),
        hasMixedWs: state.hasMixedWs,
        hasMixedProj: state.hasMixedProj,
        hasPartialWs,
        hasPartialProj,
        anyInvalidWs: state.anyInvalidWs,
        hasBatchContainer: true,
        suppressedMalformedOrOversized: false,
        explicitWildcardWorkspace: state.anyWildcardWs,
        explicitZeroProject: state.anyInvalidProj,
        suppressFallback: state.hasMixedWs || state.hasMixedProj || state.anyInvalidWs || hasPartialWs || hasPartialProj,
    }
}

export interface ReconciledBatchScope {
    workspaceId: string | undefined
    projectNumber: number | undefined
    explicitWildcardWorkspace: boolean
    explicitZeroProject: boolean
    suppressBatchFallback: boolean
}

function reconcileWithTopWorkspace(
    workspaceId: string,
    projectNumber: number | undefined,
    explicitWildcardWorkspace: boolean,
    explicitZeroProject: boolean,
    batchScope: BatchArgsScopeResult
): ReconciledBatchScope {
    if (hasBatchWorkspaceConflict(workspaceId, batchScope)) {
        return {
            workspaceId: undefined,
            projectNumber: undefined,
            explicitWildcardWorkspace,
            explicitZeroProject,
            suppressBatchFallback: true,
        }
    }
    const topProjConflicts =
        projectNumber !== undefined &&
        (batchScope.hasMixedProj === true ||
            batchScope.explicitZeroProject ||
            (batchScope.firstItemProj !== undefined && batchScope.firstItemProj !== projectNumber))
    if (topProjConflicts) {
        return {
            workspaceId,
            projectNumber: undefined,
            explicitWildcardWorkspace,
            explicitZeroProject: true,
            suppressBatchFallback: true,
        }
    }
    const nextProj = projectNumber ?? batchScope.projectNumber
    const nextZero =
        explicitZeroProject ||
        (projectNumber === undefined &&
            (batchScope.explicitZeroProject ||
                batchScope.hasMixedProj === true ||
                batchScope.hasPartialProj === true))
    return {
        workspaceId,
        projectNumber: nextProj,
        explicitWildcardWorkspace,
        explicitZeroProject: nextZero,
        suppressBatchFallback:
            batchScope.hasMixedProj === true ||
            batchScope.hasPartialProj === true ||
            batchScope.hasPartialWs === true,
    }
}

function hasBatchProjectConflict(projectNumber: number, batchScope: BatchArgsScopeResult): boolean {
    return (
        batchScope.hasMixedProj === true ||
        batchScope.explicitZeroProject ||
        batchScope.hasMixedWs === true ||
        batchScope.anyInvalidWs === true ||
        (batchScope.firstItemProj !== undefined && batchScope.firstItemProj !== projectNumber)
    )
}

function hasBatchWorkspaceConflict(workspaceId: string, batchScope: BatchArgsScopeResult): boolean {
    return (
        batchScope.hasMixedWs === true ||
        batchScope.explicitWildcardWorkspace ||
        batchScope.anyInvalidWs === true ||
        (batchScope.firstItemWs !== undefined &&
            batchScope.firstItemWs.toLowerCase() !== workspaceId.toLowerCase())
    )
}

export function reconcileTopAndBatchAuditScope(params: {
    workspaceId: string | undefined
    projectNumber: number | undefined
    explicitWildcardWorkspace: boolean
    explicitZeroProject: boolean
    explicitInvalidWorkspace: boolean
    batchScope: BatchArgsScopeResult
}): ReconciledBatchScope {
    let { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject } = params
    const { explicitInvalidWorkspace, batchScope } = params
    if (batchScope.suppressedMalformedOrOversized === true) {
        return {
            workspaceId: undefined,
            projectNumber: undefined,
            explicitWildcardWorkspace,
            explicitZeroProject,
            suppressBatchFallback: true,
        }
    }
    if (explicitWildcardWorkspace || explicitInvalidWorkspace || explicitZeroProject) {
        const nextWs =
            explicitWildcardWorkspace || explicitInvalidWorkspace
                ? undefined
                : workspaceId !== undefined
                  ? hasBatchWorkspaceConflict(workspaceId, batchScope)
                      ? undefined
                      : workspaceId
                  : !batchScope.explicitWildcardWorkspace
                    ? batchScope.workspaceId
                    : undefined
        const nextProj = explicitZeroProject
            ? undefined
            : projectNumber !== undefined
              ? hasBatchProjectConflict(projectNumber, batchScope)
                  ? undefined
                  : projectNumber
              : explicitWildcardWorkspace && !batchScope.explicitZeroProject
                ? batchScope.projectNumber
                : undefined
        return {
            workspaceId: nextWs,
            projectNumber: nextProj,
            explicitWildcardWorkspace,
            explicitZeroProject: explicitZeroProject || (projectNumber !== undefined && nextProj === undefined),
            suppressBatchFallback:
                explicitInvalidWorkspace ||
                explicitZeroProject ||
                batchScope.suppressFallback ||
                (projectNumber !== undefined && nextProj === undefined),
        }
    }
    if (workspaceId !== undefined) {
        return reconcileWithTopWorkspace(workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, batchScope)
    }
    if (projectNumber !== undefined) {
        if (hasBatchProjectConflict(projectNumber, batchScope)) {
            return { workspaceId: undefined, projectNumber: undefined, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: true }
        }
        // [INVARIANT] explicitWildcardWorkspace is false here: the explicit-flag branch above returned already.
        explicitWildcardWorkspace = batchScope.explicitWildcardWorkspace
        if (!explicitWildcardWorkspace && batchScope.workspaceId !== undefined) workspaceId = batchScope.workspaceId
        return { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: batchScope.suppressFallback }
    }
    explicitWildcardWorkspace = batchScope.explicitWildcardWorkspace
    if (!explicitWildcardWorkspace && batchScope.workspaceId !== undefined) workspaceId = batchScope.workspaceId
    explicitZeroProject = batchScope.explicitZeroProject
    if (!explicitZeroProject && batchScope.projectNumber !== undefined) projectNumber = batchScope.projectNumber
    return { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: batchScope.suppressFallback }
}
