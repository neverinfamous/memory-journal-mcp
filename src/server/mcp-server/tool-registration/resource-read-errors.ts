import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { validateResourceSubscription } from '../../../handlers/resources/index.js'
import {
    AuthorizationError,
    ConfigurationError,
    PermissionError,
    ResourceNotFoundError,
    ValidationError,
} from '../../../types/errors.js'
import { InsufficientScopeError } from '../../../auth/errors.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { isRecord } from '../../../utils/type-guards.js'
import { formatHandlerError, formatZodError } from '../../../utils/error-helpers.js'
import { resolveActiveBriefingConfig } from './register-tools-helpers.js'
import type { ServerContext, ServerOptions } from '../types.js'

export function normalizeRfc3339(ts: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`
    }
    return ts
}

/**
 * Map domain/validation resource-read and subscription exceptions to JSON-RPC ProtocolError codes.
 */
export function mapResourceReadError(error: unknown): never {
    if (error instanceof ProtocolError) {
        const scrubbed = sanitizeErrorForLogging(error.message)
        if (scrubbed !== error.message) {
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
    if (error instanceof ResourceNotFoundError) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            sanitizeErrorForLogging(error.message)
        )
    }
    if (error instanceof ValidationError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(error.message)
        )
    }
    if (error instanceof z.ZodError) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            sanitizeErrorForLogging(formatZodError(error))
        )
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, formatHandlerError(error).error)
}

export function handleSubscribeRequest(
    server: McpServer,
    context: ServerContext,
    options: ServerOptions,
    uri: string,
    extra: unknown
): Record<string, never> {
    const sessionId =
        isRecord(extra) && typeof extra['sessionId'] === 'string'
            ? extra['sessionId']
            : undefined
    const transportSessionId =
        sessionId !== undefined && sessionId !== '' ? sessionId : 'stdio'

    const liveBriefing = resolveActiveBriefingConfig(
        context.configManager.getConfig().briefingConfig,
        context.allowedIoRoots
    )
    try {
        validateResourceSubscription(
            uri,
            context.runtime,
            context.teamDb ?? undefined,
            liveBriefing
        )
    } catch (error) {
        mapResourceReadError(error)
    }

    if (
        (options.transport === 'http' || options.statelessHttp === true) &&
        (sessionId === undefined || sessionId === '')
    ) {
        return {}
    }

    globalSubscriptionManager.registerServer(transportSessionId, server)
    if (!globalSubscriptionManager.subscribe(uri, transportSessionId)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            'Resource subscription limit reached'
        )
    }
    return {}
}
