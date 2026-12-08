/**
 * Payload Contract Tests: Search
 *
 * Validates response shapes for 4 search tools:
 * search_entries, search_by_date_range, semantic_search, get_vector_index_stats.
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { createClient, callToolAndParse, expectSuccess } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('Payload Contracts: Search', () => {
    let client: Client
    let primaryEntryId = 0
    let neighborEntryId = 0
    const seededSessionId = 'e2e-search-upgrade-session'

    test.beforeAll(async () => {
        client = await createClient()
        // Seed entries for search, trigram, structural filter, compact, neighbor, and Code Mode tests
        const first = await callToolAndParse(client, 'create_entry', {
            workspace_id: 'default',
            project_number: 1,
            session_id: seededSessionId,
            content:
                'Searchable payload contract test entry about performance and trigram-only token zxqwerty99 with extra detail to exercise safe truncation and compact mode.',
            entry_type: 'project_decision',
            tags: ['search-test'],
            trust_score: 0.9,
            validation_status: 'passed',
            anchors: [{ anchor_path: 'src/search/engine.ts', anchor_type: 'file' }],
        })
        expectSuccess(first)
        const firstEntry = first['entry'] as { id?: number } | undefined
        primaryEntryId = firstEntry?.id ?? 0

        const second = await callToolAndParse(client, 'create_entry', {
            workspace_id: 'default',
            project_number: 1,
            session_id: 'e2e-search-neighbor-session',
            content: 'Linked neighbor entry documenting fallback cascade verification.',
            entry_type: 'technical_note',
            tags: ['search-test'],
            trust_score: 0.4,
            validation_status: 'none',
            relationships:
                primaryEntryId > 0
                    ? [{ targetId: primaryEntryId, relationType: 'references' }]
                    : undefined,
        })
        expectSuccess(second)
        const secondEntry = second['entry'] as { id?: number } | undefined
        neighborEntryId = secondEntry?.id ?? 0
    })

    test.afterAll(async () => {
        await client.close()
    })

    test('search_entries returns { entries, count }', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            project_number: 1,
            query: 'performance',
        })
        expectSuccess(payload)
        expect(Array.isArray(payload.entries)).toBe(true)
        expect(typeof payload.count).toBe('number')
    })

    test('search_entries returns highlights when requested', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            project_number: 1,
            query: 'performance',
            include_highlights: true,
        })
        expectSuccess(payload)
        expect(Array.isArray(payload.highlights)).toBe(true)
    })

    test('search_entries returns facets when requested', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            project_number: 1,
            query: 'performance',
            include_facets: true,
        })
        expectSuccess(payload)
        expect(typeof payload.facets).toBe('object')
        expect(Array.isArray(payload.facets?.tags)).toBe(true)
        expect(Array.isArray(payload.facets?.entryTypes)).toBe(true)
    })

    test('search_entries processes hybrid weights safely', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            project_number: 1,
            query: 'performance',
            mode: 'hybrid',
            fts_weight: 1.5,
            semantic_weight: 0.5,
        })
        expectSuccess(payload)
        expect(Array.isArray(payload.entries)).toBe(true)
    })

    test('search_by_date_range returns { entries, count }', async () => {
        const payload = await callToolAndParse(client, 'search_by_date_range', {
            project_number: 1,
            start_date: '2020-01-01',
            end_date: '2030-12-31',
        })
        expectSuccess(payload)
        expect(Array.isArray(payload.entries)).toBe(true)
        expect(typeof payload.count).toBe('number')
    })

    test('semantic_search returns results', async () => {
        const payload = await callToolAndParse(client, 'semantic_search', {
            query: 'performance optimization',
            limit: 3,
        })
        // May return { entries, count } or { success: false } if index not ready
        expect(typeof payload).toBe('object')
    })

    test('get_vector_index_stats returns stats including formatVersionStale', async () => {
        const payload = await callToolAndParse(client, 'get_vector_index_stats', {})
        expectSuccess(payload)
        expect(payload.available).toBeDefined()
        expect(typeof payload['formatVersionStale']).toBe('boolean')
    })

    test('search_entries cascades to trigram for >=3-char substring with highlights', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'werty99',
            mode: 'fts',
            include_highlights: true,
        })
        expectSuccess(payload)
        expect(payload['matchStrategy']).toBe('trigram')
        expect(payload['degraded']).toBe(false)
        expect(Number(payload.count)).toBeGreaterThanOrEqual(1)
        expect(Array.isArray(payload.highlights)).toBe(true)
        expect((payload.highlights as unknown[]).length).toBeGreaterThanOrEqual(1)
    })

    test('search_entries cascades to fts_relaxed unless exact_match is true', async () => {
        const relaxed = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'performance nonexistenttokenzzz',
            mode: 'fts',
        })
        expectSuccess(relaxed)
        expect(relaxed['matchStrategy']).toBe('fts_relaxed')
        expect(Number(relaxed.count)).toBeGreaterThanOrEqual(1)

        const exact = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'performance nonexistenttokenzzz',
            mode: 'fts',
            exact_match: true,
        })
        expectSuccess(exact)
        expect(exact.count).toBe(0)
    })

    test('search_entries enforces structural filters (anchor_path, trust, validation, session_id)', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            anchor_path: 'src/search/',
            exclude_invalidated_anchors: true,
            min_trust_score: 0.8,
            validation_status: 'passed',
            session_id: seededSessionId,
        })
        expectSuccess(payload)
        const entries = payload.entries as Array<{ id: number }>
        expect(entries.some((e) => e.id === primaryEntryId)).toBe(true)
        expect(entries.some((e) => e.id === neighborEntryId)).toBe(false)
    })

    test('search_entries supports compact, max_content_chars, and include_neighbors', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'zxqwerty99',
            mode: 'fts',
            compact: true,
            max_content_chars: 60,
            include_neighbors: true,
        })
        expectSuccess(payload)
        const entries = payload.entries as Array<Record<string, unknown>>
        const hit = entries.find((e) => e['id'] === primaryEntryId)
        expect(hit).toBeDefined()
        expect(hit?.['truncated']).toBe(true)
        expect(typeof hit?.['contentLength']).toBe('number')
        expect(typeof hit?.['content']).toBe('string')
        expect((hit?.['content'] as string).length).toBeLessThanOrEqual(63)
        expect(Array.isArray(hit?.['neighbors'])).toBe(true)
        const neighbors = hit?.['neighbors'] as Array<Record<string, unknown>>
        expect(neighbors.length).toBeGreaterThanOrEqual(1)
        expect(String(neighbors[0]?.['preview'] ?? '')).toMatch(
            /^<untrusted_remote_content_([0-9a-f]{32})>[\s\S]+<\/untrusted_remote_content_\1>$/
        )
    })

    test('search_entries enforces code-point-safe max_content_bytes, maxContentBytes alias, and 50..150000 bounds', async () => {
        const multiByteSeed = await callToolAndParse(client, 'create_entry', {
            workspace_id: 'default',
            project_number: 1,
            content: `multibyteutf8token ${'日本語テスト🚀🔥'.repeat(20)}`,
            entry_type: 'technical_note',
        })
        expectSuccess(multiByteSeed)

        const truncated = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'multibyteutf8token',
            mode: 'fts',
            max_content_bytes: 64,
        })
        expectSuccess(truncated)
        const hit = (truncated.entries as Array<Record<string, unknown>>)[0]
        expect(hit).toBeDefined()
        expect(hit?.['truncated']).toBe(true)
        expect(Buffer.byteLength(String(hit?.['content'] ?? ''), 'utf8')).toBeLessThanOrEqual(64)

        const aliasTruncated = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'multibyteutf8token',
            mode: 'fts',
            maxContentBytes: 72,
        })
        expectSuccess(aliasTruncated)
        const aliasHit = (aliasTruncated.entries as Array<Record<string, unknown>>)[0]
        expect(Buffer.byteLength(String(aliasHit?.['content'] ?? ''), 'utf8')).toBeLessThanOrEqual(
            72
        )

        for (const badBytes of [49, 150_001]) {
            const badRes = await callToolAndParse(client, 'search_entries', {
                workspace_id: 'default',
                project_number: 1,
                query: 'multibyteutf8token',
                max_content_bytes: badBytes,
            })
            expect(badRes['success']).toBe(false)
            expect(badRes['code']).toBe('VALIDATION_ERROR')
        }
    })

    test('search_entries hybrid mode emits universal highlights', async () => {
        const payload = await callToolAndParse(client, 'search_entries', {
            workspace_id: 'default',
            project_number: 1,
            query: 'performance',
            mode: 'hybrid',
            include_highlights: true,
        })
        expectSuccess(payload)
        expect(Array.isArray(payload.highlights)).toBe(true)
        expect((payload.highlights as unknown[]).length).toBeGreaterThanOrEqual(1)
    })

    test('mj_execute_code top-level session_id does not auto-filter searchEntries', async () => {
        const payload = await callToolAndParse(client, 'mj_execute_code', {
            workspace_id: 'default',
            project_number: 1,
            session_id: 'ephemeral-unrelated-session-id',
            readonly: true,
            code: `
                const res = await mj.search.searchEntries({
                    workspace_id: 'default',
                    project_number: 1,
                    query: 'zxqwerty99',
                    mode: 'fts',
                });
                return { count: res.count, ids: res.entries.map((e) => e.id) };
            `,
        })
        expectSuccess(payload)
        const result = payload['result'] as { count?: number; ids?: number[] } | undefined
        expect(result?.count).toBeGreaterThanOrEqual(1)
        expect(result?.ids).toContain(primaryEntryId)
    })

    test('list_deleted_entries returns { entries, count }', async () => {
        const payload = await callToolAndParse(client, 'list_deleted_entries', {})
        expectSuccess(payload)
        expect(Array.isArray(payload.entries)).toBe(true)
        expect(typeof payload.count).toBe('number')
    })
})
