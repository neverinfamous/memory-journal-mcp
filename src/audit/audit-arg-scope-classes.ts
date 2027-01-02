/**
 * Raw workspace and project argument classification helpers for audit scope attribution.
 */

import { toSnakeCaseKey } from '../codemode/api/key-normalizer-postprocess.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { scrubBoundedLogString } from '../utils/sanitize-value-helpers.js'

const FORBIDDEN_WORKSPACE_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const WORKSPACE_SNAKE_KEYS = new Set(['workspace_id', 'workspace'])
const BATCH_ONLY_WORKSPACE_SNAKE_KEYS = new Set([
    'repo',
    'repo_name',
    'repository',
    'project_name',
])
const PROJECT_SNAKE_KEYS = new Set(['project_number', 'project_id'])
const NUMERIC_PROJECT_ALIAS_RE = /^#?[+-]?\d+$/
const WS_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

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
        workspaceId: scrubBoundedLogString(trimmed, sanitizeErrorForLogging, 255),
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
    let targetVals: unknown[] | undefined
    // [BOUNDARY] Only batch entry items treat repo/project_name/non-numeric project as direct tenant
    // workspace selectors; top-level Git/GitHub tools accept repo as an owner/repo target hint handled by dedicated resolvers.
    for (const k in rec) {
        if (!Object.hasOwn(rec, k) || rec[k] === undefined || k.length > 64) continue
        const snake = toSnakeCaseKey(k)
        const v = rec[k]
        if (WORKSPACE_SNAKE_KEYS.has(snake)) {
            presentVals.push(v)
        } else if (snake === 'target_workspace_id') {
            targetVals ??= []
            targetVals.push(v)
        } else if (includeBatchAliases) {
            if (BATCH_ONLY_WORKSPACE_SNAKE_KEYS.has(snake)) {
                presentVals.push(v)
            } else if (snake === 'project' && !isNumericProjectAliasValue(v)) {
                presentVals.push(v)
            }
        }
    }
    if (targetVals !== undefined) {
        // [INVARIANT] A cross-workspace target without an explicit matching source workspace
        // spans two workspaces and must not be attributed to a single active-session tenant.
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
    let targetProjVals: unknown[] | undefined
    let sawTargetWorkspace = false
    for (const k in rec) {
        if (!Object.hasOwn(rec, k) || rec[k] === undefined || k.length > 64) continue
        const snake = toSnakeCaseKey(k)
        const v = rec[k]
        if (PROJECT_SNAKE_KEYS.has(snake)) {
            presentVals.push(v)
        } else if (snake === 'target_project_number') {
            targetProjVals ??= []
            targetProjVals.push(v)
        } else if (snake === 'target_workspace_id') {
            sawTargetWorkspace = true
        } else if (includeBatchAliases && snake === 'project') {
            if (typeof v !== 'string' || isNumericProjectAliasValue(v)) presentVals.push(v)
        }
    }
    if (sawTargetWorkspace && extractRawWorkspaceArgClass(rec, includeBatchAliases).kind !== 'valid') {
        // [INVARIANT] A cross-workspace mutation (even when optional target_project_number is omitted)
        // must not attribute AuditEntry.projectNumber solely to the source workspace's project.
        return { kind: 'invalid' }
    }
    if (targetProjVals !== undefined) {
        // [INVARIANT] Mirror `target_workspace_id`: cross-project targets without an agreed
        // source project_number suppress single-project attribution on `AuditEntry`.
        if (presentVals.length === 0) return { kind: 'invalid' }
        presentVals.push(...targetProjVals)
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

interface BatchItemScopeFold {
    wsState: 'absent' | 'blank' | 'invalid' | 'wildcard' | 'valid'
    agreedWs: string | undefined
    agreedWsLower: string | undefined
    wsOverlong: boolean
    wsCount: number
    targetWsCount: number
    baseWsCount: number
    firstTargetWs: unknown
    sawTargetWorkspace: boolean
    baseProjCount: number
    targetProjCount: number
    firstTargetProj: unknown
    agreedProj: number | undefined
    projInvalid: boolean
}

function feedBatchItemWsVal(fold: BatchItemScopeFold, val: unknown): void {
    fold.wsCount++
    if (fold.wsState === 'invalid') return
    if (typeof val !== 'string') {
        fold.wsState = 'invalid'
        return
    }
    const cls = classifyToolArgWorkspace(val)
    if (cls === 'invalid') {
        fold.wsState = 'invalid'
        return
    }
    if (cls === 'blank') {
        fold.wsState = fold.wsCount > 1 ? 'invalid' : 'blank'
        return
    }
    if (cls === 'wildcard') {
        fold.wsState = fold.wsState === 'valid' || fold.wsState === 'blank' ? 'invalid' : 'wildcard'
        return
    }
    if (fold.wsState === 'wildcard' || fold.wsState === 'blank') {
        fold.wsState = 'invalid'
        return
    }
    const lower = cls.workspaceId.toLowerCase()
    if (fold.agreedWsLower !== undefined && fold.agreedWsLower !== lower) {
        fold.wsState = 'invalid'
        return
    }
    fold.wsState = 'valid'
    fold.agreedWs = cls.workspaceId
    fold.agreedWsLower = lower
    if (cls.overlong) fold.wsOverlong = true
}

function feedBatchItemProjVal(fold: BatchItemScopeFold, val: unknown): void {
    if (fold.projInvalid) return
    const parsed = parsePositiveProjectNumber(val)
    if (parsed === undefined || (fold.agreedProj !== undefined && fold.agreedProj !== parsed)) {
        fold.projInvalid = true
        return
    }
    fold.agreedProj = parsed
}

function finalizeBatchItemScopeFold(
    fold: BatchItemScopeFold
): { ws: AuditWorkspaceArgClass; proj: AuditProjectArgClass } {
    let targetWsInvalid = false
    if (fold.targetWsCount > 0) {
        if (fold.baseWsCount === 0) targetWsInvalid = true
        else feedBatchItemWsVal(fold, fold.firstTargetWs)
    }
    const ws: AuditWorkspaceArgClass =
        targetWsInvalid || fold.wsState === 'invalid'
            ? { kind: 'invalid' }
            : fold.wsState === 'absent'
              ? { kind: 'absent' }
              : fold.wsState === 'blank'
                ? { kind: 'blank' }
                : fold.wsState === 'wildcard'
                  ? { kind: 'wildcard' }
                  : fold.agreedWs !== undefined
                    ? { kind: 'valid', workspaceId: fold.agreedWs, ...(fold.wsOverlong ? { overlong: true } : {}) }
                    : { kind: 'invalid' }
    if (fold.sawTargetWorkspace && ws.kind !== 'valid') {
        return { ws, proj: { kind: 'invalid' } }
    }
    if (fold.targetProjCount > 0) {
        if (fold.baseProjCount === 0) fold.projInvalid = true
        else feedBatchItemProjVal(fold, fold.firstTargetProj)
    }
    const proj: AuditProjectArgClass = fold.projInvalid
        ? { kind: 'invalid' }
        : fold.baseProjCount === 0 && fold.targetProjCount === 0
          ? { kind: 'absent' }
          : fold.agreedProj !== undefined
            ? { kind: 'valid', projectNumber: fold.agreedProj }
            : { kind: 'invalid' }
    return { ws, proj }
}

/**
 * Single-pass workspace + project classifier for batch entry items (zero intermediate arrays).
 */
export function extractRawBatchItemScopeClasses(
    rec: Record<string, unknown>
): { ws: AuditWorkspaceArgClass; proj: AuditProjectArgClass } {
    const fold: BatchItemScopeFold = {
        wsState: 'absent', agreedWs: undefined, agreedWsLower: undefined, wsOverlong: false,
        wsCount: 0, targetWsCount: 0, baseWsCount: 0, firstTargetWs: undefined, sawTargetWorkspace: false,
        baseProjCount: 0, targetProjCount: 0, firstTargetProj: undefined, agreedProj: undefined, projInvalid: false,
    }
    for (const k in rec) {
        if (!Object.hasOwn(rec, k) || rec[k] === undefined || k.length > 64) continue
        const snake = toSnakeCaseKey(k)
        const v = rec[k]
        if (WORKSPACE_SNAKE_KEYS.has(snake) || BATCH_ONLY_WORKSPACE_SNAKE_KEYS.has(snake)) {
            fold.baseWsCount++
            feedBatchItemWsVal(fold, v)
        } else if (PROJECT_SNAKE_KEYS.has(snake)) {
            fold.baseProjCount++
            feedBatchItemProjVal(fold, v)
        } else if (snake === 'project') {
            const isNumeric = isNumericProjectAliasValue(v)
            if (typeof v !== 'string' || isNumeric) {
                fold.baseProjCount++
                feedBatchItemProjVal(fold, v)
            }
            if (!isNumeric) {
                fold.baseWsCount++
                feedBatchItemWsVal(fold, v)
            }
        } else if (snake === 'target_workspace_id') {
            fold.sawTargetWorkspace = true
            fold.targetWsCount++
            if (fold.targetWsCount === 1) fold.firstTargetWs = v
            else feedBatchItemWsVal(fold, v)
        } else if (snake === 'target_project_number') {
            fold.targetProjCount++
            if (fold.targetProjCount === 1) fold.firstTargetProj = v
            else feedBatchItemProjVal(fold, v)
        }
    }
    return finalizeBatchItemScopeFold(fold)
}
