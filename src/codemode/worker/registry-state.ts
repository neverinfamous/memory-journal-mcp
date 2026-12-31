/**
 * Lightweight active project-registry state & payload validator shared by worker and host paths
 * without pulling full normalizer/schema modules into `dist/worker-script.js`.
 */

import type { ProjectRegistryEntry } from '../../types/index.js'
import { isForbiddenProjectKey } from '../../utils/workspace-registry-match.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'

let activeProjectRegistry: Record<string, ProjectRegistryEntry> | undefined
let activeProjectRegistryBound = false
let scopedRegistryReader: (() => ActiveRegistrySnapshot | undefined) | undefined
let fallbackRegistryLoader: (() => Record<string, ProjectRegistryEntry> | undefined) | undefined

export interface ActiveRegistrySnapshot {
    registry: Record<string, ProjectRegistryEntry> | undefined
    bound: boolean
}

export function setActiveProjectRegistry(
    registry: Record<string, ProjectRegistryEntry> | undefined,
    forceBind = false
): void {
    activeProjectRegistry = registry
    activeProjectRegistryBound = forceBind || registry !== undefined
}

export function setScopedProjectRegistryReader(
    reader: (() => ActiveRegistrySnapshot | undefined) | undefined
): void {
    scopedRegistryReader = reader
}

export function captureActiveProjectRegistryState(): ActiveRegistrySnapshot {
    return { registry: activeProjectRegistry, bound: activeProjectRegistryBound }
}

export function restoreActiveProjectRegistryState(snapshot: ActiveRegistrySnapshot): void {
    activeProjectRegistry = snapshot.registry
    activeProjectRegistryBound = snapshot.bound
}

export function hasActiveProjectRegistry(): boolean {
    return scopedRegistryReader?.()?.bound === true || activeProjectRegistryBound
}

export function setFallbackProjectRegistryLoader(
    loader: (() => Record<string, ProjectRegistryEntry> | undefined) | undefined
): void {
    fallbackRegistryLoader = loader
}

// [INVARIANT] Precedence: ALS scopedRegistryReader (bound) > module-global activeProjectRegistry > fallbackRegistryLoader (omitted by getActiveProjectRegistry).
export function resolveEffectiveProjectRegistry():
    | Record<string, ProjectRegistryEntry>
    | undefined {
    const scoped = scopedRegistryReader?.()
    if (scoped?.bound === true) return scoped.registry
    return activeProjectRegistryBound ? activeProjectRegistry : fallbackRegistryLoader?.()
}

export function getActiveProjectRegistry(): Record<string, ProjectRegistryEntry> | undefined {
    const scoped = scopedRegistryReader?.()
    if (scoped?.bound === true) return scoped.registry
    return activeProjectRegistry
}

const parsedRegistryPayloadCache = new WeakMap<object, Record<string, ProjectRegistryEntry>>()

// [INVARIANT] Shallow Object.isFrozen(value) is insufficient: nested entry objects must also be frozen before WeakMap caching so mutations cannot serve stale entries.
function isRegistryValueDeeplyFrozen(value: object): boolean {
    if (!Object.isFrozen(value)) return false
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        const entry: unknown = Reflect.get(value, key)
        if (typeof entry === 'object' && entry !== null && !Object.isFrozen(entry)) {
            return false
        }
    }
    return true
}

export function readProjectRegistryPayload(
    value: unknown
): Record<string, ProjectRegistryEntry> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const cached = parsedRegistryPayloadCache.get(value)
    if (cached !== undefined) return cached
    const isFrozen = isRegistryValueDeeplyFrozen(value)
    const registry = createNullProtoRecord<ProjectRegistryEntry>()
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        const entry: unknown = Reflect.get(value, key)
        if (
            isForbiddenProjectKey(key) ||
            typeof entry !== 'object' ||
            entry === null ||
            Array.isArray(entry)
        ) {
            continue
        }
        const pathValue: unknown = Reflect.get(entry, 'path')
        const projectNumber: unknown = Reflect.get(entry, 'project_number')
        const hasPath = typeof pathValue === 'string' && pathValue.trim() !== ''
        const hasProject =
            typeof projectNumber === 'number' &&
            Number.isSafeInteger(projectNumber) &&
            projectNumber > 0
        if (!hasPath && !hasProject) continue
        const record: ProjectRegistryEntry = { path: hasPath ? pathValue : '' }
        if (hasProject) record.project_number = projectNumber
        registry[key] = record
    }
    if (isFrozen) {
        parsedRegistryPayloadCache.set(value, registry)
    }
    return registry
}
