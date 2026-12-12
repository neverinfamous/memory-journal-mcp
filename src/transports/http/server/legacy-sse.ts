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
    public sessionId: string
    public onclose?: (() => void) | undefined
    public onerror?: ((error: Error) => void) | undefined
    public onmessage?: Transport['onmessage'] | undefined

    constructor(private messagesEndpoint: string, sessionId?: string) {
        this.sessionId = sessionId ?? randomUUID()
    }

    async start(): Promise<void> {
        // No-op for Legacy SSE.
        // The transport is "started" implicitly when connected.
    }

    close(): Promise<void> {
        const res = this.res
        const detach = this.detachStreamListeners
        const onclose = this.onclose
        this.res = null
        this.detachStreamListeners = undefined
        this.onerror = undefined
        this.onclose = undefined
        detach?.()
        try {
            if (res && !res.writableEnded && !res.destroyed) {
                res.end()
            }
        } finally {
            onclose?.()
        }
        return Promise.resolve()
    }

    send(message: JSONRPCMessage): Promise<void> {
        if (!this.res || this.res.writableEnded || this.res.destroyed) {
            return Promise.reject(new Error('Not connected'))
        }
        // Send JSON-RPC message as SSE data
        this.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)
        return Promise.resolve()
    }

    /**
     * Handles the initial GET request to establish the SSE stream.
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
