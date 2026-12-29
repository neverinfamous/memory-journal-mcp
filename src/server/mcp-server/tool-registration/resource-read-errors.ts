import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { hasRawUriTraversalSegments } from '../../../audit/audit-line-parser.js'
import { validateResourceSubscription } from '../../../handlers/resources/index.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { InsufficientScopeError } from '../../../auth/errors.js'
import { AuthorizationError, PermissionError } from '../../../types/errors.js'
import { isRecord } from '../../../utils/type-guards.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { logger } from '../../../utils/logger.js'
import { mapResourceReadError } from '../../resource-query-registration.js'
import { resolveActiveBriefingConfig } from './register-tools-helpers.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import type { ServerContext, ServerOptions } from '../types.js'

export { mapResourceReadError }

export function normalizeRfc3339(ts: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`
    }
    return ts
}

/** Convert a thrown tool error into the structured error payload and log non-auth failures for agent healing. */
export function formatToolFailure(
    error: unknown,
    toolName: string,
    args: unknown
): Record<string, unknown> {
    const formatted = formatHandlerError(error)
    const errorResult: Record<string, unknown> = { ...formatted }

    if (
        !(
            error instanceof PermissionError ||
            error instanceof AuthorizationError ||
            error instanceof InsufficientScopeError
        )
    ) {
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

    const isNetworkTransport =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(context.runtime)

    if (isNetworkTransport && (sessionId === undefined || sessionId === '')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            'Resource subscriptions require an active stateful MCP session'
        )
    }

    const liveBriefing = resolveActiveBriefingConfig(
        context.configManager.getConfig().briefingConfig,
        context.allowedIoRoots,
        undefined,
        isNetworkTransport
    )
    try {
        validateResourceSubscription(
            uri,
            context.runtime,
            context.teamDb ?? null,
            liveBriefing
        )
    } catch (error) {
        mapResourceReadError(error)
    }

    if (!globalSubscriptionManager.subscribe(uri, transportSessionId)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            'Resource subscription limit reached'
        )
    }
    globalSubscriptionManager.registerServer(transportSessionId, server)
    return {}
}

/** Validate and process a `resources/unsubscribe` request with stateful-session parity to `subscribe`. */
export function handleUnsubscribeRequest(
    context: ServerContext,
    options: ServerOptions,
    uri: string,
    extra: unknown
): Record<string, never> {
    if (uri.length * 3 > 8192 && Buffer.byteLength(uri, 'utf8') > 8192) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Resource URI exceeds maximum length of 8192 bytes'
        )
    }
    enforceAccessBoundary(
        uri,
        'resource',
        undefined,
        context.runtime.auditLogger
    )
    if (hasRawUriTraversalSegments(uri)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid resource URI path segments'
        )
    }
    if (uri !== uri.trim()) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Resource URI must not contain leading or trailing whitespace'
        )
    }
    if (uri.includes('#')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Resource URI must not contain fragments'
        )
    }
    const sessionId =
        isRecord(extra) && typeof extra['sessionId'] === 'string'
            ? extra['sessionId']
            : undefined
    const isNetworkTransport =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        isEffectiveNetworkTransport(context.runtime)

    if (isNetworkTransport && (sessionId === undefined || sessionId === '')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            'Resource subscriptions require an active stateful MCP session'
        )
    }
    const transportSessionId =
        sessionId !== undefined && sessionId !== '' ? sessionId : 'stdio'
    globalSubscriptionManager.unsubscribe(uri, transportSessionId)
    return {}
}

/**
 * Wrap `server.close` and `server.server.onclose` so non-HTTP `stdio` subscriptions release on close.
 * [INVARIANT] Uses `unregisterServerIfMatch('stdio', server)` so a closing stale stdio server never unregisters a replacement binding.
 */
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

const PERSONAL_MUTATION_URIS = [
    'memory://briefing',
    'memory://recent',
    'memory://significant',
    'memory://graph',
    'memory://staleness',
    'memory://insights/digest',
] as const

const TEAM_MUTATION_URIS = [
    'memory://team/recent',
    'memory://team/statistics',
    'memory://insights/team-collaboration',
] as const

/** Notify resource subscribers after a successful state-mutating tool call. */
export function notifyMutationSubscribers(
    toolName: string,
    toolArgs?: unknown,
    result?: unknown,
    subscriptionManager?: ToolHandlerConfig['subscriptionManager']
): void {
    const argsRecord = isRecord(toolArgs) ? toolArgs : {}
    const resultRecord = isRecord(result) ? result : {}
    if (
        argsRecord['dry_run'] === true ||
        resultRecord['simulated'] === true ||
        resultRecord['dryRun'] === true ||
        resultRecord['dry_run'] === true
    ) {
        return
    }

    const subMgr = subscriptionManager ?? globalSubscriptionManager
    const logSubErr = (err: unknown): void => {
        logger.debug('Subscription notification failed', { error: err })
    }
    for (const uri of PERSONAL_MUTATION_URIS) {
        void subMgr.notifyResourceUpdated(uri).catch(logSubErr)
    }

    const teamWriteSkipped =
        resultRecord['sharedWithTeam'] === false ||
        typeof resultRecord['teamSkippedReason'] === 'string'
    const touchesTeamStore =
        toolName.startsWith('team_') ||
        (!teamWriteSkipped &&
            (argsRecord['share_with_team'] === true ||
                argsRecord['target'] === 'team' ||
                argsRecord['target'] === 'both' ||
                resultRecord['sharedWithTeam'] === true ||
                (typeof resultRecord['sharedWithTeamCount'] === 'number' &&
                    resultRecord['sharedWithTeamCount'] > 0) ||
                (Array.isArray(argsRecord['entries']) &&
                    argsRecord['entries'].some(
                        (e) => isRecord(e) && e['share_with_team'] === true
                    ))))
    if (touchesTeamStore) {
        for (const uri of TEAM_MUTATION_URIS) {
            void subMgr.notifyResourceUpdated(uri).catch(logSubErr)
        }
    }
}
