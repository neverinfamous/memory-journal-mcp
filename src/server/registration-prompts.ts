/**
 * MCP Server Prompt Registration Helpers
 *
 * [BOUNDARY] Isolated prompt registration leaf with zero back-imports to `registration.ts`.
 */

import type { GetPromptResult, McpServer } from '@modelcontextprotocol/server'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { z } from 'zod'

import type { IDatabaseAdapter } from '../database/core/interfaces.js'
import { getPrompt } from '../handlers/prompts/index.js'
import { auditOperation } from '../audit/interceptor.js'
import { extractAuditScopeFromPromptArgs } from '../audit/audit-query-helpers.js'
import type { ServerRuntime } from '../utils/maintenance-lock.js'
import { isEffectiveNetworkTransport } from '../utils/workspace-resolver.js'
import { getRequestContext } from '../utils/request-context.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import {
    AuthorizationError,
    ConfigurationError,
    PermissionError,
    ResourceNotFoundError,
    ValidationError,
} from '../types/errors.js'
import { InsufficientScopeError } from '../auth/errors.js'
import {
    formatHandlerError,
    formatZodError,
    HOST_FILESYSTEM_PATH_RE,
} from '../utils/error-helpers.js'
import { enforceAccessBoundary } from '../auth/validation.js'
import {
    getServerRequestHandlers,
    rethrowScrubbedProtocolError,
    runWithFenceNonce,
} from './resource-query-registration.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import type { GitHubIntegration } from '../github/github-integration/index.js'

const wrappedPromptServers = new WeakSet()

/** Raw prompt definition from getPrompts() */
export interface PromptDefinition {
    name: string
    description?: string
    arguments?: { name: string; description: string; required?: boolean }[]
    icons?: { src: string; mimeType?: string; sizes?: string[] }[]
    capabilities?: {
        requiresTeamScope?: boolean
        requiresAdminScope?: boolean
        requiresAuditScope?: boolean
    }
}

const promptArgsSchemaCache = new WeakMap<PromptDefinition, z.ZodObject<Record<string, z.ZodType>>>()

function getCachedPromptArgsSchema(
    promptDef: PromptDefinition
): z.ZodObject<Record<string, z.ZodType>> | undefined {
    if (promptDef.arguments === undefined || promptDef.arguments.length === 0) {
        return undefined
    }
    let cached = promptArgsSchemaCache.get(promptDef)
    if (cached === undefined) {
        const shape = createNullProtoRecord<z.ZodType>()
        for (const arg of promptDef.arguments) {
            if (
                arg.name === '__proto__' ||
                arg.name === 'constructor' ||
                arg.name === 'prototype'
            ) {
                continue
            }
            const described = z.string().max(10_000).describe(arg.description)
            shape[arg.name] = arg.required === true ? described : described.optional()
        }
        cached = z.object(shape).strict()
        promptArgsSchemaCache.set(promptDef, cached)
    }
    return cached
}

function extractPromptStringArgs(providedArgs: unknown): Record<string, string> {
    const args = createNullProtoRecord<string>()
    if (isRecord(providedArgs)) {
        for (const [k, v] of Object.entries(providedArgs)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                continue
            }
            if (typeof v === 'string') {
                args[k] = v
            }
        }
    }
    return args
}

function mapPromptReadError(error: unknown): never {
    if (error instanceof ProtocolError) {
        rethrowScrubbedProtocolError(error)
    }
    if (
        error instanceof InsufficientScopeError ||
        error instanceof PermissionError ||
        error instanceof AuthorizationError ||
        error instanceof ConfigurationError
    ) {
        throw error
    }
    if (error instanceof ValidationError || error instanceof ResourceNotFoundError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(error.message).replace(
                HOST_FILESYSTEM_PATH_RE,
                '<sanitized_path>'
            )
        )
    }
    if (error instanceof z.ZodError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(formatZodError(error)).replace(
                HOST_FILESYSTEM_PATH_RE,
                '<sanitized_path>'
            )
        )
    }
    const formatted = formatHandlerError(error)
    throw new ProtocolError(ProtocolErrorCode.InternalError, formatted.error)
}

async function executePromptDefinition(
    promptDef: PromptDefinition,
    providedArgs: unknown,
    db: IDatabaseAdapter,
    teamDb: IDatabaseAdapter | undefined,
    github: GitHubIntegration | undefined,
    briefingConfig: BriefingConfig | (() => BriefingConfig) | undefined,
    runtime: ServerRuntime
): Promise<GetPromptResult> {
    const args = extractPromptStringArgs(providedArgs)
    const resolvedBriefingConfig =
        typeof briefingConfig === 'function' ? briefingConfig() : briefingConfig
    let promptResult
    try {
        promptResult = await getPrompt(
            promptDef.name,
            args,
            db,
            teamDb,
            github,
            resolvedBriefingConfig,
            runtime
        )
    } catch (error) {
        mapPromptReadError(error)
    }
    return {
        messages: promptResult.messages.map((m) => ({
            role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
            content: {
                type: 'text' as const,
                text: m.content.text,
            },
        })),
    }
}

function createPromptCallback(
    promptDef: PromptDefinition,
    db: IDatabaseAdapter,
    teamDb?: IDatabaseAdapter,
    runtime?: ServerRuntime,
    github?: GitHubIntegration,
    briefingConfig?: BriefingConfig | (() => BriefingConfig),
    hasArgsSchema = true
): (providedArgs: unknown) => Promise<GetPromptResult> {
    return (providedArgs: unknown): Promise<GetPromptResult> => {
        if (!runtime) {
            throw new ConfigurationError(
                'ServerRuntime is logically required for secure prompt execution.'
            )
        }
        // [INVARIANT] When argsSchema is omitted for zero-arg prompts, MCP SDK v2
        // invokes the callback as cb(extra) rather than cb(args, extra).
        const effectiveArgs = hasArgsSchema ? providedArgs : undefined
        const auditLog = runtime.auditLogger
        enforceAccessBoundary(promptDef.name, 'prompt', promptDef.capabilities, auditLog)
        const forceAudit =
            promptDef.capabilities?.requiresTeamScope === true ||
            promptDef.capabilities?.requiresAuditScope === true ||
            promptDef.capabilities?.requiresAdminScope === true
        return auditOperation(
            auditLog,
            'prompt',
            promptDef.name,
            async () =>
                await runtime.maintenanceManager.withActiveJob(() =>
                    runWithFenceNonce(
                        () =>
                            executePromptDefinition(
                                promptDef,
                                effectiveArgs,
                                db,
                                teamDb,
                                github,
                                briefingConfig,
                                runtime
                            ),
                        isEffectiveNetworkTransport(runtime)
                    )
                ),
            {
                forceAudit,
                capabilities: promptDef.capabilities,
                runtime,
                ...(auditLog?.config.enabled === true
                    ? extractAuditScopeFromPromptArgs(
                          promptDef.name,
                          effectiveArgs,
                          getRequestContext(),
                          runtime
                      )
                    : {}),
            }
        )
    }
}

/**
 * Register all prompts with the MCP server.
 *
 * Builds Zod schemas from prompt argument definitions. Prompts with no
 * arguments omit argsSchema, because an empty object schema rejects a
 * missing arguments payload. Prompts whose arguments are all optional still
 * get a schema of optional strings so prompts/get receives those values.
 * The SDK validates with `args ?? {}`, so omitting the arguments still works.
 */
export function registerPrompts(
    server: McpServer,
    prompts: PromptDefinition[],
    db: IDatabaseAdapter,
    teamDb?: IDatabaseAdapter,
    runtime?: ServerRuntime,
    github?: GitHubIntegration,
    briefingConfig?: BriefingConfig | (() => BriefingConfig)
): void {
    for (const promptDef of prompts) {
        const argsZodSchema = getCachedPromptArgsSchema(promptDef)

        server.registerPrompt(
            promptDef.name,
            {
                description: promptDef.description ?? '',
                ...(argsZodSchema !== undefined ? { argsSchema: argsZodSchema } : {}),
                ...(promptDef.icons ? { icons: promptDef.icons } : {}),
            },
            createPromptCallback(
                promptDef,
                db,
                teamDb,
                runtime,
                github,
                briefingConfig,
                argsZodSchema !== undefined
            )
        )
    }

    const requestHandlers = getServerRequestHandlers(server)
    if (requestHandlers === undefined) return
    const rawServer = server.server
    if (wrappedPromptServers.has(rawServer)) return
    const originalHandler = requestHandlers.get('prompts/get')
    if (originalHandler === undefined) return

    const promptCapabilities = new Map<string, PromptDefinition['capabilities']>()
    for (const promptDef of prompts) {
        promptCapabilities.set(promptDef.name, promptDef.capabilities)
    }

    // [BOUNDARY] Wrap raw prompts/get before SDK lookup/arg validation so unauthenticated callers cannot probe prompt existence and SDK ZodErrors are scrubbed via mapPromptReadError.
    wrappedPromptServers.add(rawServer)
    requestHandlers.set('prompts/get', async (request: unknown, extra: unknown) => {
        if (
            isRecord(request) &&
            isRecord(request['params']) &&
            typeof request['params']['name'] === 'string'
        ) {
            const promptName = request['params']['name']
            enforceAccessBoundary(
                promptName,
                'prompt',
                promptCapabilities.get(promptName),
                runtime?.auditLogger
            )
        } else {
            enforceAccessBoundary('prompts/get', 'protocol', undefined, runtime?.auditLogger)
        }
        try {
            return await originalHandler(request, extra)
        } catch (error) {
            mapPromptReadError(error)
        }
    })
}
