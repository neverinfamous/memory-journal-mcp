import { syncBriefingConfigIfNeeded, type SyncBriefingCache } from './register-tools-sync.js'
import {
    exceedsMaxToolInputElements,
    formatTokenEstimatedError,
    hasToolCallRequestShape,
    isArgumentSensitiveBlockedTool,
    resolvePromptOrResourceAccessTargets,
    toThrownValidationResponse,
    toValidationFailureResponse,
} from './call-interceptor-helpers.js'
import { handleUnknownTool } from './call-unknown-fallback.js'
import { resolveEffectiveMaxToolInputElements } from '../../../utils/tool-input-bounds.js'
import {
    applyCreateWorkspaceScope,
    healIncomingToolCallParams,
    resolveToolNameAlias,
} from './call-arg-normalizer.js'
import { ALREADY_HEALED_REQUESTS, PRE_CHECKED_TOOL_REQUESTS } from './healed-args-marker.js'
import { getAuthContext } from '../../../auth/auth-context.js'
import { findBlockedSecondaryToolTarget } from '../../../handlers/tools/call-guards.js'
import {
    assertToolFilterAllowsCall,
    isAutonomousShimBlockedByFilter,
} from '../../../handlers/tools/dummy-filter-helpers.js'
import { ZodError } from 'zod'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { InsufficientScopeError } from '../../../auth/errors.js'
import {
    AuthorizationError,
    MemoryJournalMcpError,
    PermissionError,
} from '../../../types/errors.js'
import {
    formatHandlerError,
    stripHealingBannerFromErrorObject,
    stripHealingBannerIfDisabled,
} from '../../../utils/error-helpers.js'
import { isRecord } from '../../../utils/type-guards.js'
import type { PromptDefinition } from '../../registration.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { getRequestContext, requestContextStorage } from '../../../utils/request-context.js'
import { generateFenceNonce, isValidFenceNonce } from '../../../utils/security-utils.js'
import { setFallbackProjectRegistryLoader } from '../../../codemode/normalizers/generic-field-aliases.js'
import {
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
} from '../../../utils/workspace-resolver.js'
import type { ServerContext, ServerOptions } from '../types.js'
import type { ToolRegistration, ToolHandlerConfig } from '../../../types/index.js'
import type { RequestHandlerMap } from './list-interceptor.js'

// [SIDE-EFFECT] Module-init registration avoids a circular import between interceptor and generic-field-aliases.
setFallbackProjectRegistryLoader(loadProjectRegistryFromConfig)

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
 * [BOUNDARY] Enforce active `--tool-filter` (access boundary/denial logging run in `enforceBlockedRegisteredTool`)
 * BEFORE healing and BEFORE SDK `validateToolInput` so disabled calls cannot leak schema errors or pollute `agent-issues.jsonl`.
 */
function checkRegisteredToolFilterBlock(
    checkName: string,
    accessTargets: ReturnType<typeof resolvePromptOrResourceAccessTargets>,
    healingEnabled: boolean,
    allTools: ToolRegistration[],
    config: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const filterCfg = config.filterConfig
    if (filterCfg === undefined || filterCfg === null) return undefined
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
    if (disabled !== undefined) return formatTokenEstimatedError(disabled, true)
    const secondaryBlocked = findBlockedSecondaryToolTarget(
        checkName,
        accessTargets,
        filterCfg,
        healingEnabled,
        config.codemodeInternalFullAccess === true
    )
    if (secondaryBlocked !== undefined) return formatTokenEstimatedError(secondaryBlocked, true)
    if (accessTargets === undefined) return undefined
    const promptTargetName = accessTargets.find((t) => t.targetType === 'prompt')?.targetName
    if (
        !isAutonomousShimBlockedByFilter(
            checkName,
            promptTargetName,
            filterCfg,
            config.codemodeInternalFullAccess === true
        )
    ) {
        return undefined
    }
    return formatTokenEstimatedError(
        {
            success: false,
            error:
                promptTargetName !== undefined
                    ? `Tool '${checkName}' (prompt '${promptTargetName}') is disabled by the active --tool-filter configuration.`
                    : `Tool '${checkName}' is disabled by the active --tool-filter configuration.`,
            code: 'TOOL_DISABLED',
            category: 'authorization',
            suggestion: 'Update the active tool filter or use an enabled tool.',
            recoverable: false,
        },
        true
    )
}

function enforceBlockedRegisteredTool(
    checkName: string | undefined,
    rawArgs: unknown,
    healingEnabled: boolean,
    prompts: PromptDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    context: ServerContext,
    config: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    if (checkName === undefined || !allToolNames.has(checkName)) return undefined
    const toolArgs = isRecord(rawArgs) ? rawArgs : {}
    const accessTargets = resolvePromptOrResourceAccessTargets(
        checkName,
        toolArgs,
        undefined,
        prompts,
        healingEnabled
    )
    const filterBlocked = checkRegisteredToolFilterBlock(
        checkName, accessTargets, healingEnabled, allTools, config, readOnlyHints
    )
    if (filterBlocked !== undefined) return filterBlocked
    const capabilities = context.runtime.toolMapCache?.get(checkName)?.capabilities
    try {
        enforceAccessBoundary(checkName, 'tool', capabilities, context.runtime.auditLogger)
        if (accessTargets !== undefined) {
            for (const target of accessTargets) {
                if (target.targetType === 'tool' && target.targetName === checkName) continue
                enforceAccessBoundary(
                    target.targetName,
                    target.targetType,
                    target.capabilities,
                    context.runtime.auditLogger
                )
            }
        }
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
    rawArgs: unknown,
    healingEnabled: boolean,
    prompts: PromptDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    context: ServerContext,
    config: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const nameBlocked = enforceBlockedRegisteredTool(
        preHealName, rawArgs, healingEnabled, prompts, allTools, allToolNames, context, config, readOnlyHints
    )
    if (nameBlocked !== undefined) return nameBlocked
    if (preHealAlias !== undefined && preHealAlias !== preHealName) {
        return enforceBlockedRegisteredTool(
            preHealAlias, rawArgs, healingEnabled, prompts, allTools, allToolNames, context, config, readOnlyHints
        )
    }
    return undefined
}

function handleInterceptedCallError(error: unknown, request: unknown): unknown {
    const handled = toThrownValidationResponse(error, request)
    if (handled !== undefined) return handled
    if (error instanceof MemoryJournalMcpError || error instanceof ZodError) {
        const errorResult = { ...formatHandlerError(error) }
        if (
            !(
                error instanceof InsufficientScopeError ||
                error instanceof PermissionError ||
                error instanceof AuthorizationError
            )
        ) {
            const reqObj = isRecord(request) ? request : undefined
            const reqParams =
                reqObj !== undefined && isRecord(reqObj['params']) ? reqObj['params'] : undefined
            const action = typeof reqParams?.['name'] === 'string' ? reqParams['name'] : 'unknown'
            const input = isRecord(reqParams?.['arguments']) ? reqParams['arguments'] : {}
            logAgentIssue(
                {
                    source: 'MCP',
                    action,
                    input,
                    error: errorResult.error,
                },
                error
            )
        }
        return formatTokenEstimatedError(errorResult, true)
    }
    throw error
}

function markPreCheckedToolRequest(
    extra: unknown,
    toolName: string | undefined,
    context: ServerContext,
    config: ToolHandlerConfig,
    healingEnabled: boolean
): void {
    if (
        typeof extra === 'object' &&
        extra !== null &&
        toolName !== undefined &&
        context.runtime.toolMapCache?.has(toolName) === true
    ) {
        PRE_CHECKED_TOOL_REQUESTS.set(extra, {
            toolName,
            filterConfig: config.filterConfig,
            agentHealing: healingEnabled,
            codemodeInternalFullAccess: config.codemodeInternalFullAccess === true,
            authCtx: getAuthContext(),
        })
    }
}

async function runWithBoundToolContext(
    existingReqCtx: ReturnType<typeof getRequestContext>,
    healingEnabled: boolean,
    boundRegistry: ToolHandlerConfig['projectRegistry'],
    forceBindRegistry: boolean,
    originalHandler: (request: unknown, extra: unknown) => Promise<unknown>,
    request: unknown,
    extra: unknown
): Promise<unknown> {
    const needsFenceNonce = !isValidFenceNonce(existingReqCtx?.fenceNonce)
    const needsHealingOverride = !healingEnabled && existingReqCtx?.agentHealing !== false
    const needsNetworkFlag = forceBindRegistry && existingReqCtx?.networkTransport !== true
    const needsRegistryBind =
        (boundRegistry !== undefined || forceBindRegistry) &&
        (existingReqCtx?.hasProjectRegistry !== true ||
            existingReqCtx.projectRegistry !== boundRegistry)
    if (!needsFenceNonce && !needsHealingOverride && !needsRegistryBind && !needsNetworkFlag) {
        return originalHandler(request, extra)
    }
    return requestContextStorage.run(
        {
            ...(existingReqCtx ?? {}),
            ...(needsFenceNonce ? { fenceNonce: generateFenceNonce() } : {}),
            ...(needsHealingOverride ? { agentHealing: false } : {}),
            ...(forceBindRegistry ? { networkTransport: true } : {}),
            ...(needsRegistryBind
                ? { hasProjectRegistry: true, projectRegistry: boundRegistry }
                : {}),
        },
        () => originalHandler(request, extra)
    )
}

function dispatchUnknownToolWithNonce(
    unknownToolName: string,
    rawArgs: unknown,
    healingEnabled: boolean,
    prompts: PromptDefinition[],
    context: ServerContext,
    options: ServerOptions,
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig
): Promise<unknown> {
    const normalizedToolArgs = isRecord(rawArgs) ? rawArgs : {}
    const existingUnknownCtx = getRequestContext()
    const runUnknown = (): Promise<unknown> =>
        handleUnknownTool(
            unknownToolName, normalizedToolArgs, healingEnabled, prompts,
            context, options, allTools, allToolNames, customToolHandlerConfig
        )
    const isNetwork =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(context.runtime)
    const hasNonce = isValidFenceNonce(existingUnknownCtx?.fenceNonce)
    const hasNet = !isNetwork || existingUnknownCtx?.networkTransport === true
    return hasNonce && hasNet
        ? runUnknown()
        : requestContextStorage.run(
              {
                  ...(existingUnknownCtx ?? {}),
                  ...(hasNonce ? {} : { fenceNonce: generateFenceNonce() }),
                  ...(isNetwork ? { networkTransport: true, hasProjectRegistry: true } : {}),
              },
              runUnknown
          )
}

function healAndRecheckRegisteredToolCall(
    params: Parameters<typeof healIncomingToolCallParams>[0],
    extra: unknown,
    preHealName: string | undefined,
    healingEnabled: boolean,
    isNetwork: boolean,
    options: ServerOptions,
    liveBriefing: ReturnType<typeof syncBriefingConfigIfNeeded>,
    prompts: PromptDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    context: ServerContext,
    customToolHandlerConfig: ToolHandlerConfig,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): unknown {
    const healError = healIncomingToolCallParams(params, options, liveBriefing, isNetwork)
    if (healError !== undefined) return healError
    if (typeof extra === 'object' && extra !== null) ALREADY_HEALED_REQUESTS.add(extra)
    if (params.name === preHealName && (preHealName === undefined || !isArgumentSensitiveBlockedTool(preHealName))) return undefined
    return enforceBlockedRegisteredTool(
        params.name, params.arguments, healingEnabled, prompts, allTools, allToolNames,
        context, customToolHandlerConfig, readOnlyHints
    )
}

function stripHealingBannerFromToolResult(finalResult: unknown): unknown {
    if (!isRecord(finalResult)) return finalResult
    const hasStructured = isRecord(finalResult['structuredContent'])
    const orig = hasStructured ? finalResult['structuredContent'] : undefined
    const stripped = orig !== undefined ? stripHealingBannerFromErrorObject(orig, false) : orig
    const scChanged = stripped !== orig
    let contentChanged = false
    let nextContent: unknown[] | undefined
    if (Array.isArray(finalResult['content'])) {
        const blocks = finalResult['content']
        for (let i = 0; i < blocks.length; i++) {
            const block: unknown = blocks[i]
            if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') {
                continue
            }
            const nextText = stripHealingBannerIfDisabled(block['text'], false)
            if (nextText === block['text']) continue
            nextContent ??= blocks.slice()
            nextContent[i] = { ...block, text: nextText }
            contentChanged = true
        }
    }
    if (!scChanged && !contentChanged) return finalResult
    return {
        ...finalResult,
        ...(scChanged ? { structuredContent: stripped } : {}),
        ...(contentChanged && nextContent !== undefined ? { content: nextContent } : {}),
    }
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
    syncCache: SyncBriefingCache,
    readOnlyHints?: ReadonlyMap<string, boolean | undefined>
): Promise<unknown> {
    let healingEnabled =
        options.agentHealing !== false &&
        customToolHandlerConfig.agentHealing !== false &&
        getRequestContext()?.agentHealing !== false
    try {
        const params = hasToolCallRequestShape(request) ? request.params : undefined
        const liveBriefing = syncBriefingConfigIfNeeded(context, options, customToolHandlerConfig, syncCache)
        healingEnabled =
            options.agentHealing !== false &&
            customToolHandlerConfig.agentHealing !== false &&
            getRequestContext()?.agentHealing !== false

        // [INVARIANT] `checkCallElementLimit` (DoS cap) runs before `enforcePreHealToolBlocks` so
        // oversized payloads on blocked tools fail immediately with VALIDATION_ERROR (without logDenial).
        const limitErr = checkCallElementLimit(params?.arguments, options.maxToolInputElements)
        if (limitErr !== undefined) return limitErr

        // [INVARIANT] Enforce pre-heal blocks before `healIncomingToolCallParams`, then re-check
        // `enforceBlockedRegisteredTool` if healing rewrote `params.name` or `isArgumentSensitiveBlockedTool(preHealName)` is true to prevent filter/RBAC bypass.
        const preHealName = params?.name
        const preHealAlias = healingEnabled ? resolveToolNameAlias(preHealName) : undefined
        const preBlocked = enforcePreHealToolBlocks(
            preHealName, preHealAlias, params?.arguments, healingEnabled, prompts, allTools, allToolNames,
            context, customToolHandlerConfig, readOnlyHints
        )
        if (preBlocked !== undefined) {
            return healingEnabled ? preBlocked : stripHealingBannerFromToolResult(preBlocked)
        }

        const isNetwork =
            options.transport === 'http' ||
            options.statelessHttp === true ||
            isEffectiveNetworkTransport(context.runtime)
        const isRegisteredOrAliased =
            (preHealName !== undefined && allToolNames.has(preHealName)) ||
            (preHealAlias !== undefined && allToolNames.has(preHealAlias))
        if (params !== undefined && healingEnabled && isRegisteredOrAliased) {
            const healOrBlock = healAndRecheckRegisteredToolCall(
                params, extra, preHealName, healingEnabled, isNetwork, options, liveBriefing,
                prompts, allTools, allToolNames, context, customToolHandlerConfig, readOnlyHints
            )
            if (healOrBlock !== undefined) return healOrBlock
        }

        applyCreateWorkspaceScope(params, customToolHandlerConfig, liveBriefing, context.runtime)

        if (params?.name !== undefined && params.name !== '' && !allToolNames.has(params.name)) {
            return await dispatchUnknownToolWithNonce(
                params.name, params.arguments, healingEnabled, prompts,
                context, options, allTools, allToolNames, customToolHandlerConfig
            )
        }

        markPreCheckedToolRequest(extra, params?.name, context, customToolHandlerConfig, healingEnabled)

        const boundRegistry = liveBriefing?.projectRegistry ?? customToolHandlerConfig.projectRegistry
        const result = await runWithBoundToolContext(
            getRequestContext(), healingEnabled, boundRegistry, isNetwork, originalHandler, request, extra
        )
        const finalResult = toValidationFailureResponse(result, params) ?? result
        return healingEnabled ? finalResult : stripHealingBannerFromToolResult(finalResult)
    } catch (error: unknown) {
        const errResult = handleInterceptedCallError(error, request)
        return healingEnabled ? errResult : stripHealingBannerFromToolResult(errResult)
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
    const syncCache: SyncBriefingCache = {}
    syncBriefingConfigIfNeeded(context, options, customToolHandlerConfig, syncCache)

    requestHandlers.set('tools/call', (request: unknown, extra: unknown) =>
        executeInterceptedToolCall(
            request, extra, originalHandler, context, options, prompts,
            allTools, allToolNames, customToolHandlerConfig, syncCache, readOnlyHints
        )
    )
}
