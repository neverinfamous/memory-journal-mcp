/**
 * Resource Handler Tests
 *
 * Tests getResources listing and readResource for non-GitHub resources.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { getResources, readResource } from '../../src/handlers/resources/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getAllToolNames, parseToolFilter } from '../../src/filtering/tool-filter.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { vi } from 'vitest'

vi.mock('../../src/git/git-client.js', () => {
    return {
        GitHistoryClient: vi.fn().mockImplementation(() => ({
            getUnreleasedChangelog: vi.fn().mockResolvedValue({
                categories: {},
                totalCount: 0
            }),
            getCommitHistory: vi.fn().mockResolvedValue([])
        }))
    }
})

describe('Resource Handlers', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-resources.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        await db.initialize()

        // Seed test data
        const e1 = db.createEntry({
            content: 'Resource test entry alpha',
            tags: ['res-tag'],
            significanceType: 'milestone',
        })
        const e2 = db.createEntry({
            content: 'Resource test entry beta',
            isPersonal: false,
            projectNumber: 42,
            issueNumber: 7,
        })
        db.createEntry({
            content: 'Resource test entry gamma',
            prNumber: 15,
        })
        db.linkEntries(e1.id, e2.id, 'references', 'Related work')
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // ========================================================================
    // getResources
    // ========================================================================

    describe('getResources', () => {
        it('should return non-empty array of resource definitions', () => {
            const resources = getResources()
            expect(Array.isArray(resources)).toBe(true)
            expect(resources.length).toBeGreaterThan(10)
        })

        it('should have uri, name, and description on each resource', () => {
            const resources = getResources()
            for (const r of resources) {
                const res = r as { uri: string; name: string; description: string }
                expect(typeof res.uri).toBe('string')
                expect(res.uri).toMatch(/^memory:\/\//)
                expect(typeof res.name).toBe('string')
                expect(typeof res.description).toBe('string')
            }
        })

        it('should include known resource URIs', () => {
            const resources = getResources()
            const uris = resources.map((r) => (r as { uri: string }).uri)

            expect(uris).toContain('memory://briefing')
            expect(uris).toContain('memory://health')
            expect(uris).toContain('memory://recent')
        })

        it('should include template resources', () => {
            const resources = getResources()
            const uris = resources.map((r) => (r as { uri: string }).uri)

            expect(uris).toContain('memory://projects/{number}/timeline')
            expect(uris).toContain('memory://issues/{issue_number}/entries')
            expect(uris).toContain('memory://prs/{pr_number}/entries')
        })

        it('should include agent-id and agent-context resources and aliases', () => {
            const resources = getResources()
            const uris = resources.map((r) => (r as { uri: string }).uri)

            expect(uris).toContain('memory://agent-id')
            expect(uris).toContain('memory://agent-context')
            expect(uris).toContain('memory://agent-context/{+repo}')
            expect(uris).toContain('memory://agent-id/{+repo}')
        })
    })

    // ========================================================================
    // readResource - static resources
    // ========================================================================

    describe('readResource - static resources', () => {
        it('should read memory://briefing', async () => {
            const result = await readResource('memory://briefing', db)

            const text = result.data as string
            expect(text).toBeDefined()
            expect(text).toContain('**GitHub**')
        })

        it('should read memory://instructions', async () => {
            const result = await readResource('memory://instructions', db)

            expect(result.data).toBeDefined()
            expect(typeof result.data).toBe('string')
            expect(result.data as string).toContain('Essential Behaviors')
        })

        it('should show all tools in memory://instructions when no filter is set', async () => {
            // Bug fix: when filterConfig is null (all tools enabled), memory://instructions
            // must show Active Tools (39), not Active Tools (3) from the old hardcoded fallback
            const result = await readResource('memory://instructions', db, undefined, null)

            const text = result.data as string
            expect(text).toContain(`Active Tools (${getAllToolNames().length})`)
        })

        it('should list only registered MCP tools in Active Tools under codemode filter regardless of codemodeInternalFullAccess', async () => {
            const filterConfig = parseToolFilter('codemode')

            const runtimeDisabled = new ServerRuntime()
            runtimeDisabled.configManager = { getConfig: () => ({ codemodeInternalFullAccess: false }) }
            const resDisabled = await readResource(
                'memory://instructions',
                db,
                undefined,
                filterConfig,
                undefined,
                undefined,
                undefined,
                runtimeDisabled
            )
            const textDisabled = resDisabled.data as string
            expect(textDisabled).toContain('## Active Tools (2)')
            expect(textDisabled).toContain('**codemode**: `mj_execute_code`')
            expect(textDisabled).toContain('**admin**: `update_configuration`')
            expect(textDisabled).toContain('# Code Mode API Reference')
            expect(textDisabled).not.toContain('**core**:')
            expect(textDisabled).toContain('Read `memory://help/{group}` for: admin, codemode.')

            const runtimeEnabled = new ServerRuntime()
            runtimeEnabled.configManager = { getConfig: () => ({ codemodeInternalFullAccess: true }) }
            const resEnabled = await readResource(
                'memory://instructions',
                db,
                undefined,
                filterConfig,
                undefined,
                undefined,
                undefined,
                runtimeEnabled
            )
            const textEnabled = resEnabled.data as string
            expect(textEnabled).toContain('## Active Tools (2)')
            expect(textEnabled).toContain('**codemode**: `mj_execute_code`')
            expect(textEnabled).toContain('**admin**: `update_configuration`')
            expect(textEnabled).toContain('# Code Mode API Reference')
            expect(textEnabled).not.toContain('**core**:')
            expect(textEnabled).toMatch(/Read `memory:\/\/help\/\{group\}` for:.*core.*github/)
        })

        it('should read memory://recent', async () => {
            const result = await readResource('memory://recent', db)

            const data = result.data as { entries: unknown[]; count: number }
            expect(data.entries).toBeDefined()
            expect(data.count).toBeGreaterThan(0)
            expect(result.annotations?.lastModified).toBeDefined()
        })

        it('should read memory://significant', async () => {
            const result = await readResource('memory://significant', db)

            const data = result.data as { entries: unknown[]; count: number }
            expect(data.entries).toBeDefined()
            // We created an entry with significanceType='milestone'
            expect(data.count).toBeGreaterThan(0)
        })

        it('should sort memory://significant by importance descending, not by timestamp', async () => {
            // Create 3 significant entries: e2 gets a relationship (higher importance), e3 gets 2 (highest)
            const eBase = db.createEntry({ content: 'Sort test: base entry (no relationships)' })
            const e1 = db.createEntry({
                content: 'Sort test: sig entry 1 - no relationships',
                significanceType: 'milestone',
            })
            const e2 = db.createEntry({
                content: 'Sort test: sig entry 2 - one relationship',
                significanceType: 'blocker_resolved',
            })
            const e3 = db.createEntry({
                content: 'Sort test: sig entry 3 - two relationships',
                significanceType: 'milestone',
            })
            // Give e2 one relationship, e3 two relationships → e3 should score highest
            db.linkEntries(e2.id, eBase.id, 'references', 'One link')
            db.linkEntries(e3.id, eBase.id, 'references', 'Link A')
            db.linkEntries(e3.id, e1.id, 'references', 'Link B')

            const result = await readResource('memory://significant', db)
            const data = result.data as {
                entries: { id: number; importance: number }[]
                count: number
            }

            // 1: importance field present on all entries
            for (const entry of data.entries) {
                expect(typeof entry.importance).toBe('number')
            }

            // 2: entries sorted descending by importance (no entry should be less important than its successor)
            for (let i = 1; i < data.entries.length; i++) {
                const prev = data.entries[i - 1]!
                const curr = data.entries[i]!
                expect(prev.importance).toBeGreaterThanOrEqual(curr.importance)
            }
        })


        it('should read memory://health', async () => {
            const result = await readResource('memory://health', db)

            const data = result.data as {
                database: { entryCount: number }
                toolFilter: { totalCount: number }
                timestamp: string
            }
            expect(data.database.entryCount).toBeGreaterThan(0)
            expect(data.toolFilter.totalCount).toBeGreaterThan(0)
            expect(data.timestamp).toBeDefined()
        })



    })

    // ========================================================================
    // readResource - template resources
    // ========================================================================

    describe('readResource - template resources', () => {
        it('should read memory://projects/{number}/timeline', async () => {
            const result = await readResource('memory://projects/42/timeline', db)

            const data = result.data as { projectNumber: number; entries: unknown[]; count: number }
            expect(data.projectNumber).toBe(42)
            expect(data.count).toBeGreaterThan(0)
        })

        it('should read memory://issues/{issue_number}/entries', async () => {
            const result = await readResource('memory://issues/7/entries', db)

            const data = result.data as { issueNumber: number; entries: unknown[]; count: number }
            expect(data.issueNumber).toBe(7)
            expect(data.count).toBeGreaterThan(0)
        })

        it('should read memory://prs/{pr_number}/entries', async () => {
            const result = await readResource('memory://prs/15/entries', db)

            const data = result.data as { prNumber: number; entries: unknown[]; count: number }
            expect(data.prNumber).toBe(15)
            expect(data.count).toBeGreaterThan(0)
        })

        it('should return empty for non-matching project', async () => {
            const result = await readResource('memory://projects/99999/timeline', db)

            const data = result.data as { count: number }
            expect(data.count).toBe(0)
        })

        it('should handle empty PR entries with hint', async () => {
            const result = await readResource('memory://prs/99999/entries', db)

            const data = result.data as { count: number; hint?: string }
            expect(data.count).toBe(0)
            expect(data.hint).toContain('No journal entries')
        })
    })

    // ========================================================================
    // readResource - error cases
    // ========================================================================

    describe('readResource - error cases', () => {
        it('should throw for unknown resource', async () => {
            await expect(readResource('memory://nonexistent', db)).rejects.toThrow(
                'Resource not found: memory://nonexistent'
            )
        })

        it('should enforce access boundary before ResourceNotFound on unmatched protected URIs', async () => {
            await expect(readResource('memory://audit/nonexistent', db)).rejects.toThrow(
                /Insufficient scope|permission|audit/i
            )
        })
    })

    // ========================================================================
    // readResource - branch coverage for query params & variants
    // ========================================================================

    describe('readResource - additional branch coverage', () => {
        it('should read memory://actions/recent', async () => {
            const result = await readResource('memory://actions/recent', db)

            const data = result.data as { entries: unknown[]; count: number }
            expect(data.entries).toBeDefined()
        })

        it('should return annotations on recent entries', async () => {
            const result = await readResource('memory://recent', db)

            expect(result.annotations).toBeDefined()
            expect(result.annotations?.lastModified).toBeDefined()
        })

        it('should validate memory://recent annotations.lastModified against malformed timestamps', async () => {
            const validTimestamp = '2026-06-15T10:20:30Z'
            const baseResult = db.getRecentEntries(1)
            const baseEntry = baseResult.entries[0]
            expect(baseEntry).toBeDefined()

            const spy = vi.spyOn(db, 'getRecentEntries')
            try {
                spy.mockReturnValueOnce({
                    ...baseResult,
                    entries: [{ ...baseEntry!, timestamp: validTimestamp }],
                })
                const validRes = await readResource('memory://recent', db)
                expect(validRes.annotations?.lastModified).toBe(validTimestamp)

                const malformed = '2026-06-15; injected'
                spy.mockReturnValueOnce({
                    ...baseResult,
                    entries: [{ ...baseEntry!, timestamp: malformed }],
                })
                const fallbackRes = await readResource('memory://recent', db)
                expect(fallbackRes.annotations?.lastModified).not.toBe(malformed)
                expect(fallbackRes.annotations?.lastModified).toMatch(
                    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
                )
            } finally {
                spy.mockRestore()
            }
        })

        it('should handle PR timeline template', async () => {
            // PR 15 was seeded with an entry
            const result = await readResource('memory://prs/15/timeline', db)

            const data = result.data as { prNumber: number }
            expect(data.prNumber).toBe(15)
        })

        it('should handle resource URI with query parameters', async () => {
            await expect(readResource('memory://recent?limit=5', db)).rejects.toThrow(
                /Query parameters are not supported/
            )
            const graphRes = await readResource('memory://graph?days=7&limit=5', db)
            expect(typeof graphRes.data).toBe('string')
        })

        it('should reject resource URI with hash fragment', async () => {
            await expect(readResource('memory://recent#section', db)).rejects.toThrow(
                /do not accept URI fragments/
            )
        })

        it('should handle template URI with query parameters', async () => {
            await expect(readResource('memory://projects/42/timeline?sort=asc', db)).rejects.toThrow(
                /Query parameters are not supported/
            )
            const ctxRes = await readResource('memory://agent-context/default?pin_session=false', db)
            expect(typeof ctxRes.data).toBe('string')
        })

        it('should read memory://agent-id and memory://agent-context with project context', async () => {
            const agentIdRes = await readResource('memory://agent-id', db)
            expect(typeof agentIdRes.data).toBe('string')
            expect(agentIdRes.data).toContain('Project:')
            expect(agentIdRes.data).toContain('Project Number:')
            expect(agentIdRes.data).toContain('Workspace ID:')
            expect(agentIdRes.data).toContain('Instructions:')

            const agentContextRes = await readResource('memory://agent-context', db)
            expect(typeof agentContextRes.data).toBe('string')
            expect(agentContextRes.data).toContain('Project:')
        })

        it('should read repo-specific memory://agent-context and memory://agent-id templates', async () => {
            const agentContextRepo = await readResource('memory://agent-context/db-mcp', db)
            expect(typeof agentContextRepo.data).toBe('string')
            expect(agentContextRepo.data).toContain('Project: db-mcp')

            const agentIdRepo = await readResource('memory://agent-id/db-mcp', db)
            expect(typeof agentIdRepo.data).toBe('string')
            expect(agentIdRepo.data).toContain('Project: db-mcp')
        })

        it('should reject control-char-tainted default repo slugs in memory://agent-context/{+repo}', async () => {
            await expect(readResource('memory://agent-context/default%0A', db)).rejects.toThrow(
                /Control characters are not allowed/
            )
            await expect(readResource('memory://agent-context/%09default', db)).rejects.toThrow(
                /Control characters are not allowed/
            )
            await expect(
                readResource('memory://agent-context/default%E2%80%A8', db)
            ).rejects.toThrow(/Control characters are not allowed/)
            await expect(readResource('memory://agent-context/default\u2028', db)).rejects.toThrow(
                /Invalid resource URI path segments/
            )
            await expect(readResource('memory://agent-context/*', db)).rejects.toThrow(
                /Wildcard '\*' is not supported/
            )
            await expect(readResource('memory://agent-context/__proto__', db)).rejects.toThrow(
                /Invalid repository name/
            )
            await expect(readResource('memory://agent-context/foo%2F..%2Fbar', db)).rejects.toThrow(
                /Invalid resource URI path segments/
            )
        })
    })
})
