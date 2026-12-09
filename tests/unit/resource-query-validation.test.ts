import { describe, it, expect, vi } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { getResources, readResource } from '../../src/handlers/resources/index.js'
import { parsePinSessionOption } from '../../src/handlers/resources/shared.js'
import { getAuditResourceDef } from '../../src/audit/audit-resource.js'
import { buildGraphNeighborhoodMarkdown } from '../../src/handlers/resources/graph-neighborhood.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

describe('Resource Query Allowlist & Icon Parity', () => {
    it('rejects unknown and duplicate query parameters on briefing, agent-context, graph, audit, and repo-map', async () => {
        // 1. briefing
        expect(() => parsePinSessionOption('memory://briefing/repo?pin_sesison=false')).toThrow(
            ProtocolError
        )
        expect(() =>
            parsePinSessionOption('memory://briefing/repo?pin_session=true&pin_session=false')
        ).toThrow(ProtocolError)

        const mockDb = {
            getEntriesBySession: vi.fn().mockReturnValue([]),
            getRecentNeighborhood: vi.fn().mockReturnValue({
                nodes: [],
                edges: [],
                unlinkedIds: [],
                recentEntries: 0,
            }),
        } as never
        const runtime = new ServerRuntime()
        const mockCtx = { db: mockDb, runtime } as never

        // 2. agent-context
        await expect(
            readResource(
                'memory://agent-context/default?pinSession=false',
                mockDb,
                undefined,
                null,
                null,
                undefined,
                undefined,
                runtime
            )
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )
        await expect(
            readResource(
                'memory://agent-context/default?session_id=a&session_id=b',
                mockDb,
                undefined,
                null,
                null,
                undefined,
                undefined,
                runtime
            )
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )

        // 3. graph
        expect(() =>
            buildGraphNeighborhoodMarkdown('memory://graph?foo=1', mockCtx, undefined)
        ).toThrow(ProtocolError)
        expect(() =>
            buildGraphNeighborhoodMarkdown('memory://graph?days=0', mockCtx, undefined)
        ).toThrow(ProtocolError)
        expect(() =>
            buildGraphNeighborhoodMarkdown('memory://graph?days=7&days=14', mockCtx, undefined)
        ).toThrow(ProtocolError)

        // 4. audit
        const mockAuditLogger = {
            recent: vi.fn().mockResolvedValue([]),
            search: vi.fn().mockResolvedValue([]),
        } as never
        const auditDef = getAuditResourceDef(() => mockAuditLogger)
        await expect(
            auditDef.handler('memory://audit?workspace_id=a&workspace_id=b', mockCtx)
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )
        await expect(
            auditDef.handler('memory://audit?limit=50', mockCtx)
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )

        // 5. repo-map
        await expect(
            readResource(
                'memory://repo-map?unknown_param=1',
                mockDb,
                undefined,
                null,
                null,
                undefined,
                undefined,
                runtime
            )
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )
    })

    it('attaches non-empty icons to all 61 registered resources (including audit)', () => {
        const defs = [...getResources(), getAuditResourceDef(() => null)]
        expect(defs.length).toBeGreaterThanOrEqual(61)
        for (const def of defs) {
            expect(
                Array.isArray(def.icons) && def.icons.length > 0,
                `Missing icons on ${def.uri}`
            ).toBe(true)
        }
    })
})
