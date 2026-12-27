/**
 * [INTENT] Tool-call `memory://` URI extraction and URI-vs-arg audit scope reconciliation.
 * [INVARIANT] Prefer explicit arg scope per dimension over URI scope when both exist; inherit URI
 * dimensions only when absent and matching, and suppress session fallback on dropped/invalid scope.
 */

import type { getRequestContext } from '../utils/request-context.js'
import { isRecord } from '../utils/type-guards.js'
import { DUMMY_FS_TOOL_SET } from '../auth/scope-map.js'
import { DUMMY_FILE_VIEW_TOOL_NAMES } from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import {
    extractEntryToResourceRewriteTarget,
    extractMemoryUriFromFileViewArgs,
} from './audit-filter-helpers.js'
import { isProjectRegistryNamedCall } from './audit-batch-scope.js'
import {
    findMemoryUriInArgs,
    resourceFallbackToolNames,
} from './audit-line-parser.js'
import { isGetPromptToolName } from './audit-prompt-codemode-scope.js'
import {
    applyActiveSessionScopeFallback,
    extractAuditScopeFromArgs,
    extractAuditScopeFromPromptArgs,
    extractAuditScopeFromUriDetails,
    extractToolArgAuditScopeSummary,
    hasUriScopeFallbackSuppression,
    isPromptDispatchToolName,
    resolvePromptDispatchTargetName,
    type AuditScopeMetadata,
} from './audit-query-helpers.js'

const DUMMY_FILE_VIEW_TOOL_SET = new Set<string>(DUMMY_FILE_VIEW_TOOL_NAMES)

function resolveTargetMemoryUri(
    toolName: string,
    args: unknown,
    canTargetResource: boolean,
    sensitiveTarget: string | undefined,
    isNamedProj: boolean,
    agentHealing: boolean
): string | undefined {
    if (toolName === 'get_entry_by_id') {
        return extractEntryToResourceRewriteTarget(toolName, args, agentHealing)
    }
    if (DUMMY_FILE_VIEW_TOOL_SET.has(toolName)) {
        return isRecord(args) ? extractMemoryUriFromFileViewArgs(args) : undefined
    }
    if (DUMMY_FS_TOOL_SET.has(toolName)) {
        return undefined
    }
    const allowBareBriefing = !isNamedProj && resourceFallbackToolNames.has(toolName)
    const rawArgUri =
        !isNamedProj && (canTargetResource || sensitiveTarget !== undefined)
            ? findMemoryUriInArgs(args, allowBareBriefing)
            : undefined
    return (
        (sensitiveTarget !== undefined && /^memory:\/\//i.test(sensitiveTarget)
            ? `memory://${sensitiveTarget.slice('memory://'.length)}`
            : undefined) ??
        rawArgUri ??
        (/^memory:\/\//i.test(toolName)
            ? `memory://${toolName.slice('memory://'.length)}`
            : undefined)
    )
}

function mergeUriAndArgAuditScope(
    uriDetails: ReturnType<typeof extractAuditScopeFromUriDetails>,
    argSummary: ReturnType<typeof extractToolArgAuditScopeSummary>,
    reqCtx: ReturnType<typeof getRequestContext>,
    runtime?: object | null
): AuditScopeMetadata {
    const uriScope = uriDetails.scope
    const {
        argScope,
        batchScope,
        hasBatch,
        suppressBatchFallback,
        hasExplicitWs,
        hasExplicitWildcard,
        hasOverlongWs,
        hasExplicitInvalidWs,
        hasExplicitProj,
        isNamedProjCall,
    } = argSummary

    const canInheritUriWorkspace =
        !hasExplicitWs &&
        uriScope.workspaceId !== undefined &&
        (!hasExplicitProj ||
            (argScope.projectNumber !== undefined &&
                uriScope.projectNumber === argScope.projectNumber))
    const canInheritUriProject =
        !hasExplicitProj &&
        !hasExplicitWildcard &&
        !hasExplicitInvalidWs &&
        !hasOverlongWs &&
        !isNamedProjCall &&
        uriScope.projectNumber !== undefined &&
        (!hasExplicitWs ||
            (argScope.workspaceId !== undefined &&
                uriScope.workspaceId?.toLowerCase() === argScope.workspaceId.toLowerCase()))
    const droppedUriCounterpart =
        (!hasExplicitWs && uriScope.workspaceId !== undefined && !canInheritUriWorkspace) ||
        (!hasExplicitProj && uriScope.projectNumber !== undefined && !canInheritUriProject)

    const mergedScope: AuditScopeMetadata = {
        ...(hasExplicitWs
            ? argScope.workspaceId !== undefined
                ? { workspaceId: argScope.workspaceId }
                : {}
            : canInheritUriWorkspace && uriScope.workspaceId !== undefined
              ? { workspaceId: uriScope.workspaceId }
              : {}),
        ...(hasExplicitProj
            ? argScope.projectNumber !== undefined
                ? { projectNumber: argScope.projectNumber }
                : {}
            : canInheritUriProject && uriScope.projectNumber !== undefined
              ? { projectNumber: uriScope.projectNumber }
              : {}),
    }

    const suppressFallback =
        droppedUriCounterpart ||
        hasExplicitInvalidWs ||
        hasOverlongWs ||
        isNamedProjCall ||
        (hasBatch && (suppressBatchFallback || batchScope.suppressFallback)) ||
        (hasExplicitProj ? argScope.projectNumber === undefined : uriDetails.explicitInvalidProject) ||
        (!hasExplicitWs &&
            (uriDetails.explicitInvalidWorkspace === true ||
                uriDetails.explicitBlankWorkspace === true))

    return applyActiveSessionScopeFallback(
        mergedScope,
        reqCtx,
        hasExplicitWs ? hasExplicitWildcard : uriDetails.explicitWildcardWorkspace,
        runtime,
        suppressFallback
    )
}

/**
 * [BOUNDARY] Resolve workspace/project audit scope across prompt, resource, and tool calls.
 * [INVARIANT] Prefer explicit arg scope per dimension over URI scope when both exist; inherit URI
 * dimensions only when absent and matching, and suppress session fallback on dropped/invalid scope.
 */
export function resolveToolCallAuditScope(
    toolName: string,
    args: unknown,
    canTargetResource: boolean,
    sensitiveTarget: string | undefined,
    reqCtx: ReturnType<typeof getRequestContext>,
    runtime?: object | null
): AuditScopeMetadata {
    if (isPromptDispatchToolName(toolName)) {
        const mode = isGetPromptToolName(toolName) ? 'get_prompt_tool' : 'direct_prompt_tool'
        return extractAuditScopeFromPromptArgs(
            resolvePromptDispatchTargetName(toolName, args),
            args,
            reqCtx,
            runtime,
            mode
        )
    }
    const isNamedProj = isProjectRegistryNamedCall(isRecord(args) ? args : {}, toolName)
    const uriTarget = resolveTargetMemoryUri(
        toolName,
        args,
        canTargetResource,
        sensitiveTarget,
        isNamedProj,
        reqCtx?.agentHealing !== false
    )
    if (uriTarget === undefined) {
        return extractAuditScopeFromArgs(args, reqCtx, runtime, false, toolName, isNamedProj)
    }
    const uriDetails = extractAuditScopeFromUriDetails(uriTarget)
    const uriSuppress = hasUriScopeFallbackSuppression(uriDetails)
    const rec = isRecord(args) ? args : undefined
    if (rec === undefined) {
        return applyActiveSessionScopeFallback(
            uriDetails.scope,
            reqCtx,
            uriDetails.explicitWildcardWorkspace,
            runtime,
            uriSuppress
        )
    }
    const argSummary = extractToolArgAuditScopeSummary(rec, toolName, runtime, isNamedProj)
    if (!argSummary.hasExplicitWs && !argSummary.hasExplicitProj) {
        return applyActiveSessionScopeFallback(
            uriDetails.scope,
            reqCtx,
            uriDetails.explicitWildcardWorkspace,
            runtime,
            uriSuppress
        )
    }
    return mergeUriAndArgAuditScope(uriDetails, argSummary, reqCtx, runtime)
}
