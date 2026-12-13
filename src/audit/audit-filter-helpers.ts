/**
 * Pre-compiled filter matching helpers for JSONL audit log searches.
 */

import {
    ADMIN_PROMPT_NAMES,
    canonicalizeMemoryResourceUri,
    normalizePromptAliasForScope,
    TEAM_PROMPT_NAMES,
} from '../auth/scope-map.js'
import {
    DUMMY_GET_PROMPT_TOOL_NAMES,
    DUMMY_PROMPT_TOOL_NAMES,
} from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { isRecord } from '../utils/type-guards.js'
import { resolveEffectiveProjectRegistry } from '../utils/workspace-resolver.js'
import { uniqueWorkspaceForProject } from '../utils/workspace-registry-match.js'
import {
    classifyAuditWorkspaceString,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    iterAuditUriEntries,
} from './audit-batch-scope.js'
import type { AuditCategory, AuditEntry, AuditSearchFilters } from './types.js'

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

const GET_PROMPT_TOOL_SET = new Set<string>(DUMMY_GET_PROMPT_TOOL_NAMES)
const DIRECT_PROMPT_TOOL_SET = new Set<string>([
    ...DUMMY_PROMPT_TOOL_NAMES,
    'optimize-journal',
    'optimize_journal',
    'optimizeJournal',
])
const PROMPT_NAME_ARG_KEYS = ['name', 'prompt', 'prompt_name', 'Name', 'promptName'] as const

export function isPromptDispatchToolName(toolName: string): boolean {
    return GET_PROMPT_TOOL_SET.has(toolName) || DIRECT_PROMPT_TOOL_SET.has(toolName)
}

export function resolvePromptDispatchTargetName(toolName: string, args: unknown): string {
    if (!GET_PROMPT_TOOL_SET.has(toolName)) return toolName
    if (isRecord(args)) {
        for (const k of PROMPT_NAME_ARG_KEYS) {
            const raw = args[k]
            if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
        }
    }
    return 'load-briefing'
}

function mergeOuterAndNestedPromptArgs(rawArgs: unknown): Record<string, unknown> | 'conflict' {
    if (!isRecord(rawArgs)) return {}
    if (!isRecord(rawArgs['arguments'])) return rawArgs
    const nested = rawArgs['arguments']
    const outerWs = extractRawWorkspaceArgClass(rawArgs, true)
    const innerWs = extractRawWorkspaceArgClass(nested, true)
    if (outerWs.kind !== 'absent' && innerWs.kind !== 'absent') {
        if (
            outerWs.kind !== 'valid' ||
            innerWs.kind !== 'valid' ||
            outerWs.workspaceId.toLowerCase() !== innerWs.workspaceId.toLowerCase()
        ) {
            return 'conflict'
        }
    }
    const outerProj = extractRawProjectArgClass(rawArgs, true)
    const innerProj = extractRawProjectArgClass(nested, true)
    if (outerProj.kind !== 'absent' && innerProj.kind !== 'absent') {
        if (
            outerProj.kind !== 'valid' ||
            innerProj.kind !== 'valid' ||
            outerProj.projectNumber !== innerProj.projectNumber
        ) {
            return 'conflict'
        }
    }
    return { ...rawArgs, ...nested }
}

export interface RawPromptScopeExtraction {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    explicitWildcardWorkspace: boolean
    suppressSessionFallback: boolean
}

export function extractRawPromptAuditScope(
    promptName: string,
    rawArgs: unknown,
    runtime?: object | null
): RawPromptScopeExtraction {
    const canonical = normalizePromptAliasForScope(promptName)
    const effectiveName = canonical === 'briefing' ? 'load-briefing' : canonical
    const merged = mergeOuterAndNestedPromptArgs(rawArgs)
    if (merged === 'conflict') {
        return { explicitWildcardWorkspace: false, suppressSessionFallback: true }
    }
    const wsClass = extractRawWorkspaceArgClass(merged, true)
    const projClass = extractRawProjectArgClass(merged, true)

    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcard = wsClass.kind === 'wildcard'
    let suppress = wsClass.kind === 'blank' || wsClass.kind === 'invalid' || projClass.kind === 'invalid'
    if (wsClass.kind === 'valid') {
        workspaceId = wsClass.workspaceId
        if (wsClass.overlong === true) suppress = true
    }
    if (projClass.kind === 'valid') projectNumber = projClass.projectNumber

    if (effectiveName === 'load-briefing' && wsClass.kind === 'absent' && typeof merged['projects'] === 'string') {
        const tokens = merged['projects']
            .split(/[,\s]+/)
            .map((t) => t.trim())
            .filter((t) => t !== '')
        if (tokens.length > 1) {
            return { explicitWildcardWorkspace: false, suppressSessionFallback: true }
        }
        const single = tokens[0]
        if (single !== undefined) {
            const num = /^#?[+-]?\d+$/.test(single) ? parsePositiveProjectNumber(single.replace(/^#/, '')) : undefined
            if (single === '*') explicitWildcard = true
            else if (num !== undefined) {
                if (projectNumber !== undefined && projectNumber !== num) {
                    return { explicitWildcardWorkspace: false, suppressSessionFallback: true }
                }
                projectNumber = num
                const reg = resolveEffectiveProjectRegistry(undefined, runtime)
                workspaceId = uniqueWorkspaceForProject(num, reg)
                suppress = true
            } else {
                const cls = classifyAuditWorkspaceString(single)
                if (cls === 'invalid' || cls === 'blank') suppress = true
                else if (cls === 'wildcard') explicitWildcard = true
                else workspaceId = cls.workspaceId
            }
        }
    }

    if (effectiveName === 'optimize-journal') {
        if (wsClass.kind === 'absent' && projClass.kind === 'absent') {
            return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
        }
        if (workspaceId === undefined && projectNumber !== undefined && !suppress) {
            const reg = resolveEffectiveProjectRegistry(undefined, runtime)
            workspaceId = uniqueWorkspaceForProject(projectNumber, reg)
        }
        suppress = true
    }

    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
        explicitWildcardWorkspace: explicitWildcard,
        suppressSessionFallback: suppress,
    }
}

const SENSITIVE_AUDIT_URI_RE =
    /^memory:\/\/(?:team|audit|metrics\/users|insights\/team-collaboration)(?:\/|$|\?|#)/i
const SCHEMELESS_SENSITIVE_PATH_RE =
    /^(?:team|audit)(?:[/?#]|$)|^(?:metrics|insights)[/?#]/i
const PROMPT_TARGET_KEYS = ['name', 'prompt', 'prompt_name', 'Name', 'promptName'] as const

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

/** Extract a sensitive resource URI or team/admin prompt target from tool arguments, if present. */
export function extractSensitiveTargetFromArgs(toolName: string, args: unknown): string | undefined {
    if (/^memory:\/\//i.test(toolName)) {
        const hit = checkUriKeyTarget(toolName)
        if (hit !== undefined) return hit
    }
    if (!isRecord(args)) return undefined
    let trimmedName: string | undefined
    let trimmedCapName: string | undefined
    for (const { key, baseKey, val } of iterAuditUriEntries(args)) {
        if (typeof val !== 'string') continue
        const trimmed = val.trim()
        if (trimmed === '') continue
        if (baseKey === 'name' || baseKey === 'Name') {
            if (key === 'name') trimmedName = trimmed
            else if (key === 'Name') trimmedCapName = trimmed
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
    for (const key of PROMPT_TARGET_KEYS) {
        const rawPromptArg = args[key]
        const trimmed =
            key === 'name'
                ? trimmedName
                : key === 'Name'
                  ? trimmedCapName
                  : typeof rawPromptArg === 'string'
                    ? rawPromptArg.trim()
                    : ''
        if (trimmed === undefined || trimmed === '') continue
        if (isSensitivePromptName(trimmed)) return trimmed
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
    capabilities?: { requiresTeamScope?: boolean; requiresAuditScope?: boolean; requiresAdminScope?: boolean }
): boolean {
    if (
        capabilities?.requiresTeamScope === true ||
        capabilities?.requiresAuditScope === true ||
        capabilities?.requiresAdminScope === true
    ) {
        return true
    }
    if (!mayBeSensitiveResourceUri(uriOrName)) return isSensitivePromptName(uriOrName)
    const normalized = normalizeAuditResourceUri(uriOrName)
    return isNormalizedSensitiveUri(normalized) || isSensitivePromptName(uriOrName)
}

/** Derive the audit category for an audited resource or prompt operation. */
export function resolveResourceAuditCategory(uriOrName: string): AuditCategory {
    return resolveSensitiveCategoryFromNormalized(normalizeAuditResourceUri(uriOrName), uriOrName)
}
