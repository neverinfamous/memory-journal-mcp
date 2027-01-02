/**
 * Regression tests for Pass 195 security audit remediation (`M1`, `M2`, `M4`, `M5`, `L1`, `L3`-`L6`).
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { preserveControlFlagAlias } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { parseAllowedIoRootsOption } from '../../src/cli/server-options-parsers.js'
import { healAnchorsField } from '../../src/handlers/tools/schemas/hallucination-healer-anchors.js'
import { fetchCommits } from '../../src/handlers/tools/git-commit-helpers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { buildStatsSnippet } from '../../src/handlers/prompts/optimizer-snippets.js'
import { getPrompt } from '../../src/handlers/prompts/index.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

describe('audit-pass195-security', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('M1: preserves conflicting nested control flag when outer canonical and secondary match', () => {
        const result: Record<string, unknown> = { use_test_db: false, useTestDb: false }
        preserveControlFlagAlias(
            result,
            { kind: 'usetestdb', canonical: 'use_test_db', secondary: 'useTestDb' },
            true
        )
        expect(result['use_test_db']).toBe(false)
        expect(result['useTestDb']).toBe(true)

        const wrapped = convertKeysToSnakeCase({
            use_test_db: false,
            useTestDb: false,
            entry: { use_test_db: true, content: 'x' },
        }) as Record<string, unknown>
        expect(wrapped['use_test_db']).toBe(false)
        expect(wrapped['useTestDb']).toBe(true)
    })

    it('L1: retains conflicting relationship alias keys so strict Zod fails closed', () => {
        const res = convertKeysToSnakeCase({
            relationships: [
                {
                    targetId: 1,
                    to_entry_id: 2,
                    relationType: 'references',
                    relationship_type: 'caused',
                },
            ],
        }) as { relationships: Record<string, unknown>[] }
        expect(res.relationships[0]?.['targetId']).toBe(1)
        expect(res.relationships[0]?.['to_entry_id']).toBe(2)
        expect(res.relationships[0]?.['relationType']).toBe('references')
        expect(res.relationships[0]?.['relationship_type']).toBe('caused')

        const clean = convertKeysToSnakeCase({
            relationships: [{ targetId: 1, to_entry_id: 1, relationType: 'references', relationship_type: 'references' }],
        }) as { relationships: Record<string, unknown>[] }
        expect(clean.relationships[0]?.['targetId']).toBe(1)
        expect('to_entry_id' in (clean.relationships[0] ?? {})).toBe(false)
        expect('relationship_type' in (clean.relationships[0] ?? {})).toBe(false)

        const twoAliases = convertKeysToSnakeCase({
            relationships: [{ to_entry_id: 2, target_id: 3 }],
        }) as { relationships: Record<string, unknown>[] }
        expect(twoAliases.relationships[0]?.['targetId']).toBe(3)
        expect(twoAliases.relationships[0]?.['to_entry_id']).toBe(2)
    })

    it('M2: rejects unsafe Win32/null-byte path syntax in parseAllowedIoRootsOption', () => {
        const unsafe = [
            ['\\\\server\\share\\dir'],
            ['\\\\?\\C:\\safe'],
            ['C:\\dir\\file:stream'],
            ['C:\\safe\0evil'],
            ['C:\\CON\\dir'],
            ['C:\\safe.\\dir'],
        ]
        for (const roots of unsafe) {
            expect(() => parseAllowedIoRootsOption(roots)).toThrow(/Invalid path syntax in ALLOWED_IO_ROOTS/)
        }
    })

    it('M4: redacts raw host cwd in mapGitExecError under networkTransport', async () => {
        const hostDir = 'C:\\secret-host-path\\not-a-repo'
        await expect(
            requestContextStorage.run({ networkTransport: true }, () =>
                fetchCommits({ maxCount: 5 }, hostDir)
            )
        ).rejects.toSatisfy((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err)
            return !msg.includes('secret-host-path')
        })
    })

    it('M5: preserves own __proto__ key on null-proto rebuilt anchor object', () => {
        const payload = JSON.parse(
            '{"anchors":[{"anchor_path":"src/a.ts","__proto__":{"polluted":true}}]}'
        ) as Record<string, unknown>
        healAnchorsField(payload)
        const anchors = payload['anchors'] as Record<string, unknown>[]
        const item = anchors[0]!
        expect(Object.getPrototypeOf(item)).toBeNull()
        expect(Object.hasOwn(item, '__proto__')).toBe(true)
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    })

    it('L3: sanitizes invalid default workspace name in repo-map error', () => {
        const src = readFileSync('src/handlers/resources/repo-map/index.ts', 'utf8')
        expect(src).toContain("`Invalid repository name '${sanitizeDisplayIdentifier(ws, 64)}' for memory://repo-map.`")
        expect(src).not.toContain("`Invalid repository name '${ws}' for memory://repo-map.`")
    })

    it('L4/L5: escapes backslash before pipe and uses null-proto count maps in optimizer-snippets', () => {
        const fakeDb = {
            getStatistics: () => ({
                totalEntries: 10,
                entriesByType: JSON.parse('{"technical_note":5,"__proto__":99}'),
                relationshipBreakdown: JSON.parse('{"references":3,"__proto__":1}'),
                projectBreakdown: [
                    { name: 'proj\\|split\x1b[31m', project_number: 1, entry_count: 2 },
                ],
            }),
            getTotalRelationshipCount: () => 3,
        } as unknown as IDatabaseAdapter
        const snippet = buildStatsSnippet(fakeDb, '*', undefined)
        expect(snippet).toContain('proj\\\\\\|split')
        expect(snippet).not.toContain('\x1b')
    })

    it('L6: rejects unexpected arguments in cms-rem-supervisor handler', async () => {
        const fakeDb = {} as IDatabaseAdapter
        await expect(
            getPrompt('cms-rem-supervisor', { lookbackHours: '24', extraKey: 'boom' }, fakeDb)
        ).rejects.toThrow(/Unexpected argument 'extraKey'/)
    })
})
