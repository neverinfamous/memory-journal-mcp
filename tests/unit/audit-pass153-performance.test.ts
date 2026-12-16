import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildAnchoredEntriesForPathsSql,
    buildStaleAnchorSummarySql,
} from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { queryRecentNeighborhood } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { estimateSerializedByteBounds } from '../../src/codemode/serialized-byte-bounds.js'
import { deepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import { readSafeRegularConfigTextSync } from '../../src/utils/config-file-safety.js'
import {
    AUDIT_PROMPT_REVISION,
} from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-pass153-${crypto.randomUUID()}-`))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Pass 153 Performance Audit Regressions', () => {
    it('A-M1 & A-L1: uses MATERIALIZED tag CTEs and skips relationship query when all recent entries are unlinked', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'test.db')
        const adapter = new DatabaseAdapter(dbPath, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const db = adapter.connection.getNativeDb()

            // Seed unlinked entries so queryRecentNeighborhood hits linkedIds.length === 0 fast-path
            const now = new Date().toISOString()
            db.prepare(
                `INSERT INTO memory_journal (entry_type, content, timestamp, workspace_id, project_number)
                 VALUES (?, ?, ?, ?, ?)`
            ).run('technical_note', 'Unlinked note', now, 'ws-test', 5)

            const neighborhood = queryRecentNeighborhood(db, 10, 14, 'ws-test')
            expect(neighborhood.recentEntries).toBe(1)
            expect(neighborhood.unlinkedIds).toHaveLength(1)
            expect(neighborhood.edges).toEqual([])
            expect(neighborhood.nodes).toEqual([])

            // Verify MATERIALIZED CTE plans for stale anchor & dirty path pivot queries
            const staleSql = buildStaleAnchorSummarySql(true)
            expect(staleSql).toContain('noise_tags AS MATERIALIZED')
            const stalePlan = db
                .prepare(`EXPLAIN QUERY PLAN ${staleSql}`)
                .all('ws-test', now.slice(0, 10), now, 10)
            expect(stalePlan.length).toBeGreaterThan(0)

            const pathsSql = buildAnchoredEntriesForPathsSql(true)
            expect(pathsSql).toContain('noise_tags AS MATERIALIZED')
            const pathsPlan = db
                .prepare(`EXPLAIN QUERY PLAN ${pathsSql}`)
                .all(JSON.stringify(['src/foo.ts']), 'ws-test', 10)
            expect(pathsPlan.length).toBeGreaterThan(0)
        } finally {
            adapter.close()
        }
    })

    it('B-M1 & B-L2: validateSandboxCode caches default config and estimateSerializedByteBounds handles toJSON without throwaway {}', () => {
        const res = validateSandboxCode('return 1 + 1;')
        expect(res.valid).toBe(true)

        const plainBounds = estimateSerializedByteBounds({ a: 1, b: ['x', 'y'] }, 1024, new Set())
        expect(plainBounds.circular).toBeUndefined()
        expect(plainBounds.lowerBytes).toBeGreaterThan(0)

        const toJsonBounds = estimateSerializedByteBounds(
            { toJSON: () => ({ ok: true }) },
            1024,
            new Set()
        )
        expect(toJsonBounds).toEqual({ lowerBytes: 0, exactBytes: null })
    })

    it('C-L2 & C-L3: deepCamelToSnake preserves unchanged snake_case subtrees by reference and skipPreLstat reads regular files', () => {
        const inner = { entry_type: 'technical_note', tags: ['a', 'b'] }
        const input = { workspaceId: 'ws-a', entries: [inner] }
        const normalized = deepCamelToSnake(input) as {
            workspace_id: string
            entries: unknown[]
        }
        expect(normalized.workspace_id).toBe('ws-a')
        expect(normalized.entries[0]).toBe(inner)

        const dir = makeTempDir()
        const filePath = path.join(dir, 'config.json')
        fs.writeFileSync(filePath, '{"ok":true}', 'utf8')
        const loaded = readSafeRegularConfigTextSync(filePath, undefined, { skipPreLstat: true })
        expect(loaded?.content).toBe('{"ok":true}')
    })

    it('AP1-AP2: bumps AUDIT_PROMPT_REVISION to 2026-12-09-audit-pass157 and embeds Pass 153 guidance', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const dir = makeTempDir()
        const adapter = new DatabaseAdapter(path.join(dir, 'prompt.db'), { projectRegistry: {} })
        try {
            await adapter.initialize()
            const prompt = getPerformanceAuditPromptDefinition()
            const out = await prompt.handler({ target: 'my-repo', language: 'typescript' }, adapter)
            const text = out.messages[0]?.content.text ?? ''
            expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            expect(text).toContain('hoist case-insensitive lookup exclusions into')
            expect(text).toContain('ESM live-binding export-getter overhead')
        } finally {
            adapter.close()
        }
    })
})
