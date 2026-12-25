/**
 * Project registry operations and configuration helpers for JournalApi.
 */

import type { ErrorCategory } from '../../types/error-types.js'
import { isRecord, safeString } from '../normalizers/shared-utils.js'
import {
    readProjectRegistryFile,
    resolveRegistryConfigPath,
    writeProjectRegistryFile,
} from '../../utils/registry-config-file.js'
import { mcpLogger } from '../../utils/mcp-logger.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    isValidProjectPath,
} from '../../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import {
    checkHiddenNetworkRegistryConflict,
    checkRegistryConflicts,
    createGetProjectFn,
    parseProjectRegistry,
    partitionDiskRegistryForNetwork,
    recordProjectInitEntry,
    resolveCanonicalDirPath,
    syncDiskTopLevelDefaultsAndValidate,
    toGuardRegistry,
    type GroupApiRecord,
    type ProjectRegistryProvider,
    type RegistryKeyMutationChange,
    type RegistryOpsConfig,
} from './types.js'
import { shouldRedactNetworkProjectPaths } from '../../handlers/tools/admin/project-registry-merge.js'
import { clearBriefingAssuranceCache } from '../../handlers/resources/core/briefing/audit-section.js'
import { ValidationError } from '../../types/errors.js'

export { createGetProjectFn }

function isNetworkRegistryMode(configOpts?: RegistryOpsConfig): boolean {
    return configOpts?.networkTransport === true || isEffectiveNetworkTransport()
}

function resolveAllowedRegistryConfigPath(configOpts?: RegistryOpsConfig): string | undefined {
    const rawExplicit = configOpts?.getConfigFilePath?.()
    if (rawExplicit !== undefined) return resolveRegistryConfigPath(rawExplicit)
    const rawEnvPath = process.env['MEMORY_JOURNAL_CONFIG']
    if (rawEnvPath !== undefined) {
        if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvPath)) {
            throw new ValidationError('Invalid MEMORY_JOURNAL_CONFIG: control characters are not allowed.')
        }
        if (rawEnvPath.trim() !== '') return resolveRegistryConfigPath(rawEnvPath)
    }
    if (isNetworkRegistryMode(configOpts)) return undefined
    return resolveRegistryConfigPath(undefined)
}

function readRegistryConfig(configOpts?: RegistryOpsConfig): {
    configPath: string | undefined
    config: Record<string, unknown>
    registry: Record<string, unknown>
} {
    const configPath = resolveAllowedRegistryConfigPath(configOpts)
    if (configPath === undefined) {
        const registry: Record<string, unknown> = {}
        return { configPath: undefined, config: { projectRegistry: registry }, registry }
    }
    const { config, registry } = readProjectRegistryFile(configPath)
    return { configPath, config, registry }
}

function registryError(err: unknown): string {
    return sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
}

interface RegistryOpResult {
    success: boolean
    message?: string
    warning?: string
    error?: string
    code?: string
    category?: ErrorCategory
    recoverable?: boolean
}

function registryFail(
    error: string,
    code: string,
    category: ErrorCategory,
    recoverable: boolean
): RegistryOpResult {
    return { success: false, error, code, category, recoverable }
}

function invalidRegistryNameError(name: string): RegistryOpResult {
    const msg = PROJECT_KEY_CONTROL_CHAR_RE.test(name)
        ? 'Invalid project name: project names must not contain control characters.'
        : `Invalid project name: '${name}'`
    return registryFail(msg, 'VALIDATION_ERROR', 'validation', true)
}

function invalidRegistryPathError(absolutePath: string, suffix = ''): RegistryOpResult {
    const msg = PROJECT_KEY_CONTROL_CHAR_RE.test(absolutePath)
        ? 'Invalid project path: project paths must not contain control characters.'
        : `Invalid project path: '${absolutePath}'.${suffix}`
    return registryFail(msg, 'VALIDATION_ERROR', 'validation', true)
}

function saveRegistryConfig(configPath: string, config: Record<string, unknown>): void {
    writeProjectRegistryFile(configPath, config)
}

function sanitizeRegistryItemsForNetwork(
    items: unknown[] | undefined,
    configOpts?: RegistryOpsConfig
): unknown[] | undefined {
    if (items === undefined || !isNetworkRegistryMode(configOpts)) return items
    const roots = configOpts?.allowedIoRoots ?? []
    const redactPaths = shouldRedactNetworkProjectPaths({ networkTransport: true })
    const out: unknown[] = []
    for (const item of items) {
        if (!isRecord(item)) continue
        const p = typeof item['path'] === 'string' ? item['path'] : ''
        if (p !== '' && !isValidProjectPath(p, roots)) continue
        out.push(redactPaths && p.trim() !== '' ? { ...item, path: '<registered>' } : item)
    }
    return out
}

/** Live registry first (config provider), then the startup PROJECT_REGISTRY snapshot. */
function resolveRegistry(
    provider?: ProjectRegistryProvider,
    configOpts?: RegistryOpsConfig
): unknown[] | undefined {
    if (provider !== undefined) {
        const live = provider()
        if (live !== undefined && live !== null) {
            return sanitizeRegistryItemsForNetwork(parseProjectRegistry(live), configOpts)
        }
    }
    if (isNetworkRegistryMode(configOpts)) return undefined
    return parseProjectRegistry()
}

export function createGetConfigFn(
    provider?: ProjectRegistryProvider,
    configOpts?: RegistryOpsConfig
): () => Promise<{ PROJECT_REGISTRY: unknown[] | undefined; dbPath: string }> {
    return (): Promise<{ PROJECT_REGISTRY: unknown[] | undefined; dbPath: string }> =>
        Promise.resolve({
            PROJECT_REGISTRY: resolveRegistry(provider, configOpts),
            dbPath: 'memory://internal',
        })
}

function resolveEffectiveAllowedRoots(
    allowedIoRoots: string[] | undefined,
    configOpts: RegistryOpsConfig | undefined
): string[] | undefined {
    const merged = allowedIoRoots ?? configOpts?.allowedIoRoots
    if (isNetworkRegistryMode(configOpts)) return merged ?? []
    return merged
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

function buildRegisterKeyChange(
    name: string,
    existingEntry: Record<string, unknown> | undefined,
    projectNumber: number | undefined
): RegistryKeyMutationChange | undefined {
    if (existingEntry === undefined || projectNumber === undefined) return undefined
    const prevProjNum =
        typeof existingEntry['project_number'] === 'number'
            ? existingEntry['project_number']
            : undefined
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
        const absolutePath = safeString(args[1] ?? '').trim()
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
        if (!isValidProjectPath(absolutePath, effectiveRoots)) {
            return invalidRegistryPathError(absolutePath, ' Must be a local absolute path.')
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
        if (projectNumber !== undefined) entry['project_number'] = projectNumber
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

export function createUpdateProjectFn(
    allowedIoRoots?: string[],
    configOpts?: RegistryOpsConfig
): (...args: unknown[]) => Promise<RegistryOpResult> {
    return (...args: unknown[]): Promise<RegistryOpResult> => {
        const rawName = safeString(args[0] ?? '')
        const name = rawName.trim()
        const rawNewName = typeof args[1] === 'string' ? args[1] : undefined
        const newName = rawNewName !== undefined && rawNewName.trim() !== '' ? rawNewName.trim() : undefined
        const absolutePath = typeof args[2] === 'string' && args[2].trim() !== '' ? args[2].trim() : undefined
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
        if (absolutePath !== undefined && !isValidProjectPath(absolutePath, effectiveRoots)) {
            return Promise.resolve(invalidRegistryPathError(absolutePath))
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

        const prevProjNum = typeof rawProject['project_number'] === 'number' ? rawProject['project_number'] : undefined
        const updatedProject: Record<string, unknown> = { ...rawProject }
        if (absolutePath !== undefined) updatedProject['path'] = resolveCanonicalDirPath(absolutePath)
        if (projectNumber !== undefined) updatedProject['project_number'] = projectNumber
        const effProjNum = typeof updatedProject['project_number'] === 'number' ? updatedProject['project_number'] : undefined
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
        const prevProjNum = typeof rawExisting['project_number'] === 'number' ? rawExisting['project_number'] : undefined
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

export function createListProjectsFn(
    provider?: ProjectRegistryProvider,
    configOpts?: RegistryOpsConfig
): () => Promise<unknown> {
    return (): Promise<unknown> => {
        if (provider !== undefined) {
            const live = resolveRegistry(provider, configOpts)
            if (live !== undefined) return Promise.resolve(live)
        }

        try {
            const { registry: rawReg } = readRegistryConfig(configOpts)
            const { visibleRegistry: reg } = partitionDiskRegistryForNetwork(
                rawReg,
                isNetworkRegistryMode(configOpts),
                resolveEffectiveAllowedRoots(undefined, configOpts)
            )
            const entries = Object.entries(reg)
            if (entries.length > 0) {
                const mapped = entries.map(([name, val]) => {
                    const info = isRecord(val) ? val : {}
                    return {
                        ...info,
                        name,
                        projectNumber: info['project_number'] ?? info['id'],
                        project_number: info['project_number'] ?? info['id'],
                    }
                })
                return Promise.resolve(sanitizeRegistryItemsForNetwork(mapped, configOpts))
            }
        } catch (err) {
            mcpLogger.warning('codemode', 'Registry read failed', {
                error: registryError(err),
            })
            return Promise.resolve(registryFail(registryError(err), 'REGISTRY_UNAVAILABLE', 'configuration', false))
        }
        if (!isNetworkRegistryMode(configOpts)) {
            const startup = parseProjectRegistry()
            if (startup !== undefined && startup.length > 0) return Promise.resolve(startup)
        }
        return Promise.resolve(registryFail('Project registry is unavailable', 'REGISTRY_UNAVAILABLE', 'configuration', false))
    }
}
