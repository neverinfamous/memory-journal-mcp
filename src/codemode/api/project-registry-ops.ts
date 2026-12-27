/**
 * Project registry operations and configuration helpers for JournalApi.
 */

import { isRecord, safeString } from '../normalizers/shared-utils.js'
import { writeProjectRegistryFile } from '../../utils/registry-config-file.js'
import { MAX_CLI_PATH_LENGTH } from '../../utils/config-file-safety.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    isValidProjectPath,
} from '../../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import {
    checkHiddenNetworkRegistryConflict,
    checkRegistryConflicts,
    createGetProjectFn,
    partitionDiskRegistryForNetwork,
    recordProjectInitEntry,
    resolveCanonicalDirPath,
    syncDiskTopLevelDefaultsAndValidate,
    toGuardRegistry,
    type GroupApiRecord,
    type RegistryKeyMutationChange,
    type RegistryOpsConfig,
} from './types.js'
import {
    createGetConfigFn,
    createListProjectsFn,
    invalidRegistryNameError,
    invalidRegistryPathError,
    isNetworkRegistryMode,
    readRegistryConfig,
    registryError,
    registryFail,
    resolveEffectiveAllowedRoots,
    type RegistryOpResult,
} from './project-registry-read-ops.js'
import { clearBriefingAssuranceCache } from '../../handlers/resources/core/briefing/audit-section.js'
import { ValidationError } from '../../types/errors.js'

export { createGetConfigFn, createGetProjectFn, createListProjectsFn }

function saveRegistryConfig(configPath: string, config: Record<string, unknown>): void {
    writeProjectRegistryFile(configPath, config)
}

function validateAndPersistRegistryMutation(params: {
    configPath: string | undefined
    config: Record<string, unknown>
    hiddenRegistry: Record<string, unknown>
    nextVisibleRegistry: Record<string, unknown>
    configOpts?: RegistryOpsConfig | undefined
    change?: RegistryKeyMutationChange | undefined
}): RegistryOpResult | undefined {
    const { configPath, config, hiddenRegistry, nextVisibleRegistry, configOpts, change } = params
    const isNetwork = isNetworkRegistryMode(configOpts)
    // [INVARIANT] Preserve hidden out-of-sandbox entries when persisting network-mode registry mutations.
    const fullNextRegistry = { ...hiddenRegistry, ...nextVisibleRegistry }
    config['projectRegistry'] = fullNextRegistry
    let diskDefaultsChanged: boolean
    try {
        diskDefaultsChanged = syncDiskTopLevelDefaultsAndValidate(config, fullNextRegistry, change, isNetwork)
        configOpts?.validateBeforeSave?.(nextVisibleRegistry, config, change)
    } catch (err) {
        const isVal = err instanceof ValidationError
        return registryFail(
            registryError(err),
            isVal ? 'VALIDATION_ERROR' : 'CONFIGURATION_ERROR',
            isVal ? 'validation' : 'configuration',
            isVal
        )
    }
    if (configPath === undefined && configOpts?.onRegistryUpdate === undefined) {
        return registryFail(
            'Project registry persistence requires an explicit config file in network transport mode.',
            'CONFIGURATION_ERROR',
            'configuration',
            false
        )
    }
    try {
        if (configPath !== undefined) {
            saveRegistryConfig(configPath, config)
        }
        configOpts?.onRegistryUpdate?.({ ...nextVisibleRegistry }, config, change, diskDefaultsChanged)
        clearBriefingAssuranceCache()
    } catch (err) {
        return registryFail(registryError(err), 'CONFIGURATION_ERROR', 'configuration', false)
    }
    return undefined
}

function readNumericProjectNumber(entry: Record<string, unknown>): number | undefined {
    if (typeof entry['project_number'] === 'number') return entry['project_number']
    return typeof entry['id'] === 'number' ? entry['id'] : undefined
}

function buildRegisterKeyChange(
    name: string,
    existingEntry: Record<string, unknown> | undefined,
    projectNumber: number | undefined
): RegistryKeyMutationChange | undefined {
    if (existingEntry === undefined || projectNumber === undefined) return undefined
    const prevProjNum = readNumericProjectNumber(existingEntry)
    if (projectNumber === prevProjNum) return undefined
    return {
        from: name,
        to: name,
        ...(prevProjNum !== undefined ? { previousProjectNumber: prevProjNum } : {}),
        projectNumber,
    }
}

/**
 * [BOUNDARY] Positional Code Mode helper intentionally manages name/path/project_number only;
 * `audit_profile` and `audit_matchers` are configured via the `register_project`/`update_project` MCP admin tools.
 */
export function createRegisterProjectFn(
    coreApi: GroupApiRecord,
    allowedIoRoots?: string[],
    configOpts?: RegistryOpsConfig
): (...args: unknown[]) => Promise<RegistryOpResult> {
    return async (...args: unknown[]): Promise<RegistryOpResult> => {
        const rawName = safeString(args[0] ?? '')
        const name = rawName.trim()
        const rawPath = safeString(args[1] ?? '')
        const absolutePath = rawPath.trim()
        const rawProjectNumber = args[2]
        const projectNumber =
            rawProjectNumber !== undefined && rawProjectNumber !== null
                ? parsePositiveProjectNumber(rawProjectNumber)
                : undefined

        if (rawProjectNumber !== undefined && rawProjectNumber !== null && projectNumber === undefined) {
            return registryFail('Invalid project_number: expected a positive integer.', 'VALIDATION_ERROR', 'validation', true)
        }
        if (isForbiddenProjectKey(rawName)) {
            return invalidRegistryNameError(rawName)
        }
        const effectiveRoots = resolveEffectiveAllowedRoots(allowedIoRoots, configOpts)
        if (!isValidProjectPath(rawPath, effectiveRoots)) {
            return invalidRegistryPathError(rawPath, ' Must be a local absolute path.')
        }

        let configPath: string | undefined
        let config: Record<string, unknown>
        let rawRegistry: Record<string, unknown>
        try {
            const loaded = readRegistryConfig(configOpts)
            configPath = loaded.configPath
            config = loaded.config
            rawRegistry = loaded.registry
        } catch (err) {
            return registryFail(registryError(err), 'CONFIGURATION_ERROR', 'configuration', false)
        }
        const { visibleRegistry, hiddenRegistry } = partitionDiskRegistryForNetwork(
            rawRegistry,
            isNetworkRegistryMode(configOpts),
            effectiveRoots
        )
        const conflict =
            configOpts?.findHiddenNetworkConflict?.(name, projectNumber) ??
            checkRegistryConflicts(visibleRegistry, name, projectNumber) ??
            checkHiddenNetworkRegistryConflict(hiddenRegistry, name, projectNumber)
        if (conflict !== undefined) {
            return registryFail(conflict, 'CONFLICT', 'conflict', true)
        }
        const existingEntry =
            Object.hasOwn(visibleRegistry, name) && isRecord(visibleRegistry[name])
                ? visibleRegistry[name]
                : undefined
        const entry: Record<string, unknown> = {
            ...(existingEntry ?? {}),
            path: resolveCanonicalDirPath(absolutePath),
        }
        if (projectNumber !== undefined) {
            entry['project_number'] = projectNumber
            delete entry['id']
        }
        const nextVisibleRegistry = { ...visibleRegistry, [name]: entry }
        const keyChange = buildRegisterKeyChange(name, existingEntry, projectNumber)
        const persistErr = validateAndPersistRegistryMutation({
            configPath,
            config,
            ...(keyChange !== undefined ? { change: keyChange } : {}),
            hiddenRegistry,
            nextVisibleRegistry,
            configOpts,
        })
        if (persistErr !== undefined) return persistErr

        return recordProjectInitEntry(coreApi, name, projectNumber)
    }
}

function isInvalidOptionalUpdatePath(rawPath: string | undefined, effectiveRoots: string[] | undefined): boolean {
    if (rawPath === undefined || rawPath === '') return false
    if (rawPath.trim() === '') {
        return rawPath.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(rawPath)
    }
    return !isValidProjectPath(rawPath, effectiveRoots)
}

function buildUpdatedProjectMutation(params: {
    visibleRegistry: Record<string, unknown>
    existingKey: string
    targetName: string
    rawProject: Record<string, unknown>
    absolutePath: string | undefined
    projectNumber: number | undefined
}): { change: RegistryKeyMutationChange | undefined; nextVisibleRegistry: Record<string, unknown> } {
    const { visibleRegistry, existingKey, targetName, rawProject, absolutePath, projectNumber } = params
    const prevProjNum = readNumericProjectNumber(rawProject)
    const updatedProject: Record<string, unknown> = { ...rawProject }
    if (absolutePath !== undefined) updatedProject['path'] = resolveCanonicalDirPath(absolutePath)
    if (projectNumber !== undefined) {
        updatedProject['project_number'] = projectNumber
        delete updatedProject['id']
    }
    const effProjNum = readNumericProjectNumber(updatedProject)
    const change: RegistryKeyMutationChange | undefined =
        targetName !== existingKey || effProjNum !== prevProjNum
            ? {
                  from: existingKey,
                  to: targetName,
                  ...(effProjNum !== undefined ? { projectNumber: effProjNum } : {}),
                  ...(prevProjNum !== undefined ? { previousProjectNumber: prevProjNum } : {}),
              }
            : undefined
    const nextVisibleRegistry = {
        ...Object.fromEntries(Object.entries(visibleRegistry).filter(([key]) => key !== existingKey)),
        [targetName]: updatedProject,
    }
    return { change, nextVisibleRegistry }
}

export function createUpdateProjectFn(
    allowedIoRoots?: string[],
    configOpts?: RegistryOpsConfig
): (...args: unknown[]) => Promise<RegistryOpResult> {
    return (...args: unknown[]): Promise<RegistryOpResult> => {
        const rawName = safeString(args[0] ?? '')
        const name = rawName.trim()
        const rawNewName = typeof args[1] === 'string' ? args[1] : undefined
        const newName = rawNewName !== undefined && rawNewName.trim() !== '' ? rawNewName.trim() : undefined
        const rawPath = typeof args[2] === 'string' ? args[2] : undefined
        const absolutePath = rawPath !== undefined && rawPath.trim() !== '' ? rawPath.trim() : undefined
        const rawProjectNumber = args[3]
        const projectNumber =
            rawProjectNumber !== undefined && rawProjectNumber !== null ? parsePositiveProjectNumber(rawProjectNumber) : undefined

        if (rawProjectNumber !== undefined && rawProjectNumber !== null && projectNumber === undefined) {
            return Promise.resolve(registryFail('Invalid project_number: expected a positive integer.', 'VALIDATION_ERROR', 'validation', true))
        }
        if (rawNewName?.trim() === '') {
            return Promise.resolve(registryFail('Invalid project name.', 'VALIDATION_ERROR', 'validation', true))
        }
        if (isForbiddenProjectKey(rawName) || (rawNewName !== undefined && isForbiddenProjectKey(rawNewName))) {
            return Promise.resolve(registryFail('Invalid project name.', 'VALIDATION_ERROR', 'validation', true))
        }
        const effectiveRoots = resolveEffectiveAllowedRoots(allowedIoRoots, configOpts)
        if (isInvalidOptionalUpdatePath(rawPath, effectiveRoots)) {
            return Promise.resolve(invalidRegistryPathError(rawPath ?? ''))
        }

        let loaded: ReturnType<typeof readRegistryConfig>
        try {
            loaded = readRegistryConfig(configOpts)
        } catch (err) {
            return Promise.resolve(registryFail(registryError(err), 'CONFIGURATION_ERROR', 'configuration', false))
        }
        const { visibleRegistry, hiddenRegistry } = partitionDiskRegistryForNetwork(
            loaded.registry, isNetworkRegistryMode(configOpts), effectiveRoots
        )
        const existingKey = Object.hasOwn(visibleRegistry, name)
            ? name
            : findCanonicalRegistryKey(name, toGuardRegistry(visibleRegistry))
        const rawProject = existingKey !== undefined ? visibleRegistry[existingKey] : undefined
        if (existingKey === undefined || !isRecord(rawProject)) {
            return Promise.resolve(registryFail(`🛠️ AUTONOMOUS HEALING: Project not found: '${name}'`, 'RESOURCE_NOT_FOUND', 'resource', true))
        }
        const targetName = newName ?? existingKey
        const conflict =
            configOpts?.findHiddenNetworkConflict?.(targetName, projectNumber) ??
            checkRegistryConflicts(visibleRegistry, targetName, projectNumber, existingKey) ??
            checkHiddenNetworkRegistryConflict(hiddenRegistry, targetName, projectNumber)
        if (conflict !== undefined) {
            return Promise.resolve(registryFail(conflict, 'CONFLICT', 'conflict', true))
        }

        const { change, nextVisibleRegistry } = buildUpdatedProjectMutation({
            visibleRegistry, existingKey, targetName, rawProject, absolutePath, projectNumber,
        })
        const persistErr = validateAndPersistRegistryMutation({
            configPath: loaded.configPath, config: loaded.config, hiddenRegistry, nextVisibleRegistry, configOpts, change,
        })
        return Promise.resolve(persistErr ?? { success: true, message: `Project '${targetName}' updated.` })
    }
}

export function createDeleteProjectFn(configOpts?: RegistryOpsConfig): (...args: unknown[]) => Promise<RegistryOpResult> {
    return (...args: unknown[]): Promise<RegistryOpResult> => {
        const rawName = safeString(args[0] ?? '')
        const name = rawName.trim()
        if (isForbiddenProjectKey(rawName)) {
            return Promise.resolve(invalidRegistryNameError(rawName))
        }
        let configPath: string | undefined
        let config: Record<string, unknown>
        let rawRegistry: Record<string, unknown>
        try {
            const loaded = readRegistryConfig(configOpts)
            configPath = loaded.configPath
            config = loaded.config
            rawRegistry = loaded.registry
        } catch (err) {
            return Promise.resolve(registryFail(registryError(err), 'CONFIGURATION_ERROR', 'configuration', false))
        }
        const effectiveRoots = resolveEffectiveAllowedRoots(undefined, configOpts)
        const { visibleRegistry, hiddenRegistry } = partitionDiskRegistryForNetwork(
            rawRegistry,
            isNetworkRegistryMode(configOpts),
            effectiveRoots
        )

        const existingKey = Object.hasOwn(visibleRegistry, name)
            ? name
            : findCanonicalRegistryKey(name, toGuardRegistry(visibleRegistry))
        const rawExisting = existingKey !== undefined ? visibleRegistry[existingKey] : undefined
        if (existingKey === undefined || !isRecord(rawExisting)) {
            return Promise.resolve(registryFail(`🛠️ AUTONOMOUS HEALING: Project not found: '${name}'`, 'RESOURCE_NOT_FOUND', 'resource', true))
        }
        const prevProjNum = readNumericProjectNumber(rawExisting)
        const nextVisibleRegistry = Object.fromEntries(
            Object.entries(visibleRegistry).filter(([key]) => key !== existingKey)
        )
        const persistErr = validateAndPersistRegistryMutation({
            configPath,
            config,
            hiddenRegistry,
            nextVisibleRegistry,
            configOpts,
            change: {
                from: existingKey,
                ...(prevProjNum !== undefined ? { previousProjectNumber: prevProjNum } : {}),
            },
        })
        if (persistErr !== undefined) return Promise.resolve(persistErr)

        return Promise.resolve({ success: true, message: `Project '${existingKey}' deleted.` })
    }
}
