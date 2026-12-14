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

interface StoredEvent {
    streamId: StreamId
    message: JSONRPCMessage
}

/**
 * Per-session bounded in-memory `EventStore` for Streamable HTTP SSE resumability.
 *
 * [INVARIANT] Intentionally omits `getStreamIdForEventId` so unknown or evicted
 * `Last-Event-ID` values fall back to `replayEventsAfter` returning
 * `STANDALONE_SSE_STREAM_ID`, allowing graceful standalone SSE reattachment.
 */
export class BoundedInMemoryEventStore implements EventStore {
    private readonly events = new Map<EventId, StoredEvent>()
    private readonly maxEvents: number
    private readonly sessionPrefix: string
    private seq = 0

    constructor(sessionId: string, maxEvents = DEFAULT_MAX_EVENTS_PER_SESSION) {
        this.sessionPrefix = sessionId
        this.maxEvents = Number.isSafeInteger(maxEvents) && maxEvents > 0 ? maxEvents : DEFAULT_MAX_EVENTS_PER_SESSION
    }

    async storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId> {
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
            return STANDALONE_SSE_STREAM_ID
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
    }
}
