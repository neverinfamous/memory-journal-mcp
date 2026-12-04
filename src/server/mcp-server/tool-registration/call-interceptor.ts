import { resolveActiveBriefingConfig, syncLiveHandlerConfig } from './register-tools-helpers.js'
import {
    dispatchKnownGroupFallbackTools,
    resolveKnownFallbackAuditName,
    runFallbackWithInterceptors,
} from './fallback-interceptors.js'
import {
    ALL_KNOWN_GROUP_TOOLS,
    exceedsMaxToolInputElements,
    formatTokenEstimatedError,
    hasToolCallRequestShape,
    resolveCodeModeCallHint,
    resolvePromptOrResourceAccessTargets,
    toThrownValidationResponse,
    toValidationFailureResponse,
    tryPromptAndResourceFallbacks,
} from './call-interceptor-helpers.js'
import { resolveEffectiveMaxToolInputElements } from '../../../utils/tool-input-bounds.js'
import {
    applyCreateWorkspaceScope,
    healIncomingToolCallParams,
    resolveToolNameAlias,
} from './call-arg-normalizer.js'
import { ALREADY_HEALED_REQUESTS } from './healed-args-marker.js'
import {
    assertToolFilterAllowsCall,
    isAutonomousShimBlockedByFilter,
} from '../../../handlers/tools/dummy-filter-helpers.js'
import { ZodError } from 'zod'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { AuthorizationError, MemoryJournalMcpError, PermissionError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { isRecord } from '../../../utils/type-guards.js'
import type { PromptDefinition } from '../../registration.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { getRequestContext, requestContextStorage } from '../../../utils/request-context.js'
import { setFallbackProjectRegistryLoader } from '../../../codemode/normalizers/generic-field-aliases.js'
import { loadProjectRegistryFromConfig } from '../../../utils/workspace-resolver.js'
import type { ServerContext, ServerOptions } from '../types.js'
import type { ToolRegistration, ToolHandlerConfig, ToolContext } from '../../../types/index.js'
import type { RequestHandlerMap } from './list-interceptor.js'

setFallbackProjectRegistryLoader(loadProjectRegistryFromConfig)

async function tryAutonomousUnknownToolFallback(
    requestedTool: string,
    toolArgs: Record<string, unknown>,
    matchingPrompt: PromptDefinition | undefined,
    context: ServerContext,
    options: ServerOptions,
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig
): Promise<unknown> {
    const { configManager, db, teamDb, vectorManager, teamVectorManager, github, runtime, allowedIoRoots } = context
    const currentConfig = configManager.getConfig()
    const fallbackConfig: ToolHandlerConfig = {
        ...customToolHandlerConfig,
        filterConfig: currentConfig.toolFilterConfig,
        runtime,
    }
    syncLiveHandlerConfig(
        fallbackConfig,
        currentConfig,
        options,
        resolveActiveBriefingConfig(currentConfig.briefingConfig, allowedIoRoots)
    )
    const toolContext: ToolContext = {
        db,
        ...(teamDb !== undefined ? { teamDb } : {}),
        vectorManager,
        ...(teamVectorManager !== undefined ? { teamVectorManager } : {}),
        github,
        config: fallbackConfig,
    }

    const promptOrResourceRes = await tryPromptAndResourceFallbacks(
        requestedTool,
        toolArgs,
        matchingPrompt,
        toolContext
    )
    if (promptOrResourceRes !== undefined) return promptOrResourceRes

    return dispatchKnownGroupFallbackTools(
        requestedTool,
        toolArgs,
        toolContext,
        currentConfig.toolFilterConfig,
        fallbackConfig,
        allTools,
        allToolNames
    )
}

function buildToolNotFoundErrorPayload(
    requestedTool: string,
    matchingPrompt: PromptDefinition | undefined
): Record<string, unknown> {
    let suggestion = `Tool '${requestedTool}' does not exist. Use tools/list to see available tools.`
    const isFilteredTool = ALL_KNOWN_GROUP_TOOLS.has(requestedTool)

    if (isFilteredTool) {
        const hint = resolveCodeModeCallHint(requestedTool)
        suggestion = `'${requestedTool}' is a valid tool but it is not currently exposed because of your active --tool-filter or codemode restrictions. If you are in Code Mode, invoke it via 'mj_execute_code' (e.g. 'await ${hint}(...)').`
    } else if (matchingPrompt !== undefined) {
        suggestion = `'${requestedTool}' is an MCP Prompt, not an MCP Tool. Please use the 'get_prompt' tool (or your native MCP Prompts integration) to evaluate it, then use 'create_entry' to save the result.`
    } else if (requestedTool.startsWith('mj_')) {
        suggestion = `'${requestedTool}' is not a valid root tool. If you are trying to use Code Mode, you must invoke the 'mj_execute_code' tool and write javascript (e.g. 'await mj.core.searchEntries(...)').`
    }

    return {
        success: false,
        error: `MCP error -32602: Tool ${requestedTool} not found`,
        code: 'TOOL_NOT_FOUND',
        category: 'hallucination',
        suggestion,
        recoverable: false,
    }
}

function resolveBlockedShimResponse(
    requestedTool: string,
    promptTargetName: string | undefined,
    context: ServerContext
): unknown {
    const liveConfig = context.configManager.getConfig()
    const activeFilter = liveConfig.toolFilterConfig
    if (
        activeFilter === null ||
        activeFilter === undefined ||
        !isAutonomousShimBlockedByFilter(
            requestedTool,
            promptTargetName,
            activeFilter,
            liveConfig.codemodeInternalFullAccess === true
        )
    ) {
        return undefined
    }
    return formatTokenEstimatedError(
        {
            success: false,
            error: `Tool '${requestedTool}' is disabled by the active --tool-filter configuration.`,
            code: 'TOOL_DISABLED',
            category: 'authorization',
            suggestion: 'Update the active tool filter or use an enabled tool.',
            recoverable: false,
        },
        true
    )
}

/** Healing fallbacks and a structured TOOL_NOT_FOUND response for tools that are not registered. */
async function handleUnknownTool(
    requestedTool: string,
    toolArgs: Record<string, unknown>,
    healingEnabled: boolean,
    prompts: PromptDefinition[],
    context: ServerContext,
    options: ServerOptions,
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig
): Promise<unknown> {
    const normalized = requestedTool.replace(/^mj_/, '').replace(/_/g, '-')
    const matchingPrompt = prompts.find(
        (p) =>
            p.name === normalized ||
            p.name === requestedTool ||
            p.name === requestedTool.replace(/^mj_/, '')
    )

    if (healingEnabled) {
        const auditTargetName = resolveKnownFallbackAuditName(requestedTool, matchingPrompt)
        if (auditTargetName !== undefined) {
            const accessTargets = resolvePromptOrResourceAccessTargets(
                requestedTool,
                toolArgs,
                matchingPrompt,
                prompts
            )
            const promptTargetName =
                matchingPrompt?.name ?? accessTargets?.find((t) => t.targetType === 'prompt')?.targetName
            const blockedResponse = resolveBlockedShimResponse(requestedTool, promptTargetName, context)
            if (blockedResponse !== undefined) return blockedResponse
            const fallbackResponse = await runFallbackWithInterceptors(
                auditTargetName,
                toolArgs,
                context.runtime,
                () =>
                    tryAutonomousUnknownToolFallback(
                        requestedTool,
                        toolArgs,
                        matchingPrompt,
                        context,
                        options,
                        allTools,
                        allToolNames,
                        customToolHandlerConfig
                    ),
                accessTargets
            )
            if (fallbackResponse !== undefined) return fallbackResponse
        }
    }

    const errorResult = buildToolNotFoundErrorPayload(requestedTool, matchingPrompt)
    if (healingEnabled) {
        logAgentIssue({
            source: 'MCP',
            action: requestedTool,
            input: toolArgs,
            error: String(errorResult['error']),
        })
    }

    return formatTokenEstimatedError(errorResult, true)
}

interface SyncedCallConfigState {
    rawConfig: ReturnType<ServerContext['configManager']['getConfig']>
    liveBriefing: ReturnType<typeof resolveActiveBriefingConfig>
}

function resolveAndSyncLiveBriefing(
    context: ServerContext,
    options: ServerOptions,
    customToolHandlerConfig: ToolHandlerConfig,
    syncedState?: SyncedCallConfigState
): ReturnType<typeof resolveActiveBriefingConfig> {
    const liveConfig = context.configManager.getConfig()
    const canReuseSynced =
        syncedState?.rawConfig === liveConfig &&
        customToolHandlerConfig.briefingConfig === syncedState.liveBriefing
    const liveBriefing = canReuseSynced
        ? syncedState.liveBriefing
        : resolveActiveBriefingConfig(liveConfig.briefingConfig, context.allowedIoRoots)
    if (!canReuseSynced) {
        syncLiveHandlerConfig(customToolHandlerConfig, liveConfig, options, liveBriefing)
        if (syncedState !== undefined) {
            syncedState.rawConfig = liveConfig
            syncedState.liveBriefing = liveBriefing
        }
    }
    return liveBriefing
}

function checkCallElementLimit(
    argsVal: unknown,
    maxToolInputElements: number | undefined
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const maxElements = resolveEffectiveMaxToolInputElements(maxToolInputElements)
    if (argsVal === undefined || !exceedsMaxToolInputElements(argsVal, maxElements)) {
        return undefined
    }
    return formatTokenEstimatedError(
        {
            success: false,
            error: `Tool input exceeds maximum allowed element count (${String(maxElements)}).`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion: 'Reduce input payload size or batch items into smaller requests.',
            recoverable: false,
        },
        true
    )
}

/**
 * [BOUNDARY] Enforce active `--tool-filter` and `enforceAccessBoundary` for registered tools
 * BEFORE healing and BEFORE SDK `validateToolInput` so unauthorized/disabled calls cannot
 * bypass `auditLogger.logDenial()`, leak schema errors, or pollute `agent-issues.jsonl`.
 */
function enforceBlockedRegisteredTool(
    checkName: string | undefined,
    healingEnabled: boolean,
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    context: ServerContext,
    config: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    if (checkName === undefined || !allToolNames.has(checkName)) return undefined
    const filterCfg = config.filterConfig
    if (filterCfg !== undefined && filterCfg !== null) {
        const readOnlyHint =
            readOnlyHints !== undefined
                ? readOnlyHints.get(checkName)
                : allTools.find((t) => t.name === checkName)?.annotations?.readOnlyHint
        const disabled = assertToolFilterAllowsCall(
            checkName,
            readOnlyHint,
            filterCfg,
            healingEnabled,
            config.codemodeInternalFullAccess === true
        )
        if (disabled !== undefined) {
            return formatTokenEstimatedError(disabled, true)
        }
    }
    const capabilities = context.runtime.toolMapCache?.get(checkName)?.capabilities
    try {
        enforceAccessBoundary(checkName, 'tool', capabilities, context.runtime.auditLogger)
    } catch (error: unknown) {
        if (error instanceof PermissionError || error instanceof AuthorizationError) {
            return formatTokenEstimatedError({ ...formatHandlerError(error) }, true)
        }
        throw error
    }
    return undefined
}

function enforcePreHealToolBlocks(
    preHealName: string | undefined,
    preHealAlias: string | undefined,
    healingEnabled: boolean,
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    context: ServerContext,
    config: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const nameBlocked = enforceBlockedRegisteredTool(
        preHealName, healingEnabled, allTools, allToolNames, context, config, readOnlyHints
    )
    if (nameBlocked !== undefined) return nameBlocked
    if (preHealAlias !== undefined && preHealAlias !== preHealName) {
        return enforceBlockedRegisteredTool(
            preHealAlias, healingEnabled, allTools, allToolNames, context, config, readOnlyHints
        )
    }
    return undefined
}

function handleInterceptedCallError(error: unknown, request: unknown): unknown {
    const handled = toThrownValidationResponse(error, request)
    if (handled !== undefined) return handled
    if (error instanceof MemoryJournalMcpError || error instanceof ZodError) {
        const errorResult = { ...formatHandlerError(error) }
        const reqObj = isRecord(request) ? request : undefined
        const reqParams =
            reqObj !== undefined && isRecord(reqObj['params']) ? reqObj['params'] : undefined
        const action = typeof reqParams?.['name'] === 'string' ? reqParams['name'] : 'unknown'
        const input = isRecord(reqParams?.['arguments']) ? reqParams['arguments'] : {}
        logAgentIssue({
            source: 'MCP',
            action,
            input,
            error: errorResult.error,
        })
        return formatTokenEstimatedError(errorResult, true)
    }
    throw error
}

async function executeInterceptedToolCall(
    request: unknown,
    extra: unknown,
    originalHandler: (request: unknown, extra: unknown) => Promise<unknown>,
    context: ServerContext,
    options: ServerOptions,
    prompts: PromptDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig,
    syncedState?: SyncedCallConfigState,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): Promise<unknown> {
    try {
        const params = hasToolCallRequestShape(request) ? request.params : undefined
        const healingEnabled =
            options.agentHealing !== false && customToolHandlerConfig.agentHealing !== false
        const liveBriefing = resolveAndSyncLiveBriefing(context, options, customToolHandlerConfig, syncedState)

        const limitErr = checkCallElementLimit(params?.arguments, options.maxToolInputElements)
        if (limitErr !== undefined) return limitErr

        const preHealName = params?.name
        const preHealAlias = healingEnabled ? resolveToolNameAlias(preHealName) : undefined
        const preBlocked = enforcePreHealToolBlocks(
            preHealName, preHealAlias, healingEnabled, allTools, allToolNames,
            context, customToolHandlerConfig, readOnlyHints
        )
        if (preBlocked !== undefined) return preBlocked

        if (params !== undefined && healingEnabled) {
            const healError = healIncomingToolCallParams(params, options, liveBriefing)
            if (healError !== undefined) return healError
            if (typeof extra === 'object' && extra !== null) {
                ALREADY_HEALED_REQUESTS.add(extra)
            }
        }

        if (params?.name !== preHealName && params?.name !== preHealAlias) {
            const postBlocked = enforceBlockedRegisteredTool(
                params?.name, healingEnabled, allTools, allToolNames,
                context, customToolHandlerConfig, readOnlyHints
            )
            if (postBlocked !== undefined) return postBlocked
        }

        applyCreateWorkspaceScope(params, customToolHandlerConfig, liveBriefing, context.runtime)

        if (params?.name !== undefined && params.name !== '' && !allToolNames.has(params.name)) {
            const normalizedToolArgs = isRecord(params.arguments) ? params.arguments : {}
            return await handleUnknownTool(
                params.name, normalizedToolArgs, healingEnabled, prompts,
                context, options, allTools, allToolNames, customToolHandlerConfig
            )
        }

        const result = healingEnabled
            ? await originalHandler(request, extra)
            : await requestContextStorage.run(
                  { ...(getRequestContext() ?? {}), agentHealing: false },
                  () => originalHandler(request, extra)
              )
        return toValidationFailureResponse(result, params) ?? result
    } catch (error: unknown) {
        return handleInterceptedCallError(error, request)
    }
}

export function attachCallToolInterceptor(
    requestHandlers: RequestHandlerMap | undefined,
    context: ServerContext,
    options: ServerOptions,
    prompts: PromptDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): void {
    const originalHandler = requestHandlers?.get('tools/call')
    if (originalHandler === undefined || requestHandlers === undefined) return
    const initialConfig = context.configManager.getConfig()
    const syncedState: SyncedCallConfigState = {
        rawConfig: initialConfig,
        liveBriefing: resolveActiveBriefingConfig(
            initialConfig.briefingConfig,
            context.allowedIoRoots
        ),
    }

    requestHandlers.set('tools/call', (request: unknown, extra: unknown) =>
        executeInterceptedToolCall(
            request,
            extra,
            originalHandler,
            context,
            options,
            prompts,
            allTools,
            allToolNames,
            customToolHandlerConfig,
            syncedState,
            readOnlyHints
        )
    )
}
