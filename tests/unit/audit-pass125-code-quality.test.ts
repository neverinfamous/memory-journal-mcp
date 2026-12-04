import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Database } from 'better-sqlite3'
import {
    createChildProcessShims,
    createFetchShim,
    createSandboxProcessObject,
} from '../../src/codemode/worker/sandbox-process-shims.js'
import { isFilterEffectivelyReadOnly, parseToolFilter } from '../../src/filtering/tool-filter.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { rebuildIndex } from '../../src/vector/vector-search-manager/rebuild.js'
import { searchSimilarEntriesById } from '../../src/vector/vector-search-manager/candidate-search.js'
import { HEAD_CHUNK_WEIGHT, meanPoolAndNormalize } from '../../src/vector/vector-search-manager/chunk-pooling.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/manager.js'
import { wireCrossGroupAliasesHelper } from '../../src/codemode/api/cross-group-aliases.js'
import {
    extractDeterministicFileLabel,
    parseStaticTreeLabels,
} from '../../src/handlers/resources/repo-map/labels.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { resolveToolCallAuditScope } from '../../src/audit/audit-file-helpers.js'
import { classifyQuery } from '../../src/handlers/tools/search/auto.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import { ValidationError } from '../../src/types/errors.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

describe('Pass 125 Code-Quality Audit Regressions', () => {
    let savedEncKey: string | undefined
    let savedDbEncKey: string | undefined
    const tempDirs: string[] = []

    function makeTempDir(prefix: string): string {
        const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        tempDirs.push(dir)
        return dir
    }

    beforeEach(() => {
        savedEncKey = process.env['MJ_DB_ENCRYPTION_KEY']
        savedDbEncKey = process.env['DB_ENCRYPTION_KEY']
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''
        process.env['DB_ENCRYPTION_KEY'] = ''
    })

    afterEach(() => {
        vi.restoreAllMocks()
        if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
        else delete process.env['MJ_DB_ENCRYPTION_KEY']
        if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
        else delete process.env['DB_ENCRYPTION_KEY']
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('H1: freezes all pooled-worker function properties on process and child_process shims', () => {
        const proc = createSandboxProcessObject()
        const cp = createChildProcessShims()
        const fetchShim = createFetchShim()

        expect(Object.isFrozen(proc)).toBe(true)
        expect(Object.isFrozen(proc['exit'])).toBe(true)
        expect(Object.isFrozen(cp)).toBe(true)
        expect(Object.isFrozen(cp['execSync'])).toBe(true)
        expect(Object.isFrozen(cp['spawnSync'])).toBe(true)
        expect(Object.isFrozen(cp['exec'])).toBe(true)
        expect(Object.isFrozen(cp['spawn'])).toBe(true)
        expect(Object.isFrozen(fetchShim)).toBe(true)

        const exitFn = proc['exit']
        expect(typeof exitFn).toBe('function')
        if (typeof exitFn === 'function') {
            expect(Reflect.set(exitFn, 'leaked', 'secret-a')).toBe(false)
            expect(Reflect.get(exitFn, 'leaked')).toBeUndefined()
        }
        const execSyncFn = cp['execSync']
        expect(typeof execSyncFn).toBe('function')
        if (typeof execSyncFn === 'function') {
            expect(Reflect.set(execSyncFn, 'leaked', 'secret-b')).toBe(false)
            expect(Reflect.get(execSyncFn, 'leaked')).toBeUndefined()
        }
    })

    it('M1: includes create_github_project in MUTATING_NON_EXEMPT_TOOLS and write group', () => {
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly,+create_github_project'))).toBe(false)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('create_github_project'))).toBe(false)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly'))).toBe(true)
        expect(parseToolFilter('write').enabledTools.has('create_github_project')).toBe(true)
    })

    it('M2: rebuilds fts_trigram alongside fts_content during executeDataLifecycle FTS corruption recovery', async () => {
        const dbPath = path.join(makeTempDir('mj-p125-fts'), 'test.db')
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            const oldTs = '2020-01-01T00:00:00.000Z'
            const oldEntry = adapter.createEntry({
                content: 'OldEntryWithTrigramTokenAlpha',
                entryType: 'technical_note',
            })
            const keepEntry = adapter.createEntry({
                content: 'KeepEntryWithTrigramTokenBeta',
                entryType: 'technical_note',
            })
            db.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(oldTs, oldEntry.id)

            // Empty both FTS indexes so the DELETE/UPDATE trigger throws SQLITE_CORRUPT_VTAB and
            // verify rebuildFtsContentIndex repopulates fts_trigram alongside fts_content.
            db.exec("INSERT INTO fts_content(fts_content) VALUES ('delete-all')")
            db.exec("INSERT INTO fts_trigram(fts_trigram) VALUES ('delete-all')")

            const result = adapter.executeDataLifecycle({
                archiveOlderThanDays: 0,
                pruneOlderThanDays: 1,
                hardDeleteOlderThanDays: 0,
                importanceThreshold: 1,
                dryRun: false,
            })
            expect(result.prunedCount).toBe(1)
            const hits = adapter.searchEntries('TrigramTokenBeta', { limit: 5 })
            expect(hits.matchStrategy).toBe('trigram')
            expect(hits.entries.map((e) => e.id)).toEqual([keepEntry.id])
            expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
            expect(db.pragma('foreign_key_check')).toEqual([])
        } finally {
            adapter.close()
        }
    })

    it('M3 & L1: applies HEAD_CHUNK_WEIGHT chunk pooling in rebuild.ts embedEntry and candidate-search backfill', async () => {
        const dbPath = path.join(makeTempDir('mj-p125-vec'), 'vec.db')
        const adapter = new DatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const longBody = Array.from({ length: 24 }, (_, i) => `Section ${String(i)} ` + 'token '.repeat(25)).join('\n\n')
            const entry = adapter.createEntry({
                content: longBody,
                entryType: 'technical_note',
                tags: ['vector'],
                anchors: [{ anchorPath: 'src/vector/test.ts', anchorType: 'file' }],
            })

            let callCount = 0
            const chunkVecs: Float32Array[] = []
            const customGen = async (text: string): Promise<Float32Array> => {
                callCount += 1
                const v = new Float32Array(384)
                if (text.includes('[Anchors: src/vector/test.ts]')) {
                    v[0] = 1
                } else {
                    v[1] = 1
                }
                chunkVecs.push(v)
                return await Promise.resolve(v)
            }

            // M3: rebuildIndex (single remainder entry -> embedEntry path)
            adapter.createVecTable(384)
            const mgr = new VectorSearchManager(adapter, { modelName: 'test-model' })
            vi.spyOn(mgr, 'generateEmbedding').mockImplementation(customGen)
            vi.spyOn(mgr, 'hasCustomEmbeddingGenerator').mockReturnValue(true)
            const rebuildRes = await rebuildIndex(mgr, adapter, undefined, { force: true, batchSize: 10 })
            expect(rebuildRes.indexed).toBe(1)
            expect(callCount).toBeGreaterThan(1)

            const expectedVec = meanPoolAndNormalize(chunkVecs, 384, HEAD_CHUNK_WEIGHT)
            const stored = adapter.getVector(entry.id)
            expect(stored).not.toBeNull()
            expect(stored?.[0]).toBeCloseTo(expectedVec[0] ?? 0, 5)
            expect(stored?.[1]).toBeCloseTo(expectedVec[1] ?? 0, 5)

            // L1: searchSimilarEntriesById backfill path includes anchors + HEAD_CHUNK_WEIGHT
            adapter.deleteVector(entry.id)
            const backfillVecs: Float32Array[] = []
            await searchSimilarEntriesById(
                adapter,
                async (text: string) => {
                    const v = new Float32Array(384)
                    if (text.includes('[Anchors: src/vector/test.ts]')) v[0] = 1
                    else v[1] = 1
                    backfillVecs.push(v)
                    return await Promise.resolve(v)
                },
                entry.id,
                5,
                0.1,
                'default',
                undefined,
                undefined,
                384
            )
            const backfilled = adapter.getVector(entry.id)
            const expectedBackfill = meanPoolAndNormalize(backfillVecs, 384, HEAD_CHUNK_WEIGHT)
            expect(backfilled?.[0]).toBeCloseTo(expectedBackfill[0] ?? 0, 5)
            expect(backfilled?.[1]).toBeCloseTo(expectedBackfill[1] ?? 0, 5)
        } finally {
            adapter.close()
        }
    })

    it('M4: does not fall through to applyFuzzyFallback on exhausted paginated search (offset > 0)', async () => {
        const dbPath = path.join(makeTempDir('mj-p125-fuzzy'), 'fuzzy.db')
        const adapter = new DatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            adapter.createEntry({
                content: 'Unrelated content',
                entryType: 'technical_note',
                tags: ['near1'],
            })
            const res = adapter.searchEntries('NEAR', {
                offset: 10,
                limit: 5,
                fuzzy_match: true,
                auto_correct: true,
            })
            expect(res.entries).toEqual([])
            expect(res.fuzzySuggested).toBeUndefined()
            expect(res.fuzzyCorrected).toBeUndefined()
        } finally {
            adapter.close()
        }
    })

    it('M5: wrapEntryCreatorFn catches ValidationError from enrichEntryRecord and returns structured error', async () => {
        const origCreate = vi.fn().mockResolvedValue({ success: true })
        const core: Record<string, (...args: unknown[]) => Promise<unknown>> = { createEntry: origCreate }
        const emptyGroup: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
        wireCrossGroupAliasesHelper({
            core,
            search: emptyGroup,
            analytics: emptyGroup,
            relationships: emptyGroup,
            io: emptyGroup,
            admin: emptyGroup,
            backup: emptyGroup,
            team: emptyGroup,
            git: emptyGroup,
            registryProvider: () => ({ 'repo-a': { path: '/tmp/repo-a', project_number: 5 } }),
            copyFnSchema: () => undefined,
        })

        const wrapped = core['createEntry']
        expect(wrapped).toBeDefined()
        if (!wrapped) throw new ValidationError('missing wrapper')
        const result = await wrapped({
            content: 'test',
            workspace_id: 'repo-a',
            project_number: 999,
        })
        expect(origCreate).not.toHaveBeenCalled()
        expect(result).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            category: 'validation',
        })
    })

    it('M6: parses 4-backtick tree fences with inline backticks and line-delimited YAML frontmatter', () => {
        const root = makeTempDir('mj-p125-repomap')
        const readme = [
            '# Project',
            '',
            '````markdown',
            'Inline ```ts snippet``` should not end the fence',
            '├── src/ # Core source files',
            '└── tests/ # Test suites',
            '````',
            '',
        ].join('\n')
        fs.writeFileSync(path.join(root, 'AGENT_README.md'), readme, 'utf8')
        const { labels } = parseStaticTreeLabels(root)
        expect(labels.get('src')).toBe('Core source files')
        expect(labels.get('tests')).toBe('Test suites')

        const doc = [
            '\uFEFF---',
            'title: Ignored --- Inline',
            '---',
            '# Actual Heading',
            '',
        ].join('\n')
        fs.writeFileSync(path.join(root, 'guide.md'), doc, 'utf8')
        expect(extractDeterministicFileLabel(root, 'guide.md')).toBe('Actual Heading')
    })

    it('L2, L4, L7, AP1-AP2: prototype guards, repo-map audit scope, query classifier, and prompt revision', async () => {
        const metrics = new MetricsAccumulator()
        metrics.record({
            toolName: '__proto__',
            durationMs: 1,
            inputTokens: 1,
            outputTokens: 1,
            isError: false,
        })
        metrics.recordUser('constructor')
        expect(metrics.getSummary().toolBreakdown).toEqual({})
        const exported: unknown = JSON.parse(metrics.exportState())
        expect(exported).toMatchObject({ toolData: [], userCounts: [] })

        const scope = resolveToolCallAuditScope(
            'read_resource',
            { uri: 'repo-map/my-repo' },
            true,
            undefined,
            undefined
        )
        expect(scope.workspaceId).toBe('my-repo')

        expect(classifyQuery('how does this work?')).toBe('hybrid')
        expect(classifyQuery('three word query')).toBe('hybrid')

        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass131')
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const res = (await getCodeQualityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass131')
        expect(text).toContain('FROZEN_SANDBOX_PROCESS_OBJECT')
        expect(text).toContain('fts_trigram')
    })
})
