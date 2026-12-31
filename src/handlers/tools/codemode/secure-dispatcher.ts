/**
 * Secure dispatcher for Code Mode tool execution (access/maintenance/RBAC guards, auto-versioning, and post-call hooks).
 */

import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { createNullProtoRecord } from '../../../utils/type-guards.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { classifyUseTestDbKey, isUseTestDbKey } from '../../../utils/use-test-db-key.js'
import { markFreshNormalizedRecord } from '../../../codemode/api/key-normalizer.js'
import { enrichEntryParamsAndBatch } from '../../../codemode/api/cross-group-aliases.js'
import { injectProjectNames } from '../index.js'
import { VERSION_AWARE_TOOL_NAMES } from './schemas.js'
import { wrapWithMetrics } from '../../../observability/index.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { formatHandlerError, stripHealingBannerFromErrorObject } from '../../../utils/error-helpers.js'
import { ValidationError } from '../../../types/errors.js'
import { enforceTeamToolRbac } from '../team/rbac.js'
import { resolveEffectiveProjectRegistry } from '../../../utils/workspace-resolver.js'
import { uniqueWorkspaceForProject } from '../../../utils/write-scope.js'
import { getRpcExecutionOverrides } from '../../../codemode/rpc-context.js'
import { getRequestContext, requestContextStorage } from '../../../utils/request-context.js'
import {
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    markValidatedToolInput,
    resolveEffectiveMaxToolInputElements,
} from '../../../utils/tool-input-bounds.js'
import { normalizeDispatchParams } from './dispatch-scope.js'
import { resolveEffectiveRpcScope, validateRpcOverrideBounds } from './dispatch-rpc-bounds.js'
import { getCodemodeInvocationState } from './invocation-store.js'
import { notifySubscriptionsIfMutated } from './sandbox-user-context.js'

export { resolveCodeModeSessionContext } from './session-context.js'
export { checkSchemaAcceptsKey, deepCamelToSnake } from './dispatch-scope.js'

const ENTRY_CREATOR_TOOLS = new Set([
    'create_entry', 'team_create_entry', 'batch_create_entries', 'team_batch_create_entries',
])

export interface SecureDispatcherOptions {
    tools: ToolDefinition[]
    sessionContext: ToolContext
    projectId: number | string | undefined
    workspaceId: string | undefined
    explicitWorkspace?: boolean | undefined
    explicitProject?: boolean | undefined
    sessionId?: string | undefined
    autoVersion: boolean
    dryRun: boolean
    onMutatingDispatch?: (() => void) | undefined
}

function extractTestDbOverride(toolParams: unknown):
    | { cleanToolParams: unknown; callUseTestDb: boolean }
    | { errorResult: ReturnType<typeof formatHandlerError> } {
    if (!isRecord(toolParams)) {
        return { cleanToolParams: toolParams, callUseTestDb: false }
    }
    let seenBool: boolean | undefined
    let hasMatchedKey = false
    for (const key in toolParams) {
        if (!Object.hasOwn(toolParams, key)) continue
        const kind = classifyUseTestDbKey(key)
        if (kind === 'none') continue
        const val = toolParams[key]
        if (kind === 'overpadded') {
            if (val === undefined) continue
            return {
                errorResult: formatHandlerError(
                    new ValidationError(
                        `Invalid over-padded control flag key '${key.slice(0, 32)}…'.`
                    )
                ),
            }
        }
        hasMatchedKey = true
        if (val === undefined) continue
        if (typeof val !== 'boolean') {
            return {
                errorResult: formatHandlerError(
                    new ValidationError(`Invalid value for '${key}': must be a boolean.`)
                ),
            }
        }
        if (seenBool !== undefined && seenBool !== val) {
            return {
                errorResult: formatHandlerError(
                    new ValidationError(
                        "Conflicting values provided for 'use_test_db' and 'useTestDb'."
                    )
                ),
            }
        }
        seenBool = val
    }
    if (!hasMatchedKey) {
        return { cleanToolParams: toolParams, callUseTestDb: false }
    }
    const cloned = createNullProtoRecord()
    for (const key in toolParams) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        if (Object.hasOwn(toolParams, key) && !isUseTestDbKey(key)) cloned[key] = toolParams[key]
    }
    const validatedMax = getValidatedToolInputMax(toolParams)
    if (validatedMax !== undefined) markValidatedToolInput(cloned, validatedMax)
    markFreshNormalizedRecord(cloned)
    return { cleanToolParams: cloned, callUseTestDb: seenBool === true }
}

function enforceDispatcherElementBounds(
    toolParams: unknown,
    configuredMax: number | undefined
): Record<string, unknown> | undefined {
    const maxElements = resolveEffectiveMaxToolInputElements(configuredMax)
    const validatedMax = getValidatedToolInputMax(toolParams)
    if (validatedMax !== undefined && validatedMax <= maxElements) return undefined
    if (!exceedsMaxToolInputElements(toolParams, maxElements)) return undefined
    return {
        success: false,
        error: `Tool input exceeds maximum of ${String(maxElements)} elements.`,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        recoverable: false,
    }
}

function resolveCodemodeAuditSessionProject(
    scopeRes: {
        effectiveWorkspaceId: string | undefined
        effectiveProjectId: number | string | undefined
        effectiveExplicitWorkspace: boolean | undefined
    },
    explicitProject: boolean | undefined,
    rpcOverrides: ReturnType<typeof getRpcExecutionOverrides>
): { workspaceId?: string; projectNumber?: number } | undefined {
    const ws = scopeRes.effectiveWorkspaceId?.trim()
    const proj =
        typeof scopeRes.effectiveProjectId === 'number' &&
        Number.isSafeInteger(scopeRes.effectiveProjectId) &&
        scopeRes.effectiveProjectId > 0
            ? scopeRes.effectiveProjectId
            : undefined
    const hasScopedOverride =
        scopeRes.effectiveExplicitWorkspace === true ||
        explicitProject === true ||
        rpcOverrides?.workspaceId !== undefined ||
        rpcOverrides?.projectNumber !== undefined ||
        ws === '*' ||
        (ws !== undefined && ws !== '' && ws.toLowerCase() !== 'default') ||
        proj !== undefined
    if (!hasScopedOverride) return undefined
    const validWs = ws !== undefined && ws !== '' && ws !== '*' ? ws : undefined
    return {
        ...(validWs !== undefined ? { workspaceId: validWs } : {}),
        ...(proj !== undefined ? { projectNumber: proj } : {}),
    }
}

function sameEphemeralSessionProject(
    a: { workspaceId?: string; projectNumber?: number } | undefined,
    b: { workspaceId?: string; projectNumber?: number } | undefined
): boolean {
    if (a === undefined || b === undefined) return a === b
    return a.workspaceId === b.workspaceId && a.projectNumber === b.projectNumber
}

function runInAdjustedRequestContext(
    existingReqCtx: ReturnType<typeof getRequestContext>,
    callUseTestDb: boolean,
    rpcOverrides: ReturnType<typeof getRpcExecutionOverrides>,
    effectiveUseSessionIdInCtx: string | undefined,
    codemodeSessionProject: { workspaceId?: string; projectNumber?: number } | undefined,
    disableAgentHealing: boolean,
    executeWithScope: () => Promise<unknown>
): Promise<unknown> {
    const effectiveUseTestDb = callUseTestDb || rpcOverrides?.useTestDb === true || existingReqCtx?.useTestDb === true
    const needTestDbCtx = effectiveUseTestDb && existingReqCtx?.useTestDb !== true
    const needSessCtx =
        effectiveUseSessionIdInCtx !== undefined && existingReqCtx?.sessionId !== effectiveUseSessionIdInCtx
    const needEphemeralProject =
        codemodeSessionProject !== undefined &&
        !sameEphemeralSessionProject(existingReqCtx?.ephemeralSessionProject, codemodeSessionProject)
    const needDisableHealing = disableAgentHealing && existingReqCtx?.agentHealing !== false
    if (!needTestDbCtx && !needSessCtx && !needEphemeralProject && !needDisableHealing) return executeWithScope()
    return requestContextStorage.run(
        {
            ...(existingReqCtx ?? {}),
            ...(effectiveUseTestDb ? { useTestDb: true } : {}),
            ...(effectiveUseSessionIdInCtx !== undefined ? { sessionId: effectiveUseSessionIdInCtx } : {}),
            ...(codemodeSessionProject !== undefined
                ? { ephemeralSessionProject: codemodeSessionProject }
                : {}),
            ...(disableAgentHealing ? { agentHealing: false } : {}),
        },
        executeWithScope
    )
}

function assertToolAccessAndMaintenance(tool: ToolDefinition, sessionContext: ToolContext): void {
    const runtime = sessionContext.config?.runtime
    enforceAccessBoundary(tool.name, 'tool', tool.capabilities, runtime?.auditLogger)
    if (tool.name !== 'restore_backup') {
        runtime?.maintenanceManager.assertNotInMaintenanceMode()
    }
}

function checkDispatcherModeBlock(
    tool: ToolDefinition,
    sessionContext: ToolContext,
    readonlyOverride: boolean | undefined
): Record<string, unknown> | undefined {
    if (tool.name === 'update_configuration' && sessionContext.config?.codemodeInternalFullAccess !== true) {
        return {
            success: false,
            error: "Operation 'update_configuration' is blocked inside Code Mode unless --codemode-internal-full-access is enabled.",
            code: 'PERMISSION_DENIED',
            category: 'authorization',
            recoverable: false,
        }
    }
    if (readonlyOverride === true && tool.annotations?.readOnlyHint !== true) {
        const healing = sessionContext.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false
        const prefix = healing ? '🛠️ AUTONOMOUS HEALING: ' : ''
        return {
            success: false,
            error: `${prefix}Operation '${tool.name}' is blocked in readonly mode. Read operations only.`,
            code: 'PERMISSION_DENIED',
            category: 'authorization',
            recoverable: true,
        }
    }
    return undefined
}

async function executeNormalizedDispatcherTool(
    tool: ToolDefinition,
    normalizedParams: unknown,
    options: Pick<SecureDispatcherOptions, 'sessionContext' | 'autoVersion' | 'dryRun' | 'onMutatingDispatch'>,
    rpcOverrides: ReturnType<typeof getRpcExecutionOverrides>,
    isSimulation: boolean | undefined,
    effReg: ReturnType<typeof resolveEffectiveProjectRegistry>
): Promise<unknown> {
    const isReadOnly = tool.annotations?.readOnlyHint === true
    const forceDryRun = options.dryRun || rpcOverrides?.dryRun === true
    const effectiveAutoVersion = rpcOverrides?.autoVersion === false ? false : options.autoVersion
    const isSim = !isReadOnly && (forceDryRun || isSimulation === true)
    const finalParams = isSim
        ? normalizedParams
        : applyAutoVersion(tool, normalizedParams, effectiveAutoVersion, options.sessionContext, effReg)
    if (!isReadOnly && forceDryRun) {
        return {
            success: true,
            dry_run: true,
            message: `Simulated successful execution of ${tool.name}`,
            simulatedParams: finalParams,
        }
    }
    if (isSimulation === true && !isReadOnly) {
        return { success: true, simulated: true, params: finalParams }
    }
    if (!isReadOnly) options.onMutatingDispatch?.()
    return invokeToolWithGuards(tool, finalParams, options.sessionContext, effReg)
}

async function executeDispatcherCall(
    tool: ToolDefinition,
    toolParams: unknown,
    isSimulation: boolean | undefined,
    options: SecureDispatcherOptions
): Promise<unknown> {
    const { sessionContext, projectId, workspaceId, explicitWorkspace, explicitProject, sessionId } = options
    const limitErr = enforceDispatcherElementBounds(toolParams, sessionContext.config?.maxToolInputElements)
    if (limitErr !== undefined) return limitErr
    const testDbRes = extractTestDbOverride(toolParams)
    if ('errorResult' in testDbRes) return testDbRes.errorResult
    const { cleanToolParams, callUseTestDb } = testDbRes
    const existingReqCtx = getRequestContext()
    const agentHealingEnabled = sessionContext.config?.agentHealing !== false && existingReqCtx?.agentHealing !== false
    const rpcOverrides = getRpcExecutionOverrides()
    const reg = resolveEffectiveProjectRegistry(sessionContext.config?.projectRegistry, sessionContext.config?.runtime, sessionContext.config?.allowedIoRoots)
    const scopeRes = resolveEffectiveRpcScope({ workspaceId, projectId, explicitWorkspace, sessionId }, rpcOverrides, reg)
    if ('errorResult' in scopeRes) return scopeRes.errorResult

    const executeWithScope = async (): Promise<unknown> => {
        assertToolAccessAndMaintenance(tool, sessionContext)
        const modeBlockErr = checkDispatcherModeBlock(tool, sessionContext, rpcOverrides?.readonly)
        if (modeBlockErr !== undefined) return modeBlockErr
        if (ENTRY_CREATOR_TOOLS.has(tool.name) && isRecord(cleanToolParams)) {
            try {
                if (tool.group === 'team') enforceTeamToolRbac(sessionContext, tool, cleanToolParams)
                if (agentHealingEnabled) enrichEntryParamsAndBatch(cleanToolParams, () => reg)
            } catch (err: unknown) {
                return formatHandlerError(err)
            }
        }

        const normalized = await normalizeDispatchParams(tool, cleanToolParams, {
            sessionContext,
            projectId: scopeRes.effectiveProjectId,
            workspaceId: scopeRes.effectiveWorkspaceId,
            ...(scopeRes.effectiveExplicitWorkspace !== undefined ? { explicitWorkspace: scopeRes.effectiveExplicitWorkspace } : {}),
            ...(explicitProject !== undefined ? { explicitProject } : {}),
            ...(scopeRes.effectiveSessionId !== undefined ? { sessionId: scopeRes.effectiveSessionId } : {}),
            ...(rpcOverrides?.projectNumber !== undefined ? { rpcPinnedProject: true } : {}),
            ...(sessionContext.config?.defaultOrg !== undefined ? { defaultOrg: sessionContext.config.defaultOrg } : {}),
            // [INVARIANT] Defer DB probes/side effects to `postRbacCheck()` until after RPC bounds & team RBAC authorize the caller.
            deferSideEffects: true,
            effectiveRegistry: reg,
            agentHealingEnabled,
        })
        if ('errorResult' in normalized) return normalized.errorResult
        const boundsErr = validateRpcOverrideBounds(tool, normalized.params, rpcOverrides, reg)
        if (boundsErr !== undefined) return boundsErr

        if (tool.group === 'team') {
            try {
                enforceTeamToolRbac(sessionContext, tool, normalized.params)
            } catch (err) {
                return formatHandlerError(err)
            }
        }
        if (normalized.postRbacCheck !== undefined) {
            const postErr = await normalized.postRbacCheck()
            if (postErr !== undefined) return postErr
        }

        return executeNormalizedDispatcherTool(tool, normalized.params, options, rpcOverrides, isSimulation, reg)
    }

    const maintenanceManager = sessionContext.config?.runtime?.maintenanceManager
    const runTracked =
        typeof maintenanceManager?.withActiveJob === 'function'
            ? (): Promise<unknown> =>
                  maintenanceManager.withActiveJob(executeWithScope, tool.name === 'restore_backup')
            : executeWithScope

    const codemodeSessionProject = resolveCodemodeAuditSessionProject(
        scopeRes,
        explicitProject,
        rpcOverrides
    )
    return runInAdjustedRequestContext(
        existingReqCtx,
        callUseTestDb,
        rpcOverrides,
        scopeRes.effectiveUseSessionIdInCtx,
        codemodeSessionProject,
        sessionContext.config?.agentHealing === false,
        runTracked
    )
}

export function createSecureDispatcher(
    options: SecureDispatcherOptions
): (toolName: string, toolParams: unknown, isSimulation?: boolean) => Promise<unknown> {
    const toolByName = new Map(options.tools.map((t) => [t.name, t]))
    return async (toolName: string, toolParams: unknown, isSimulation?: boolean): Promise<unknown> => {
        const tool = toolByName.get(toolName)
        if (!tool) {
            throw new Error(
                `[Security] Tool "${toolName}" is not available or registered in the environment. If you were trying to read a resource, use the proper readResource API instead.`
            )
        }
        return executeDispatcherCall(tool, toolParams, isSimulation, options)
    }
}

/**
 * Create a cached-bundle dispatcher reading per-invocation state from `invocation-store.ts`.
 */
export function createContextualSecureDispatcher(
    tools: ToolDefinition[]
): (toolName: string, toolParams: unknown, isSimulation?: boolean) => Promise<unknown> {
    const toolByName = new Map(tools.map((t) => [t.name, t]))
    return async (toolName: string, toolParams: unknown, isSimulation?: boolean): Promise<unknown> => {
        const tool = toolByName.get(toolName)
        if (!tool) {
            throw new Error(
                `[Security] Tool "${toolName}" is not available or registered in the environment. If you were trying to read a resource, use the proper readResource API instead.`
            )
        }
        const state = getCodemodeInvocationState()
        if (state === undefined) {
            throw new Error('[Security] Code Mode invocation context is not active.')
        }
        return executeDispatcherCall(tool, toolParams, isSimulation, {
            tools,
            sessionContext: state.sessionContext,
            projectId: state.projectId,
            workspaceId: state.workspaceId,
            explicitWorkspace: state.explicitWorkspace,
            explicitProject: state.explicitProject,
            sessionId: state.sessionId,
            autoVersion: state.autoVersion,
            dryRun: state.dryRun,
            onMutatingDispatch: state.onMutatingDispatch,
        })
    }
}

function applyAutoVersion(
    tool: ToolDefinition,
    finalParams: unknown,
    autoVersion: boolean,
    sessionContext: ToolContext,
    effReg: ReturnType<typeof resolveEffectiveProjectRegistry>
): unknown {
    if (!(autoVersion && VERSION_AWARE_TOOL_NAMES.has(tool.name) && isRecord(finalParams))) return finalParams
    const paramsObj = { ...finalParams }
    if (paramsObj['expected_version'] === undefined && typeof paramsObj['entry_id'] === 'number') {
        const entryId = paramsObj['entry_id']
        const targetDb = tool.group === 'team' ? sessionContext.teamDb : sessionContext.db
        // [INVARIANT] Look the entry up in the workspace the call targets; without it the lookup silently
        // defaults to 'default' and returns null for entries in any other workspace.
        let lookupWorkspace =
            typeof paramsObj['workspace_id'] === 'string' ? paramsObj['workspace_id'] : undefined
        if (lookupWorkspace === undefined && typeof paramsObj['project_number'] === 'number') {
            lookupWorkspace = uniqueWorkspaceForProject(paramsObj['project_number'], effReg)
        }
        const existingEntry = targetDb?.getEntryById(entryId, lookupWorkspace)
        if (existingEntry !== null && existingEntry !== undefined && 'version' in existingEntry) {
            paramsObj['expected_version'] = existingEntry.version
        }
    }
    return paramsObj
}

const REGISTRY_MUTATING_ADMIN_TOOLS = new Set([
    'register_project',
    'update_project',
    'delete_project',
    'update_configuration',
])

async function invokeToolWithGuards(
    tool: ToolDefinition,
    finalParams: unknown,
    sessionContext: ToolContext,
    effReg: ReturnType<typeof resolveEffectiveProjectRegistry>
): Promise<unknown> {
    const runtime = sessionContext.config?.runtime
    const preRegRef = sessionContext.config?.projectRegistry

    const argsRecord = isRecord(finalParams) ? finalParams : {}
    const rawInvoke = (a: Record<string, unknown>): Promise<unknown> => Promise.resolve(tool.handler(a))
    const metricsWrapped = runtime?.metrics !== undefined ? wrapWithMetrics(tool.name, rawInvoke, runtime.metrics) : rawInvoke
    const auditInterceptor = runtime?.auditInterceptor
    const result =
        auditInterceptor !== null && auditInterceptor !== undefined
            ? await auditInterceptor.around(tool.name, argsRecord, () => metricsWrapped(argsRecord))
            : await metricsWrapped(argsRecord)

    const postReg =
        sessionContext.config?.projectRegistry !== preRegRef || REGISTRY_MUTATING_ADMIN_TOOLS.has(tool.name)
            ? resolveEffectiveProjectRegistry(
                  sessionContext.config?.projectRegistry,
                  runtime,
                  sessionContext.config?.allowedIoRoots
              )
            : effReg
    injectProjectNames(result, postReg)
    notifySubscriptionsIfMutated(tool, argsRecord, result, sessionContext)
    const healingEnabled =
        sessionContext.config?.agentHealing !== false &&
        getRequestContext()?.agentHealing !== false
    return stripHealingBannerFromErrorObject(result, healingEnabled)
}
