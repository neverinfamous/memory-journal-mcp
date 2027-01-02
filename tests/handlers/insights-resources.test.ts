import { describe, it, expect, vi } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import {
    digestInsightsResource,
    teamCollaborationResource,
} from '../../src/handlers/resources/insights.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('Insights Resources', () => {
    describe('memory://insights/digest', () => {
        it('should compute live digest when db.computeDigest returns a snapshot', () => {
            const context = {
                db: {
                    computeDigest: vi.fn().mockReturnValue({ computed: true }),
                } as any,
            } as unknown as ResourceContext
            const result = digestInsightsResource.handler(
                'memory://insights/digest',
                context
            ) as any
            expect(result.data.success).toBe(true)
            expect((result.data as any).snapshot).toEqual({ computed: true })
            expect((result.data as any).source).toBe('computed')
        })

        it('should return persisted db digest when computeDigest is unavailable and DB snapshot exists', () => {
            const context = {
                db: {
                    getLatestAnalyticsSnapshot: vi.fn().mockReturnValue({
                        data: { db_snapshot: true },
                        createdAt: '2026-04-11T12:00:00Z',
                    }),
                } as any,
            } as unknown as ResourceContext
            const result = digestInsightsResource.handler(
                'memory://insights/digest',
                context
            ) as any
            expect(result.data.success).toBe(true)
            expect((result.data as any).snapshot).toEqual({ db_snapshot: true })
            expect((result.data as any).source).toBe('persisted')
            expect(result.annotations?.lastModified).toBe('2026-04-11T12:00:00Z')
        })

        it('should throw if neither live compute nor persisted snapshot has a digest', async () => {
            const context = {
                db: {
                    getLatestAnalyticsSnapshot: vi.fn().mockReturnValue(null),
                } as any,
            } as unknown as ResourceContext
            expect(() => digestInsightsResource.handler(
                'memory://insights/digest',
                context
            )).toThrow('No digest available')
        })
    })

    describe('memory://insights/team-collaboration', () => {
        it('should return not configured if no teamDb', async () => {
            const context = {} as unknown as ResourceContext
            let caught: unknown
            try {
                teamCollaborationResource.handler('memory://insights/team-collaboration', context)
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.message).toContain('Team database not configured')
            expect(caught.code).toBe(ProtocolErrorCode.ResourceNotFound)
        })

        it('should return matrix if teamDb provides it', () => {
            // Mocking the queryRow / queryRows indirectly via teamDb interface
            // The computeTeamCollaborationMatrix uses execQuery, which calls `teamDb.getRawDb()`
            const teamDb = {
                getTeamCollaborationMatrix: vi.fn().mockReturnValue({
                    authorActivity: [{ author: 'Alice', period: '2026-04', entry_count: 5 }],
                    crossAuthorLinks: [{ from_author: 'Alice', to_author: 'Bob', link_count: 2 }],
                    impactFactor: [{ author: 'Bob', inbound_links: 2 }],
                    globalTotals: [{ total_authors: 2, total_entries: 10 }],
                }),
            }
            const context = { teamDb: teamDb as any } as unknown as ResourceContext
            const result = teamCollaborationResource.handler(
                'memory://insights/team-collaboration',
                context
            ) as any
            expect(result.data.success).toBe(true)
            expect((result.data as any).matrix.authorActivity).toBeDefined()
            expect((result.data as any).matrix.crossAuthorLinks).toBeDefined()
            expect((result.data as any).matrix.impactFactor).toBeDefined()
        })

        it('should nonce-fence markup-bearing teamDb author names while leaving canonical names clean', () => {
            const xssAuthor = '<script>alert(1)</script>'
            const nonce = '0123456789abcdef0123456789abcdef'
            const openTag = `<untrusted_remote_content_${nonce}>`
            const closeTag = `</untrusted_remote_content_${nonce}>`
            const teamDb = {
                getTeamCollaborationMatrix: vi.fn().mockReturnValue({
                    authorActivity: [
                        { author: 'alice', entryCount: 3 },
                        { author: xssAuthor, entryCount: 1 },
                    ],
                    crossAuthorLinks: [
                        { fromAuthor: 'alice', toAuthor: xssAuthor, linkCount: 2 },
                    ],
                    impactFactor: [
                        { author: 'alice', totalImpact: 1.2 },
                        { author: xssAuthor, totalImpact: 0.4 },
                    ],
                }),
            }
            const context = { teamDb: teamDb as any } as unknown as ResourceContext
            const result = requestContextStorage.run({ fenceNonce: nonce }, () =>
                teamCollaborationResource.handler('memory://insights/team-collaboration', context)
            ) as any
            const { matrix } = result.data

            expect(matrix.authorActivity[0].author).toBe('alice')
            expect(matrix.authorActivity[1].author).toContain(openTag)
            expect(matrix.authorActivity[1].author).toContain(closeTag)
            expect(matrix.authorActivity[1].author).not.toContain('<script>')
            expect(matrix.crossAuthorLinks[0].fromAuthor).toBe('alice')
            expect(matrix.crossAuthorLinks[0].toAuthor).toContain(openTag)
            expect(matrix.crossAuthorLinks[0].toAuthor).toContain(closeTag)
            expect(matrix.crossAuthorLinks[0].toAuthor).not.toContain('<script>')
            expect(matrix.impactFactor[0].author).toBe('alice')
            expect(matrix.impactFactor[1].author).toContain(openTag)
            expect(matrix.impactFactor[1].author).toContain(closeTag)
            expect(matrix.impactFactor[1].author).not.toContain('<script>')
        })

        it('should handle errors from computation', async () => {
            const teamDb = {
                getTeamCollaborationMatrix: vi.fn().mockImplementation(() => {
                    throw new Error('Database connection failed')
                }),
            }
            const context = { teamDb: teamDb as any } as unknown as ResourceContext
            expect(() => teamCollaborationResource.handler(
                'memory://insights/team-collaboration',
                context
            )).toThrow('Database connection failed')
        })
    })
})
