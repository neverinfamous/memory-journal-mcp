/**
 * memory-journal-mcp — Audit Query & Scope Helpers
 */

import type { RequestContext } from '../utils/request-context.js'
import { isRecord } from '../utils/type-guards.js'
import { getActiveSessionProject } from '../utils/workspace-resolver.js'
import {
    isGetPromptToolName,
    type PromptAuditDispatchMode,
} from './audit-prompt-codemode-scope.js'
import {
    extractBatchArgsScope,
    extractProjectRegistryNamedProject,
    extractProjectRegistryNamedWorkspace,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    isProjectRegistryNamedCall,
    reconcileTopAndBatchAuditScope,
} from './audit-batch-scope.js'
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
import {
    extractAuditScopeFromUri as extractAuditScopeFromUriWithFallback,
    extractAuditScopeFromUriDetails,
    hasUriScopeFallbackSuppression,
    type UriAuditScopeDetails,
} from './audit-uri-scope.js'

export {
    AUDIT_URI_KEYS,
    AUDIT_URI_KEY_PAIRS,
    classifyAuditWorkspaceString,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    firstDefinedNonBlank,
    firstNonEmptyString,
    iterAuditUriEntries,
} from './audit-batch-scope.js'
export { parseAuditLine } from './audit-line-parser.js'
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
export {
    extractAuditScopeFromUriDetails,
    hasUriScopeFallbackSuppression,
    type UriAuditScopeDetails,
}

export interface AuditScopeMetadata {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
}

/**
 * [INVARIANT] `explicitWildcardWorkspace` drops `workspaceId` while keeping `projectNumber`;
 * `runtime === null` suppresses session fallback; `workspaceId` fallback requires matching `projectNumber`.
 */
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
            explicitZeroProject: codeScope.hasExplicitProj === true && projNum === undefined,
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
export function extractAuditScopeFromArgs(toolArgs: unknown, reqCtx?: RequestContext, runtime?: object | null, skipSessionFallback = false, toolName?: string, precomputedIsNamedProj?: boolean): AuditScopeMetadata {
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
        const isNamedProjCall = !useBatchAliases && (precomputedIsNamedProj ?? isProjectRegistryNamedCall(args, toolName))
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
            } else if (
                namedProj.kind !== 'absent' &&
                (projClass.kind !== 'valid' ||
                    namedProj.kind !== 'valid' ||
                    projClass.projectNumber !== namedProj.projectNumber)
            ) {
                projClass = { kind: 'invalid' }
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

export function extractAuditScopeFromUri(
    uri: string,
    reqCtx?: RequestContext,
    runtime?: object | null,
    skipSessionFallback = false
): AuditScopeMetadata {
    return extractAuditScopeFromUriWithFallback(
        uri,
        applyActiveSessionScopeFallback,
        reqCtx,
        runtime,
        skipSessionFallback
    )
}

export interface ToolArgAuditScopeSummary {
    argScope: AuditScopeMetadata
    batchScope: ReturnType<typeof extractBatchArgsScope>
    hasBatch: boolean
    suppressBatchFallback: boolean
    hasExplicitWs: boolean
    hasExplicitWildcard: boolean
    hasOverlongWs: boolean
    hasExplicitInvalidWs: boolean
    hasExplicitProj: boolean
    isNamedProjCall: boolean
}

function resolveToolArgClasses(
    rec: Record<string, unknown>,
    hasBatch: boolean,
    isNamedProjCall: boolean
): {
    wsClass: ReturnType<typeof extractRawWorkspaceArgClass>
    rawProjClass: ReturnType<typeof extractRawProjectArgClass>
    projClass: ReturnType<typeof extractRawProjectArgClass>
    namedProj: ReturnType<typeof extractProjectRegistryNamedProject> | undefined
} {
    let wsClass = extractRawWorkspaceArgClass(rec, hasBatch)
    if (isNamedProjCall && wsClass.kind === 'absent') {
        wsClass = extractProjectRegistryNamedWorkspace(rec)
    }
    const rawProjClass = extractRawProjectArgClass(rec, hasBatch)
    let projClass = rawProjClass
    const namedProj = isNamedProjCall ? extractProjectRegistryNamedProject(rec) : undefined
    if (isNamedProjCall && namedProj !== undefined) {
        if (projClass.kind === 'absent') {
            projClass = namedProj
        } else if (
            namedProj.kind !== 'absent' &&
            (projClass.kind !== 'valid' ||
                namedProj.kind !== 'valid' ||
                projClass.projectNumber !== namedProj.projectNumber)
        ) {
            projClass = { kind: 'invalid' }
        }
    }
    return { wsClass, rawProjClass, projClass, namedProj }
}

function computeBatchExplicitFlags(
    wsClass: ReturnType<typeof extractRawWorkspaceArgClass>,
    rawProjClass: ReturnType<typeof extractRawProjectArgClass>,
    namedProj: ReturnType<typeof extractProjectRegistryNamedProject> | undefined,
    codeScope: ReturnType<typeof extractExecuteCodeAuditScope> | undefined,
    batchScope: ReturnType<typeof extractBatchArgsScope>,
    hasBatch: boolean
): { hasExplicitWs: boolean; hasExplicitProj: boolean; hasExplicitInvalidWs: boolean } {
    const hasExplicitInvalidWs =
        wsClass.kind === 'blank' ||
        wsClass.kind === 'invalid' ||
        codeScope?.hasExplicitInvalidWs === true ||
        (hasBatch &&
            (batchScope.anyInvalidWs === true || batchScope.suppressedMalformedOrOversized === true))
    const hasExplicitWs =
        wsClass.kind !== 'absent' ||
        codeScope?.hasExplicitWs === true ||
        (hasBatch &&
            (batchScope.workspaceId !== undefined ||
                batchScope.explicitWildcardWorkspace ||
                batchScope.anyInvalidWs === true ||
                batchScope.hasMixedWs === true ||
                batchScope.hasPartialWs === true ||
                batchScope.suppressedMalformedOrOversized === true))
    const hasExplicitProj =
        rawProjClass.kind !== 'absent' ||
        codeScope?.hasExplicitProj === true ||
        (namedProj !== undefined && namedProj.kind !== 'absent') ||
        (hasBatch &&
            (batchScope.projectNumber !== undefined ||
                batchScope.explicitZeroProject ||
                batchScope.hasMixedProj === true ||
                batchScope.hasPartialProj === true ||
                batchScope.suppressedMalformedOrOversized === true))
    return { hasExplicitWs, hasExplicitProj, hasExplicitInvalidWs }
}

function applyBatchScopeReconciliation(
    base: {
        workspaceId: string | undefined
        projectNumber: number | undefined
        explicitWildcardWorkspace: boolean
    },
    isCodeTool: boolean,
    codeScope: ReturnType<typeof extractExecuteCodeAuditScope> | undefined,
    wsClass: ReturnType<typeof resolveToolArgClasses>['wsClass'],
    projClass: ReturnType<typeof resolveToolArgClasses>['projClass'],
    batchScope: ReturnType<typeof extractBatchArgsScope>
): {
    workspaceId: string | undefined
    projectNumber: number | undefined
    explicitWildcardWorkspace: boolean
    suppressBatchFallback: boolean
} {
    const reconciled = reconcileTopAndBatchAuditScope({
        workspaceId: base.workspaceId,
        projectNumber: base.projectNumber,
        explicitWildcardWorkspace: base.explicitWildcardWorkspace,
        explicitZeroProject: isCodeTool
            ? codeScope?.hasExplicitProj === true && base.projectNumber === undefined
            : projClass.kind === 'invalid',
        explicitInvalidWorkspace: isCodeTool
            ? codeScope?.hasExplicitInvalidWs === true
            : wsClass.kind === 'blank' || wsClass.kind === 'invalid',
        batchScope,
    })
    return {
        workspaceId: reconciled.workspaceId,
        projectNumber: reconciled.projectNumber,
        explicitWildcardWorkspace: reconciled.explicitWildcardWorkspace,
        suppressBatchFallback: reconciled.suppressBatchFallback,
    }
}

/** Single-pass extraction of tool-arg scope metadata and explicit-presence flags for URI reconciliation. */
export function extractToolArgAuditScopeSummary(
    rec: Record<string, unknown>,
    toolName: string,
    runtime?: object | null,
    isNamedProjPrecomputed?: boolean
): ToolArgAuditScopeSummary {
    const batchScope = extractBatchArgsScope(rec)
    const hasBatch = batchScope.hasBatchContainer === true
    const isCodeTool = isExecuteCodeAuditToolName(toolName)
    const codeScope = isCodeTool ? extractExecuteCodeAuditScope(rec, runtime) : undefined
    const isNamedProjCall =
        !hasBatch && (isNamedProjPrecomputed ?? isProjectRegistryNamedCall(rec, toolName))
    const { wsClass, rawProjClass, projClass, namedProj } = resolveToolArgClasses(
        rec,
        hasBatch,
        isNamedProjCall
    )
    const base = {
        workspaceId: isCodeTool
            ? codeScope?.workspaceId
            : wsClass.kind === 'valid'
              ? wsClass.workspaceId
              : undefined,
        projectNumber: isCodeTool
            ? codeScope?.projectNumber
            : projClass.kind === 'valid'
              ? projClass.projectNumber
              : undefined,
        explicitWildcardWorkspace: isCodeTool
            ? codeScope?.explicitWildcardWorkspace === true
            : wsClass.kind === 'wildcard',
    }
    const hasOverlongWs =
        (wsClass.kind === 'valid' && wsClass.overlong === true) ||
        codeScope?.hasOverlongWs === true
    const { hasExplicitWs, hasExplicitProj, hasExplicitInvalidWs } = computeBatchExplicitFlags(
        wsClass,
        rawProjClass,
        namedProj,
        codeScope,
        batchScope,
        hasBatch
    )
    const resolved = hasBatch
        ? applyBatchScopeReconciliation(base, isCodeTool, codeScope, wsClass, projClass, batchScope)
        : { ...base, suppressBatchFallback: false }
    return {
        argScope: {
            ...(resolved.workspaceId !== undefined ? { workspaceId: resolved.workspaceId } : {}),
            ...(resolved.projectNumber !== undefined ? { projectNumber: resolved.projectNumber } : {}),
        },
        batchScope,
        hasBatch,
        suppressBatchFallback: resolved.suppressBatchFallback,
        isNamedProjCall,
        hasOverlongWs,
        hasExplicitInvalidWs,
        hasExplicitWs,
        hasExplicitWildcard: resolved.explicitWildcardWorkspace,
        hasExplicitProj,
    }
}

export { estimateOperationResultTokens } from './audit-arg-scrubber.js'
