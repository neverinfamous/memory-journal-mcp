/**
 * Shared types and utilities for the Code Mode API module.
 */

import * as path from 'node:path'
import { isRecord } from '../normalizers/shared-utils.js'
import { mcpLogger } from '../../utils/mcp-logger.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../utils/config-manager-helpers.js'
import {
    findProjectNumberConflict,
    findSlugEquivalentKeyConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { activeProjectRegistry, pairStoredScope } from '../../utils/write-scope.js'
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'

export type ProjectInfo = Record<string, unknown> & { project_number?: number | null }
export type ProjectArrayItem = ProjectInfo & { name: string; projectNumber?: number | null }

/**
 * Dispatcher function signature for Code Mode dispatch gate.
 * When provided, sandbox tool calls are routed through the injected secure
 * dispatcher gate (`createContextualSecureDispatcher` / `executeDispatcherCall`
 * in `secure-dispatcher.ts`), ensuring scope/maintenance/audit apply.
 */
export type ToolDispatcher = (name: string, args: unknown) => Promise<unknown>

export type GroupApiRecord = Record<string, (...args: unknown[]) => Promise<unknown>>

/** Supplies the live project registry from server config (ToolContext / ConfigManager). */
export type ProjectRegistryProvider = () => unknown

export interface RegistryKeyMutationChange {
    from: string
    to?: string | undefined
    projectNumber?: number | undefined
    previousProjectNumber?: number | undefined
}

/** Optional host config-path reader and in-memory registry sync callback for project-registry mutations. */
export interface RegistryOpsConfig {
    getConfigFilePath?: () => string | undefined
    allowedIoRoots?: string[] | undefined
    networkTransport?: boolean | undefined
    findHiddenNetworkConflict?: (name: string, projectNumber?: number) => string | undefined
    validateBeforeSave?: (
        nextVisibleRegistry: Record<string, unknown>,
        diskConfig: Record<string, unknown>,
        change?: RegistryKeyMutationChange
    ) => void
    onRegistryUpdate?: (
        nextVisibleRegistry: Record<string, unknown>,
        diskConfig?: Record<string, unknown>,
        change?: RegistryKeyMutationChange,
        diskDefaultsChanged?: boolean
    ) => void
}

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function partitionDiskRegistryForNetwork(
    rawRegistry: Record<string, unknown>,
    networkTransport: boolean | undefined,
    allowedIoRoots: readonly string[] | undefined
): {
    visibleRegistry: Record<string, unknown>
    hiddenRegistry: Record<string, unknown>
} {
    if (networkTransport !== true) {
        const cleanRegistry = createNullProtoRecord()
        for (const [key, val] of Object.entries(rawRegistry)) {
            if (PROTO_KEYS.has(key)) continue
            cleanRegistry[key] = val
        }
        return { visibleRegistry: cleanRegistry, hiddenRegistry: createNullProtoRecord() }
    }
    const roots = allowedIoRoots !== undefined ? [...allowedIoRoots] : []
    const visibleRegistry = createNullProtoRecord()
    const hiddenRegistry = createNullProtoRecord()
    for (const [key, val] of Object.entries(rawRegistry)) {
        if (PROTO_KEYS.has(key)) continue
        const rawPath = isRecord(val) && typeof val['path'] === 'string' ? val['path'] : ''
        if (rawPath !== '' && !isValidProjectPath(rawPath, roots)) {
            hiddenRegistry[key] = val
        } else {
            visibleRegistry[key] = val
        }
    }
    return { visibleRegistry, hiddenRegistry }
}

export function checkHiddenNetworkRegistryConflict(
    hiddenRegistry: Record<string, unknown>,
    targetName: string,
    projectNumber: number | undefined
): string | undefined {
    const guardHidden = createNullProtoRecord<{ path?: string; project_number?: number }>()
    for (const [k, v] of Object.entries(hiddenRegistry)) {
        if (!isRecord(v)) continue
        const projNum =
            typeof v['project_number'] === 'number'
                ? v['project_number']
                : typeof v['id'] === 'number'
                  ? v['id']
                  : undefined
        guardHidden[k] = {
            ...(typeof v['path'] === 'string' ? { path: v['path'] } : {}),
            ...(projNum !== undefined ? { project_number: projNum } : {}),
        }
    }
    if (
        Object.hasOwn(hiddenRegistry, targetName) ||
        findSlugEquivalentKeyConflict(guardHidden, targetName) !== undefined
    ) {
        return 'Project name conflicts with an existing out-of-sandbox registration.'
    }
    if (
        projectNumber !== undefined &&
        findProjectNumberConflict(guardHidden, projectNumber) !== undefined
    ) {
        return `Project number ${String(projectNumber)} is already assigned to an out-of-sandbox registration.`
    }
    return undefined
}

/**
 * [SIDE-EFFECT] Mutates `config` default/legacy keys in place when matching `change`.
 * [BOUNDARY] Redacts `ValidationError` messages in `networkTransport` mode to avoid leaking out-of-sandbox registry keys.
 */
export function syncDiskTopLevelDefaultsAndValidate(
    config: Record<string, unknown>,
    fullNextRegistry: Record<string, unknown>,
    change: RegistryKeyMutationChange | undefined,
    networkTransport = false
): boolean {
    let diskDefaultsChanged = false
    if (change !== undefined) {
        const rawWs = readFileDefaultWorkspaceEntry(config).value
        const curWs = typeof rawWs === 'string' ? rawWs.trim() : undefined
        const curProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(config).value)
        const matchesWs =
            curWs?.toLowerCase().replace(/_/g, '-') ===
            change.from.trim().toLowerCase().replace(/_/g, '-')
        const matchesProj =
            change.previousProjectNumber !== undefined && curProj === change.previousProjectNumber
        if (matchesWs || matchesProj) {
            diskDefaultsChanged = true
            if (change.to !== undefined) {
                if (matchesWs) {
                    config['defaultWorkspaceId'] = change.to
                    Reflect.deleteProperty(config, 'workspace')
                }
                if (typeof change.projectNumber === 'number') {
                    config['defaultProjectNumber'] = change.projectNumber
                    Reflect.deleteProperty(config, 'defaultProject')
                } else if (change.previousProjectNumber !== undefined) {
                    Reflect.deleteProperty(config, 'defaultProjectNumber')
                    Reflect.deleteProperty(config, 'defaultProject')
                }
            } else {
                if (matchesWs) {
                    Reflect.deleteProperty(config, 'defaultWorkspaceId')
                    Reflect.deleteProperty(config, 'workspace')
                }
                Reflect.deleteProperty(config, 'defaultProjectNumber')
                Reflect.deleteProperty(config, 'defaultProject')
            }
        }
    }
    const typedFull = createNullProtoRecord<ProjectRegistryEntry>()
    for (const [k, v] of Object.entries(fullNextRegistry)) {
        if (PROTO_KEYS.has(k) || isForbiddenProjectKey(k) || !isRecord(v)) continue
        const auditProfile = parseAuditProfileArray(v['audit_profile'])
        const auditMatchers = parseAuditMatchersRecord(v['audit_matchers'])
        const projNum =
            typeof v['project_number'] === 'number'
                ? v['project_number']
                : typeof v['id'] === 'number'
                  ? v['id']
                  : undefined
        typedFull[k] = {
            path: typeof v['path'] === 'string' ? v['path'] : '',
            ...(projNum !== undefined ? { project_number: projNum } : {}),
            ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
            ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
        }
    }
    const rawDiskWs = readFileDefaultWorkspaceEntry(config).value
    if (typeof rawDiskWs === 'string' && rawDiskWs.trim() !== '' && isForbiddenProjectKey(rawDiskWs)) {
        throw new ValidationError('Invalid file defaultWorkspaceId in configuration.')
    }
    const diskWs =
        typeof rawDiskWs === 'string' && rawDiskWs.trim() !== '' ? rawDiskWs.trim() : undefined
    const diskProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(config).value)
    try {
        pairStoredScope(diskWs, diskProj, activeProjectRegistry(typedFull, true))
    } catch (err) {
        if (networkTransport && err instanceof ValidationError) {
            throw new ValidationError(
                'Projected configuration conflicts with an existing out-of-sandbox default workspace or project scope.'
            )
        }
        throw err
    }
    return diskDefaultsChanged
}

export function toGuardRegistry(
    registry: Record<string, unknown>
): Record<string, { path?: string; project_number?: number }> {
    const out = createNullProtoRecord<{ path?: string; project_number?: number }>()
    for (const [k, v] of Object.entries(registry)) {
        if (isRecord(v)) {
            const projNum =
                typeof v['project_number'] === 'number'
                    ? v['project_number']
                    : typeof v['id'] === 'number'
                      ? v['id']
                      : undefined
            out[k] = {
                ...(typeof v['path'] === 'string' ? { path: v['path'] } : {}),
                ...(projNum !== undefined ? { project_number: projNum } : {}),
            }
        }
    }
    return out
}

export function resolveCanonicalDirPath(dirPath: string): string {
    if (/^[A-Za-z]:[\\/]/.test(dirPath)) return path.win32.resolve(dirPath)
    if (dirPath.startsWith('/')) return path.posix.resolve(dirPath)
    return path.resolve(dirPath)
}

export function checkRegistryConflicts(
    registry: Record<string, unknown>,
    targetName: string,
    projectNumber: number | undefined,
    existingName?: string
): string | undefined {
    const guardReg = toGuardRegistry(registry)
    if (existingName !== undefined && targetName !== existingName && Object.hasOwn(registry, targetName)) {
        return `Project '${targetName}' already exists; refusing to overwrite it.`
    }
    const keyConflict = findSlugEquivalentKeyConflict(guardReg, targetName, existingName ?? targetName)
    if (keyConflict !== undefined) {
        return `Project '${keyConflict}' already exists (conflicts with '${targetName}').`
    }
    if (projectNumber !== undefined) {
        const ignoreKeys = existingName !== undefined ? [existingName, targetName] : [targetName]
        const numConflict = findProjectNumberConflict(guardReg, projectNumber, ignoreKeys)
        if (numConflict !== undefined) {
            return `Project number ${String(projectNumber)} is already assigned to project '${numConflict}'.`
        }
    }
    return undefined
}

export async function recordProjectInitEntry(
    coreApi: GroupApiRecord,
    name: string,
    projectNumber: number | undefined
): Promise<{ success: boolean; message?: string; warning?: string }> {
    const createEntryFn = coreApi['createEntry']
    if (!createEntryFn) {
        return {
            success: true,
            warning: 'createEntry tool is missing. DB init skipped.',
            message: `Project '${name}' registered, but createEntry tool is missing. DB init skipped.`,
        }
    }
    try {
        const res: unknown = await createEntryFn({
            entryType: 'project_decision',
            significanceType: 'architecture',
            content: `Initialized project ${name}`,
            tags: ['project-initialization', 'setup'],
            workspaceId: name,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            trustScore: 1.0,
            impactScore: 0.8,
            autoContext: JSON.stringify({ action: 'register_project', target: name }),
        })
        if (isRecord(res) && res['success'] === false) {
            const dbInitError =
                typeof res['error'] === 'string' && res['error'] !== ''
                    ? res['error']
                    : 'createEntry returned failure'
            mcpLogger.warning('codemode', 'Project initialization entry failed', {
                project: name,
                error: dbInitError,
            })
            return {
                success: true,
                warning: dbInitError,
                message: `Project '${name}' registered, but the initialization journal entry failed: ${dbInitError}`,
            }
        }
        return { success: true, message: `Project '${name}' successfully registered.` }
    } catch (err) {
        const dbInitError = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
        mcpLogger.warning('codemode', 'Project initialization entry failed', {
            project: name,
            error: dbInitError,
        })
        return {
            success: true,
            warning: dbInitError,
            message: `Project '${name}' registered, but the initialization journal entry failed: ${dbInitError}`,
        }
    }
}

export function createGetProjectFn(
    listProjectsFn: () => Promise<unknown>
): (params?: unknown) => Promise<unknown> {
    return async (params?: unknown): Promise<unknown> => {
        try {
            let searchVal: string | number | undefined
            if (typeof params === 'number' || typeof params === 'string') {
                searchVal = params
            } else if (isRecord(params)) {
                const candidate =
                    params['project_number'] ??
                    params['projectNumber'] ??
                    params['id'] ??
                    params['entry_id'] ??
                    params['entryId'] ??
                    params['name'] ??
                    params['workspace_id'] ??
                    params['workspaceId'] ??
                    params['project'] ??
                    params['query']
                if (typeof candidate === 'number' || typeof candidate === 'string') {
                    searchVal = candidate
                }
            }
            if (searchVal !== undefined) {
                const numVal = parsePositiveProjectNumber(searchVal)
                const strVal = String(searchVal).trim().toLowerCase()
                const projects = await listProjectsFn()
                if (isRecord(projects) && projects['success'] === false) {
                    const errCode = typeof projects['code'] === 'string' ? projects['code'] : undefined
                    const errMsg = typeof projects['error'] === 'string' ? projects['error'] : 'Project registry unavailable'
                    throw new Error(errCode !== undefined ? `${errCode}: ${errMsg}` : errMsg)
                }
                if (Array.isArray(projects)) {
                    const exactMatch: unknown = projects.find((p: unknown) => {
                        if (!isRecord(p)) return false
                        if (numVal !== undefined && (p['project_number'] === numVal || p['projectNumber'] === numVal)) {
                            return true
                        }
                        return typeof p['name'] === 'string' && p['name'].toLowerCase() === strVal
                    })
                    if (exactMatch !== undefined) return exactMatch
                }
            }
        } catch (err) {
            const msg = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
            throw new Error(`Project lookup failed: ${msg}`, { cause: err })
        }
        throw new Error(`Project not found: ${JSON.stringify(typeof params === 'string' || typeof params === 'number' ? params : '[object]')}`)
    }
}

/**
 * Normalise a registry map (object or JSON string) into an array of `{ name, ...info }`.
 * [BOUNDARY] When `source` is omitted the startup-mirrored PROJECT_REGISTRY env value is used;
 * runtime mutations propagate via config, never via process.env.
 */
export function parseProjectRegistry(source?: unknown): unknown[] | undefined {
    let parsed: unknown = source
    if (source === undefined || typeof source === 'string') {
        const raw = typeof source === 'string' ? source : process.env['PROJECT_REGISTRY']
        if (raw === undefined || raw.trim() === '') return undefined
        try {
            parsed = JSON.parse(raw)
        } catch (err) {
            mcpLogger.warning('codemode', 'Malformed PROJECT_REGISTRY JSON ignored', {
                error: err instanceof Error ? err.message : String(err),
            })
            return undefined
        }
    }
    if (!isRecord(parsed)) return undefined
    const arr: ProjectArrayItem[] = Object.entries(parsed).map(([name, val]) => {
        const info: ProjectInfo = isRecord(val) ? val : {}
        return {
            ...info,
            name,
            ...(info.project_number !== undefined ? { projectNumber: info.project_number } : {}),
        }
    })
    return arr
}
