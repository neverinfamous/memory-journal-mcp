/**
 * [INTENT] Precedence-preserving `projectRegistry` merge, case-insensitive key omission,
 * pre-persist scope validation, and non-admin network-transport path redaction helpers.
 */

import { getAuthContext } from '../../../auth/auth-context.js'
import { hasScope, SCOPES } from '../../../auth/scopes.js'
import { getGrantedAuthScopes } from '../../../auth/validation.js'
import { ValidationError } from '../../../types/errors.js'
import type { ProjectRegistryEntry, ToolContext } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../../utils/config-manager-helpers.js'
import {
    findProjectNumberConflict,
    findSlugEquivalentKeyConflict,
    hasHiddenProjectNumberConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
    mergeLiveAndDiskRegistry,
} from '../../../utils/project-registry-guards.js'
export { mergeLiveAndDiskRegistry }
import { parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import { PROTOTYPE_POLLUTION_KEYS, createNullProtoRecord } from '../../../utils/type-guards.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import {
    clearActiveSessionProject,
    getActiveSessionProject,
    setActiveSessionProject,
} from '../../../utils/workspace-resolver-session.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import {
    projectConflictError,
    projectInvalidPathError,
    projectNotFoundError,
    projectValidationError,
    readRegistryObject,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-read-tools.js'
import type { UpdateProjectSchemaMcp } from './schemas.js'

/** Rewrites/clears config/briefing defaults (including `workspace` / `defaultProject` aliases) for a renamed, renumbered (`null` clears), or deleted project. */
export function applyDefaultsChange(
    target: { defaultWorkspaceId?: string | undefined; defaultProjectNumber?: number | undefined },
    change: RegistryKeyChange | undefined
): boolean {
    if (change === undefined) return false
    const rec = target as Record<string, unknown>
    const rawWs = readFileDefaultWorkspaceEntry(rec).value
    const effectiveWs = typeof rawWs === 'string' ? rawWs : undefined
    const effectiveProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(rec).value)
    const matchesWs = effectiveWs?.trim().toLowerCase().replace(/_/g, '-') === change.from.trim().toLowerCase().replace(/_/g, '-')
    const matchesProj =
        change.previousProjectNumber !== undefined && effectiveProj === change.previousProjectNumber
    if (!matchesWs && !matchesProj) return false
    if (change.to !== undefined) {
        if (matchesWs) {
            target.defaultWorkspaceId = change.to
            Reflect.deleteProperty(rec, 'workspace')
        }
        if (typeof change.projectNumber === 'number') {
            target.defaultProjectNumber = change.projectNumber
            Reflect.deleteProperty(rec, 'defaultProject')
        } else if (change.projectNumber === null) {
            delete target.defaultProjectNumber
            Reflect.deleteProperty(rec, 'defaultProject')
        }
    } else {
        if (matchesWs) {
            delete target.defaultWorkspaceId
            Reflect.deleteProperty(rec, 'workspace')
        }
        delete target.defaultProjectNumber
        Reflect.deleteProperty(rec, 'defaultProject')
    }
    return true
}

function resolveEntryNumber(entry: ProjectRegistryEntry & { id?: number }): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

/** Omit entries matching `keysToRemove` (slug/case-insensitive unless `exactKeys` is true) or `numbersToRemove`. */
export function omitRegistryEntries<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    keysToRemove: readonly string[],
    numbersToRemove: readonly (number | undefined)[] = [],
    exactKeys = false
): Record<string, T> {
    const exactSet = exactKeys ? new Set(keysToRemove) : undefined
    const lowerKeys = exactKeys ? undefined : new Set(keysToRemove.map((k) => k.trim().toLowerCase()))
    const slugKeys = exactKeys ? undefined : new Set(keysToRemove.map((k) => k.trim().toLowerCase().replace(/_/g, '-')))
    const numberSet = new Set(
        numbersToRemove.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n))
    )
    const next = createNullProtoRecord<T>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const normKey = key.trim().toLowerCase()
        if (exactSet ? exactSet.has(key) : lowerKeys?.has(normKey) || slugKeys?.has(normKey.replace(/_/g, '-'))) continue
        const val = registry[key]
        if (val === undefined) continue
        const entryNum = resolveEntryNumber(val)
        if (entryNum !== undefined && numberSet.has(entryNum)) continue
        next[key] = val
    }
    return next
}

/** Omit `keyToRemove` from a `projectRegistry` map, matching case-insensitively and slug-equivalently (`_` → `-`). */
export function omitRegistryKey<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    keyToRemove: string
): Record<string, T> {
    return omitRegistryEntries(registry, [keyToRemove])
}

/** Validate untrusted disk `projectRegistry` entries against key/number/uniqueness invariants and `allowedRoots`. */
export function filterValidDiskRegistry<T extends ProjectRegistryEntry & { id?: number }>(
    rawRegistry: Record<string, T> | undefined,
    allowedRoots?: string[],
    skipPathCheck = false
): Record<string, T> | undefined {
    if (rawRegistry === undefined) return undefined
    const out = createNullProtoRecord<T>()
    const seenLowerKeys = new Set<string>()
    const seenSlugKeys = new Set<string>()
    const seenProjectNumbers = new Set<number>()
    for (const key in rawRegistry) {
        if (!Object.hasOwn(rawRegistry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const trimmedKey = key.trim()
        if (trimmedKey === '' || isForbiddenProjectKey(key)) continue
        const lowerKey = trimmedKey.toLowerCase()
        const slugKey = lowerKey.replace(/_/g, '-')
        if (seenLowerKeys.has(lowerKey) || seenSlugKeys.has(slugKey)) continue
        const val = rawRegistry[key]
        if (val === undefined) continue
        if (
            val.project_number !== undefined &&
            (!Number.isSafeInteger(val.project_number) || val.project_number <= 0)
        ) {
            continue
        }
        if (val.id !== undefined && (!Number.isSafeInteger(val.id) || val.id <= 0)) {
            continue
        }
        const entryNum = resolveEntryNumber(val)
        if (entryNum !== undefined && seenProjectNumbers.has(entryNum)) continue
        if (!skipPathCheck && val.path !== '' && !isValidProjectPath(val.path, allowedRoots)) continue
        out[key] = val
        seenLowerKeys.add(lowerKey)
        seenSlugKeys.add(slugKey)
        if (entryNum !== undefined) seenProjectNumbers.add(entryNum)
    }
    return out
}

/** Validate `pairStoredScope` before writing `config.json` so invalid pairings never desync disk vs memory. */
export function assertValidProjectedScope(
    context: ToolContext | undefined,
    effectiveRegistry: Record<string, ProjectRegistryEntry>,
    change: RegistryKeyChange | undefined,
    diskConfig?: Record<string, unknown>
): void {
    const isNetwork = isEffectiveNetworkTransport(context?.config?.runtime)
    const activeReg = activeProjectRegistry(effectiveRegistry, isNetwork)
    if (diskConfig !== undefined) {
        const diskReg = filterValidDiskRegistry(
            readRegistryObject(diskConfig['projectRegistry']),
            undefined,
            isNetwork
        )
        const rawDiskWs = readFileDefaultWorkspaceEntry(diskConfig).value
        if (typeof rawDiskWs === 'string' && rawDiskWs.trim() !== '' && isForbiddenProjectKey(rawDiskWs)) {
            throw new ValidationError('Invalid file defaultWorkspaceId in configuration.')
        }
        const diskWs =
            typeof rawDiskWs === 'string' && rawDiskWs.trim() !== '' ? rawDiskWs.trim() : undefined
        const diskProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(diskConfig).value)
        try {
            pairStoredScope(diskWs, diskProj, activeProjectRegistry(diskReg, true))
        } catch (err) {
            if (isNetwork && err instanceof ValidationError) {
                throw new ValidationError(
                    'Projected configuration conflicts with an existing out-of-sandbox default workspace or project scope.'
                )
            }
            throw err
        }
    }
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
    if (!isEffectiveNetworkTransport(runtime)) return false
    const auth = getAuthContext()
    if (auth?.authenticated !== true) return true
    const granted = getGrantedAuthScopes(auth)
    return !hasScope(granted, SCOPES.ADMIN) && !hasScope(granted, SCOPES.FULL)
}

/** Clone registry entries into extensible egress copies, redacting non-empty `path` fields to `'<registered>'` for non-admin network-transport callers. */
export function sanitizeRegistryPathsForEgress<T extends ProjectRegistryEntry>(
    registry: Record<string, T>,
    runtime?: { networkTransport?: boolean | undefined } | null
): Record<string, T> {
    const redact = shouldRedactNetworkProjectPaths(runtime)
    const sanitized = createNullProtoRecord<T>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const val = registry[key]
        if (val === undefined) continue
        sanitized[key] =
            redact && val.path.trim() !== '' ? { ...val, path: '<registered>' } : { ...val }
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
    const sessionMatchesWs = activeSession.workspaceId?.trim().toLowerCase().replace(/_/g, '-') === change.from.trim().toLowerCase().replace(/_/g, '-')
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
    conflictRegistry: RegistryMap,
    resolvedName: string
): { error?: Record<string, unknown>; targetName?: string; coercedUpdateNum?: number } {
    const targetName = parsed.new_name !== undefined ? parsed.new_name.trim() : resolvedName
    if (
        parsed.new_name !== undefined
            ? isForbiddenProjectKey(parsed.new_name)
            : isForbiddenProjectKey(resolvedName)
    ) {
        return {
            error: projectValidationError(
                'Invalid target project name.',
                'Provide a non-empty project name other than "*" or reserved keys.'
            ),
        }
    }
    if (targetName !== resolvedName) {
        if (Object.hasOwn(conflictRegistry, targetName)) {
            return {
                error: projectConflictError(
                    `Project '${targetName}' already exists; refusing to overwrite it.`
                ),
            }
        }
        const renameConflict = findSlugEquivalentKeyConflict(
            conflictRegistry,
            targetName,
            resolvedName
        )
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
        const numConflict = findProjectNumberConflict(conflictRegistry, coercedUpdateNum, [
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
    allowedRoots?: string[],
    conflictRegistry: RegistryMap = mergedRegistry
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
    if (
        isForbiddenProjectKey(parsed.name) ||
        (parsed.new_name !== undefined && isForbiddenProjectKey(parsed.new_name))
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
    const targetRes = validateUpdateRenameTarget(parsed, conflictRegistry, resolvedName)
    if (targetRes.error !== undefined || targetRes.targetName === undefined) {
        return targetRes.error !== undefined
            ? { error: targetRes.error }
            : { error: projectValidationError('Invalid update project input') }
    }
    return targetRes.coercedUpdateNum !== undefined
        ? { targetName: targetRes.targetName, resolvedName, coercedUpdateNum: targetRes.coercedUpdateNum }
        : { targetName: targetRes.targetName, resolvedName }
}

/** Mirror live `ConfigManager` default scope back onto `ToolHandlerConfig` and active session after registry mutations or external disk sync. */
export function syncContextScopeFromConfigManager(
    targetConfig: NonNullable<ToolContext['config']>,
    manager: unknown
): void {
    if (!(manager instanceof ConfigManager)) return
    const prevWs = targetConfig.defaultWorkspaceId
    const prevProj = targetConfig.defaultProjectNumber
    const syncedBc = manager.getConfig().briefingConfig
    targetConfig.defaultWorkspaceId = syncedBc.defaultWorkspaceId
    targetConfig.defaultProjectNumber = syncedBc.defaultProjectNumber
    if (targetConfig.briefingConfig !== undefined) {
        targetConfig.briefingConfig.defaultWorkspaceId = syncedBc.defaultWorkspaceId
        targetConfig.briefingConfig.defaultProjectNumber = syncedBc.defaultProjectNumber
    }
    const activeSession = getActiveSessionProject(targetConfig.runtime)
    if (syncedBc.defaultWorkspaceId === undefined && syncedBc.defaultProjectNumber === undefined) {
        const matchedPrevWs = prevWs !== undefined && activeSession.workspaceId?.trim().toLowerCase().replace(/_/g, '-') === prevWs.trim().toLowerCase().replace(/_/g, '-')
        const matchedPrevProj =
            activeSession.workspaceId === undefined && prevProj !== undefined && activeSession.projectNumber === prevProj
        if (matchedPrevWs || matchedPrevProj) {
            clearActiveSessionProject(targetConfig.runtime)
        }
        return
    }
    if (
        syncedBc.defaultWorkspaceId !== undefined &&
        activeSession.workspaceId?.trim().toLowerCase().replace(/_/g, '-') === syncedBc.defaultWorkspaceId.trim().toLowerCase().replace(/_/g, '-') &&
        activeSession.projectNumber !== (syncedBc.defaultProjectNumber ?? null)
    ) {
        setActiveSessionProject(
            syncedBc.defaultWorkspaceId,
            syncedBc.defaultProjectNumber ?? null,
            targetConfig.runtime
        )
    }
}

export function checkManagerHiddenNetworkConflict(
    manager: unknown,
    targetName: string | undefined,
    projectNumber: number | undefined,
    isNetwork: boolean
): Record<string, unknown> | undefined {
    if (!isNetwork || !(manager instanceof ConfigManager)) return undefined
    const conflict = manager.findHiddenNetworkScopeConflict(targetName, projectNumber)
    if (conflict === undefined) return undefined
    if (conflict.kind === 'workspace_id') {
        return projectConflictError('Project name conflicts with a restricted host project entry.')
    }
    return projectConflictError(
        `Project number ${String(conflict.projectNumber ?? projectNumber)} is already assigned to a restricted host project.`
    )
}

export function checkHiddenNetworkConflict(
    targetName: string | undefined,
    projectNumber: number | undefined,
    hiddenRegistry: Record<string, ProjectRegistryEntry>,
    isNetwork: boolean
): Record<string, unknown> | undefined {
    if (!isNetwork) return undefined
    if (
        targetName !== undefined &&
        (Object.hasOwn(hiddenRegistry, targetName) ||
            findSlugEquivalentKeyConflict(hiddenRegistry, targetName) !== undefined)
    ) {
        return projectConflictError('Project name conflicts with a restricted host project entry.')
    }
    if (
        projectNumber !== undefined &&
        hasHiddenProjectNumberConflict(hiddenRegistry, projectNumber)
    ) {
        return projectConflictError(
            `Project number ${String(projectNumber)} is already assigned to a restricted host project.`
        )
    }
    return undefined
}
