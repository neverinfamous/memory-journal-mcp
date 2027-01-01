import { toNodeHandler, type NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { createMcpHandler, type McpServer } from '@modelcontextprotocol/server'
import { randomUUID } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import type { McpServerFactory } from '../../../server/mcp-server/index.js'
import { createMcpSdkLogger, logger } from '../../../utils/logger.js'
import { isPlaceholderAuthToken } from '../../../utils/security-utils.js'
import { getRequestContext, requestContextStorage } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import { isLoopbackHost } from '../../../utils/network-safety.js'
import type { HttpTransportConfig } from '../types.js'
import { DEFAULT_MAX_BODY_BYTES, SESSION_TIMEOUT_MS, SESSION_SWEEP_INTERVAL_MS } from '../types.js'
import { LegacySSEServerTransport } from './legacy-sse.js'
import {
    closeTransportQuietly,
    createSessionCreator,
    forgetSession,
    resolveRequestSubject,
    type SessionCreator,
} from './session-creator.js'

export { createSessionCreator, type SessionCreator }

export type SseTransportMap = Map<
    string,
    NodeStreamableHTTPServerTransport | LegacySSEServerTransport
>

type RouteHandler = (req: Request, res: Response, next: NextFunction) => void

/** Shared mutable state used by every MCP protocol route handler. */
export interface McpRouteState {
    config: HttpTransportConfig
    serverFactory: McpServerFactory
    activeServers: Set<McpServer>
    sseTransports: SseTransportMap
    sessionOwners: Map<string, string>
    sessionLastActivity: Map<string, number>
}

function firstNonBlankToken(raw: unknown): string | undefined {
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        return trimmed.length > 0 ? trimmed : undefined
    }
    if (Array.isArray(raw) && typeof raw[0] === 'string') {
        const trimmed = raw[0].trim()
        return trimmed.length > 0 ? trimmed : undefined
    }
    return undefined
}

function normalizeRoutePath(req: Request): string {
    if (typeof req.path === 'string') return req.path.toLowerCase()
    if (typeof req.url === 'string') return (req.url.split('?')[0] ?? '').toLowerCase()
    return ''
}

// [BOUNDARY] /mcp enforces header-only mcp-session-id (ignoring ?sessionId); legacy /sse and /messages accept ?sessionId first.
export function extractSessionId(req: Request): string | undefined {
    const p = normalizeRoutePath(req)
    if (p === '/mcp' || p === '/mcp/') {
        return firstNonBlankToken(req.headers?.['mcp-session-id'])
    }
    return firstNonBlankToken(req.query?.['sessionId']) ?? firstNonBlankToken(req.headers?.['mcp-session-id'])
}

function isModernProtocolRequest(req: Request): boolean {
    return (
        firstNonBlankToken(req.headers?.['mcp-protocol-version']) === '2026-07-28' ||
        firstNonBlankToken(req.headers?.['mcp-method']) !== undefined ||
        (isRecord(req.body) && req.body['method'] === 'server/discover')
    )
}

export function assertHttpBindIsSafe(
    host: string,
    authToken: string | undefined,
    corsOrigins: string[] | undefined,
    oauthEnabled: boolean | undefined,
    logWarning: (msg: string) => void,
    logError: (msg: string) => void
): void {
    const isLocalhost = isLoopbackHost(host)
    const hasCorsOpen = corsOrigins?.includes('*') ?? false
    if (authToken !== undefined && authToken !== '' && authToken.trim() === '') {
        const errorMsg = 'FATAL: Authentication token cannot be whitespace-only.'
        logError(errorMsg)
        throw new Error(errorMsg)
    }
    const hasAuth = Boolean(authToken?.trim()) || oauthEnabled === true

    if (!hasAuth && hasCorsOpen) {
        const errorMsg = `FATAL: Refusing to bind HTTP with open wildcard CORS ('*') without explicit authentication. You MUST specify --auth-token (or OAuth) or restrict --cors-origin to specific trusted origins.`
        logError(errorMsg)
        throw new Error(errorMsg)
    }

    if (isPlaceholderAuthToken(authToken)) {
        const errorMsg = `FATAL: Default auth token detected. You MUST change MCP_AUTH_TOKEN to a secure, cryptographically random value for production.`
        logError(errorMsg)
        throw new Error(errorMsg)
    }

    if (!isLocalhost && !hasAuth) {
        const errorMsg = `FATAL: Refusing to bind public HTTP on '${host}' without explicit authentication. You MUST specify --auth-token (or OAuth).`
        logError(errorMsg)
        throw new Error(errorMsg)
    }

    if (hasCorsOpen) {
        logWarning(
            'CORS origin is set to "*" (all origins). ' +
                'Set --cors-origin or MCP_CORS_ORIGIN for production deployments.'
        )
    }

    if (!hasAuth) {
        logWarning(
            'No authentication configured for HTTP transport. ' +
                'Set --auth-token or MCP_AUTH_TOKEN for production deployments.'
        )
    }
}

export function createStatelessHandlerWithLifecycle(state: McpRouteState): {
    handler: ReturnType<typeof toNodeHandler>
    close: () => Promise<void>
} {
    const { serverFactory, activeServers } = state
    const mcpHandler = createMcpHandler(
        () => {
            const server = serverFactory()
            activeServers.add(server)
            const originalClose = server.close.bind(server)
            server.close = async () => {
                activeServers.delete(server)
                return originalClose()
            }
            const prevOnClose = server.server.onclose
            server.server.onclose = () => {
                activeServers.delete(server)
                prevOnClose?.()
            }
            return server
        },
        {
            // [INVARIANT] Stateful mode uses legacy: 'reject' so only 2026-07-28 requests (or --stateless) use statelessMcpHandler.
            legacy: state.config.stateless ? 'stateless' : 'reject',
            logger: createMcpSdkLogger('McpHttpHandler'),
        }
    )
    const handler = toNodeHandler(mcpHandler, {
        maxRequestBodySize: state.config.maxBodySize ?? DEFAULT_MAX_BODY_BYTES,
        onerror: (err: Error) => {
            logger.error('Stateless HTTP handler error', {
                module: 'HTTP',
                error: err.message,
            })
        },
    })
    return {
        handler,
        close: () => mcpHandler.close(),
    }
}

/** Starts the idle-session sweeper; returns the (unref'd) timer. */
export function startSessionSweeper(state: McpRouteState): NodeJS.Timeout {
    const sweepTimer = setInterval(() => {
        const now = Date.now()
        for (const [sid, lastActive] of state.sessionLastActivity.entries()) {
            // [INVARIANT] Re-anchor backwards NTP clock jumps so idle sessions cannot outlive SESSION_TIMEOUT_MS.
            if (now < lastActive) {
                state.sessionLastActivity.set(sid, now)
                continue
            }
            if (now - lastActive > SESSION_TIMEOUT_MS) {
                const transport = state.sseTransports.get(sid)
                if (transport !== undefined) {
                    closeTransportQuietly(transport, 'Failed to close idle SSE transport')
                }
                forgetSession(state, sid)
            }
        }
    }, SESSION_SWEEP_INTERVAL_MS)
    sweepTimer.unref()
    return sweepTimer
}

export function createSessionOwnerVerifier(
    state: McpRouteState
): (res: Response, sid: string) => boolean {
    return (res, sid) => {
        const expectedOwner = state.sessionOwners.get(sid)
        const callerSubject = resolveRequestSubject()
        if (expectedOwner !== undefined && expectedOwner !== callerSubject) {
            res.status(403).json({ error: { message: 'Forbidden: Session belongs to another principal' } })
            return false
        }
        state.sessionLastActivity.set(sid, Date.now())
        return true
    }
}

export function createStatefulGetHandler(
    state: McpRouteState,
    createSessionAndHandle: SessionCreator,
    verifySessionOwner: (res: Response, sid: string) => boolean
): RouteHandler {
    const { config, sseTransports } = state
    return (req, res, next) => {
        const p = normalizeRoutePath(req)
        if (config.stateless) {
            if (p === '/sse' || p === '/sse/') {
                next()
                return
            }
            res.status(405).json({
                error: { message: 'SSE streaming not available in stateless mode' },
            })
            return
        }

        const sid = extractSessionId(req)

        // The session id selects an existing session. It does not skip authentication:
        // http-transport.ts already applied auth middleware, and verifySessionOwner runs
        // before that session is used. Omitting the id never opens another principal's session.
        /* codeql[js/user-controlled-bypass] -- auth middleware already ran in http-transport.ts and verifySessionOwner guards existing-session dispatch */
        if (sid !== undefined && sid !== '') {
            const transport = sseTransports.get(sid)
            if (transport === undefined) {
                res.status(400).json({ error: { message: 'Session not found' } })
                return
            }
            if (!verifySessionOwner(res, sid)) return
            if (
                ((p === '/mcp' || p === '/mcp/') &&
                    transport instanceof LegacySSEServerTransport) ||
                ((p === '/sse' || p === '/sse/') &&
                    !(transport instanceof LegacySSEServerTransport))
            ) {
                res.status(400).json({ error: { message: 'Session belongs to a different transport protocol' } })
                return
            }
            if (transport instanceof LegacySSEServerTransport) {
                transport.handleSseRequest(req, res)
            } else {
                res.setTimeout(0)
                transport.handleRequest(req, res).catch((err: unknown) => {
                    next(err)
                })
            }
        } else {
            if (p === '/sse' || p === '/sse/') {
                createSessionAndHandle(req, res, next, randomUUID(), true)
                return
            }
            res.status(405).json({
                error: 'Method Not Allowed (Streamable HTTP requires POST initialization)',
            })
            return
        }
    }
}

function hasUnparsedNonEmptyBody(req: Request): boolean {
    if (req.body !== undefined) return false
    if (req.headers['transfer-encoding'] !== undefined) return true
    const contentLength = req.headers['content-length']
    if (typeof contentLength === 'string') {
        const trimmed = contentLength.trim()
        if (trimmed !== '' && !/^0+$/.test(trimmed)) {
            return true
        }
    }
    return false
}

function handleExistingSessionPost(
    state: McpRouteState,
    verifySessionOwner: (res: Response, sid: string) => boolean,
    req: Request,
    res: Response,
    next: NextFunction,
    sid: string
): void {
    const transport = state.sseTransports.get(sid)
    if (transport === undefined) {
        res.status(400).json({ error: { message: 'Session not found' } })
        return
    }
    if (!verifySessionOwner(res, sid)) return
    const p = normalizeRoutePath(req)
    const isLegacyMessages = p === '/messages' || p === '/messages/'
    const isLegacySse = p === '/sse' || p === '/sse/'
    if ((p === '/mcp' || p === '/mcp/') && transport instanceof LegacySSEServerTransport) {
        res.status(400).json({ error: { message: 'Session belongs to a different transport protocol' } })
        return
    }
    if ((isLegacyMessages || isLegacySse) && !(transport instanceof LegacySSEServerTransport)) {
        res.status(400).json({ error: { message: 'Session belongs to a different transport protocol' } })
        return
    }
    if (transport instanceof LegacySSEServerTransport) {
        transport.handlePostMessage(req, res)
    } else {
        transport.handleRequest(req, res, req.body).catch((err: unknown) => {
            next(err)
        })
    }
}

function handleSessionlessPost(
    state: McpRouteState,
    createSessionAndHandle: SessionCreator,
    statelessMcpHandler: ReturnType<typeof toNodeHandler>,
    req: Request,
    res: Response,
    next: NextFunction
): void {
    const acceptsSse = req.headers.accept?.includes('text/event-stream') ?? false
    const p = normalizeRoutePath(req)
    const isLegacyMessages = p === '/messages' || p === '/messages/'
    const isLegacySse = p === '/sse' || p === '/sse/'

    if (isLegacyMessages) {
        res.status(400).json({ error: { message: 'Missing sessionId parameter' } })
        return
    }
    if (isLegacySse) {
        res.setHeader('Allow', 'GET')
        res.status(405).json({ error: { message: 'Method Not Allowed on /sse without an existing session' } })
        return
    }
    if (acceptsSse && !state.config.stateless && !isModernProtocolRequest(req)) {
        createSessionAndHandle(req, res, next, randomUUID(), false)
        return
    }
    if (acceptsSse && typeof res.setTimeout === 'function') {
        res.setTimeout(0)
    }
    if (logger.isLevelEnabled('debug')) {
        logger.debug('Routing to statelessMcpHandler', {
            method: req.method,
            path: req.path,
        })
    }
    // [INVARIANT] Seed an isolated ephemeralSessionProject per stateless request when unbound so session-project state does not leak across requests or clobber outer ALS context.
    const prevCtx = getRequestContext()
    if (prevCtx?.ephemeralSessionProject !== undefined) {
        statelessMcpHandler(req, res, req.body).catch((err: unknown) => {
            next(err)
        })
        return
    }
    requestContextStorage.run(
        {
            ...(prevCtx ?? {}),
            ephemeralSessionProject: {},
        },
        () => {
            statelessMcpHandler(req, res, req.body).catch((err: unknown) => {
                next(err)
            })
        }
    )
}

export function createPostHandler(
    state: McpRouteState,
    createSessionAndHandle: SessionCreator,
    verifySessionOwner: (res: Response, sid: string) => boolean,
    statelessMcpHandler: ReturnType<typeof toNodeHandler>
): RouteHandler {
    return (req, res, next) => {
        const p = normalizeRoutePath(req)
        if (
            state.config.stateless &&
            (p === '/sse' || p === '/sse/' || p === '/messages' || p === '/messages/')
        ) {
            next()
            return
        }
        if (hasUnparsedNonEmptyBody(req)) {
            res.status(415).json({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Unsupported Media Type: Expected application/json request body',
                },
                id: null,
            })
            return
        }
        const sid = extractSessionId(req)
        /* codeql[js/user-controlled-bypass] -- auth middleware already ran in http-transport.ts and verifySessionOwner guards existing-session dispatch */
        if (sid !== undefined && sid !== '') {
            handleExistingSessionPost(state, verifySessionOwner, req, res, next, sid)
        } else {
            handleSessionlessPost(state, createSessionAndHandle, statelessMcpHandler, req, res, next)
        }
    }
}

export function createDeleteHandler(
    state: McpRouteState,
    verifySessionOwner: (res: Response, sid: string) => boolean
): (req: Request, res: Response) => void {
    const { config, sseTransports } = state
    return (req, res) => {
        if (config.stateless) {
            res.status(204).end()
            return
        }

        const sid = extractSessionId(req)
        if (sid === undefined || sid === '') {
            res.status(400).json({ error: { message: 'Missing sessionId parameter' } })
            return
        }

        const transport = sseTransports.get(sid)
        if (transport !== undefined) {
            if (!verifySessionOwner(res, sid)) return
            if (transport instanceof LegacySSEServerTransport) {
                res.status(400).json({ error: { message: 'Session belongs to a different transport protocol' } })
                return
            }
            closeTransportQuietly(transport, 'Failed to close SSE transport on DELETE')
            forgetSession(state, sid)
        }
        res.status(204).end()
    }
}
