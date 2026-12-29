import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { getStalenessResourceDefinitions } from '../../../src/handlers/resources/staleness.js'
import type { ResourceContext } from '../../../src/handlers/resources/shared.js'

describe('Staleness Resources', () => {
    let originalEnv: NodeJS.ProcessEnv

    beforeEach(() => {
        originalEnv = process.env
        process.env = {
            ...originalEnv,
            STALENESS_ACTIVE_HOURS: '24',
            STALENESS_RECENT_DAYS: '7',
            STALENESS_STALE_DAYS: '30'
        }
    })

    afterEach(() => {
        process.env = originalEnv
    })

    describe('memory://staleness', () => {
        it('should correctly group projects by staleness thresholds', () => {
            const now = Date.now()
            const activeTime = new Date(now - 12 * 60 * 60 * 1000).toISOString() // 12 hours ago
            const recentTime = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString() // 3 days ago
            const staleTime = new Date(now - 15 * 24 * 60 * 60 * 1000).toISOString() // 15 days ago
            const inactiveTime = new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString() // 40 days ago

            const mockDb = {
                searchEntries: vi.fn().mockImplementation((query, options) => {
                    if (options.projectNumber === 1) return { entries: [{ id: 1, timestamp: activeTime, entryType: 'note', content: 'test' }] }
                    if (options.projectNumber === 2) return { entries: [{ id: 2, timestamp: recentTime, entryType: 'note', content: 'test' }] }
                    if (options.projectNumber === 3) return { entries: [{ id: 3, timestamp: staleTime, entryType: 'note', content: 'test' }] }
                    if (options.projectNumber === 4) return { entries: [{ id: 4, timestamp: inactiveTime, entryType: 'note', content: 'test' }] }
                    if (options.projectNumber === 5) return { entries: [] }
                    return { entries: [] }
                })
            }

            const context = {
                db: mockDb,
                briefingConfig: {
                    projectRegistry: {
                        project1: { path: '/path/1', project_number: 1 },
                        project2: { path: '/path/2', project_number: 2 },
                        project3: { path: '/path/3', project_number: 3 },
                        project4: { path: '/path/4', project_number: 4 },
                        project5: { path: '/path/5', project_number: 5 },
                        noNumber: { path: '/path/6' }
                    }
                }
            } as unknown as ResourceContext

            const definitions = getStalenessResourceDefinitions()
            const handler = definitions.find(d => d.uri === 'memory://staleness')!.handler

            const result = handler('memory://staleness', context) as any
            const data = result.data.projects

            expect(data.active).toHaveLength(1)
            expect(data.active[0].project_number).toBe(1)
            expect(data.active[0]).not.toHaveProperty('path')
            
            expect(data.recent).toHaveLength(1)
            expect(data.recent[0].project_number).toBe(2)

            expect(data.stale).toHaveLength(1)
            expect(data.stale[0].project_number).toBe(3)

            expect(data.inactive).toHaveLength(2)
            const inactiveIds = data.inactive.map((p: any) => p.project_number)
            expect(inactiveIds).toContain(4)
            expect(inactiveIds).toContain(5)
        })
    })

    describe('memory://staleness/{project_number}', () => {
        it('should return detailed breakdown for a single project', () => {
            const now = new Date()
            const activeTime = new Date(now.getTime() - 12 * 60 * 60 * 1000).toISOString()

            const mockDb = {
                searchEntries: vi.fn().mockReturnValue({
                    entries: [
                        { id: 10, timestamp: activeTime, entryType: 'milestone', content: 'some milestone at C:\\Users\\alice\\Desktop\\repo' },
                        { id: 9, timestamp: activeTime, entryType: 'note', content: 'some note content' }
                    ]
                }),
                getSearchFacets: vi.fn().mockReturnValue({
                    tags: [{ name: 'frontend', count: 3 }],
                    entryTypes: [{ name: 'milestone', count: 1 }, { name: 'note', count: 1 }]
                }),
                searchByDateRange: vi.fn().mockReturnValue({
                    entries: [1, 2, 3] // mock 3 entries in last 7 days
                })
            }

            const context = {
                db: mockDb,
                briefingConfig: { projectRegistry: { 'repo-123': { path: '/tmp/repo-123', project_number: 123 } } },
            } as unknown as ResourceContext

            const definitions = getStalenessResourceDefinitions()
            const handler = definitions.find(d => d.uri === 'memory://staleness/{project_number}')!.handler

            const result = handler('memory://staleness/123', context) as any
            const data = result.data

            expect(data.project_number).toBe(123)
            expect(data.status).toBe('active')
            expect(data.last_5_entries).toHaveLength(2)
            expect(data.last_5_entries[0].preview).not.toContain('alice')
            expect(data.last_5_entries[0].preview).toContain('&lt;desktop&gt;')
            expect(data.tag_breakdown).toEqual({ frontend: 3 })
            expect(data.type_breakdown).toEqual({ milestone: 1, note: 1 })
            expect(data.weekly_trend.new_entries_last_7_days).toBe(3)
        })

        it('should handle invalid project number', () => {
            const context = {} as unknown as ResourceContext
            const definitions = getStalenessResourceDefinitions()
            const handler = definitions.find(d => d.uri === 'memory://staleness/{project_number}')!.handler

            let caught: unknown
            try {
                handler('memory://staleness/abc', context)
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.InvalidParams)
            expect(caught.message).toBe('Project number must be a valid integer')
        })

        it('fences non-canonical workspace names in ambiguous project errors', () => {
            const context = {
                briefingConfig: {
                    projectRegistry: {
                        'ws<evil>': { path: '/tmp/a', project_number: 7 },
                        'ws-two': { path: '/tmp/b', project_number: 7 },
                    },
                },
            } as unknown as ResourceContext
            const definitions = getStalenessResourceDefinitions()
            const handler = definitions.find(d => d.uri === 'memory://staleness/{project_number}')!.handler

            const result = handler('memory://staleness/7', context) as any
            expect(result.data.status).toBe('ambiguous')
            expect(result.data.error).toContain('<untrusted_remote_content>ws&lt;evil&gt;</untrusted_remote_content>')
            expect(result.data.error).toContain('ws-two')
        })

        it('fences non-canonical entryType values across both staleness resources', () => {
            const activeTime = new Date(Date.now() - 60 * 60 * 1000).toISOString()
            const mockDb = {
                searchEntries: vi.fn().mockReturnValue({
                    entries: [{ id: 21, timestamp: activeTime, entryType: 'note<evil>', content: 'ok' }],
                }),
                getSearchFacets: vi.fn().mockReturnValue({
                    tags: [],
                    entryTypes: [{ name: 'note<evil>', count: 1 }],
                }),
                searchByDateRange: vi.fn().mockReturnValue({ entries: [] }),
            }
            const context = {
                db: mockDb,
                briefingConfig: { projectRegistry: { 'repo-fence': { path: '/tmp/repo-fence', project_number: 9 } } },
            } as unknown as ResourceContext
            const definitions = getStalenessResourceDefinitions()
            const overviewHandler = definitions.find(d => d.uri === 'memory://staleness')!.handler
            const projectHandler = definitions.find(d => d.uri === 'memory://staleness/{project_number}')!.handler

            const overview = overviewHandler('memory://staleness', context) as any
            expect(overview.data.projects.active[0].last_entry_type).toBe(
                '<untrusted_remote_content>note&lt;evil&gt;</untrusted_remote_content>'
            )

            const detail = projectHandler('memory://staleness/9', context) as any
            expect(detail.data.last_5_entries[0].type).toBe(
                '<untrusted_remote_content>note&lt;evil&gt;</untrusted_remote_content>'
            )
            expect(detail.data.type_breakdown).toEqual({
                '<untrusted_remote_content>note&lt;evil&gt;</untrusted_remote_content>': 1,
            })
        })

        it('fences non-canonical timestamp values across both staleness resources while preserving canonical ISO timestamps', () => {
            const canonicalIso = new Date(Date.now() - 60 * 60 * 1000).toISOString()
            const evilTimestamp = '2026-01-01 <script>alert(1)</script>'
            const mockDb = {
                searchEntries: vi.fn().mockImplementation((_q: string, opts: { workspaceId?: string }) => ({
                    entries:
                        opts.workspaceId === 'repo-canonical'
                            ? [{ id: 1, timestamp: canonicalIso, entryType: 'technical_note', content: 'ok' }]
                            : [{ id: 2, timestamp: evilTimestamp, entryType: 'technical_note', content: 'ok' }],
                })),
                getSearchFacets: vi.fn().mockReturnValue({
                    tags: [],
                    entryTypes: [],
                }),
                searchByDateRange: vi.fn().mockReturnValue({ entries: [] }),
            }
            const context = {
                db: mockDb,
                briefingConfig: {
                    projectRegistry: {
                        'repo-canonical': { path: '/tmp/repo-canonical', project_number: 10 },
                        'repo-evil-ts': { path: '/tmp/repo-evil-ts', project_number: 11 },
                    },
                },
            } as unknown as ResourceContext
            const definitions = getStalenessResourceDefinitions()
            const overviewHandler = definitions.find(d => d.uri === 'memory://staleness')!.handler
            const projectHandler = definitions.find(d => d.uri === 'memory://staleness/{project_number}')!.handler

            const overview = overviewHandler('memory://staleness', context) as any
            expect(overview.data.projects.active[0].last_entry_date).toBe(canonicalIso)
            expect(overview.data.projects.inactive[0].last_entry_date).toContain('<untrusted_remote_content>')
            expect(overview.data.projects.inactive[0].last_entry_date).toContain('&lt;script&gt;')

            const detail = projectHandler('memory://staleness/11', context) as any
            expect(detail.data.last_5_entries[0].timestamp).toContain('<untrusted_remote_content>')
            expect(detail.data.last_5_entries[0].timestamp).toContain('&lt;script&gt;')
        })
    })
})
