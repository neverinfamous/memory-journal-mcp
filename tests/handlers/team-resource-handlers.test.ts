/**
 * Team Resource Handler Tests
 *
 * Tests memory://team/recent and memory://team/statistics resources.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { readResource as _readResource } from '../../src/handlers/resources/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'

const TEST_AUTH_CONTEXT: AuthenticatedContext = {
    authenticated: true,
    claims: { sub: 'test-user', scopes: ['team', 'write', 'admin'], exp: 0, iat: 0, iss: '', aud: '' },
    scopes: ['team', 'write', 'admin'],
}

const readResource: typeof _readResource = (...args) =>
    runWithAuthContext(TEST_AUTH_CONTEXT, () => _readResource(...args))
describe('Team Resource Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-resources-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-resources-team.db'

    beforeAll(async () => {
        process.env.TEAM_AUTHOR = 'Alice'
        personalDb = new DatabaseAdapter(personalDbPath)
        await personalDb.initialize()

        teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        // Seed team entries with author column
        const entry1 = teamDb.createEntry({
            content: 'Team resource test alpha',
            tags: ['res-team'],
            projectNumber: 1,
        })
        const entry2 = teamDb.createEntry({ content: 'Team resource test beta', projectNumber: 1 })

        const flagContext = {
            flag_type: 'blocker',
            target_user: 'neverinfamous',
            link: null,
            resolved: false,
            resolved_at: null,
            resolution: null,
            author: 'Alice',
        }
        const entry3 = teamDb.createEntry({
            content: 'flag:blocker @neverinfamous: API is down',
            entryType: 'technical_note',
            autoContext: JSON.stringify(flagContext),
            projectNumber: 1,
        })

        // Set author on entries via raw SQL
        const rawDb = teamDb['connection'].getNativeDb() as any
        rawDb.prepare('UPDATE memory_journal SET author = ? WHERE id = ?').run('Alice', entry1.id)
        rawDb.prepare('UPDATE memory_journal SET author = ? WHERE id = ?').run('Bob', entry2.id)
        rawDb.prepare('UPDATE memory_journal SET author = ? WHERE id = ?').run('Alice', entry3.id)
    })

    afterAll(() => {
        delete process.env.TEAM_AUTHOR
        personalDb.close()
        teamDb.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // ========================================================================
    // memory://team/recent
    // ========================================================================

    describe('memory://team/recent', () => {
        it('should return recent team entries with author field', async () => {
            const result = await readResource(
                'memory://team/recent',
                personalDb,
                undefined,
                undefined,
                undefined,
                teamDb,
                { defaultProjectNumber: 1 } as never
            )

            const data = result.data as {
                entries: { content: string; author: string | null }[]
                count: number
                source: string
            }
            expect(data.count).toBeGreaterThan(0)
            expect(data.source).toBe('team')

            // Every entry should have author field
            for (const entry of data.entries) {
                expect('author' in entry).toBe(true)
            }

            // At least one should have a non-null author
            const withAuthor = data.entries.filter((e) => e.author !== null)
            expect(withAuthor.length).toBeGreaterThan(0)
        })

        it('should include annotations with lastModified', async () => {
            const result = await readResource(
                'memory://team/recent',
                personalDb,
                undefined,
                undefined,
                undefined,
                teamDb,
                { defaultProjectNumber: 1 } as never
            )

            expect(result.annotations?.lastModified).toBeDefined()
        })

        it('should throw ResourceNotFound when team DB not configured', async () => {
            let caught: unknown
            try {
                await readResource(
                    'memory://team/recent',
                    personalDb
                    // No teamDb
                )
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.ResourceNotFound)
            expect(caught.message).toContain('Team database not configured')
        })
    })

    // ========================================================================
    // memory://team/statistics
    // ========================================================================

    describe('memory://team/statistics', () => {
        it('should return team statistics with author breakdown', async () => {
            const result = await readResource(
                'memory://team/statistics',
                personalDb,
                undefined,
                undefined,
                undefined,
                teamDb
            )

            const data = result.data as {
                configured: boolean
                totalEntries: number
                authors: { author: string; count: number }[]
                source: string
            }
            expect(data.configured).toBe(true)
            expect(data.totalEntries).toBeGreaterThan(0)
            expect(data.source).toBe('team')

            // Authors breakdown
            expect(data.authors.length).toBeGreaterThan(0)
            const alice = data.authors.find((a) => a.author === 'Alice')
            expect(alice).toBeDefined()
            expect(alice!.count).toBeGreaterThan(0)
        })

        it('should throw ResourceNotFound when team DB not configured', async () => {
            let caught: unknown
            try {
                await readResource(
                    'memory://team/statistics',
                    personalDb
                    // No teamDb
                )
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.ResourceNotFound)
            expect(caught.message).toContain('Team database not configured')
        })
    })

})
