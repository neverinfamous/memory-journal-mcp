/**
 * memory-journal-mcp — Audit Interceptor
 *
 * Wraps tool, resource, and prompt execution to produce JSONL audit entries with token estimates.
 */

import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { AuditLogger } from './audit-logger.js'
import type { AuditCategory, AuditEntry } from './types.js'
import { DUMMY_FS_TOOL_SET, getRequiredScope } from '../auth/scope-map.js'
import { getToolGroup } from '../filtering/tool-filter.js'
import { getAuthContext } from '../auth/auth-context.js'
import { getGrantedAuthScopes } from '../auth/validation.js'
import { getRequestContext } from '../utils/request-context.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { isRecord } from '../utils/type-guards.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { scrubBoundedLogString } from '../utils/sanitize-value-helpers.js'
import { scrubAuditArgs } from './audit-arg-scrubber.js'
import { estimateErrorTokens, inspectToolResult } from './audit-result-inspector.js'
import type { SandboxAuditMetrics } from '../observability/sandbox-metrics.js'
import {
    applyActiveSessionScopeFallback, classifyAuditWorkspaceString, estimateOperationResultTokens,
    extractAuditScopeFromUriDetails, extractSensitiveTargetFromArgs,
    hasUriScopeFallbackSuppression,
    isSensitiveAuditTarget, resolveResourceAuditCategory, type AuditScopeMetadata,
} from './audit-query-helpers.js'
import { extractEntryToResourceRewriteTarget } from './audit-filter-helpers.js'
import { isProjectRegistryNamedCall } from './audit-line-parser.js'
import { resolveToolCallAuditScope } from './audit-file-helpers.js'

/** Public tool handler function signature (note: `AuditInterceptor.around()` wraps a zero-argument thunk). */
export type AuditToolHandlerFn = (args: Record<string, unknown>) => Promise<unknown>

/**
 * Audit interceptor interface — provides an `around` method
 * to wrap tool execution with audit logging.
 */
export interface AuditInterceptor {
    /**
     * Wrap a tool invocation with audit logging.
     * Returns the tool result unchanged; re-throws any errors.
     *
     * @param toolName  MCP tool name
     * @param args      Tool input arguments
     * @param fn        The actual tool handler to execute
     */
    around<T>(toolName: string, args: unknown, fn: () => Promise<T>): Promise<T>
}

/** Non-read scopes are always audited; read scope is audited when auditReads is enabled or targeting a sensitive URI/prompt. */
const ALWAYS_AUDITED_SCOPES = new Set(['write', 'admin', 'team', 'audit', 'full'])

function scopeToCategory(scope: string): AuditCategory {
    if (scope === 'admin' || scope === 'full') return 'admin'
    if (scope === 'team') return 'team'
    if (scope === 'audit') return 'audit'
    if (scope === 'read') return 'read'
    return 'write'
}

/**
 * Generate a short request ID for audit correlation.
 * Format: "aud-<timestamp-base36>-<random-hex>". The suffix is cryptographic so
 * audit ids are not predictable from Math.random().
 */
function generateRequestId(): string {
    const ts = Date.now().toString(36)
    const rand = randomBytes(4).toString('hex')
    return `aud-${ts}-${rand}`
}

function buildToolAuditEntry(params: {
    requestId: string
    toolName: string
    scope: string
    sensitiveTarget: string | undefined
    user: string | null
    scopes: string[]
    sessionId: string | undefined
    durationMs: number
    success: boolean
    error: string | undefined
    tokenEstimate: number | undefined
    sandboxMetrics?: SandboxAuditMetrics | undefined
    useTestDb?: boolean | undefined
    redact: boolean
    args: unknown
    scopeMeta: AuditScopeMetadata
}): AuditEntry {
    const {
        requestId,
        toolName,
        scope,
        sensitiveTarget,
        user,
        scopes,
        sessionId,
        durationMs,
        success,
        error,
        tokenEstimate,
        redact,
        args,
        scopeMeta,
    } = params
    const isReadScope = scope === 'read'
    const isMemorySensitiveTarget =
        sensitiveTarget !== undefined && /^memory:\/\//i.test(sensitiveTarget)
    const readCategory =
        sensitiveTarget !== undefined ? resolveResourceAuditCategory(sensitiveTarget) : 'read'
    const category =
        isReadScope || isMemorySensitiveTarget ? readCategory : scopeToCategory(scope)
    const effectiveScope =
        isReadScope && (readCategory === 'audit' || readCategory === 'team' || readCategory === 'admin')
            ? readCategory
            : scope
    const sanitizedError = error
    const scrubbedArgs = !isReadScope && !redact ? scrubAuditArgs(args) : undefined

    return {
        timestamp: new Date().toISOString(),
        requestId,
        tool: toolName,
        category,
        scope: effectiveScope,
        user,
        scopes,
        ...(sessionId !== undefined ? { sessionId } : {}),
        durationMs,
        success,
        ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
        ...(scrubbedArgs !== undefined ? { args: scrubbedArgs } : {}),
        ...(tokenEstimate !== undefined ? { tokenEstimate } : {}),
        ...(params.sandboxMetrics !== undefined ? { sandboxMetrics: params.sandboxMetrics } : {}),
        ...(scopeMeta.workspaceId !== undefined ? { workspaceId: scopeMeta.workspaceId } : {}),
        ...(scopeMeta.projectNumber !== undefined
            ? { projectNumber: scopeMeta.projectNumber }
            : {}),
        ...(params.useTestDb === true ? { useTestDb: true } : {}),
    }
}

interface AuditedToolTarget {
    scope: ReturnType<typeof getRequiredScope>
    canTargetSensitiveResourceOrPrompt: boolean
    sensitiveTarget: string | undefined
    shouldAudit: boolean
}

function resolveAuditedToolTarget(
    toolName: string,
    args: unknown,
    auditReads: boolean,
    reqCtx: ReturnType<typeof getRequestContext>
): AuditedToolTarget {
    const scope = getRequiredScope(toolName)
    const isReadScope = scope === 'read'
    const isEntryRewrite = extractEntryToResourceRewriteTarget(toolName, args, reqCtx?.agentHealing !== false) !== undefined
    const isPotentialSensitiveRead =
        DUMMY_FS_TOOL_SET.has(toolName) ||
        isEntryRewrite ||
        /^memory:\/\//i.test(toolName) ||
        (isReadScope &&
            (toolName === 'read_resource' ||
                toolName === 'get_prompt' ||
                getToolGroup(toolName) === undefined))
    const isNamedProj = isPotentialSensitiveRead
        ? isProjectRegistryNamedCall(isRecord(args) ? args : {}, toolName)
        : false
    const canTargetSensitiveResourceOrPrompt = !isNamedProj && isPotentialSensitiveRead
    const sensitiveTarget = canTargetSensitiveResourceOrPrompt ? extractSensitiveTargetFromArgs(toolName, args) : undefined
    const shouldAudit = ALWAYS_AUDITED_SCOPES.has(scope) || auditReads || sensitiveTarget !== undefined
    return { scope, canTargetSensitiveResourceOrPrompt, sensitiveTarget, shouldAudit }
}

async function executeAuditedTool<T>(
    auditLogger: AuditLogger,
    auditReads: boolean,
    toolName: string,
    args: unknown,
    fn: () => Promise<T>,
    runtime?: object | null
): Promise<T> {
    const reqCtx = getRequestContext()
    const { scope, canTargetSensitiveResourceOrPrompt, sensitiveTarget, shouldAudit } = resolveAuditedToolTarget(
        toolName,
        args,
        auditReads,
        reqCtx
    )

    if (!shouldAudit) {
        return fn()
    }

    const authCtx = getAuthContext()
    const user = authCtx?.authenticated === true ? (authCtx.claims?.sub ?? null) : null
    const scopes = getGrantedAuthScopes(authCtx)
    const sessionId = reqCtx?.sessionId
    const useTestDb = reqCtx?.useTestDb === true ? true : undefined
    const scopeMeta = resolveToolCallAuditScope(
        toolName,
        args,
        canTargetSensitiveResourceOrPrompt,
        sensitiveTarget,
        reqCtx,
        runtime
    )
    const requestId = generateRequestId()
    const start = performance.now()
    let success = false
    let error: string | undefined
    let tokenEstimate: number | undefined
    let sandboxMetrics: SandboxAuditMetrics | undefined

    try {
        const result = await fn()
        const inspected = inspectToolResult(result, true, toolName)
        success = inspected.success
        error = inspected.error
        tokenEstimate = inspected.tokenEstimate
        sandboxMetrics = inspected.sandboxMetrics
        return result
    } catch (err) {
        error = scrubBoundedLogString(err instanceof Error ? err.message : String(err), sanitizeErrorForLogging)
        tokenEstimate = estimateErrorTokens(error)
        throw err
    } finally {
        auditLogger.log(
            buildToolAuditEntry({
                requestId,
                toolName,
                scope,
                sensitiveTarget,
                user,
                scopes,
                sessionId,
                durationMs: Math.round(performance.now() - start),
                success,
                error,
                tokenEstimate,
                sandboxMetrics,
                useTestDb,
                redact: auditLogger.config.redact,
                args,
                scopeMeta,
            })
        )
    }
}

/**
 * Create an audit interceptor bound to the given logger.
 *
 * @param auditLogger  The JSONL audit logger
 * @param runtime      Optional server runtime instance for per-instance scope and transport resolution
 */
export function createAuditInterceptor(
    auditLogger: AuditLogger,
    runtime?: object | null
): AuditInterceptor {
    const auditReads = auditLogger.config.auditReads

    return {
        around<T>(toolName: string, args: unknown, fn: () => Promise<T>): Promise<T> {
            return executeAuditedTool(auditLogger, auditReads, toolName, args, fn, runtime)
        },
    }
}

export interface AuditOperationOptions {
    forceAudit?: boolean | undefined
    resourceUri?: string | undefined
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    runtime?: object | null | undefined
    capabilities?:
        | {
              requiresTeamScope?: boolean
              requiresAuditScope?: boolean
              requiresAdminScope?: boolean
          }
        | undefined
}

function resolveAuditOperationCategory(
    target: string,
    operationType: 'resource' | 'prompt',
    capabilities?: AuditOperationOptions['capabilities']
): AuditCategory {
    if (capabilities?.requiresAdminScope === true) return 'admin'
    if (capabilities?.requiresAuditScope === true) return 'audit'
    if (capabilities?.requiresTeamScope === true) return 'team'
    return resolveResourceAuditCategory(target, operationType)
}

function mergeResourceOperationScope(
    target: string,
    optWsClass: ReturnType<typeof classifyAuditWorkspaceString> | undefined,
    effectiveOptWs: string | undefined,
    hasOptProj: boolean,
    effectiveOptProj: number | undefined,
    reqCtx: ReturnType<typeof getRequestContext>,
    runtime?: object | null
): AuditScopeMetadata {
    const uriDetails = extractAuditScopeFromUriDetails(target)
    const uriScope = uriDetails.scope
    const uriWildcard = uriDetails.explicitWildcardWorkspace
    const uriSuppress = hasUriScopeFallbackSuppression(uriDetails)
    const optInvalidProj = hasOptProj && effectiveOptProj === undefined
    const optInvalidWs = optWsClass === 'invalid' || optWsClass === 'blank'
    const wildcardWs = optWsClass !== undefined ? optWsClass === 'wildcard' : uriWildcard
    const canInheritUriWs =
        optWsClass === undefined &&
        uriScope.workspaceId !== undefined &&
        (!hasOptProj ||
            (effectiveOptProj !== undefined &&
                uriScope.projectNumber !== undefined &&
                uriScope.projectNumber === effectiveOptProj))
    const canInheritUriProj =
        !hasOptProj &&
        !wildcardWs &&
        !optInvalidWs &&
        uriScope.projectNumber !== undefined &&
        (optWsClass === undefined ||
            (effectiveOptWs !== undefined &&
                uriScope.workspaceId?.toLowerCase() === effectiveOptWs.toLowerCase()))
    const droppedUriCounterpart =
        (optWsClass === undefined && uriScope.workspaceId !== undefined && !canInheritUriWs) ||
        (!hasOptProj && uriScope.projectNumber !== undefined && !canInheritUriProj)
    const merged: AuditScopeMetadata = {
        ...(optWsClass !== undefined
            ? effectiveOptWs !== undefined
                ? { workspaceId: effectiveOptWs }
                : {}
            : canInheritUriWs && uriScope.workspaceId !== undefined
              ? { workspaceId: uriScope.workspaceId }
              : {}),
        ...(hasOptProj
            ? effectiveOptProj !== undefined
                ? { projectNumber: effectiveOptProj }
                : {}
            : canInheritUriProj && uriScope.projectNumber !== undefined
              ? { projectNumber: uriScope.projectNumber }
              : {}),
    }
    const suppressFallback =
        droppedUriCounterpart ||
        optInvalidWs ||
        optInvalidProj ||
        (optWsClass === undefined && (uriDetails.explicitInvalidWorkspace === true || uriDetails.explicitBlankWorkspace === true)) ||
        (!hasOptProj &&
            !wildcardWs &&
            (optWsClass === undefined ? uriSuppress : uriDetails.explicitInvalidProject))
    return applyActiveSessionScopeFallback(merged, reqCtx, wildcardWs, runtime, suppressFallback)
}

function resolveAuditOperationScope(
    target: string,
    operationType: 'resource' | 'prompt',
    reqCtx: ReturnType<typeof getRequestContext>,
    options?: AuditOperationOptions
): AuditScopeMetadata {
    const optWsClass =
        options?.workspaceId !== undefined
            ? classifyAuditWorkspaceString(options.workspaceId)
            : undefined
    const effectiveOptWs =
        optWsClass !== undefined && typeof optWsClass === 'object' ? optWsClass.workspaceId : undefined
    const hasOptProj = options !== undefined && Object.hasOwn(options, 'projectNumber') && options.projectNumber !== undefined
    const effectiveOptProj = hasOptProj ? parsePositiveProjectNumber(options.projectNumber) : undefined
    if (operationType === 'prompt') {
        return {
            ...(effectiveOptWs !== undefined ? { workspaceId: effectiveOptWs } : {}),
            ...(effectiveOptProj !== undefined ? { projectNumber: effectiveOptProj } : {}),
        }
    }
    return mergeResourceOperationScope(
        target,
        optWsClass,
        effectiveOptWs,
        hasOptProj,
        effectiveOptProj,
        reqCtx,
        options?.runtime
    )
}

/**
 * Execute an operation with audit logging.
 * Intended for resources and prompts which operate outside the standard tool interceptor.
 * [INVARIANT] Skip-path bypass returns `fn()` directly without auth/session resolution or error scrubbing when logging is disabled or non-sensitive reads are un-audited.
 */
export async function auditOperation<T>(
    auditLogger: AuditLogger | null,
    operationType: 'resource' | 'prompt',
    name: string,
    fn: () => Promise<T> | T,
    options?: AuditOperationOptions
): Promise<T> {
    if (!auditLogger?.config.enabled) {
        return Promise.resolve(fn())
    }
    const target = options?.resourceUri ?? name
    if (
        !auditLogger.config.auditReads &&
        options?.forceAudit !== true &&
        options?.capabilities?.requiresAdminScope !== true &&
        !isSensitiveAuditTarget(target, options?.capabilities, operationType)
    ) {
        return Promise.resolve(fn())
    }

    const authCtx = getAuthContext()
    const reqCtx = getRequestContext()
    const user = authCtx?.authenticated === true ? (authCtx.claims?.sub ?? null) : null
    const scopes = getGrantedAuthScopes(authCtx)
    const sessionId = reqCtx?.sessionId
    const effectiveScope = resolveAuditOperationScope(target, operationType, reqCtx, options)
    const workspaceId = effectiveScope.workspaceId
    const projectNumber = effectiveScope.projectNumber
    const category = resolveAuditOperationCategory(target, operationType, options?.capabilities)

    const requestId = generateRequestId()
    const start = performance.now()
    let success = false
    let error: string | undefined
    let tokenEstimate: number | undefined

    try {
        const result = await fn()
        const inspected = inspectToolResult(result, false)
        success = inspected.success
        if (inspected.error !== undefined) error = inspected.error
        tokenEstimate = estimateOperationResultTokens(result, name)
        return result
    } catch (err) {
        error = scrubBoundedLogString(err instanceof Error ? err.message : String(err), sanitizeErrorForLogging)
        tokenEstimate = estimateErrorTokens(error)
        throw err
    } finally {
        const durationMs = Math.round(performance.now() - start)
        auditLogger.log({
            timestamp: new Date().toISOString(),
            requestId,
            ...(sessionId !== undefined ? { sessionId } : {}),
            tool: `${operationType}:${name}`,
            category,
            scope:
                category === 'admin' || category === 'audit' || category === 'team'
                    ? category
                    : 'read',
            user,
            scopes,
            durationMs,
            success,
            ...(error !== undefined ? { error } : {}),
            ...(tokenEstimate !== undefined ? { tokenEstimate } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(reqCtx?.useTestDb === true ? { useTestDb: true } : {}),
        })
    }
}
