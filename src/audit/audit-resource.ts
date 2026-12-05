/**
 * Audit Resource Handler
 *
 * Serves the memory://audit resource — the last 50 telemetry entries
 * as a structured, YAML-style text payload with a session summary
 * including token totals and error counts.
 *
 * Per mcp-builder §2.3: annotated as ASSISTANT_FOCUSED (agent-only).
 *
 * When telemetry logging is not configured, returns a brief informational
 * message with a setup hint.
 *
 * Uses the AuditLogger.recent() streaming tail-read (64KB window)
 * instead of loading the entire file — O(1) memory regardless of
 * telemetry log size.
 */

import type { InternalResourceDef, ResourceContext, ResourceResult } from '../handlers/resources/shared.js'
import { ASSISTANT_FOCUSED, withCacheHints } from '../utils/resource-annotations.js'
import { SENSITIVE_KEY_RE, sanitizeErrorForLogging } from '../utils/security-utils.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import { isCrossRealmDate, isCrossRealmError, tryResolveToJson } from '../utils/sanitize-value-helpers.js'
import { sliceUntrustedInline } from '../handlers/resources/uri-and-fencing.js'
import { ValidationError } from '../types/errors.js'
import type { AuditLogger } from './audit-logger.js'
import type { AuditEntry } from './types.js'
import {
    applyActiveSessionScopeFallback,
    compileAuditSearchFilters,
    extractAuditScopeFromUriDetails,
    matchesAuditFilters,
} from './audit-query-helpers.js'

function parseAuditResourceQueryScope(
    uri: string,
    runtime?: object | null
): {
    workspaceId?: string
    projectNumber?: number
} {
    const details = extractAuditScopeFromUriDetails(uri)
    if (details.explicitBlankWorkspace === true) {
        throw new ValidationError('Invalid workspace_id query parameter: must be non-empty.')
    }
    if (
        (details.explicitInvalidProject && details.explicitZeroProject !== true) ||
        details.explicitBlankProject === true
    ) {
        throw new ValidationError(
            `Invalid project_number query parameter '${details.rawProjectParam ?? ''}': expected canonical non-negative integer.`
        )
    }
    const scopeFilter = applyActiveSessionScopeFallback(
        details.scope,
        undefined,
        details.explicitWildcardWorkspace,
        runtime,
        details.explicitInvalidProject
    )
    return {
        ...(scopeFilter.workspaceId !== undefined ? { workspaceId: scopeFilter.workspaceId } : {}),
        ...(details.explicitZeroProject === true
            ? { projectNumber: 0 }
            : scopeFilter.projectNumber !== undefined
              ? { projectNumber: scopeFilter.projectNumber }
              : {}),
    }
}

async function fetchAuditEntries(
    auditLogger: AuditLogger,
    uri: string,
    runtime?: object | null
): Promise<AuditEntry[]> {
    const scopeFilter = parseAuditResourceQueryScope(uri, runtime)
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

function computeSessionSummary(entries: AuditEntry[]): {
    totalTokens: number
    errorCount: number
    totalDuration: number
} {
    let totalTokens = 0
    let errorCount = 0
    let totalDuration = 0
    for (const e of entries) {
        if (typeof e.tokenEstimate === 'number' && Number.isFinite(e.tokenEstimate)) {
            totalTokens += e.tokenEstimate
        }
        if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs)) {
            totalDuration += e.durationMs
        }
        if (!e.success) errorCount++
    }
    return { totalTokens, errorCount, totalDuration }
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
    )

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
        const rawKey = String(mk)
        if (rawKey === 'toJSON' || typeof mv === 'function') continue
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
        return sliceUntrustedInline(scrubAuditText(value.href), 2048, '...')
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
            const limit = Math.min(value.length, MAX_AUDIT_EGRESS_ARRAY_ITEMS)
            const out: unknown[] = []
            for (let i = 0; i < limit; i++) {
                out.push(sanitizeAuditArgNode(value[i], depth + 1, seen, budget))
            }
            if (value.length > MAX_AUDIT_EGRESS_ARRAY_ITEMS) {
                out.push(`...[+${String(value.length - MAX_AUDIT_EGRESS_ARRAY_ITEMS)} more]`)
            }
            return out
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
    if (cleanArgs !== undefined) base.args = cleanArgs
    return base
}

function formatAuditEntryYaml(e: AuditEntry, preSanitized = false): string {
    const safe = preSanitized ? e : sanitizeAuditEntryForEgress(e)
    const tsOut = ISO_AUDIT_TS_RE.test(safe.timestamp)
        ? safe.timestamp
        : JSON.stringify(safe.timestamp)
    const scopeOut = /^[a-z]*$/.test(safe.scope) ? safe.scope : JSON.stringify(safe.scope)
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

async function handleAuditResourceRead(
    uri: string,
    getLogger: () => AuditLogger | null,
    runtime?: object | null
): Promise<ResourceResult> {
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

    const entries = await fetchAuditEntries(auditLogger, uri, runtime)
    if (entries.length === 0) {
        const note =
            typeof auditLogger.isStderrOnly === 'function' && auditLogger.isStderrOnly()
                ? 'note: AUDIT_LOG_PATH=stderr is write-only; historical telemetry events are emitted to stderr rather than buffered on disk.'
                : 'note: No write/admin operations have been audited yet.'
        return {
            data: `audit_log: ${auditLogger.config.logPath}\nentries: 0\n${note}`,
            annotations: { lastModified },
        }
    }

    const sanitizedEntries = entries.map(sanitizeAuditEntryForEgress)
    const { totalTokens, errorCount, totalDuration } = computeSessionSummary(sanitizedEntries)
    const formattedEntries = sanitizedEntries.map((entry) => formatAuditEntryYaml(entry, true)).join('\n')
    const text =
        `audit_log: ${auditLogger.config.logPath}\n` +
        `entries_shown: ${String(entries.length)}\n` +
        `as_of: ${lastModified}\n` +
        `session_summary:\n` +
        `  total_tokens: ${String(totalTokens)}\n` +
        `  total_duration_ms: ${String(totalDuration)}\n` +
        `  error_count: ${String(errorCount)}\n` +
        `  dropped_count: ${String(auditLogger.droppedCount)}\n` +
        `  redact_mode: ${String(auditLogger.config.redact)}\n\n` +
        formattedEntries

    return {
        data: text,
        annotations: { lastModified },
    }
}

// ============================================================================
// Resource Factory
// ============================================================================

/**
 * Returns the InternalResourceDef for memory://audit.
 * The AuditLogger instance is bound at creation time.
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
            'Last 50 write/admin tool call telemetry entries from the JSONL log. ' +
            'Each entry includes tool name, scope, duration, token estimates, and error status. ' +
            'Includes a session summary with total token consumption and error count.',
        mimeType: 'text/plain',
        annotations: withCacheHints(0, 'none', ASSISTANT_FOCUSED),
        capabilities: {
            requiresAuditScope: true,
        },
        handler: (uri: string, context: ResourceContext): Promise<ResourceResult> =>
            handleAuditResourceRead(uri, getLogger, context.runtime),
    }
}
