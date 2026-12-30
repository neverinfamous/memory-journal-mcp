import type { ProjectRegistryEntry } from '../types/index.js'
import { buildAllowedRootsCacheKey } from './path-safety.js'
import { isValidProjectPath } from './project-path-guards.js'
import { createNullProtoRecord, isRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isEntryDeeplyFrozen,
    isForbiddenProjectKey,
    isRegistryDeeplyFrozen,
} from './workspace-registry-match.js'
export { PROJECT_KEY_CONTROL_CHAR_RE, isForbiddenProjectKey, isRegistryDeeplyFrozen, isValidProjectPath }
export {
    AUDIT_PROFILE_SLUG_RE,
    MAX_AUDIT_MATCHER_KEYS,
    MAX_AUDIT_MATCHER_PREFIXES,
    MAX_AUDIT_PROFILE_ITEMS,
    areAuditMatchersEqual,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
    serializeAuditMatchersCacheKey,
} from './audit-profile-guards.js'

function normalizeRegistrySlugKey(key: string): string {
    return key.trim().toLowerCase().replace(/_/g, '-')
}

/**
 * Return an existing registry key that collides case-insensitively with `candidateName`
 * (excluding `ignoreExactKey` when updating an entry in place).
 */
export function findCaseInsensitiveKeyConflict(
    registry: Record<string, { path?: string | undefined; project_number?: number | undefined } | undefined>,
    candidateName: string,
    ignoreExactKey?: string
): string | undefined {
    const lowerCandidate = candidateName.trim().toLowerCase()
    for (const key of Object.keys(registry)) {
        if (key === ignoreExactKey) continue
        if (key.trim().toLowerCase() === lowerCandidate) {
            return key
        }
    }
    return undefined
}

/**
 * Return an existing registry key that collides with `candidateName` after case-folding
 * and underscore-to-hyphen slug normalization (matching `exactRegistryKey` resolution).
 */
export function findSlugEquivalentKeyConflict(
    registry: Record<string, { path?: string | undefined; project_number?: number | undefined } | undefined>,
    candidateName: string,
    ignoreExactKey?: string
): string | undefined {
    const slugCandidate = normalizeRegistrySlugKey(candidateName)
    for (const key of Object.keys(registry)) {
        if (key === ignoreExactKey) continue
        if (normalizeRegistrySlugKey(key) === slugCandidate) {
            return key
        }
    }
    return undefined
}

/**
 * Return the key of another registered project already using `projectNumber`
 * (excluding any keys in `ignoreKeys`).
 */
export function findProjectNumberConflict(
    registry: Record<
        string,
        { path?: string | undefined; project_number?: number | undefined; id?: number | undefined } | undefined
    >,
    projectNumber: number,
    ignoreKeys: readonly string[] = []
): string | undefined {
    const ignored = new Set(ignoreKeys.map((k) => k.trim().toLowerCase()))
    for (const [key, entry] of Object.entries(registry)) {
        if (entry === undefined) continue
        if (ignored.has(key.trim().toLowerCase())) continue
        if (resolveMergedEntryNumber(entry) === projectNumber) {
            return key
        }
    }
    return undefined
}

/**
 * Return true when any entry in `registry` owns `projectNumber` via either
 * `project_number` or legacy `id` (zero extra array/Set allocations).
 */
export function hasHiddenProjectNumberConflict(
    registry: Record<string, (ProjectRegistryEntry & { id?: number }) | undefined>,
    projectNumber: number
): boolean {
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || REGISTRY_PROTO_KEYS.has(key)) continue
        const entry = registry[key]
        if (entry !== undefined && resolveMergedEntryNumber(entry) === projectNumber) {
            return true
        }
    }
    return false
}

const REGISTRY_PROTO_KEYS = PROTOTYPE_POLLUTION_KEYS

function resolveMergedEntryNumber(entry: {
    project_number?: number | undefined
    id?: number | undefined
}): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

/**
 * [INVARIANT] Merge `liveRegistry` (Layer 1/2 CLI/env + live mutations) with `diskRegistry`
 * (Layer 3 `config.json`) so higher-precedence `liveRegistry` entries win on case-folded,
 * slug-normalized (`_` → `-`), or `project_number` collisions instead of letting stale disk
 * entries overwrite live paths or create duplicate `project_number` invariants.
 */
export function mergeLiveAndDiskRegistry<T extends ProjectRegistryEntry>(
    liveRegistry: Record<string, T>,
    diskRegistry: Record<string, T>
): Record<string, T> {
    const merged = createNullProtoRecord<T>()
    const seenLowerKeys = new Set<string>()
    const seenSlugKeys = new Set<string>()
    const seenProjectNumbers = new Set<number>()

    for (const key in liveRegistry) {
        if (!Object.hasOwn(liveRegistry, key) || REGISTRY_PROTO_KEYS.has(key)) continue
        const val = liveRegistry[key]
        if (val === undefined) continue
        merged[key] = deepFreezeProjectRegistryEntry(val)
        seenLowerKeys.add(key.trim().toLowerCase())
        seenSlugKeys.add(normalizeRegistrySlugKey(key))
        const num = resolveMergedEntryNumber(val)
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    for (const key in diskRegistry) {
        if (!Object.hasOwn(diskRegistry, key) || REGISTRY_PROTO_KEYS.has(key)) continue
        const val = diskRegistry[key]
        if (val === undefined) continue
        const normKey = key.trim().toLowerCase()
        const slugKey = normalizeRegistrySlugKey(key)
        if (seenLowerKeys.has(normKey) || seenSlugKeys.has(slugKey)) continue
        const num = resolveMergedEntryNumber(val)
        if (num !== undefined && seenProjectNumbers.has(num)) continue
        merged[key] = deepFreezeProjectRegistryEntry(val)
        seenLowerKeys.add(normKey)
        seenSlugKeys.add(slugKey)
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    return Object.freeze(merged)
}

/** Assert raw parsed PROJECT_REGISTRY and nested audit_matchers contain no forbidden keys before Zod strips own __proto__. */
export function assertNoForbiddenRawRegistryKeys(safeParsed: unknown): void {
    if (safeParsed === null || typeof safeParsed !== 'object' || Array.isArray(safeParsed)) return
    for (const rawKey of Object.keys(safeParsed)) {
        if (isForbiddenProjectKey(rawKey)) {
            throw new Error(`Invalid project registry key: '${rawKey}'`)
        }
        const rawEntry: unknown = Reflect.get(safeParsed, rawKey)
        if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
        if (!Object.hasOwn(rawEntry, 'audit_matchers')) continue
        const rawMatchers: unknown = Reflect.get(rawEntry, 'audit_matchers')
        if (rawMatchers === null || typeof rawMatchers !== 'object' || Array.isArray(rawMatchers)) continue
        for (const matcherKey of Object.keys(rawMatchers)) {
            if (isForbiddenProjectKey(matcherKey)) {
                throw new Error(`Invalid audit_matchers key: '${matcherKey}'`)
            }
        }
    }
}

const NETWORK_REGISTRY_FILTER_TTL_MS = 1000
const networkRegistryFilterCache = new WeakMap<
    object,
    {
        cachedAt: number
        expiresAt: number
        rootsKey: string
        keptAll: boolean
        frozenOut?: Record<string, ProjectRegistryEntry>
    }
>()

function freezeMatchersRecord(val: Record<string, unknown>): Record<string, unknown> {
    const mClone = createNullProtoRecord()
    for (const mk in val) {
        if (Object.hasOwn(val, mk) && !REGISTRY_PROTO_KEYS.has(mk)) {
            mClone[mk] = Array.isArray(val[mk]) ? Object.freeze(val[mk].slice()) : val[mk]
        }
    }
    return Object.freeze(mClone)
}

/** Deep-freeze a `ProjectRegistryEntry` (including `audit_profile` and `audit_matchers`) without mutating callers. */
export function deepFreezeProjectRegistryEntry<T extends object>(entry: T): T {
    if (isEntryDeeplyFrozen(entry)) return entry
    const auditProfile: unknown = 'audit_profile' in entry ? entry.audit_profile : undefined
    const auditMatchers: unknown = 'audit_matchers' in entry ? entry.audit_matchers : undefined
    return Object.freeze({
        ...entry,
        ...(Array.isArray(auditProfile) ? { audit_profile: Object.freeze(auditProfile.slice()) } : {}),
        ...(isRecord(auditMatchers) ? { audit_matchers: freezeMatchersRecord(auditMatchers) } : {}),
    })
}

/** Deep-freeze a `projectRegistry` record and all nested entry objects into a frozen null-prototype copy if needed. */
export function deepFreezeProjectRegistry<T extends object>(
    registry: Record<string, T>
): Record<string, T> {
    if (isRegistryDeeplyFrozen(registry)) return registry
    const out = createNullProtoRecord<T>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key)) continue
        const val = registry[key]
        if (val !== undefined) out[key] = deepFreezeProjectRegistryEntry(val)
    }
    return Object.freeze(out)
}

/** Compute a null-prototype frozen copy of `registry` excluding invalid keys/paths outside `allowedIoRoots`. */
export function computeFilteredRegistryEntries<T extends object>(
    registry: Record<string, T>,
    allowedIoRoots: readonly string[]
): { keptAll: boolean; frozenOut?: Record<string, T> } {
    const roots = [...allowedIoRoots]
    const out = createNullProtoRecord<T>()
    let keptAll = true
    for (const key in registry) {
        if (!Object.hasOwn(registry, key)) continue
        if (REGISTRY_PROTO_KEYS.has(key) || isForbiddenProjectKey(key)) {
            keptAll = false
            continue
        }
        const val = registry[key]
        if (val === undefined) {
            keptAll = false
            continue
        }
        const rawPath: unknown = 'path' in val ? val.path : undefined
        if (rawPath !== undefined && typeof rawPath !== 'string') {
            keptAll = false
            continue
        }
        const entryPath = typeof rawPath === 'string' ? rawPath : ''
        if (entryPath !== '' && !isValidProjectPath(entryPath, roots)) {
            keptAll = false
            continue
        }
        out[key] = deepFreezeProjectRegistryEntry(val)
    }
    const frozenOut = keptAll ? undefined : Object.freeze(out)
    return frozenOut !== undefined ? { keptAll, frozenOut } : { keptAll }
}

/** Filter `projectRegistry` entries against `allowedIoRoots` whenever `networkTransport === true` and `allowedIoRoots` is configured. */
export function filterRegistryForNetworkTransport(
    registry: Record<string, ProjectRegistryEntry> | undefined,
    networkTransport: boolean | undefined,
    allowedIoRoots: readonly string[] | undefined
): Record<string, ProjectRegistryEntry> | undefined {
    if (registry === undefined || networkTransport !== true || allowedIoRoots === undefined) {
        return registry
    }
    const rootsKey = buildAllowedRootsCacheKey(allowedIoRoots)
    const now = Date.now()
    // [INVARIANT] Only deeply frozen registries are cached so mutable entry edits cannot bypass allowedIoRoots filtering.
    const isFrozenInput = isRegistryDeeplyFrozen(registry)
    if (isFrozenInput) {
        const cached = networkRegistryFilterCache.get(registry)
        if (cached?.rootsKey === rootsKey && now >= cached.cachedAt && now < cached.expiresAt) {
            if (cached.keptAll) {
                return registry
            }
            if (cached.frozenOut !== undefined) {
                return cached.frozenOut
            }
        }
    }
    const { keptAll, frozenOut } = computeFilteredRegistryEntries(registry, allowedIoRoots)
    if (isFrozenInput) {
        networkRegistryFilterCache.set(registry, {
            cachedAt: now,
            expiresAt: now + NETWORK_REGISTRY_FILTER_TTL_MS,
            rootsKey,
            keptAll,
            ...(frozenOut !== undefined ? { frozenOut } : {}),
        })
    }
    return keptAll ? registry : frozenOut
}

export interface RemovedNetworkScopeIndex {
    readonly survivingSlugKeys: ReadonlySet<string>
    readonly survivingProjectNumbers: ReadonlySet<number>
    readonly removedSlugKeys: ReadonlySet<string>
    readonly removedProjectNumbers: ReadonlySet<number>
}

/**
 * Build a reusable index of surviving vs removed slug-normalized keys and project numbers
 * after `filterRegistryForNetworkTransport` removes out-of-sandbox entries.
 */
export function buildRemovedNetworkScopeIndex(
    unfilteredRegistry: Record<string, ProjectRegistryEntry>,
    filteredRegistry: Record<string, ProjectRegistryEntry> | undefined
): RemovedNetworkScopeIndex {
    const survivingSlugKeys = new Set(
        Object.keys(filteredRegistry ?? {}).map((k) => normalizeRegistrySlugKey(k))
    )
    const survivingProjectNumbers = new Set<number>()
    for (const entry of Object.values(filteredRegistry ?? {})) {
        if (entry === undefined) continue
        const num = resolveMergedEntryNumber(entry)
        if (num !== undefined) survivingProjectNumbers.add(num)
    }
    const removedSlugKeys = new Set<string>()
    const removedProjectNumbers = new Set<number>()
    for (const [key, entry] of Object.entries(unfilteredRegistry)) {
        if (entry === undefined || REGISTRY_PROTO_KEYS.has(key)) continue
        const slug = normalizeRegistrySlugKey(key)
        if (survivingSlugKeys.has(slug)) continue
        removedSlugKeys.add(slug)
        const num = resolveMergedEntryNumber(entry)
        if (num !== undefined && !survivingProjectNumbers.has(num)) {
            removedProjectNumbers.add(num)
        }
    }
    return {
        survivingSlugKeys,
        survivingProjectNumbers,
        removedSlugKeys,
        removedProjectNumbers,
    }
}

/**
 * Strip `defaultWorkspaceId` / `defaultProjectNumber` using a precomputed `RemovedNetworkScopeIndex`.
 */
export function applyRemovedNetworkScopeIndex(
    index: RemovedNetworkScopeIndex | undefined,
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined
): { defaultWorkspaceId: string | undefined; defaultProjectNumber: number | undefined } {
    if (index === undefined) {
        return { defaultWorkspaceId, defaultProjectNumber }
    }
    const wsRemoved =
        defaultWorkspaceId !== undefined &&
        index.removedSlugKeys.has(normalizeRegistrySlugKey(defaultWorkspaceId))
    const projRemoved =
        defaultProjectNumber !== undefined && index.removedProjectNumbers.has(defaultProjectNumber)
    const clearWs =
        wsRemoved ||
        (projRemoved &&
            defaultWorkspaceId !== undefined &&
            !index.survivingSlugKeys.has(normalizeRegistrySlugKey(defaultWorkspaceId)))
    const clearProj =
        projRemoved ||
        (wsRemoved &&
            defaultProjectNumber !== undefined &&
            !index.survivingProjectNumbers.has(defaultProjectNumber))
    return {
        defaultWorkspaceId: clearWs ? undefined : defaultWorkspaceId,
        defaultProjectNumber: clearProj ? undefined : defaultProjectNumber,
    }
}

/**
 * Strip `defaultWorkspaceId` / `defaultProjectNumber` when they matched a `projectRegistry`
 * entry that was removed by `filterRegistryForNetworkTransport` on HTTP/network transport.
 */
export function stripRemovedNetworkDefaultScope(
    unfilteredRegistry: Record<string, ProjectRegistryEntry> | undefined,
    filteredRegistry: Record<string, ProjectRegistryEntry> | undefined,
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined
): { defaultWorkspaceId: string | undefined; defaultProjectNumber: number | undefined } {
    if (unfilteredRegistry === undefined) {
        return { defaultWorkspaceId, defaultProjectNumber }
    }
    return applyRemovedNetworkScopeIndex(
        buildRemovedNetworkScopeIndex(unfilteredRegistry, filteredRegistry),
        defaultWorkspaceId,
        defaultProjectNumber
    )
}
