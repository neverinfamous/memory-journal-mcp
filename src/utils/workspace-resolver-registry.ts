import type { ProjectRegistryEntry, ToolHandlerConfig } from '../types/index.js'
import * as os from 'node:os'
import * as path from 'node:path'
import { logger } from './logger.js'
import { readCachedConfigObject } from './registry-config-file.js'
import { getRequestContext } from './request-context.js'
import {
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
    const override = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
    if (override !== undefined && override !== '') {
        return path.resolve(override)
    }
    return path.resolve(os.homedir(), '.gemini', 'config', 'memory-journal.config.json')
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

const SANITIZED_REGISTRY_CACHE = new WeakMap<object, Record<string, ProjectRegistryEntry>>()

function sanitizeLoadedProjectRegistry(
    raw: unknown
): Record<string, ProjectRegistryEntry> | undefined {
    if (!isRecord(raw)) {
        return undefined
    }
    const cached = SANITIZED_REGISTRY_CACHE.get(raw)
    if (cached !== undefined) return cached
    const clean = createNullProtoRecord<ProjectRegistryEntry>()
    const seenLowerKeys = new Set<string>()
    const seenProjectNumbers = new Set<number>()
    for (const [k, v] of Object.entries(raw)) {
        const lowerKey = k.trim().toLowerCase()
        if (lowerKey === '' || seenLowerKeys.has(lowerKey)) continue
        if (isValidLoadedRegistryEntry(k, v)) {
            const rawRec = isRecord(v) ? v : undefined
            const legacyId = rawRec !== undefined && typeof rawRec['id'] === 'number' ? rawRec['id'] : undefined
            const entryNum = typeof v.project_number === 'number' ? v.project_number : legacyId
            if (entryNum !== undefined && seenProjectNumbers.has(entryNum)) continue
            const normalizedProfile =
                v.audit_profile !== undefined ? parseAuditProfileArray(v.audit_profile) : undefined
            const normalizedMatchers =
                v.audit_matchers !== undefined ? parseAuditMatchersRecord(v.audit_matchers) : undefined
            clean[k] =
                normalizedProfile !== undefined || normalizedMatchers !== undefined
                    ? {
                          ...v,
                          ...(normalizedProfile !== undefined ? { audit_profile: normalizedProfile } : {}),
                          ...(normalizedMatchers !== undefined ? { audit_matchers: normalizedMatchers } : {}),
                      }
                    : v
            seenLowerKeys.add(lowerKey)
            if (entryNum !== undefined) seenProjectNumbers.add(entryNum)
        }
    }
    Object.freeze(clean)
    SANITIZED_REGISTRY_CACHE.set(raw, clean)
    return clean
}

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
 * config file is read, and that read is skipped under test runners so unit tests stay hermetic.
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
    const registry = isNetwork
        ? filterRegistryForNetworkTransport(config?.projectRegistry, true, config?.allowedIoRoots)
        : (config?.projectRegistry ?? loadProjectRegistryFromConfig())
    return registry !== undefined ? findBestMatchingPathEntry(targetPath, registry) : undefined
}
