/**
 * [INTENT] Pure error builders, `audit_profile`/`audit_matchers` validators, and null-prototype
 * registry entry parsers shared by admin project read and mutation tools.
 */

import type { ProjectRegistryEntry } from '../../../types/index.js'
import {
    MAX_AUDIT_MATCHER_KEYS,
    MAX_AUDIT_MATCHER_PREFIXES,
    MAX_AUDIT_PROFILE_ITEMS,
    PROJECT_KEY_CONTROL_CHAR_RE,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../../utils/project-registry-guards.js'
import { PROTOTYPE_POLLUTION_KEYS, createNullProtoRecord, isRecord } from '../../../utils/type-guards.js'

export type RawRegistryEntry = ProjectRegistryEntry & { id?: number; description?: string }
export type RawRegistry = Record<string, RawRegistryEntry>
export type RegistryMap = Record<string, ProjectRegistryEntry>

export interface RegistryKeyChange {
    from: string
    to?: string | undefined
    previousProjectNumber?: number | undefined
    projectNumber?: number | null | undefined
}

export function projectValidationError(
    error: string,
    suggestion = 'Check project parameters and try again.'
): Record<string, unknown> {
    return {
        success: false,
        error,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        suggestion,
        recoverable: true,
    }
}

export function projectInvalidNameError(rawName: string): Record<string, unknown> {
    const detail = PROJECT_KEY_CONTROL_CHAR_RE.test(rawName)
        ? 'Invalid project name: project names must not contain control characters.'
        : `Invalid project name: '${rawName}'`
    return projectValidationError(
        detail,
        'Provide a non-empty project name other than "*" or reserved keys.'
    )
}

export function projectInvalidPathError(
    rawPath: string,
    suggestion: string
): Record<string, unknown> {
    const detail = PROJECT_KEY_CONTROL_CHAR_RE.test(rawPath)
        ? 'Invalid or unsafe project path: project paths must not contain control characters.'
        : `Invalid or unsafe project path: '${rawPath}'`
    return projectValidationError(detail, suggestion)
}

export function projectNotFoundError(name: string): Record<string, unknown> {
    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: Project not found: '${name}'`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        suggestion:
            'Call list_projects (or mj.admin.listProjects()) to verify the project name or project_number and try again.',
        recoverable: true,
    }
}

export function projectConflictError(error: string): Record<string, unknown> {
    return {
        success: false,
        error,
        code: 'CONFLICT',
        category: 'conflict',
        suggestion:
            'Use update_project to modify the existing project or choose a unique project name and project_number.',
        recoverable: true,
    }
}

export function validateOptionalAuditProfile(
    raw: readonly string[] | null | undefined
): { profile?: string[]; clear?: boolean; error?: Record<string, unknown> } {
    if (raw === undefined) return {}
    if (raw === null) return { clear: true }
    const parsed = parseAuditProfileArray(raw)
    if (parsed === undefined) {
        return {
            error: projectValidationError(
                `Invalid audit_profile: expected 1..${String(MAX_AUDIT_PROFILE_ITEMS)} lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/.`,
                'Pass 1..32 lowercase hyphenated audit slugs (e.g. ["doc-audit", "briefing-audit"]).'
            ),
        }
    }
    return { profile: parsed }
}

export function validateOptionalAuditMatchers(
    raw: Readonly<Record<string, readonly string[]>> | null | undefined
): { matchers?: Record<string, string[]>; clear?: boolean; error?: Record<string, unknown> } {
    if (raw === undefined) return {}
    if (raw === null) return { clear: true }
    const parsed = parseAuditMatchersRecord(raw)
    if (parsed === undefined) {
        return {
            error: projectValidationError(
                `Invalid audit_matchers: expected 1..${String(MAX_AUDIT_MATCHER_KEYS)} non-core audit slugs mapped to 1..${String(MAX_AUDIT_MATCHER_PREFIXES)} repo-relative POSIX path prefixes.`,
                'Pass non-core audit_profile slugs mapped to relative POSIX paths (no wildcards, "..", or Big Four slugs).'
            ),
        }
    }
    return { matchers: parsed }
}

function toRawRegistryEntry(val: unknown): RawRegistryEntry | undefined {
    if (!isRecord(val)) return undefined
    const entry: RawRegistryEntry = {
        path: typeof val['path'] === 'string' ? val['path'] : '',
    }
    for (const k in val) {
        if (!Object.hasOwn(val, k)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(k)) continue
        if (
            k === 'path' ||
            k === 'project_number' ||
            k === 'id' ||
            k === 'description' ||
            k === 'audit_profile' ||
            k === 'audit_matchers'
        ) {
            continue
        }
        Object.defineProperty(entry, k, {
            value: val[k],
            enumerable: true,
            writable: true,
            configurable: true,
        })
    }
    if (
        typeof val['project_number'] === 'number' &&
        Number.isSafeInteger(val['project_number']) &&
        val['project_number'] > 0
    ) {
        entry.project_number = val['project_number']
    }
    if (typeof val['id'] === 'number') {
        entry.id = val['id']
        if (entry.project_number === undefined && Number.isSafeInteger(val['id']) && val['id'] > 0) {
            entry.project_number = val['id']
        }
    }
    if (typeof val['description'] === 'string') entry.description = val['description']
    const profile = parseAuditProfileArray(val['audit_profile'])
    if (profile !== undefined) entry.audit_profile = profile
    const matchers = parseAuditMatchersRecord(val['audit_matchers'])
    if (matchers !== undefined) entry.audit_matchers = matchers
    return entry
}

export function readRegistryObject(value: unknown): RawRegistry | undefined {
    if (!isRecord(value)) return undefined
    const out: RawRegistry = createNullProtoRecord<RawRegistryEntry>()
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const parsed = toRawRegistryEntry(value[key])
        if (parsed !== undefined) {
            out[key] = parsed
        }
    }
    return out
}
