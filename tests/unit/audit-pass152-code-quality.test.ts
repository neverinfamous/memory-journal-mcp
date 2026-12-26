import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeCliArgv, resolveJsonHelpFlag } from '../../src/cli/program-argv-helpers.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { queryEntriesSharingAnchors } from '../../src/database/sqlite-adapter/graph-pivots-anchors.js'
import { executeLinkEntriesMutation } from '../../src/database/sqlite-adapter/relationship-mutations.js'
import { calculateTokenSavings } from '../../src/filtering/tool-filter.js'
import { buildStatsSnippet } from '../../src/handlers/prompts/optimizer-snippets.js'
import { isSynthesizedMutatingCode } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import {
    normalizeLinkEntriesInput,
    normalizeUnlinkEntriesInput,
    normalizeVisualizeRelationshipsInput,
} from '../../src/handlers/tools/relationship-normalizers.js'
import { linkImportedRelationships } from '../../src/markdown/import-relationships.js'
import { attachCallToolInterceptor } from '../../src/server/mcp-server/tool-registration/call-interceptor.js'
import { QueryError, ValidationError } from '../../src/types/errors.js'
import * as issueLogger from '../../src/utils/issue-logger.js'
import { logger } from '../../src/utils/logger.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('Pass 152 Code-Quality Remediation', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('M1: executeLinkEntriesMutation throws QueryError when INSERT OR IGNORE writes 0 rows and no existing row is found', () => {
        const fakeDb = {
            inTransaction: true,
            prepare: (sql: string) => {
                if (sql.includes('FROM memory_journal')) {
                    return {
                        all: () => [
                            { id: 1, workspace_id: 'ws' },
                            { id: 2, workspace_id: 'ws' },
                        ],
                    }
                }
                if (sql.includes('INSERT OR IGNORE')) {
                    return { run: () => ({ changes: 0, lastInsertRowid: 0 }) }
                }
                return { get: () => undefined }
            },
        } as unknown as Database.Database

        expect(() =>
            executeLinkEntriesMutation(fakeDb, 1, 2, 'references', undefined, 'ws')
        ).toThrow(QueryError)
    })

    it('M2: convertKeysToSnakeCase remaps unlink aliases without mapping type to entry_type or notes to description', () => {
        const unlink = convertKeysToSnakeCase(
            { fromId: 10, targetId: 20, type: 'resolves', notes: 'keep-notes' },
            'unlinkEntries'
        )
        expect(unlink['from_entry_id']).toBe(10)
        expect(unlink['to_entry_id']).toBe(20)
        expect(unlink['relationship_type']).toBe('resolves')
        expect(unlink['entry_type']).toBeUndefined()
        expect(unlink['description']).toBeUndefined()
        expect(unlink['notes']).toBe('keep-notes')

        const teamUnlink = convertKeysToSnakeCase(
            { sourceId: 3, toId: 4, rel: 'depends_on' },
            'teamUnlinkEntries'
        )
        expect(teamUnlink['from_entry_id']).toBe(3)
        expect(teamUnlink['to_entry_id']).toBe(4)
        expect(teamUnlink['relationship_type']).toBe('depends_on')
    })

    it('L1: relationship-normalizers ignores Object.prototype keys via Object.hasOwn', () => {
        const link = normalizeLinkEntriesInput({
            from_entry_id: 1,
            to_entry_id: 2,
            type: 'toString',
        }) as Record<string, unknown>
        const unlink = normalizeUnlinkEntriesInput({
            from_entry_id: 1,
            to_entry_id: 2,
            rel: 'constructor',
        }) as Record<string, unknown>
        const vis = normalizeVisualizeRelationshipsInput({
            entry_id: 1,
            type: 'valueOf',
        }) as Record<string, unknown>

        expect(link['relationship_type']).toBe('toString')
        expect(unlink['relationship_type']).toBe('constructor')
        expect(vis['relationship_type']).toBe('valueOf')
    })

    it('L2: readonly synthesis detection blocks unlinkEntries and teamUnlinkEntries', () => {
        expect(isSynthesizedMutatingCode('mj.relationships.unlinkEntries')).toBe(true)
        expect(isSynthesizedMutatingCode('mj.team.teamUnlinkEntries')).toBe(true)
    })

    it('L3: resolveJsonHelpFlag treats --add-file value as an option argument rather than a --json flag', () => {
        const fakeRoot = {
            options: [],
            commands: [{ name: () => 'commit', aliases: () => [], options: [], commands: [] }],
        } as unknown as Parameters<typeof resolveJsonHelpFlag>[1]
        expect(
            resolveJsonHelpFlag(['node', 'cli', 'commit', '--add-file', '--json', '--msg', 'hi'], fakeRoot)
        ).toBe(false)
        expect(
            normalizeCliArgv(['node', 'cli', 'commit', '--add-file', '--json'], fakeRoot)
        ).toEqual(['node', 'cli', 'commit', '--add-file', '--json'])
    })

    it('L4: queryEntriesSharingAnchors normalizes non-UTC offset timestamps to UTC floor dates', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (
                    id INTEGER PRIMARY KEY,
                    entry_type TEXT NOT NULL,
                    content TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    workspace_id TEXT NOT NULL,
                    project_number INTEGER,
                    deleted_at TEXT,
                    is_archived INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE entry_anchors (
                    entry_id INTEGER NOT NULL,
                    anchor_path TEXT NOT NULL
                );
                INSERT INTO memory_journal (id, entry_type, content, timestamp, workspace_id, project_number, deleted_at) VALUES
                    (1, 'technical_note', 'seed', '2026-06-01T00:00:00Z', 'ws', 5, NULL),
                    (2, 'technical_note', 'late-may-utc', '2026-05-31T21:00:00Z', 'ws', 5, NULL);
                INSERT INTO entry_anchors VALUES (1, 'src/a.ts'), (2, 'src/a.ts');
            `)
            const peers = queryEntriesSharingAnchors(
                db,
                1,
                '2026-06-01T01:00:00+05:00',
                5,
                'ws',
                5
            )
            expect(peers.map((p) => p.entryId)).toEqual([2])
        } finally {
            db.close()
        }
    })

    it('L5: linkImportedRelationships does not count duplicate links returned by db.linkEntries', () => {
        const fakeDb = {
            getEntryById: () => ({ id: 2, projectNumber: 5 }),
            linkEntries: () => ({
                id: 1,
                fromEntryId: 1,
                toEntryId: 2,
                relationshipType: 'references' as const,
                description: null,
                createdAt: '2026-12-07T00:00:00Z',
                duplicate: true,
            }),
        }
        const res = linkImportedRelationships(
            fakeDb as unknown as Parameters<typeof linkImportedRelationships>[0],
            1,
            [{ targetId: 2, relationType: 'references' }],
            'ws',
            5
        )
        expect(res.linked).toBe(0)
    })

    it('L6: buildStatsSnippet logs via logger.debug when db.getOrphanCount throws', () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined)
        const fakeDb = {
            getStatistics: () => ({ totalEntries: 1, totalRelationships: 0 }),
            getOrphanCount: () => {
                throw new Error('orphan-fail')
            },
            listTags: () => [],
        }
        const out = buildStatsSnippet(
            fakeDb as unknown as Parameters<typeof buildStatsSnippet>[0],
            'ws',
            5,
            true
        )
        expect(out).toContain('Orphans: Unknown')
        expect(debugSpy).toHaveBeenCalledWith(
            'Failed to fetch orphan count for health snippet',
            expect.objectContaining({ error: expect.any(Error) })
        )
    })

    it('L7: handleInterceptedCallError forwards the error as dedupError to logAgentIssue', async () => {
        const issueSpy = vi.spyOn(issueLogger, 'logAgentIssue').mockImplementation(() => undefined)
        const handlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        const err = new ValidationError('bad input')
        handlers.set('tools/call', () => Promise.reject(err))

        const fakeContext = {
            configManager: {
                getConfig: () => ({ briefingConfig: {} }),
                on: () => undefined,
                off: () => undefined,
            },
            runtime: { toolMapCache: new Map() },
            allowedIoRoots: [],
        }
        attachCallToolInterceptor(
            handlers,
            fakeContext as unknown as Parameters<typeof attachCallToolInterceptor>[1],
            {} as Parameters<typeof attachCallToolInterceptor>[2],
            [],
            [],
            new Set(['create_entry']),
            {} as Parameters<typeof attachCallToolInterceptor>[6]
        )

        const wrapped = handlers.get('tools/call')
        expect(wrapped).toBeDefined()
        await wrapped?.({ params: { name: 'create_entry', arguments: {} } }, {})
        expect(issueSpy).toHaveBeenCalledWith(
            expect.objectContaining({ source: 'MCP', action: 'create_entry' }),
            err
        )
    })

    it('L8: calculateTokenSavings guards division when totalTools <= 0', () => {
        expect(calculateTokenSavings(0, 0)).toEqual({ reduction: 0, savedTokens: 0 })
        expect(calculateTokenSavings(-5, 0)).toEqual({ reduction: 0, savedTokens: -750 })
    })

    it('gates personal relationship normalizers on requestContext.agentHealing === false', () => {
        requestContextStorage.run({ agentHealing: false }, () => {
            const linkRaw = { from: 1, to: 2, type: 'depends_on' }
            expect(normalizeLinkEntriesInput(linkRaw)).toBe(linkRaw)

            const unlinkRaw = { from: 1, to: 2, rel: 'depends_on' }
            expect(normalizeUnlinkEntriesInput(unlinkRaw)).toBe(unlinkRaw)

            const vizRaw = { id: 1, q: 'arch', path: 2, keep: 10, type: 'depends_on' }
            expect(normalizeVisualizeRelationshipsInput(vizRaw)).toBe(vizRaw)
        })
    })
})
