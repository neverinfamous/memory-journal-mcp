/**
 * Read-side project registry helpers and list/get-config builders for JournalApi.
 */

import type { ErrorCategory } from '../../types/error-types.js'
import { ValidationError } from '../../types/errors.js'
import { isRecord } from '../normalizers/shared-utils.js'
import {
    readProjectRegistryFile,
    resolveRegistryConfigPath,
} from '../../utils/registry-config-file.js'
import { mcpLogger } from '../../utils/mcp-logger.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isValidProjectPath,
} from '../../utils/project-registry-guards.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import {
    parseProjectRegistry,
    partitionDiskRegistryForNetwork,
    type ProjectRegistryProvider,
    type RegistryOpsConfig,
} from './types.js'
import { shouldRedactNetworkProjectPaths } from '../../handlers/tools/admin/project-registry-merge.js'

export interface RegistryOpResult {
    success: boolean
    message?: string
    warning?: string
    error?: string
    code?: string
    category?: ErrorCategory
    recoverable?: boolean
}

export function isNetworkRegistryMode(configOpts?: RegistryOpsConfig): boolean {
    return configOpts?.networkTransport === true || isEffectiveNetworkTransport()
}

export function resolveAllowedRegistryConfigPath(configOpts?: RegistryOpsConfig): string | undefined {
    const rawExplicit = configOpts?.getConfigFilePath?.()
    if (rawExplicit !== undefined) return resolveRegistryConfigPath(rawExplicit)
    const rawEnvPath = process.env['MEMORY_JOURNAL_CONFIG']
    if (rawEnvPath !== undefined) {
        if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvPath)) {
            throw new ValidationError('Invalid MEMORY_JOURNAL_CONFIG: control characters are not allowed.')
        }
        if (rawEnvPath.trim() !== '') return resolveRegistryConfigPath(rawEnvPath)
    }
    // [BOUNDARY] Fail closed in network mode by suppressing implicit default disk config lookup when no config path is configured.
    if (isNetworkRegistryMode(configOpts)) return undefined
    return resolveRegistryConfigPath(undefined)
}

export function readRegistryConfig(configOpts?: RegistryOpsConfig): {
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

export function registryError(err: unknown): string {
    return sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
}

export function registryFail(
    error: string,
    code: string,
    category: ErrorCategory,
    recoverable: boolean
): RegistryOpResult {
    return { success: false, error, code, category, recoverable }
}

export function invalidRegistryNameError(name: string): RegistryOpResult {
    const msg = PROJECT_KEY_CONTROL_CHAR_RE.test(name)
        ? 'Invalid project name: project names must not contain control characters.'
        : `Invalid project name: '${name}'`
    return registryFail(msg, 'VALIDATION_ERROR', 'validation', true)
}

export function invalidRegistryPathError(absolutePath: string, suffix = ''): RegistryOpResult {
    const msg = PROJECT_KEY_CONTROL_CHAR_RE.test(absolutePath)
        ? 'Invalid project path: project paths must not contain control characters.'
        : `Invalid project path: '${absolutePath}'.${suffix}`
    return registryFail(msg, 'VALIDATION_ERROR', 'validation', true)
}

export function resolveEffectiveAllowedRoots(
    allowedIoRoots: string[] | undefined,
    configOpts: RegistryOpsConfig | undefined
): string[] | undefined {
    const merged = allowedIoRoots ?? configOpts?.allowedIoRoots
    if (isNetworkRegistryMode(configOpts)) return merged ?? []
    return merged
}

export function sanitizeRegistryItemsForNetwork(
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
export function resolveRegistry(
    provider?: ProjectRegistryProvider,
    configOpts?: RegistryOpsConfig
): unknown[] | undefined {
    if (provider !== undefined) {
        const live = provider()
        if (live !== undefined && live !== null) {
            return sanitizeRegistryItemsForNetwork(parseProjectRegistry(live), configOpts)
        }
    }
    // [BOUNDARY] Fail closed in network mode by suppressing fallback to the startup `process.env['PROJECT_REGISTRY']` snapshot via `parseProjectRegistry()`.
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
