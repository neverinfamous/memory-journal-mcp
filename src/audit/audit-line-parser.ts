import { methodTokens } from '../codemode/method-tokens.js'
import { getToolGroup } from '../filtering/tool-filter.js'
import { projectAliasTarget } from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import { parseCanonicalPositiveInt, parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { isRecord } from '../utils/type-guards.js'
import { hasInvalidRepoPathSegments } from '../utils/workspace-registry-paths.js'
import type { AuditCategory, AuditEntry } from './types.js'
import { sanitizeSandboxAuditMetrics } from '../observability/sandbox-metrics.js'
import { MAX_AUDIT_LINE_BYTES } from './audit-entry-serializer.js'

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
    const sandboxMetrics = sanitizeSandboxAuditMetrics(rec['sandboxMetrics'])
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
        ...(sandboxMetrics !== undefined ? { sandboxMetrics } : {}),
        ...(typeof rec['workspaceId'] === 'string' ? { workspaceId: rec['workspaceId'] } : {}),
        ...(typeof rec['projectNumber'] === 'number' ? { projectNumber: rec['projectNumber'] } : {}),
    }
}

/** Parse one JSONL audit line; returns null for empty, oversized (> MAX_AUDIT_LINE_BYTES UTF-8 bytes), unparseable, or malformed lines. */
export function parseAuditLine(line: string | undefined): AuditEntry | null {
    if (!line) return null
    if (
        line.length > MAX_AUDIT_LINE_BYTES ||
        (line.length * 3 > MAX_AUDIT_LINE_BYTES &&
            Buffer.byteLength(line, 'utf8') > MAX_AUDIT_LINE_BYTES)
    ) {
        return null
    }
    if (line.trim().length === 0) return null
    try {
        const parsed: unknown = JSON.parse(line)
        return isRecord(parsed) ? buildParsedAuditEntry(parsed) : null
    } catch {
        return null
    }
}

export const AUDIT_URI_KEYS = [
    'uri', 'Uri', '_uri', 'resourceUri', 'resource_uri', 'resource', 'Resource',
    'url', 'Url', 'path', 'Path', 'name', 'Name',
    'target', 'Target', 'ServerName', 'server_name',
    'target_file', 'targetFile', 'absolute_path', 'AbsolutePath', 'file', 'File',
    'filename', 'file_name', 'fileName',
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

/** Lazily yield `{ key, baseKey, val }` entries in canonical `AUDIT_URI_KEY_PAIRS` precedence order. */
export function* iterAuditUriEntries(
    rec: Record<string, unknown>
): IterableIterator<{ key: string; baseKey: string; val: unknown }> {
    for (const { key, baseKey } of AUDIT_URI_KEY_PAIRS) {
        if (Object.hasOwn(rec, key)) {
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
        // [INVARIANT] 'milestones' is in NUMERIC_SLOT_HOSTS solely to reject malformed trailing segments;
        // a valid positive integer is a milestone number (not a project_number), so return 'absent'.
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
 * Detect raw `.`, `..`, `%2e`, host `%2f`, `%5c`, `\`, or ASCII/Unicode control chars (`\t`, `\r`, `\n`)
 * in a `memory://` URI BEFORE `new URL(uri)` strips `[\t\r\n]` or collapses dot-segments into a different
 * resource host or workspace, while permitting valid percent-encoded `owner%2Frepo` path segments (`idx >= 1`).
 */
const URI_COLLAPSE_CTRL_RE = /[\t\r\n]+/g
const URI_MEMORY_SCHEME_RE = /^memory:\/\//i
const URI_ANY_CTRL_RE = /[\p{Cc}\u2028\u2029]/u
const URI_QUERY_OR_HASH_RE = /[?#]/
const URI_HOST_BAD_ENC_RE = /%2f|%5c|\\/i
const URI_SEG_BAD_ENC_RE = /%5c|\\/i

export function hasRawUriTraversalSegments(uri: string): boolean {
    const collapsed = uri.replace(URI_COLLAPSE_CTRL_RE, '').trim()
    if (!URI_MEMORY_SCHEME_RE.test(collapsed)) return false
    if (URI_ANY_CTRL_RE.test(uri)) return true
    const trimmed = uri.trim()
    const withoutScheme = trimmed.slice('memory://'.length)
    const rawPath = withoutScheme.split(URI_QUERY_OR_HASH_RE, 1)[0] ?? ''
    if (rawPath === '') return false
    const segments = rawPath.split('/')
    for (let idx = 0; idx < segments.length; idx += 1) {
        const seg = segments[idx] ?? ''
        if (idx === 0 ? URI_HOST_BAD_ENC_RE.test(seg) : URI_SEG_BAD_ENC_RE.test(seg)) return true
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

const PROJECT_REGISTRY_NAMED_TOOLS = new Set([
    'register_project',
    'update_project',
    'delete_project',
    'get_project',
])
const PROJECT_REGISTRY_PREFIX_TOKENS = new Set(['mj', 'core', 'admin', 'projects'])
const PROJECT_REGISTRY_SHORT_VERBS = new Set(['register', 'update', 'delete', 'get'])
const PROJECT_REGISTRY_NAME_KEYS = [
    'name',
    'project_name',
    'projectName',
    'project',
    'Project',
    'repo',
    'repo_name',
    'repoName',
    'repository',
] as const
const PROJECT_REGISTRY_HINT_KEYS = [
    'absolute_path',
    'absolutePath',
    'new_name',
    'newName',
    'audit_profile',
    'auditProfile',
] as const

function isNumericProjValue(val: unknown): boolean {
    if (typeof val === 'number') return true
    if (typeof val !== 'string') return false
    return parsePositiveProjectNumber(val) !== undefined || /^-?\d+$/.test(val.trim())
}

export function isProjectRegistryNamedCall(
    rec: Record<string, unknown>,
    toolName?: string
): boolean {
    if (toolName !== undefined) {
        if (PROJECT_REGISTRY_NAMED_TOOLS.has(toolName)) return true
        if (projectAliasTarget(toolName) === 'get_project') return true
        if (getToolGroup(toolName) !== undefined) return false
        const tokens = methodTokens(toolName)
        const hadProjectsNs =
            tokens[0] === 'projects' || (tokens[0] === 'mj' && tokens[1] === 'projects')
        let start = 0
        while (start < tokens.length - 1 && PROJECT_REGISTRY_PREFIX_TOKENS.has(tokens[start] ?? '')) {
            start += 1
        }
        const key = tokens.slice(start).join('_')
        return (
            PROJECT_REGISTRY_NAMED_TOOLS.has(key) ||
            (hadProjectsNs && PROJECT_REGISTRY_SHORT_VERBS.has(key))
        )
    }
    return (
        Object.hasOwn(rec, 'name') &&
        PROJECT_REGISTRY_HINT_KEYS.some((k) => Object.hasOwn(rec, k) && rec[k] !== undefined)
    )
}

// [BOUNDARY] Requires cross-alias agreement, case-insensitive new_name/newName equality, and propagates overlong flags.
export function extractProjectRegistryNamedWorkspace(
    rec: Record<string, unknown>
):
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; workspaceId: string; overlong?: boolean } {
    const candidates: unknown[] = []
    for (const k of PROJECT_REGISTRY_NAME_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) {
            if ((k === 'project' || k === 'Project') && isNumericProjValue(rec[k])) continue
            candidates.push(rec[k])
        }
    }
    if (Object.hasOwn(rec, 'id') && rec['id'] !== undefined && !isNumericProjValue(rec['id'])) {
        candidates.push(rec['id'])
    }
    if (candidates.length === 0) return { kind: 'absent' }
    let agreed: string | undefined
    let overlong = false
    for (const rawVal of candidates) {
        if (typeof rawVal !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(rawVal)) return { kind: 'invalid' }
        const trimmed = rawVal.trim()
        if (trimmed === '' || trimmed === '*' || isForbiddenProjectKey(rawVal)) return { kind: 'invalid' }
        const cleaned = sanitizeErrorForLogging(sliceForLogScrub(trimmed)).slice(0, 255)
        if (agreed !== undefined && agreed.toLowerCase() !== cleaned.toLowerCase()) {
            return { kind: 'invalid' }
        }
        agreed = cleaned
        if (rawVal.length > 255) overlong = true
    }
    for (const nk of ['new_name', 'newName'] as const) {
        if (!Object.hasOwn(rec, nk) || rec[nk] === undefined) continue
        const rawNew = rec[nk]
        if (
            typeof rawNew !== 'string' ||
            rawNew.length > 255 ||
            /[\p{Cc}\u2028\u2029]/u.test(rawNew) ||
            rawNew.trim() === '' ||
            rawNew.trim() === '*' ||
            isForbiddenProjectKey(rawNew) ||
            rawNew.trim().toLowerCase() !== agreed?.toLowerCase()
        ) {
            return { kind: 'invalid' }
        }
    }
    return agreed !== undefined
        ? { kind: 'valid', workspaceId: agreed, ...(overlong ? { overlong: true } : {}) }
        : { kind: 'invalid' }
}

export function extractProjectRegistryNamedProject(
    rec: Record<string, unknown>
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; projectNumber: number } {
    const vals: unknown[] = []
    for (const k of ['project', 'Project', 'id'] as const) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined && isNumericProjValue(rec[k])) {
            vals.push(rec[k])
        }
    }
    if (vals.length === 0) return { kind: 'absent' }
    let agreed: number | undefined
    for (const v of vals) {
        const parsed = parsePositiveProjectNumber(v)
        if (parsed === undefined) return { kind: 'invalid' }
        if (agreed !== undefined && agreed !== parsed) return { kind: 'invalid' }
        agreed = parsed
    }
    return agreed !== undefined ? { kind: 'valid', projectNumber: agreed } : { kind: 'invalid' }
}

const MEMORY_URI_ROOT_PREFIXES = new Set([
    'briefing', 'agent-context', 'agent-id', 'repo-map', 'graph', 'actions', 'github', 'milestones', 'kanban',
    'projects', 'commits', 'staleness', 'team', 'insights', 'metrics', 'help', 'recent',
    'significant', 'tags', 'statistics', 'rules', 'workflows', 'audit', 'health', 'search', 'entries',
    'tools', 'issues', 'prs', 'skills', 'instructions', 'journal', 'status', 'server',
])

let dynamicMemoryUriRootsResolver: (() => ReadonlySet<string>) | undefined
export const resourceFallbackToolNames = new Set<string>(['read_resource'])

/** Register live resource root prefixes and fallback resource tool names for scheme-less audit URI resolution. */
export function registerDynamicMemoryUriRoots(
    resolver: () => ReadonlySet<string>,
    toolNames?: Iterable<string>
): void {
    dynamicMemoryUriRootsResolver = resolver
    if (toolNames !== undefined) {
        for (const name of toolNames) resourceFallbackToolNames.add(name)
    }
}

// [BOUNDARY] Preserves raw \t/\r/\n chars on return after collapsed classification so downstream hasRawUriTraversalSegments rejects control-char URI smuggling.
function canonicalizeMemorySchemeUri(raw: string, allowBareBriefing = false): string | undefined {
    const collapsed = raw.replace(/[\t\r\n]+/g, '').trim()
    if (collapsed === '') return undefined
    const hasTabOrNewline = /[\t\r\n]/.test(raw)
    if (/^memory:\/\//i.test(collapsed)) {
        if (hasTabOrNewline) {
            return /^memory:\/\//i.test(raw) ? `memory://${raw.slice('memory://'.length)}` : `memory://${raw}`
        }
        return `memory://${collapsed.slice('memory://'.length)}`
    }
    if (!collapsed.includes('://')) {
        const root = collapsed.split(/[/?#]/, 1)[0]?.toLowerCase() ?? ''
        const isKnownRoot =
            root !== '' &&
            (MEMORY_URI_ROOT_PREFIXES.has(root) || dynamicMemoryUriRootsResolver?.().has(root) === true)
        if (isKnownRoot) {
            return `memory://${hasTabOrNewline ? raw : collapsed}`
        }
        if (allowBareBriefing && root !== '') {
            return `memory://briefing/${hasTabOrNewline ? raw : collapsed}`
        }
    }
    return undefined
}

export function findMemoryUriInArgs(args: unknown, allowBareBriefing = false): string | undefined {
    if (!isRecord(args)) return undefined
    for (const { baseKey, val } of iterAuditUriEntries(args)) {
        if (typeof val !== 'string') continue
        const trimmed = val.trim()
        if (trimmed === '') continue
        if (
            (baseKey === 'ServerName' || baseKey === 'server_name') &&
            (trimmed === 'memory-journal-mcp' || trimmed === 'memory-journal')
        ) {
            continue
        }
        // [BOUNDARY] Return on the first non-empty string URI key (even if undefined) so decoy lower-precedence keys cannot override primary-key precedence.
        return canonicalizeMemorySchemeUri(val, allowBareBriefing)
    }
    return undefined
}
