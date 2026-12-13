/**
 * memory-journal-mcp — Audit Query & Scope Helpers
 */

import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import type { RequestContext } from '../utils/request-context.js'
import { getActiveSessionProject } from '../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord } from '../utils/type-guards.js'
import {
    ADMIN_PROMPT_NAMES, canonicalizeMemoryResourceUri,
    normalizePromptAliasForScope, TEAM_PROMPT_NAMES,
} from '../auth/scope-map.js'
import {
    classifyAuditWorkspaceString, decodeResourceRepoSegment, extractBatchArgsScope,
    extractProjectNumberSlotFromResourceUrl, extractProjectRegistryNamedWorkspace,
    extractRawProjectArgClass, extractRawWorkspaceArgClass, extractRepoPathFromResourceUrl,
    hasRawUriTraversalSegments, isProjectRegistryNamedCall, iterAuditUriEntries,
    normalizeJournalResourceTarget, reconcileTopAndBatchAuditScope,
} from './audit-batch-scope.js'
export {
    AUDIT_URI_KEYS, AUDIT_URI_KEY_PAIRS, classifyAuditWorkspaceString,
    extractRawProjectArgClass, extractRawWorkspaceArgClass,
    firstDefinedNonBlank, firstNonEmptyString, iterAuditUriEntries,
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
        (canFallbackWorkspace && (sessionProj.workspaceId?.length ?? 0) > 0
            ? sessionProj.workspaceId
            : undefined)
    const canFallbackProject =
        !suppressSessionFallback &&
        (scope.workspaceId === undefined ||
            scope.workspaceId.toLowerCase() === sessionProj.workspaceId?.toLowerCase())
    const projectNumber = scope.projectNumber ?? (canFallbackProject ? sessionProj.projectNumber : undefined)
    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
}

/** Extract optional workspaceId / projectNumber from tool arguments and optional active session context. */
export function extractAuditScopeFromArgs(toolArgs: unknown, reqCtx?: RequestContext, runtime?: object | null, skipSessionFallback = false, toolName?: string): AuditScopeMetadata {
    const args = toolArgs
    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcardWorkspace = false
    let explicitZeroProject = false
    let explicitInvalidWorkspace = false
    let overlongWorkspace = false
    let suppressBatchFallback = false
    let suppressNamedProjectFallback = false
    if (isRecord(args)) {
        const batchScope = extractBatchArgsScope(args)
        const useBatchAliases = batchScope.hasBatchContainer === true
        let wsClass = extractRawWorkspaceArgClass(args, useBatchAliases)
        const isNamedProjCall = !useBatchAliases && isProjectRegistryNamedCall(args, toolName)
        if (isNamedProjCall && wsClass.kind === 'absent') {
            wsClass = extractProjectRegistryNamedWorkspace(args)
        }
        if (wsClass.kind === 'wildcard') explicitWildcardWorkspace = true
        else if (wsClass.kind === 'valid') {
            workspaceId = wsClass.workspaceId
            if (wsClass.overlong === true) overlongWorkspace = true
        } else if (wsClass.kind === 'blank' || wsClass.kind === 'invalid') explicitInvalidWorkspace = true
        const projClass = extractRawProjectArgClass(args, useBatchAliases)
        if (projClass.kind === 'valid') projectNumber = projClass.projectNumber
        else if (projClass.kind === 'invalid') explicitZeroProject = true
        if (isNamedProjCall && projClass.kind === 'absent') suppressNamedProjectFallback = true
        if (useBatchAliases) {
            const reconciled = reconcileTopAndBatchAuditScope({
                workspaceId,
                projectNumber,
                explicitWildcardWorkspace,
                explicitZeroProject,
                explicitInvalidWorkspace,
                batchScope,
            })
            workspaceId = reconciled.workspaceId
            projectNumber = reconciled.projectNumber
            explicitWildcardWorkspace = reconciled.explicitWildcardWorkspace
            explicitZeroProject = reconciled.explicitZeroProject
            suppressBatchFallback = reconciled.suppressBatchFallback
        }
    }
    const baseScope: AuditScopeMetadata = {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
    if (skipSessionFallback || suppressBatchFallback) return baseScope
    return applyActiveSessionScopeFallback(
        baseScope, reqCtx, explicitWildcardWorkspace, runtime,
        explicitZeroProject || explicitInvalidWorkspace || overlongWorkspace || suppressNamedProjectFallback
    )
}

export interface UriAuditScopeDetails {
    scope: AuditScopeMetadata
    explicitWildcardWorkspace: boolean
    explicitInvalidProject: boolean
    explicitInvalidWorkspace?: boolean
    explicitBlankWorkspace?: boolean
    explicitBlankProject?: boolean
    explicitZeroProject?: boolean
    rawProjectParam?: string
}

function classifyUriPathRepoSegment(
    decodedRepo: string | null | undefined
): 'none' | 'invalid' | 'wildcard' | 'default' | { workspaceId: string } {
    if (decodedRepo === undefined) return 'none'
    if (decodedRepo === null) return 'invalid'
    if (decodedRepo.length > 255 || /[\p{Cc}\u2028\u2029]/u.test(decodedRepo)) return 'invalid'
    const trimmed = decodedRepo.trim()
    if (
        trimmed.length === 0 ||
        decodedRepo.startsWith('/') ||
        decodedRepo.endsWith('/') ||
        trimmed.startsWith('/') ||
        trimmed.endsWith('/') ||
        decodedRepo.split('/').some((seg) => {
            const s = seg.trim()
            return s === '' || s === '.' || s === '..'
        })
    ) {
        return 'invalid'
    }
    if (trimmed === '*') return 'wildcard'
    if (isForbiddenProjectKey(decodedRepo)) return 'invalid'
    if (trimmed.toLowerCase() === 'default') return 'default'
    return { workspaceId: sanitizeErrorForLogging(sliceForLogScrub(trimmed)).slice(0, 255) }
}

/** True when an explicit URI query/path scope was invalid or blank and must suppress active-session fallback. */
export function hasUriScopeFallbackSuppression(details: UriAuditScopeDetails): boolean {
    return (
        details.explicitInvalidProject ||
        details.explicitInvalidWorkspace === true ||
        details.explicitBlankWorkspace === true
    )
}

function resolveUriProjectParamScope(
    parsed: URL,
    resourceHost: string,
    hasConflictingWsParam: boolean
): {
    projectNumber: number | undefined
    explicitInvalidProject: boolean
    explicitBlankProject: boolean
    explicitZeroProject: boolean
    rawProjectParam: string | undefined
} {
    const pathSlot = extractProjectNumberSlotFromResourceUrl(parsed)
    const pathProject = pathSlot.kind === 'valid' ? pathSlot.projectNumber : undefined
    const allowQueryProject =
        resourceHost !== 'repo-map' && !hasConflictingWsParam && pathSlot.kind !== 'invalid'
    const projParams = resourceHost !== 'repo-map' ? parsed.searchParams.getAll('project_number') : []
    if (projParams.length > 1) {
        return {
            projectNumber: undefined,
            explicitInvalidProject: true,
            explicitBlankProject: false,
            explicitZeroProject: false,
            rawProjectParam: projParams[0],
        }
    }
    const projParam = projParams[0] ?? null
    const trimmedProj = projParam?.trim()
    let projectNumber: number | undefined
    let explicitInvalidProject = pathSlot.kind === 'invalid'
    let explicitBlankProject = false
    let explicitZeroProject = false
    let rawProjectParam: string | undefined
    if (trimmedProj === '0') {
        explicitZeroProject = true
        explicitInvalidProject = true
    } else if (projParam !== null && trimmedProj !== '') {
        const n = parseCanonicalPositiveInt(projParam)
        if (n !== undefined) projectNumber = pathProject ?? (allowQueryProject ? n : undefined)
        else {
            explicitInvalidProject = true
            rawProjectParam = projParam
        }
    } else if (projParam !== null) {
        explicitBlankProject = true
        rawProjectParam = projParam
    }
    if (projectNumber === undefined && !explicitInvalidProject) projectNumber = pathProject
    return { projectNumber, explicitInvalidProject, explicitBlankProject, explicitZeroProject, rawProjectParam }
}

/** Extract optional workspace_id / project_number query params or URI path scope from a memory:// URI. */
export function extractAuditScopeFromUriDetails(uri: string): UriAuditScopeDetails {
    if (hasRawUriTraversalSegments(uri)) {
        return { scope: {}, explicitWildcardWorkspace: false, explicitInvalidProject: true, explicitInvalidWorkspace: true }
    }
    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcardWorkspace = false
    let explicitInvalidProject = false
    let explicitInvalidWorkspace = false
    let explicitBlankWorkspace = false
    let explicitBlankProject = false
    let explicitZeroProject = false
    let rawProjectParam: string | undefined

    try {
        const parsed = new URL(uri)
        const { host: resourceHost } = normalizeJournalResourceTarget(parsed)
        const decodedRepo = decodeResourceRepoSegment(extractRepoPathFromResourceUrl(parsed))
        const trimmedRepo = decodedRepo?.trim()
        const repoClass = classifyUriPathRepoSegment(decodedRepo)
        const hasConcretePathRepo = typeof repoClass === 'object'
        if (repoClass === 'wildcard') explicitWildcardWorkspace = true
        else if (repoClass === 'invalid') explicitInvalidWorkspace = true
        else if (hasConcretePathRepo) workspaceId = repoClass.workspaceId
        const wsParams = parsed.searchParams.getAll('workspace_id')
        const wsParam = wsParams.length === 1 ? (wsParams[0] ?? null) : null
        if (resourceHost !== 'repo-map' && wsParams.length > 1 && !hasConcretePathRepo) {
            explicitInvalidWorkspace = true
        }
        const hasConflictingWsParam =
            hasConcretePathRepo &&
            trimmedRepo !== undefined &&
            (wsParams.length > 1 || (wsParam !== null && wsParam.trim().toLowerCase() !== trimmedRepo.toLowerCase()))
        if (resourceHost !== 'repo-map' && !hasConcretePathRepo && !explicitWildcardWorkspace && !explicitInvalidWorkspace && wsParam !== null) {
            const wsClass = classifyAuditWorkspaceString(wsParam)
            if (wsClass === 'invalid') explicitInvalidWorkspace = true
            else if (wsClass === 'blank') explicitBlankWorkspace = true
            else if (wsClass === 'wildcard') explicitWildcardWorkspace = true
            else workspaceId = wsClass.workspaceId
        }
        const canUseDefault = workspaceId === undefined && !explicitWildcardWorkspace && !explicitInvalidWorkspace && !explicitBlankWorkspace
        if (canUseDefault && repoClass === 'default' && trimmedRepo !== undefined) {
            workspaceId = sanitizeErrorForLogging(sliceForLogScrub(trimmedRepo)).slice(0, 255)
        }
        const proj = resolveUriProjectParamScope(parsed, resourceHost, hasConflictingWsParam)
        projectNumber = proj.projectNumber
        explicitInvalidProject = proj.explicitInvalidProject
        explicitBlankProject = proj.explicitBlankProject
        explicitZeroProject = proj.explicitZeroProject
        rawProjectParam = proj.rawProjectParam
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
        ...(explicitInvalidWorkspace ? { explicitInvalidWorkspace } : {}),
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
        hasUriScopeFallbackSuppression(details)
    )
}

export { estimateOperationResultTokens } from './audit-arg-scrubber.js'
