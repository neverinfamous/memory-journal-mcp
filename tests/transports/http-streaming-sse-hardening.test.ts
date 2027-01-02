import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import * as http from 'node:http'
import {
    McpServer,
    WebStandardStreamableHTTPServerTransport,
    type JSONRPCMessage,
} from '@modelcontextprotocol/server'
import type { Request, Response } from 'express'
import {
    BoundedInMemoryEventStore,
    STANDALONE_SSE_STREAM_ID,
} from '../../src/transports/http/server/event-store.js'
import { LegacySSEServerTransport } from '../../src/transports/http/server/legacy-sse.js'
import {
    createPostHandler,
    createStatefulGetHandler,
    createStatelessHandlerWithLifecycle,
    extractSessionId,
    type McpRouteState,
} from '../../src/transports/http/server/protocol-route-handlers.js'
import { setCorsHeaders } from '../../src/transports/http/security.js'

function createJsonRpcNotification(method: string): JSONRPCMessage {
    return {
        jsonrpc: '2.0',
        method,
        params: {},
    }
}

class MockSseResponse extends EventEmitter {
    public writableEnded = false
    public destroyed = false
    public statusCode = 200
    public writtenChunks: string[] = []
    public nextWriteResult = true
    public throwOnWrite = false
    public writeHead = vi.fn()
    public setTimeout = vi.fn()
    public status = vi.fn((code: number) => {
        this.statusCode = code
        return this
    })
    public json = vi.fn()

    write(chunk: string): boolean {
        if (this.throwOnWrite) {
            throw new Error('socket write failure')
        }
        this.writtenChunks.push(chunk)
        return this.nextWriteResult
    }

    end(): this {
        this.writableEnded = true
        return this
    }
}

function createMockExpressRes() {
    const res = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader: vi.fn((k: string, v: string) => {
            res.headers[k] = v
        }),
        setTimeout: vi.fn(),
        status: vi.fn((code: number) => {
            res.statusCode = code
            return res
        }),
        json: vi.fn().mockReturnThis(),
        end: vi.fn().mockReturnThis(),
    }
    return res
}

describe('HTTP / Streaming / SSE Hardening', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    describe('BoundedInMemoryEventStore', () => {
        it('evicts oldest events at maxEvents cap and skips empty priming objects on replay', async () => {
            const store = new BoundedInMemoryEventStore('sess-1', 3)
            const e1 = await store.storeEvent('stream-a', {} as JSONRPCMessage)
            const e2 = await store.storeEvent('stream-a', createJsonRpcNotification('n/1'))
            const e3 = await store.storeEvent('stream-b', createJsonRpcNotification('n/other'))

            const replayed: { id: string; msg: JSONRPCMessage }[] = []
            const streamId = await store.replayEventsAfter(e1, {
                send: async (id, msg) => {
                    replayed.push({ id, msg })
                },
            })

            expect(streamId).toBe('stream-a')
            expect(replayed).toHaveLength(1)
            expect(replayed[0]?.id).toBe(e2)

            // Adding a 4th event evicts e1 while retaining e2/e3
            const e4 = await store.storeEvent('stream-a', createJsonRpcNotification('n/2'))
            expect(e4).not.toBe(e3)
            const retained: string[] = []
            await store.replayEventsAfter(e2, {
                send: async (id) => {
                    retained.push(id)
                },
            })
            expect(retained).toEqual([e4])

            // Evicted or unknown ID falls back gracefully to standalone SSE stream
            const fallbackStream = await store.replayEventsAfter(e1, {
                send: async () => undefined,
            })
            expect(fallbackStream).toBe(STANDALONE_SSE_STREAM_ID)

            store.clear()
            const afterClear = await store.replayEventsAfter(e2, {
                send: async () => undefined,
            })
            expect(afterClear).toBe(STANDALONE_SSE_STREAM_ID)
        })

        it('tracks SDK 2.6.0 UUID-prefixed standalone GET stream ID across FIFO evictions and resets on clear()', async () => {
            const store = new BoundedInMemoryEventStore('sess-uuid', 2)
            const standaloneUuid = '11111111-2222-4333-8444-000000000000'
            const postUuid = '11111111-2222-4333-8444-abcdef012345'

            const eGet = await store.storeEvent(standaloneUuid, {} as JSONRPCMessage)
            // Two POST-stream events evict eGet from the 2-event ring buffer
            await store.storeEvent(postUuid, createJsonRpcNotification('n/post-1'))
            await store.storeEvent(postUuid, createJsonRpcNotification('n/post-2'))

            // Evicted and unknown IDs still return the session's tracked standalone UUID
            const evictedFallback = await store.replayEventsAfter(eGet, {
                send: async () => undefined,
            })
            expect(evictedFallback).toBe(standaloneUuid)

            const unknownFallback = await store.replayEventsAfter('unknown-event-id', {
                send: async () => undefined,
            })
            expect(unknownFallback).toBe(standaloneUuid)

            // clear() resets standaloneStreamId to undefined so replay falls back to STANDALONE_SSE_STREAM_ID
            store.clear()
            const afterClear = await store.replayEventsAfter('unknown-event-id', {
                send: async () => undefined,
            })
            expect(afterClear).toBe(STANDALONE_SSE_STREAM_ID)
        })

        it('resumes cleanly through WebStandardStreamableHTTPServerTransport (known, evicted, and pre-GET unknown Last-Event-ID)', async () => {
            const readNextSseChunk = async (
                reader: ReadableStreamDefaultReader<Uint8Array>,
                decoder: TextDecoder,
                predicate: (accumulated: string) => boolean
            ): Promise<string> => {
                let text = ''
                const pump = async (): Promise<string> => {
                    const { value, done } = await reader.read()
                    if (done) return text
                    text += decoder.decode(value, { stream: true })
                    if (predicate(text)) return text
                    return pump()
                }
                return pump()
            }

            const initSession = async (
                sessionId: string,
                maxEvents: number
            ): Promise<{
                transport: WebStandardStreamableHTTPServerTransport
                store: BoundedInMemoryEventStore
            }> => {
                const store = new BoundedInMemoryEventStore(sessionId, maxEvents)
                const transport = new WebStandardStreamableHTTPServerTransport({
                    sessionIdGenerator: () => sessionId,
                    eventStore: store,
                })
                await transport.start()
                let initRes: globalThis.Response | undefined
                try {
                    initRes = await transport.handleRequest(
                        new Request('http://localhost/mcp', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                Accept: 'application/json, text/event-stream',
                            },
                            body: JSON.stringify({
                                jsonrpc: '2.0',
                                id: 1,
                                method: 'initialize',
                                params: {
                                    protocolVersion: '2025-11-25',
                                    capabilities: {},
                                    clientInfo: { name: 'sse-resume-test', version: '1.0.0' },
                                },
                            }),
                        })
                    )
                    expect(initRes.status).toBe(200)
                } catch (err) {
                    await transport.close().catch(() => undefined)
                    throw err
                } finally {
                    await initRes?.body?.cancel().catch(() => undefined)
                }
                return { transport, store }
            }

            const decoder = new TextDecoder()

            // 1. Unknown Last-Event-ID before any prior GET stream -> 200 text/event-stream
            const preGet = await initSession('sess-pre-get', 4)
            let preGetReader: ReadableStreamDefaultReader<Uint8Array> | undefined
            try {
                const res = await preGet.transport.handleRequest(
                    new Request('http://localhost/mcp', {
                        method: 'GET',
                        headers: {
                            'mcp-session-id': 'sess-pre-get',
                            'Last-Event-ID': 'never-seen-id',
                            Accept: 'text/event-stream',
                        },
                    })
                )
                expect(res.status).toBe(200)
                expect(res.headers.get('content-type')).toContain('text/event-stream')
                preGetReader = res.body?.getReader()
            } finally {
                await preGetReader?.cancel()
                await preGet.transport.close()
            }

            // 2. Known + FIFO-evicted Last-Event-ID through real SDK sessionEventStore wrapper
            const live = await initSession('sess-live-resume', 2)
            let getReader: ReadableStreamDefaultReader<Uint8Array> | undefined
            let replayReader: ReadableStreamDefaultReader<Uint8Array> | undefined
            let evictedReader: ReadableStreamDefaultReader<Uint8Array> | undefined
            try {
                const getRes = await live.transport.handleRequest(
                    new Request('http://localhost/mcp', {
                        method: 'GET',
                        headers: {
                            'mcp-session-id': 'sess-live-resume',
                            Accept: 'text/event-stream',
                        },
                    })
                )
                expect(getRes.status).toBe(200)
                getReader = getRes.body?.getReader()
                if (!getReader) throw new Error('Expected standalone GET stream body')

                // Emit an initial standalone notification so SDK 2.6.0 assigns and sends an event ID
                await live.transport.send(createJsonRpcNotification('notifications/initial'))
                const initialChunk = await readNextSseChunk(getReader, decoder, (t) =>
                    /^id: /m.test(t)
                )
                const idMatch = /^id: ([^\r\n]+)/m.exec(initialChunk)
                const initialEventId = idMatch?.[1]
                if (!initialEventId) throw new Error('Expected initial SSE event ID')

                // Disconnect GET stream, then emit a server notification while disconnected
                await getReader.cancel()
                getReader = undefined
                await live.transport.send(createJsonRpcNotification('notifications/missed'))

                // Reconnect with known initial Last-Event-ID -> replays missed notification
                const replayRes = await live.transport.handleRequest(
                    new Request('http://localhost/mcp', {
                        method: 'GET',
                        headers: {
                            'mcp-session-id': 'sess-live-resume',
                            'Last-Event-ID': initialEventId,
                            Accept: 'text/event-stream',
                        },
                    })
                )
                expect(replayRes.status).toBe(200)
                replayReader = replayRes.body?.getReader()
                if (!replayReader) throw new Error('Expected replay stream body')
                const replayedChunk = await readNextSseChunk(replayReader, decoder, (t) =>
                    t.includes('notifications/missed')
                )
                expect(replayedChunk).toContain('notifications/missed')

                // Disconnect and evict initialEventId past maxEvents=2
                await replayReader.cancel()
                replayReader = undefined
                await live.transport.send(createJsonRpcNotification('notifications/evict-1'))
                await live.transport.send(createJsonRpcNotification('notifications/evict-2'))

                // Reconnect with now-evicted initialEventId -> 200 (not 400) and receives live notification
                const evictedRes = await live.transport.handleRequest(
                    new Request('http://localhost/mcp', {
                        method: 'GET',
                        headers: {
                            'mcp-session-id': 'sess-live-resume',
                            'Last-Event-ID': initialEventId,
                            Accept: 'text/event-stream',
                        },
                    })
                )
                expect(evictedRes.status).toBe(200)
                expect(evictedRes.headers.get('content-type')).toContain('text/event-stream')
                evictedReader = evictedRes.body?.getReader()
                if (!evictedReader) throw new Error('Expected evicted-resume stream body')

                await live.transport.send(createJsonRpcNotification('notifications/after-evict'))
                const afterEvictChunk = await readNextSseChunk(evictedReader, decoder, (t) =>
                    t.includes('notifications/after-evict')
                )
                expect(afterEvictChunk).toContain('notifications/after-evict')
            } finally {
                await Promise.allSettled([
                    getReader?.cancel(),
                    replayReader?.cancel(),
                    evictedReader?.cancel(),
                ])
                await live.transport.close()
            }
        })
    })

    describe('LegacySSEServerTransport', () => {
        it('emits keep-alive heartbeats and clears interval on close()', async () => {
            vi.useFakeTimers()
            const req = new EventEmitter() as unknown as Request
            const res = new MockSseResponse()
            const transport = new LegacySSEServerTransport('/messages', 'legacy-1', 500)

            transport.handleSseRequest(req, res as unknown as Response)
            expect(res.writtenChunks[0]).toContain('event: endpoint')

            await vi.advanceTimersByTimeAsync(1_100)
            const keepAlives = res.writtenChunks.filter((c) => c === ': keep-alive\n\n')
            expect(keepAlives.length).toBeGreaterThanOrEqual(2)

            await transport.close()
            const countAfterClose = res.writtenChunks.length
            await vi.advanceTimersByTimeAsync(1_000)
            expect(res.writtenChunks.length).toBe(countAfterClose)
        })

        it('waits for drain on backpressure and rejects if stream closes mid-wait', async () => {
            const req = new EventEmitter() as unknown as Request
            const res = new MockSseResponse()
            const transport = new LegacySSEServerTransport('/messages', 'legacy-bp', 0)

            transport.handleSseRequest(req, res as unknown as Response)
            res.nextWriteResult = false

            let resolved = false
            const sendPromise = transport
                .send(createJsonRpcNotification('notifications/progress'))
                .then(() => {
                    resolved = true
                })

            await Promise.resolve()
            expect(resolved).toBe(false)

            res.emit('drain')
            await sendPromise
            expect(resolved).toBe(true)

            // Rejects on close during backpressure
            const abortPromise = transport.send(createJsonRpcNotification('notifications/progress'))
            res.emit('close')
            await expect(abortPromise).rejects.toThrow('SSE stream closed')

            // Sync write error on an active stream closes transport and rejects
            const req2 = new EventEmitter() as unknown as Request
            const res2 = new MockSseResponse()
            const transport2 = new LegacySSEServerTransport('/messages', 'legacy-err', 0)
            transport2.handleSseRequest(req2, res2 as unknown as Response)
            res2.throwOnWrite = true
            await expect(
                transport2.send(createJsonRpcNotification('notifications/progress'))
            ).rejects.toThrow('socket write failure')
            await expect(
                transport2.send(createJsonRpcNotification('notifications/progress'))
            ).rejects.toThrow('Not connected')
        })
    })

    describe('Protocol Routing & Cross-Protocol Boundaries', () => {
        it('ignores ?sessionId= query parameter on /mcp while allowing it on /messages', () => {
            expect(
                extractSessionId({
                    path: '/mcp',
                    query: { sessionId: 'query-sid' },
                    headers: {},
                } as unknown as Request)
            ).toBeUndefined()

            expect(
                extractSessionId({
                    path: '/mcp',
                    query: { sessionId: 'query-sid' },
                    headers: { 'mcp-session-id': 'header-sid' },
                } as unknown as Request)
            ).toBe('header-sid')

            expect(
                extractSessionId({
                    path: '/messages',
                    query: { sessionId: 'legacy-sid' },
                    headers: {},
                } as unknown as Request)
            ).toBe('legacy-sid')
        })

        it('rejects cross-protocol session reuse between /mcp and /messages', () => {
            const legacyTransport = new LegacySSEServerTransport('/messages', 'legacy-sid', 0)
            const streamableTransport = {} as McpRouteState['sseTransports'] extends Map<
                string,
                infer V
            >
                ? V
                : never

            const state: McpRouteState = {
                config: { port: 0, host: '127.0.0.1', stateless: false },
                serverFactory: () => new McpServer({ name: 'test', version: '1.0.0' }),
                activeServers: new Set(),
                sseTransports: new Map([
                    ['legacy-sid', legacyTransport],
                    ['stream-sid', streamableTransport],
                ]),
                sessionOwners: new Map(),
                sessionLastActivity: new Map(),
            }

            const getHandler = createStatefulGetHandler(state, vi.fn(), () => true)
            const postHandler = createPostHandler(
                state,
                vi.fn(),
                () => true,
                vi.fn().mockResolvedValue(undefined) as never
            )

            // GET /mcp with Legacy SSE session -> 400
            const resGetMcp = createMockExpressRes()
            getHandler(
                { path: '/mcp', query: {}, headers: { 'mcp-session-id': 'legacy-sid' } } as unknown as Request,
                resGetMcp as unknown as Response,
                vi.fn()
            )
            expect(resGetMcp.statusCode).toBe(400)
            expect(resGetMcp.json).toHaveBeenCalledWith({
                error: { message: 'Session belongs to a different transport protocol' },
            })

            // POST /mcp with Legacy SSE session -> 400
            const resPostMcp = createMockExpressRes()
            postHandler(
                {
                    path: '/mcp',
                    query: {},
                    headers: { 'mcp-session-id': 'legacy-sid' },
                    body: {},
                } as unknown as Request,
                resPostMcp as unknown as Response,
                vi.fn()
            )
            expect(resPostMcp.statusCode).toBe(400)

            // POST /messages with Streamable HTTP session -> 400
            const resPostMessages = createMockExpressRes()
            postHandler(
                {
                    path: '/messages',
                    query: { sessionId: 'stream-sid' },
                    headers: {},
                    body: {},
                } as unknown as Request,
                resPostMessages as unknown as Response,
                vi.fn()
            )
            expect(resPostMessages.statusCode).toBe(400)
        })

        it('routes 2026-07-28 POST /mcp with text/event-stream Accept to statelessMcpHandler even in stateful mode', () => {
            const createSessionAndHandle = vi.fn()
            const statelessMcpHandler = vi.fn().mockResolvedValue(undefined)
            const state: McpRouteState = {
                config: { port: 0, host: '127.0.0.1', stateless: false },
                serverFactory: () => new McpServer({ name: 'test', version: '1.0.0' }),
                activeServers: new Set(),
                sseTransports: new Map(),
                sessionOwners: new Map(),
                sessionLastActivity: new Map(),
            }

            const postHandler = createPostHandler(
                state,
                createSessionAndHandle,
                () => true,
                statelessMcpHandler as never
            )

            const res = createMockExpressRes()
            postHandler(
                {
                    path: '/mcp',
                    method: 'POST',
                    query: {},
                    headers: {
                        accept: 'application/json, text/event-stream',
                        'mcp-protocol-version': '2026-07-28',
                        'mcp-method': 'tools/list',
                    },
                    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
                } as unknown as Request,
                res as unknown as Response,
                vi.fn()
            )

            expect(createSessionAndHandle).not.toHaveBeenCalled()
            expect(statelessMcpHandler).toHaveBeenCalledTimes(1)
            expect(res.setTimeout).toHaveBeenCalledWith(0)
        })

        it('createStatelessHandlerWithLifecycle serves legacy 2025-03-26 initialize in stateless mode and closes cleanly', async () => {
            const state: McpRouteState = {
                config: { port: 0, host: '127.0.0.1', stateless: true },
                serverFactory: () => {
                    const srv = new McpServer({ name: 'test-dual-era', version: '1.0.0' })
                    srv.registerTool('ping_test', { description: 'ping' }, async () => ({
                        content: [{ type: 'text', text: 'pong' }],
                    }))
                    return srv
                },
                activeServers: new Set(),
                sseTransports: new Map(),
                sessionOwners: new Map(),
                sessionLastActivity: new Map(),
            }

            const { handler, close } = createStatelessHandlerWithLifecycle(state)
            const httpServer = http.createServer((req, res) => {
                void handler(req, res)
            })
            await new Promise<void>((resolve) => {
                httpServer.listen(0, '127.0.0.1', () => resolve())
            })
            const addr = httpServer.address()
            const port = typeof addr === 'object' && addr !== null ? addr.port : 0

            let response: globalThis.Response | undefined
            try {
                response = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json, text/event-stream',
                        'mcp-protocol-version': '2025-03-26',
                    },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'initialize',
                        params: {
                            protocolVersion: '2025-03-26',
                            capabilities: {},
                            clientInfo: { name: 'legacy-stateless-test', version: '1.0.0' },
                        },
                    }),
                })
                expect(response.status).toBe(200)
            } finally {
                await response?.body?.cancel().catch(() => undefined)
                try {
                    await close()
                } finally {
                    await new Promise<void>((resolve, reject) => {
                        httpServer.close((err) => (err ? reject(err) : resolve()))
                    })
                }
            }
        })
    })

    describe('CORS Headers', () => {
        it('includes mcp-method, mcp-name in Allow-Headers and mcp-protocol-version, Retry-After in Expose-Headers', () => {
            const res = createMockExpressRes()
            setCorsHeaders(
                { headers: {} } as unknown as Request,
                res as unknown as Response,
                { port: 3000, host: '127.0.0.1', stateless: false }
            )
            expect(res.headers['Access-Control-Allow-Headers']).toContain('mcp-method')
            expect(res.headers['Access-Control-Allow-Headers']).toContain('mcp-name')
            expect(res.headers['Access-Control-Expose-Headers']).toContain('mcp-protocol-version')
            expect(res.headers['Access-Control-Expose-Headers']).toContain('Retry-After')
        })
    })
})
