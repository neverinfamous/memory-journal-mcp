/**
 * Code Mode (`mj_execute_code` and aliases) outer audit-record scope extraction.
 */

import {
    ALIASED_EXECUTE_CODE_TOOL_NAMES,
    DUMMY_SQL_EXECUTION_TOOL_NAMES,
} from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import { uniqueWorkspaceForProject } from '../utils/workspace-registry-match.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { isRecord } from '../utils/type-guards.js'
import {
    findCanonicalRegistryKey,
    resolveEffectiveProjectRegistry,
} from '../utils/workspace-resolver.js'
import {
    classifyAuditWorkspaceString,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
} from './audit-batch-scope.js'
export interface RawExtractedAuditScope {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    explicitWildcardWorkspace: boolean
    suppressSessionFallback: boolean
    hasExplicitScope?: boolean | undefined
    hasExplicitWs?: boolean | undefined
    hasExplicitProj?: boolean | undefined
    hasExplicitInvalidWs?: boolean | undefined
    hasOverlongWs?: boolean | undefined
}

export const CONFLICT_SCOPE: RawExtractedAuditScope = {
    explicitWildcardWorkspace: false,
    suppressSessionFallback: true,
    hasExplicitScope: true,
    hasExplicitWs: true,
    hasExplicitProj: true,
    hasExplicitInvalidWs: true,
}

const EXECUTE_CODE_AUDIT_TOOL_NAMES = new Set<string>([
    'mj_execute_code',
    ...ALIASED_EXECUTE_CODE_TOOL_NAMES,
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
])
const REPO_ALIAS_KEYS = ['repo', 'repo_name', 'repoName', 'repository'] as const
const PROJECT_NAME_ALIAS_KEYS = ['project_name', 'projectName'] as const
const POLYMORPHIC_PROJECT_KEYS = ['project', 'Project'] as const
const SINGLE_RECORD_CONTAINER_KEYS = ['entry', 'payload', 'input'] as const

export function isExecuteCodeAuditToolName(toolName: string | undefined): boolean {
    return toolName !== undefined && EXECUTE_CODE_AUDIT_TOOL_NAMES.has(toolName)
}

function isNumericAliasValue(val: unknown): boolean {
    if (typeof val === 'number') return true
    if (typeof val !== 'string') return false
    return parsePositiveProjectNumber(val) !== undefined || /^#?[+-]?\d+$/.test(val.trim())
}

function extractAgreedStringAlias(
    rec: Record<string, unknown>,
    keys: readonly string[],
    polymorphicKeys?: readonly string[]
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; value: string } {
    const vals: unknown[] = []
    for (const k of keys) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined && rec[k] !== null) vals.push(rec[k])
    }
    if (polymorphicKeys !== undefined) {
        for (const k of polymorphicKeys) {
            if (
                Object.hasOwn(rec, k) &&
                rec[k] !== undefined &&
                rec[k] !== null &&
                !isNumericAliasValue(rec[k])
            ) {
                vals.push(rec[k])
            }
        }
    }
    if (vals.length === 0) return { kind: 'absent' }
    let agreed: string | undefined
    for (const v of vals) {
        if (typeof v !== 'string') return { kind: 'invalid' }
        const cls = classifyAuditWorkspaceString(v)
        if (cls === 'blank') continue
        if (cls === 'invalid' || cls === 'wildcard') return { kind: 'invalid' }
        if (agreed !== undefined && agreed.toLowerCase() !== cls.workspaceId.toLowerCase()) {
            return { kind: 'invalid' }
        }
        agreed = cls.workspaceId
    }
    return agreed !== undefined ? { kind: 'valid', value: agreed } : { kind: 'absent' }
}

// [BOUNDARY] When a non-empty registry is configured, unresolved repo/repo_name/repository keys fail closed as 'invalid' so external owner/repo values cannot become synthetic workspace IDs; project_name/project aliases fall back to classifyAuditWorkspaceString.
function resolveRepoOrNameToScope(
    rawVal: string,
    isRepoKey: boolean,
    reg: Record<string, ProjectRegistryEntry> | undefined
): { workspaceId?: string; projectNumber?: number } | 'invalid' {
    let leaf = rawVal
    if (/[/\\]/.test(rawVal)) {
        const extracted = rawVal.split(/[/\\]/).filter(Boolean).pop()?.trim()
        if (extracted === undefined || extracted === '') return 'invalid'
        leaf = extracted
    }
    const matchedKey =
        reg !== undefined
            ? (findCanonicalRegistryKey(rawVal, reg) ??
              (leaf !== '' ? findCanonicalRegistryKey(leaf, reg) : undefined))
            : undefined
    if (isRepoKey && reg !== undefined && Object.keys(reg).length > 0 && matchedKey === undefined) {
        return 'invalid'
    }
    if (matchedKey !== undefined) {
        const num = reg?.[matchedKey]?.project_number
        return { workspaceId: matchedKey, ...(num !== undefined ? { projectNumber: num } : {}) }
    }
    const candidate = isRepoKey ? leaf : rawVal
    const cls = classifyAuditWorkspaceString(candidate)
    if (cls === 'invalid' || cls === 'blank' || cls === 'wildcard') return 'invalid'
    return { workspaceId: cls.workspaceId }
}

function applyAliasResolutions(
    repoAlias: ReturnType<typeof extractAgreedStringAlias>,
    projNameAlias: ReturnType<typeof extractAgreedStringAlias>,
    reg: Record<string, ProjectRegistryEntry> | undefined,
    initialWs: string | undefined,
    initialProj: number | undefined
): { workspaceId: string | undefined; projectNumber: number | undefined } | 'conflict' {
    let workspaceId = initialWs
    let projectNumber = initialProj
    for (const [alias, isRepo] of [
        [repoAlias, true],
        [projNameAlias, false],
    ] as const) {
        if (alias.kind !== 'valid') continue
        const resolved = resolveRepoOrNameToScope(alias.value, isRepo, reg)
        if (resolved === 'invalid') return 'conflict'
        if (workspaceId !== undefined && resolved.workspaceId !== undefined) {
            // [INVARIANT] Combining a repo alias with workspaceId 'default' unconditionally fails closed as 'conflict', even when resolved.workspaceId matches.
            if (
                (isRepo && workspaceId.toLowerCase() === 'default') ||
                workspaceId.toLowerCase() !== resolved.workspaceId.toLowerCase()
            ) {
                return 'conflict'
            }
        }
        workspaceId ??= resolved.workspaceId
        if (
            projectNumber !== undefined &&
            resolved.projectNumber !== undefined &&
            projectNumber !== resolved.projectNumber
        ) {
            return 'conflict'
        }
        projectNumber ??= resolved.projectNumber
    }
    return { workspaceId, projectNumber }
}

function finalizeResolvedCodeScope(
    workspaceId: string | undefined,
    projectNumber: number | undefined,
    reg: Record<string, ProjectRegistryEntry> | undefined,
    hasExplicitWs: boolean,
    hasExplicitProj: boolean,
    inputOverlong: boolean
): RawExtractedAuditScope {
    let ws = workspaceId
    let proj = projectNumber
    if (ws !== undefined && reg !== undefined) {
        const regKey = findCanonicalRegistryKey(ws, reg)
        if (regKey !== undefined) {
            const regNum = reg[regKey]?.project_number
            if (proj !== undefined && regNum !== undefined && proj !== regNum) return CONFLICT_SCOPE
            ws = regKey
            proj ??= regNum
        }
    } else if (ws === undefined && proj !== undefined) {
        ws = uniqueWorkspaceForProject(proj, reg)
    }
    const overlong = inputOverlong || (ws !== undefined && ws.length > 255)
    return {
        ...(ws !== undefined ? { workspaceId: ws } : {}),
        ...(proj !== undefined ? { projectNumber: proj } : {}),
        explicitWildcardWorkspace: false,
        suppressSessionFallback: overlong,
        hasExplicitScope: true,
        hasExplicitWs,
        hasExplicitProj: proj !== undefined || hasExplicitProj,
        ...(overlong ? { hasOverlongWs: true } : {}),
    }
}

function extractSingleExecuteCodeRecordScope(
    rec: Record<string, unknown>,
    reg: Record<string, ProjectRegistryEntry> | undefined
): RawExtractedAuditScope {
    const wsClass = extractRawWorkspaceArgClass(rec, false)
    const repoAlias = extractAgreedStringAlias(rec, REPO_ALIAS_KEYS)
    const projNameAlias = extractAgreedStringAlias(rec, PROJECT_NAME_ALIAS_KEYS, POLYMORPHIC_PROJECT_KEYS)
    const projClass = extractRawProjectArgClass(rec, true)
    const hasExplicitWs =
        wsClass.kind !== 'absent' || repoAlias.kind !== 'absent' || projNameAlias.kind !== 'absent'
    const hasExplicitProj = projClass.kind !== 'absent'
    if (!hasExplicitWs && !hasExplicitProj) {
        return { explicitWildcardWorkspace: false, suppressSessionFallback: false, hasExplicitScope: false }
    }
    if (
        wsClass.kind === 'invalid' ||
        wsClass.kind === 'blank' ||
        repoAlias.kind === 'invalid' ||
        projNameAlias.kind === 'invalid' ||
        projClass.kind === 'invalid'
    ) {
        return CONFLICT_SCOPE
    }
    if (wsClass.kind === 'wildcard') {
        if (repoAlias.kind !== 'absent' || projNameAlias.kind !== 'absent') return CONFLICT_SCOPE
        return {
            ...(projClass.kind === 'valid' ? { projectNumber: projClass.projectNumber } : {}),
            explicitWildcardWorkspace: true,
            suppressSessionFallback: false,
            hasExplicitScope: true,
            hasExplicitWs: true,
            hasExplicitProj,
        }
    }
    const baseWs =
        wsClass.kind === 'valid'
            ? (reg !== undefined ? (findCanonicalRegistryKey(wsClass.workspaceId, reg) ?? wsClass.workspaceId) : wsClass.workspaceId)
            : undefined
    const aliased = applyAliasResolutions(
        repoAlias,
        projNameAlias,
        reg,
        baseWs,
        projClass.kind === 'valid' ? projClass.projectNumber : undefined
    )
    if (aliased === 'conflict') return CONFLICT_SCOPE
    const inputOverlong = wsClass.kind === 'valid' && wsClass.overlong === true
    return finalizeResolvedCodeScope(
        aliased.workspaceId,
        aliased.projectNumber,
        reg,
        hasExplicitWs,
        hasExplicitProj,
        inputOverlong
    )
}

function mergeOuterAndContainerCodeScope(
    outer: RawExtractedAuditScope,
    inner: RawExtractedAuditScope
): RawExtractedAuditScope {
    if (inner.hasExplicitScope !== true) return outer
    if (outer.hasExplicitScope !== true) return inner
    if (outer.hasExplicitInvalidWs === true || inner.hasExplicitInvalidWs === true) {
        return CONFLICT_SCOPE
    }
    if (
        outer.explicitWildcardWorkspace !== inner.explicitWildcardWorkspace &&
        outer.hasExplicitWs === true &&
        inner.hasExplicitWs === true
    ) {
        return CONFLICT_SCOPE
    }
    if (
        outer.workspaceId !== undefined &&
        inner.workspaceId !== undefined &&
        outer.workspaceId.toLowerCase() !== inner.workspaceId.toLowerCase()
    ) {
        return CONFLICT_SCOPE
    }
    if (
        outer.projectNumber !== undefined &&
        inner.projectNumber !== undefined &&
        outer.projectNumber !== inner.projectNumber
    ) {
        return CONFLICT_SCOPE
    }
    const explicitWildcardWorkspace =
        outer.explicitWildcardWorkspace || inner.explicitWildcardWorkspace
    const workspaceId = explicitWildcardWorkspace
        ? undefined
        : (outer.workspaceId ?? inner.workspaceId)
    const projectNumber = outer.projectNumber ?? inner.projectNumber
    const overlong = outer.hasOverlongWs === true || inner.hasOverlongWs === true
    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
        explicitWildcardWorkspace,
        suppressSessionFallback: outer.suppressSessionFallback || inner.suppressSessionFallback,
        hasExplicitScope: true,
        hasExplicitWs: outer.hasExplicitWs === true || inner.hasExplicitWs === true,
        hasExplicitProj: outer.hasExplicitProj === true || inner.hasExplicitProj === true,
        ...(overlong ? { hasOverlongWs: true } : {}),
    }
}

export function extractExecuteCodeAuditScope(
    args: Record<string, unknown>,
    runtime?: object | null
): RawExtractedAuditScope {
    const reg = resolveEffectiveProjectRegistry(undefined, runtime)
    let combined = extractSingleExecuteCodeRecordScope(args, reg)
    for (const key of SINGLE_RECORD_CONTAINER_KEYS) {
        const sub = args[key]
        if (!isRecord(sub)) continue
        combined = mergeOuterAndContainerCodeScope(
            combined,
            extractSingleExecuteCodeRecordScope(sub, reg)
        )
    }
    // [INVARIANT] Only fold `context` into outer audit scope when `code` is absent (otherwise it is script payload data).
    if (args['code'] === undefined && isRecord(args['context'])) {
        combined = mergeOuterAndContainerCodeScope(
            combined,
            extractSingleExecuteCodeRecordScope(args['context'], reg)
        )
    }
    return combined
}
