import {
    findCanonicalRegistryKey,
    isNetworkTransportRuntime,
    loadProjectRegistryFromConfig,
} from './workspace-resolver.js'
import { isValidProjectPath } from './project-registry-guards.js'
import { createNullProtoRecord } from './type-guards.js'
import { getRequestContext } from './request-context.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
    sameWorkspaceScope,
    workspacesForProject,
    uniqueWorkspaceForProject,
    workspaceForProject,
    pairStoredScope,
    alignedProjectFilter,
    type ProjectRegistry,
} from './workspace-registry-match.js'

export {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
    sameWorkspaceScope,
    workspacesForProject,
    uniqueWorkspaceForProject,
    workspaceForProject,
    pairStoredScope,
    alignedProjectFilter,
    type ProjectRegistry,
}

export interface RegistryScopeContext {
    runtime?: object | null | undefined
    allowedIoRoots?: readonly string[] | undefined
}

const WRITE_SCOPE_FILTER_TTL_MS = 1000
const WRITE_SCOPE_FILTER_CACHE = new WeakMap<
    object,
    {
        expiresAt: number
        rootsKey: string
        keptAll: boolean
        removedKeys: ReadonlySet<string>
        frozenOut?: ProjectRegistry
    }
>()

function filterProjectRegistryEntries(
    registry: ProjectRegistry | undefined,
    allowedIoRoots: readonly string[] | undefined
): ProjectRegistry | undefined {
    if (registry === undefined || allowedIoRoots === undefined) return registry
    const rootsKey = allowedIoRoots.join('\0')
    const now = Date.now()
    const isFrozenInput = Object.isFrozen(registry)
    const cached = WRITE_SCOPE_FILTER_CACHE.get(registry)
    if (cached?.rootsKey === rootsKey && now < cached.expiresAt) {
        if (cached.keptAll) return registry
        if (isFrozenInput && cached.frozenOut !== undefined) return cached.frozenOut
        const fastOut = createNullProtoRecord<ProjectRegistry[string]>()
        for (const k in registry) {
            if (!Object.hasOwn(registry, k) || cached.removedKeys.has(k)) continue
            const val = registry[k]
            if (val !== undefined) fastOut[k] = val
        }
        return Object.freeze(fastOut)
    }
    const roots = [...allowedIoRoots]
    const clean = createNullProtoRecord<ProjectRegistry[string]>()
    const removedKeys = new Set<string>()
    let keptAll = true
    for (const k in registry) {
        if (!Object.hasOwn(registry, k)) continue
        if (
            k === '__proto__' ||
            k === 'constructor' ||
            k === 'prototype' ||
            isForbiddenProjectKey(k)
        ) {
            keptAll = false
            removedKeys.add(k)
            continue
        }
        const val = registry[k]
        if (val === undefined) {
            keptAll = false
            removedKeys.add(k)
            continue
        }
        const rawPath: unknown = 'path' in val ? val.path : undefined
        const entryPath = typeof rawPath === 'string' ? rawPath : ''
        if (rawPath !== undefined && typeof rawPath !== 'string') {
            keptAll = false
            removedKeys.add(k)
            continue
        }
        if (entryPath !== '' && !isValidProjectPath(entryPath, roots)) {
            keptAll = false
            removedKeys.add(k)
            continue
        }
        clean[k] = val
    }
    const frozenOut = keptAll ? undefined : Object.freeze(clean)
    WRITE_SCOPE_FILTER_CACHE.set(registry, {
        expiresAt: now + WRITE_SCOPE_FILTER_TTL_MS,
        rootsKey,
        keptAll,
        removedKeys,
        ...(isFrozenInput && frozenOut !== undefined ? { frozenOut } : {}),
    })
    return keptAll ? registry : frozenOut
}

export function activeProjectRegistry(
    registry?: Record<string, ProjectRegistryEntry>,
    suppressOrContext?: boolean | RegistryScopeContext
): Record<string, ProjectRegistryEntry> | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressOrContext?: boolean | RegistryScopeContext
): ProjectRegistry | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressOrContext: boolean | RegistryScopeContext = false
): ProjectRegistry | undefined {
    const reqCtx = getRequestContext()
    if (typeof suppressOrContext === 'object' && suppressOrContext !== null) {
        const isNet =
            isNetworkTransportRuntime(suppressOrContext.runtime) ||
            reqCtx?.networkTransport === true
        if (isNet) {
            return filterProjectRegistryEntries(registry, suppressOrContext.allowedIoRoots)
        }
        if (registry !== undefined) return registry
        return reqCtx?.hasProjectRegistry === true ? undefined : loadProjectRegistryFromConfig()
    }
    const suppress =
        suppressOrContext ||
        reqCtx?.networkTransport === true ||
        reqCtx?.hasProjectRegistry === true
    if (registry !== undefined) return registry
    return suppress ? undefined : loadProjectRegistryFromConfig()
}

function effectiveDefaultWorkspace(
    cfg: { defaultWorkspaceId?: string | undefined } | undefined,
    registry: Record<string, ProjectRegistryEntry> | undefined
): string {
    const rawDefaultWs = cfg?.defaultWorkspaceId
    const trimmedWs = rawDefaultWs?.trim()
    const target =
        rawDefaultWs !== undefined &&
        trimmedWs !== undefined &&
        trimmedWs !== '' &&
        !isForbiddenProjectKey(rawDefaultWs)
            ? trimmedWs
            : 'default'
    return registry !== undefined ? (findCanonicalRegistryKey(target, registry) ?? target) : target
}

/**
 * Return `cfg.defaultProjectNumber` only when `canonicalWs` is the effective default
 * workspace (`cfg.defaultWorkspaceId`, or `'default'` when omitted) AND the project
 * number is not claimed by a different workspace in `registry`.
 */
export function resolveOwnedDefaultProjectNumber(
    cfg: { defaultWorkspaceId?: string | undefined; defaultProjectNumber?: number | undefined } | undefined,
    canonicalWs: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): number | undefined {
    const defaultProj = cfg?.defaultProjectNumber
    if (defaultProj === undefined) return undefined
    const effectiveDefaultWs = effectiveDefaultWorkspace(cfg, registry)
    if (!sameWorkspaceScope(effectiveDefaultWs, canonicalWs, registry)) {
        return undefined
    }
    try {
        const owner = workspaceForProject(defaultProj, registry)
        return owner === undefined || sameWorkspaceScope(owner, canonicalWs, registry)
            ? defaultProj
            : undefined
    } catch {
        return undefined
    }
}
