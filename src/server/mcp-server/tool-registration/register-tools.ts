import {
    McpServer,
    ProtocolError,
    ProtocolErrorCode,
    type CallToolResult,
    type StandardSchemaWithJSON,
    type ToolAnnotations,
    type Icon,
} from '@modelcontextprotocol/server'
import { callTool } from '../../../handlers/tools/index.js'
import { DUMMY_SQL_EXECUTION_TOOL_NAMES } from '../../../handlers/tools/core/dummy-healing/alias-catalog.js'
import type { BriefingConfig } from '../../../handlers/resources/shared.js'
import type { ToolRegistration, ToolHandlerConfig } from '../../../types/index.js'
import {
    registerResources,
    registerPrompts,
    type ResourceDefinition,
    type PromptDefinition,
} from '../../registration.js'
import { getSerializedPayloadJson, injectTokenEstimate } from '../../../observability/token-estimator.js'
import type { NotificationSender } from '../../../utils/progress-utils.js'
import { VERSION } from '../../../version.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { createMcpSdkLogger, logger } from '../../../utils/logger.js'
import { isRecord } from '../../../utils/type-guards.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { hasRawUriTraversalSegments } from '../../../audit/audit-line-parser.js'
import type { ServerContext, ServerOptions } from '../types.js'
import {
    attachListToolsInterceptor,
    attachReadScopeListInterceptors,
    type RequestHandlerMap,
} from './list-interceptor.js'
import { attachCallToolInterceptor } from './call-interceptor.js'
import { toSDK } from '../../../utils/annotations.js'
import {
    ALREADY_HEALED_ARGS,
    ALREADY_HEALED_REQUESTS,
    PRE_CHECKED_TOOL_ARGS,
    PRE_CHECKED_TOOL_REQUESTS,
    SDK_PREPROCESSED_ARGS,
} from './healed-args-marker.js'
import {
    attachStdioCloseCleanup,
    buildServerInstructions,
    createResourceReadHandler,
    formatToolFailure,
    getCachedReadOnlyHints,
    isStandardSchemaWithJson,
    notifyMutationSubscribers,
    relaxInputSchemaForMcp,
    relaxOutputSchemaForMcp,
    resolveActiveBriefingConfig,
    syncLiveHandlerConfig,
} from './register-tools-helpers.js'

import {
    DEFAULT_MAX_TOOL_INPUT_ELEMENTS,
    markValidatedToolInput,
    resolveEffectiveMaxToolInputElements,
} from '../../../utils/tool-input-bounds.js'

export { DEFAULT_MAX_TOOL_INPUT_ELEMENTS, resolveEffectiveMaxToolInputElements }

function readOnlyHintOf(tool: { annotations?: { readOnlyHint?: boolean } }): boolean | undefined {
    if (tool.annotations === undefined) {
        return undefined
    }
    return tool.annotations.readOnlyHint
}

interface ModernToolConfig {
    title?: string
    description?: string
    inputSchema?: StandardSchemaWithJSON
    outputSchema?: StandardSchemaWithJSON
    annotations?: ToolAnnotations
    icons?: Icon[]
}

const toolRegistrationOptionsCache = new WeakMap<ToolRegistration, ModernToolConfig>()

function buildToolRegistrationOptions(tool: ToolRegistration): ModernToolConfig {
    const cached = toolRegistrationOptionsCache.get(tool)
    if (cached !== undefined) return cached

    const toolOptions: ModernToolConfig = { description: tool.description }
    if (tool.title !== undefined && tool.title !== '') toolOptions.title = tool.title

    if (tool.inputSchema !== undefined) {
        const schema = tool.inputSchema
        const fallbackInputSchema = isStandardSchemaWithJson(schema) ? schema : undefined
        try {
            const candidate = relaxInputSchemaForMcp(schema)
            if (isStandardSchemaWithJson(candidate)) {
                toolOptions.inputSchema = candidate
            } else if (fallbackInputSchema !== undefined) {
                toolOptions.inputSchema = fallbackInputSchema
            }
        } catch (error) {
            logger.warning('Failed to relax input schema; using fallback schema', {
                module: 'McpServer',
                tool: tool.name,
                error: error instanceof Error ? error.message : String(error),
            })
            if (fallbackInputSchema !== undefined) toolOptions.inputSchema = fallbackInputSchema
        }
    }

    if (tool.outputSchema !== undefined) {
        const relaxedOutput = relaxOutputSchemaForMcp(tool.outputSchema, tool.name)
        if (relaxedOutput !== undefined) {
            toolOptions.outputSchema = relaxedOutput
        }
    }

    if (tool.annotations !== undefined) toolOptions.annotations = toSDK(tool.annotations)
    if (tool.icons !== undefined) toolOptions.icons = [{ src: tool.icons.iconUrl }]
    toolRegistrationOptionsCache.set(tool, toolOptions)
    return toolOptions
}

function isRequestHandlerMap(value: unknown): value is RequestHandlerMap {
    if (!(value instanceof Map)) return false
    const entries: Iterable<[unknown, unknown]> = value.entries()
    for (const [k, v] of entries) {
        if (typeof k !== 'string' || typeof v !== 'function') return false
    }
    return true
}

function getRequestHandlers(rawServer: object): RequestHandlerMap | undefined {
    if ('_requestHandlers' in rawServer && isRequestHandlerMap(rawServer._requestHandlers)) {
        return rawServer._requestHandlers
    }
    return undefined
}

function extractProgressToken(extra: unknown): string | number | undefined {
    if (!isRecord(extra)) return undefined
    const mcpReq = extra['mcpReq']
    if (!isRecord(mcpReq)) return undefined
    const meta = mcpReq['_meta']
    if (!isRecord(meta)) return undefined
    const token = meta['progressToken']
    if (typeof token === 'string') return token
    return typeof token === 'number' && Number.isFinite(token) ? token : undefined
}

function extractProgressSender(server: McpServer, extra: unknown): NotificationSender {
    if (isRecord(extra)) {
        const mcpReq = extra['mcpReq']
        if (isRecord(mcpReq) && typeof mcpReq['notify'] === 'function') {
            const notifyFn = mcpReq['notify']
            return {
                notification: async (n) => {
                    await Promise.resolve(Reflect.apply(notifyFn, mcpReq, [n]))
                },
            }
        }
    }
    return server.server
}

const CODE_MODE_DELEGATING_TOOLS = new Set<string>([
    'mj_execute_code',
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
])

function formatRegisteredToolResponse(
    tool: ToolRegistration,
    result: unknown,
    hasOutputSchema: boolean,
    toolArgs?: unknown,
    subscriptionManager?: ToolHandlerConfig['subscriptionManager']
): CallToolResult {
    const isSuccess = isRecord(result) && result['success'] === true

    if (isSuccess && !CODE_MODE_DELEGATING_TOOLS.has(tool.name)) {
        // [INTENT] Any direct tool that declares `readOnlyHint: false` notifies subscribers;
        // `mj_execute_code` and its SQL/exec fallback shims notify per mutating inner call inside `secure-dispatcher.ts`.
        const isMutation =
            readOnlyHintOf(tool) === false ||
            (tool.name.startsWith('team_') && readOnlyHintOf(tool) !== true)

        if (isMutation) {
            notifyMutationSubscribers(tool.name, toolArgs, result, subscriptionManager)
        }
    }

    const textContent = typeof result === 'string' ? result : getSerializedPayloadJson(result)
    const failed = isRecord(result) && result['success'] === false

    if (hasOutputSchema) {
        return {
            content: [{ type: 'text' as const, text: textContent }],
            structuredContent: result,
            ...(failed ? { isError: true as const } : {}),
        }
    }

    return {
        content: [{ type: 'text' as const, text: textContent }],
        ...(failed ? { isError: true as const } : {}),
    }
}

interface SyncBriefingCache {
    rawConfig?: unknown
    allowedIoRoots?: string[]
    resolvedBriefing?: unknown
}

function prepareToolArgsWithMarkers(
    args: unknown,
    hasInputSchema: boolean,
    extra: unknown,
    options: ServerOptions
): Record<string, unknown> {
    const toolArgs = isRecord(args) ? args : {}
    if (hasInputSchema && isRecord(args)) {
        SDK_PREPROCESSED_ARGS.add(toolArgs)
    }
    markValidatedToolInput(toolArgs, resolveEffectiveMaxToolInputElements(options.maxToolInputElements))
    if (typeof extra === 'object' && extra !== null) {
        if (ALREADY_HEALED_REQUESTS.has(extra)) {
            ALREADY_HEALED_ARGS.add(toolArgs)
        }
        const preChecked = PRE_CHECKED_TOOL_REQUESTS.get(extra)
        if (preChecked !== undefined) {
            PRE_CHECKED_TOOL_ARGS.set(toolArgs, preChecked)
        }
    }
    return toolArgs
}

async function executeRegisteredTool(
    server: McpServer,
    tool: ToolRegistration,
    hasInputSchema: boolean,
    hasOutputSchema: boolean,
    args: unknown,
    extra: unknown,
    context: ServerContext,
    options: ServerOptions,
    customToolHandlerConfig: ToolHandlerConfig,
    syncCache: SyncBriefingCache
): Promise<CallToolResult> {
    const { configManager, db, teamDb, vectorManager, teamVectorManager, github, allowedIoRoots } =
        context
    try {
        const progressToken = extractProgressToken(extra)
        const progressContext =
            progressToken !== undefined
                ? { server: extractProgressSender(server, extra), progressToken }
                : undefined

        const currentConfig = configManager.getConfig()
        if (
            syncCache.rawConfig !== currentConfig ||
            syncCache.allowedIoRoots !== allowedIoRoots ||
            customToolHandlerConfig.briefingConfig !== syncCache.resolvedBriefing
        ) {
            const nextBriefing = resolveActiveBriefingConfig(
                currentConfig.briefingConfig,
                allowedIoRoots,
                undefined,
                options.transport === 'http' ||
                options.statelessHttp === true ||
                isEffectiveNetworkTransport(context.runtime)
            )
            syncLiveHandlerConfig(customToolHandlerConfig, currentConfig, options, nextBriefing)
            syncCache.rawConfig = currentConfig
            syncCache.allowedIoRoots = allowedIoRoots
            syncCache.resolvedBriefing = nextBriefing
        }

        const toolArgs = prepareToolArgsWithMarkers(args, hasInputSchema, extra, options)
        const result = await callTool(
            tool.name,
            toolArgs,
            db,
            vectorManager,
            github,
            customToolHandlerConfig,
            progressContext,
            teamDb ?? undefined,
            teamVectorManager ?? undefined
        )
        return formatRegisteredToolResponse(
            tool,
            result,
            hasOutputSchema,
            toolArgs,
            customToolHandlerConfig.subscriptionManager
        )
    } catch (error) {
        const errorResult = injectTokenEstimate(formatToolFailure(error, tool.name, args))
        return {
            content: [{ type: 'text' as const, text: getSerializedPayloadJson(errorResult) }],
            ...(hasOutputSchema ? { structuredContent: errorResult } : {}),
            isError: true,
        }
    }
}

function registerAllToolsOnServer(
    server: McpServer,
    context: ServerContext,
    options: ServerOptions,
    allTools: ToolRegistration[],
    customToolHandlerConfig: ToolHandlerConfig
): void {
    const syncCache: SyncBriefingCache = {}
    for (const tool of allTools) {
        const toolOptions = buildToolRegistrationOptions(tool)
        const hasInputSchema = toolOptions.inputSchema !== undefined
        const hasOutputSchema = toolOptions.outputSchema !== undefined

        server.registerTool<StandardSchemaWithJSON, StandardSchemaWithJSON>(
            tool.name,
            toolOptions,
            (args: unknown, extra: unknown) =>
                executeRegisteredTool(
                    server,
                    tool,
                    hasInputSchema,
                    hasOutputSchema,
                    args,
                    extra,
                    context,
                    options,
                    customToolHandlerConfig,
                    syncCache
                )
        )
    }
}

import { handleSubscribeRequest } from './resource-read-errors.js'

function attachResourceAndSubscriptionHandlers(
    server: McpServer,
    context: ServerContext,
    options: ServerOptions,
    resources: ResourceDefinition[]
): void {
    const handleResourceRead = createResourceReadHandler(context, options)
    registerResources(server, resources, handleResourceRead, context.runtime)
    if (options.statelessHttp === true) return

    server.server.setRequestHandler('resources/subscribe', (request, extra) =>
        handleSubscribeRequest(server, context, options, request.params.uri, extra)
    )

    server.server.setRequestHandler('resources/unsubscribe', (request, extra) => {
        if (request.params.uri.length * 3 > 8192 && Buffer.byteLength(request.params.uri, 'utf8') > 8192) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Resource URI exceeds maximum length of 8192 bytes'
            )
        }
        enforceAccessBoundary(
            request.params.uri,
            'resource',
            undefined,
            context.runtime.auditLogger
        )
        if (hasRawUriTraversalSegments(request.params.uri)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Invalid resource URI path segments'
            )
        }
        const sessionId =
            isRecord(extra) && typeof extra.sessionId === 'string'
                ? extra.sessionId
                : undefined
        if (
            (options.transport === 'http' ||
                options.statelessHttp === true ||
                isEffectiveNetworkTransport(context.runtime)) &&
            (sessionId === undefined || sessionId === '')
        ) {
            return {}
        }
        const transportSessionId =
            sessionId !== undefined && sessionId !== '' ? sessionId : 'stdio'
        globalSubscriptionManager.unsubscribe(request.params.uri, transportSessionId)
        return {}
    })
}

export function createServerInstance(
    context: ServerContext,
    options: ServerOptions,
    prompts: PromptDefinition[],
    resources: ResourceDefinition[],
    allTools: ToolRegistration[],
    allToolNames: Set<string>,
    customToolHandlerConfig: ToolHandlerConfig
): McpServer {
    const { configManager, db, teamDb, allowedIoRoots, runtime } = context
    const isNetwork =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(runtime)
    configManager.seedMissingScopeDefaults({
        ...(options.defaultProjectNumber !== undefined
            ? { defaultProjectNumber: options.defaultProjectNumber }
            : {}),
        ...(options.defaultWorkspaceId !== undefined
            ? { defaultWorkspaceId: options.defaultWorkspaceId }
            : {}),
        ...(options.projectRegistry !== undefined
            ? { projectRegistry: options.projectRegistry }
            : {}),
        ...(isNetwork ? { registryAllowedRoots: allowedIoRoots } : {}),
    })

    const readOnlyHints = getCachedReadOnlyHints(allTools)
    const server = new McpServer(
        { name: 'memory-journal-mcp', version: VERSION },
        {
            capabilities: {
                logging: {},
                prompts: { listChanged: false },
                tools: { listChanged: true },
                resources: {
                    subscribe: options.statelessHttp !== true,
                    listChanged: options.statelessHttp !== true,
                },
                experimental: { progress: {} },
            },
            instructions: buildServerInstructions(context, options, prompts, allToolNames, readOnlyHints),
            logger: createMcpSdkLogger('McpSdk'),
            maxToolInputElements: resolveEffectiveMaxToolInputElements(options.maxToolInputElements),
        }
    )

    if (context.skillCatalog !== undefined && typeof server.isConnected === 'function') {
        context.skillCatalog.attach(server)
    }

    registerAllToolsOnServer(server, context, options, allTools, customToolHandlerConfig)
    attachResourceAndSubscriptionHandlers(server, context, options, resources)

    const resolveLiveBriefingConfig = (): BriefingConfig =>
        resolveActiveBriefingConfig(
            configManager.getConfig().briefingConfig,
            allowedIoRoots,
            undefined,
            isNetwork
        )
    registerPrompts(server, prompts, db, teamDb ?? undefined, runtime, context.github, resolveLiveBriefingConfig)

    // [INVARIANT] Attach interceptors after registration so SDK `_requestHandlers` entries exist.
    const requestHandlers = getRequestHandlers(server.server)
    attachListToolsInterceptor(
        requestHandlers,
        configManager,
        allToolNames,
        readOnlyHints,
        context.runtime.auditLogger
    )
    attachReadScopeListInterceptors(requestHandlers, context.runtime.auditLogger)
    attachCallToolInterceptor(requestHandlers, context, options, prompts, allTools, allToolNames, customToolHandlerConfig, readOnlyHints)
    if (options.transport !== 'http' && options.statelessHttp !== true) {
        attachStdioCloseCleanup(server)
    }
    return server
}
