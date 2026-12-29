/**
 * Resource Query-String Matching & Audited Callback Registration Helpers
 *
 * Preserves exact `@modelcontextprotocol/server` static/ResourceTemplate registrations while
 * stripping `?query` and `#fragment` prior to SDK URI matching so `resources/read` requests
 * like `memory://briefing?pin_session=false` or `memory://audit?workspace_id=...` succeed
 * and still deliver the full `URL` (including query parameters) to `handleResourceRead`.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { hasRawUriTraversalSegments } from '../audit/audit-line-parser.js'
import { auditOperation } from '../audit/interceptor.js'
import { InsufficientScopeError } from '../auth/errors.js'
import { isEffectiveNetworkTransport } from '../utils/workspace-resolver.js'
import { enforceAccessBoundary } from '../auth/validation.js'
import {
    AuthorizationError,
    ConfigurationError,
    PermissionError,
    ResourceNotFoundError,
    ValidationError,
} from '../types/errors.js'
import {
    formatHandlerError,
    formatZodError,
    HOST_FILESYSTEM_PATH_RE,
} from '../utils/error-helpers.js'
import type { ServerRuntime } from '../utils/maintenance-lock.js'
import { getRequestContext, requestContextStorage } from '../utils/request-context.js'
import {
    generateFenceNonce,
    isValidFenceNonce,
    sanitizeErrorForLogging,
} from '../utils/security-utils.js'
import { getBaseUri } from '../handlers/resources/fencing-helpers.js'
import type { ResourceDefinition, ResourceReadHandler } from './registration.js'

function scrubResourceErrorMessage(message: string): string {
    return sanitizeErrorForLogging(message).replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')
}

/**
 * Rethrow a ProtocolError after scrubbing secrets/host paths and dropping any non-undefined `data` payload.
 */
export function rethrowScrubbedProtocolError(error: ProtocolError): never {
    const scrubbed = scrubResourceErrorMessage(error.message)
    // [BOUNDARY] Always drop error.data on rethrown ProtocolError so paths/secrets cannot leak via data.
    if (scrubbed !== error.message || error.data !== undefined) {
        throw new ProtocolError(error.code, scrubbed)
    }
    throw error
}

/**
 * Map domain/validation resource-read and subscription exceptions to scrubbed JSON-RPC ProtocolError codes (rethrowing auth/config errors unwrapped).
 */
export function mapResourceReadError(error: unknown): never {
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
    if (error instanceof ResourceNotFoundError) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            scrubResourceErrorMessage(error.message)
        )
    }
    if (error instanceof ValidationError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            scrubResourceErrorMessage(error.message)
        )
    }
    if (error instanceof z.ZodError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            scrubResourceErrorMessage(formatZodError(error))
        )
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, formatHandlerError(error).error)
}

interface ResourceReadRequestState {
    uri?: URL
    recorded: boolean
}
const pendingResourceReadStorage = new AsyncLocalStorage<ResourceReadRequestState>()
const wrappedResourceServers = new WeakSet()

/**
 * Mark the active `resources/read` request as having already recorded its telemetry
 * in `createResourceReadHandler` so `attachResourceQueryHandler` does not double-count.
 */
export function markResourceReadTelemetryRecorded(): void {
    const state = pendingResourceReadStorage.getStore()
    if (state !== undefined) {
        state.recorded = true
    }
}

type RequestHandler = (request: unknown, extra: unknown) => Promise<unknown>
type RequestHandlerMap = Map<string, RequestHandler>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRequestHandlerMap(value: unknown): value is RequestHandlerMap {
    if (!(value instanceof Map)) return false
    const entries: Iterable<[unknown, unknown]> = value.entries()
    for (const [k, v] of entries) {
        if (typeof k !== 'string' || typeof v !== 'function') return false
    }
    return true
}

export function getServerRequestHandlers(server: McpServer): RequestHandlerMap | undefined {
    if (!('server' in server) || !isPlainRecord(server.server)) {
        return undefined
    }
    const rawServer: object = server.server
    // [BOUNDARY] Relies on private MCP SDK `_requestHandlers`; upgrade changes silently skip query stripping if renamed.
    const handlers: unknown = Reflect.get(rawServer, '_requestHandlers')
    if (isRequestHandlerMap(handlers)) {
        return handlers
    }
    return undefined
}

export function runWithFenceNonce<T>(
    fn: () => Promise<T>,
    isNetworkTransport = false
): Promise<T> {
    const existing = getRequestContext()
    const hasNonce = isValidFenceNonce(existing?.fenceNonce)
    const hasNet = !isNetworkTransport || existing?.networkTransport === true
    if (hasNonce && hasNet) {
        return fn()
    }
    return requestContextStorage.run(
        {
            ...(existing ?? {}),
            ...(hasNonce ? {} : { fenceNonce: generateFenceNonce() }),
            ...(isNetworkTransport ? { networkTransport: true } : {}),
        },
        fn
    )
}

/**
 * Create the audited MCP SDK resource callback, restoring the original `?query` URL
 * carried via `AsyncLocalStorage` when `resources/read` matched by stripped base URI.
 */
export function createAuditedResourceCallback(
    resDef: ResourceDefinition,
    mimeType: string,
    handleResourceRead: ResourceReadHandler,
    runtime: ServerRuntime | undefined
): (matchedUri: URL) => ReturnType<ResourceReadHandler> {
    return async (matchedUri: URL) =>
        runWithFenceNonce(async () => {
            if (!runtime) {
                throw new ConfigurationError(
                    'ServerRuntime is logically required for secure resource execution.'
                )
            }
            const effectiveUri = pendingResourceReadStorage.getStore()?.uri ?? matchedUri
            const auditLog = runtime.auditLogger
            enforceAccessBoundary(effectiveUri.href, 'resource', resDef.capabilities, auditLog)
            const forceAudit =
                resDef.capabilities?.requiresTeamScope === true ||
                resDef.capabilities?.requiresAuditScope === true ||
                resDef.capabilities?.requiresAdminScope === true
            return auditOperation(
                auditLog,
                'resource',
                resDef.name,
                async () =>
                    runtime.maintenanceManager.withActiveJob(() =>
                        handleResourceRead(effectiveUri, mimeType)
                    ),
                {
                    forceAudit,
                    resourceUri: effectiveUri.href,
                    capabilities: resDef.capabilities,
                    runtime,
                }
            )
        }, isEffectiveNetworkTransport(runtime))
}

function recordUnrecordedResourceError(
    runtime: ServerRuntime | undefined,
    rawUri: string,
    telemetryState: ResourceReadRequestState
): void {
    if (
        runtime === undefined ||
        telemetryState.recorded ||
        rawUri.trim() === '' ||
        Buffer.byteLength(rawUri, 'utf8') > 8_192
    ) {
        return
    }
    telemetryState.recorded = true
    runtime.metrics.recordResourceRead(rawUri, true)
}

async function executeResourceReadWithTelemetry(
    originalHandler: RequestHandler,
    request: unknown,
    extra: unknown,
    rawUri: string,
    runtime: ServerRuntime | undefined,
    parsedUri?: URL
): Promise<unknown> {
    const requestState: ResourceReadRequestState = {
        recorded: false,
        ...(parsedUri !== undefined ? { uri: parsedUri } : {}),
    }
    return runWithFenceNonce(() =>
        pendingResourceReadStorage.run(requestState, async () => {
            try {
                enforceAccessBoundary(rawUri, 'resource', undefined, runtime?.auditLogger)
                return await originalHandler(request, extra)
            } catch (error) {
                recordUnrecordedResourceError(runtime, rawUri, requestState)
                mapResourceReadError(error)
            }
        })
    , isEffectiveNetworkTransport(runtime))
}

function rejectInvalidResourceUri(
    request: unknown,
    extra: unknown,
    rawUri: string,
    message: string,
    runtime?: ServerRuntime
): Promise<unknown> {
    return executeResourceReadWithTelemetry(
        async () =>
            auditOperation(
                runtime?.auditLogger ?? null,
                'resource',
                rawUri,
                () => {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, message)
                },
                { resourceUri: rawUri, ...(runtime !== undefined ? { runtime } : {}) }
            ),
        request,
        extra,
        rawUri,
        runtime
    )
}

/**
 * Wrap the SDK's `resources/read` request handler so URIs carrying `?query` or `#fragment`
 * match static/template registrations cleanly while forwarding the original URL downstream,
 * and unmatched or pre-handler resource read errors still increment resource error telemetry.
 */
export function attachResourceQueryHandler(server: McpServer, runtime?: ServerRuntime): void {
    const requestHandlers = getServerRequestHandlers(server)
    if (requestHandlers === undefined) return
    const rawServer = server.server
    if (wrappedResourceServers.has(rawServer)) return
    const originalHandler = requestHandlers.get('resources/read')
    if (originalHandler === undefined) return

    wrappedResourceServers.add(rawServer)
    requestHandlers.set('resources/read', (request: unknown, extra: unknown) => {
        if (!isPlainRecord(request) || !isPlainRecord(request['params'])) {
            enforceAccessBoundary('resources/read', 'protocol', undefined, runtime?.auditLogger)
            return originalHandler(request, extra)
        }
        const rawUri = request['params']['uri']
        if (typeof rawUri !== 'string') {
            enforceAccessBoundary('resources/read', 'protocol', undefined, runtime?.auditLogger)
            return originalHandler(request, extra)
        }
        if (rawUri.length * 3 > 8_192 && Buffer.byteLength(rawUri, 'utf8') > 8_192) {
            return Promise.reject(
                new ProtocolError(
                    ProtocolErrorCode.InvalidParams,
                    'Resource URI exceeds maximum allowed length (8192 bytes)'
                )
            )
        }
        if (hasRawUriTraversalSegments(rawUri)) {
            return rejectInvalidResourceUri(request, extra, rawUri, 'Invalid resource URI path segments', runtime)
        }
        if (rawUri !== rawUri.trim()) {
            return rejectInvalidResourceUri(
                request,
                extra,
                rawUri,
                'Resource URI must not contain leading or trailing whitespace',
                runtime
            )
        }
        if (!rawUri.includes('?') && !rawUri.includes('#')) {
            return executeResourceReadWithTelemetry(originalHandler, request, extra, rawUri, runtime)
        }
        let parsedUri: URL
        try {
            parsedUri = new URL(rawUri)
        } catch {
            return executeResourceReadWithTelemetry(originalHandler, request, extra, rawUri, runtime)
        }
        const strippedUri = getBaseUri(rawUri)
        const sanitizedRequest = {
            ...request,
            params: {
                ...request['params'],
                uri: strippedUri,
            },
        }
        return executeResourceReadWithTelemetry(
            originalHandler,
            sanitizedRequest,
            extra,
            rawUri,
            runtime,
            parsedUri
        )
    })
}
