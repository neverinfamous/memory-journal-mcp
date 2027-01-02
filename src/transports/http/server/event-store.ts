/**
 * memory-journal-mcp — Bounded In-Memory SSE Event Store
 *
 * Implements the MCP SDK `EventStore` interface per stateful session with a
 * strict FIFO event cap to prevent unbounded memory growth.
 */

import type { EventId, EventStore, JSONRPCMessage, StreamId } from '@modelcontextprotocol/server'
import { isRecord } from '../../../utils/type-guards.js'

/** Stream ID used by the SDK's Streamable HTTP transport for standalone GET SSE streams. */
export const STANDALONE_SSE_STREAM_ID = '_GET_stream'

/** Default maximum number of SSE events retained per stateful session. */
export const DEFAULT_MAX_EVENTS_PER_SESSION = 512

/**
 * Anchored 36-char pattern matching `@modelcontextprotocol/server@2.6.0`
 * `sessionEventStore` standalone GET stream IDs (`<sha256-uuid-prefix>-000000000000`).
 */
const STORED_STANDALONE_STREAM_ID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-000000000000$/

function isStandaloneStreamId(streamId: StreamId): boolean {
    return (
        streamId === STANDALONE_SSE_STREAM_ID ||
        (streamId.length === 36 && STORED_STANDALONE_STREAM_ID_RE.test(streamId))
    )
}

interface StoredEvent {
    streamId: StreamId
    message: JSONRPCMessage
}

/**
 * Per-session bounded in-memory `EventStore` for Streamable HTTP SSE resumability.
 *
 * [INVARIANT] Intentionally omits `getStreamIdForEventId` and records the
 * SDK-assigned standalone GET stream ID (surviving FIFO evictions of `events`)
 * so unknown or evicted `Last-Event-ID` resumptions return the exact stored
 * standalone stream ID on the SDK `2.6.0+` primary non-detached path, falling
 * back to `STANDALONE_SSE_STREAM_ID` (`'_GET_stream'`) only before any
 * standalone GET event has been stored, after `clear()`, or if a future SDK
 * changes the standalone suffix.
 */
export class BoundedInMemoryEventStore implements EventStore {
    private readonly events = new Map<EventId, StoredEvent>()
    private readonly maxEvents: number
    private readonly sessionPrefix: string
    private standaloneStreamId: StreamId | undefined
    private seq = 0

    constructor(sessionId: string, maxEvents = DEFAULT_MAX_EVENTS_PER_SESSION) {
        this.sessionPrefix = sessionId
        this.maxEvents = Number.isSafeInteger(maxEvents) && maxEvents > 0 ? maxEvents : DEFAULT_MAX_EVENTS_PER_SESSION
    }

    storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId> {
        if (isStandaloneStreamId(streamId)) {
            this.standaloneStreamId = streamId
        }
        if (this.events.size >= this.maxEvents) {
            const oldestKey = this.events.keys().next().value
            if (oldestKey !== undefined) {
                this.events.delete(oldestKey)
            }
        }
        const eventId = `${this.sessionPrefix}:${String(++this.seq)}`
        this.events.set(eventId, { streamId, message })
        return Promise.resolve(eventId)
    }

    async replayEventsAfter(
        lastEventId: EventId,
        { send }: { send: (eventId: EventId, message: JSONRPCMessage) => Promise<void> }
    ): Promise<StreamId> {
        const anchor = this.events.get(lastEventId)
        if (anchor === undefined) {
            return this.standaloneStreamId ?? STANDALONE_SSE_STREAM_ID
        }

        const targetStreamId = anchor.streamId
        // [INVARIANT] Snapshot matching entries synchronously before awaiting `send`
        // so concurrent `storeEvent` evictions cannot mutate the Map mid-iteration.
        const toReplay: [EventId, JSONRPCMessage][] = []
        let foundAnchor = false

        for (const [id, entry] of this.events.entries()) {
            if (!foundAnchor) {
                if (id === lastEventId) {
                    foundAnchor = true
                }
                continue
            }
            if (entry.streamId !== targetStreamId) continue
            // Skip empty `{}` priming payloads stored by the SDK for resumption headers.
            if (!isRecord(entry.message) || !('jsonrpc' in entry.message)) continue
            toReplay.push([id, entry.message])
        }

        await toReplay.reduce<Promise<void>>(
            (chain, [id, msg]) => chain.then(() => send(id, msg)),
            Promise.resolve()
        )

        return targetStreamId
    }

    clear(): void {
        this.events.clear()
        this.standaloneStreamId = undefined
    }
}
