/**
 * [INTENT] Precedence-preserving `projectRegistry` merge, case-insensitive key omission,
 * pre-persist scope validation, and non-admin network-transport path redaction helpers.
 */

import { getAuthContext } from '../../../auth/auth-context.js'
import { hasScope, SCOPES } from '../../../auth/scopes.js'
import { getGrantedAuthScopes } from '../../../auth/validation.js'
import type { ProjectRegistryEntry, ToolContext } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import {
    findCaseInsensitiveKeyConflict,
    findProjectNumberConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
} from '../../../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import { createNullProtoRecord } from '../../../utils/type-guards.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import {
    clearActiveSessionProject,
    getActiveSessionProject,
    setActiveSessionProject,
} from '../../../utils/workspace-resolver-session.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import {
    applyDefaultsChange,
    projectConflictError,
    projectInvalidPathError,
    projectNotFoundError,
    projectValidationError,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-read-tools.js'
import type { UpdateProjectSchemaMcp } from './schemas.js'

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function resolveEntryNumber(entry: ProjectRegistryEntry & { id?: number }): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

/** Omit entries matching any key in `keysToRemove` (case-insensitively) or any defined `project_number` in `numbersToRemove`. */
export function omitRegistryEntries<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    keysToRemove: readonly string[],
    numbersToRemove: readonly (number | undefined)[] = []
): Record<string, T> {
    const lowerKeys = new Set(keysToRemove.map((k) => k.trim().toLowerCase()))
    const numberSet = new Set(
        numbersToRemove.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n))
    )
    const next = createNullProtoRecord<T>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTO_KEYS.has(key)) continue
        if (lowerKeys.has(key.trim().toLowerCase())) continue
        const val = registry[key]
        if (val === undefined) continue
        const entryNum = resolveEntryNumber(val)
        if (entryNum !== undefined && numberSet.has(entryNum)) continue
        next[key] = val
    }
    return next
}

/** Case-insensitively omit `keyToRemove` from a `projectRegistry` map. */
export function omitRegistryKey<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    keyToRemove: string
): Record<string, T> {
    return omitRegistryEntries(registry, [keyToRemove])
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
        if (!Object.hasOwn(liveRegistry, key) || PROTO_KEYS.has(key)) continue
        const val = liveRegistry[key]
        if (val === undefined) continue
        merged[key] = val
        seenLowerKeys.add(key.toLowerCase())
        const num = resolveEntryNumber(val)
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    for (const key in diskRegistry) {
        if (!Object.hasOwn(diskRegistry, key) || PROTO_KEYS.has(key)) continue
        const val = diskRegistry[key]
        if (val === undefined) continue
        if (seenLowerKeys.has(key.toLowerCase())) continue
        const num = resolveEntryNumber(val)
        if (num !== undefined && seenProjectNumbers.has(num)) continue
        merged[key] = val
        seenLowerKeys.add(key.toLowerCase())
        if (num !== undefined) seenProjectNumbers.add(num)
    }

    return merged
}

/** Validate `pairStoredScope` before writing `config.json` so invalid pairings never desync disk vs memory. */
export function assertValidProjectedScope(
    context: ToolContext | undefined,
    effectiveRegistry: Record<string, ProjectRegistryEntry>,
    change: RegistryKeyChange | undefined
): void {
    const activeReg = activeProjectRegistry(effectiveRegistry)
    const manager = context?.config?.runtime?.configManager
    if (manager instanceof ConfigManager) {
        const bc = { ...manager.getConfig().briefingConfig }
        applyDefaultsChange(bc, change)
        pairStoredScope(bc.defaultWorkspaceId, bc.defaultProjectNumber, activeReg)
    }
    if (context?.config !== undefined) {
        const cfgScope = {
            defaultWorkspaceId: context.config.defaultWorkspaceId,
            defaultProjectNumber: context.config.defaultProjectNumber,
        }
        applyDefaultsChange(cfgScope, change)
        pairStoredScope(cfgScope.defaultWorkspaceId, cfgScope.defaultProjectNumber, activeReg)
    }
}

/** True when non-admin HTTP/SSE callers must not see raw host `projectRegistry` filesystem paths. */
export function shouldRedactNetworkProjectPaths(
    runtime?: { networkTransport?: boolean | undefined } | null
): boolean {
    if (runtime?.networkTransport !== true) return false
    const auth = getAuthContext()
    if (auth?.authenticated !== true) return true
    const granted = getGrantedAuthScopes(auth)
    return !hasScope(granted, SCOPES.ADMIN) && !hasScope(granted, SCOPES.FULL)
}

/** Redact non-empty `path` fields to `'<registered>'` for non-admin network-transport callers. */
export function sanitizeRegistryPathsForEgress<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    runtime?: { networkTransport?: boolean | undefined } | null
): Record<string, T> {
    if (!shouldRedactNetworkProjectPaths(runtime)) return registry
    const sanitized = createNullProtoRecord<T>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTO_KEYS.has(key)) continue
        const val = registry[key]
        if (val === undefined) continue
        sanitized[key] =
            val.path.trim() !== '' ? { ...val, path: '<registered>' } : { ...val }
    }
    return sanitized
}

/** Synchronize active session scope when a registered workspace is renamed, renumbered, or deleted. */
export function syncActiveSessionAfterRegistryChange(
    runtime: NonNullable<ToolContext['config']>['runtime'],
    change: RegistryKeyChange | undefined
): void {
    if (change === undefined) return
    const activeSession = getActiveSessionProject(runtime)
    const sessionMatchesWs = activeSession.workspaceId?.toLowerCase() === change.from.toLowerCase()
    const sessionMatchesProj =
        activeSession.workspaceId === undefined &&
        change.previousProjectNumber !== undefined &&
        activeSession.projectNumber === change.previousProjectNumber
    if (!sessionMatchesWs && !sessionMatchesProj) return
    if (change.to !== undefined) {
        const nextProj =
            change.projectNumber !== undefined ? change.projectNumber : activeSession.projectNumber
        const nextWs = sessionMatchesWs ? change.to : activeSession.workspaceId
        setActiveSessionProject(nextWs, nextProj ?? null, runtime)
    } else {
        clearActiveSessionProject(runtime)
    }
}

export function coerceRegistryProjectNumber(raw: number | string | undefined): number | undefined {
    return parsePositiveProjectNumber(raw)
}

export function invalidProjectNumber(raw: number | string | undefined): boolean {
    return raw !== undefined && coerceRegistryProjectNumber(raw) === undefined
}

export function invalidProjectPathSuggestion(allowedRoots?: string[]): string {
    return allowedRoots !== undefined
        ? 'Provide an absolute local directory path inside ALLOWED_IO_ROOTS (no relative segments, symlinks, or system directories).'
        : 'Provide an absolute local directory path (no relative segments, symlinks, or system directories).'
}

function validateUpdateRenameTarget(
    parsed: ReturnType<typeof UpdateProjectSchemaMcp.parse>,
    mergedRegistry: RegistryMap,
    resolvedName: string
): { error?: Record<string, unknown>; targetName?: string; coercedUpdateNum?: number } {
    const targetName = parsed.new_name !== undefined ? parsed.new_name.trim() : resolvedName
    if (isForbiddenProjectKey(targetName)) {
        return {
            error: projectValidationError(
                'Invalid target project name.',
                'Provide a non-empty project name other than "*" or reserved keys.'
            ),
        }
    }
    if (targetName !== resolvedName) {
        if (Object.hasOwn(mergedRegistry, targetName)) {
            return {
                error: projectConflictError(
                    `Project '${targetName}' already exists; refusing to overwrite it.`
                ),
            }
        }
        const renameConflict = findCaseInsensitiveKeyConflict(mergedRegistry, targetName, resolvedName)
        if (renameConflict !== undefined) {
            return {
                error: projectConflictError(
                    `Project '${renameConflict}' already exists (conflicts with '${targetName}'); refusing to overwrite it.`
                ),
            }
        }
    }
    const coercedUpdateNum = coerceRegistryProjectNumber(parsed.project_number)
    if (coercedUpdateNum !== undefined) {
        const numConflict = findProjectNumberConflict(mergedRegistry, coercedUpdateNum, [
            resolvedName,
            targetName,
        ])
        if (numConflict !== undefined) {
            return {
                error: projectConflictError(
                    `Project number ${String(coercedUpdateNum)} is already assigned to project '${numConflict}'.`
                ),
            }
        }
    }
    return coercedUpdateNum !== undefined ? { targetName, coercedUpdateNum } : { targetName }
}

export function validateUpdateProjectInputs(
    parsed: ReturnType<typeof UpdateProjectSchemaMcp.parse>,
    mergedRegistry: RegistryMap,
    allowedRoots?: string[]
): { error?: Record<string, unknown>; targetName?: string; resolvedName?: string; coercedUpdateNum?: number } {
    if (invalidProjectNumber(parsed.project_number)) {
        return {
            error: projectValidationError(
                'project_number must be a positive integer',
                'Pass a positive integer for project_number.'
            ),
        }
    }
    const cleanName = parsed.name.trim()
    const cleanNewName = parsed.new_name?.trim()
    if (
        cleanName === '' ||
        isForbiddenProjectKey(cleanName) ||
        (cleanNewName !== undefined && (cleanNewName === '' || isForbiddenProjectKey(cleanNewName)))
    ) {
        return {
            error: projectValidationError(
                'Invalid project name.',
                'Provide a non-empty project name other than "*" or reserved keys.'
            ),
        }
    }
    if (parsed.absolute_path !== undefined && !isValidProjectPath(parsed.absolute_path, allowedRoots)) {
        return {
            error: projectInvalidPathError(
                parsed.absolute_path,
                invalidProjectPathSuggestion(allowedRoots)
            ),
        }
    }
    const resolvedName = Object.hasOwn(mergedRegistry, cleanName)
        ? cleanName
        : findCanonicalRegistryKey(cleanName, mergedRegistry)
    if (resolvedName === undefined || !mergedRegistry[resolvedName]) {
        return { error: projectNotFoundError(parsed.name) }
    }
    const targetRes = validateUpdateRenameTarget(parsed, mergedRegistry, resolvedName)
    if (targetRes.error !== undefined || targetRes.targetName === undefined) {
        return targetRes.error !== undefined
            ? { error: targetRes.error }
            : { error: projectValidationError('Invalid update project input') }
    }
    return targetRes.coercedUpdateNum !== undefined
        ? { targetName: targetRes.targetName, resolvedName, coercedUpdateNum: targetRes.coercedUpdateNum }
        : { targetName: targetRes.targetName, resolvedName }
}
