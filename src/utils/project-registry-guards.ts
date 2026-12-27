import fs from 'node:fs'
import path from 'node:path'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from './path-safety.js'
import { assertSafeDirectoryPath } from './security-utils.js'
import { createNullProtoRecord, getErrnoCode, isRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
} from './workspace-registry-match.js'
export { PROJECT_KEY_CONTROL_CHAR_RE, isForbiddenProjectKey }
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

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e|00)/i

const SYSTEM_DIR_EXACT = new Set([
    '/usr',
    '/bin',
    '/sbin',
    '/var/run',
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/windows',
    'c:/windows',
])

const SYSTEM_DIR_PREFIXES = [
    '/bin/',
    '/sbin/',
    '/var/run/',
    '/etc/',
    '/proc/',
    '/sys/',
    '/dev/',
    '/windows/',
    'c:/windows/',
]

function selectPathModule(rawPath: string): typeof path {
    return WIN_DRIVE_PATH_RE.test(rawPath) ? path.win32 : path
}

function trimTrailingPathSeparators(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 47 && ch !== 92) break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function trimTrailingSlashes(value: string): string {
    let end = value.length
    while (end > 0 && value.charCodeAt(end - 1) === 47) {
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function trimTrailingDotsAndWhitespace(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charAt(end - 1)
        if (ch !== '.' && ch.trim() !== '') break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function isSystemOrRootDirectory(
    rawInput: string,
    resolvedPath: string,
    pathMod: typeof path
): boolean {
    const parsedRoot = trimTrailingPathSeparators(pathMod.parse(resolvedPath).root).toLowerCase()
    const resolvedFolded = trimTrailingPathSeparators(resolvedPath).toLowerCase()
    if (resolvedFolded === '' || resolvedFolded === parsedRoot) {
        return true
    }

    const forwardResolved = trimTrailingSlashes(resolvedPath.replace(/\\/g, '/')).toLowerCase()
    const forwardRaw = trimTrailingSlashes(path.posix.normalize(rawInput.replace(/\\/g, '/'))).toLowerCase()
    const driveStripped = forwardResolved.replace(/^[a-z]:/, '')

    for (const candidate of [forwardResolved, forwardRaw, driveStripped]) {
        const trimmedSegs = candidate
            .split('/')
            .map((s, i) => (i === 0 && /^[a-z]:$/.test(s) ? s : trimTrailingDotsAndWhitespace(s)))
            .join('/')
        for (const variant of trimmedSegs !== candidate ? [candidate, trimmedSegs] : [candidate]) {
            if (variant === '' || SYSTEM_DIR_EXACT.has(variant)) {
                return true
            }
            if (SYSTEM_DIR_PREFIXES.some((prefix) => variant.startsWith(prefix))) {
                return true
            }
        }
    }
    return false
}

function hasUnsafeExistingAncestor(
    resolvedPath: string,
    pathMod: typeof path
): boolean {
    let current = resolvedPath
    let checkedDeepestExisting = false
    while (true) {
        try {
            const stat = fs.lstatSync(current)
            if (stat.isSymbolicLink()) return true
            if (!checkedDeepestExisting) {
                checkedDeepestExisting = true
                if (!stat.isDirectory()) return true
            }
        } catch (err: unknown) {
            if (getErrnoCode(err) !== 'ENOENT') {
                return true
            }
        }
        const parent = pathMod.dirname(current)
        if (parent === current) {
            return false
        }
        current = parent
    }
}

/**
 * Validate a project directory path: rejects relative paths, UNC shares, traversal segments,
 * filesystem roots, OS system directories, symlinks/non-directory ancestors, and `allowedRoots` escapes.
 */
export function isValidProjectPath(p: string, allowedRoots?: string[]): boolean {
    if (p === '' || PROJECT_KEY_CONTROL_CHAR_RE.test(p) || /^[\\/]{2}/.test(p.trimStart())) {
        return false
    }
    if (
        ENCODED_TRAVERSAL_RE.test(p) ||
        hasUnsafeAdsColon(p) ||
        hasWinReservedDeviceSegment(p) ||
        hasTrailingDotOrSpaceSegment(p)
    ) {
        return false
    }
    const pathMod = selectPathModule(p)
    const slashSplit = p.replace(/\\/g, '/').split('/')
    const normalizedSplit = pathMod.normalize(p).split(pathMod.sep)
    if (slashSplit.includes('..') || normalizedSplit.includes('..')) {
        return false
    }
    if (!pathMod.isAbsolute(p)) {
        return false
    }

    const resolved = pathMod.resolve(p)
    if (isSystemOrRootDirectory(p, resolved, pathMod) || hasUnsafeExistingAncestor(resolved, pathMod)) {
        return false
    }

    let decoded: string
    try {
        decoded = decodeURIComponent(p)
    } catch {
        return false
    }
    if (decoded !== p) {
        if (
            PROJECT_KEY_CONTROL_CHAR_RE.test(decoded) ||
            /^[\\/]{2}/.test(decoded.trimStart()) ||
            hasUnsafeAdsColon(decoded) ||
            hasWinReservedDeviceSegment(decoded) ||
            hasTrailingDotOrSpaceSegment(decoded) ||
            decoded.replace(/\\/g, '/').split('/').includes('..')
        ) {
            return false
        }
        const decodedPathMod = selectPathModule(decoded)
        if (decodedPathMod.normalize(decoded).split(decodedPathMod.sep).includes('..')) {
            return false
        }
        const decodedResolved = decodedPathMod.resolve(decoded)
        if (
            isSystemOrRootDirectory(decoded, decodedResolved, decodedPathMod) ||
            hasUnsafeExistingAncestor(decodedResolved, decodedPathMod)
        ) {
            return false
        }
    }

    if (allowedRoots !== undefined) {
        try {
            assertSafeDirectoryPath(p, allowedRoots)
        } catch {
            return false
        }
    }
    return true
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
 * Return the key of another registered project already using `projectNumber`
 * (excluding any keys in `ignoreKeys`).
 */
export function findProjectNumberConflict(
    registry: Record<string, { path?: string | undefined; project_number?: number | undefined } | undefined>,
    projectNumber: number,
    ignoreKeys: readonly string[] = []
): string | undefined {
    const ignored = new Set(ignoreKeys.map((k) => k.trim().toLowerCase()))
    for (const [key, entry] of Object.entries(registry)) {
        if (entry === undefined) continue
        if (ignored.has(key.trim().toLowerCase())) continue
        if (entry.project_number === projectNumber) {
            return key
        }
    }
    return undefined
}

const REGISTRY_PROTO_KEYS = PROTOTYPE_POLLUTION_KEYS

function resolveMergedEntryNumber(entry: ProjectRegistryEntry & { id?: number }): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

/**
 * [INVARIANT] Merge `liveRegistry` (Layer 1/2 CLI/env + live mutations) with `diskRegistry`
 * (Layer 3 `config.json`) so higher-precedence `liveRegistry` entries win on case-folded key
 * or `project_number` collisions instead of letting stale disk entries overwrite live paths or
 * create duplicate `project_number` invariants.
 */
export function mergeLiveAndDiskRegistry<T extends ProjectRegistryEntry>(
    liveRegistry: Record<string, T>,
    diskRegistry: Record<string, T>
): Record<string, T> {
    const merged = createNullProtoRecord<T>()
    const seenLowerKeys = new Set<string>()
    const seenProjectNumbers = new Set<number>()

    for (const key in liveRegistry) {
        if (!Object.hasOwn(liveRegistry, key) || REGISTRY_PROTO_KEYS.has(key)) continue
        const val = liveRegistry[key]
        if (val === undefined) continue
        merged[key] = val
        seenLowerKeys.add(key.trim().toLowerCase())
        const num = resolveMergedEntryNumber(val)
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    for (const key in diskRegistry) {
        if (!Object.hasOwn(diskRegistry, key) || REGISTRY_PROTO_KEYS.has(key)) continue
        const val = diskRegistry[key]
        if (val === undefined) continue
        const normKey = key.trim().toLowerCase()
        if (seenLowerKeys.has(normKey)) continue
        const num = resolveMergedEntryNumber(val)
        if (num !== undefined && seenProjectNumbers.has(num)) continue
        merged[key] = val
        seenLowerKeys.add(normKey)
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    return merged
}

const NETWORK_REGISTRY_FILTER_TTL_MS = 1000
const networkRegistryFilterCache = new WeakMap<
    object,
    {
        expiresAt: number
        rootsKey: string
        keptAll: boolean
        frozenOut?: Record<string, ProjectRegistryEntry>
    }
>()

const deeplyFrozenRegistries = new WeakSet()

function isEntryDeeplyFrozen(entry: unknown): boolean {
    if (!isRecord(entry)) return true
    if (!Object.isFrozen(entry)) return false
    const profile = entry['audit_profile']
    if (Array.isArray(profile) && !Object.isFrozen(profile)) return false
    const matchers = entry['audit_matchers']
    if (!isRecord(matchers)) return true
    if (!Object.isFrozen(matchers)) return false
    for (const mk in matchers) {
        if (Object.hasOwn(matchers, mk) && Array.isArray(matchers[mk]) && !Object.isFrozen(matchers[mk])) return false
    }
    return true
}

function freezeMatchersRecord(val: Record<string, unknown>): Record<string, unknown> {
    const mClone = createNullProtoRecord()
    for (const mk in val) {
        if (Object.hasOwn(val, mk)) mClone[mk] = Array.isArray(val[mk]) ? Object.freeze(val[mk].slice()) : val[mk]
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

/** True only when `registry` and every own `ProjectRegistryEntry` (plus nested audit arrays/maps) are frozen. */
export function isRegistryDeeplyFrozen(registry: Record<string, unknown>): boolean {
    if (deeplyFrozenRegistries.has(registry)) return true
    if (!Object.isFrozen(registry)) return false
    for (const key in registry) {
        if (Object.hasOwn(registry, key) && !isEntryDeeplyFrozen(registry[key])) return false
    }
    deeplyFrozenRegistries.add(registry)
    return true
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
    const rootsKey = allowedIoRoots.join('\0')
    const now = Date.now()
    // [INVARIANT] Only deeply frozen registries are cached so mutable entry edits cannot bypass allowedIoRoots filtering.
    const isFrozenInput = isRegistryDeeplyFrozen(registry)
    if (isFrozenInput) {
        const cached = networkRegistryFilterCache.get(registry)
        if (cached?.rootsKey === rootsKey && now < cached.expiresAt) {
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
            expiresAt: now + NETWORK_REGISTRY_FILTER_TTL_MS,
            rootsKey,
            keptAll,
            ...(frozenOut !== undefined ? { frozenOut } : {}),
        })
    }
    return keptAll ? registry : frozenOut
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
    const survivingLowerKeys = new Set(
        Object.keys(filteredRegistry ?? {}).map((k) => k.trim().toLowerCase())
    )
    const survivingProjectNumbers = new Set<number>()
    for (const entry of Object.values(filteredRegistry ?? {})) {
        const num = resolveMergedEntryNumber(entry)
        if (num !== undefined) survivingProjectNumbers.add(num)
    }
    const removedLowerKeys = new Set<string>()
    const removedProjectNumbers = new Set<number>()
    for (const [key, entry] of Object.entries(unfilteredRegistry)) {
        if (REGISTRY_PROTO_KEYS.has(key)) continue
        const lower = key.trim().toLowerCase()
        if (survivingLowerKeys.has(lower)) continue
        removedLowerKeys.add(lower)
        const num = resolveMergedEntryNumber(entry)
        if (num !== undefined && !survivingProjectNumbers.has(num)) {
            removedProjectNumbers.add(num)
        }
    }
    const wsRemoved =
        defaultWorkspaceId !== undefined &&
        removedLowerKeys.has(defaultWorkspaceId.trim().toLowerCase())
    const projRemoved =
        defaultProjectNumber !== undefined && removedProjectNumbers.has(defaultProjectNumber)
    const clearWs =
        wsRemoved ||
        (projRemoved &&
            defaultWorkspaceId !== undefined &&
            !survivingLowerKeys.has(defaultWorkspaceId.trim().toLowerCase()))
    const clearProj =
        projRemoved ||
        (wsRemoved &&
            defaultProjectNumber !== undefined &&
            !survivingProjectNumbers.has(defaultProjectNumber))
    return {
        defaultWorkspaceId: clearWs ? undefined : defaultWorkspaceId,
        defaultProjectNumber: clearProj ? undefined : defaultProjectNumber,
    }
}
