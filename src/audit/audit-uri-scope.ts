/**
 * memory-journal-mcp — Audit URI Scope Helpers
 *
 * [INTENT] Extracts and reconciles workspace_id / project_number scope metadata from
 * `memory://` resource URIs with fail-closed traversal, duplicate-param, and control-char checks.
 */

import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import type { RequestContext } from '../utils/request-context.js'
import { parseCanonicalPositiveInt } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import {
    classifyAuditWorkspaceString,
    decodeResourceRepoSegment,
    extractProjectNumberSlotFromResourceUrl,
    extractRepoPathFromResourceUrl,
    hasRawUriTraversalSegments,
    normalizeJournalResourceTarget,
} from './audit-batch-scope.js'
import type { AuditScopeMetadata } from './audit-query-helpers.js'

const URI_REPO_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

export interface UriAuditScopeDetails {
    scope: AuditScopeMetadata
    explicitWildcardWorkspace: boolean
    explicitInvalidProject: boolean
    explicitInvalidWorkspace?: boolean
    explicitBlankWorkspace?: boolean
    explicitZeroProject?: boolean
    rawProjectParam?: string
}

function classifyUriPathRepoSegment(
    decodedRepo: string | null | undefined
): 'none' | 'invalid' | 'wildcard' | 'default' | { workspaceId: string } {
    if (decodedRepo === undefined) return 'none'
    if (decodedRepo === null) return 'invalid'
    if (decodedRepo.length > 255 || URI_REPO_CONTROL_CHAR_RE.test(decodedRepo)) return 'invalid'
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

// [INVARIANT] URI-path project_number beats valid query overrides; repo-map ignores query params; blank/invalid/?project_number=0 suppresses pathProject.
function resolveUriProjectParamScope(
    parsed: URL,
    resourceHost: string,
    hasConflictingWsParam: boolean
): {
    projectNumber: number | undefined
    explicitInvalidProject: boolean
    explicitZeroProject: boolean
    rawProjectParam: string | undefined
} {
    const pathSlot = extractProjectNumberSlotFromResourceUrl(parsed)
    const pathProject = pathSlot.kind === 'valid' ? pathSlot.projectNumber : undefined
    const allowQueryProject =
        resourceHost !== 'repo-map' && !hasConflictingWsParam && pathSlot.kind !== 'invalid'
    const projParams =
        resourceHost !== 'repo-map' ? parsed.searchParams.getAll('project_number') : []
    if (projParams.length > 1) {
        return {
            projectNumber: undefined,
            explicitInvalidProject: true,
            explicitZeroProject: false,
            rawProjectParam: projParams[0],
        }
    }
    const projParam = projParams[0] ?? null
    const trimmedProj = projParam?.trim()
    let projectNumber: number | undefined
    let explicitInvalidProject = pathSlot.kind === 'invalid'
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
        explicitInvalidProject = true
        rawProjectParam = projParam
    }
    if (projectNumber === undefined && !explicitInvalidProject) projectNumber = pathProject
    return { projectNumber, explicitInvalidProject, explicitZeroProject, rawProjectParam }
}

function resolveUriWorkspaceParamScope(
    parsed: URL,
    resourceHost: string
): {
    workspaceId: string | undefined
    explicitWildcardWorkspace: boolean
    explicitInvalidWorkspace: boolean
    explicitBlankWorkspace: boolean
    hasConflictingWsParam: boolean
} {
    const decodedRepo = decodeResourceRepoSegment(extractRepoPathFromResourceUrl(parsed))
    const trimmedRepo = decodedRepo?.trim()
    const repoClass = classifyUriPathRepoSegment(decodedRepo)
    const hasConcretePathRepo = typeof repoClass === 'object'
    let workspaceId = hasConcretePathRepo ? repoClass.workspaceId : undefined
    let explicitWildcardWorkspace = repoClass === 'wildcard'
    let explicitInvalidWorkspace = repoClass === 'invalid'
    let explicitBlankWorkspace = false
    const wsParams = parsed.searchParams.getAll('workspace_id')
    const wsParam = wsParams.length === 1 ? (wsParams[0] ?? null) : null
    if (resourceHost !== 'repo-map' && wsParams.length > 1 && !hasConcretePathRepo) {
        explicitInvalidWorkspace = true
    }
    const hasConflictingWsParam =
        hasConcretePathRepo &&
        trimmedRepo !== undefined &&
        (wsParams.length > 1 ||
            (wsParam !== null && wsParam.trim().toLowerCase() !== trimmedRepo.toLowerCase()))
    const wsClass =
        resourceHost !== 'repo-map' &&
        !hasConcretePathRepo &&
        !explicitWildcardWorkspace &&
        !explicitInvalidWorkspace &&
        wsParam !== null
            ? classifyAuditWorkspaceString(wsParam)
            : null
    if (wsClass === 'invalid') explicitInvalidWorkspace = true
    else if (wsClass === 'blank') explicitBlankWorkspace = true
    else if (wsClass === 'wildcard') explicitWildcardWorkspace = true
    else if (wsClass !== null) workspaceId = wsClass.workspaceId
    const canUseDefault =
        workspaceId === undefined &&
        !explicitWildcardWorkspace &&
        !explicitInvalidWorkspace &&
        !explicitBlankWorkspace
    if (canUseDefault && repoClass === 'default' && trimmedRepo !== undefined) {
        workspaceId = sanitizeErrorForLogging(sliceForLogScrub(trimmedRepo)).slice(0, 255)
    }
    return {
        workspaceId,
        explicitWildcardWorkspace,
        explicitInvalidWorkspace,
        explicitBlankWorkspace,
        hasConflictingWsParam,
    }
}

/** Extract optional workspace_id / project_number query params or URI path scope from a memory:// URI. */
export function extractAuditScopeFromUriDetails(uri: string): UriAuditScopeDetails {
    if (hasRawUriTraversalSegments(uri)) {
        return {
            scope: {},
            explicitWildcardWorkspace: false,
            explicitInvalidProject: true,
            explicitInvalidWorkspace: true,
        }
    }
    let workspaceId: string | undefined
    let projectNumber: number | undefined
    let explicitWildcardWorkspace = false
    let explicitInvalidProject: boolean
    let explicitInvalidWorkspace: boolean
    let explicitBlankWorkspace = false
    let explicitZeroProject = false
    let rawProjectParam: string | undefined

    try {
        const parsed = new URL(uri)
        const { host: resourceHost } = normalizeJournalResourceTarget(parsed)
        const ws = resolveUriWorkspaceParamScope(parsed, resourceHost)
        workspaceId = ws.workspaceId
        explicitWildcardWorkspace = ws.explicitWildcardWorkspace
        explicitInvalidWorkspace = ws.explicitInvalidWorkspace
        explicitBlankWorkspace = ws.explicitBlankWorkspace
        const proj = resolveUriProjectParamScope(parsed, resourceHost, ws.hasConflictingWsParam)
        projectNumber = proj.projectNumber
        explicitInvalidProject = proj.explicitInvalidProject
        explicitZeroProject = proj.explicitZeroProject
        rawProjectParam = proj.rawProjectParam
    } catch {
        // Fail closed on malformed URIs so callers cannot fall back to active session scope
        explicitInvalidWorkspace = true
        explicitInvalidProject = true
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
        ...(explicitZeroProject ? { explicitZeroProject } : {}),
        ...(rawProjectParam !== undefined ? { rawProjectParam } : {}),
    }
}

export function extractAuditScopeFromUri(
    uri: string,
    applyFallback: (
        scope: AuditScopeMetadata,
        reqCtx: RequestContext | undefined,
        explicitWildcardWorkspace: boolean,
        runtime: object | null | undefined,
        suppressSessionFallback: boolean
    ) => AuditScopeMetadata,
    reqCtx?: RequestContext,
    runtime?: object | null,
    skipSessionFallback = false
): AuditScopeMetadata {
    const details = extractAuditScopeFromUriDetails(uri)
    if (skipSessionFallback) return details.scope
    return applyFallback(
        details.scope,
        reqCtx,
        details.explicitWildcardWorkspace,
        runtime,
        hasUriScopeFallbackSuppression(details)
    )
}
