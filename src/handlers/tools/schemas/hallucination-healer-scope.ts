/**
 * Scope, Project Alias, and Score/Validation Healing Helpers
 */

import type { ProjectRegistryEntry } from '../../../types/index.js'
import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
    resolveProjectContext,
} from '../../../utils/workspace-resolver.js'
import { findBestMatchingPathEntry } from '../../../utils/workspace-registry-match.js'
import { uniqueWorkspaceForProject } from '../../../utils/write-scope.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import {
    getActiveProjectRegistry,
    hasActiveProjectRegistry,
} from '../../../codemode/worker/registry-state.js'
import {
    PASSED_VALIDATION_ALIASES,
    FAILED_VALIDATION_ALIASES,
    NONE_VALIDATION_ALIASES,
} from './constants-and-primitives.js'

function normalizeWorkspaceAliasKeys(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const alias of ['workspaceId', 'workspace'] as const) {
        const raw = obj[alias]
        if (typeof raw !== 'string') continue
        if (obj['workspace_id'] === undefined) {
            obj['workspace_id'] = raw
            Reflect.deleteProperty(obj, alias)
            modified = true
        } else if (
            typeof obj['workspace_id'] === 'string' &&
            obj['workspace_id'].trim().toLowerCase() === raw.trim().toLowerCase()
        ) {
            Reflect.deleteProperty(obj, alias)
            modified = true
        }
    }
    return modified
}

function resolveNamedProjectTarget(
    obj: Record<string, unknown>,
    strVal: string,
    existingWs: string | undefined,
    registry: Record<string, ProjectRegistryEntry> | undefined
): boolean {
    const num = parseCanonicalPositiveInt(strVal)
    if (num !== undefined) {
        if (obj['project_number'] !== undefined && obj['project_number'] !== num) {
            return true
        }
        if (existingWs !== undefined) {
            const wsKey = findCanonicalRegistryKey(existingWs, registry)
            const wsProject = wsKey !== undefined ? registry?.[wsKey]?.project_number : undefined
            if (wsProject !== undefined && wsProject !== num) return true
        }
        if (!('project_number' in obj) || obj['project_number'] === undefined) {
            obj['project_number'] = num
        }
        return false
    }
    if (strVal === '*') return true
    if (strVal === '') return true

    const isPathCandidate =
        strVal.includes('\\') ||
        strVal.startsWith('/') ||
        strVal.startsWith('./') ||
        strVal.startsWith('../') ||
        /^[A-Za-z]:[\\/]/.test(strVal)
    const pathMatch =
        isPathCandidate && registry !== undefined
            ? findBestMatchingPathEntry(strVal, registry)?.workspaceId
            : undefined
    const canonicalKey = findCanonicalRegistryKey(strVal, registry) ?? pathMatch
    const matchedWs =
        canonicalKey ?? (strVal.toLowerCase() === 'default' ? 'default' : undefined)
    if (matchedWs === undefined) return true

    const matchedProject =
        canonicalKey !== undefined ? registry?.[canonicalKey]?.project_number : undefined
    if (existingWs !== undefined && existingWs.toLowerCase() !== matchedWs.toLowerCase()) {
        return true
    }
    if (
        obj['project_number'] !== undefined &&
        matchedProject !== undefined &&
        obj['project_number'] !== matchedProject
    ) {
        return true
    }
    if (existingWs === undefined) {
        obj['workspace_id'] = matchedWs
    }
    return false
}

const PROJECT_ALIAS_KEYS = ['project_name', 'projectName', 'project'] as const
const REPO_ALIAS_KEYS = ['repo', 'repo_name', 'repoName', 'repository'] as const

function isUnregisteredRepoSlug(
    strVal: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): boolean {
    if (
        strVal.includes('\\') ||
        strVal.startsWith('/') ||
        strVal.startsWith('./') ||
        strVal.startsWith('../') ||
        /^[A-Za-z]:/.test(strVal)
    ) {
        return false
    }
    const parts = strVal.split('/')
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return false
    return findCanonicalRegistryKey(strVal, registry) === undefined
}

function createLazyRegistryGetter(
    projectRegistry?: Record<string, ProjectRegistryEntry>
): () => Record<string, ProjectRegistryEntry> | undefined {
    let loaded = false
    let cached: Record<string, ProjectRegistryEntry> | undefined = projectRegistry
    if (projectRegistry !== undefined) loaded = true
    return () => {
        if (!loaded) {
            cached = hasActiveProjectRegistry()
                ? getActiveProjectRegistry()
                : loadProjectRegistryFromConfig()
            loaded = true
        }
        return cached
    }
}

function applyNamedProjectAliasLazy(
    obj: Record<string, unknown>,
    getRegistry: () => Record<string, ProjectRegistryEntry> | undefined
): boolean {
    let modified = false
    for (const aliasKey of PROJECT_ALIAS_KEYS) {
        if (!(aliasKey in obj)) continue
        const rawVal = obj[aliasKey]
        if (typeof rawVal !== 'string' && typeof rawVal !== 'number') continue
        const existingWs =
            typeof obj['workspace_id'] === 'string' && obj['workspace_id'].trim() !== ''
                ? obj['workspace_id'].trim()
                : undefined
        const strVal = String(rawVal).trim()
        const conflicting = resolveNamedProjectTarget(obj, strVal, existingWs, getRegistry())
        if (!conflicting) {
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
        }
    }

    const hasExplicitOwner = typeof obj['owner'] === 'string' && obj['owner'].trim() !== ''
    for (const repoKey of REPO_ALIAS_KEYS) {
        if (!(repoKey in obj)) continue
        const rawVal = obj[repoKey]
        if (typeof rawVal !== 'string') continue
        const strVal = rawVal.trim()
        if (hasExplicitOwner) continue
        const registry = getRegistry()
        if (isUnregisteredRepoSlug(strVal, registry)) continue
        const existingWs =
            typeof obj['workspace_id'] === 'string' && obj['workspace_id'].trim() !== ''
                ? obj['workspace_id'].trim()
                : undefined
        if (existingWs?.toLowerCase() === strVal.toLowerCase()) {
            Reflect.deleteProperty(obj, repoKey)
            modified = true
            continue
        }
        const conflicting = resolveNamedProjectTarget(obj, strVal, existingWs, registry)
        if (!conflicting) {
            Reflect.deleteProperty(obj, repoKey)
            modified = true
        }
    }
    return modified
}

function normalizeStringProjectNumberFieldLazy(
    obj: Record<string, unknown>,
    getRegistry: () => Record<string, ProjectRegistryEntry> | undefined
): boolean {
    if (!('project_number' in obj) || typeof obj['project_number'] !== 'string') return false
    const cleaned = obj['project_number'].trim()
    const parsed = /^p-?\d+$/i.test(cleaned)
        ? parseCanonicalPositiveInt(cleaned.replace(/^p-?/i, ''))
        : parseCanonicalPositiveInt(cleaned)
    if (parsed !== undefined) {
        obj['project_number'] = parsed
        return true
    }
    if (
        cleaned === '' ||
        cleaned === '*' ||
        /^[0-9]/.test(cleaned) ||
        cleaned.startsWith('-') ||
        /^p-?\d/i.test(cleaned)
    ) {
        return false
    }

    const canonicalKey = findCanonicalRegistryKey(cleaned, getRegistry())
    const matchedWs =
        canonicalKey ?? (cleaned.toLowerCase() === 'default' ? 'default' : undefined)
    if (
        matchedWs !== undefined &&
        (obj['workspace_id'] === undefined ||
            obj['workspace_id'] === null ||
            obj['workspace_id'] === '')
    ) {
        obj['workspace_id'] = matchedWs
        delete obj['project_number']
        return true
    }
    return false
}

/** Normalise `project_name` / string `project_number` aliases into numeric or workspace fields. */
export function normalizeProjectFields(
    obj: Record<string, unknown>,
    projectRegistry?: Record<string, ProjectRegistryEntry>
): boolean {
    const getRegistry = createLazyRegistryGetter(projectRegistry)
    let modified = normalizeWorkspaceAliasKeys(obj)
    if (normalizeStringProjectNumberFieldLazy(obj, getRegistry)) modified = true
    if (applyNamedProjectAliasLazy(obj, getRegistry)) modified = true
    return modified
}

/** Fill in `workspace_id` / `project_number` from explicit scope or env without synthesizing `'default'`. */
export function inferWorkspaceAndProject(
    obj: Record<string, unknown>,
    projectRegistry?: Record<string, ProjectRegistryEntry>
): boolean {
    if (
        obj['workspace_id'] !== undefined &&
        (typeof obj['workspace_id'] !== 'string' || obj['workspace_id'].trim() === '')
    ) {
        return false
    }
    let modified = false
    const getRegistry = createLazyRegistryGetter(projectRegistry)
    const rawWs = typeof obj['workspace_id'] === 'string' ? obj['workspace_id'].trim() : undefined
    const wsId = rawWs !== undefined && rawWs !== '' ? rawWs : undefined
    const isDefaultWs = wsId?.toLowerCase() === 'default'
    const projNum =
        typeof obj['project_number'] === 'number' && !Number.isNaN(obj['project_number'])
            ? obj['project_number']
            : undefined

    // [INVARIANT] Only apply MCP_WORKSPACE_ID when neither workspace_id nor project_number
    // was explicitly supplied so an explicit project_number can resolve its own workspace.
    if (
        wsId === undefined &&
        projNum === undefined &&
        process.env['MCP_WORKSPACE_ID'] !== undefined &&
        process.env['MCP_WORKSPACE_ID'].trim() !== ''
    ) {
        obj['workspace_id'] = process.env['MCP_WORKSPACE_ID'].trim()
        modified = true
    }

    const effectiveWs = typeof obj['workspace_id'] === 'string' ? obj['workspace_id'].trim() : undefined
    const hasConcreteWs =
        effectiveWs !== undefined && effectiveWs !== '' && effectiveWs.toLowerCase() !== 'default'
    if (projNum !== undefined && !hasConcreteWs && effectiveWs?.toLowerCase() !== 'default') {
        // [INVARIANT] Only look up registered workspaces for project_number; never fall back to disk CWD.
        const matchedWs = uniqueWorkspaceForProject(projNum, getRegistry())
        if (matchedWs !== undefined && matchedWs !== 'default') {
            obj['workspace_id'] = matchedWs
            modified = true
        }
    } else if (projNum === undefined && hasConcreteWs && !isDefaultWs && effectiveWs !== '*') {
        const registry = getRegistry()
        const resolved = resolveProjectContext(
            { workspace_id: effectiveWs },
            registry !== undefined ? { projectRegistry: registry } : undefined
        )
        if (resolved.projectNumber !== undefined) {
            obj['project_number'] = resolved.projectNumber
            modified = true
        }
    }

    return modified
}

export function healValidationAndScoreFields(obj: Record<string, unknown>): boolean {
    let modified = false

    for (const numField of ['trust_score', 'impact_score'] as const) {
        if (numField in obj && typeof obj[numField] === 'string') {
            const trimmed = obj[numField].trim()
            if (trimmed !== '' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
                const n = Number(trimmed)
                if (Number.isFinite(n)) {
                    obj[numField] = n
                    modified = true
                }
            }
        }
    }

    if (
        'validation_status' in obj &&
        obj['validation_status'] !== undefined &&
        obj['validation_status'] !== null
    ) {
        const rawVs = obj['validation_status']
        const vsStr =
            typeof rawVs === 'string'
                ? rawVs.trim().toLowerCase()
                : typeof rawVs === 'number' || typeof rawVs === 'boolean'
                  ? String(rawVs)
                  : ''
        if (rawVs === true || PASSED_VALIDATION_ALIASES.has(vsStr)) {
            obj['validation_status'] = 'passed'
            modified = true
        } else if (rawVs === false || FAILED_VALIDATION_ALIASES.has(vsStr)) {
            obj['validation_status'] = 'failed'
            modified = true
        } else if (NONE_VALIDATION_ALIASES.has(vsStr)) {
            obj['validation_status'] = 'none'
            modified = true
        } else if (vsStr === 'passed' || vsStr === 'failed' || vsStr === 'none') {
            if (rawVs !== vsStr) {
                obj['validation_status'] = vsStr
                modified = true
            }
        }
    }

    return modified
}
