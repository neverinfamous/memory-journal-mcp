/**
 * Uniform batch-item scope extraction helpers for audit logging.
 */

import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord, isUnknownArray } from '../utils/type-guards.js'
export {
    AUDIT_URI_KEYS,
    AUDIT_URI_KEY_PAIRS,
    classifyAuditWorkspaceString,
    decodeResourceRepoSegment,
    extractProjectNumberFromResourceUrl,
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

const FORBIDDEN_WORKSPACE_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const WORKSPACE_ARG_KEYS = ['workspace_id', 'workspaceId', 'workspace', 'Workspace', 'WorkspaceId'] as const
const BATCH_ONLY_WORKSPACE_KEYS = [
    'repo',
    'repo_name',
    'repoName',
    'repository',
    'project_name',
    'projectName',
] as const
const TARGET_WORKSPACE_KEYS = ['target_workspace_id', 'targetWorkspaceId', 'TargetWorkspaceId'] as const
const POLYMORPHIC_PROJECT_KEYS = ['project', 'Project'] as const
const PROJECT_ARG_KEYS = [
    'project_number',
    'projectNumber',
    'project_id',
    'projectId',
    'ProjectNumber',
    'ProjectId',
] as const
const BATCH_CONTAINER_KEYS = ['entries', 'updates', 'items'] as const
const NUMERIC_PROJECT_ALIAS_RE = /^#?[+-]?\d+$/
const WS_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u
const CANONICAL_DELETE_ID_RE = /^[1-9]\d*$/

function isNumericProjectAliasValue(val: unknown): boolean {
    if (typeof val === 'number') return true
    if (typeof val !== 'string') return false
    return parsePositiveProjectNumber(val) !== undefined || NUMERIC_PROJECT_ALIAS_RE.test(val.trim())
}

function classifyToolArgWorkspace(
    raw: string
): 'invalid' | 'blank' | 'wildcard' | { workspaceId: string; overlong: boolean } {
    if (WS_CONTROL_CHAR_RE.test(raw)) return 'invalid'
    const trimmed = raw.trim()
    if (trimmed.length === 0) return 'blank'
    if (trimmed === '*') return raw.length > 255 ? 'invalid' : 'wildcard'
    if (FORBIDDEN_WORKSPACE_NAMES.has(trimmed)) return 'invalid'
    return {
        workspaceId: sanitizeErrorForLogging(sliceForLogScrub(trimmed)).slice(0, 255),
        overlong: raw.length > 255,
    }
}

export type AuditWorkspaceArgClass =
    | { kind: 'absent' }
    | { kind: 'blank' }
    | { kind: 'invalid' }
    | { kind: 'wildcard' }
    | { kind: 'valid'; workspaceId: string; overlong?: boolean }

function collectRawWorkspaceCandidateVals(
    rec: Record<string, unknown>,
    includeBatchAliases: boolean
): unknown[] | 'invalid' {
    const presentVals: unknown[] = []
    for (const k of WORKSPACE_ARG_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) presentVals.push(rec[k])
    }
    if (includeBatchAliases) {
        for (const k of BATCH_ONLY_WORKSPACE_KEYS) {
            if (Object.hasOwn(rec, k) && rec[k] !== undefined) presentVals.push(rec[k])
        }
        for (const k of POLYMORPHIC_PROJECT_KEYS) {
            if (Object.hasOwn(rec, k) && rec[k] !== undefined && !isNumericProjectAliasValue(rec[k])) {
                presentVals.push(rec[k])
            }
        }
    }
    let targetVals: unknown[] | undefined
    for (const k of TARGET_WORKSPACE_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) {
            targetVals ??= []
            targetVals.push(rec[k])
        }
    }
    if (targetVals !== undefined) {
        if (presentVals.length === 0) return 'invalid'
        presentVals.push(...targetVals)
    }
    return presentVals
}

export function extractRawWorkspaceArgClass(
    rec: Record<string, unknown>,
    includeBatchAliases = false
): AuditWorkspaceArgClass {
    const presentVals = collectRawWorkspaceCandidateVals(rec, includeBatchAliases)
    if (presentVals === 'invalid') return { kind: 'invalid' }
    if (presentVals.length === 0) return { kind: 'absent' }
    let agreedWs: string | undefined
    let overlong = false
    let sawWildcard = false
    let sawBlank = false
    for (const val of presentVals) {
        if (typeof val !== 'string') return { kind: 'invalid' }
        const cls = classifyToolArgWorkspace(val)
        if (cls === 'invalid') return { kind: 'invalid' }
        if (cls === 'blank') {
            if (presentVals.length > 1) return { kind: 'invalid' }
            sawBlank = true
            continue
        }
        if (cls === 'wildcard') {
            if (agreedWs !== undefined || sawBlank) return { kind: 'invalid' }
            sawWildcard = true
            continue
        }
        if (sawWildcard || sawBlank) return { kind: 'invalid' }
        if (agreedWs !== undefined && agreedWs.toLowerCase() !== cls.workspaceId.toLowerCase()) {
            return { kind: 'invalid' }
        }
        agreedWs = cls.workspaceId
        if (cls.overlong) overlong = true
    }
    if (sawBlank) return { kind: 'blank' }
    if (sawWildcard) return { kind: 'wildcard' }
    return agreedWs !== undefined
        ? { kind: 'valid', workspaceId: agreedWs, ...(overlong ? { overlong: true } : {}) }
        : { kind: 'invalid' }
}

export type AuditProjectArgClass =
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; projectNumber: number }

export function extractRawProjectArgClass(
    rec: Record<string, unknown>,
    includeBatchAliases = false
): AuditProjectArgClass {
    const presentVals: unknown[] = []
    for (const k of PROJECT_ARG_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) presentVals.push(rec[k])
    }
    if (includeBatchAliases) {
        for (const k of POLYMORPHIC_PROJECT_KEYS) {
            if (Object.hasOwn(rec, k) && rec[k] !== undefined) {
                const v = rec[k]
                if (typeof v !== 'string' || isNumericProjectAliasValue(v)) presentVals.push(v)
            }
        }
    }
    if (presentVals.length === 0) return { kind: 'absent' }
    let agreedProj: number | undefined
    for (const val of presentVals) {
        const parsed = parsePositiveProjectNumber(val)
        if (parsed === undefined) return { kind: 'invalid' }
        if (agreedProj !== undefined && agreedProj !== parsed) return { kind: 'invalid' }
        agreedProj = parsed
    }
    return agreedProj !== undefined
        ? { kind: 'valid', projectNumber: agreedProj }
        : { kind: 'invalid' }
}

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

/**
 * [INTENT] Batch tools (`batch_create_entries`, `batch_update_entries`, and their team mirrors)
 * often carry `workspace_id` / `project_number` only on individual items in `entries` / `updates`.
 */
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

function accumulateItemWorkspace(item: Record<string, unknown>, state: BatchScopeAccumulator): void {
    const wsClass = extractRawWorkspaceArgClass(item, true)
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

function accumulateItemProject(item: Record<string, unknown>, state: BatchScopeAccumulator): void {
    const projClass = extractRawProjectArgClass(item, true)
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
 * Extract uniform item scope from batch containers (`entries`, `items`, `updates`, `ids`)
 * rather than at the top level, so audit logs record the actual target workspace/project.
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
        accumulateItemWorkspace(item, state)
        accumulateItemProject(item, state)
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
        suppressBatchFallback: batchScope.hasMixedProj === true || batchScope.hasPartialProj === true,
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
