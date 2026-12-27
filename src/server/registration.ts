/**
 * MCP Server Registration Helpers
 *
 * Handles resource and prompt registration with the MCP SDK.
 */

import type { GetPromptResult, McpServer } from '@modelcontextprotocol/server'
import { ProtocolError, ProtocolErrorCode, ResourceTemplate } from '@modelcontextprotocol/server'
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
import type { BriefingConfig } from '../handlers/resources/shared.js'
import type { GitHubIntegration } from '../github/github-integration/index.js'
import {
    attachResourceQueryHandler,
    createAuditedResourceCallback,
    getServerRequestHandlers,
    runWithFenceNonce,
} from './resource-query-registration.js'

const wrappedPromptServers = new WeakSet()

/** Raw resource definition from getResources() */
export interface ResourceDefinition {
    uri: string
    name: string
    title?: string
    description?: string
    mimeType?: string
    icons?: { src: string; mimeType?: string; sizes?: string[] }[]
    annotations?: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
        autoRead?: boolean
        sessionInit?: boolean
        ttlMs?: number
        cacheScope?: 'session' | 'global' | 'none'
    }
    capabilities?: {
        requiresTeamScope?: boolean
        requiresAdminScope?: boolean
        requiresAuditScope?: boolean
    }
}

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

/** Callback that reads a resource by URI and returns structured content. */
export type ResourceReadHandler = (
    uri: URL,
    mimeType: string
) => Promise<{
    contents: {
        uri: string
        mimeType: string
        text: string
        annotations?: Record<string, unknown>
    }[]
}>

const resourceTemplateCache = new Map<string, ResourceTemplate>()
const resourceMetaCache = new WeakMap<ResourceDefinition, Map<string, ResourceRegistrationMeta>>()
const promptArgsSchemaCache = new WeakMap<PromptDefinition, z.ZodObject<Record<string, z.ZodType>>>()

function getCachedResourceTemplate(uri: string): ResourceTemplate {
    let template = resourceTemplateCache.get(uri)
    if (template === undefined) {
        template = new ResourceTemplate(uri, { list: undefined })
        resourceTemplateCache.set(uri, template)
    }
    return template
}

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

interface ResourceRegistrationMeta {
    title?: string
    description: string
    mimeType: string
    icons?: ResourceDefinition['icons']
    annotations?: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
    }
    cacheHint?: {
        ttlMs?: number
        cacheScope?: 'public' | 'private'
    }
    _meta?: Record<string, unknown>
}

function buildResourceRegistrationMeta(
    resDef: ResourceDefinition,
    mimeType: string
): ResourceRegistrationMeta {
    let byMime = resourceMetaCache.get(resDef)
    const cached = byMime?.get(mimeType)
    if (cached !== undefined) return cached

    const rawAnn = resDef.annotations
    const specAnnotations: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
    } = {}
    if (rawAnn?.audience !== undefined) specAnnotations.audience = rawAnn.audience
    if (rawAnn?.priority !== undefined) specAnnotations.priority = rawAnn.priority
    if (rawAnn?.lastModified !== undefined) specAnnotations.lastModified = rawAnn.lastModified
    const hasSpecAnnotations = Object.keys(specAnnotations).length > 0

    const customMeta: Record<string, unknown> = {}
    if (rawAnn?.autoRead !== undefined) customMeta['autoRead'] = rawAnn.autoRead
    if (rawAnn?.sessionInit !== undefined) customMeta['sessionInit'] = rawAnn.sessionInit
    if (rawAnn?.ttlMs !== undefined) customMeta['ttlMs'] = rawAnn.ttlMs
    if (rawAnn?.cacheScope !== undefined) customMeta['cacheScope'] = rawAnn.cacheScope
    const hasCustomMeta = Object.keys(customMeta).length > 0

    let cacheHint: { ttlMs?: number; cacheScope?: 'public' | 'private' } | undefined
    if (rawAnn?.ttlMs !== undefined || rawAnn?.cacheScope !== undefined) {
        const resolvedTtlMs = rawAnn.cacheScope === 'none' ? 0 : rawAnn.ttlMs
        cacheHint = {
            ...(resolvedTtlMs !== undefined ? { ttlMs: resolvedTtlMs } : {}),
            cacheScope: rawAnn.cacheScope === 'global' ? 'public' : 'private',
        }
    }

    const meta: ResourceRegistrationMeta = {
        ...(resDef.title !== undefined ? { title: resDef.title } : {}),
        description: resDef.description ?? '',
        mimeType,
        ...(resDef.icons ? { icons: resDef.icons } : {}),
        ...(hasSpecAnnotations ? { annotations: specAnnotations } : {}),
        ...(cacheHint !== undefined ? { cacheHint } : {}),
        ...(hasCustomMeta ? { _meta: customMeta } : {}),
    }
    if (byMime === undefined) {
        byMime = new Map<string, ResourceRegistrationMeta>()
        resourceMetaCache.set(resDef, byMime)
    }
    byMime.set(mimeType, meta)
    return meta
}

/**
 * Register all resources with the MCP server.
 *
 * Handles both static URIs and template URIs (containing `{variable}` patterns),
 * and wraps `resources/read` so `?query` parameters match base registrations cleanly.
 */
export function registerResources(
    server: McpServer,
    resources: ResourceDefinition[],
    handleResourceRead: ResourceReadHandler,
    runtime?: ServerRuntime
): void {
    for (const resDef of resources) {
        const mimeType = resDef.mimeType ?? 'application/json'
        const meta = buildResourceRegistrationMeta(resDef, mimeType)
        const readCallback = createAuditedResourceCallback(
            resDef,
            mimeType,
            handleResourceRead,
            runtime
        )

        if (resDef.uri.includes('{')) {
            server.registerResource(
                resDef.name,
                getCachedResourceTemplate(resDef.uri),
                meta,
                readCallback
            )
        } else {
            server.registerResource(resDef.name, resDef.uri, meta, readCallback)
        }
    }

    attachResourceQueryHandler(server, runtime)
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
        if (error instanceof ProtocolError) {
            const scrubbed = sanitizeErrorForLogging(error.message).replace(
                HOST_FILESYSTEM_PATH_RE,
                '<sanitized_path>'
            )
            if (scrubbed !== error.message || error.data !== undefined) {
                throw new ProtocolError(error.code, scrubbed)
            }
            throw error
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
        return await originalHandler(request, extra)
    })
}
