import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { validateResourceSubscription } from '../../../handlers/resources/index.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { AuthorizationError, PermissionError } from '../../../types/errors.js'
import { isRecord } from '../../../utils/type-guards.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { mapResourceReadError } from '../../resource-query-registration.js'
import { resolveActiveBriefingConfig } from './register-tools-helpers.js'
import type { ServerContext, ServerOptions } from '../types.js'

export { mapResourceReadError }

export const MUTATING_TOOLS = new Set([
    'create_entry',
    'update_entry',
    'delete_entry',
    'restore_entry',
    'batch_create_entries',
    'batch_update_entries',
    'batch_delete_entries',
    'team_add_member',
    'team_update_member_role',
    'team_remove_member',
])

export function normalizeRfc3339(ts: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`
    }
    return ts
}

/** Convert a thrown tool error into the structured error payload and log it for agent healing. */
export function formatToolFailure(
    error: unknown,
    toolName: string,
    args: unknown
): Record<string, unknown> {
    const formatted = formatHandlerError(error)
    const errorResult: Record<string, unknown> = { ...formatted }

    if (!(error instanceof PermissionError || error instanceof AuthorizationError)) {
        logAgentIssue(
            {
                source: 'MCP',
                action: toolName,
                input: args,
                error: formatted.error,
            },
            error
        )
    }
    return errorResult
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
        context.allowedIoRoots,
        undefined,
        options.transport === 'http' ||
            options.statelessHttp === true ||
            context.runtime.networkTransport
    )
    try {
        validateResourceSubscription(
            uri,
            context.runtime,
            context.teamDb,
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

/** Wrap `server.close` and `server.server.onclose` so non-HTTP `stdio` subscriptions release on close. */
export function attachStdioCloseCleanup(
    server: Parameters<typeof globalSubscriptionManager.registerServer>[1] & {
        close?: () => Promise<void>
        server?: { onclose?: (() => void) | undefined }
    }
): void {
    const unregister = (): void => {
        globalSubscriptionManager.unregisterServerIfMatch('stdio', server)
    }
    if (typeof server.close === 'function') {
        const boundClose = server.close.bind(server)
        server.close = async () => {
            unregister()
            return boundClose()
        }
    }
    const inner = server.server
    if (inner !== undefined && typeof inner === 'object') {
        const prevOnClose = inner.onclose
        inner.onclose = () => {
            unregister()
            prevOnClose?.()
        }
    }
}
