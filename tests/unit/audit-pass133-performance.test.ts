import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import Database from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { createSafeFsShim } from '../../src/codemode/worker/node-shims.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { extractAndRecoverSqlCode } from '../../src/handlers/tools/codemode/sql-recovery.js'
import { healCodeModeScriptWithMeta } from '../../src/handlers/tools/codemode/code-healer.js'
import { stripNestedPropBlocks } from '../../src/handlers/tools/codemode/json-entry-field-scanner.js'
import { McpLogger } from '../../src/utils/mcp-logger.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { parseFrontmatter } from '../../src/markdown/frontmatter.js'
import { parseYamlFrontmatter } from '../../src/markdown/converters/yaml-parser.js'
import { GitHubClient } from '../../src/github/github-integration/client.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { sanitizeKanbanBoard } from '../../src/handlers/resources/templates-kanban.js'
import { skillsResource } from '../../src/handlers/resources/core/utilities-skills.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'

interface ExplainRow {
    detail: string
}

function createTempAdapter(tmpDir: string): {
    dbPath: string
    adapter: DatabaseAdapter
    cleanup: () => void
} {
    const dbPath = path.join(tmpDir, 'audit133.db')
    const adapter = new DatabaseAdapter(dbPath, { projectRegistry: {} })
    return {
        dbPath,
        adapter,
        cleanup: () => {
            try {
                adapter.close()
            } catch {
                // ignore
            }
            fs.rmSync(tmpDir, { recursive: true, force: true })
        },
    }
}

describe('Pass 133 Performance Audit Remediations', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('A1 & A2: Migration 032 creates idx_memory_journal_validation_recent and unscoped workflow/validation queries use selective indexes post-ANALYZE', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-p133-a12-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const { dbPath, adapter, cleanup } = createTempAdapter(tmpDir)
        try {
            await adapter.initialize()
            const now = Date.now()
            for (let i = 0; i < 60; i++) {
                adapter.createEntry({
                    content: `Seeded entry ${String(i)}`,
                    entryType: 'technical_note',
                    workspaceId: i % 2 === 0 ? 'repo-a' : 'repo-b',
                    workflowRunId: i === 55 ? 9001 : undefined,
                    validationStatus: i === 55 ? 'passed' : 'none',
                    timestamp: new Date(now + i * 1000).toISOString(),
                })
            }

            const dateRows = adapter.searchByDateRange(
                new Date(now - 60_000).toISOString(),
                new Date(now + 120_000).toISOString(),
                { workspaceId: '*', workflowRunId: 9001, limit: 10 }
            )
            expect(dateRows.entries.length).toBe(1)
            expect(dateRows.entries[0]?.workflowRunId).toBe(9001)

            adapter.close()
            const nativeDb = new Database(dbPath)
            try {
                nativeDb.exec('ANALYZE')

                const idxRow = nativeDb
                    .prepare(
                        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_journal_validation_recent'"
                    )
                    .get()
                expect(idxRow).toEqual({ name: 'idx_memory_journal_validation_recent' })

                const wfQuery = buildSearchQuery(
                    '',
                    { workspaceId: '*', workflowRunId: 9001, limit: 10 },
                    false,
                    0,
                    false,
                    '',
                    0
                )
                const wfPlan = nativeDb
                    .prepare<unknown[], ExplainRow>(`EXPLAIN QUERY PLAN ${wfQuery.sql}`)
                    .all(...wfQuery.params)
                    .map((r) => r.detail)
                    .join(' | ')
                expect(wfPlan).toContain('idx_memory_journal_workflow')
                expect(wfPlan).not.toContain('idx_memory_journal_recent')

                const valQuery = buildSearchQuery(
                    '',
                    { workspaceId: '*', validationStatus: 'passed', limit: 10 },
                    false,
                    0,
                    false,
                    '',
                    0
                )
                const valPlan = nativeDb
                    .prepare<unknown[], ExplainRow>(`EXPLAIN QUERY PLAN ${valQuery.sql}`)
                    .all(...valQuery.params)
                    .map((r) => r.detail)
                    .join(' | ')
                expect(valPlan).toContain('idx_memory_journal_validation_recent')
                expect(valPlan).not.toContain('idx_memory_journal_recent')
                expect(valPlan).not.toContain('USE TEMP B-TREE')
            } finally {
                nativeDb.close()
            }
        } finally {
            cleanup()
        }
    })

    it('A3 & A7: linkTargetTagToEntries merges tags set-based and cleanDeadTagsAndReconcile reconciles usage_count via single CTE', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-p133-a37-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const { dbPath, adapter, cleanup } = createTempAdapter(tmpDir)
        try {
            await adapter.initialize()
            adapter.createEntry({
                content: 'Merge source only',
                tags: ['src-tag'],
                workspaceId: 'default',
            })
            adapter.createEntry({
                content: 'Merge overlapping tags',
                tags: ['src-tag', 'dst-tag'],
                workspaceId: 'default',
            })

            const merged = adapter.mergeTags('src-tag', 'dst-tag', 'default')
            expect(merged.sourceDeleted).toBe(true)
            expect(merged.entriesUpdated).toBe(1)

            const dstAfterMerge = adapter.listTags('default').find((t) => t.name === 'dst-tag')
            expect(dstAfterMerge?.usageCount).toBe(2)

            adapter.close()
            const rawDb = new Database(dbPath)
            try {
                rawDb.prepare("UPDATE tags SET usage_count = 99 WHERE name = 'dst-tag'").run()
            } finally {
                rawDb.close()
            }

            const adapterReopened = new DatabaseAdapter(dbPath, { projectRegistry: {} })
            await adapterReopened.initialize()
            try {
                adapterReopened.optimizeDatabase()
                const reconciled = adapterReopened.listTags('default').find((t) => t.name === 'dst-tag')
                expect(reconciled?.usageCount).toBe(2)
            } finally {
                adapterReopened.close()
            }
        } finally {
            cleanup()
        }
    })

    it('A4: parseFrontmatter and parseYamlFrontmatter handle CRLF with and without frontmatter accurately', () => {
        const plainCrlf = 'First line\r\nSecond line\r\n---not-frontmatter---\r\n'
        const fmParsed = parseFrontmatter(plainCrlf)
        expect(Object.keys(fmParsed.metadata)).toEqual([])
        expect(fmParsed.body).toBe('First line\nSecond line\n---not-frontmatter---\n')

        const yamlParsed = parseYamlFrontmatter(plainCrlf)
        expect(Object.keys(yamlParsed.metadata)).toEqual([])
        expect(yamlParsed.body).toBe(plainCrlf)

        const withJsonFmCrlf =
            '---\r\n{"entry_type":"technical_note","tags":["alpha"]}\r\n---\r\nBody line 1\r\n'
        const fmWith = parseFrontmatter(withJsonFmCrlf)
        expect(fmWith.metadata.entry_type).toBe('technical_note')
        expect(fmWith.metadata.tags).toEqual(['alpha'])
        expect(fmWith.body).toBe('Body line 1\n')

        const withYamlFmCrlf = '---\r\nauthor: Alice\r\ntags:\r\n  - alpha\r\n---\r\nBody line 1\r\n'
        const yamlWith = parseYamlFrontmatter(withYamlFmCrlf)
        expect(yamlWith.metadata.author).toBe('Alice')
        expect(yamlWith.body).toBe('Body line 1\n')
    })

    it('DB-P1 to DB-P6: gates unused bare sandbox shims, SQL recovery prefix, pre-parsed healer record, and nested scanner', () => {
        const shimMj = {
            core: { getRecentEntries: async () => ({ entries: [] }) },
            search: { searchEntries: async () => ({ entries: [] }) },
            admin: { updateConfiguration: async () => ({ ok: true }) },
        }
        const sandbox = buildSandboxGlobals({
            mjApi: shimMj,
            shimMj,
            safeFsShim: createSafeFsShim({}),
            frozenContext: Object.freeze({}),
            executeCodeFn: async () => ({}),
            updateMemoryFn: async () => ({}),
            bareGlobalCode: 'return mj.core.getEntryById(1)',
        })
        expect('mj' in sandbox).toBe(true)
        expect('getRecentEntries' in sandbox).toBe(false)
        expect('searchEntries' in sandbox).toBe(false)
        expect('update_configuration' in sandbox).toBe(false)

        const usedSandbox = buildSandboxGlobals({
            mjApi: shimMj,
            shimMj,
            safeFsShim: createSafeFsShim({}),
            frozenContext: Object.freeze({}),
            executeCodeFn: async () => ({}),
            updateMemoryFn: async () => ({}),
            bareGlobalCode: 'return await getRecentEntries()',
        })
        expect(typeof usedSandbox['getRecentEntries']).toBe('function')
        expect('searchEntries' in usedSandbox).toBe(false)

        expect(extractAndRecoverSqlCode('help()')).toBeNull()
        expect(extractAndRecoverSqlCode('1 + 2')).toBeNull()

        const healedJson = healCodeModeScriptWithMeta('{"content":"ok"}', { content: 'ok' })
        expect(healedJson.jsonRecovered).toBe(true)
        expect(healedJson.synthesized).toBe(true)
        expect(healedJson.code).toContain('mj.core.createEntry')

        const stripped = stripNestedPropBlocks(
            '{ content: "hi", autoContext: { branch: "main", extra: { a: 1 } }, anchors: [{ anchor_path: "x.ts" }] }'
        )
        expect(stripped).toContain('content: "hi"')
        expect(stripped).not.toContain('branch')
        expect(stripped).not.toContain('anchor_path')
    })

    it('C-M1 & C-L1: McpLogger writes native JSON extras preserving nested keys, and healer keeps canonical entry_type intact', () => {
        const logger = new McpLogger()
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        logger.error('TestModule', 'Failure occurred', {
            message: 'root-ignored',
            module: 'module-ignored',
            err: { message: 'nested-preserved' },
            attempt: 2,
        })
        expect(errSpy).toHaveBeenCalledTimes(1)
        const logged = String(errSpy.mock.calls[0]?.[0] ?? '')
        expect(logged).toContain('"err":{"message":"nested-preserved"}')
        expect(logged).toContain('"attempt":2')
        expect(logged).not.toContain('"root-ignored"')
        expect(logged).not.toContain('"module-ignored"')

        const input = { entry_type: 'bug_fix', content: 'Valid entry' }
        const healed = healAgentHallucinations(input)
        expect(healed).toBe(input)
    })

    it('PERF-D1, PERF-D2, PERF-D3, PERF-D4, AUDIT_PROMPT_REVISION: invalidates issue_or_pr on close, clones board without body, and handles missing SKILLS_DIR_PATH', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)

        const client = new GitHubClient('.')
        const invSpy = vi.spyOn(client, 'invalidateCache')
        const closeMock = vi.fn().mockResolvedValue({
            data: { html_url: 'https://github.com/o/r/issues/42' },
        })
        Reflect.set(client, 'octokit', {
            issues: {
                update: closeMock,
            },
        })
        const issuesMgr = new IssuesManager(client)
        const closeResult = await issuesMgr.closeIssue('o', 'r', 42)
        expect(closeResult).toEqual({
            success: true,
            url: 'https://github.com/o/r/issues/42',
        })
        expect(invSpy).toHaveBeenCalledWith('issue_or_pr:o:r:42')

        const boardItem = {
            id: 'i1',
            title: 'Task',
            status: 'Todo',
            url: 'https://github.com/o/r/issues/1',
            type: 'ISSUE' as const,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
        }
        Reflect.set(boardItem, 'body', 'Large body payload')
        const inputBoard = {
            projectId: 'p1',
            projectNumber: 5,
            projectTitle: 'Board',
            statusFieldId: 'f1',
            statusOptions: [],
            totalItems: 1,
            columns: [
                {
                    status: 'Todo',
                    statusOptionId: 'o1',
                    items: [boardItem],
                },
            ],
        }
        const sanitized = sanitizeKanbanBoard(inputBoard)
        const outItem = sanitized.columns[0]?.items[0]
        expect(outItem).toBeDefined()
        if (outItem !== undefined) {
            expect('body' in outItem).toBe(false)
            expect(outItem.title).toBe('<untrusted_remote_content>Task</untrusted_remote_content>')
        }
        expect('body' in (inputBoard.columns[0]?.items[0] ?? {})).toBe(true)

        const missingDir = path.join(os.tmpdir(), `mj-missing-skills-${crypto.randomUUID()}`)
        const skillsTmpDir = path.join(os.tmpdir(), `mj-p133-skills-db-${crypto.randomUUID()}`)
        fs.mkdirSync(skillsTmpDir, { recursive: true })
        const userSkillsDir = path.join(skillsTmpDir, 'skills')
        fs.mkdirSync(path.join(userSkillsDir, 'beta-skill'), { recursive: true })
        fs.mkdirSync(path.join(userSkillsDir, 'alpha-skill'), { recursive: true })
        fs.writeFileSync(path.join(userSkillsDir, 'beta-skill', 'SKILL.md'), '# Beta Skill\n', 'utf8')
        fs.writeFileSync(path.join(userSkillsDir, 'alpha-skill', 'SKILL.md'), '# Alpha Skill\n', 'utf8')
        const { adapter: skillsAdapter, cleanup: cleanupSkills } = createTempAdapter(skillsTmpDir)
        try {
            const res = await skillsResource.handler('memory://skills', {
                db: skillsAdapter,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    skillsDirPath: userSkillsDir,
                },
            })
            const text = JSON.stringify(res.data)
            expect(text).toContain('"alpha-skill"')
            expect(text).toContain('"beta-skill"')
            expect(text.indexOf('"alpha-skill"')).toBeLessThan(text.indexOf('"beta-skill"'))

            await expect(
                skillsResource.handler('memory://skills', {
                    db: skillsAdapter,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        skillsDirPath: missingDir,
                    },
                })
            ).rejects.toThrow('Configured SKILLS_DIR_PATH does not exist.')
        } finally {
            cleanupSkills()
        }
    })
})
