/**
 * memory-journal-mcp — Audit Query & Scope Helpers
 *
 * Shared helpers for parsing JSONL audit entries, extracting
 * workspace/project scope from tool arguments and resource URIs,
 * and applying scope filters during audit searches.
 */

import type { RequestContext } from '../utils/request-context.js'
import { getActiveSessionProject } from '../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt, parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord } from '../utils/type-guards.js'
import {
    ADMIN_PROMPT_NAMES, canonicalizeMemoryResourceUri,
    normalizePromptAliasForScope, TEAM_PROMPT_NAMES,
} from '../auth/scope-map.js'
import {
    extractBatchArgsScope,
    firstDefinedNonBlank,
    firstNonEmptyString,
    iterAuditUriEntries,
} from './audit-batch-scope.js'
export {
    AUDIT_URI_KEYS,
    AUDIT_URI_KEY_PAIRS,
    firstDefinedNonBlank,
    firstNonEmptyString,
    iterAuditUriEntries,
} from './audit-batch-scope.js'
import type { AuditCategory } from './types.js'

export interface AuditScopeMetadata {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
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

export { parseAuditLine } from './audit-line-parser.js'

export {
    compileAuditSearchFilters,
    matchesAuditFilters,
    parseAuditBoundaryTimestampMs,
    type CompiledAuditSearchFilters,
} from './audit-filter-helpers.js'

/** Normalize resource URI targets (stripping fragments, canonicalizing dot segments/percent encoding, and adding `memory://` for scheme-less paths). */
export function normalizeAuditResourceUri(raw: string): string {
    const trimmed = raw.trim()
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
        if (isSensitivePromptName(trimmed)) {
            return trimmed
        }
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
    if (!mayBeSensitiveResourceUri(uriOrName)) {
        return isSensitivePromptName(uriOrName)
    }
    const normalized = normalizeAuditResourceUri(uriOrName)
    return isNormalizedSensitiveUri(normalized) || isSensitivePromptName(uriOrName)
}

/** Derive the audit category for an audited resource or prompt operation. */
export function resolveResourceAuditCategory(uriOrName: string): AuditCategory {
    return resolveSensitiveCategoryFromNormalized(normalizeAuditResourceUri(uriOrName), uriOrName)
}

export function applyActiveSessionScopeFallback(
    scope: AuditScopeMetadata,
    reqCtx?: RequestContext,
    explicitWildcardWorkspace = false,
    runtime?: object | null,
    suppressSessionFallback = false
): AuditScopeMetadata {
    if (explicitWildcardWorkspace) {
        return {
            ...(scope.projectNumber !== undefined ? { projectNumber: scope.projectNumber } : {}),
        }
    }
    const sessionProj =
        runtime === null ? {} : (reqCtx?.ephemeralSessionProject ?? getActiveSessionProject(runtime))
    const canFallbackWorkspace =
        !suppressSessionFallback &&
        (scope.projectNumber === undefined || scope.projectNumber === sessionProj.projectNumber)
    const workspaceId =
        scope.workspaceId ??
        (canFallbackWorkspace &&
        sessionProj.workspaceId !== undefined &&
        sessionProj.workspaceId.length > 0
            ? sessionProj.workspaceId
            : undefined)
    const canFallbackProject =
        !suppressSessionFallback &&
        (scope.workspaceId === undefined ||
            scope.workspaceId.toLowerCase() === sessionProj.workspaceId?.toLowerCase())
    const projectNumber =
        scope.projectNumber ?? (canFallbackProject ? sessionProj.projectNumber : undefined)
    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
}

/** Extract optional workspaceId / projectNumber from tool arguments and optional active session context. */
export function extractAuditScopeFromArgs(
    args: unknown,
    reqCtx?: RequestContext,
    runtime?: object | null,
    skipSessionFallback = false
): AuditScopeMetadata {
    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcardWorkspace = false
    let explicitZeroProject = false
    let suppressBatchFallback = false

    if (isRecord(args)) {
        const rawWs = firstNonEmptyString(args['workspace_id'], args['workspaceId'], args['workspace'])
        if (rawWs !== undefined) {
            const trimmedWs = rawWs.trim()
            if (trimmedWs === '*') explicitWildcardWorkspace = true
            else workspaceId = sanitizeErrorForLogging(sliceForLogScrub(trimmedWs)).slice(0, 255)
        }
        const rawProj = firstDefinedNonBlank(args['project_number'], args['projectNumber'])
        const parsedProject = parsePositiveProjectNumber(rawProj)
        if (parsedProject !== undefined) projectNumber = parsedProject
        else if (rawProj !== undefined) explicitZeroProject = true

        const needsBatchFallback =
            (workspaceId === undefined && !explicitWildcardWorkspace) ||
            (projectNumber === undefined && !explicitZeroProject)
        const batchScope = needsBatchFallback ? extractBatchArgsScope(args) : undefined
        if (batchScope !== undefined) {
            if (workspaceId === undefined && !explicitWildcardWorkspace) {
                explicitWildcardWorkspace = batchScope.explicitWildcardWorkspace
                if (!explicitWildcardWorkspace && batchScope.workspaceId !== undefined) {
                    workspaceId = batchScope.workspaceId
                }
            }
            if (projectNumber === undefined && !explicitZeroProject) {
                explicitZeroProject = batchScope.explicitZeroProject
                if (!explicitZeroProject && batchScope.projectNumber !== undefined) {
                    projectNumber = batchScope.projectNumber
                }
            }
            suppressBatchFallback = batchScope.suppressFallback
        }
    }

    const baseScope: AuditScopeMetadata = {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
    if (skipSessionFallback || suppressBatchFallback) return baseScope
    return applyActiveSessionScopeFallback(baseScope, reqCtx, explicitWildcardWorkspace, runtime, explicitZeroProject)
}

/** Extract the repository path segment from a scoped `memory://` resource URL. */
function extractRepoPathFromResourceUrl(parsed: URL): string | undefined {
    const host = parsed.hostname.toLowerCase()
    const stripped = parsed.pathname.replace(/^\/+/, '').trim()
    if (stripped.length === 0) return undefined
    if (
        host === 'briefing' ||
        host === 'agent-context' ||
        host === 'agent-id' ||
        host === 'graph' ||
        host === 'repo-map'
    ) {
        return stripped
    }
    if (host === 'actions' && stripped.startsWith('recent/')) {
        const repo = stripped.slice('recent/'.length).trim()
        return repo.length > 0 ? repo : undefined
    }
    if (host === 'github') {
        for (const prefix of ['status/', 'milestones/']) {
            if (stripped.startsWith(prefix)) {
                const repo = stripped.slice(prefix.length).trim()
                return repo.length > 0 ? repo : undefined
            }
        }
    }
    if (host === 'milestones' || host === 'kanban') {
        const lastSlash = stripped.lastIndexOf('/')
        if (lastSlash > 0 && /^\d+$/.test(stripped.slice(lastSlash + 1))) {
            const repo = stripped.slice(0, lastSlash).trim()
            return repo.length > 0 ? repo : undefined
        }
    }
    return undefined
}

function extractProjectNumberFromResourceUrl(parsed: URL): number | undefined {
    const host = parsed.hostname.toLowerCase()
    const segments = parsed.pathname.replace(/^\/+/, '').trim().split('/').filter(Boolean)
    const first = segments[0]
    if (first === undefined) return undefined
    if (host === 'projects' && segments.length === 2 && segments[1] === 'timeline') {
        return parseCanonicalPositiveInt(first)
    }
    if (
        host === 'commits' &&
        (segments.length === 1 ||
            (segments.length === 2 && (segments[1] === 'by-issue' || segments[1] === 'by-pr')))
    ) {
        return parseCanonicalPositiveInt(first)
    }
    if (host === 'staleness' && segments.length === 1) {
        return parseCanonicalPositiveInt(first)
    }
    if (host === 'kanban') {
        const lastSegment = segments[segments.length - 1]
        if (lastSegment !== undefined) return parseCanonicalPositiveInt(lastSegment)
    }
    return undefined
}

export interface UriAuditScopeDetails {
    scope: AuditScopeMetadata
    explicitWildcardWorkspace: boolean
    explicitInvalidProject: boolean
    explicitBlankWorkspace?: boolean
    explicitBlankProject?: boolean
    explicitZeroProject?: boolean
    rawProjectParam?: string
}

/** Extract optional workspace_id / project_number query params or URI path scope from a memory:// URI. */
export function extractAuditScopeFromUriDetails(uri: string): UriAuditScopeDetails {
    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcardWorkspace = false
    let explicitInvalidProject = false
    let explicitBlankWorkspace = false
    let explicitBlankProject = false
    let explicitZeroProject = false
    let rawProjectParam: string | undefined

    try {
        const parsed = new URL(uri)
        const wsParam = parsed.searchParams.get('workspace_id')
        if (wsParam !== null) {
            const trimmedWs = wsParam.trim()
            if (trimmedWs.length === 0) explicitBlankWorkspace = true
            else if (trimmedWs === '*') explicitWildcardWorkspace = true
            else workspaceId = sanitizeErrorForLogging(sliceForLogScrub(trimmedWs)).slice(0, 255)
        }
        const projParam = parsed.searchParams.get('project_number')
        const trimmedProj = projParam?.trim()
        if (trimmedProj === '0') {
            explicitZeroProject = true
            explicitInvalidProject = true
        } else if (projParam !== null && trimmedProj !== '') {
            const n = parseCanonicalPositiveInt(projParam)
            if (n !== undefined) projectNumber = n
            else {
                explicitInvalidProject = true
                rawProjectParam = projParam
            }
        } else if (projParam !== null) {
            explicitBlankProject = true
            rawProjectParam = projParam
        }
        if (workspaceId === undefined && !explicitWildcardWorkspace) {
            const rawRepo = extractRepoPathFromResourceUrl(parsed)
            if (rawRepo !== undefined) {
                let decodedRepo = rawRepo
                try {
                    decodedRepo = decodeURIComponent(rawRepo)
                } catch {
                    decodedRepo = rawRepo
                }
                if (decodedRepo.trim() === '*') explicitWildcardWorkspace = true
                else workspaceId = sanitizeErrorForLogging(sliceForLogScrub(decodedRepo)).slice(0, 255)
            }
        }
        if (projectNumber === undefined && !explicitInvalidProject) {
            projectNumber = extractProjectNumberFromResourceUrl(parsed)
        }
    } catch {
        // Ignore malformed URI strings during audit extraction
    }

    return {
        scope: {
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(projectNumber !== undefined ? { projectNumber } : {}),
        },
        explicitWildcardWorkspace,
        explicitInvalidProject,
        ...(explicitBlankWorkspace ? { explicitBlankWorkspace } : {}),
        ...(explicitBlankProject ? { explicitBlankProject } : {}),
        ...(explicitZeroProject ? { explicitZeroProject } : {}),
        ...(rawProjectParam !== undefined ? { rawProjectParam } : {}),
    }
}

export function extractAuditScopeFromUri(
    uri: string,
    reqCtx?: RequestContext,
    runtime?: object | null,
    skipSessionFallback = false
): AuditScopeMetadata {
    const details = extractAuditScopeFromUriDetails(uri)
    if (skipSessionFallback) return details.scope
    return applyActiveSessionScopeFallback(
        details.scope,
        reqCtx,
        details.explicitWildcardWorkspace,
        runtime,
        details.explicitInvalidProject
    )
}

export { estimateOperationResultTokens } from './audit-arg-scrubber.js'
