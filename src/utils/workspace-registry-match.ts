/**
 * [BOUNDARY] Pure in-memory project registry matching and scope pairing.
 * Must remain free of filesystem, config-loader, `yaml`, and `zod` imports so
 * Code Mode workers (`dist/worker-script.js`) bundle zero external dependencies.
 */

import type { ProjectRegistryEntry } from '../types/index.js'
import { ValidationError } from '../types/errors.js'
import { PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import {
    cwdMatchesRegistryPath,
    findBestMatchingPathEntry,
    hasInvalidRepoPathSegments,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from './workspace-registry-paths.js'

export interface ResolutionInput {
    workspace_id?: string | undefined
    project_number?: number | undefined
    content?: string | undefined
    tags?: string[] | undefined
    preferCwdOverKeywords?: boolean | undefined
}

export interface ResolvedContext {
    workspaceId: string
    projectNumber: number | undefined
}

export interface RegistryEntry {
    path?: string | undefined
    project_number?: number | undefined
    audit_profile?: readonly string[] | undefined
    audit_matchers?: Readonly<Record<string, readonly string[]>> | undefined
}

export type ProjectRegistry = Record<string, Pick<ProjectRegistryEntry, 'project_number'>>

/** Placeholder registry keys that must never be matched as real projects by keyword. */
const SENTINEL_PROJECT_KEYS: readonly string[] = ['default', 'test']

const FORBIDDEN_PROJECT_KEYS = PROTOTYPE_POLLUTION_KEYS

export {
    cwdMatchesRegistryPath,
    findBestMatchingPathEntry,
    hasInvalidRepoPathSegments,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
}

/** Return true when a workspace/registry key is empty, overlong (>255), wildcard, control-char tainted, or a prototype pollution key. */
export function isForbiddenProjectKey(key: string): boolean {
    const trimmed = key.trim()
    return (
        key.length > MAX_WORKSPACE_ID_LENGTH ||
        trimmed === '' ||
        trimmed === '*' ||
        FORBIDDEN_PROJECT_KEYS.has(trimmed) ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(key)
    )
}

/** Trim and reject forbidden (`''`, `'*'`, prototype-pollution, control-char, >255) default workspace IDs. */
export function sanitizeDefaultWorkspaceId(raw: string | undefined): string | undefined {
    return raw !== undefined && !isForbiddenProjectKey(raw) ? raw.trim() : undefined
}

export const PROJECT_KEYWORD_ALIASES: Record<string, string[]> = {
    'db-mcp': [
        'sqlite',
        'sqlite3',
        'sqlite-mcp',
        'sqlite_mcp',
        'better-sqlite3',
        'better_sqlite3',
        'db-mcp',
        'db_mcp',
        'sqlite_create_view',
        'sqlite_query',
        'sqlite_exec',
        'sqlite_execute_code',
    ],
    'mysql-mcp': [
        'mysql',
        'mysql-mcp',
        'mysql_mcp',
        'mariadb',
        'mysqlsh',
        'proxysql',
        'mysql-router',
        'mysqlrouter',
        'innodb',
    ],
    'postgres-mcp': ['postgres', 'postgresql', 'postgres-mcp', 'postgres_mcp', 'pgvector'],
    'memory-journal-mcp': [
        'memory-journal',
        'memory-journal-mcp',
        'memory_journal',
        'memory_journal_mcp',
        'memoryjournal',
    ],
}

interface RegistryLookupIndex {
    byLower: Map<string, string>
    bySlug: Map<string, string | null>
    byProjectNumber: Map<number, string[]>
    sortedNonSentinelEntries: readonly [string, RegistryEntry][]
}

const REGISTRY_INDEX_CACHE = new WeakMap<object, RegistryLookupIndex>()

function getRegistryLookupIndex(
    registry: Record<string, RegistryEntry | undefined>
): RegistryLookupIndex {
    const cached = Object.isFrozen(registry) ? REGISTRY_INDEX_CACHE.get(registry) : undefined
    if (cached !== undefined) {
        return cached
    }
    const byLower = new Map<string, string>()
    const bySlug = new Map<string, string | null>()
    const byProjectNumber = new Map<number, string[]>()
    const nonSentinelEntries: [string, RegistryEntry][] = []
    for (const key in registry) {
        if (!Object.hasOwn(registry, key)) continue
        const entry = registry[key]
        const lower = key.toLowerCase()
        if (!byLower.has(lower)) byLower.set(lower, key)
        const slug = lower.replace(/_/g, '-')
        bySlug.set(slug, bySlug.has(slug) ? null : key)
        const projNum = entry?.project_number
        if (typeof projNum === 'number') {
            const list = byProjectNumber.get(projNum)
            if (list !== undefined) list.push(key)
            else byProjectNumber.set(projNum, [key])
        }
        if (entry !== undefined && !SENTINEL_PROJECT_KEYS.includes(lower)) {
            nonSentinelEntries.push([key, entry])
        }
    }
    nonSentinelEntries.sort(([a], [b]) => b.length - a.length)
    const index: RegistryLookupIndex = {
        byLower,
        bySlug,
        byProjectNumber,
        sortedNonSentinelEntries: nonSentinelEntries,
    }
    if (Object.isFrozen(registry)) {
        REGISTRY_INDEX_CACHE.set(registry, index)
    }
    return index
}

function matchKeyCaseInsensitive(
    candidate: string,
    registry: Record<string, RegistryEntry | undefined>
): string | undefined {
    return exactRegistryKey(candidate, registry)
}

const KEYWORD_ALIAS_TO_CANONICAL: ReadonlyMap<string, string> = (() => {
    const map = new Map<string, string>()
    for (const [canonicalKey, aliases] of Object.entries(PROJECT_KEYWORD_ALIASES)) {
        for (const alias of aliases) {
            const lower = alias.toLowerCase()
            if (!map.has(lower)) map.set(lower, canonicalKey)
        }
    }
    return map
})()

function matchAliasInTable(
    tokenLower: string,
    registry: Record<string, RegistryEntry | undefined>
): string | undefined {
    const canonicalKey = KEYWORD_ALIAS_TO_CANONICAL.get(tokenLower)
    if (canonicalKey === undefined) return undefined
    return matchKeyCaseInsensitive(canonicalKey, registry)
}

export function findCanonicalRegistryKey(
    aliasOrKey: string,
    registry?: Record<string, RegistryEntry | undefined>,
    options?: { allowKeywordAliases?: boolean | undefined }
): string | undefined {
    const lower = aliasOrKey.toLowerCase().trim()
    if (registry === undefined || lower === '') return undefined
    const direct = matchKeyCaseInsensitive(lower, registry)
    if (direct !== undefined) return direct
    if (options?.allowKeywordAliases === true) return matchAliasInTable(lower, registry)
    return undefined
}

const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g
const KEY_ALIASES_CACHE_MAX = 256
const ALIAS_REGEX_CACHE_MAX = 512
const keyAliasesCache = new Map<string, readonly string[]>()
const aliasRegexCache = new Map<string, RegExp>()

function getCompiledAliasRegex(alias: string): RegExp {
    const cached = aliasRegexCache.get(alias)
    if (cached) return cached
    const escapedAlias = alias.replace(REGEX_ESCAPE_RE, '\\$&')
    const postBoundary = alias.includes('_') ? '(?:$|[^a-zA-Z0-9_-])' : '(?:$|[^a-zA-Z0-9-])'
    const preBoundary = alias.includes('_') ? '(?:^|[^a-zA-Z0-9_-])' : '(?:^|[^a-zA-Z0-9-])'
    const regex = new RegExp(`${preBoundary}${escapedAlias}${postBoundary}`)
    if (aliasRegexCache.size >= ALIAS_REGEX_CACHE_MAX) aliasRegexCache.clear()
    aliasRegexCache.set(alias, regex)
    return regex
}

function collectAliasesForKey(key: string): readonly string[] {
    const cached = keyAliasesCache.get(key)
    if (cached) return cached

    const keyLower = key.toLowerCase()
    const derived = [keyLower, keyLower.replace(/_/g, '-'), keyLower.replace(/-/g, '_')]
    for (const suffix of ['-worker', '_worker']) {
        if (keyLower.endsWith(suffix) && keyLower.length > suffix.length) {
            const stem = keyLower.slice(0, -suffix.length)
            derived.push(stem, stem.replace(/_/g, '-'), stem.replace(/-/g, '_'))
        }
    }
    const directAliases = Object.hasOwn(PROJECT_KEYWORD_ALIASES, key)
        ? (PROJECT_KEYWORD_ALIASES[key] ?? [])
        : []
    const matchedAliases = new Set<string>([
        ...derived,
        ...directAliases.map((a) => a.toLowerCase()),
    ])
    for (const [canonicalKey, aliases] of Object.entries(PROJECT_KEYWORD_ALIASES)) {
        if (canonicalKey.toLowerCase() === keyLower) {
            for (const alias of aliases) matchedAliases.add(alias.toLowerCase())
        }
    }
    const sorted = Array.from(matchedAliases).sort((a, b) => b.length - a.length)
    if (keyAliasesCache.size >= KEY_ALIASES_CACHE_MAX) keyAliasesCache.clear()
    keyAliasesCache.set(key, sorted)
    return sorted
}

function contentMatchesAnyAlias(contentLower: string, sortedAliases: readonly string[]): boolean {
    if (contentLower.length === 0) return false
    for (const alias of sortedAliases) {
        if (alias.length < 2) continue
        if (!contentLower.includes(alias)) continue
        if (getCompiledAliasRegex(alias).test(contentLower)) return true
    }
    return false
}

export function matchRegistryByTagsOrContent(
    input: ResolutionInput,
    registry: Record<string, RegistryEntry>
): ResolvedContext | undefined {
    // [INTENT] Longest keys first so composite projects win over their prefixes.
    const sortedEntries = getRegistryLookupIndex(registry).sortedNonSentinelEntries
    if (sortedEntries.length === 0) return undefined
    const hasTags = input.tags !== undefined && input.tags.length > 0
    const hasContent = input.content !== undefined && input.content.length > 0
    if (!hasTags && !hasContent) return undefined

    const tagTokens = new Set<string>()
    if (hasTags && input.tags !== undefined) {
        for (const rawTag of input.tags) {
            const tag = rawTag.toLowerCase().trim()
            tagTokens.add(tag)
            for (const part of tag.split(/[-_:.]+/)) {
                if (part.length >= 2) tagTokens.add(part)
            }
        }
    }
    let contentLower: string | undefined

    for (const [key, entry] of sortedEntries) {
        const matchedAliases = collectAliasesForKey(key)
        if (matchedAliases.some((a) => tagTokens.has(a))) {
            return { workspaceId: key, projectNumber: entry.project_number ?? input.project_number }
        }
        if (hasContent && input.content !== undefined) {
            contentLower ??= input.content.toLowerCase()
            if (contentMatchesAnyAlias(contentLower, matchedAliases)) {
                return { workspaceId: key, projectNumber: entry.project_number ?? input.project_number }
            }
        }
    }
    return undefined
}

export function findWorkspaceByProjectNumber(
    projNum: number,
    registry: Record<string, RegistryEntry> | undefined
): string | undefined {
    return workspaceForProject(projNum, registry)
}

/** A named registry workspace. `*`, `default`, and blanks are not registry keys. */
export function concreteWorkspace(workspaceId: string | undefined): string | undefined {
    if (workspaceId === undefined) return undefined
    const trimmed = workspaceId.trim()
    if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'default') return undefined
    return trimmed
}

function persistedWorkspace(workspaceId: string | undefined): string | undefined {
    if (workspaceId === undefined) return undefined
    const trimmed = workspaceId.trim()
    if (trimmed === '' || trimmed === '*') return undefined
    return trimmed
}

export function exactRegistryKey(
    workspaceId: string,
    registry: Record<string, RegistryEntry | undefined> | undefined
): string | undefined {
    if (registry === undefined) return undefined
    const idx = getRegistryLookupIndex(registry)
    const lower = workspaceId.toLowerCase()
    const exact = idx.byLower.get(lower)
    if (exact !== undefined) return exact
    const slugMatch = idx.bySlug.get(lower.replace(/_/g, '-'))
    return slugMatch ?? undefined
}

export function workspacesForProject(
    projectNumber: number,
    registry: ProjectRegistry | undefined
): string[] {
    if (registry === undefined) return []
    const matches = getRegistryLookupIndex(registry).byProjectNumber.get(projectNumber)
    return matches !== undefined ? [...matches] : []
}

export function uniqueWorkspaceForProject(
    projectNumber: number,
    registry: ProjectRegistry | undefined
): string | undefined {
    if (registry === undefined) return undefined
    const matches = getRegistryLookupIndex(registry).byProjectNumber.get(projectNumber)
    return matches?.length === 1 ? matches[0] : undefined
}

export function workspaceForProject(
    projectNumber: number,
    registry: ProjectRegistry | undefined
): string | undefined {
    if (registry === undefined) return undefined
    const matches = getRegistryLookupIndex(registry).byProjectNumber.get(projectNumber)
    if (matches === undefined || matches.length === 0) return undefined
    if (matches.length > 1) {
        throw new ValidationError(
            `project_number ${String(projectNumber)} is registered to more than one workspace.`,
            { projectNumber }
        )
    }
    return matches[0]
}

function suppliedProject(projectNumber: number | null | undefined): number | undefined {
    if (
        typeof projectNumber !== 'number' ||
        !Number.isSafeInteger(projectNumber) ||
        projectNumber < 0
    ) {
        return undefined
    }
    return projectNumber
}

export function pairStoredScope(
    workspaceId: string | undefined,
    projectNumber: number | null | undefined,
    registry: ProjectRegistry | undefined
): { workspaceId: string | undefined; projectNumber: number | null | undefined } {
    if (workspaceId !== undefined && !isUntaintedBlankString(workspaceId)) {
        const trimmedWs = workspaceId.trim()
        if (
            workspaceId.length > MAX_WORKSPACE_ID_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(workspaceId) ||
            (trimmedWs !== '*' && isForbiddenProjectKey(workspaceId))
        ) {
            const safeWs = Array.from(trimmedWs)
                .filter((ch) => {
                    const code = ch.charCodeAt(0)
                    return code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f) && code !== 0x2028 && code !== 0x2029
                })
                .join('')
                .slice(0, 64)
            throw new ValidationError(`Invalid workspace_id '${safeWs}'.`, {
                workspaceId,
            })
        }
    }
    const concrete = persistedWorkspace(workspaceId)
    const key = concrete !== undefined ? exactRegistryKey(concrete, registry) : undefined
    const registryProject = key !== undefined ? registry?.[key]?.project_number : undefined
    const supplied = suppliedProject(projectNumber)

    if (key !== undefined && registryProject !== undefined) {
        if (supplied !== undefined && supplied !== registryProject) {
            throw new ValidationError(
                `workspace '${key}' uses project_number ${String(registryProject)}, not ${String(supplied)}.`,
                { workspaceId: key, projectNumber: supplied }
            )
        }
        return {
            workspaceId: key,
            projectNumber: registryProject,
        }
    }

    const owner = supplied !== undefined ? workspaceForProject(supplied, registry) : undefined
    if (concrete !== undefined && owner !== undefined && key?.toLowerCase() !== owner.toLowerCase()) {
        throw new ValidationError(
            `project_number ${String(supplied)} belongs to workspace '${owner}', not '${concrete}'.`,
            { workspaceId: concrete, projectNumber: supplied }
        )
    }

    const pairedProject = supplied ?? registryProject
    return {
        workspaceId: key ?? concrete,
        projectNumber: pairedProject,
    }
}

export function alignedProjectFilter(
    workspaceId: string,
    requested: number | undefined,
    registry: ProjectRegistry | undefined
): number | undefined {
    if (requested === undefined || !Number.isFinite(requested)) return undefined
    const trimmed = workspaceId.trim()
    if (trimmed === '' || trimmed === '*') return requested
    const paired = pairStoredScope(trimmed, requested, registry)
    return typeof paired.projectNumber === 'number' && Number.isFinite(paired.projectNumber)
        ? paired.projectNumber
        : requested
}

/**
 * [INVARIANT] Registered-only case folding for tenant/workspace scope comparisons:
 * `'default'` and registered registry keys fold case-insensitively; unregistered
 * non-`'default'` workspace IDs must match exact case-sensitively to align with SQLite `BINARY` collation.
 */
export function sameWorkspaceScope(
    a: string,
    b: string,
    registry?: Record<string, RegistryEntry | undefined>
): boolean {
    const ta = a.trim()
    const tb = b.trim()
    if (ta.toLowerCase() === 'default' && tb.toLowerCase() === 'default') return true
    const regA = findCanonicalRegistryKey(ta, registry)
    const regB = findCanonicalRegistryKey(tb, registry)
    if (regA !== undefined && regB !== undefined) {
        return regA.toLowerCase() === regB.toLowerCase()
    }
    if (regA !== undefined || regB !== undefined) return false
    return ta === tb
}
