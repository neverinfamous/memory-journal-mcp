/**
 * Tool Dispatch Pre/Post Guard Helpers
 */

import type { ToolDefinition, ToolHandlerConfig } from '../../types/index.js'
import { getAuthContext } from '../../auth/auth-context.js'
import { enforceAccessBoundary } from '../../auth/validation.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../codemode/normalizers/project-alias-helpers.js'
import {
    ALREADY_HEALED_ARGS,
    PRE_CHECKED_TOOL_ARGS,
} from '../../server/mcp-server/tool-registration/healed-args-marker.js'
import {
    canReuseInputBoundsMark,
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    markValidatedToolInput,
    resolveEffectiveMaxToolInputElements,
} from '../../utils/tool-input-bounds.js'
import { applyArgInterceptions } from './arg-interceptions.js'
import { assertToolFilterAllowsCall } from './dummy-filter-helpers.js'
import { isRecord } from '../../utils/type-guards.js'
import type { ProgressContext } from '../../utils/progress-utils.js'
import { getRequestContext, requestContextStorage } from '../../utils/request-context.js'
import {
    isNetworkTransportRuntime,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'

export function runWithProgressContext(
    runTool: () => Promise<unknown>,
    config: ToolHandlerConfig,
    progress?: ProgressContext
): Promise<unknown> {
    const existing = getRequestContext()
    const isNetwork = isNetworkTransportRuntime(config.runtime)
    const effectiveReg = resolveEffectiveProjectRegistry(
        config.projectRegistry,
        config.runtime,
        config.allowedIoRoots
    )
    const needsProgress = progress !== undefined && existing?.progress !== progress
    const needsHealing =
        config.agentHealing === false && existing?.agentHealing !== false
    const needsRegistry =
        (effectiveReg !== undefined || isNetwork) &&
        (existing?.hasProjectRegistry !== true || existing.projectRegistry !== effectiveReg)
    if (!needsProgress && !needsHealing && !needsRegistry) return runTool()
    return requestContextStorage.run(
        {
            ...(existing ?? {}),
            ...(needsProgress ? { progress } : {}),
            ...(needsHealing ? { agentHealing: false } : {}),
            ...(needsRegistry
                ? { hasProjectRegistry: true, projectRegistry: effectiveReg }
                : {}),
        },
        runTool
    )
}

export function applyToolHealingArgs(
    name: string,
    args: Record<string, unknown>,
    config?: ToolHandlerConfig
): { args: Record<string, unknown> } | { error: Record<string, unknown> } {
    if (config?.agentHealing === false || ALREADY_HEALED_ARGS.has(args)) return { args }
    const preValidatedMax = getValidatedToolInputMax(args)
    const isNetwork = isNetworkTransportRuntime(config?.runtime)
    const effectiveReg = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        config?.runtime,
        config?.allowedIoRoots
    )
    const prevRegistryState = captureActiveProjectRegistryState()
    setActiveProjectRegistry(effectiveReg, isNetwork)
    try {
        const intercept = applyArgInterceptions(name, [args])
        if ('error' in intercept) return intercept
        const first = intercept.args[0]
        const nextArgs = isRecord(first) ? first : args
        if (
            preValidatedMax !== undefined &&
            nextArgs !== args &&
            canReuseInputBoundsMark(args, nextArgs)
        ) {
            markValidatedToolInput(nextArgs, preValidatedMax)
        }
        return { args: nextArgs }
    } finally {
        restoreActiveProjectRegistryState(prevRegistryState)
    }
}

export function enforceToolInputElementBound(
    args: Record<string, unknown>,
    config?: ToolHandlerConfig
): Record<string, unknown> | undefined {
    const maxElements = resolveEffectiveMaxToolInputElements(config?.maxToolInputElements)
    const validatedMax = getValidatedToolInputMax(args)
    if (validatedMax !== undefined && validatedMax <= maxElements) return undefined
    if (exceedsMaxToolInputElements(args, maxElements)) {
        return {
            success: false,
            error: `Tool input exceeds maximum element count (${String(maxElements)}).`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion: 'Reduce the number of keys, array items, or nesting depth in tool arguments.',
            recoverable: false,
        }
    }
    markValidatedToolInput(args, maxElements)
    return undefined
}

export function getEntryToResourceRewriteUri(
    name: string,
    args: Record<string, unknown>,
    mapToUse: Map<string, ToolDefinition>,
    config?: ToolHandlerConfig
): string | undefined {
    if (
        config?.agentHealing === false ||
        name !== 'get_entry_by_id' ||
        args['entry_id'] !== undefined
    ) {
        return undefined
    }
    const trimmedUri = typeof args['uri'] === 'string' ? args['uri'].trim() : undefined
    if (
        trimmedUri !== undefined &&
        /^memory:\/\//i.test(trimmedUri) &&
        !/^memory:\/\/(?:entries|entry)\/\d+$/i.test(trimmedUri) &&
        mapToUse.has('read_resource')
    ) {
        return trimmedUri
    }
    return undefined
}

export function enforcePreHealingToolGuards(
    name: string,
    preTool: ToolDefinition | undefined,
    config?: ToolHandlerConfig,
    args?: Record<string, unknown>
): { blocked: boolean; result?: unknown } {
    if (preTool === undefined) return { blocked: false }
    if (args !== undefined) {
        const preChecked = PRE_CHECKED_TOOL_ARGS.get(args)
        if (
            preChecked?.toolName === name &&
            preChecked.filterConfig === config?.filterConfig &&
            preChecked.agentHealing === (config?.agentHealing !== false) &&
            preChecked.codemodeInternalFullAccess === (config?.codemodeInternalFullAccess === true) &&
            preChecked.authCtx === getAuthContext()
        ) {
            return { blocked: false }
        }
    }
    if (config?.filterConfig) {
        const preDisabled = assertToolFilterAllowsCall(
            name,
            preTool.annotations.readOnlyHint,
            config.filterConfig,
            config.agentHealing,
            config.codemodeInternalFullAccess === true
        )
        if (preDisabled !== undefined) return { blocked: true, result: preDisabled }
    }
    if (config?.runtime?.maintenanceManager !== undefined) {
        try {
            enforceAccessBoundary(name, 'tool', preTool.capabilities, config.runtime.auditLogger)
        } catch (error) {
            return {
                blocked: true,
                result: Promise.reject(error instanceof Error ? error : new Error(String(error))),
            }
        }
    }
    return { blocked: false }
}
