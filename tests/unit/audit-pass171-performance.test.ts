import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { stripCommentsAndStrings } from '../../src/codemode/security-stripper.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { healCodeModeScriptWithMeta } from '../../src/handlers/tools/codemode/code-healer.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { formatSingleCompactOrTruncatedEntry } from '../../src/handlers/tools/search/result-enrichment.js'
import { formatCompactEntryPayload } from '../../src/handlers/tools/core/create-entry-helpers.js'
import { queryEntryIdsByCommitShas } from '../../src/database/sqlite-adapter/graph-pivots-commits.js'
import { queryNeighborSummariesForEntries } from '../../src/database/sqlite-adapter/neighbor-summaries.js'

describe('Pass 171 Performance Audit Regressions', () => {
    it('materializes valid_anchors in neighbor summaries and prefix7 in commit SHA lookups', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-p171-${process.pid}-${Date.now()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const db = (
                adapter as unknown as {
                    connection: { getNativeDb: () => import('better-sqlite3').Database }
                }
            ).connection.getNativeDb()
            const e1 = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Alpha decision entry with commit sha',
                entryType: 'project_decision',
                tags: ['arch'],
                autoContext: JSON.stringify({ commits: ['a1b2c3d4e5f6'] }),
            })
            const e2 = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Beta entry linked to alpha',
                entryType: 'technical_note',
                tags: ['commit-narrative'],
            })
            adapter.linkEntries(e1.id, e2.id, 'references', undefined, 'ws-a')

            const neighbors = queryNeighborSummariesForEntries(db, [e1.id], {
                workspaceId: 'ws-a',
                projectNumber: 1,
                maxPerEntry: 5,
            })
            expect(neighbors.get(e1.id)?.length).toBe(1)
            expect(neighbors.get(e1.id)?.[0]?.id).toBe(e2.id)

            const shaMap = queryEntryIdsByCommitShas(db, ['a1b2c3d'], 'ws-a')
            expect(shaMap.get('a1b2c3d')).toBe(e1.id)

            const filtered = adapter.getRecentEntries(10, undefined, 'timestamp', undefined, false, 'ws-a', 1, 0, [
                'commit-narrative',
            ])
            expect(filtered.entries.map((e) => e.id)).toEqual([e1.id])

            const ftsBlended = adapter.searchEntries('Alpha decision', {
                workspaceId: 'ws-a',
                sortBy: 'blended',
                excludeTags: ['commit-narrative'],
                limit: 10,
            })
            expect(ftsBlended.entries.map((e) => e.id)).toEqual([e1.id])
        } finally {
            adapter.close()
            for (const s of ['', '-wal', '-shm']) {
                try {
                    if (fs.existsSync(tmpDb + s)) fs.unlinkSync(tmpDb + s)
                } catch {
                    // ignore cleanup
                }
            }
        }
    })

    it('preserves security-stripper optional chaining, code-healer pre-guards, and byte bounds', () => {
        const stripped = stripCommentsAndStrings('const x = obj?.[0]; const y = obj?.foo; // cmt\nreturn x ?? y;')
        expect(stripped).toContain('obj?.[0]')
        expect(stripped).toContain('obj?.foo')
        expect(stripped).not.toContain('cmt')

        expect(validateSandboxCode('return 1 + 1;').valid).toBe(true)
        const healed = healCodeModeScriptWithMeta('export default async function() { return 42; }')
        expect(healed.code).not.toContain('export default')

        const byteErr = checkSerializedByteLimit({ ok: 'ascii', uni: 'ééé' }, 1024, 'too big')
        expect(byteErr).toBeNull()
        const overErr = checkSerializedByteLimit({ ok: 'a'.repeat(500) }, 100, 'too big')
        expect(overErr).toBeDefined()
    })

    it('preserves lazy WeakSet cycle detection and compact payload formatting without synthetic source', () => {
        expect(exceedsMaxToolInputElements({ limit: 10, ws: 'default' }, 10)).toBe(false)
        const cyclic: Record<string, unknown> = { a: 1 }
        cyclic['self'] = cyclic
        expect(exceedsMaxToolInputElements(cyclic, 100)).toBe(false)

        const formatted = formatCompactEntryPayload(
            { id: 1, content: 'hello world', timestamp: '2026-01-01T00:00:00.000Z', sessionId: null },
            true,
            5
        )
        expect(Object.hasOwn(formatted, 'source')).toBe(false)
        expect(Object.hasOwn(formatted, 'sessionId')).toBe(false)
        expect(formatted['truncated']).toBe(true)

        const withSource = formatSingleCompactOrTruncatedEntry(
            { id: 2, content: 'abc', timestamp: '2026-01-01T00:00:00.000Z', source: 'personal' },
            { compact: true }
        )
        expect(withSource['source']).toBe('personal')
    })
})
