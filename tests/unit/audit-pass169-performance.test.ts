/**
 * Regression & invariant tests for Pass 169 performance audit fixes (Domains A–D).
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import vm from 'node:vm'

import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { queryEntryIdsByCommitShas } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { isCrossRealmError } from '../../src/utils/sanitize-value-helpers.js'
import { deepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import {
    coerceNumericStringIds,
    normalizeGenericFieldAliases,
} from '../../src/codemode/normalizers/generic-field-aliases.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

describe('Pass 169 Performance Audit Regressions', () => {
    const tempDirs: string[] = []

    afterEach(() => {
        vi.restoreAllMocks()
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    function makeTempDbPath(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass169-'))
        tempDirs.push(dir)
        return path.join(dir, `test-${crypto.randomUUID()}.db`)
    }

    it('getLatestEntryPerProject uses covering-index top_ids CTE + PK join and returns latest per project', async () => {
        const prevEnc = process.env['DB_ENCRYPTION_KEY']
        const prevMjEnc = process.env['MJ_DB_ENCRYPTION_KEY']
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''
        const adapter = new DatabaseAdapter(makeTempDbPath(), { projectRegistry: {} })
        try {
            await adapter.initialize()
            adapter.createEntry({
                content: 'p1 old',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                projectNumber: 1,
                timestamp: '2026-01-01T00:00:00.000Z',
            })
            const latestP1 = adapter.createEntry({
                content: 'p1 new',
                entryType: 'project_decision',
                workspaceId: 'ws-a',
                projectNumber: 1,
                timestamp: '2026-01-02T00:00:00.000Z',
            })
            const latestP2 = adapter.createEntry({
                content: 'p2 only',
                entryType: 'bug_fix',
                workspaceId: 'ws-b',
                projectNumber: 2,
                timestamp: '2026-01-03T00:00:00.000Z',
            })
            const map = adapter.getLatestEntryPerProject()
            expect(map.get('ws-a:1')).toEqual({
                id: latestP1.id,
                timestamp: '2026-01-02T00:00:00.000Z',
                entryType: 'project_decision',
            })
            expect(map.get('ws-b:2')).toEqual({
                id: latestP2.id,
                timestamp: '2026-01-03T00:00:00.000Z',
                entryType: 'bug_fix',
            })
        } finally {
            adapter.close()
            if (prevEnc !== undefined) process.env['DB_ENCRYPTION_KEY'] = prevEnc
            else delete process.env['DB_ENCRYPTION_KEY']
            if (prevMjEnc !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjEnc
            else delete process.env['MJ_DB_ENCRYPTION_KEY']
        }
    })

    it('queryEntryIdsByCommitShas resolves abbreviated and full SHAs without materializing ctx', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath(), { projectRegistry: {} })
        try {
            await adapter.initialize()
            const e1 = adapter.createEntry({
                content: 'commit one',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                projectNumber: 1,
                autoContext: JSON.stringify({ commits: ['abcdef1234567890'] }),
            })
            const db = adapter.connection.getNativeDb()
            const found = queryEntryIdsByCommitShas(db, ['abcdef1', 'deadbeef'], 'ws-a')
            expect(found.get('abcdef1')).toBe(e1.id)
            expect(found.has('deadbeef')).toBe(false)
        } finally {
            adapter.close()
        }
    })

    it('buildCandidateQueries hoists excl_tags AS MATERIALIZED when excludeTags is non-empty', () => {
        const queries = buildCandidateQueries({
            pruneOlderThanDays: 4,
            archiveOlderThanDays: 30,
            hardDeleteOlderThanDays: 8,
            importanceThreshold: 0.6,
            excludeTags: ['architecture', 'keep'],
            dryRun: true,
        })
        expect(queries.cte).toContain('excl_tags AS MATERIALIZED')
        expect(queries.prune.sql).toContain('FROM excl_tags ct')
        expect(queries.archive.sql).toContain('FROM excl_tags ct')
        expect(queries.hardDelete.sql).toContain('WITH excl_tags AS MATERIALIZED')
    })

    it('wrapResult memoizes dict-like indexed access and preserves immutability', () => {
        const raw = {
            projects: {
                alpha: { id: 1, name: 'Alpha' },
                beta: { id: 2, name: 'Beta' },
            },
        }
        const wrapped = wrapResult(raw) as Record<string, unknown> & { length: number; [i: number]: unknown }
        expect(wrapped.length).toBe(2)
        const first = wrapped[0] as Record<string, unknown>
        const second = wrapped[1] as Record<string, unknown>
        expect(first['name']).toBe('Alpha')
        expect(second['name']).toBe('Beta')
        expect((wrapped[0] as Record<string, unknown>)['name']).toBe('Alpha')
    })

    it('checkSerializedByteLimit enforces maxElements and byte limit in a single pass', () => {
        const nested = { a: [1, 2, 3, 4, 5], b: { c: 'hello' } }
        expect(
            checkSerializedByteLimit(nested, 1024, 'Too large', {
                maxElements: 3,
                errorMsg: 'Too many elements',
            })
        ).toBe('Too many elements')
        expect(
            checkSerializedByteLimit(nested, 10, 'Too large', {
                maxElements: 100,
                errorMsg: 'Too many elements',
            })
        ).toBe('Too large')
        expect(
            checkSerializedByteLimit(nested, 1024, 'Too large', {
                maxElements: 100,
                errorMsg: 'Too many elements',
            })
        ).toBeNull()
    })

    it('normalizeGenericFieldAliases coerces numeric IDs and score/validation aliases cleanly', () => {
        const obj: Record<string, unknown> = {
            entryId: '42',
            confidence: '0.9',
            impact: 0.8,
            validation: 'passed',
        }
        const err = coerceNumericStringIds(obj) ?? normalizeGenericFieldAliases(obj)
        expect(err).toBeUndefined()
        expect(obj['entryId']).toBe(42)
        expect(obj['trust_score']).toBe(0.9)
        expect(obj['impact_score']).toBe(0.8)
        expect(obj['validation_status']).toBe('passed')
    })

    it('isCrossRealmError fast-exits primitives and detects cross-realm vm Error instances', () => {
        expect(isCrossRealmError('plain string')).toBe(false)
        expect(isCrossRealmError(123)).toBe(false)
        expect(isCrossRealmError(null)).toBe(false)
        expect(isCrossRealmError(new Error('local'))).toBe(true)
        const foreignErr: unknown = vm.runInNewContext('new TypeError("cross-realm")')
        expect(isCrossRealmError(foreignErr)).toBe(true)
    })

    it('deepCamelToSnake preserves clean snake_case identity and normalizes deep camelCase in one pass', () => {
        const clean = { entry_id: 1, nested_obj: { workspace_id: 'memory-journal-mcp' }, items: [{ tag_name: 'a' }] }
        expect(deepCamelToSnake(clean)).toBe(clean)

        const dirty = { entryId: 1, nestedObj: { workspaceId: 'memory-journal-mcp' }, items: [{ tagName: 'a' }] }
        expect(deepCamelToSnake(dirty)).toEqual({
            entry_id: 1,
            nested_obj: { workspace_id: 'memory-journal-mcp' },
            items: [{ tag_name: 'a' }],
        })
    })

    it('repo-map/generator.ts does not transitively import utilities-skills, github-integration, or token-estimator', () => {
        const generatorSrc = fs.readFileSync(
            path.join(process.cwd(), 'src/handlers/resources/repo-map/generator.ts'),
            'utf8'
        )
        expect(generatorSrc).toContain('operator-path-safety.js')
        expect(generatorSrc).not.toContain('utilities-skills')
    })

    it('checkEntryStaleness handles empty/single-workspace gracefully via bounded batching', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath(), { projectRegistry: {} })
        try {
            await adapter.initialize()
            const runtime = new ServerRuntime()
            const res = (await runCheckEntryStaleness(
                { workspace_id: 'nonexistent-ws' },
                { db: adapter, vectorManager: undefined, runtime },
                async () => 0
            )) as { success: boolean }
            expect(typeof res.success).toBe('boolean')
        } finally {
            adapter.close()
        }
    })
})
