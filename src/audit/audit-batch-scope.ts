/**
 * Uniform batch-item scope extraction helpers for audit logging.
 */

import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord, isUnknownArray } from '../utils/type-guards.js'
export {
    AUDIT_URI_KEYS,
    AUDIT_URI_KEY_PAIRS,
    decodeResourceRepoSegment,
    extractProjectNumberFromResourceUrl,
    extractProjectNumberSlotFromResourceUrl,
    extractRepoPathFromResourceUrl,
    hasRawUriTraversalSegments,
    iterAuditUriEntries,
    normalizeJournalResourceTarget,
    type ExtractedUriProjectSlot,
} from './audit-line-parser.js'

export function firstNonEmptyString(a: unknown, b: unknown, c: unknown): string | undefined {
    if (typeof a === 'string' && a.trim() !== '') return a
    if (typeof b === 'string' && b.trim() !== '') return b
    return typeof c === 'string' && c.trim() !== '' ? c : undefined
}

export function firstDefinedNonBlank(a: unknown, b: unknown): unknown {
    if (a !== undefined && !(typeof a === 'string' && a.trim() === '')) return a
    return b !== undefined && !(typeof b === 'string' && b.trim() === '') ? b : undefined
}

const FORBIDDEN_WORKSPACE_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const WORKSPACE_ARG_KEYS = ['workspace_id', 'workspaceId', 'workspace', 'Workspace', 'WorkspaceId'] as const
const PROJECT_ARG_KEYS = [
    'project_number',
    'projectNumber',
    'project_id',
    'projectId',
    'ProjectNumber',
    'ProjectId',
] as const

export function classifyAuditWorkspaceString(
    wsParam: string
): 'invalid' | 'blank' | 'wildcard' | { workspaceId: string } {
    if (wsParam.length > 255 || /[\p{Cc}\u2028\u2029]/u.test(wsParam)) return 'invalid'
    const trimmedWs = wsParam.trim()
    if (trimmedWs.length === 0) return 'blank'
    if (trimmedWs === '*') return 'wildcard'
    if (isForbiddenProjectKey(wsParam)) return 'invalid'
    return { workspaceId: sanitizeErrorForLogging(sliceForLogScrub(trimmedWs)).slice(0, 255) }
}

function classifyToolArgWorkspace(
    raw: string
): 'invalid' | 'blank' | 'wildcard' | { workspaceId: string; overlong: boolean } {
    if (/[\p{Cc}\u2028\u2029]/u.test(raw)) return 'invalid'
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

export function extractRawWorkspaceArgClass(rec: Record<string, unknown>): AuditWorkspaceArgClass {
    const presentVals: unknown[] = []
    for (const k of WORKSPACE_ARG_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) presentVals.push(rec[k])
    }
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

export function extractRawProjectArgClass(rec: Record<string, unknown>): AuditProjectArgClass {
    const presentVals: unknown[] = []
    for (const k of PROJECT_ARG_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) presentVals.push(rec[k])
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

const MAX_AUDIT_BATCH_SCOPE_ITEMS = 100

function resolveBatchItemsCandidate(
    args: Record<string, unknown>
): { rawItems: unknown[]; isIdDeleteList: boolean } | 'suppressed' | 'empty' {
    const entriesVal = args['entries']
    const updatesVal = args['updates']
    const itemsVal = args['items']
    const rawItems = isUnknownArray(entriesVal)
        ? entriesVal
        : isUnknownArray(updatesVal)
          ? updatesVal
          : isUnknownArray(itemsVal)
            ? itemsVal
            : undefined
    const batchKey = isUnknownArray(entriesVal)
        ? 'entries'
        : isUnknownArray(updatesVal)
          ? 'updates'
          : isUnknownArray(itemsVal)
            ? 'items'
            : undefined
    if (rawItems === undefined || batchKey === undefined) {
        return (Object.hasOwn(args, 'entries') && entriesVal !== undefined) ||
            (Object.hasOwn(args, 'updates') && updatesVal !== undefined)
            ? 'suppressed'
            : 'empty'
    }
    if (rawItems.length === 0 || rawItems.length > MAX_AUDIT_BATCH_SCOPE_ITEMS) return 'suppressed'
    const isIdDeleteList =
        batchKey === 'items' &&
        rawItems.every((x) => typeof x === 'number' || typeof x === 'string')
    return { rawItems, isIdDeleteList }
}

/**
 * [INTENT] Batch tools (`batch_create_entries`, `batch_update_entries`, and their team mirrors)
 * often carry `workspace_id` / `project_number` only on individual items in `entries` / `updates`
 * rather than at the top level. Extract uniform item scope so audit logs record the actual target
 * workspace/project instead of falling back to an unrelated active session project.
 */
export function extractBatchArgsScope(args: Record<string, unknown>): BatchArgsScopeResult {
    const resolved = resolveBatchItemsCandidate(args)
    if (resolved === 'empty') return EMPTY_BATCH_SCOPE
    if (resolved === 'suppressed') return SUPPRESSED_BATCH_SCOPE
    if (resolved.isIdDeleteList) return EMPTY_BATCH_SCOPE

    let firstWs: string | undefined
    let anyItemHasWs = false
    let allItemsHaveWs = true
    let hasMixedWs = false
    let anyWildcardWs = false
    let anyInvalidWs = false
    let firstProj: number | undefined
    let anyItemHasProj = false
    let allItemsHaveProj = true
    let hasMixedProj = false
    let anyInvalidProj = false

    for (const item of resolved.rawItems) {
        if (!isRecord(item)) return SUPPRESSED_BATCH_SCOPE
        const wsClass = extractRawWorkspaceArgClass(item)
        if (wsClass.kind === 'absent') {
            allItemsHaveWs = false
        } else {
            anyItemHasWs = true
            if (wsClass.kind === 'wildcard') {
                anyWildcardWs = true
                allItemsHaveWs = false
            } else if (wsClass.kind === 'blank' || wsClass.kind === 'invalid') {
                anyInvalidWs = true
                allItemsHaveWs = false
            } else {
                if (wsClass.overlong === true) anyInvalidWs = true
                if (firstWs === undefined) firstWs = wsClass.workspaceId
                else if (firstWs.toLowerCase() !== wsClass.workspaceId.toLowerCase()) hasMixedWs = true
            }
        }
        const projClass = extractRawProjectArgClass(item)
        if (projClass.kind === 'absent') {
            allItemsHaveProj = false
        } else {
            anyItemHasProj = true
            if (projClass.kind === 'invalid') {
                anyInvalidProj = true
                allItemsHaveProj = false
            } else if (firstProj === undefined) firstProj = projClass.projectNumber
            else if (firstProj !== projClass.projectNumber) hasMixedProj = true
        }
    }

    const hasPartialWs = anyItemHasWs && !allItemsHaveWs
    const hasPartialProj = anyItemHasProj && !allItemsHaveProj
    const uniformWs = !hasMixedWs && allItemsHaveWs && !anyWildcardWs && !anyInvalidWs ? firstWs : undefined
    const uniformProj =
        !hasMixedProj && !hasMixedWs && allItemsHaveProj && !anyInvalidProj && !anyInvalidWs && !hasPartialWs
            ? firstProj
            : undefined
    return {
        ...(uniformWs !== undefined ? { workspaceId: uniformWs } : {}),
        ...(uniformProj !== undefined ? { projectNumber: uniformProj } : {}),
        ...(firstWs !== undefined ? { firstItemWs: firstWs } : {}),
        ...(firstProj !== undefined ? { firstItemProj: firstProj } : {}),
        hasMixedWs,
        hasMixedProj,
        hasPartialWs,
        hasPartialProj,
        anyInvalidWs,
        hasBatchContainer: true,
        suppressedMalformedOrOversized: false,
        explicitWildcardWorkspace: anyWildcardWs,
        explicitZeroProject: anyInvalidProj,
        suppressFallback: hasMixedWs || hasMixedProj || anyInvalidWs || hasPartialWs || hasPartialProj,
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
    const wsConflicts =
        batchScope.hasMixedWs === true ||
        batchScope.explicitWildcardWorkspace ||
        batchScope.anyInvalidWs === true ||
        (batchScope.firstItemWs !== undefined &&
            batchScope.firstItemWs.toLowerCase() !== workspaceId.toLowerCase())
    if (wsConflicts) {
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
    if (explicitInvalidWorkspace || explicitZeroProject) {
        return { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: true }
    }
    if (workspaceId !== undefined) {
        return reconcileWithTopWorkspace(workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, batchScope)
    }
    if (projectNumber !== undefined) {
        const projConflicts =
            batchScope.hasMixedProj === true ||
            batchScope.explicitZeroProject ||
            batchScope.hasMixedWs === true ||
            batchScope.anyInvalidWs === true ||
            (batchScope.firstItemProj !== undefined && batchScope.firstItemProj !== projectNumber)
        if (projConflicts) {
            return { workspaceId: undefined, projectNumber: undefined, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: true }
        }
        if (!explicitWildcardWorkspace) {
            explicitWildcardWorkspace = batchScope.explicitWildcardWorkspace
            if (!explicitWildcardWorkspace && batchScope.workspaceId !== undefined) workspaceId = batchScope.workspaceId
        }
        return { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: batchScope.suppressFallback }
    }
    if (!explicitWildcardWorkspace) {
        explicitWildcardWorkspace = batchScope.explicitWildcardWorkspace
        if (!explicitWildcardWorkspace && batchScope.workspaceId !== undefined) workspaceId = batchScope.workspaceId
    }
    explicitZeroProject = batchScope.explicitZeroProject
    if (!explicitZeroProject && batchScope.projectNumber !== undefined) projectNumber = batchScope.projectNumber
    return { workspaceId, projectNumber, explicitWildcardWorkspace, explicitZeroProject, suppressBatchFallback: batchScope.suppressFallback }
}
