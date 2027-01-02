/**
 * Targeted regression tests for the full fresh security audit remediation wave.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { TokenValidator } from '../../src/auth/token-validator.js'
import {
    createDeleteHandler,
    createPostHandler,
    extractSessionId,
} from '../../src/transports/http/server/protocol-route-handlers.js'
import { LegacySSEServerTransport } from '../../src/transports/http/server/legacy-sse.js'
import { redactUrlPassword } from '../../src/audit/audit-arg-scrubber.js'
import { LatencyTracker } from '../../src/observability/latency-tracker.js'
import { isPrivateOrLoopbackAddress } from '../../src/utils/network-safety.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'
import { sanitizeIssueInput } from '../../src/utils/issue-logger.js'
import { stripAnsiAndControlChars } from '../../src/utils/sanitize-value-helpers.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { deepUnwrapResultProxies } from '../../src/codemode/worker/execution-rpc-bridge.js'
import { RunAutoPruneSchema } from '../../src/handlers/tools/admin/schemas/project-and-ops-schemas.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { resolveProjectContextWithRegistry } from '../../src/utils/workspace-resolver-pure.js'
import { sanitizeMermaidLabelText } from '../../src/handlers/tools/relationship-mermaid.js'

function createMockRes() {
    let statusCode = 200
    let body: unknown = undefined
    const headers: Record<string, string> = {}
    const res = {
        status(code: number) {
            statusCode = code
            return res
        },
        json(payload: unknown) {
            body = payload
            return res
        },
        setHeader(k: string, v: string) {
            headers[k.toLowerCase()] = v
            return res
        },
        end() {
            return res
        },
    } as unknown as Response
    return { res, getStatus: () => statusCode, getBody: () => body, getHeaders: () => headers }
}

describe('Security Audit Wave Regressions', () => {
    it('A1-L1: rejects unsafe JWT algorithms (none, HS256)', () => {
        for (const badAlg of ['none', 'HS256', 'HS512']) {
            expect(
                () =>
                    new TokenValidator({
                        issuer: 'https://auth.example.com',
                        audience: 'mj',
                        jwksUri: 'https://auth.example.com/jwks',
                        algorithms: [badAlg],
                    })
            ).toThrow(/Unsupported or unsafe JWT algorithm/)
        }
    })

    it('A2-M1/M2/L1: normalizes case-variant routes, blocks sessionless POST /sse, and guards DELETE /mcp', () => {
        const req = {
            path: '/MCP',
            headers: {},
            query: { sessionId: 'legacy-sid' },
        } as unknown as Request
        expect(extractSessionId(req)).toBeUndefined()

        const state = {
            config: { stateless: false },
            sseTransports: new Map<string, LegacySSEServerTransport>(),
        } as unknown as Parameters<typeof createPostHandler>[0]
        const postHandler = createPostHandler(
            state,
            vi.fn(),
            () => true,
            vi.fn(async () => undefined) as never
        )
        const postRes = createMockRes()
        postHandler(
            { path: '/SSE', headers: { accept: 'application/json' }, query: {} } as unknown as Request,
            postRes.res,
            vi.fn()
        )
        expect(postRes.getStatus()).toBe(405)
        expect(postRes.getHeaders()['allow']).toBe('GET')

        const legacy = Object.create(LegacySSEServerTransport.prototype) as LegacySSEServerTransport
        state.sseTransports.set('legacy-1', legacy)
        const delHandler = createDeleteHandler(state, () => true)
        const delRes = createMockRes()
        delHandler(
            { path: '/MCP', headers: { 'mcp-session-id': 'legacy-1' }, query: {} } as unknown as Request,
            delRes.res
        )
        expect(delRes.getStatus()).toBe(400)
    })

    it('A3-L2/L4: clones URLs in redactUrlPassword and caps LatencyTracker keys', () => {
        const url = new URL('https://alice:secret@example.com/path')
        const redacted = redactUrlPassword(url)
        expect(redacted).toContain('REDACTED')
        expect(url.password).toBe('secret')

        const tracker = new LatencyTracker(10, 2)
        tracker.record('t1', 1)
        tracker.record('t2', 2)
        tracker.record('t3', 3)
        const summary = tracker.getLatencySummary()
        expect(summary.find((s) => s.toolName === 't3')).toBeUndefined()
        expect(summary.find((s) => s.toolName === 'other')?.count).toBe(1)
    })

    it('A4-M1: rejects non-canonical/octal IPv4 forms and RFC 6890 doc blocks', () => {
        for (const ip of ['0177.0.0.1', '012.0.0.1', '127.1', '0x7f000001', '2130706433', '::0177.0.0.1', '192.0.2.1', '198.51.100.5', '203.0.113.9', '192.0.0.1']) {
            expect(isPrivateOrLoopbackAddress(ip), ip).toBe(true)
        }
        expect(isPrivateOrLoopbackAddress('93.184.216.34')).toBe(false)
    })

    it('A4-M3/M4/L4: redacts expanded CLI flags, rejects trailing-space registry paths, and strips 8-bit C1 OSC', () => {
        const scrubbed = sanitizeIssueInput(['--cookie', 'session=supersecret', '--credential', 'tok'])
        expect(scrubbed).toEqual(['--cookie', '[REDACTED]', '--credential', '[REDACTED]'])

        expect(() => resolveRegistryConfigPath('/tmp/config.json ')).toThrow(/Unsafe config path/)
        expect(() => resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: 'C:rel.json' })).toThrow(/Unsafe MEMORY_JOURNAL_CONFIG/)

        expect(stripAnsiAndControlChars('a\x9d0;hidden\x9cb', { preserveNewlines: false })).toBe('ab')
    })

    it('B1-L1 & B2-L2: checks expanded JSON string bytes and avoids double Error cause traversal', () => {
        expect(checkSerializedByteLimit('\0'.repeat(10), 20, 'too big')).toBe('too big')

        let causeReads = 0
        const err = new Error('boom')
        Object.defineProperty(err, 'cause', {
            enumerable: true,
            configurable: true,
            get() {
                causeReads += 1
                return 'inner'
            },
        })
        deepUnwrapResultProxies(err, new WeakMap(), 0, { count: 0, stringChars: 0 })
        expect(causeReads).toBe(1)
    })

    it('C2-M1, C4-L1/L2 & D2-L1: bounds prune days, fails closed on NaN maxElements, sanitizes workspace_id errors, and strips Mermaid semicolons', () => {
        expect(RunAutoPruneSchema.safeParse({ prune_older_than_days: 1e9 }).success).toBe(false)
        expect(RunAutoPruneSchema.safeParse({ prune_older_than_days: 30 }).success).toBe(true)

        expect(exceedsMaxToolInputElements({ a: 1 }, Number.NaN)).toBe(false)
        expect(exceedsMaxToolInputElements(Array.from({ length: 25_001 }, () => 1), Number.NaN)).toBe(true)
        expect(exceedsMaxToolInputElements({ a: 1 }, Infinity)).toBe(false)

        expect(() => resolveProjectContextWithRegistry({ workspace_id: 'bad\x1b[31m\nid' })).toThrow(
            /Invalid workspace_id 'bad\[31mid'\./
        )

        expect(sanitizeMermaidLabelText('foo;bar')).toBe('foo bar')
    })
})
