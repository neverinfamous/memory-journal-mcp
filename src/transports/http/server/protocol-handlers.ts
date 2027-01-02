import type { McpServer } from '@modelcontextprotocol/server'
import type { Express } from 'express'
import type { McpServerFactory } from '../../../server/mcp-server/index.js'
import { logger } from '../../../utils/logger.js'
import type { HttpTransportConfig } from '../types.js'
import {
    createDeleteHandler,
    createPostHandler,
    createSessionCreator,
    createSessionOwnerVerifier,
    createStatefulGetHandler,
    createStatelessHandlerWithLifecycle,
    startSessionSweeper,
    type McpRouteState,
    type SseTransportMap,
} from './protocol-route-handlers.js'

export type { SseTransportMap }

export function registerMcpProtocolRoutes(
    app: Express,
    config: HttpTransportConfig,
    serverFactory: McpServerFactory,
    activeServers: Set<McpServer>,
    sseTransports: SseTransportMap
): () => Promise<void> {
    const state: McpRouteState = {
        config,
        serverFactory,
        activeServers,
        sseTransports,
        sessionOwners: new Map<string, string>(),
        sessionLastActivity: new Map<string, number>(),
    }

    const { handler: statelessMcpHandler, close: closeStatelessHandler } =
        createStatelessHandlerWithLifecycle(state)
    const sweepTimer = startSessionSweeper(state)
    const verifySessionOwner = createSessionOwnerVerifier(state)
    const createSessionAndHandle = createSessionCreator(state)

    const handleStatefulGet = createStatefulGetHandler(
        state,
        createSessionAndHandle,
        verifySessionOwner
    )

    // checkRateLimit is app middleware in http-transport.ts, installed before these routes.
    // Calling it again here would consume two tokens for every request.
    /* codeql[js/missing-rate-limiting] -- checkRateLimit app middleware in http-transport.ts runs before GET /mcp */ app.get('/mcp', handleStatefulGet)
    /* codeql[js/missing-rate-limiting] -- checkRateLimit app middleware in http-transport.ts runs before GET /sse */ app.get('/sse', handleStatefulGet)

    const handlePost = createPostHandler(
        state,
        createSessionAndHandle,
        verifySessionOwner,
        statelessMcpHandler
    )

    /* codeql[js/missing-rate-limiting] -- checkRateLimit app middleware in http-transport.ts runs before POST /mcp */ app.post('/mcp', handlePost)
    /* codeql[js/missing-rate-limiting] -- checkRateLimit app middleware in http-transport.ts runs before POST /sse */ app.post('/sse', handlePost)
    /* codeql[js/missing-rate-limiting] -- checkRateLimit app middleware in http-transport.ts runs before POST /messages */ app.post('/messages', handlePost)

    const handleDelete = createDeleteHandler(state, verifySessionOwner)
    // codeql[js/missing-rate-limiting] -- per-IP checkRateLimit app middleware (http-transport.ts) covers DELETE /mcp unless enableRateLimit is false.
    app.delete('/mcp', handleDelete)

    return async () => {
        clearInterval(sweepTimer)
        const transportsToClose = Array.from(sseTransports.values())
        sseTransports.clear()
        state.sessionOwners.clear()
        state.sessionLastActivity.clear()
        const closeResults = await Promise.allSettled([
            closeStatelessHandler(),
            ...transportsToClose.map((transport) => transport.close()),
        ])
        for (const result of closeResults) {
            if (result.status === 'rejected') {
                logger.error('Error closing HTTP protocol handler/transport', {
                    module: 'HTTP',
                    error: result.reason instanceof Error ? result.reason.message : String(result.reason),
                })
            }
        }
    }
}
