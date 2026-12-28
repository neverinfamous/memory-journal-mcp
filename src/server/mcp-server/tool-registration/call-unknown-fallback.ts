import { resolveActiveBriefingConfig, syncLiveHandlerConfig } from './register-tools-helpers.js'
import {
    dispatchKnownGroupFallbackTools,
    resolveKnownFallbackAuditName,
    runFallbackWithInterceptors,
} from './fallback-interceptors.js'
import {
    ALL_KNOWN_GROUP_TOOLS,
    findMatchingPromptDefinition,
    formatTokenEstimatedError,
    resolveCodeModeCallHint,
    resolvePromptOrResourceAccessTargets,
    tryPromptAndResourceFallbacks,
} from './call-interceptor-helpers.js'
import { isAutonomousShimBlockedByFilter } from '../../../handlers/tools/dummy-filter-helpers.js'
import { findBlockedSecondaryToolTarget } from '../../../handlers/tools/call-guards.js'
import type { FallbackAccessTarget } from './fallback-interceptors.js'
import type { PromptDefinition } from '../../registration.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import type { ServerContext, ServerOptions } from '../types.js'
import type { ToolRegistration, ToolHandlerConfig, ToolContext } from '../../../types/index.js'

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
        resolveActiveBriefingConfig(
            currentConfig.briefingConfig,
            allowedIoRoots,
            undefined,
            options.transport === 'http' ||
                options.statelessHttp === true ||
                isEffectiveNetworkTransport(runtime)
        )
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
    accessTargets: FallbackAccessTarget[] | undefined,
    context: ServerContext
): unknown {
    const liveConfig = context.configManager.getConfig()
    const activeFilter = liveConfig.toolFilterConfig
    if (activeFilter === null || activeFilter === undefined) return undefined
    const secondaryBlocked = findBlockedSecondaryToolTarget(
        requestedTool,
        accessTargets,
        activeFilter,
        true,
        liveConfig.codemodeInternalFullAccess === true
    )
    if (secondaryBlocked !== undefined) return formatTokenEstimatedError(secondaryBlocked, true)
    if (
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

/**
 * Healing fallbacks and a structured TOOL_NOT_FOUND response for tools that are not registered.
 * [BOUNDARY] `findBlockedSecondaryToolTarget` and `isAutonomousShimBlockedByFilter` must run before autonomous fallback dispatch; `logAgentIssue` is gated on `healingEnabled`.
 */
export async function handleUnknownTool(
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
    const matchingPrompt = findMatchingPromptDefinition(requestedTool, prompts)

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
            const blockedResponse = resolveBlockedShimResponse(
                requestedTool,
                promptTargetName,
                accessTargets,
                context
            )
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
