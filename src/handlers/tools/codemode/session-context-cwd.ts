/**
 * Cached CWD-to-registry project-number resolution for Code Mode session context.
 * [INVARIANT] Gates `SORTED_REGISTRY_ENTRIES_CACHE` behind `isRegistryDeeplyFrozen` and sorts entries by descending path length (longest-prefix match).
 */

import type { ToolContext } from '../../../types/index.js'
import { cwdMatchesRegistryPath, findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import { isRegistryDeeplyFrozen } from '../../../utils/workspace-registry-match.js'

type ProjectRegistry = NonNullable<ToolContext['config']>['projectRegistry']

export function lookupRegistryEntry(
    registry: ProjectRegistry,
    key: string
): { path?: string | undefined; project_number?: number | undefined } | undefined {
    if (!registry) return undefined
    const direct = Object.hasOwn(registry, key) ? registry[key] : undefined
    if (direct !== undefined) return direct
    const canonical = findCanonicalRegistryKey(key, registry)
    if (canonical !== undefined && Object.hasOwn(registry, canonical)) return registry[canonical]
    if (/[/\\]/.test(key)) {
        const repoName = key.split(/[/\\]/).filter(Boolean).pop()
        if (repoName !== undefined && repoName !== '') {
            if (Object.hasOwn(registry, repoName)) return registry[repoName]
            const repoCanonical = findCanonicalRegistryKey(repoName, registry)
            if (repoCanonical !== undefined && Object.hasOwn(registry, repoCanonical)) {
                return registry[repoCanonical]
            }
        }
    }
    return undefined
}

interface SortedRegistryEntry {
    path: string
    project_number: number
    normalizedLen: number
}

const SORTED_REGISTRY_ENTRIES_CACHE = new WeakMap<
    NonNullable<ProjectRegistry>,
    readonly SortedRegistryEntry[]
>()

function getSortedRegistryEntries(
    effectiveRegistry: NonNullable<ProjectRegistry>
): readonly SortedRegistryEntry[] {
    const deeplyFrozen = isRegistryDeeplyFrozen(effectiveRegistry)
    if (deeplyFrozen) {
        const cached = SORTED_REGISTRY_ENTRIES_CACHE.get(effectiveRegistry)
        if (cached !== undefined) return cached
    }
    const entries: SortedRegistryEntry[] = []
    for (const entry of Object.values(effectiveRegistry)) {
        if (
            entry.path !== undefined &&
            entry.path !== '' &&
            entry.project_number !== undefined
        ) {
            entries.push({
                path: entry.path,
                project_number: entry.project_number,
                normalizedLen: entry.path.replace(/\\/g, '/').replace(/\/+$/, '').length,
            })
        }
    }
    entries.sort((a, b) => b.normalizedLen - a.normalizedLen)
    if (deeplyFrozen) {
        SORTED_REGISTRY_ENTRIES_CACHE.set(effectiveRegistry, entries)
    }
    return entries
}

// [BOUNDARY] Callers must suppress under effective network transport (`isEffectiveNetworkTransport`) before calling `process.cwd()`.
export function resolveCwdRegistryProjectNumber(
    effectiveRegistry: ProjectRegistry
): number | undefined {
    if (effectiveRegistry === undefined) return undefined
    const cwd = process.cwd()
    for (const entry of getSortedRegistryEntries(effectiveRegistry)) {
        if (cwdMatchesRegistryPath(entry.path, cwd)) {
            return entry.project_number
        }
    }
    return undefined
}
