import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { validateResourceSubscription } from '../../../handlers/resources/index.js'
import { globalSubscriptionManager } from '../../subscription-manager.js'
import { isRecord } from '../../../utils/type-guards.js'
import { mapResourceReadError } from '../../resource-query-registration.js'
import { resolveActiveBriefingConfig } from './register-tools-helpers.js'
import type { ServerContext, ServerOptions } from '../types.js'

export { mapResourceReadError }

export function normalizeRfc3339(ts: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(ts)) {
        return `${ts.replace(' ', 'T')}Z`
    }
    return ts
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
