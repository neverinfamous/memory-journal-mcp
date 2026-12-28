/**
 * E2E Tests: Stdio Pipe Transport, Progress Parity & SDK/Zod Boundaries
 *
 * Replaces standalone `test-long-mcp.mjs`, `test-sdk-boundaries.mjs`, and
 * `test-progress.mjs` with a single shared `StdioClientTransport` subprocess
 * covering stdio pipe framing, `50,000`/`50,001`/`100,001`-char boundaries,
 * FIFO progress notifications, and structured `VALIDATION_ERROR` handling.
 */

import { test, expect } from './test-fixture.js'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callToolAndParse, callToolRaw, expectHandlerError, expectSuccess } from './helpers.js'

interface StdioProgressItem {
    progress: number
    total?: number
}

function extractBatchIds(response: unknown): number[] {
    if (typeof response !== 'object' || response === null) return []
    let payload: Record<string, unknown> = {}
    if (
        'structuredContent' in response &&
        typeof response.structuredContent === 'object' &&
        response.structuredContent !== null
    ) {
        payload = response.structuredContent as Record<string, unknown>
    } else if ('content' in response && Array.isArray(response.content) && response.content.length > 0) {
        const first = response.content[0] as { text?: unknown }
        if (typeof first.text === 'string' && first.text.startsWith('{')) {
            payload = JSON.parse(first.text) as Record<string, unknown>
        }
    }
    expectSuccess(payload)
    const entries = payload['entries']
    if (!Array.isArray(entries)) return []
    return entries
        .map((e) => (typeof e === 'object' && e !== null && 'id' in e ? e.id : undefined))
        .filter((id): id is number => typeof id === 'number')
}

async function callStdioWithProgress(
    client: Client,
    name: string,
    args: Record<string, unknown>,
    events: StdioProgressItem[]
): Promise<unknown> {
    return client.callTool(
        { name, arguments: args },
        {
            onprogress: (p) => {
                events.push({ progress: p.progress, total: p.total })
            },
        }
    )
}

function parseRawToolPayload(response: {
    content: Array<{ type: string; text: string }>
}): { rawText: string; payload: Record<string, unknown> } {
    const rawText = response.content[0]?.text ?? ''
    const structured =
        'structuredContent' in response &&
        typeof response.structuredContent === 'object' &&
        response.structuredContent !== null
            ? (response.structuredContent as Record<string, unknown>)
            : undefined
    if (structured !== undefined) {
        return { rawText, payload: structured }
    }
    if (rawText.includes('{')) {
        return {
            rawText,
            payload: JSON.parse(rawText.slice(rawText.indexOf('{'))) as Record<string, unknown>,
        }
    }
    return { rawText, payload: {} }
}

test.describe.configure({ mode: 'serial' })

test.describe('Stdio Transport & SDK Boundary Parity', () => {
    let client: Client
    let transport: StdioClientTransport
    let tempDir: string

    test.beforeAll(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'mj-e2e-stdio-'))
        const env: Record<string, string> = {}
        for (const [k, v] of Object.entries(process.env)) {
            if (typeof v === 'string') env[k] = v
        }
        env['AUTO_REBUILD_INDEX'] = 'false'
        env['VECTOR_EAGER_INIT'] = 'false'
        env['DISABLE_BUNDLED_SKILLS'] = 'true'
        env['LOG_LEVEL'] = 'error'
        env['DB_ENCRYPTION_KEY'] = ''
        env['MJ_DB_ENCRYPTION_KEY'] = ''
        env['DISABLE_ISSUE_LOGGING'] = 'true'
        env['TEAM_AUTHOR'] = 'test_author'
        env['TEAM_DEFAULT_ROLE'] = 'member'
        env['MEMORY_JOURNAL_CONFIG'] = join(process.cwd(), 'tests', 'e2e', 'empty-config.json')
        env['PROJECT_REGISTRY'] = JSON.stringify({
            'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
        })

        transport = new StdioClientTransport({
            command: process.execPath,
            args: [
                'dist/cli.js',
                'serve',
                '--db',
                join(tempDir, 'stdio.db'),
                '--team-db',
                join(tempDir, 'stdio-team.db'),
                '--tool-filter',
                'full',
                '--log-level',
                'error',
                '--team-default-role',
                'member',
                '--archive-older-than-days',
                '0',
                '--prune-older-than-days',
                '0',
                '--hard-delete-older-than-days',
                '0',
            ],
            cwd: process.cwd(),
            env,
            stderr: 'pipe',
        })
        client = new Client({ name: 'e2e-stdio-transport', version: '1.0.0' }, { capabilities: {} })
        await client.connect(transport)
    })

    test.afterAll(async () => {
        await transport.close()
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    test('stdio initialize instructions expose canonical Active Tools (117)', () => {
        const instructions = client.getInstructions() ?? ''
        expect(instructions).toContain('Essential Behaviors')
        expect(instructions).toContain('## Active Tools (117)')
    })

    test('stdio pipe framing accepts 50,000-char create_entry and rejects 50,001 / 100,001 chars cleanly', async () => {
        const created = await callToolAndParse(client, 'create_entry', {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            content: 'A'.repeat(50_000),
            entry_type: 'technical_note',
            impact_score: 0.2,
            trust_score: 0.8,
            validation_status: 'passed',
        })
        expectSuccess(created)

        for (const length of [50_001, 100_001]) {
            const raw = await callToolRaw(client, 'create_entry', {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                content: 'A'.repeat(length),
                entry_type: 'technical_note',
            })
            const { rawText, payload } = parseRawToolPayload(raw)
            expect(rawText).not.toContain('-32602')
            expectHandlerError(payload, /50000/)
            expect(payload['code']).toBe('VALIDATION_ERROR')
        }
    })

    test('stdio SDK and team Zod boundaries return structured results without -32602 leakage', async () => {
        const healedRes = await callToolRaw(client, 'team_create_entry', {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            entry_type: 'invalid',
            content: 'stdio boundary healed entry',
        })
        const healed = parseRawToolPayload(healedRes)
        expect(healed.rawText).not.toContain('-32602')
        expectSuccess(healed.payload)

        const missingRes = await callToolRaw(client, 'team_update_entry', {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            entry_id: 999999,
        })
        const missing = parseRawToolPayload(missingRes)
        expect(missing.rawText).not.toContain('-32602')
        expectHandlerError(missing.payload)

        const invalidCases: Array<[string, Record<string, unknown>]> = [
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 123 }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: true }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: ['array'] }],
            ['create_entry', { workspace_id: '   ', project_number: 5, content: 'blank ws' }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'blank tag', tags: ['   '] }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'ctrl tag', tags: ['bad\u0001tag'] }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'bad pr', pr_number: 'abc' }],
            ['create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'strict extra', random_field: 'ignore_me' }],
            ['get_entry_by_id', { workspace_id: '   ', entry_id: 1 }],
            ['get_entry_by_id', { workspace_id: 'memory-journal-mcp', entry_id: 'abc' }],
            ['get_recent_entries', { workspace_id: '   ' }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', limit: 'abc' }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', limit: 501 }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', cursor: 'a'.repeat(501) }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', cursor: 'eyJ0IjoiMjAyNi0xMi0wMVQwMDowMDowMC4wMDBaIiwiaWQiOjF9', offset: 1 }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', cursor: '10', offset: 20 }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', exclude_tags: ['a'.repeat(101)] }],
            ['get_recent_entries', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_entry_history', { workspace_id: '   ', entry_id: 1 }],
            ['get_entry_history', { workspace_id: 'memory-journal-mcp', entry_id: 'abc' }],
            ['list_tags', { workspace_id: '   ' }],
            ['list_tags', { workspace_id: 'memory-journal-mcp', project_number: 'abc' }],
            ['mark_anchors_stale', { updates: 'abc' }],
            ['mark_anchors_stale', { updates: [] }],
            ['mark_anchors_stale', { workspace_id: '   ', updates: [{ id: 999999, status: 'stale' }] }],
            ['mark_anchors_stale', { workspace_id: 'memory-journal-mcp', updates: [{ id: 'abc', status: 'stale' }] }],
            ['mark_anchors_stale', { workspace_id: 'memory-journal-mcp', updates: [{ id: 1, status: 'invalid_status' }] }],
            ['mark_anchors_stale', { workspace_id: 'memory-journal-mcp', updates: [{ id: 1, status: 'stale', unknown_item_key: 1 }] }],
            ['mark_anchors_stale', { workspace_id: 'memory-journal-mcp', updates: [{ id: 1, entry_id: 2, status: 'stale' }] }],
            ['mark_anchors_stale', { workspace_id: 'memory-journal-mcp', updates: [{ id: 1, status: 'stale' }], unknown_key_xyz: 123 }],
            ['test_error_handling', {}],
            ['test_error_handling', { error_type: 'invalid' }],
            ['test_error_handling', { error_type: 123 }],
            ['test_error_handling', { error_type: 'zod', unknown_key_xyz: 123 }],
            ['test_error_handling', { error_type: 'generic', message: 'A'.repeat(50_001) }],
            ['test_simple', { message: 123 }],
            ['test_simple', { unknown_key_xyz: 123 }],
            ['test_simple', { message: 'A'.repeat(50_001) }],
            ['trigger_progress', { unknown_key_xyz: 123 }],
            ['search_entries', { workspace_id: '   ', query: 'architecture' }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 123 }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', limit: 'abc' }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', limit: 501 }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', cursor: 'a'.repeat(501) }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', tags: ['a'.repeat(101)] }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', max_content_bytes: 49 }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', max_content_bytes: 150001 }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', max_content_bytes: 80, maxContentBytes: 200 }],
            ['search_entries', { workspace_id: 'memory-journal-mcp', query: 'architecture', unknown_key_xyz: 123 }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', include_downstream_impact: true, includeDownstreamImpact: false }],
            ['search_by_date_range', { workspace_id: '   ', start_date: '2026-01-01', end_date: '2026-01-31' }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: 123, end_date: '2026-01-31' }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: '2026-02-30', end_date: '2026-03-01' }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: '2026-01-01', end_date: '2026-01-31', limit: 501 }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: '2026-01-01', end_date: '2026-01-31', cursor: 'a'.repeat(501) }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: '2026-01-01', end_date: '2026-01-31', exclude_tags: ['a'.repeat(101)] }],
            ['search_by_date_range', { workspace_id: 'memory-journal-mcp', start_date: '2026-01-01', end_date: '2026-01-31', unknown_key_xyz: 123 }],
            ['semantic_search', { workspace_id: '   ', query: 'performance' }],
            ['semantic_search', { workspace_id: 'memory-journal-mcp', query: 'performance', tags: ['a'.repeat(101)] }],
            ['semantic_search', { workspace_id: 'memory-journal-mcp', query: 'performance', similarity_threshold: 1.5 }],
            ['semantic_search', { workspace_id: 'memory-journal-mcp', query: 'performance', unknown_key_xyz: 123 }],
            ['get_vector_index_stats', { workspace_id: 123 }],
            ['get_vector_index_stats', { unknown_key_xyz: 123 }],
            ['cross_team_search', {}],
            ['cross_team_search', { query: '   ', workspace_id: 'memory-journal-mcp', project_number: 5 }],
            ['cross_team_search', { query: 'auth', workspace_id: '   ' }],
            ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 501 }],
            ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 'abc' }],
            ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, sort_by: 'bogus' }],
            ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, start_date: 'Jan 1' }],
            ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['list_deleted_entries', { workspace_id: '   ' }],
            ['list_deleted_entries', { workspaceId: '   ' }],
            ['list_deleted_entries', { workspace_id: 'memory-journal-mcp', workspaceId: 'other' }],
            ['list_deleted_entries', { project_number: 5, projectNumber: 9 }],
            ['list_deleted_entries', { limit: 501 }],
            ['list_deleted_entries', { limit: 'abc' }],
            ['list_deleted_entries', { offset: -1 }],
            ['list_deleted_entries', { project_number: 0 }],
            ['list_deleted_entries', { unknown_key_xyz: 123 }],
            ['add_to_vector_index', { workspace_id: '   ', entry_id: 1 }],
            ['add_to_vector_index', { workspace_id: 'memory-journal-mcp', entry_id: 'abc' }],
            ['add_to_vector_index', { workspace_id: 'memory-journal-mcp', entry_id: 1, project_number: 999 }],
            ['add_to_vector_index', { workspace_id: 'memory-journal-mcp', entry_id: 1, unknown_key_xyz: 123 }],
            ['rebuild_vector_index', { workspace_id: '   ' }],
            ['rebuild_vector_index', { workspace_id: 'memory-journal-mcp', project_number: 0 }],
            ['rebuild_vector_index', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_statistics', { workspace_id: '   ' }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', start_date: 123 }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', project_number: 0 }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', start_date: '2026-02-30' }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', group_by: 'day', period: 'month' }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', timeframe: 123 }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', timeframe: 'invalid' }],
            ['get_statistics', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_cross_project_insights', { workspace_id: '   ' }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', start_date: 123 }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', min_entries: 0 }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', min_entries: 'abc' }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', start_date: '2026-02-30' }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: 'abc' }],
            ['batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: 'abc' }],
            ['batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: 'abc' }],
            ['register_project', { name: 123 }],
            ['update_project', { name: 123 }],
            ['delete_project', { name: 123 }],
            ['get_project', { name: 123 }],
            ['list_projects', { unknown_key_xyz: 123 }],
            ['restore_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['rebuild_vector_index', { workspace_id: 123 }],
            ['run_auto_prune', { workspace_id: 'memory-journal-mcp', dry_run: 'abc' }],
            ['optimize_database', { vacuum: 'invalid' }],
            ['optimize_database', { freelist_threshold: 'abc' }],
            ['search_audit_log', { limit: 'abc' }],
            ['update_configuration', { briefing_entries: 'abc' }],
            ['merge_tags', { source_tag: true, target_tag: 'y' }],
            ['team_create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 123 }],
            ['team_create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: '   ' }],
            ['team_create_entry', { workspace_id: '   ', project_number: 5, content: 'blank ws' }],
            ['team_create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'blank tag', tags: ['   '] }],
            ['team_create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'ctrl tag', tags: ['bad\u0001tag'] }],
            ['team_create_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, content: 'strict', unknown_key_xyz: 123 }],
            ['team_get_recent', { workspace_id: 'memory-journal-mcp', project_number: 5, cursor: 'eyJ0IjoiMjAyNi0xMi0wMVQwMDowMDowMC4wMDBaIiwiaWQiOjF9', offset: 1 }],
            ['team_get_recent', { workspace_id: '   ', project_number: 5 }],
            ['team_get_recent', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 501 }],
            ['team_get_recent', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 'abc' }],
            ['team_get_recent', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 123 }],
            ['team_search', { workspace_id: '   ', project_number: 5, query: 'standup' }],
            ['team_search', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 501 }],
            ['team_search', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: 'abc' }],
            ['team_batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: [] }],
            ['team_batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: [{ content: '   ' }] }],
            ['team_batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: [{ content: 'x', tags: ['   '] }] }],
            ['team_batch_create_entries', { workspace_id: '   ', project_number: 5, entries: [{ content: 'x' }] }],
            ['team_batch_create_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entries: [{ content: 'x' }], unknown_key_xyz: 123 }],
            ['team_add_author_alias', { workspace_id: 'memory-journal-mcp', project_number: 5, alias: '', canonical_author: 'canon' }],
            ['team_add_author_alias', { workspace_id: 'memory-journal-mcp', project_number: 5, alias: 123, canonical_author: 'canon' }],
            ['team_add_author_alias', { workspace_id: '   ', project_number: 5, alias: 'a', canonical_author: 'canon' }],
            ['team_add_author_alias', { workspace_id: 'memory-journal-mcp', project_number: 'abc', alias: 'a', canonical_author: 'canon' }],
            ['team_add_author_alias', { workspace_id: 'memory-journal-mcp', project_number: 5, alias: 'a', canonical_author: 'canon', unknown_key_xyz: 123 }],
            ['team_import_markdown', { workspace_id: 'memory-journal-mcp', project_number: 5, source_dir: 123 }],
            ['team_import_markdown', { workspace_id: 'memory-journal-mcp', project_number: 5, source_dir: '   ' }],
            ['team_import_markdown', { workspace_id: '   ', project_number: 5, source_dir: '.' }],
            ['team_import_markdown', { workspace_id: 'memory-journal-mcp', project_number: 5, source_dir: '.', limit: 501 }],
            ['team_import_markdown', { workspace_id: 'memory-journal-mcp', project_number: 5, source_dir: '.', unknown_key_xyz: 123 }],
            ['team_get_statistics', { workspace_id: '   ', project_number: 999 }],
            ['team_get_statistics', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
            ['team_get_statistics', { workspace_id: 'memory-journal-mcp', group_by: 123 }],
            ['team_get_statistics', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['team_get_cross_project_insights', { workspace_id: '   ', project_number: 999 }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', start_date: 123 }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', min_entries: 0 }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', min_entries: true }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', limit: 501 }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', start_date: '2026-02-30' }],
            ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['team_get_collaboration_matrix', { workspace_id: '   ', project_number: 999 }],
            ['team_get_collaboration_matrix', { workspace_id: 'memory-journal-mcp', period: 123 }],
            ['team_get_collaboration_matrix', { workspace_id: 'memory-journal-mcp', limit: true }],
            ['team_get_collaboration_matrix', { workspace_id: 'memory-journal-mcp', limit: 101 }],
            ['team_get_collaboration_matrix', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['team_backup', { workspace_id: '' }],
            ['team_backup', { workspace_id: '   ' }],
            ['team_backup', { workspace_id: 123 }],
            ['team_backup', { project_number: 0 }],
            ['team_backup', { project_number: true }],
            ['team_backup', { name: 123 }],
            ['team_backup', { name: 'foo\nbar' }],
            ['team_backup', { name: 'a'.repeat(256) }],
            ['team_backup', { name: '%2e%2e' }],
            ['team_backup', { session_id: 'sess-1' }],
            ['team_backup', { unknown_key_xyz: 123 }],
            ['team_list_backups', { workspace_id: '' }],
            ['team_list_backups', { workspace_id: '   ' }],
            ['team_list_backups', { workspace_id: 123 }],
            ['team_list_backups', { project_number: 0 }],
            ['team_list_backups', { project_number: true }],
            ['team_list_backups', { limit: 5 }],
            ['team_list_backups', { q: 'x' }],
            ['team_list_backups', { session_id: 'sess-1' }],
            ['team_list_backups', { unknown_key_xyz: 123 }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc', content: 'x' }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, content: 123 }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, content: '   ' }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, tags: ['   '] }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, tags: ['bad\u0001tag'] }],
            ['team_update_entry', { workspace_id: '   ', project_number: 5, entry_id: 1, content: 'x' }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, is_archived: 'true' }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, expected_version: 'abc', content: 'x' }],
            ['team_update_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, content: 'x', unknown_key_xyz: 123 }],
            ['team_delete_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_delete_entry', { workspace_id: '   ', project_number: 5, entry_id: 1 }],
            ['team_delete_entry', { workspace_id: 'memory-journal-mcp', project_number: 0, entry_id: 1 }],
            ['team_delete_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, expected_version: 'abc' }],
            ['team_delete_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, unknown_key_xyz: 123 }],
            ['team_list_deleted_entries', { workspace_id: '   ', project_number: 5 }],
            ['team_list_deleted_entries', { workspace_id: '*', project_number: 5 }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', limit: 0 }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', limit: 501 }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', limit: 'abc' }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', offset: -1 }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', offset: 'abc' }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', project_number: 0 }],
            ['team_list_deleted_entries', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['team_restore_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_restore_entry', { workspace_id: '   ', project_number: 5, entry_id: 1 }],
            ['team_restore_entry', { workspace_id: 'memory-journal-mcp', project_number: 0, entry_id: 1 }],
            ['team_restore_entry', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, unknown_key_xyz: 123 }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 123, target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'x', target_tag: 123 }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: '   ', target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'x', target_tag: '   ' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'bad\ntag', target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'a'.repeat(101), target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'Same', target_tag: 'same' }],
            ['team_merge_tags', { workspace_id: '   ', project_number: 5, source_tag: 'x', target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 0, source_tag: 'x', target_tag: 'y' }],
            ['team_merge_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, source_tag: 'x', target_tag: 'y', unknown_key_xyz: 123 }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: 'abc' }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: [] }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: [0] }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: Array.from({ length: 51 }, (_, i) => i + 1) }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: [1], permanent: 'true' }],
            ['team_batch_delete_entries', { workspace_id: '   ', project_number: 5, entry_ids: [1] }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 0, entry_ids: [1] }],
            ['team_batch_delete_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: [1], unknown_key_xyz: 123 }],
            ['team_link_entries', {}],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: true, to_entry_id: 2 }],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: 'abc', to_entry_id: 2 }],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: 0, to_entry_id: 2 }],
            ['team_link_entries', { workspace_id: '   ', project_number: 5, from_entry_id: 1, to_entry_id: 2 }],
            ['team_link_entries', { workspace_id: '*', project_number: 5, from_entry_id: 1, to_entry_id: 2 }],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: 1, to_entry_id: 2, relationship_type: 'invalid' }],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: 1, to_entry_id: 2, description: 'A'.repeat(2001) }],
            ['team_link_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, from_entry_id: 1, to_entry_id: 2, unknown_key_xyz: 123 }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: true }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, depth: true }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, depth: 6 }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 0 }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, tag: 123 }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, tag: '   ' }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, tag: 'bad\ntag' }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, tag: 'a'.repeat(101) }],
            ['team_visualize_relationships', { workspace_id: '   ', project_number: 5 }],
            ['team_visualize_relationships', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_semantic_search', { workspace_id: '   ', project_number: 5, query: 'standup' }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 123 }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', tags: 123 }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', tags: ['a'.repeat(101)] }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', tags: ['   '] }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', exclude_tags: ['bad\u0001tag'] }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', limit: true }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', similarity_threshold: 'abc' }],
            ['team_semantic_search', { workspace_id: 'memory-journal-mcp', project_number: 5, query: 'standup', unknown_key_xyz: 123 }],
            ['team_get_vector_index_stats', { workspace_id: '' }],
            ['team_get_vector_index_stats', { workspace_id: '   ' }],
            ['team_get_vector_index_stats', { workspace_id: 123 }],
            ['team_get_vector_index_stats', { project_number: 0 }],
            ['team_get_vector_index_stats', { project_number: true }],
            ['team_get_vector_index_stats', { unknown_key_xyz: 123 }],
            ['team_rebuild_vector_index', { workspace_id: '' }],
            ['team_rebuild_vector_index', { workspace_id: '   ' }],
            ['team_rebuild_vector_index', { workspace_id: 123 }],
            ['team_rebuild_vector_index', { project_number: 0 }],
            ['team_rebuild_vector_index', { project_number: true }],
            ['team_rebuild_vector_index', { unknown_key_xyz: 123 }],
            ['team_add_to_vector_index', { workspace_id: '   ', project_number: 5, entry_id: 1 }],
            ['team_add_to_vector_index', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_add_to_vector_index', { workspace_id: 'memory-journal-mcp', project_number: 999, entry_id: 1 }],
            ['team_add_to_vector_index', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, unknown_key_xyz: 123 }],
            ['team_batch_update_entries', {}],
            ['team_batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: 'abc' }],
            ['team_batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: [] }],
            ['team_batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: [{ entry_id: 1, content: '   ' }] }],
            ['team_batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: [{ entry_id: 1, tags: ['   '] }] }],
            ['team_batch_update_entries', { workspace_id: '   ', project_number: 5, updates: [{ entry_id: 1, content: 'x' }] }],
            ['team_batch_update_entries', { workspace_id: '*', project_number: 5, updates: [{ entry_id: 1, content: 'x' }] }],
            ['team_batch_update_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, updates: [{ entry_id: 1, content: 'x' }], unknown_key_xyz: 123 }],
            ['team_export_entries', { workspace_id: '   ', project_number: 5 }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2026-02-30' }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, tags: ['   '] }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, tags: ['bad\u0001tag'] }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 5001 }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, limit: 'abc' }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_get_entry_by_id', {}],
            ['team_get_entry_by_id', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 'abc' }],
            ['team_get_entry_by_id', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 0 }],
            ['team_get_entry_by_id', { workspace_id: '   ', project_number: 5, entry_id: 1 }],
            ['team_get_entry_by_id', { workspace_id: 'memory-journal-mcp', project_number: 5, entry_id: 1, unknown_key_xyz: 123 }],
            ['team_list_author_aliases', { workspace_id: '   ', project_number: 5 }],
            ['team_list_author_aliases', { workspace_id: 'memory-journal-mcp', project_number: 5, canonical_author: 123 }],
            ['team_list_author_aliases', { workspace_id: 'memory-journal-mcp', project_number: 5, canonical_author: '   ' }],
            ['team_list_author_aliases', { workspace_id: 'memory-journal-mcp', project_number: 0 }],
            ['team_list_author_aliases', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_list_tags', { workspace_id: '' }],
            ['team_list_tags', { workspace_id: '   ' }],
            ['team_list_tags', { workspace_id: '*' }],
            ['team_list_tags', { workspace_id: 'memory-journal-mcp', project_number: 0 }],
            ['team_list_tags', { workspace_id: 'memory-journal-mcp', project_number: 'abc' }],
            ['team_list_tags', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
            ['team_remove_member', {}],
            ['team_remove_member', { author: 123 }],
            ['team_remove_member', { author: '' }],
            ['team_remove_member', { author: '   ' }],
            ['team_remove_member', { author: 'bad\nauthor' }],
            ['team_remove_member', { author: 'member', unknown_key_xyz: 123 }],
            ['team_get_member', {}],
            ['team_get_member', { author: 123 }],
            ['team_get_member', { author: '' }],
            ['team_get_member', { author: '   ' }],
            ['team_get_member', { author: 'bad\nauthor' }],
            ['team_get_member', { author: 'alice', unknown_key_xyz: 123 }],
            ['team_list_members', { unknown_key_xyz: 123 }],
            ['team_resolve_author', {}],
            ['team_resolve_author', { author: 123, workspace_id: 'test-ws', project_number: 999 }],
            ['team_resolve_author', { author: '   ', workspace_id: 'test-ws', project_number: 999 }],
            ['team_resolve_author', { author: 'alice', workspace_id: '*', project_number: 999 }],
            ['team_resolve_author', { author: 'alice', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_consolidate_authors', {}],
            ['team_consolidate_authors', { canonical_author: 123, workspace_id: 'test-ws', project_number: 999 }],
            ['team_consolidate_authors', { canonical_author: '   ', workspace_id: 'test-ws', project_number: 999 }],
            ['team_consolidate_authors', { canonical_author: 'alice', aliases: ['   '], workspace_id: 'test-ws', project_number: 999 }],
            ['team_consolidate_authors', { canonical_author: 'alice', workspace_id: '*', project_number: 999 }],
            ['team_consolidate_authors', { canonical_author: 'alice', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_export_markdown', {}],
            ['team_export_markdown', { output_dir: 123, workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: '   ', workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: 'bad\ndir', workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: 'tmp_out', tags: ['   '], workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: 'tmp_out', tags: ['bad\u0001tag'], workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: 'tmp_out', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_import_external', {}],
            ['team_import_external', { source_dir: 123, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_external', { source_dir: 'bad\ndir', source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_external', { source_dir: 'tmp_in', source_format: 'invalid', workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_external', { source_dir: 'tmp_in', source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_search_by_date_range', {}],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2026-02-30', end_date: '2026-03-01' }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31', tags: ['   '] }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31', exclude_tags: ['bad\u0001tag'] }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31', cursor: 'c'.repeat(501) }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31', limit: 'abc' }],
            ['team_search_by_date_range', { workspace_id: '   ', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31' }],
            ['team_search_by_date_range', { workspace_id: 'memory-journal-mcp', project_number: 5, start_date: '2020-01-01', end_date: '2030-12-31', unknown_key_xyz: 123 }],
            ['export_entries', { workspace_id: '   ' }],
            ['export_entries', { limit: 'abc' }],
            ['export_entries', { start_date: 123 }],
            ['export_entries', { unknown_key_xyz: 123 }],
            ['export_markdown', {}],
            ['export_markdown', { output_dir: 123 }],
            ['export_markdown', { output_dir: '   ' }],
            ['export_markdown', { output_dir: './.test-output/e2e-stdio-io', workspace_id: '   ' }],
            ['export_markdown', { output_dir: './.test-output/e2e-stdio-io', path: './.test-output/e2e-stdio-other' }],
            ['import_markdown', {}],
            ['import_markdown', { source_dir: 123 }],
            ['import_markdown', { source_dir: '   ' }],
            ['import_markdown', { source_dir: './.test-output/e2e-stdio-io', workspace_id: '   ' }],
            ['import_external', {}],
            ['import_external', { source_dir: 123, source_format: 'notion' }],
            ['import_external', { source_dir: './.test-output/e2e-stdio-io', source_format: 123 }],
            ['import_external', { source_dir: './.test-output/e2e-stdio-io', source_format: 'invalid' }],
            ['import_external', { source_dir: './.test-output/e2e-stdio-io', source_format: 'notion', workspace_id: '   ' }],
            ['link_entries', {}],
            ['link_entries', { from_entry_id: 'abc', to_entry_id: 1, workspace_id: 'memory-journal-mcp', project_number: 5 }],
            ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspace_id: '   ' }],
            ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspace_id: '*' }],
            ['link_entries', { from_entry_id: 1, to_entry_id: 2, description: 'A'.repeat(2001), workspace_id: 'memory-journal-mcp', project_number: 5 }],
            ['link_entries', { from_entry_id: 1, to_entry_id: 2, unknown_key_xyz: 123 }],
            ['visualize_relationships', { entry_id: 'abc' }],
            ['visualize_relationships', { workspace_id: '   ' }],
            ['visualize_relationships', { depth: 4 }],
            ['visualize_relationships', { limit: 0 }],
            ['visualize_relationships', { tags: [] }],
            ['visualize_relationships', { tags: ['   '] }],
            ['visualize_relationships', { tags: ['a'.repeat(101)] }],
            ['visualize_relationships', { q: 'a'.repeat(501) }],
            ['visualize_relationships', { unknown_key_xyz: 123 }],
            ['get_commit_history', { workspace_id: '   ' }],
            ['get_commit_history', { repo: '' }],
            ['get_commit_history', { repo: 'memory-journal-mcp', maxCount: 'abc' }],
            ['get_commit_history', { repo: 'memory-journal-mcp', maxCount: 10001 }],
            ['get_commit_history', { repo: 'memory-journal-mcp', maxCount: 2, max_count: 5 }],
            ['get_commit_history', { repo: 'memory-journal-mcp', sortBy: 'date', sort_by: 'impact' }],
            ['get_commit_history', { repo: 'memory-journal-mcp', techDebtAudit: true, tech_debt_audit: false }],
            ['get_commit_history', { repo: 'memory-journal-mcp', ref: 123 }],
            ['get_commit_history', { repo: 'memory-journal-mcp', uncommitted: 'true' }],
            ['get_commit_history', { repo: 'memory-journal-mcp', path: '../../etc/passwd' }],
            ['get_commit_history', { repo: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_release_info', { workspace_id: '   ' }],
            ['get_release_info', { repo: 'memory-journal-mcp', ref: 123 }],
            ['get_release_info', { repo: 'memory-journal-mcp', ref: '--exec=id' }],
            ['get_release_info', { repo: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['search_commits', {}],
            ['search_commits', { repo: 'memory-journal-mcp', query: '   ' }],
            ['search_commits', { repo: 'memory-journal-mcp', query: 123 }],
            ['search_commits', { workspace_id: '   ', query: 'feat' }],
            ['search_commits', { repo: 'memory-journal-mcp', query: 'feat', maxCount: 'abc' }],
            ['search_commits', { repo: 'memory-journal-mcp', query: 'feat', maxCount: 2, max_count: 5 }],
            ['search_commits', { repo: 'memory-journal-mcp', query: 'feat', sortBy: 'date', sort_by: 'impact' }],
            ['search_commits', { repo: 'memory-journal-mcp', query: 'feat', unknown_key_xyz: 123 }],
            ['analyze_commit_patterns', { workspace_id: '   ' }],
            ['analyze_commit_patterns', { workspace_id: 123 }],
            ['analyze_commit_patterns', { repo: '' }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', maxCount: 0 }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', maxCount: 10001 }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', maxCount: 'abc' }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', maxCount: 2, max_count: 5 }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', maxCount: 2, limit: 5 }],
            ['analyze_commit_patterns', { repo: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_unreleased_commits', { workspace_id: '   ' }],
            ['get_unreleased_commits', { repo: '' }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', maxCount: 0 }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', maxCount: 5001 }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', maxCount: 'abc' }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', maxCount: 2, max_count: 5 }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', summary: 'true' }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', ref: '--exec=id' }],
            ['get_unreleased_commits', { repo: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['check_entry_staleness', { workspace_id: '   ' }],
            ['check_entry_staleness', { workspaceId: '   ' }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', workspaceId: '   ' }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', session_id: '   ' }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', entry_id: 'abc' }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', entry_id: 1, entryId: 2 }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', include_invalidated: 'true' }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', include_invalidated: true, includeInvalidated: false }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', limit: 51 }],
            ['check_entry_staleness', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_github_context', { workspace_id: '   ' }],
            ['get_github_context', { owner: '' }],
            ['get_github_context', { project_number: 0 }],
            ['get_github_context', { workspace_id: 'memory-journal-mcp', path: 'src' }],
            ['get_github_context', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_github_issues', { workspace_id: '   ' }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', limit: 0 }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', limit: 501 }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', limit: 'abc' }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', state: 'invalid' }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', q: 'bug' }],
            ['get_github_issues', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp' }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp', issue_number: 0 }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp', issue_number: 'abc' }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp', issue_number: 1, issue_id: 2 }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp', issue_number: 1, truncate_body: -1 }],
            ['get_github_issue', { workspace_id: 'memory-journal-mcp', issue_number: 1, unknown_key_xyz: 123 }],
            ['get_github_prs', { workspace_id: '   ' }],
            ['get_github_prs', { workspace_id: 'memory-journal-mcp', limit: 'abc' }],
            ['get_github_prs', { workspace_id: 'memory-journal-mcp', state: 'invalid' }],
            ['get_github_prs', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp' }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp', pr_number: 0 }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp', pr_number: 'abc' }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp', pr_number: 1, pr_id: 2 }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp', pr_number: 1, truncate_body: -1 }],
            ['get_github_pr', { workspace_id: 'memory-journal-mcp', pr_number: 1, unknown_key_xyz: 123 }],
            ['get_repo_insights', { workspace_id: '   ' }],
            ['get_repo_insights', { workspace_id: 'memory-journal-mcp', sections: 'invalid' }],
            ['get_repo_insights', { workspace_id: 'memory-journal-mcp', sections: ['stars', 'invalid'] }],
            ['get_repo_insights', { workspace_id: 'memory-journal-mcp', sections: 123 }],
            ['get_repo_insights', { workspace_id: 'memory-journal-mcp', unknown_key_xyz: 123 }],
            ['get_copilot_reviews', {}],
            ['get_copilot_reviews', { workspace_id: 'memory-journal-mcp', pr_number: 0 }],
            ['get_copilot_reviews', { workspace_id: 'memory-journal-mcp', pr_number: 'abc' }],
            ['get_copilot_reviews', { workspace_id: 'memory-journal-mcp', pr_number: 1, pr_id: 2 }],
            ['get_copilot_reviews', { workspace_id: '   ', pr_number: 1 }],
            ['get_copilot_reviews', { workspace_id: 'memory-journal-mcp', pr_number: 1, unknown_key_xyz: 123 }],
            ['get_kanban_board', { workspace_id: '   ', project_number: 5 }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, item_limit: -1 }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, item_limit: 101 }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, item_limit: 1.5 }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, item_limit: 'abc' }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, summary_only: 'true' }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, item_limit: 2, itemLimit: 5 }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, summary_only: false, summaryOnly: true }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, mode: 'invalid' }],
            ['get_kanban_board', { workspace_id: 'memory-journal-mcp', project_number: 5, unknown_key_xyz: 123 }],
        ]
        for (const [toolName, args] of invalidCases) {
            const res = await callToolRaw(client, toolName, args)
            const parsed = parseRawToolPayload(res)
            expect(parsed.rawText, `${toolName} leaked -32602`).not.toContain('-32602')
            expectHandlerError(parsed.payload)
            expect(parsed.payload['code'], `${toolName} (${JSON.stringify(args)}) code`).toBe('VALIDATION_ERROR')
        }

        for (const badName of ['../escape', 'CON']) {
            const res = await callToolRaw(client, 'team_backup', { name: badName })
            const parsed = parseRawToolPayload(res)
            expect(parsed.rawText, `team_backup(${badName}) leaked -32602`).not.toContain('-32602')
            expectHandlerError(parsed.payload)
            expect(parsed.payload['code'], `team_backup(${badName}) code`).toBe('PATH_TRAVERSAL')
            expect(parsed.payload['category'], `team_backup(${badName}) category`).toBe('validation')
        }
    })

    test('stdio progress notifications fire for export_entries and Code Mode mj.reportProgress()', async () => {
        const exportEvents: StdioProgressItem[] = []
        const exportRes = (await callStdioWithProgress(
            client,
            'export_entries',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                format: 'json',
                limit: 5,
            },
            exportEvents
        )) as { isError?: boolean }
        expect(exportRes.isError).toBeFalsy()
        expect(exportEvents.length).toBeGreaterThanOrEqual(2)

        const codeEvents: StdioProgressItem[] = []
        const code = [
            'await mj.reportProgress(0, 3, "Starting workflow...");',
            'await mj.reportProgress(1, 3, "Processing data...");',
            'await mj.reportProgress(2, 3, "Finalizing...");',
            'await mj.reportProgress(3, 3, "Workflow complete");',
            'return { success: true, stepsReported: 4 };',
        ].join('\n')
        const codeRes = (await callStdioWithProgress(
            client,
            'mj_execute_code',
            { code },
            codeEvents
        )) as { isError?: boolean }
        expect(codeRes.isError).toBeFalsy()
        expect(codeEvents.length).toBeGreaterThanOrEqual(3)
    })

    test('stdio batch and team_batch entry pipelines emit progress notifications', async () => {
        const personalEvents: StdioProgressItem[] = []
        const seedPersonal = await callStdioWithProgress(
            client,
            'batch_create_entries',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                entries: [
                    { content: 'Stdio batch 1', entry_type: 'technical_note', project_number: 5 },
                    { content: 'Stdio batch 2', entry_type: 'technical_note', project_number: 5 },
                ],
                auto_index: false,
            },
            personalEvents
        )
        const ids = extractBatchIds(seedPersonal)
        expect(ids).toHaveLength(2)

        await callStdioWithProgress(
            client,
            'batch_update_entries',
            {
                workspace_id: 'memory-journal-mcp',
                updates: ids.map((id) => ({ entry_id: id, content: 'Stdio batch updated' })),
                auto_index: false,
            },
            personalEvents
        )
        await callStdioWithProgress(
            client,
            'batch_delete_entries',
            { workspace_id: 'memory-journal-mcp', entry_ids: ids },
            personalEvents
        )
        expect(personalEvents.length).toBeGreaterThanOrEqual(6)

        const teamEvents: StdioProgressItem[] = []
        const seedTeam = await callStdioWithProgress(
            client,
            'team_batch_create_entries',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                entries: [
                    { content: 'Stdio team batch 1', entry_type: 'technical_note', project_number: 5 },
                    { content: 'Stdio team batch 2', entry_type: 'technical_note', project_number: 5 },
                ],
                auto_index: false,
            },
            teamEvents
        )
        const teamIds = extractBatchIds(seedTeam)
        expect(teamIds).toHaveLength(2)

        await callStdioWithProgress(
            client,
            'team_batch_update_entries',
            {
                workspace_id: 'memory-journal-mcp',
                updates: teamIds.map((id) => ({ entry_id: id, content: 'Stdio team batch updated' })),
                auto_index: false,
            },
            teamEvents
        )
        await callStdioWithProgress(
            client,
            'team_batch_delete_entries',
            { workspace_id: 'memory-journal-mcp', project_number: 5, entry_ids: teamIds },
            teamEvents
        )
        expect(teamEvents.length).toBeGreaterThanOrEqual(6)
    })

    test('stdio audit-trust tools reject boundary, alias-conflict, blank-scope, and type-mismatch inputs without -32602 leakage', async () => {
        const badCalls: Array<[string, Record<string, unknown>]> = [
            ['record_audit_run', {}],
            [
                'record_audit_run',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    audit_kind: 'code-quality',
                    kind: 'security',
                    head_sha: 'abcdef1',
                    pass_count: 2,
                    outcome: 'converged',
                },
            ],
            [
                'record_audit_run',
                {
                    workspace_id: '   ',
                    project_number: 5,
                    audit_kind: 'code-quality',
                    head_sha: 'abcdef1',
                    pass_count: 2,
                    outcome: 'converged',
                },
            ],
            [
                'record_audit_run',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    audit_kind: 'code-quality',
                    head_sha: 'abcdef1',
                    pass_count: 1,
                    outcome: 'converged',
                },
            ],
            ['get_audit_trust', { workspace_id: 123 }],
            ['get_audit_trust', { workspace_id: 'memory-journal-mcp', paths: ['../etc/passwd'] }],
            ['list_audit_runs', { workspace_id: 'memory-journal-mcp', audit_kind: 123 }],
            ['list_audit_runs', { workspace_id: 'memory-journal-mcp', limit: 501 }],
        ]
        for (const [toolName, args] of badCalls) {
            const raw = await callToolRaw(client, toolName, args)
            const { rawText, payload } = parseRawToolPayload(raw)
            expect(rawText, `${toolName} leaked -32602`).not.toContain('-32602')
            expectHandlerError(payload)
            expect(payload['code']).toBe('VALIDATION_ERROR')
        }
    })
})
