import type { ProjectRegistryEntry, ToolHandlerConfig } from '../types/index.js'
import { logger } from './logger.js'
import {
    readCachedConfigObject,
    resolveRegistryConfigPath,
} from './registry-config-file.js'
import { getRequestContext } from './request-context.js'
import {
    deepFreezeProjectRegistry,
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    isValidProjectPath,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from './project-registry-guards.js'
import { createNullProtoRecord, isRecord } from './type-guards.js'
import {
    PROJECT_KEYWORD_ALIASES,
    findCanonicalRegistryKey,
    isRegistryDeeplyFrozen,
    matchRegistryByTagsOrContent,
    findWorkspaceByProjectNumber,
    cwdMatchesRegistryPath,
    findBestMatchingPathEntry,
    type ResolutionInput,
    type ResolvedContext,
    type RegistryEntry,
} from './workspace-registry-match.js'

export {
    PROJECT_KEYWORD_ALIASES,
    findCanonicalRegistryKey,
    matchRegistryByTagsOrContent,
    findWorkspaceByProjectNumber,
    cwdMatchesRegistryPath,
    type ResolutionInput,
    type ResolvedContext,
    type RegistryEntry,
}

function isTestRunner(): boolean {
    return process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true'
}

function getConfigPath(): string {
    return resolveRegistryConfigPath()
}

function isValidLoadedRegistryEntry(
    key: string,
    val: unknown
): val is ProjectRegistryEntry {
    if (isForbiddenProjectKey(key)) {
        return false
    }
    if (!isRecord(val)) return false
    if (val['path'] !== undefined) {
        if (typeof val['path'] !== 'string') return false
        if (val['path'] !== '' && !isValidProjectPath(val['path'])) return false
    }
    if (
        val['project_number'] !== undefined &&
        (typeof val['project_number'] !== 'number' ||
            !Number.isSafeInteger(val['project_number']) ||
            val['project_number'] <= 0)
    ) {
        return false
    }
    if (
        val['id'] !== undefined &&
        (typeof val['id'] !== 'number' || !Number.isSafeInteger(val['id']) || val['id'] <= 0)
    ) {
        return false
    }
    if (
        val['audit_profile'] !== undefined &&
        parseAuditProfileArray(val['audit_profile']) === undefined
    ) {
        return false
    }
    if (
        val['audit_matchers'] !== undefined &&
        parseAuditMatchersRecord(val['audit_matchers']) === undefined
    ) {
        return false
    }
    return true
}

const SANITIZED_REGISTRY_CACHE_TTL_MS = 1_000
const SANITIZED_REGISTRY_CACHE = new WeakMap<
    object,
    { cachedAt: number; expiresAt: number; registry: Record<string, ProjectRegistryEntry> }
>()

function sanitizeLoadedProjectRegistry(
    raw: unknown
): Record<string, ProjectRegistryEntry> | undefined {
    if (!isRecord(raw)) {
        return undefined
    }
    // [INVARIANT] Entries enter SANITIZED_REGISTRY_CACHE only after isRegistryDeeplyFrozen(raw)
    // succeeds, and Object.freeze is irreversible, so a WeakMap hit skips the recursive freeze walk.
    const cached = SANITIZED_REGISTRY_CACHE.get(raw)
    let cacheNow = 0
    let isFrozen = cached !== undefined
    if (cached !== undefined) {
        cacheNow = Date.now()
        if (cacheNow >= cached.cachedAt && cacheNow < cached.expiresAt) {
            return cached.registry
        }
    } else {
        isFrozen = isRegistryDeeplyFrozen(raw)
        if (isFrozen) {
            cacheNow = Date.now()
        }
    }
    const clean = createNullProtoRecord<ProjectRegistryEntry>()
    const seenLowerKeys = new Set<string>()
    const seenSlugKeys = new Set<string>()
    const seenProjectNumbers = new Set<number>()
    for (const [k, v] of Object.entries(raw)) {
        const lowerKey = k.trim().toLowerCase()
        const slugKey = lowerKey.replace(/_/g, '-')
        if (lowerKey === '' || seenLowerKeys.has(lowerKey) || seenSlugKeys.has(slugKey)) continue
        if (isValidLoadedRegistryEntry(k, v)) {
            const rawRec = isRecord(v) ? v : undefined
            const legacyId = rawRec !== undefined && typeof rawRec['id'] === 'number' ? rawRec['id'] : undefined
            const entryNum = typeof v.project_number === 'number' ? v.project_number : legacyId
            if (entryNum !== undefined && seenProjectNumbers.has(entryNum)) continue
            const normalizedProfile =
                v.audit_profile !== undefined ? parseAuditProfileArray(v.audit_profile) : undefined
            const normalizedMatchers =
                v.audit_matchers !== undefined ? parseAuditMatchersRecord(v.audit_matchers) : undefined
            const promoteLegacyId = v.project_number === undefined && legacyId !== undefined
            clean[k] =
                promoteLegacyId || normalizedProfile !== undefined || normalizedMatchers !== undefined
                    ? {
                          ...v,
                          ...(promoteLegacyId ? { project_number: legacyId } : {}),
                          ...(normalizedProfile !== undefined ? { audit_profile: normalizedProfile } : {}),
                          ...(normalizedMatchers !== undefined ? { audit_matchers: normalizedMatchers } : {}),
                      }
                    : v
            seenLowerKeys.add(lowerKey)
            seenSlugKeys.add(slugKey)
            if (entryNum !== undefined) seenProjectNumbers.add(entryNum)
        }
    }
    const frozen = deepFreezeProjectRegistry(clean)
    if (isFrozen) {
        SANITIZED_REGISTRY_CACHE.set(raw, {
            cachedAt: cacheNow,
            expiresAt: cacheNow + SANITIZED_REGISTRY_CACHE_TTL_MS,
            registry: frozen,
        })
    }
    return frozen
}

// [BOUNDARY] Skips ambient host config reads under test runners and `RequestContext.networkTransport === true`; `sanitizeLoadedProjectRegistry` WeakMap-caches only deeply frozen inputs with a 1,000 ms TTL and backwards-clock-skew guard.
export function loadProjectRegistryFromConfig(): Record<string, ProjectRegistryEntry> | undefined {
    if (isTestRunner() || getRequestContext()?.networkTransport === true) {
        return undefined
    }
    try {
        const config = readCachedConfigObject(getConfigPath())
        return sanitizeLoadedProjectRegistry(config?.['projectRegistry'])
    } catch (error) {
        logger.debug('Failed to load project registry from config', {
            module: 'workspace-resolver',
            error: error instanceof Error ? error.message : String(error),
        })
        return undefined
    }
}

/**
 * Resolve a project number from the registry entry whose path contains `cwd`.
 * Pass `registryOverride` to resolve against an explicit registry; without it the global
 * config file is read, and that read is skipped under test runners and when `networkTransport` is active.
 */
export function resolveProjectNumberFromPath(
    cwd: string,
    registryOverride?: Record<string, RegistryEntry>
): number | undefined {
    if (
        registryOverride === undefined &&
        (isTestRunner() || getRequestContext()?.networkTransport === true)
    ) {
        return undefined
    }
    try {
        let projectRegistry = registryOverride
        if (projectRegistry === undefined) {
            const config = readCachedConfigObject(getConfigPath())
            projectRegistry = sanitizeLoadedProjectRegistry(config?.['projectRegistry'])
        }
        if (projectRegistry === undefined || projectRegistry === null) return undefined
        return findBestMatchingPathEntry(cwd, projectRegistry)?.projectNumber
    } catch (err) {
        logger.warning(
            `Project auto-resolution from path failed: ${err instanceof Error ? err.message : String(err)}`,
            { module: 'WorkspaceResolver' }
        )
        return undefined
    }
}

/**
 * Resolve workspaceId and projectNumber from a file or directory path by matching
 * against the most specific (longest) registered project path.
 */
export function resolveWorkspaceFromFilePath(
    targetPath: string,
    config?: ToolHandlerConfig
): ResolvedContext | undefined {
    if (targetPath.trim() === '') return undefined
    const isNetwork =
        config?.runtime?.networkTransport === true ||
        getRequestContext()?.networkTransport === true
    const rawScope = config?.runtime?.dbScopeConfig
    const rawRoots = isRecord(rawScope) ? rawScope['allowedIoRoots'] : undefined
    const allowedIoRoots =
        config?.allowedIoRoots ??
        (Array.isArray(rawRoots) && rawRoots.every((r): r is string => typeof r === 'string')
            ? rawRoots
            : undefined)
    const registry = isNetwork
        ? filterRegistryForNetworkTransport(config?.projectRegistry, true, allowedIoRoots ?? [])
        : (config?.projectRegistry ?? loadProjectRegistryFromConfig())
    return registry !== undefined ? findBestMatchingPathEntry(targetPath, registry) : undefined
}
