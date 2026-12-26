/**
 * Audit Resource Handler
 *
 * Serves the memory://audit resource — the last 50 telemetry entries
 * as a structured, YAML-style text payload with a session summary
 * including token totals and error counts.
 *
 * Annotated as ASSISTANT_FOCUSED (agent-only).
 *
 * When telemetry logging is not configured, returns a brief informational
 * message with a setup hint.
 *
 * Uses backward 64KB chunked reads via `AuditLogger.recent()` (unscoped)
 * and `AuditLogger.search()` across active and rotated logs (scoped),
 * avoiding loading entire telemetry logs into memory.
 */

import * as path from 'node:path'
import { getAuthContext } from '../auth/auth-context.js'
import { hasScope, SCOPES } from '../auth/scopes.js'
import { getGrantedAuthScopes } from '../auth/validation.js'
import { HOST_FILESYSTEM_PATH_RE } from '../utils/error-helpers.js'
import { redactHomePaths } from '../handlers/resources/core/briefing/preview-helpers.js'
import { sanitizeDisplayIdentifier } from '../handlers/resources/fencing-helpers.js'
import { stripAnsiAndControlChars } from '../utils/sanitize-value-helpers.js'
import {
    parseAllowedResourceQuery,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from '../handlers/resources/shared.js'
import { ICON_ADMIN } from '../constants/icons.js'
import { ASSISTANT_FOCUSED, withCacheHints } from '../utils/resource-annotations.js'
import { SENSITIVE_KEY_RE, sanitizeErrorForLogging } from '../utils/security-utils.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import { isEffectiveNetworkTransport } from '../utils/workspace-resolver.js'
import { isCrossRealmDate, isCrossRealmError, tryResolveToJson } from '../utils/sanitize-value-helpers.js'
import { sliceUntrustedInline } from '../handlers/resources/uri-and-fencing.js'
import { ValidationError } from '../types/errors.js'
import type { AuditLogger } from './audit-logger.js'
import type { AuditEntry } from './types.js'
import { redactUrlPassword, scrubCliArgArray } from './audit-arg-scrubber.js'
import { sanitizeSandboxAuditMetrics } from '../observability/sandbox-metrics.js'
import {
    applyActiveSessionScopeFallback,
    compileAuditSearchFilters,
    extractAuditScopeFromUriDetails,
    matchesAuditFilters,
} from './audit-query-helpers.js'

const ALLOWED_AUDIT_QUERY_KEYS = new Set(['workspace_id', 'project_number'])
const SIMPLE_AUDIT_SCOPE_RE = /^[a-z]*$/

export function validateAuditResourceQueryParams(uri: string): ReturnType<typeof extractAuditScopeFromUriDetails> {
    parseAllowedResourceQuery(uri, ALLOWED_AUDIT_QUERY_KEYS, 'memory://audit')
    const details = extractAuditScopeFromUriDetails(uri)
    if (details.explicitBlankWorkspace === true || details.explicitInvalidWorkspace === true) {
        throw new ValidationError(
            'Invalid workspace_id query parameter: must be a non-empty valid workspace identifier (max 255 characters).'
        )
    }
    if (details.explicitInvalidProject && details.explicitZeroProject !== true) {
        throw new ValidationError(
            `Invalid project_number query parameter '${sanitizeDisplayIdentifier(details.rawProjectParam ?? '', 64)}': expected canonical non-negative integer.`
        )
    }
    return details
}

function parseAuditResourceQueryScope(uri: string, runtime?: object | null): { workspaceId?: string; projectNumber?: number } {
    const details = validateAuditResourceQueryParams(uri)
    const scopeFilter = applyActiveSessionScopeFallback(
        details.scope, undefined, details.explicitWildcardWorkspace, runtime, details.explicitInvalidProject
    )
    const proj = details.explicitZeroProject === true ? 0 : scopeFilter.projectNumber
    return {
        ...(scopeFilter.workspaceId !== undefined ? { workspaceId: scopeFilter.workspaceId } : {}),
        ...(proj !== undefined ? { projectNumber: proj } : {}),
    }
}

async function fetchAuditEntries(
    auditLogger: AuditLogger,
    scopeFilter: { workspaceId?: string; projectNumber?: number }
): Promise<AuditEntry[]> {
    const hasScopeFilter =
        scopeFilter.workspaceId !== undefined || scopeFilter.projectNumber !== undefined
    if (!hasScopeFilter) {
        return auditLogger.recent(50)
    }
    const searchFilter = {
        ...(scopeFilter.workspaceId !== undefined
            ? { workspace_id: scopeFilter.workspaceId }
            : {}),
        ...(scopeFilter.projectNumber !== undefined
            ? { project_number: scopeFilter.projectNumber }
            : {}),
        limit: 50,
    }
    if (typeof auditLogger.search === 'function') {
        // `search()` reads backwards (newest-first); reverse to match `recent()` chronological order.
        const matched = await auditLogger.search(searchFilter)
        return [...matched].reverse()
    }
    const compiledFilter = compileAuditSearchFilters(searchFilter)
    return (await auditLogger.recent(50)).filter((entry) =>
        matchesAuditFilters(entry, compiledFilter)
    )
}

const CANONICAL_AUDIT_ID_RE =
    /^(?:resource:|prompt:)?(?:memory:\/\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.:@-]{1,128})$/
const ISO_AUDIT_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function sanitizeAuditCategory(raw: unknown): AuditEntry['category'] {
    switch (raw) {
        case 'read':
        case 'write':
        case 'admin':
        case 'team':
        case 'audit':
            return raw
        default:
            return 'read'
    }
}

const MAX_AUDIT_EGRESS_RAW_CHARS = 4096
const MAX_AUDIT_EGRESS_SCOPES = 32
const scrubAuditText = (raw: string): string =>
    sanitizeErrorForLogging(
        raw.length > MAX_AUDIT_EGRESS_RAW_CHARS ? raw.slice(0, MAX_AUDIT_EGRESS_RAW_CHARS) : raw
    ).replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')

function fenceNonCanonicalAuditId(value: unknown): string {
    if (typeof value !== 'string') return ''
    const clean = scrubAuditText(value)
    return CANONICAL_AUDIT_ID_RE.test(clean) && clean.length <= 256
        ? clean
        : sliceUntrustedInline(clean, 256, '...')
}

const MAX_AUDIT_EGRESS_ARRAY_ITEMS = 50
const MAX_AUDIT_EGRESS_OBJECT_KEYS = 50
const MAX_AUDIT_EGRESS_TOTAL_NODES = 250

function sanitizeAuditMapNode(
    value: Map<unknown, unknown>,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number }
): Record<string, unknown> {
    const out = createNullProtoRecord()
    let count = 0
    for (const [mk, mv] of value.entries()) {
        if (count++ >= MAX_AUDIT_EGRESS_OBJECT_KEYS || budget.count >= MAX_AUDIT_EGRESS_TOTAL_NODES) {
            out['_truncatedKeys'] = Math.max(0, value.size - (count - 1))
            break
        }
        let rawKey: string
        if (typeof mk === 'string') {
            rawKey = mk
        } else if (typeof mk === 'symbol') {
            rawKey = mk.toString()
        } else {
            try {
                rawKey = String(mk)
            } catch {
                rawKey = '[UnserializableKey]'
            }
        }
        if (
            rawKey === 'toJSON' ||
            rawKey === '__proto__' ||
            rawKey === 'constructor' ||
            rawKey === 'prototype' ||
            typeof mv === 'function'
        ) {
            continue
        }
        const safeKey = fenceNonCanonicalAuditId(rawKey)
        out[safeKey] =
            SENSITIVE_KEY_RE.test(rawKey) || (safeKey !== rawKey && SENSITIVE_KEY_RE.test(safeKey))
                ? '[REDACTED]'
                : sanitizeAuditArgNode(mv, depth + 1, seen, budget)
    }
    return out
}

function sanitizeAuditSetNode(
    value: Set<unknown>,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number }
): unknown[] {
    const out: unknown[] = []
    let count = 0
    for (const item of value.values()) {
        if (count >= MAX_AUDIT_EGRESS_ARRAY_ITEMS) break
        out.push(sanitizeAuditArgNode(item, depth + 1, seen, budget))
        count++
    }
    if (value.size > MAX_AUDIT_EGRESS_ARRAY_ITEMS) {
        out.push(`...[+${String(value.size - MAX_AUDIT_EGRESS_ARRAY_ITEMS)} more]`)
    }
    return out
}

function sanitizeAuditArgNode(
    value: unknown,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number }
): unknown {
    if (typeof value === 'string') {
        return sliceUntrustedInline(scrubAuditText(value), 2048, '...')
    }
    if (typeof value === 'function') return '[Function]'
    if (typeof value === 'bigint') return value.toString()
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value)) return '[Circular]'
    if (depth >= 6 || budget.count >= MAX_AUDIT_EGRESS_TOTAL_NODES) return '[Truncated]'
    budget.count++

    if (ArrayBuffer.isView(value)) return `[Binary: ${String(value.byteLength)} bytes]`
    if (isCrossRealmDate(value)) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }
    if (value instanceof URL) {
        return sliceUntrustedInline(scrubAuditText(redactUrlPassword(value)), 2048, '...')
    }
    if (isCrossRealmError(value)) {
        return sliceUntrustedInline(scrubAuditText(`${value.name}: ${value.message}`), 2048, '...')
    }

    seen.add(value)
    try {
        if (value instanceof Set) {
            return sanitizeAuditSetNode(value, depth, seen, budget)
        }
        if (value instanceof Map) {
            return sanitizeAuditMapNode(value, depth, seen, budget)
        }
        if (Array.isArray(value)) {
            return scrubCliArgArray(value, MAX_AUDIT_EGRESS_ARRAY_ITEMS, (el) =>
                sanitizeAuditArgNode(el, depth + 1, seen, budget)
            )
        }
        const jsonRes = tryResolveToJson(value)
        if (jsonRes.resolved) {
            return sanitizeAuditArgNode(jsonRes.value, depth + 1, seen, budget)
        }
        const out = createNullProtoRecord()
        if (isRecord(value)) {
            let processed = 0
            let totalOwnKeys = 0
            for (const k in value) {
                if (!Object.hasOwn(value, k)) continue
                totalOwnKeys++
                if (processed >= MAX_AUDIT_EGRESS_OBJECT_KEYS) continue
                processed++
                const v = value[k]
                if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON' || typeof v === 'function') {
                    continue
                }
                const safeKey = fenceNonCanonicalAuditId(k)
                out[safeKey] =
                    SENSITIVE_KEY_RE.test(k) || (safeKey !== k && SENSITIVE_KEY_RE.test(safeKey))
                        ? '[REDACTED]'
                        : sanitizeAuditArgNode(v, depth + 1, seen, budget)
            }
            if (totalOwnKeys > MAX_AUDIT_EGRESS_OBJECT_KEYS) {
                out['_truncatedKeys'] = totalOwnKeys - MAX_AUDIT_EGRESS_OBJECT_KEYS
            }
        }
        return out
    } finally {
        seen.delete(value)
    }
}

/** Fence untrusted non-canonical audit fields and scrub secret tokens before MCP egress. */
export function sanitizeAuditEntryForEgress(e: AuditEntry): AuditEntry {
    let cleanArgs: Record<string, unknown> | undefined
    if (isRecord(e.args)) {
        const sanitized = sanitizeAuditArgNode(e.args, 0, new WeakSet(), { count: 0 })
        if (isRecord(sanitized)) {
            cleanArgs = sanitized
        } else {
            const wrapped = createNullProtoRecord()
            wrapped['value'] = sanitized
            cleanArgs = wrapped
        }
    }
    const rawSuccess: unknown = e.success
    const safeTimestamp =
        typeof e.timestamp === 'string'
            ? ISO_AUDIT_TS_RE.test(e.timestamp)
                ? e.timestamp
                : fenceNonCanonicalAuditId(e.timestamp)
            : ''
    const sanitizedScopes: string[] = []
    if (Array.isArray(e.scopes)) {
        for (let i = 0; i < e.scopes.length && sanitizedScopes.length < MAX_AUDIT_EGRESS_SCOPES; i++) {
            const s: unknown = e.scopes[i]
            if (typeof s === 'string') {
                sanitizedScopes.push(fenceNonCanonicalAuditId(s))
            }
        }
    }
    const base: AuditEntry = {
        timestamp: safeTimestamp,
        requestId: typeof e.requestId === 'string' ? fenceNonCanonicalAuditId(e.requestId) : '',
        tool: typeof e.tool === 'string' ? fenceNonCanonicalAuditId(e.tool) : '',
        category: sanitizeAuditCategory(e.category),
        scope: typeof e.scope === 'string' ? fenceNonCanonicalAuditId(e.scope) : '',
        user: typeof e.user === 'string' ? fenceNonCanonicalAuditId(e.user) : null,
        scopes: sanitizedScopes,
        durationMs:
            typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) ? e.durationMs : 0,
        tokenEstimate:
            typeof e.tokenEstimate === 'number' && Number.isFinite(e.tokenEstimate)
                ? e.tokenEstimate
                : 0,
        success: rawSuccess === true,
    }
    if (typeof e.sessionId === 'string') base.sessionId = fenceNonCanonicalAuditId(e.sessionId)
    if (typeof e.workspaceId === 'string') {
        base.workspaceId = fenceNonCanonicalAuditId(e.workspaceId)
    }
    if (typeof e.projectNumber === 'number' && Number.isFinite(e.projectNumber)) {
        base.projectNumber = e.projectNumber
    }
    if (typeof e.error === 'string') {
        base.error = sliceUntrustedInline(scrubAuditText(e.error), 2048, '...')
    }
    const safeSandbox = sanitizeSandboxAuditMetrics(e.sandboxMetrics)
    if (safeSandbox !== undefined) base.sandboxMetrics = safeSandbox
    if (cleanArgs !== undefined) base.args = cleanArgs
    return base
}

function formatAuditEntryYaml(e: AuditEntry, preSanitized = false): string {
    const safe = preSanitized ? e : sanitizeAuditEntryForEgress(e)
    const tsOut = ISO_AUDIT_TS_RE.test(safe.timestamp)
        ? safe.timestamp
        : JSON.stringify(safe.timestamp)
    const scopeOut = SIMPLE_AUDIT_SCOPE_RE.test(safe.scope) ? safe.scope : JSON.stringify(safe.scope)
    const parts: string[] = [
        `- timestamp: ${tsOut}`,
        `  tool: ${JSON.stringify(safe.tool)}`,
        `  scope: ${scopeOut}`,
        `  category: ${safe.category}`,
        `  duration_ms: ${String(safe.durationMs)}`,
        `  success: ${String(safe.success)}`,
    ]
    if (safe.error) {
        parts.push(`  error: ${JSON.stringify(safe.error)}`)
    }
    if (safe.sandboxMetrics !== undefined) {
        const sm = safe.sandboxMetrics
        const flags = `${sm.timedOut === true ? ' timed_out=true' : ''}${sm.workerRestarted === true ? ' restarted=true' : ''}`
        parts.push(`  sandbox_metrics: wall=${String(sm.wallTimeMs)}ms cpu=${String(sm.cpuTimeMs)}ms mem=${String(sm.memoryUsedMb)}MB rpc=${String(sm.rpcCalls ?? 0)}${flags}`)
    }
    if (safe.workspaceId !== undefined) {
        parts.push(`  workspace_id: ${JSON.stringify(safe.workspaceId)}`)
    }
    if (safe.projectNumber !== undefined) {
        parts.push(`  project_number: ${String(safe.projectNumber)}`)
    }
    if (safe.tokenEstimate !== undefined) {
        parts.push(`  token_estimate: ${String(safe.tokenEstimate)}`)
    }
    if (safe.args !== undefined) {
        parts.push(`  args: ${JSON.stringify(safe.args)}`)
    }
    return parts.join('\n')
}

// [BOUNDARY] Network non-admin callers receive basename-only log paths to prevent host filesystem path disclosure.
function sanitizeAuditLogPath(rawPath: string, runtime?: object | null): string {
    if (rawPath === '' || rawPath === 'stderr') return rawPath
    const isNetwork = isEffectiveNetworkTransport(runtime)
    const auth = getAuthContext()
    const granted = getGrantedAuthScopes(auth)
    const isAdmin =
        auth?.authenticated === true &&
        (hasScope(granted, SCOPES.ADMIN) || hasScope(granted, SCOPES.FULL))
    if (isNetwork && !isAdmin) {
        const base = path.win32.basename(rawPath.replace(/\\/g, '/'))
        return base !== '' ? base : '<redacted>'
    }
    return redactHomePaths(rawPath)
}

async function handleAuditResourceRead(
    uri: string,
    getLogger: () => AuditLogger | null,
    runtime?: object | null
): Promise<ResourceResult> {
    const scopeFilter = parseAuditResourceQueryScope(uri, runtime)
    const lastModified = new Date().toISOString()
    const auditLogger = getLogger()

    if (!auditLogger) {
        return {
            data:
                'audit: not configured\n' +
                'hint: Set AUDIT_LOG_PATH env var or --audit-log CLI flag to enable audit logging.',
            annotations: { lastModified },
        }
    }

    const displayLogPath = stripAnsiAndControlChars(
        sanitizeAuditLogPath(auditLogger.config.logPath, runtime),
        { preserveNewlines: false }
    )
    const entries = await fetchAuditEntries(auditLogger, scopeFilter)
    if (entries.length === 0) {
        const note =
            typeof auditLogger.isStderrOnly === 'function' && auditLogger.isStderrOnly()
                ? 'note: AUDIT_LOG_PATH=stderr is write-only; historical telemetry events are emitted to stderr rather than buffered on disk.'
                : 'note: No audited operations have been recorded yet.'
        return {
            data: `audit_log: ${displayLogPath}\nentries: 0\n${note}`,
            annotations: { lastModified },
        }
    }

    let totalTokens = 0
    let errorCount = 0
    let totalDuration = 0
    const formattedEntries: string[] = []
    for (const rawEntry of entries) {
        const safe = sanitizeAuditEntryForEgress(rawEntry)
        totalDuration += safe.durationMs
        if (!safe.success) errorCount++
        if (safe.tokenEstimate !== undefined) totalTokens += safe.tokenEstimate
        formattedEntries.push(formatAuditEntryYaml(safe, true))
    }
    const text =
        `audit_log: ${displayLogPath}\n` +
        `entries_shown: ${String(entries.length)}\n` +
        `as_of: ${lastModified}\n` +
        `session_summary:\n` +
        `  total_tokens: ${String(totalTokens)}\n` +
        `  total_duration_ms: ${String(totalDuration)}\n` +
        `  error_count: ${String(errorCount)}\n` +
        `  dropped_count: ${String(auditLogger.droppedCount)}\n` +
        `  redact_mode: ${String(auditLogger.config.redact)}\n\n` +
        formattedEntries.join('\n')

    return {
        data: text,
        annotations: { lastModified },
    }
}

/**
 * Returns the InternalResourceDef for memory://audit.
 *
 * @param getLogger - A function that returns the current AuditLogger instance (or null).
 *                    Using a getter function avoids capturing a null reference at registration
 *                    time — the logger may not exist yet when resources are registered.
 */
export function getAuditResourceDef(getLogger: () => AuditLogger | null): InternalResourceDef {
    return {
        uri: 'memory://audit',
        name: 'Audit Log',
        title: 'Operational Telemetry Log (last 50 entries)',
        description:
            'Last 50 audited tool call telemetry entries from the JSONL log. ' +
            'Each entry includes tool name, scope, duration, token estimates, and error status. ' +
            'Includes a session summary with total token consumption and error count.',
        mimeType: 'text/plain',
        icons: [ICON_ADMIN],
        annotations: withCacheHints(0, 'none', ASSISTANT_FOCUSED),
        capabilities: {
            requiresAuditScope: true,
        },
        handler: (uri: string, context: ResourceContext): Promise<ResourceResult> =>
            handleAuditResourceRead(uri, getLogger, context.runtime),
    }
}
