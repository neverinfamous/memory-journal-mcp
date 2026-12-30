/**
 * Pre-compiled filter matching helpers for JSONL audit log searches, sensitive
 * URI/prompt target extraction, normalization, category resolution, and scope re-exports.
 */

import {
    ADMIN_PROMPT_NAMES,
    canonicalizeMemoryResourceUri,
    normalizePromptAliasForScope,
    TEAM_PROMPT_NAMES,
} from '../auth/scope-map.js'
import {
    DUMMY_FILE_VIEW_TOOL_NAMES,
    DUMMY_RESOURCE_TOOL_NAMES,
    DUMMY_URI_CANDIDATE_KEYS,
} from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import { getRequestContext } from '../utils/request-context.js'
import { isRecord } from '../utils/type-guards.js'
import { iterAuditUriEntries } from './audit-batch-scope.js'
import type { AuditCategory, AuditEntry, AuditSearchFilters } from './types.js'
import {
    extractExecuteCodeAuditScope,
    extractRawPromptAuditScope,
    isExecuteCodeAuditToolName,
    isPromptDispatchToolName,
    resolvePromptDispatchTargetName,
    type PromptAuditDispatchMode,
    type RawExtractedAuditScope,
} from './audit-prompt-codemode-scope.js'
export {
    extractExecuteCodeAuditScope,
    extractRawPromptAuditScope,
    isExecuteCodeAuditToolName,
    isPromptDispatchToolName,
    resolvePromptDispatchTargetName,
    type PromptAuditDispatchMode,
    type RawExtractedAuditScope,
}

const AUDIT_DATE_ONLY_BOUND_RE = /^\d{4}-\d{2}-\d{2}$/

export interface CompiledAuditSearchFilters {
    filters: AuditSearchFilters
    startRaw: string | undefined
    startMs: number | null
    endRaw: string | undefined
    endMs: number | null
    workspaceIdLower: string | undefined
}

/** Parse a filter boundary (`YYYY-MM-DD` -> UTC day start/end, or ISO-8601) into epoch ms. */
export function parseAuditBoundaryTimestampMs(raw: string, bound: 'start' | 'end'): number | null {
    const trimmed = raw.trim()
    if (AUDIT_DATE_ONLY_BOUND_RE.test(trimmed)) {
        const ms = Date.parse(
            bound === 'end' ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`
        )
        return Number.isFinite(ms) ? ms : null
    }
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : null
}

/** Pre-compile date boundaries and lowercased workspace ID once per audit search. */
export function compileAuditSearchFilters(filters: AuditSearchFilters): CompiledAuditSearchFilters {
    const startRaw = filters.date_range?.start
    const endRaw = filters.date_range?.end
    const startNonEmpty = startRaw !== undefined && startRaw !== '' ? startRaw : undefined
    const endNonEmpty = endRaw !== undefined && endRaw !== '' ? endRaw : undefined
    const ws =
        filters.workspace_id !== undefined && filters.workspace_id !== '*'
            ? filters.workspace_id.toLowerCase()
            : undefined
    return {
        filters,
        startRaw: startNonEmpty,
        startMs: startNonEmpty !== undefined ? parseAuditBoundaryTimestampMs(startNonEmpty, 'start') : null,
        endRaw: endNonEmpty,
        endMs: endNonEmpty !== undefined ? parseAuditBoundaryTimestampMs(endNonEmpty, 'end') : null,
        workspaceIdLower: ws,
    }
}

function matchesCompiledDateRange(
    entryTimestamp: string,
    compiled: CompiledAuditSearchFilters
): boolean {
    const { startRaw, startMs, endRaw, endMs } = compiled
    if (startRaw === undefined && endRaw === undefined) return true
    const entryMs = Date.parse(entryTimestamp)
    if (startRaw !== undefined) {
        if (startMs !== null && Number.isFinite(entryMs)) {
            if (entryMs < startMs) return false
        } else if (entryTimestamp < startRaw) {
            return false
        }
    }
    if (endRaw !== undefined) {
        if (endMs !== null && Number.isFinite(entryMs)) {
            if (entryMs > endMs) return false
        } else if (entryTimestamp > endRaw) {
            return false
        }
    }
    return true
}

/** Whether an audit entry satisfies every provided (raw or pre-compiled) search filter. */
export function matchesAuditFilters(
    entry: AuditEntry,
    filtersOrCompiled: AuditSearchFilters | CompiledAuditSearchFilters
): boolean {
    const compiled =
        'filters' in filtersOrCompiled && 'startRaw' in filtersOrCompiled
            ? filtersOrCompiled
            : compileAuditSearchFilters(filtersOrCompiled)
    const { filters, workspaceIdLower } = compiled
    if (filters.tool_name && entry.tool !== filters.tool_name) return false
    if (filters.user && entry.user !== filters.user) return false
    if (filters.status !== undefined && entry.success !== filters.status) return false
    if (filters.category && entry.category !== filters.category) return false
    if (!matchesCompiledDateRange(entry.timestamp, compiled)) return false
    if (workspaceIdLower !== undefined) {
        if (typeof entry.workspaceId !== 'string' || entry.workspaceId.toLowerCase() !== workspaceIdLower) {
            return false
        }
    }
    if (filters.project_number !== undefined && entry.projectNumber !== filters.project_number) {
        return false
    }
    return true
}

const SENSITIVE_AUDIT_URI_RE =
    /^memory:\/\/(?:team|audit|metrics\/users|insights\/team-collaboration)(?:\/|$|\?|#)/i
const SCHEMELESS_SENSITIVE_PATH_RE =
    /^(?:team|audit)(?:[/?#]|$)|^(?:metrics|insights)[/?#]/i

function isNormalizedSensitiveUri(normalized: string): boolean {
    return SENSITIVE_AUDIT_URI_RE.test(normalized)
}

function isSensitivePromptName(trimmed: string): boolean {
    if (TEAM_PROMPT_NAMES.has(trimmed) || ADMIN_PROMPT_NAMES.has(trimmed)) return true
    const aliased = normalizePromptAliasForScope(trimmed)
    return TEAM_PROMPT_NAMES.has(aliased) || ADMIN_PROMPT_NAMES.has(aliased)
}

function resolveSensitiveCategoryFromNormalized(normalized: string, rawOrName: string): AuditCategory {
    if (/^memory:\/\/(?:audit|metrics\/users)(?:\/|$|\?|#)/i.test(normalized)) return 'audit'
    const trimmed = rawOrName.trim()
    const aliased =
        ADMIN_PROMPT_NAMES.has(trimmed) || TEAM_PROMPT_NAMES.has(trimmed)
            ? trimmed
            : normalizePromptAliasForScope(trimmed)
    if (ADMIN_PROMPT_NAMES.has(trimmed) || ADMIN_PROMPT_NAMES.has(aliased)) return 'admin'
    if (
        /^memory:\/\/(?:team|insights\/team-collaboration)(?:\/|$|\?|#)/i.test(normalized) ||
        TEAM_PROMPT_NAMES.has(trimmed) ||
        TEAM_PROMPT_NAMES.has(aliased)
    ) {
        return 'team'
    }
    return 'read'
}

/** Normalize resource URI targets (stripping fragments, canonicalizing dot segments/percent encoding, and adding `memory://` for scheme-less paths). */
export function normalizeAuditResourceUri(raw: string): string {
    const trimmed = raw.replace(/[\t\r\n]+/g, '').trim()
    if (!trimmed.includes('://')) {
        const decodedSep = trimmed.replace(/%(?:2f|5c)/gi, '/')
        if (SCHEMELESS_SENSITIVE_PATH_RE.test(decodedSep)) {
            return canonicalizeMemoryResourceUri(`memory://${decodedSep}`)
        }
        if (!trimmed.includes('%')) return trimmed
    }
    return canonicalizeMemoryResourceUri(trimmed)
}

function checkUriKeyTarget(trimmed: string): string | undefined {
    const normalized = normalizeAuditResourceUri(trimmed)
    return isNormalizedSensitiveUri(normalized) ? normalized : undefined
}

const FILE_VIEW_URI_KEYS = [
    'path', 'Path', 'target_file', 'targetFile', 'target', 'Target',
    'absolute_path', 'AbsolutePath', 'file', 'File', 'filename', 'file_name', 'fileName',
] as const

/**
 * [BOUNDARY] Extract a `memory://` URI from file-view fallback args (matching `handleViewFile` key precedence);
 * returning on the first defined string key (even non-`memory://`) blocks lower-precedence decoy spoofing.
 */
export function extractMemoryUriFromFileViewArgs(toolArgs: Record<string, unknown>): string | undefined {
    for (const key of FILE_VIEW_URI_KEYS) {
        const direct =
            Object.hasOwn(toolArgs, key) && toolArgs[key] !== undefined
                ? toolArgs[key]
                : Object.hasOwn(toolArgs, `_${key}`)
                  ? toolArgs[`_${key}`]
                  : undefined
        if (typeof direct === 'string') {
            const trimmed = direct.trim()
            return /^memory:\/\//i.test(trimmed) ? trimmed : undefined
        }
    }
    return undefined
}

/** Extract a non-entry `memory://` resource URI when `get_entry_by_id` will rewrite to `read_resource`. */
export function extractEntryToResourceRewriteTarget(
    toolName: string,
    args: unknown,
    healingEnabled = true
): string | undefined {
    if (!healingEnabled || toolName !== 'get_entry_by_id' || !isRecord(args)) return undefined
    if (args['entry_id'] !== undefined || args['entryId'] !== undefined) return undefined
    const rawUri =
        typeof args['uri'] === 'string'
            ? args['uri'].trim()
            : typeof args['Uri'] === 'string'
              ? args['Uri'].trim()
              : undefined
    if (
        rawUri !== undefined &&
        /^memory:\/\//i.test(rawUri) &&
        !/^memory:\/\/(?:entries|entry)\/\d+$/i.test(rawUri)
    ) {
        return rawUri
    }
    return undefined
}

const FILE_VIEW_TOOL_SET = new Set<string>(DUMMY_FILE_VIEW_TOOL_NAMES)
const RESOURCE_TOOL_SET = new Set<string>([...DUMMY_RESOURCE_TOOL_NAMES, 'mjReadResource'])

function extractPrimaryResourceFallbackUri(args: Record<string, unknown>): string | undefined {
    for (const key of DUMMY_URI_CANDIDATE_KEYS) {
        const rawVal = args[key]
        if (typeof rawVal !== 'string') continue
        const trimmed = rawVal.trim()
        if (trimmed === '') continue
        if (
            (key === 'ServerName' || key === 'server_name') &&
            (trimmed === 'memory-journal-mcp' || trimmed === 'memory-journal')
        ) {
            continue
        }
        return trimmed
    }
    return undefined
}

/** Extract a sensitive resource URI or team/admin prompt target from tool arguments, if present. */
export function extractSensitiveTargetFromArgs(toolName: string, args: unknown): string | undefined {
    if (isPromptDispatchToolName(toolName)) {
        const targetPrompt = resolvePromptDispatchTargetName(toolName, args)
        return isSensitivePromptName(targetPrompt) ? targetPrompt : undefined
    }
    if (toolName === 'get_entry_by_id') {
        const rewriteUri = extractEntryToResourceRewriteTarget(
            toolName,
            args,
            getRequestContext()?.agentHealing !== false
        )
        return rewriteUri !== undefined ? checkUriKeyTarget(rewriteUri) : undefined
    }
    if (FILE_VIEW_TOOL_SET.has(toolName)) {
        const memUri = isRecord(args) ? extractMemoryUriFromFileViewArgs(args) : undefined
        return memUri !== undefined ? checkUriKeyTarget(memUri) : undefined
    }
    if (RESOURCE_TOOL_SET.has(toolName) || /^memory:\/\//i.test(toolName)) {
        const primaryArgUri = isRecord(args) ? extractPrimaryResourceFallbackUri(args) : undefined
        const effectiveUri =
            primaryArgUri ?? (/^memory:\/\//i.test(toolName) ? toolName : undefined)
        return effectiveUri !== undefined ? checkUriKeyTarget(effectiveUri) : undefined
    }
    if (!isRecord(args)) return undefined
    for (const { baseKey, val } of iterAuditUriEntries(args)) {
        if (typeof val !== 'string') continue
        const trimmed = val.trim()
        if (trimmed === '') continue
        if (baseKey === 'name' || baseKey === 'Name') {
            const decodedCandidate = trimmed.replace(/%(?:2f|5c)/gi, '/')
            if (!trimmed.includes('://') && !SCHEMELESS_SENSITIVE_PATH_RE.test(decodedCandidate)) continue
        } else if (
            (baseKey === 'ServerName' || baseKey === 'server_name') &&
            (trimmed === 'memory-journal-mcp' || trimmed === 'memory-journal')
        ) {
            continue
        }
        const hit = checkUriKeyTarget(trimmed)
        if (hit !== undefined) return hit
    }
    return undefined
}

function mayBeSensitiveResourceUri(raw: string): boolean {
    const lower = raw.toLowerCase()
    return (
        lower.includes('team') ||
        lower.includes('audit') ||
        lower.includes('metrics') ||
        lower.includes('insights') ||
        raw.includes('%') ||
        raw.includes('..') ||
        raw.includes('\\') ||
        /[\t\r\n]/.test(raw)
    )
}

/** Whether a resource URI, team/admin prompt, or capability flags require unconditional audit logging. */
export function isSensitiveAuditTarget(
    uriOrName: string,
    capabilities?: { requiresTeamScope?: boolean; requiresAuditScope?: boolean; requiresAdminScope?: boolean },
    operationType?: 'resource' | 'prompt'
): boolean {
    if (
        capabilities?.requiresTeamScope === true ||
        capabilities?.requiresAuditScope === true ||
        capabilities?.requiresAdminScope === true
    ) {
        return true
    }
    if (operationType === 'prompt') return isSensitivePromptName(uriOrName)
    if (operationType === 'resource') {
        if (!mayBeSensitiveResourceUri(uriOrName)) return false
        return isNormalizedSensitiveUri(normalizeAuditResourceUri(uriOrName))
    }
    if (!mayBeSensitiveResourceUri(uriOrName)) return isSensitivePromptName(uriOrName)
    const normalized = normalizeAuditResourceUri(uriOrName)
    return isNormalizedSensitiveUri(normalized) || isSensitivePromptName(uriOrName)
}

/** Derive the audit category for an audited resource or prompt operation. */
export function resolveResourceAuditCategory(
    uriOrName: string,
    operationType?: 'resource' | 'prompt'
): AuditCategory {
    if (operationType === 'prompt') {
        const trimmed = uriOrName.trim()
        const aliased = normalizePromptAliasForScope(trimmed)
        if (ADMIN_PROMPT_NAMES.has(trimmed) || ADMIN_PROMPT_NAMES.has(aliased)) return 'admin'
        if (TEAM_PROMPT_NAMES.has(trimmed) || TEAM_PROMPT_NAMES.has(aliased)) return 'team'
        return 'read'
    }
    if (operationType === 'resource') {
        const normalized = normalizeAuditResourceUri(uriOrName)
        if (/^memory:\/\/(?:audit|metrics\/users)(?:\/|$|\?|#)/i.test(normalized)) return 'audit'
        if (/^memory:\/\/(?:team|insights\/team-collaboration)(?:\/|$|\?|#)/i.test(normalized)) return 'team'
        return 'read'
    }
    return resolveSensitiveCategoryFromNormalized(normalizeAuditResourceUri(uriOrName), uriOrName)
}
