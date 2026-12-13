/**
 * Uniform batch-item scope extraction helpers for audit logging.
 */

import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import {
    parseCanonicalPositiveInt,
    parsePositiveProjectNumber,
} from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord, isUnknownArray } from '../utils/type-guards.js'

export function firstNonEmptyString(a: unknown, b: unknown, c: unknown): string | undefined {
    if (typeof a === 'string' && a.trim() !== '') return a
    if (typeof b === 'string' && b.trim() !== '') return b
    return typeof c === 'string' && c.trim() !== '' ? c : undefined
}

export function firstDefinedNonBlank(a: unknown, b: unknown): unknown {
    if (a !== undefined && !(typeof a === 'string' && a.trim() === '')) return a
    return b !== undefined && !(typeof b === 'string' && b.trim() === '') ? b : undefined
}

export function classifyAuditWorkspaceString(
    wsParam: string
): 'invalid' | 'blank' | 'wildcard' | { workspaceId: string } {
    if (wsParam.length > 255 || /[\p{Cc}\u2028\u2029]/u.test(wsParam)) return 'invalid'
    const trimmedWs = wsParam.trim()
    if (trimmedWs.length === 0) return 'blank'
    if (trimmedWs === '*') return 'wildcard'
    if (isForbiddenProjectKey(wsParam)) return 'invalid'
    return { workspaceId: sanitizeErrorForLogging(sliceForLogScrub(trimmedWs)).slice(0, 255) }
}

export type AuditWorkspaceArgClass =
    | { kind: 'absent' }
    | { kind: 'blank' }
    | { kind: 'invalid' }
    | { kind: 'wildcard' }
    | { kind: 'valid'; workspaceId: string }

export function extractRawWorkspaceArgClass(rec: Record<string, unknown>): AuditWorkspaceArgClass {
    const a = rec['workspace_id']
    const b = rec['workspaceId']
    const c = rec['workspace']
    if (a === undefined && b === undefined && c === undefined) return { kind: 'absent' }
    const nonBlank = firstNonEmptyString(a, b, c)
    if (nonBlank !== undefined) {
        const cls = classifyAuditWorkspaceString(nonBlank)
        if (cls === 'wildcard') return { kind: 'wildcard' }
        if (cls === 'invalid' || cls === 'blank') return { kind: 'invalid' }
        return { kind: 'valid', workspaceId: cls.workspaceId }
    }
    for (const candidate of [a, b, c]) {
        if (typeof candidate === 'string') {
            const cls = classifyAuditWorkspaceString(candidate)
            return cls === 'invalid' ? { kind: 'invalid' } : { kind: 'blank' }
        }
    }
    return { kind: 'invalid' }
}

export interface BatchArgsScopeResult {
    workspaceId?: string
    projectNumber?: number
    explicitWildcardWorkspace: boolean
    explicitZeroProject: boolean
    suppressFallback: boolean
}

const EMPTY_BATCH_SCOPE: BatchArgsScopeResult = {
    explicitWildcardWorkspace: false,
    explicitZeroProject: false,
    suppressFallback: false,
}

const MAX_AUDIT_BATCH_SCOPE_ITEMS = 100

/**
 * [INTENT] Batch tools (`batch_create_entries`, `batch_update_entries`, and their team mirrors)
 * often carry `workspace_id` / `project_number` only on individual items in `entries` / `updates`
 * rather than at the top level. Extract uniform item scope so audit logs record the actual target
 * workspace/project instead of falling back to an unrelated active session project.
 */
export function extractBatchArgsScope(args: Record<string, unknown>): BatchArgsScopeResult {
    const rawItems = isUnknownArray(args['entries'])
        ? args['entries']
        : isUnknownArray(args['updates'])
          ? args['updates']
          : isUnknownArray(args['items'])
            ? args['items']
            : undefined
    if (
        rawItems === undefined ||
        rawItems.length === 0 ||
        rawItems.length > MAX_AUDIT_BATCH_SCOPE_ITEMS
    ) {
        return EMPTY_BATCH_SCOPE
    }

    let firstWs: string | undefined
    let allItemsHaveWs = true
    let hasMixedWs = false
    let anyWildcardWs = false
    let anyInvalidWs = false

    let firstProj: number | undefined
    let allItemsHaveProj = true
    let hasMixedProj = false
    let anyInvalidProj = false

    for (const item of rawItems) {
        if (!isRecord(item)) return EMPTY_BATCH_SCOPE
        const wsClass = extractRawWorkspaceArgClass(item)
        if (wsClass.kind === 'absent') {
            allItemsHaveWs = false
        } else if (wsClass.kind === 'wildcard') {
            anyWildcardWs = true
            allItemsHaveWs = false
        } else if (wsClass.kind === 'blank' || wsClass.kind === 'invalid') {
            anyInvalidWs = true
            allItemsHaveWs = false
        } else {
            const cleanWs = wsClass.workspaceId
            if (firstWs === undefined) firstWs = cleanWs
            else if (firstWs.toLowerCase() !== cleanWs.toLowerCase()) hasMixedWs = true
        }

        const rawProj = firstDefinedNonBlank(item['project_number'], item['projectNumber'])
        const hasAnyProjField =
            item['project_number'] !== undefined || item['projectNumber'] !== undefined
        if (rawProj === undefined) {
            if (hasAnyProjField) anyInvalidProj = true
            allItemsHaveProj = false
        } else {
            const parsedProj = parsePositiveProjectNumber(rawProj)
            if (parsedProj === undefined) {
                anyInvalidProj = true
                allItemsHaveProj = false
            } else if (firstProj === undefined) {
                firstProj = parsedProj
            } else if (firstProj !== parsedProj) {
                hasMixedProj = true
            }
        }
    }

    const uniformWs =
        !hasMixedWs && allItemsHaveWs && !anyWildcardWs && !anyInvalidWs ? firstWs : undefined
    const uniformProj =
        !hasMixedProj && !hasMixedWs && allItemsHaveProj && !anyInvalidProj && !anyInvalidWs
            ? firstProj
            : undefined
    return {
        ...(uniformWs !== undefined ? { workspaceId: uniformWs } : {}),
        ...(uniformProj !== undefined ? { projectNumber: uniformProj } : {}),
        explicitWildcardWorkspace: anyWildcardWs,
        explicitZeroProject: anyInvalidProj,
        suppressFallback: hasMixedWs || hasMixedProj || anyInvalidWs,
    }
}

export const AUDIT_URI_KEYS = [
    'uri', 'Uri', '_uri', 'resourceUri', 'resource_uri', 'url', 'Url', 'resource',
    'Resource', 'path', 'Path', 'target', 'Target', 'name', 'Name', 'ServerName', 'server_name',
    'target_file', 'targetFile', 'absolute_path', 'AbsolutePath', 'file', 'File',
    'filename', 'fileName',
] as const

export const AUDIT_URI_KEY_PAIRS: readonly { key: string; baseKey: string }[] = (() => {
    const pairs: { key: string; baseKey: string }[] = []
    for (const baseKey of AUDIT_URI_KEYS) {
        pairs.push({ key: baseKey, baseKey })
        if (!baseKey.startsWith('_')) {
            pairs.push({ key: `_${baseKey}`, baseKey })
        }
    }
    return pairs
})()

const AUDIT_URI_KEY_MAP: ReadonlyMap<string, string> = new Map(
    AUDIT_URI_KEY_PAIRS.map(({ key, baseKey }) => [key, baseKey])
)

/** Lazily yield `(rawKey, canonicalKey, value)` entries for `AUDIT_URI_KEYS` and leading-underscore variants. */
export function* iterAuditUriEntries(
    rec: Record<string, unknown>
): IterableIterator<{ key: string; baseKey: string; val: unknown }> {
    for (const key in rec) {
        if (!Object.hasOwn(rec, key)) continue
        const baseKey = AUDIT_URI_KEY_MAP.get(key)
        if (baseKey !== undefined) {
            yield { key, baseKey, val: rec[key] }
        }
    }
}

export function normalizeJournalResourceTarget(parsed: URL): {
    host: string
    stripped: string
    hasTrailingSlash: boolean
} {
    const rawHost = parsed.hostname.toLowerCase()
    const hasTrailingSlash = parsed.pathname.endsWith('/')
    const rawStripped = parsed.pathname.replace(/^\//, '')
    if (rawHost !== 'journal') return { host: rawHost, stripped: rawStripped, hasTrailingSlash }
    const slashIdx = rawStripped.indexOf('/')
    if (slashIdx === -1) {
        return { host: rawStripped.trim().toLowerCase(), stripped: '', hasTrailingSlash: false }
    }
    if (slashIdx === 0) return { host: 'journal', stripped: rawStripped, hasTrailingSlash }
    return {
        host: rawStripped.slice(0, slashIdx).trim().toLowerCase(),
        stripped: rawStripped.slice(slashIdx + 1),
        hasTrailingSlash,
    }
}

/** Extract the repository path segment from a scoped `memory://` resource URL. */
export function extractRepoPathFromResourceUrl(parsed: URL): string | undefined {
    const { host, stripped, hasTrailingSlash } = normalizeJournalResourceTarget(parsed)
    if (
        host === 'briefing' ||
        host === 'agent-context' ||
        host === 'agent-id' ||
        host === 'graph' ||
        host === 'repo-map'
    ) {
        if (stripped.length === 0) return hasTrailingSlash ? '' : undefined
        return stripped
    }
    if (host === 'actions') {
        if (stripped.startsWith('recent/')) return stripped.slice('recent/'.length)
        return stripped.length === 0 && hasTrailingSlash ? '' : undefined
    }
    if (host === 'github') {
        for (const prefix of ['status/', 'milestones/']) {
            if (stripped.startsWith(prefix)) return stripped.slice(prefix.length)
        }
        return stripped.length === 0 && hasTrailingSlash ? '' : undefined
    }
    if (host === 'milestones' || host === 'kanban') {
        if (stripped.length === 0) return hasTrailingSlash ? '' : undefined
        if (hasTrailingSlash) return ''
        const lastSlash = stripped.lastIndexOf('/')
        if (lastSlash >= 0) {
            return stripped.slice(0, lastSlash)
        }
    }
    return undefined
}

export type ExtractedUriProjectSlot =
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; projectNumber: number }

const NUMERIC_SLOT_HOSTS = new Set(['projects', 'commits', 'staleness', 'kanban', 'milestones'])

export function extractProjectNumberSlotFromResourceUrl(parsed: URL): ExtractedUriProjectSlot {
    const { host, stripped, hasTrailingSlash } = normalizeJournalResourceTarget(parsed)
    if (stripped.length === 0) {
        return hasTrailingSlash && NUMERIC_SLOT_HOSTS.has(host)
            ? { kind: 'invalid' }
            : { kind: 'absent' }
    }
    if (hasTrailingSlash && NUMERIC_SLOT_HOSTS.has(host)) return { kind: 'invalid' }
    const segments = stripped.split('/')
    const first = segments[0]
    if (first === undefined) return { kind: 'absent' }
    const toSlot = (seg: string): ExtractedUriProjectSlot => {
        const num = parseCanonicalPositiveInt(seg)
        return num !== undefined ? { kind: 'valid', projectNumber: num } : { kind: 'invalid' }
    }
    if (host === 'projects') {
        return segments.length === 2 && segments[1] === 'timeline' ? toSlot(first) : { kind: 'invalid' }
    }
    if (host === 'commits') {
        return segments.length === 1 ||
            (segments.length === 2 && (segments[1] === 'by-issue' || segments[1] === 'by-pr'))
            ? toSlot(first)
            : { kind: 'invalid' }
    }
    if (host === 'staleness') {
        return segments.length === 1 ? toSlot(first) : { kind: 'invalid' }
    }
    if (host === 'kanban') {
        if (segments.some((s) => s.length === 0)) return { kind: 'invalid' }
        const lastSegment = segments[segments.length - 1]
        return lastSegment !== undefined ? toSlot(lastSegment) : { kind: 'invalid' }
    }
    if (host === 'milestones') {
        if (segments.some((s) => s.length === 0)) return { kind: 'invalid' }
        const lastSegment = segments[segments.length - 1]
        return lastSegment !== undefined && parseCanonicalPositiveInt(lastSegment) !== undefined
            ? { kind: 'absent' }
            : { kind: 'invalid' }
    }
    return { kind: 'absent' }
}

export function extractProjectNumberFromResourceUrl(parsed: URL): number | undefined {
    const slot = extractProjectNumberSlotFromResourceUrl(parsed)
    return slot.kind === 'valid' ? slot.projectNumber : undefined
}

export function decodeResourceRepoSegment(rawRepo: string | undefined): string | null | undefined {
    if (rawRepo === undefined) return undefined
    try {
        return decodeURIComponent(rawRepo)
    } catch {
        return null
    }
}
