/**
 * memory-journal-mcp — Audit Query & Scope Helpers
 */

import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import type { RequestContext } from '../utils/request-context.js'
import { getActiveSessionProject } from '../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import {
    isGetPromptToolName,
    type PromptAuditDispatchMode,
} from './audit-prompt-codemode-scope.js'
import {
    classifyAuditWorkspaceString, decodeResourceRepoSegment, extractBatchArgsScope,
    extractProjectNumberSlotFromResourceUrl, extractProjectRegistryNamedProject,
    extractProjectRegistryNamedWorkspace, extractRawProjectArgClass,
    extractRawWorkspaceArgClass, extractRepoPathFromResourceUrl,
    hasRawUriTraversalSegments, isProjectRegistryNamedCall,
    normalizeJournalResourceTarget, reconcileTopAndBatchAuditScope,
} from './audit-batch-scope.js'
export {
    AUDIT_URI_KEYS, AUDIT_URI_KEY_PAIRS, classifyAuditWorkspaceString,
    extractRawProjectArgClass, extractRawWorkspaceArgClass,
    firstDefinedNonBlank, firstNonEmptyString, iterAuditUriEntries,
} from './audit-batch-scope.js'

export interface AuditScopeMetadata {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
}

export { parseAuditLine } from './audit-line-parser.js'

import {
    compileAuditSearchFilters,
    extractExecuteCodeAuditScope,
    extractRawPromptAuditScope,
    extractSensitiveTargetFromArgs,
    isExecuteCodeAuditToolName,
    isPromptDispatchToolName,
    isSensitiveAuditTarget,
    matchesAuditFilters,
    normalizeAuditResourceUri,
    parseAuditBoundaryTimestampMs,
    resolvePromptDispatchTargetName,
    resolveResourceAuditCategory,
    type CompiledAuditSearchFilters,
} from './audit-filter-helpers.js'
export {
    compileAuditSearchFilters,
    extractExecuteCodeAuditScope,
    extractSensitiveTargetFromArgs,
    isExecuteCodeAuditToolName,
    isPromptDispatchToolName,
    isSensitiveAuditTarget,
    matchesAuditFilters,
    normalizeAuditResourceUri,
    parseAuditBoundaryTimestampMs,
    resolvePromptDispatchTargetName,
    resolveResourceAuditCategory,
    type CompiledAuditSearchFilters,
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

import { isRecord } from '../utils/type-guards.js'
export function extractAuditScopeFromPromptArgs(
    promptName: string,
    rawArgs: unknown,
    reqCtx?: RequestContext,
    runtime?: object | null,
    mode: PromptAuditDispatchMode = 'prompts_get'
): AuditScopeMetadata {
    const raw = extractRawPromptAuditScope(promptName, rawArgs, runtime, mode)
    return applyActiveSessionScopeFallback(
        {
            ...(raw.workspaceId !== undefined ? { workspaceId: raw.workspaceId } : {}),
            ...(raw.projectNumber !== undefined ? { projectNumber: raw.projectNumber } : {}),
        },
        reqCtx,
        raw.explicitWildcardWorkspace,
        runtime,
        raw.suppressSessionFallback
    )
}

function resolveExecuteCodeArgsAuditScope(
    args: Record<string, unknown>,
    reqCtx: RequestContext | undefined,
    runtime: object | null | undefined,
    skipSessionFallback: boolean
): AuditScopeMetadata {
    const codeScope = extractExecuteCodeAuditScope(args, runtime)
    let wsId = codeScope.workspaceId
    let projNum = codeScope.projectNumber
    let isWildcard = codeScope.explicitWildcardWorkspace
    let suppress = codeScope.suppressSessionFallback
    const batchScope = extractBatchArgsScope(args)
    if (batchScope.hasBatchContainer === true) {
        const reconciled = reconcileTopAndBatchAuditScope({
            workspaceId: wsId,
            projectNumber: projNum,
            explicitWildcardWorkspace: isWildcard,
            explicitZeroProject: codeScope.hasExplicitInvalidWs === true,
            explicitInvalidWorkspace: codeScope.hasExplicitInvalidWs === true,
            batchScope,
        })
        wsId = reconciled.workspaceId
        projNum = reconciled.projectNumber
        isWildcard = reconciled.explicitWildcardWorkspace
        suppress = suppress || reconciled.suppressBatchFallback || reconciled.explicitZeroProject
    }
    const codeBase: AuditScopeMetadata = {
        ...(wsId !== undefined ? { workspaceId: wsId } : {}),
        ...(projNum !== undefined ? { projectNumber: projNum } : {}),
    }
    if (skipSessionFallback) return codeBase
    return applyActiveSessionScopeFallback(codeBase, reqCtx, isWildcard, runtime, suppress)
}

function resolvePromptDispatchArgsAuditScope(
    toolName: string,
    toolArgs: unknown,
    reqCtx: RequestContext | undefined,
    runtime: object | null | undefined,
    skipSessionFallback: boolean
): AuditScopeMetadata {
    const promptTarget = resolvePromptDispatchTargetName(toolName, toolArgs)
    const mode: PromptAuditDispatchMode = isGetPromptToolName(toolName)
        ? 'get_prompt_tool'
        : 'direct_prompt_tool'
    if (skipSessionFallback) {
        const raw = extractRawPromptAuditScope(promptTarget, toolArgs, runtime, mode)
        return {
            ...(raw.workspaceId !== undefined ? { workspaceId: raw.workspaceId } : {}),
            ...(raw.projectNumber !== undefined ? { projectNumber: raw.projectNumber } : {}),
        }
    }
    return extractAuditScopeFromPromptArgs(promptTarget, toolArgs, reqCtx, runtime, mode)
}

/** Extract optional workspaceId / projectNumber from tool arguments and optional active session context. */
export function extractAuditScopeFromArgs(toolArgs: unknown, reqCtx?: RequestContext, runtime?: object | null, skipSessionFallback = false, toolName?: string): AuditScopeMetadata {
    if (toolName !== undefined && isPromptDispatchToolName(toolName)) {
        return resolvePromptDispatchArgsAuditScope(toolName, toolArgs, reqCtx, runtime, skipSessionFallback)
    }
    const args = toolArgs
    if (isRecord(args) && isExecuteCodeAuditToolName(toolName)) {
        return resolveExecuteCodeArgsAuditScope(args, reqCtx, runtime, skipSessionFallback)
    }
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
        if (isNamedProjCall) {
            suppressNamedProjectFallback = true
            if (wsClass.kind === 'absent') {
                wsClass = extractProjectRegistryNamedWorkspace(args)
            }
        }
        if (wsClass.kind === 'wildcard') explicitWildcardWorkspace = true
        else if (wsClass.kind === 'valid') {
            workspaceId = wsClass.workspaceId
            if (wsClass.overlong === true) overlongWorkspace = true
        } else if (wsClass.kind === 'blank' || wsClass.kind === 'invalid') explicitInvalidWorkspace = true
        let projClass = extractRawProjectArgClass(args, useBatchAliases)
        if (isNamedProjCall) {
            const namedProj = extractProjectRegistryNamedProject(args)
            if (projClass.kind === 'absent') {
                projClass = namedProj
            } else if (namedProj.kind !== 'absent') {
                if (
                    projClass.kind !== 'valid' ||
                    namedProj.kind !== 'valid' ||
                    projClass.projectNumber !== namedProj.projectNumber
                ) {
                    projClass = { kind: 'invalid' }
                }
            }
        }
        if (projClass.kind === 'valid') projectNumber = projClass.projectNumber
        else if (projClass.kind === 'invalid') explicitZeroProject = true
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
