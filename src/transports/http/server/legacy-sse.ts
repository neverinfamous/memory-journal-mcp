import {
    isJSONRPCErrorResponse,
    isJSONRPCNotification,
    isJSONRPCRequest,
    isJSONRPCResultResponse,
    type JSONRPCMessage,
    type Transport,
} from '@modelcontextprotocol/server'
import { randomUUID } from 'node:crypto'
import type { Request, Response } from 'express'
import { logger } from '../../../utils/logger.js'

/** Default SSE keep-alive heartbeat interval in milliseconds (`0` disables). */
export const DEFAULT_LEGACY_SSE_KEEP_ALIVE_MS = 15_000

/**
 * A custom Server Transport that implements the Legacy SSE (MCP 2024-11-05) protocol.
 * This is required because the official @modelcontextprotocol/server v2 package
 * removed stateful SSEServerTransport in favor of Streamable HTTP (MCP 2025-03-26).
 * This transport allows older clients (like SSEClientTransport) to connect using
 * `GET /sse` followed by `POST /messages`.
 */
export class LegacySSEServerTransport implements Transport {
    private res: Response | null = null
    private detachStreamListeners?: (() => void) | undefined
    private keepAliveTimer: ReturnType<typeof setInterval> | null = null
    public sessionId: string
    public onclose?: (() => void) | undefined
    public onerror?: ((error: Error) => void) | undefined
    public onmessage?: Transport['onmessage'] | undefined

    constructor(
        private messagesEndpoint: string,
        sessionId?: string,
        private readonly keepAliveMs: number = DEFAULT_LEGACY_SSE_KEEP_ALIVE_MS
    ) {
        this.sessionId = sessionId ?? randomUUID()
    }

    async start(): Promise<void> {
        // No-op for Legacy SSE.
        // The transport is "started" implicitly when connected.
    }

    async close(): Promise<void> {
        const res = this.res
        const detach = this.detachStreamListeners
        const onclose = this.onclose
        if (this.keepAliveTimer !== null) {
            clearInterval(this.keepAliveTimer)
            this.keepAliveTimer = null
        }
        this.res = null
        this.detachStreamListeners = undefined
        this.onerror = undefined
        this.onclose = undefined
        detach?.()
        try {
            if (res && !res.writableEnded && !res.destroyed) {
                res.end()
            }
        } catch (err: unknown) {
            logger.debug('Legacy SSE response end threw during close', {
                module: 'LegacySSE',
                sessionId: this.sessionId,
                error: err instanceof Error ? err.message : String(err),
            })
        } finally {
            try {
                onclose?.()
            } catch (err: unknown) {
                logger.error('Legacy SSE onclose callback threw', {
                    module: 'LegacySSE',
                    sessionId: this.sessionId,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
        await Promise.resolve()
    }

    // [SIDE-EFFECT] Waits on drain/close/error under backpressure and calls close() synchronously on write throw.
    send(message: JSONRPCMessage): Promise<void> {
        const res = this.res
        if (!res || res.writableEnded || res.destroyed) {
            return Promise.reject(new Error('Not connected'))
        }
        const payload = `event: message\ndata: ${JSON.stringify(message)}\n\n`
        let written: boolean
        try {
            written = res.write(payload)
        } catch (err: unknown) {
            void this.close()
            return Promise.reject(err instanceof Error ? err : new Error(String(err)))
        }
        if (written) {
            return Promise.resolve()
        }
        return new Promise<void>((resolve, reject) => {
            const cleanup = (): void => {
                if (typeof res.off === 'function') {
                    res.off('drain', onDrain)
                    res.off('close', onAbort)
                    res.off('error', onError)
                } else if (typeof res.removeListener === 'function') {
                    res.removeListener('drain', onDrain)
                    res.removeListener('close', onAbort)
                    res.removeListener('error', onError)
                }
            }
            const onDrain = (): void => {
                cleanup()
                resolve()
            }
            const onAbort = (): void => {
                cleanup()
                reject(new Error('SSE stream closed'))
            }
            const onError = (err: Error): void => {
                cleanup()
                reject(err)
            }
            if (typeof res.once === 'function') {
                res.once('drain', onDrain)
                res.once('close', onAbort)
                res.once('error', onError)
            } else {
                resolve()
            }
        })
    }

    /**
     * Handles the initial GET request to establish the SSE stream.
     * [SIDE-EFFECT] Sets `res.setTimeout(0)`, attaches dual req/res teardown listeners, and starts an `.unref()`'d keep-alive interval.
     */
    handleSseRequest(req: Request, res: Response): void {
        if (this.res !== null) {
            res.status(409).json({ error: { message: 'SSE stream already connected for this session' } })
            return
        }
        if (req.destroyed || res.writableEnded || res.destroyed) {
            void this.close()
            return
        }
        this.res = res
        if (typeof res.setTimeout === 'function') {
            res.setTimeout(0)
        }
        try {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
                'mcp-session-id': this.sessionId,
            })

            // Send the endpoint event immediately to inform the client where to POST messages
            const endpointUrl = `${this.messagesEndpoint}?sessionId=${this.sessionId}`
            res.write(`event: endpoint\ndata: ${endpointUrl}\n\n`)
        } catch (err) {
            void this.close()
            throw err
        }

        const onStreamAbort = (err?: Error): void => {
            if (err !== undefined) {
                this.onerror?.(err)
            }
            this.close().catch((closeErr: unknown) => {
                logger.error('Error closing Legacy SSE transport', { error: String(closeErr) })
            })
        }
        const onClose = (): void => {
            onStreamAbort()
        }
        const onError = (err: Error): void => {
            onStreamAbort(err)
        }
        if (typeof req.on === 'function') {
            req.on('close', onClose)
            req.on('error', onError)
        }
        if (typeof res.on === 'function') {
            res.on('close', onClose)
            res.on('error', onError)
        }
        this.detachStreamListeners = (): void => {
            req.off?.('close', onClose)
            req.off?.('error', onError)
            res.off?.('close', onClose)
            res.off?.('error', onError)
        }

        if (this.keepAliveMs > 0) {
            this.keepAliveTimer = setInterval(() => {
                const activeRes = this.res
                if (activeRes === null || activeRes.writableEnded || activeRes.destroyed) {
                    void this.close()
                    return
                }
                try {
                    activeRes.write(': keep-alive\n\n')
                } catch {
                    void this.close()
                }
            }, this.keepAliveMs)
            this.keepAliveTimer.unref()
        }
    }

    /**
     * Handles incoming POST requests containing JSON-RPC messages.
     */
    handlePostMessage(req: Request, res: Response): void {
        if (
            this.res === null ||
            this.res.writableEnded ||
            this.res.destroyed
        ) {
            res.status(410).json({ error: 'SSE stream closed' })
            return
        }

        const body: unknown = req.body
        if (
            !isJSONRPCRequest(body) &&
            !isJSONRPCNotification(body) &&
            !isJSONRPCResultResponse(body) &&
            !isJSONRPCErrorResponse(body)
        ) {
            res.status(400).json({ error: 'Invalid JSON body' })
            return
        }

        if (this.onmessage) {
            this.onmessage(body)
        }
        
        // Legacy POST /messages must respond with 202 Accepted
        res.status(202).end()
    }
}
