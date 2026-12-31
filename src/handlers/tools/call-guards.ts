/**
 * Tool Dispatch Pre-Guard & Context Helpers
 */

import type { ToolDefinition, ToolHandlerConfig } from '../../types/index.js'
import { extractEntryToResourceRewriteTarget } from '../../audit/audit-filter-helpers.js'
import {
    isPromptDispatchToolName,
    promoteGetPromptArgAliases,
} from '../../audit/audit-prompt-codemode-scope.js'
import { getAuthContext } from '../../auth/auth-context.js'
import { enforceAccessBoundary } from '../../auth/validation.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../codemode/normalizers/project-alias-helpers.js'
import { getPrompts } from '../prompts/index.js'
import { toPromptDefinitions } from '../../server/definition-parsers.js'
import type { PromptDefinition } from '../../server/registration.js'
import { DUMMY_GET_PROMPT_TOOL_NAMES } from './core/dummy-healing/alias-catalog.js'
import {
    ALREADY_HEALED_ARGS,
    PRE_CHECKED_TOOL_ARGS,
} from '../../server/mcp-server/tool-registration/healed-args-marker.js'
import {
    findMatchingPromptDefinition,
    resolvePromptOrResourceAccessTargets,
} from '../../server/mcp-server/tool-registration/call-interceptor-helpers.js'
import {
    canReuseInputBoundsMark,
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    markValidatedToolInput,
    resolveEffectiveMaxToolInputElements,
} from '../../utils/tool-input-bounds.js'
import { applyArgInterceptions } from './arg-interceptions.js'
import {
    assertToolFilterAllowsCall,
    isAutonomousShimBlockedByFilter,
} from './dummy-filter-helpers.js'
import { isRecord } from '../../utils/type-guards.js'
import type { ProgressContext } from '../../utils/progress-utils.js'
import { getRequestContext, requestContextStorage } from '../../utils/request-context.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'

/** [BOUNDARY] Propagates progress, one-way `agentHealing: false`, and a `hasProjectRegistry: true` tombstone (even when `effectiveReg` is undefined under network transport) so downstream ALS consumers cannot fall back to unsuppressed config. */
export function runWithProgressContext(
    runTool: () => Promise<unknown>,
    config: ToolHandlerConfig,
    progress?: ProgressContext
): Promise<unknown> {
    const existing = getRequestContext()
    const isNetwork = isEffectiveNetworkTransport(config.runtime)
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

const GET_PROMPT_DIRECT_SET = new Set<string>(DUMMY_GET_PROMPT_TOOL_NAMES)
let cachedGuardPromptDefs: PromptDefinition[] | null = null

function getCachedGuardPromptDefs(): PromptDefinition[] {
    cachedGuardPromptDefs ??= toPromptDefinitions(getPrompts())
    return cachedGuardPromptDefs
}

function isEffectiveHealingEnabled(config?: ToolHandlerConfig): boolean {
    return config?.agentHealing !== false && getRequestContext()?.agentHealing !== false
}

/**
 * [BOUNDARY] Prompt-dispatch tools bypass `applyArgInterceptions` so prompt args are preserved.
 * [INVARIANT] Active project registry state is bracketed in `try/finally` to prevent cross-call leakage.
 */
export function applyToolHealingArgs(
    name: string,
    args: Record<string, unknown>,
    config?: ToolHandlerConfig
): { args: Record<string, unknown> } | { error: Record<string, unknown> } {
    if (!isEffectiveHealingEnabled(config) || ALREADY_HEALED_ARGS.has(args)) return { args }
    if (GET_PROMPT_DIRECT_SET.has(name)) {
        return { args: promoteGetPromptArgAliases(args) }
    }
    if (isPromptDispatchToolName(name)) {
        return { args }
    }
    const preValidatedMax = getValidatedToolInputMax(args)
    const isNetwork = isEffectiveNetworkTransport(config?.runtime)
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
    if (!mapToUse.has('read_resource')) return undefined
    return extractEntryToResourceRewriteTarget(name, args, isEffectiveHealingEnabled(config))
}

export function findBlockedSecondaryToolTarget(
    primaryToolName: string,
    accessTargets: ReturnType<typeof resolvePromptOrResourceAccessTargets>,
    filterConfig: NonNullable<ToolHandlerConfig['filterConfig']>,
    healingEnabled: boolean,
    codemodeInternalFullAccess: boolean
): Record<string, unknown> | undefined {
    if (accessTargets === undefined) return undefined
    for (const target of accessTargets) {
        if (target.targetType !== 'tool' || target.targetName === primaryToolName) continue
        const disabled = assertToolFilterAllowsCall(
            target.targetName,
            true,
            filterConfig,
            healingEnabled,
            codemodeInternalFullAccess
        )
        if (disabled !== undefined) return disabled
        if (isAutonomousShimBlockedByFilter(target.targetName, undefined, filterConfig, codemodeInternalFullAccess)) {
            return {
                success: false,
                error: `Tool '${target.targetName}' is disabled by the active --tool-filter configuration.`,
                code: 'TOOL_DISABLED',
                category: 'authorization',
                suggestion: 'Update the active tool filter or use an enabled tool.',
                recoverable: false,
            }
        }
    }
    return undefined
}

function checkPreHealingFilterBlock(
    name: string,
    preTool: ToolDefinition,
    accessTargets: ReturnType<typeof resolvePromptOrResourceAccessTargets>,
    config: ToolHandlerConfig,
    healingEnabled: boolean
): Record<string, unknown> | undefined {
    if (!config.filterConfig) return undefined
    const codemodeFull = config.codemodeInternalFullAccess === true
    const preDisabled = assertToolFilterAllowsCall(
        name,
        preTool.annotations.readOnlyHint,
        config.filterConfig,
        healingEnabled,
        codemodeFull
    )
    if (preDisabled !== undefined) return preDisabled
    const secondaryBlocked = findBlockedSecondaryToolTarget(
        name,
        accessTargets,
        config.filterConfig,
        healingEnabled,
        codemodeFull
    )
    if (secondaryBlocked !== undefined) return secondaryBlocked
    if (accessTargets === undefined) return undefined
    const promptTargetName = accessTargets.find((t) => t.targetType === 'prompt')?.targetName
    if (!isAutonomousShimBlockedByFilter(name, promptTargetName, config.filterConfig, codemodeFull)) {
        return undefined
    }
    return {
        success: false,
        error:
            promptTargetName !== undefined
                ? `Tool '${name}' (prompt '${promptTargetName}') is disabled by the active --tool-filter configuration.`
                : `Tool '${name}' is disabled by the active --tool-filter configuration.`,
        code: 'TOOL_DISABLED',
        category: 'authorization',
        suggestion: 'Update the active tool filter or use an enabled tool.',
        recoverable: false,
    }
}

function enforcePreHealingAccessBoundaries(
    name: string,
    preTool: ToolDefinition,
    accessTargets: ReturnType<typeof resolvePromptOrResourceAccessTargets>,
    auditLogger: NonNullable<ToolHandlerConfig['runtime']>['auditLogger']
): void {
    enforceAccessBoundary(name, 'tool', preTool.capabilities, auditLogger)
    if (accessTargets === undefined) return
    for (const target of accessTargets) {
        if (target.targetType === 'tool' && target.targetName === name) continue
        enforceAccessBoundary(
            target.targetName,
            target.targetType,
            target.capabilities,
            auditLogger
        )
    }
}

export function enforcePreHealingToolGuards(
    name: string,
    preTool: ToolDefinition | undefined,
    config?: ToolHandlerConfig,
    args?: Record<string, unknown>
): { blocked: boolean; result?: unknown } {
    if (preTool === undefined) return { blocked: false }
    const healingEnabled = isEffectiveHealingEnabled(config)
    if (args !== undefined) {
        // [INVARIANT] Skip pre-healing guards only when tool name, filter config, healing flag, full-access mode, and auth context all match the snapshot.
        const preChecked = PRE_CHECKED_TOOL_ARGS.get(args)
        if (
            preChecked?.toolName === name &&
            preChecked.filterConfig === config?.filterConfig &&
            preChecked.agentHealing === healingEnabled &&
            preChecked.codemodeInternalFullAccess === (config?.codemodeInternalFullAccess === true) &&
            preChecked.authCtx === getAuthContext()
        ) {
            return { blocked: false }
        }
    }
    const guardPrompts = getCachedGuardPromptDefs()
    const matchingPrompt = isPromptDispatchToolName(name)
        ? findMatchingPromptDefinition(name, guardPrompts)
        : undefined
    const accessTargets = resolvePromptOrResourceAccessTargets(
        name,
        args ?? {},
        matchingPrompt,
        guardPrompts,
        healingEnabled
    )
    if (config !== undefined) {
        const filterBlocked = checkPreHealingFilterBlock(
            name,
            preTool,
            accessTargets,
            config,
            healingEnabled
        )
        if (filterBlocked !== undefined) return { blocked: true, result: filterBlocked }
    }
    try {
        enforcePreHealingAccessBoundaries(
            name,
            preTool,
            accessTargets,
            config?.runtime?.auditLogger ?? null
        )
    } catch (error) {
        // [BOUNDARY] Return rejected promise so capability/auth errors surface as protocol rejections rather than `{ success: false }` payloads.
        return {
            blocked: true,
            result: Promise.reject(error instanceof Error ? error : new Error(String(error))),
        }
    }
    return { blocked: false }
}
