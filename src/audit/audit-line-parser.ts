import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import { parseCanonicalPositiveInt } from '../utils/safe-positive-int.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { isRecord } from '../utils/type-guards.js'
import { hasInvalidRepoPathSegments } from '../utils/workspace-registry-paths.js'
import type { AuditCategory, AuditEntry } from './types.js'

function normalizeAuditCategory(raw: unknown): AuditCategory {
    if (raw === 'read' || raw === 'write' || raw === 'admin' || raw === 'team' || raw === 'audit') {
        return raw
    }
    return 'read'
}

function filterStringArray(val: unknown): string[] {
    if (!Array.isArray(val)) return []
    const out: string[] = []
    for (const item of val) {
        if (typeof item === 'string') out.push(item)
    }
    return out
}

function buildParsedAuditEntry(rec: Record<string, unknown>): AuditEntry | null {
    if (
        typeof rec['tool'] !== 'string' ||
        typeof rec['timestamp'] !== 'string' ||
        typeof rec['success'] !== 'boolean'
    ) {
        return null
    }
    if (rec['user'] !== undefined && rec['user'] !== null && typeof rec['user'] !== 'string') return null
    if (rec['category'] !== undefined && typeof rec['category'] !== 'string') return null
    if (rec['workspaceId'] !== undefined && typeof rec['workspaceId'] !== 'string') return null
    if (rec['projectNumber'] !== undefined && typeof rec['projectNumber'] !== 'number') return null
    return {
        timestamp: rec['timestamp'],
        requestId: typeof rec['requestId'] === 'string' ? rec['requestId'] : '',
        ...(typeof rec['sessionId'] === 'string' ? { sessionId: rec['sessionId'] } : {}),
        tool: rec['tool'],
        category: normalizeAuditCategory(rec['category']),
        scope: typeof rec['scope'] === 'string' ? rec['scope'] : '',
        user: typeof rec['user'] === 'string' ? rec['user'] : null,
        scopes: filterStringArray(rec['scopes']),
        durationMs: typeof rec['durationMs'] === 'number' ? rec['durationMs'] : 0,
        success: rec['success'],
        ...(typeof rec['error'] === 'string' ? { error: rec['error'] } : {}),
        ...(isRecord(rec['args']) ? { args: rec['args'] } : {}),
        ...(typeof rec['tokenEstimate'] === 'number' ? { tokenEstimate: rec['tokenEstimate'] } : {}),
        ...(typeof rec['workspaceId'] === 'string' ? { workspaceId: rec['workspaceId'] } : {}),
        ...(typeof rec['projectNumber'] === 'number' ? { projectNumber: rec['projectNumber'] } : {}),
    }
}

/** Parse one JSONL audit line; returns null for empty, unparseable, or malformed lines. */
export function parseAuditLine(line: string | undefined): AuditEntry | null {
    if (!line || line.trim().length === 0) return null
    try {
        const parsed: unknown = JSON.parse(line)
        return isRecord(parsed) ? buildParsedAuditEntry(parsed) : null
    } catch {
        return null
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

/**
 * Detect raw `.`, `..`, `%2e`, host `%2f`, `%5c`, or `\` traversal segments in a `memory://` URI path
 * BEFORE `new URL(uri)` collapses dot-segments into a different resource host or workspace,
 * while permitting valid percent-encoded `owner%2Frepo` path segments (`idx >= 1`).
 */
export function hasRawUriTraversalSegments(uri: string): boolean {
    const trimmed = uri.trim()
    if (!/^memory:\/\//i.test(trimmed)) return false
    const withoutScheme = trimmed.slice('memory://'.length)
    const rawPath = withoutScheme.split(/[?#]/, 1)[0] ?? ''
    if (rawPath === '') return false
    const segments = rawPath.split('/')
    for (let idx = 0; idx < segments.length; idx += 1) {
        const seg = segments[idx] ?? ''
        if (idx === 0 ? /%2f|%5c|\\/i.test(seg) : /%5c|\\/i.test(seg)) return true
        let decoded: string
        try {
            decoded = decodeURIComponent(seg)
        } catch {
            return true
        }
        if (decoded.includes('\\')) return true
        if (idx > 0 && decoded.includes('/')) {
            if (hasInvalidRepoPathSegments(decoded)) return true
            continue
        }
        const s = decoded.trim()
        if (s === '.' || s === '..') return true
    }
    return false
}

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
