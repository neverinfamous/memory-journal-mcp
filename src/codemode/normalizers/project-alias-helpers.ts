/**
 * Worker-safe project registry state, alias resolution, and create-entry scope pairing helpers.
 */

import type { ProjectRegistryEntry } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import { resolveProjectContextWithRegistry } from '../../utils/workspace-resolver-pure.js'
import {
    findCanonicalRegistryKey,
    pairStoredScope,
} from '../../utils/workspace-registry-match.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { methodTokens } from '../method-tokens.js'
import { resolveEffectiveProjectRegistry } from '../worker/registry-state.js'

export {
    setActiveProjectRegistry,
    setScopedProjectRegistryReader,
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    hasActiveProjectRegistry,
    setFallbackProjectRegistryLoader,
    resolveEffectiveProjectRegistry,
    getActiveProjectRegistry,
    readProjectRegistryPayload,
    type ActiveRegistrySnapshot,
} from '../worker/registry-state.js'

export function aliasValidationError(error: string): { error: Record<string, unknown> } {
    return {
        error: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        },
    }
}

export type ProjectNameAliasResult = 'applied' | 'unregistered' | { conflict: string }

function formatScalarOrJson(val: unknown): string {
    if (
        typeof val === 'string' ||
        typeof val === 'number' ||
        typeof val === 'boolean' ||
        typeof val === 'bigint'
    ) {
        return String(val)
    }
    try {
        return JSON.stringify(val) ?? typeof val
    } catch {
        return typeof val
    }
}

function canonicalAliasProject(rawVal: unknown): number | undefined {
    if (typeof rawVal === 'number') {
        return Number.isSafeInteger(rawVal) && rawVal > 0 ? rawVal : undefined
    }
    if (typeof rawVal === 'string') return parseCanonicalPositiveInt(rawVal)
    return undefined
}

function matchRegistryKeyOrLeaf(
    name: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): string | undefined {
    if (registry === undefined) return undefined
    const direct = findCanonicalRegistryKey(name, registry)
    if (direct !== undefined) return direct
    if (/[/\\]/.test(name)) {
        const leaf = name.split(/[/\\]/).filter(Boolean).pop()?.trim()
        if (leaf !== undefined && leaf !== '') {
            return findCanonicalRegistryKey(leaf, registry)
        }
    }
    return undefined
}

export function applyProjectNameAlias(
    rawVal: unknown,
    obj: Record<string, unknown>,
    skipProjectNumberInjection = false
): ProjectNameAliasResult {
    const existingProj = obj['project_number'] ?? obj['projectNumber'] ?? obj['project_id'] ?? obj['projectId']
    const num = canonicalAliasProject(rawVal)
    const strVal = typeof rawVal === 'string' || typeof rawVal === 'number' ? String(rawVal) : ''
    if (num !== undefined && strVal.trim() !== '') {
        if (skipProjectNumberInjection) {
            return {
                conflict: `Project alias '${strVal.trim()}' cannot be used as a numeric project_number for this tool. Pass workspace_id instead.`,
            }
        }
        if (existingProj !== undefined) {
            const existingNum = canonicalAliasProject(existingProj)
            if (existingNum !== num) {
                return {
                    conflict: `Project alias '${strVal.trim()}' conflicts with project_number '${formatScalarOrJson(existingProj)}'`,
                }
            }
            return 'applied'
        }
        obj['project_number'] = num
        return 'applied'
    }
    if (typeof rawVal === 'string' && rawVal.trim() === '') return 'applied'
    if (typeof rawVal !== 'string') {
        return {
            conflict: `Invalid project alias '${formatScalarOrJson(rawVal)}'. Expected a positive integer or registered project name.`,
        }
    }
    const name = rawVal.trim()
    const registry = resolveEffectiveProjectRegistry()
    const matchedKey = matchRegistryKeyOrLeaf(name, registry)
    const existingWs = obj['workspace_id'] ?? obj['workspaceId'] ?? obj['workspace']
    if (typeof existingWs === 'string' && existingWs.trim() !== '') {
        const trimmedExisting = existingWs.trim()
        const canonicalExisting = matchRegistryKeyOrLeaf(trimmedExisting, registry) ?? trimmedExisting
        const expectedWs = matchedKey ?? name
        if (canonicalExisting.toLowerCase() !== expectedWs.toLowerCase()) {
            return {
                conflict: `Project alias '${name}' conflicts with workspace_id '${trimmedExisting}'`,
            }
        }
    }
    if (matchedKey === undefined || registry === undefined) return 'unregistered'
    const projectNumber = registry[matchedKey]?.project_number
    if (
        existingProj !== undefined &&
        projectNumber !== undefined &&
        canonicalAliasProject(existingProj) !== projectNumber
    ) {
        return {
            conflict: `Project alias '${name}' (project #${String(projectNumber)}) conflicts with project_number '${formatScalarOrJson(existingProj)}'`,
        }
    }
    if (!skipProjectNumberInjection && projectNumber !== undefined && obj['project_number'] === undefined) {
        obj['project_number'] = projectNumber
    }
    if (obj['workspace_id'] === undefined) {
        obj['workspace_id'] = matchedKey
        // [SIDE-EFFECT] Sets _alias_derived_workspace for dispatch-scope/dispatch-batch-scope; boundary cleaners must strip it before strict Zod.
        obj['_alias_derived_workspace'] = true
    }
    return 'applied'
}

export const PROJECT_REGISTRY_METHOD_NAMES = new Set([
    'get_project', 'getProject', 'list_projects', 'listProjects',
    'register_project', 'registerProject', 'update_project', 'updateProject',
    'delete_project', 'deleteProject',
])

const PROJECT_REGISTRY_NS_PREFIXES = new Set(['mj', 'core', 'admin', 'search', 'projects'])
const PROJECT_REGISTRY_TOKEN_KEYS = new Set([
    'register_project',
    'update_project',
    'delete_project',
    'get_project',
    'find_project',
    'project_get',
    'projects_get',
    'projects_get_project',
    'projects_find',
    'project_find',
    'projects',
    'get_projects',
    'list_projects',
    'list_project',
    'find_projects',
    'all_projects',
    'get_all_projects',
    'list_all_projects',
    'projects_list',
    'projects_list_projects',
    'projects_get_projects',
    'projects_all',
])
const PROJECT_REGISTRY_SHORT_VERBS = new Set(['register', 'update', 'delete', 'get', 'list', 'find', 'all'])

export function isProjectRegistryMethodName(methodName: string): boolean {
    if (PROJECT_REGISTRY_METHOD_NAMES.has(methodName)) return true
    const tokens = methodTokens(methodName)
    const hadProjectsNs =
        tokens[0] === 'projects' || (tokens[0] === 'mj' && tokens[1] === 'projects')
    let start = 0
    while (start < tokens.length - 1 && PROJECT_REGISTRY_NS_PREFIXES.has(tokens[start] ?? '')) {
        start += 1
    }
    const key = tokens.slice(start).join('_')
    return (
        PROJECT_REGISTRY_TOKEN_KEYS.has(key) ||
        (hadProjectsNs && PROJECT_REGISTRY_SHORT_VERBS.has(key))
    )
}

function resolveNonBlankWsAlias(obj: Record<string, unknown>): string | undefined {
    for (const key of ['workspaceId', 'workspace'] as const) {
        const val = obj[key]
        if (typeof val === 'string' && val.trim() !== '') return val
        if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    }
    return undefined
}

function isTaintedWsAlias(val: unknown): boolean {
    return typeof val === 'string' && (val.length > 255 || /[\p{Cc}\u2028\u2029]/u.test(val))
}

function toComparableWsAlias(val: unknown): { ok: true; value: string } | { ok: false } {
    if (typeof val === 'string') {
        if (isTaintedWsAlias(val)) return { ok: false }
        return { ok: true, value: val.trim() }
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
        return { ok: true, value: String(val) }
    }
    return { ok: false }
}

function reconcileWorkspaceAliases(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    let firstWs: string | undefined
    for (const wsKey of ['workspace_id', 'workspaceId', 'workspace'] as const) {
        const val = obj[wsKey]
        if (val === undefined) continue
        if (isTaintedWsAlias(val)) {
            return aliasValidationError(
                `Invalid '${wsKey}': workspace identifiers must not exceed 255 characters or contain control characters.`
            )
        }
        const comp = toComparableWsAlias(val)
        if (!comp.ok) {
            return aliasValidationError(`Invalid '${wsKey}': expected a workspace identifier string.`)
        }
        if (comp.value === '') continue
        if (firstWs === undefined) firstWs = comp.value
        else if (firstWs !== comp.value) {
            return aliasValidationError(
                "Conflicting values provided for 'workspace_id', 'workspaceId', or 'workspace'."
            )
        }
    }
    let rawWs = obj['workspace_id']
    const hasNonBlankStringWsAlias =
        (typeof obj['workspaceId'] === 'string' && obj['workspaceId'].trim() !== '') ||
        (typeof obj['workspace'] === 'string' && obj['workspace'].trim() !== '')
    if (hasNonBlankStringWsAlias && typeof rawWs === 'number' && Number.isFinite(rawWs)) {
        rawWs = String(rawWs)
        obj['workspace_id'] = rawWs
    }
    if (rawWs === undefined || (typeof rawWs === 'string' && rawWs.trim() === '')) {
        const nonBlankAlias = resolveNonBlankWsAlias(obj)
        if (nonBlankAlias !== undefined) {
            obj['workspace_id'] = nonBlankAlias
        } else if (rawWs === undefined) {
            if (typeof obj['workspaceId'] === 'string') obj['workspace_id'] = obj['workspaceId']
            else if (typeof obj['workspace'] === 'string') obj['workspace_id'] = obj['workspace']
        }
    }
    const curWs = obj['workspace_id']
    const hasCanonicalNonBlankWs = typeof curWs === 'string' && curWs.trim() !== ''
    for (const aliasKey of ['workspaceId', 'workspace'] as const) {
        const aliasVal = obj[aliasKey]
        if (aliasVal === undefined) continue
        const aliasBlank = typeof aliasVal === 'string' && aliasVal.trim() === ''
        if (hasCanonicalNonBlankWs && aliasBlank) continue
        if (!hasCanonicalNonBlankWs || sameScopeFieldValue('workspace_id', curWs, aliasVal)) {
            Reflect.deleteProperty(obj, aliasKey)
        }
    }
    return undefined
}

function parseComparableProjectNumber(val: unknown): number | undefined {
    if (typeof val === 'number') {
        return Number.isSafeInteger(val) && val > 0 ? val : undefined
    }
    if (typeof val !== 'string') return undefined
    const m = /^(?:#|p-?)?([1-9]\d*)$/i.exec(val.trim())
    if (m?.[1] === undefined) return undefined
    const parsed = Number(m[1])
    return Number.isSafeInteger(parsed) ? parsed : undefined
}

// [INVARIANT] Only source scope keys (workspace_id, project_number) treat blanks as non-conflicting; destination target_* keys require strict equality.
export function sameScopeFieldValue(
    snakeKey: string,
    canonicalVal: unknown,
    aliasVal: unknown
): boolean {
    if (canonicalVal === undefined || aliasVal === undefined || Object.is(canonicalVal, aliasVal)) {
        return true
    }
    if (snakeKey === 'workspace_id' || snakeKey === 'target_workspace_id') {
        const cComp = toComparableWsAlias(canonicalVal)
        const aComp = toComparableWsAlias(aliasVal)
        if (!cComp.ok || !aComp.ok) return false
        if (snakeKey === 'target_workspace_id') {
            return cComp.value === aComp.value
        }
        return cComp.value === '' || aComp.value === '' || cComp.value === aComp.value
    }
    if (snakeKey === 'project_number' || snakeKey === 'target_project_number') {
        if (
            (typeof canonicalVal === 'string' || typeof canonicalVal === 'number') &&
            (typeof aliasVal === 'string' || typeof aliasVal === 'number')
        ) {
            const cTrim = String(canonicalVal).trim()
            const aTrim = String(aliasVal).trim()
            if (cTrim === aTrim) return true
            if (snakeKey === 'project_number' && (cTrim === '' || aTrim === '')) return true
        }
        const leftNum = parseComparableProjectNumber(canonicalVal)
        const rightNum = parseComparableProjectNumber(aliasVal)
        return leftNum !== undefined && leftNum === rightNum
    }
    return Object.is(canonicalVal, aliasVal)
}

function reconcileProjectNumberAliases(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    for (const projKey of ['projectNumber', 'project_id', 'projectId'] as const) {
        const aliasVal = obj[projKey]
        if (aliasVal === undefined) continue
        const canonicalVal = obj['project_number']
        const canonicalBlank = typeof canonicalVal === 'string' && canonicalVal.trim() === ''
        const aliasBlank = typeof aliasVal === 'string' && aliasVal.trim() === ''
        if (canonicalVal === undefined || (canonicalBlank && !aliasBlank)) {
            obj['project_number'] = aliasVal
            Reflect.deleteProperty(obj, projKey)
            continue
        }
        if (aliasBlank && !canonicalBlank) continue
        const matchesCanonical = sameScopeFieldValue('project_number', canonicalVal, aliasVal)
        if (matchesCanonical) {
            Reflect.deleteProperty(obj, projKey)
        } else {
            return aliasValidationError(
                "Conflicting values provided for 'project_number', 'projectNumber', 'project_id', or 'projectId'."
            )
        }
    }
    return undefined
}

export const WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS: ReadonlySet<string> = new Set([
    'get_consolidation_plan',
    'getConsolidationPlan',
])

export function normalizeProjectAliases(
    obj: Record<string, unknown>,
    allowProjectAlias = true,
    skipProjectNumberInjection = false
): { error: Record<string, unknown> } | undefined {
    const wsErr = reconcileWorkspaceAliases(obj)
    if (wsErr !== undefined) return wsErr
    const projErr = reconcileProjectNumberAliases(obj)
    if (projErr !== undefined) return projErr
    if (!allowProjectAlias) return undefined
    for (const projAlias of ['project_name', 'projectName', 'project'] as const) {
        if (obj[projAlias] === undefined) continue
        const res = applyProjectNameAlias(obj[projAlias], obj, skipProjectNumberInjection)
        if (typeof res === 'object') return aliasValidationError(res.conflict)
        if (res === 'applied') Reflect.deleteProperty(obj, projAlias)
    }
    return undefined
}

export function resolveCreateEntryProjectContext(obj: Record<string, unknown>): void {
    if (obj['workspace_id'] === undefined && typeof obj['workspaceId'] === 'string') {
        obj['workspace_id'] = obj['workspaceId']
    }
    const rawProj = obj['project_number']
    if (
        (rawProj === undefined || (typeof rawProj === 'string' && rawProj.trim() === '')) &&
        obj['projectNumber'] !== undefined &&
        !(typeof obj['projectNumber'] === 'string' && obj['projectNumber'].trim() === '')
    ) {
        obj['project_number'] = obj['projectNumber']
    } else if (rawProj === undefined && obj['projectNumber'] !== undefined) {
        obj['project_number'] = obj['projectNumber']
    }
    let projNum =
        typeof obj['project_number'] === 'number' &&
        Number.isSafeInteger(obj['project_number']) &&
        obj['project_number'] > 0
            ? obj['project_number']
            : undefined
    if (typeof obj['project_number'] === 'string') {
        const cleaned = obj['project_number'].trim()
        const parsedNum = /^p-?\d+$/i.test(cleaned)
            ? parseCanonicalPositiveInt(cleaned.replace(/^p-?/i, ''))
            : parseCanonicalPositiveInt(cleaned)
        if (parsedNum !== undefined) {
            projNum = parsedNum
            obj['project_number'] = parsedNum
        } else if (cleaned !== '') {
            const preserved = obj['project_number']
            Reflect.deleteProperty(obj, 'project_number')
            const aliasRes = applyProjectNameAlias(cleaned, obj)
            if (aliasRes === 'applied') {
                const appliedVal: unknown = Object.getOwnPropertyDescriptor(obj, 'project_number')?.value
                projNum = typeof appliedVal === 'number' ? appliedVal : undefined
            } else if (typeof aliasRes === 'object') {
                throw new ValidationError(aliasRes.conflict)
            } else {
                obj['project_number'] = preserved
            }
        } else {
            obj['project_number'] = cleaned
        }
    }
    // [INVARIANT] No content/tag/CWD guessing here: the host `secure-dispatcher` binds the
    // session scope first. Only validate/pair when workspace_id was explicitly provided.
    const wsRaw = typeof obj['workspace_id'] === 'string' ? obj['workspace_id'] : undefined
    const wsTrimmed = wsRaw?.trim()
    const workspaceIsConcrete = wsTrimmed !== undefined && wsTrimmed !== '' && wsTrimmed !== '*'
    if (!workspaceIsConcrete) return
    const effectiveRegistry = resolveEffectiveProjectRegistry()
    const resolved = resolveProjectContextWithRegistry(
        {
            workspace_id: wsTrimmed,
            ...(projNum !== undefined ? { project_number: projNum } : {}),
        },
        effectiveRegistry !== undefined ? { projectRegistry: effectiveRegistry } : undefined,
        effectiveRegistry
    )
    if (projNum !== undefined) {
        pairStoredScope(wsTrimmed, projNum, effectiveRegistry)
    } else if (
        wsTrimmed.toLowerCase() !== 'default' &&
        obj['project_number'] === undefined &&
        resolved.projectNumber !== undefined
    ) {
        obj['project_number'] = resolved.projectNumber
    }
}
