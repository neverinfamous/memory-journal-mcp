/**
 * Workstream B Verification — Code-Point-Safe UTF-8 Byte Truncation (`max_content_bytes`):
 * - `utf8ByteLength` & `truncateUtf8BytesSafe` across ASCII, 2-byte, 3-byte CJK, 4-byte emoji, and unpaired surrogates
 * - `applyCompactAndTruncation` 3-byte `'…'` reservation, single ellipsis, and true `contentLength` preservation
 * - Handler & alias parity (`max_content_bytes` / `maxContentBytes`, `50..150_000`, conflict rejection) across
 *   `search_entries`, `search_by_date_range`, `team_search`, and `cross_team_search`
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { closeCrossTeamAdapters } from '../../src/handlers/tools/search/cross-team.js'
import { applyCompactAndTruncation } from '../../src/handlers/tools/search/result-enrichment.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { truncateUtf8BytesSafe, utf8ByteLength } from '../../src/utils/utf8-budget.js'

function asRecord(val: unknown): Record<string, unknown> {
    return isRecord(val) ? val : {}
}

describe('UTF-8 byte budget helpers and search max_content_bytes truncation', () => {
    it('computes exact UTF-8 byte lengths and truncates safely on code-point boundaries', () => {
        const samples = [
            '',
            'plain ascii text 12345',
            'Café résumé naïve — Привет мир',
            '日本語のテキストと中文漢字テスト',
            '🚀🔥🧪✨👨‍👩‍👧‍👦 astral emoji mix 日本語 café',
        ]
        for (const s of samples) {
            expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s, 'utf8'))
        }

        // Unpaired high/low surrogates count as 3 UTF-8 bytes (U+FFFD replacement) without splitting valid pairs
        const unpairedHigh = `A\uD800B`
        const unpairedTrailing = `A\uD83D`
        expect(utf8ByteLength(unpairedHigh)).toBe(Buffer.byteLength(unpairedHigh, 'utf8'))
        expect(utf8ByteLength(unpairedTrailing)).toBe(Buffer.byteLength(unpairedTrailing, 'utf8'))

        // NaN maxBytes must clamp fail-closed to empty string instead of returning untruncated value
        expect(truncateUtf8BytesSafe('abc', Number.NaN)).toBe('')

        const multiByte = '🚀'.repeat(25) // 25 * 4 = 100 UTF-8 bytes (50 UTF-16 code units)
        for (const budget of [0, 1, 3, 4, 7, 8, 50, 51, 99, 100, 120]) {
            const out = truncateUtf8BytesSafe(multiByte, budget)
            expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(budget)
            // Must never produce U+FFFD replacement characters from split surrogate pairs
            expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out)
        }
    })

    it('reserves 3 UTF-8 bytes for ellipsis, emits at most one ellipsis, and preserves original contentLength', () => {
        const emojiBody = `token ${'日本語🚀'.repeat(30)}` // multi-byte CJK + 4-byte emoji
        const originalCharLength = emojiBody.length

        // compact: true alone preserves legacy 300-char behavior
        const compactOnly = applyCompactAndTruncation(
            [
                {
                    id: 1,
                    content: 'x'.repeat(350),
                    timestamp: '2026-12-08T00:00:00.000Z',
                    source: 'personal',
                    deletedAt: null,
                },
            ],
            { compact: true }
        )
        expect(compactOnly[0]?.content).toBe(`${'x'.repeat(300)}…`)
        expect(compactOnly[0]?.['truncated']).toBe(true)
        expect(compactOnly[0]?.['contentLength']).toBe(350)
        expect(Object.hasOwn(compactOnly[0] ?? {}, 'deletedAt')).toBe(false)

        // maxContentBytes strictly enforces Buffer.byteLength(content, 'utf8') <= maxContentBytes (including 3-byte '…')
        for (const maxContentBytes of [50, 51, 52, 53, 64, 97]) {
            const [item] = applyCompactAndTruncation(
                [
                    {
                        id: 2,
                        content: emojiBody,
                        timestamp: '2026-12-08T00:00:00.000Z',
                        source: 'personal',
                    },
                ],
                { maxContentBytes }
            )
            expect(item).toBeDefined()
            const content = item?.content ?? ''
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(maxContentBytes)
            expect(content.endsWith('…')).toBe(true)
            expect(content.endsWith('……')).toBe(false)
            expect(item?.['truncated']).toBe(true)
            expect(item?.['contentLength']).toBe(originalCharLength)
        }

        // Combined maxContentChars + maxContentBytes applies tighter bound with single '…'
        const [combined] = applyCompactAndTruncation(
            [
                {
                    id: 3,
                    content: emojiBody,
                    timestamp: '2026-12-08T00:00:00.000Z',
                    source: 'personal',
                },
            ],
            { compact: true, maxContentChars: 80, maxContentBytes: 60 }
        )
        expect(Buffer.byteLength(combined?.content ?? '', 'utf8')).toBeLessThanOrEqual(60)
        expect((combined?.content ?? '').endsWith('…')).toBe(true)
        expect((combined?.content ?? '').endsWith('……')).toBe(false)
        expect(combined?.['contentLength']).toBe(originalCharLength)
    })

    it('supports max_content_bytes, maxContentBytes alias, bounds (50..150000), and conflict rejection across all 4 search tools', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-utf8-search-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const teamDbPath = path.join(tmpDir, 'team-alpha.db')

        const db = new DatabaseAdapter(':memory:')
        const teamDb = new DatabaseAdapter(teamDbPath)
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        try {
            const richText = `utf8budgetanchor ${'日本語テスト🚀🔥'.repeat(25)}`
            db.createEntry({
                content: richText,
                entryType: 'technical_note',
                workspaceId: 'utf8-ws',
                projectNumber: 5,
            })
            teamDb.createEntry({
                content: richText,
                entryType: 'technical_note',
                workspaceId: 'utf8-ws',
                projectNumber: 5,
            })

            const config = {
                defaultWorkspaceId: 'utf8-ws',
                defaultProjectNumber: 5,
                projectRegistry: {
                    'utf8-ws': { path: tmpDir, project_number: 5 },
                },
                teamDbPaths: { alpha: teamDbPath },
                runtime: new ServerRuntime(),
            }

            // 1. search_entries (snake_case & camelCase string integer coercion)
            const s1 = asRecord(
                await callTool(
                    'search_entries',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        query: 'utf8budgetanchor',
                        max_content_bytes: 64,
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(s1['success']).toBe(true)
            const s1Entry = asRecord((s1['entries'] as unknown[])[0])
            expect(Buffer.byteLength(String(s1Entry['content']), 'utf8')).toBeLessThanOrEqual(64)
            expect(s1Entry['truncated']).toBe(true)
            expect(s1Entry['contentLength']).toBe(richText.length)

            const s1Alias = asRecord(
                await callTool(
                    'search_entries',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        query: 'utf8budgetanchor',
                        maxContentBytes: '72',
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(s1Alias['success']).toBe(true)
            const s1AliasEntry = asRecord((s1Alias['entries'] as unknown[])[0])
            expect(Buffer.byteLength(String(s1AliasEntry['content']), 'utf8')).toBeLessThanOrEqual(
                72
            )

            // 2. search_by_date_range
            const s2 = asRecord(
                await callTool(
                    'search_by_date_range',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        start_date: '2020-01-01',
                        end_date: '2035-12-31',
                        max_content_bytes: 60,
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(s2['success']).toBe(true)
            const s2Entry = asRecord((s2['entries'] as unknown[])[0])
            expect(Buffer.byteLength(String(s2Entry['content']), 'utf8')).toBeLessThanOrEqual(60)

            // 3. team_search
            const s3 = asRecord(
                await callTool(
                    'team_search',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        query: 'utf8budgetanchor',
                        max_content_bytes: 58,
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(s3['success']).toBe(true)
            const s3Entry = asRecord((s3['entries'] as unknown[])[0])
            expect(Buffer.byteLength(String(s3Entry['content']), 'utf8')).toBeLessThanOrEqual(58)

            // 4. cross_team_search
            const s4 = asRecord(
                await callTool(
                    'cross_team_search',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        query: 'utf8budgetanchor',
                        max_content_bytes: 56,
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(s4['success']).toBe(true)
            const s4Entry = asRecord((s4['entries'] as unknown[])[0])
            expect(Buffer.byteLength(String(s4Entry['content']), 'utf8')).toBeLessThanOrEqual(56)

            // Bounds (< 50, > 150000) and conflicting snake/camel aliases fail closed
            const invalidCalls: Array<[string, Record<string, unknown>]> = [
                [
                    'search_entries',
                    { workspace_id: 'utf8-ws', query: 'utf8budgetanchor', max_content_bytes: 49 },
                ],
                [
                    'search_entries',
                    {
                        workspace_id: 'utf8-ws',
                        query: 'utf8budgetanchor',
                        max_content_bytes: 150_001,
                    },
                ],
                [
                    'search_entries',
                    {
                        workspace_id: 'utf8-ws',
                        query: 'utf8budgetanchor',
                        max_content_bytes: 60,
                        maxContentBytes: 120,
                    },
                ],
                [
                    'team_search',
                    {
                        workspace_id: 'utf8-ws',
                        query: 'utf8budgetanchor',
                        max_content_bytes: 60,
                        maxContentBytes: 120,
                    },
                ],
                [
                    'cross_team_search',
                    {
                        workspace_id: 'utf8-ws',
                        project_number: 5,
                        query: 'utf8budgetanchor',
                        max_content_bytes: 49,
                    },
                ],
            ]
            for (const [toolName, args] of invalidCalls) {
                const res = asRecord(
                    await callTool(toolName, args, db, undefined, undefined, config, undefined, teamDb)
                )
                expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        } finally {
            closeCrossTeamAdapters()
            teamDb.close()
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
