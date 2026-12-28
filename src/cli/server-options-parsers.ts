/**
 * Parsers, validators, and precedence helpers for structured server options (project registry,
 * additional team DBs, allowed IO roots). Each throws a descriptive Error on invalid input.
 */

import * as path from 'node:path'
import * as fs from 'node:fs'
import { z } from 'zod'
import type { ProjectRegistryEntry } from '../types/index.js'
import type { ConfigResolver } from '../utils/config-resolver.js'
import type { CatchConfig } from './server-options-groups.js'
import {
    AUDIT_PROFILE_SLUG_RE,
    MAX_AUDIT_MATCHER_KEYS,
    MAX_AUDIT_MATCHER_PREFIXES,
    MAX_AUDIT_PROFILE_ITEMS,
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    isValidProjectPath,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { createNullProtoRecord } from '../utils/type-guards.js'
import { isSafeCliPath } from '../utils/config-file-safety.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from '../utils/path-safety.js'

function isNodeErrorCode(err: unknown, code: string): boolean {
    if (typeof err !== 'object' || err === null || !('code' in err)) return false
    return err.code === code
}

function assertAdditionalTeamDbPathSafe(rawPath: string): void {
    if (
        !isSafeCliPath(rawPath) ||
        rawPath.split(/[\\/]/).includes('..') ||
        hasUncOrWinDevicePrefix(rawPath, []) ||
        hasUnsafeAdsColon(rawPath) ||
        hasWinReservedDeviceSegment(rawPath) ||
        hasTrailingDotOrSpaceSegment(rawPath)
    ) {
        throw new Error(`Invalid additional team DB path: ${rawPath}`)
    }
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

function assertAdditionalTeamDbAncestorsNotSymlink(
    resolvedPath: string,
    lstat: (targetPath: string) => { isSymbolicLink: () => boolean },
    label = 'Additional team DB path'
): void {
    let cur = path.dirname(resolvedPath)
    while (true) {
        const isDarwinRootAlias = process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(cur)
        if (!isDarwinRootAlias) {
            assertAdditionalTeamDbIsNotSymlink(cur, lstat, label)
        }
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
    }
}

/**
 * Reject symlink team-db paths. A missing path is allowed so a database
 * file can be created later. Every other lstat failure propagates.
 */
export function assertAdditionalTeamDbIsNotSymlink(
    resolvedPath: string,
    lstat: (targetPath: string) => { isSymbolicLink: () => boolean },
    label = 'Additional team DB path'
): void {
    let stat: { isSymbolicLink: () => boolean }
    try {
        stat = lstat(resolvedPath)
    } catch (err: unknown) {
        if (isNodeErrorCode(err, 'ENOENT')) return
        throw err
    }
    if (stat.isSymbolicLink()) {
        throw new Error(`${label} cannot be a symlink: ${resolvedPath}`)
    }
}

const PROJECT_REGISTRY_SCHEMA = z.record(
    z.string().max(255),
    z
        .object({
            path: z.string().min(1).max(4096),
            project_number: z.number().optional(),
            audit_profile: z
                .array(z.string().regex(AUDIT_PROFILE_SLUG_RE))
                .min(1)
                .max(MAX_AUDIT_PROFILE_ITEMS)
                .optional(),
            audit_matchers: z
                .record(
                    z.string().regex(AUDIT_PROFILE_SLUG_RE),
                    z.array(z.string().min(1).max(512)).min(1).max(MAX_AUDIT_MATCHER_PREFIXES)
                )
                .optional(),
        })
        .strict()
)
const ADDITIONAL_TEAM_DBS_SCHEMA = z.record(z.string().min(1).max(255), z.string().min(1).max(4096))

function resolveValidatedProjectPath(key: string, entryPath: string): string {
    if (!path.isAbsolute(entryPath)) throw new Error(`Project registry path must be an absolute path: ${entryPath}`)
    if (!isValidProjectPath(entryPath)) {
        throw new Error(`Invalid or unsafe project registry path for '${key}': ${entryPath}`)
    }
    const resolvedPath = path.resolve(entryPath)
    assertAdditionalTeamDbAncestorsNotSymlink(resolvedPath, fs.lstatSync, 'Project registry path')
    let stat: fs.Stats | undefined
    try {
        stat = fs.lstatSync(resolvedPath)
    } catch (e) {
        if (!isNodeErrorCode(e, 'ENOENT')) {
            throw new Error(`Project registry path error: ${resolvedPath}`, { cause: e })
        }
    }
    if (stat !== undefined) {
        if (stat.isSymbolicLink()) throw new Error(`Project registry path cannot be a symlink: ${resolvedPath}`)
        if (!stat.isDirectory()) throw new Error(`Project registry path is not a directory: ${resolvedPath}`)
    }
    return resolvedPath
}

function assertNoForbiddenRawRegistryKeys(safeParsed: unknown): void {
    if (safeParsed === null || typeof safeParsed !== 'object' || Array.isArray(safeParsed)) return
    for (const rawKey of Object.keys(safeParsed)) {
        if (isForbiddenProjectKey(rawKey)) {
            throw new Error(`Invalid project registry key: '${rawKey}'`)
        }
        const rawEntry: unknown = Reflect.get(safeParsed, rawKey)
        if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
        const rawMatchers: unknown = Reflect.get(rawEntry, 'audit_matchers')
        if (rawMatchers === null || typeof rawMatchers !== 'object' || Array.isArray(rawMatchers)) continue
        for (const matcherKey of Object.keys(rawMatchers)) {
            if (isForbiddenProjectKey(matcherKey)) {
                throw new Error(`Invalid audit_matchers key: '${matcherKey}'`)
            }
        }
    }
}

/** Validate and normalise a project registry object without mutating process.env. */
export function validateProjectRegistryObject(
    raw: unknown,
    options?: { rejectBlank?: boolean }
): Record<string, ProjectRegistryEntry> | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string' && raw.trim() === '') {
        if (options?.rejectBlank === true || raw !== '') {
            throw new Error('PROJECT_REGISTRY cannot be empty or whitespace.')
        }
        return undefined
    }
    if (typeof raw === 'string' && raw.length > 51200) throw new Error('PROJECT_REGISTRY environment variable exceeds size limit (50KB)')
    try {
        const safeParsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
        // [INVARIANT] Reject forbidden raw keys before PROJECT_REGISTRY_SCHEMA.parse because Zod v4 z.record() silently strips own __proto__.
        assertNoForbiddenRawRegistryKeys(safeParsed)
        const validated: Record<string, ProjectRegistryEntry> = PROJECT_REGISTRY_SCHEMA.parse(safeParsed)
        const out = createNullProtoRecord<ProjectRegistryEntry>()
        const seenLowerKeys = new Map<string, string>()
        const seenProjectNumbers = new Map<number, string>()
        for (const key of Object.keys(validated)) {
            if (isForbiddenProjectKey(key)) {
                throw new Error(`Invalid project registry key: '${key}'`)
            }
            const lowerKey = key.trim().toLowerCase()
            const keyConflict = seenLowerKeys.get(lowerKey)
            if (keyConflict !== undefined) {
                throw new Error(`Duplicate project registry key '${key}' conflicts with '${keyConflict}'`)
            }
            seenLowerKeys.set(lowerKey, key)
            const entry = validated[key]
            if (entry === undefined) continue
            out[key] = entry
            if (entry.audit_profile !== undefined) {
                const normalizedProfile = parseAuditProfileArray(entry.audit_profile)
                if (normalizedProfile === undefined) {
                    throw new Error(
                        `Invalid audit_profile for project '${key}': expected 1..${String(MAX_AUDIT_PROFILE_ITEMS)} lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/`
                    )
                }
                entry.audit_profile = normalizedProfile
            }
            if (entry.audit_matchers !== undefined) {
                const normalizedMatchers = parseAuditMatchersRecord(entry.audit_matchers)
                if (normalizedMatchers === undefined) {
                    throw new Error(
                        `Invalid audit_matchers for project '${key}': expected 1..${String(MAX_AUDIT_MATCHER_KEYS)} non-core audit slugs mapped to 1..${String(MAX_AUDIT_MATCHER_PREFIXES)} repo-relative POSIX path prefixes`
                    )
                }
                entry.audit_matchers = normalizedMatchers
            }
            if (entry.project_number !== undefined) {
                if (parsePositiveProjectNumber(entry.project_number) === undefined) {
                    throw new Error(`Invalid project_number for project '${key}': expected a positive safe integer`)
                }
                const numConflict = seenProjectNumbers.get(entry.project_number)
                if (numConflict !== undefined) {
                    throw new Error(`Duplicate project_number ${String(entry.project_number)} in project '${key}' conflicts with '${numConflict}'`)
                }
                seenProjectNumbers.set(entry.project_number, key)
            }
            if (entry.path) entry.path = resolveValidatedProjectPath(key, entry.path)
            Object.freeze(entry)
        }
        return Object.freeze(out)
    } catch (e: unknown) {
        throw new Error(`Failed to parse PROJECT_REGISTRY: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
    }
}

/** Validate ADDITIONAL_TEAM_DBS (label -> absolute path, no symlinks). */
export function parseAdditionalTeamDbsOption(
    raw: unknown,
    options?: { rejectBlank?: boolean }
): Record<string, string> | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string' && raw.trim() === '') {
        if (options?.rejectBlank === true || raw !== '') {
            throw new Error('Failed to parse ADDITIONAL_TEAM_DBS: value cannot be empty or whitespace.')
        }
        return undefined
    }
    if (typeof raw === 'string' && raw.length > 51200) throw new Error('ADDITIONAL_TEAM_DBS exceeds size limit')
    try {
        const safeParsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (typeof safeParsed === 'object' && safeParsed !== null && !Array.isArray(safeParsed)) {
            for (const rawKey of Object.keys(safeParsed)) {
                if (isForbiddenProjectKey(rawKey) || rawKey.trim() === '') {
                    throw new Error(`Invalid additional team DB label: '${rawKey}'.`)
                }
            }
        }
        const validated = ADDITIONAL_TEAM_DBS_SCHEMA.parse(safeParsed)
        const out = createNullProtoRecord<string>()
        for (const [label, dbPath] of Object.entries(validated)) {
            if (isForbiddenProjectKey(label) || label.trim() === '') {
                throw new Error(`Invalid additional team DB label: '${label}'.`)
            }
            if (!path.isAbsolute(dbPath)) throw new Error(`Additional team DB path must be absolute: ${dbPath}`)
            assertAdditionalTeamDbPathSafe(dbPath)
            const resolvedPath = path.resolve(dbPath)
            assertAdditionalTeamDbPathSafe(resolvedPath)
            assertAdditionalTeamDbAncestorsNotSymlink(resolvedPath, (targetPath) => fs.lstatSync(targetPath))
            assertAdditionalTeamDbIsNotSymlink(resolvedPath, (targetPath) => fs.lstatSync(targetPath))
            out[label] = resolvedPath
        }
        return Object.freeze(out)
    } catch (e) {
        throw new Error(`Failed to parse ADDITIONAL_TEAM_DBS: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
    }
}

/** Validate ALLOWED_IO_ROOTS (JSON array or comma-separated list of absolute paths). */
export function parseAllowedIoRootsOption(
    raw: unknown,
    options?: { rejectBlank?: boolean }
): string[] | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string' && raw.trim() === '') {
        if (options?.rejectBlank === true || raw !== '') {
            throw new Error('Invalid ALLOWED_IO_ROOTS configuration: value cannot be empty or whitespace.')
        }
        return undefined
    }
    if (typeof raw === 'string' && raw.length > 51200) throw new Error('ALLOWED_IO_ROOTS configuration exceeds size limit (50KB)')
    try {
        let parsed: unknown = raw
        if (typeof raw === 'string') {
            if (raw.trim().startsWith('[')) {
                parsed = JSON.parse(raw)
            } else {
                if (PROJECT_KEY_CONTROL_CHAR_RE.test(raw)) {
                    throw new Error('Invalid path syntax in ALLOWED_IO_ROOTS')
                }
                const items = raw
                    .split(',')
                    .map((s) => s.replace(/^ +| +$/g, ''))
                    .filter(Boolean)
                if (items.length === 0) {
                    throw new Error('Must contain at least one absolute path')
                }
                parsed = items
            }
        }
        if (Array.isArray(parsed)) {
            if (parsed.length === 0 && options?.rejectBlank === true) {
                throw new Error('Must contain at least one absolute path')
            }
            const validPaths: string[] = []
            for (const p of parsed) {
                if (typeof p !== 'string' || p.length === 0 || p.length > 4096 || !path.isAbsolute(p)) {
                    throw new Error('All paths must be absolute and at most 4096 characters')
                }
                if (
                    !isSafeCliPath(p) ||
                    p.split(/[\\/]/).includes('..') ||
                    hasUncOrWinDevicePrefix(p, []) ||
                    hasUnsafeAdsColon(p) ||
                    hasWinReservedDeviceSegment(p) ||
                    hasTrailingDotOrSpaceSegment(p)
                ) {
                    throw new Error('Invalid path syntax in ALLOWED_IO_ROOTS')
                }
                validPaths.push(p)
            }
            return validPaths
        }
        throw new Error('Must be an array of absolute paths')
    } catch (e: unknown) {
        throw new Error(`Invalid ALLOWED_IO_ROOTS configuration: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
    }
}

/** Validate a normalized [0, 1] importance threshold option. */
export function parseImportanceThresholdOption(
    val: unknown,
    name: string,
    fallback: number,
    options?: { rejectBlank?: boolean }
): number {
    if (val === undefined || val === null) return fallback
    let num: number
    if (typeof val === 'number') {
        num = Object.is(val, -0) ? 0 : val
    } else if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed === '') {
            if (options?.rejectBlank === true) {
                throw new Error(
                    `Invalid ${name} ''. Expected a finite number between 0 and 1.`
                )
            }
            return fallback
        }
        // [INVARIANT] Match `parseBriefingConfigValue` canonical non-negative decimal syntax (reject `.5`, `00.5`, `-0`, `-0.0`).
        num = /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN
    } else {
        num = Number.NaN
    }
    if (!Number.isFinite(num) || num < 0 || num > 1) {
        const display =
            typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
                ? String(val)
                : typeof val
        throw new Error(
            `Invalid ${name} '${display}'. Expected a finite number between 0 and 1.`
        )
    }
    return num
}

/** Validate and normalize a CLI log level option. */
export function parseLogLevelOption(
    raw: unknown
): 'debug' | 'info' | 'warning' | 'error' | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') {
        throw new Error(`Invalid log level type '${typeof raw}'. Use debug, info, warning, or error.`)
    }
    const str = raw.trim()
    if (str === '') {
        throw new Error("Invalid blank log level ''. Use debug, info, warning, or error.")
    }
    if (str === 'debug' || str === 'info' || str === 'warning' || str === 'error') return str
    throw new Error(`Invalid log level '${str}'. Use debug, info, warning, or error.`)
}

/**
 * Clear a lower-precedence project number when a higher-precedence workspace override selects `'default'`,
 * a workspace mapped to another project number, or a workspace differing from another project's ID.
 */
export function resolveUnconflictedDefaultProject(
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined,
    projectRegistry: Record<string, ProjectRegistryEntry> | undefined,
    workspaceOverridesProject: boolean,
    projectOverridesWorkspace: boolean
): number | undefined {
    if (
        !workspaceOverridesProject ||
        projectOverridesWorkspace ||
        defaultWorkspaceId === undefined ||
        defaultProjectNumber === undefined
    ) {
        return defaultProjectNumber
    }
    const lowerWs = defaultWorkspaceId.trim().toLowerCase()
    if (lowerWs === 'default') return undefined
    const entries = projectRegistry !== undefined ? Object.entries(projectRegistry) : []
    const matched = entries.find(([key]) => key.trim().toLowerCase() === lowerWs)
    if (matched !== undefined) {
        const regNum = matched[1].project_number
        if (regNum !== undefined && regNum !== null) {
            return regNum !== defaultProjectNumber ? undefined : defaultProjectNumber
        }
    }
    const collidesOther = entries.some(
        ([key, entry]) => key.trim().toLowerCase() !== lowerWs && entry.project_number === defaultProjectNumber
    )
    return collidesOther ? undefined : defaultProjectNumber
}

/**
 * Clear a lower-precedence workspace ID when a higher-precedence project override selects
 * a project registered to another workspace or conflicting with a workspace's registered number.
 */
export function resolveUnconflictedDefaultWorkspace(
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined,
    projectRegistry: Record<string, ProjectRegistryEntry> | undefined,
    workspaceOverridesProject: boolean,
    projectOverridesWorkspace: boolean
): string | undefined {
    if (
        !projectOverridesWorkspace ||
        workspaceOverridesProject ||
        defaultWorkspaceId === undefined ||
        defaultProjectNumber === undefined
    ) {
        return defaultWorkspaceId
    }
    const lowerWs = defaultWorkspaceId.trim().toLowerCase()
    const entries = projectRegistry !== undefined ? Object.entries(projectRegistry) : []
    const matched = entries.find(([key]) => key.trim().toLowerCase() === lowerWs)
    if (matched !== undefined) {
        const regNum = matched[1].project_number
        if (regNum !== undefined && regNum !== null) {
            return regNum !== defaultProjectNumber ? undefined : defaultWorkspaceId
        }
    }
    const collidesOther = entries.some(
        ([key, entry]) => key.trim().toLowerCase() !== lowerWs && entry.project_number === defaultProjectNumber
    )
    return collidesOther ? undefined : defaultWorkspaceId
}

const transportSchema = z.enum(['stdio', 'http'])

/** Resolve CLI/env/config transport precedence with explicit CLI and `TRANSPORT` env priority over config booleans. */
export function resolveTransportOption(resolver: ConfigResolver, catchConfig: CatchConfig): 'stdio' | 'http' {
    return catchConfig((): 'stdio' | 'http' => {
        if (resolver.isCliProvided('http') && resolver.resolveBool('http') === true) return 'http'
        if (resolver.isCliProvided('stdio') && resolver.resolveBool('stdio') === true) return 'stdio'
        const envTransport = (resolver.env ?? process.env)['TRANSPORT']?.trim()
        const raw = resolver.isCliProvided('transport')
            ? resolver.resolveString('transport')
            : envTransport !== undefined && envTransport !== ''
              ? envTransport
              : undefined
        if (raw === undefined) {
            if (resolver.resolveBool('http')) return 'http'
            if (resolver.resolveBool('stdio')) return 'stdio'
        }
        const cand = raw ?? resolver.resolveString('transport', 'TRANSPORT') ?? 'stdio'
        const parsed = transportSchema.safeParse(cand)
        if (!parsed.success) {
            throw new Error(`Invalid transport '${cand}'. Use 'stdio' or 'http'.`)
        }
        return parsed.data
    }, 'stdio')
}
