import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractStoredProjectRegistry } from '../../src/cli/commands/project-config-helper.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { assertSafeBackupSchemaPreIntegrity } from '../../src/database/sqlite-adapter/backup-schema-guard.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import {
    buildImportanceCte,
    buildImportanceSqlExpression,
} from '../../src/database/sqlite-adapter/entries/importance.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import { fetchCommits } from '../../src/handlers/tools/git-commit-helpers.js'
import { ResourceNotFoundError, ValidationError } from '../../src/types/errors.js'

describe('Phase 1 — audit_runs ledger, audit_profile surfaces, and calibrated importance', () => {
    let tempDir: string
    let dbPath: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-audit-runs-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        dbPath = path.join(tempDir, 'journal.db')
        db = new DatabaseAdapter(dbPath, undefined, { backupsDir: path.join(tempDir, 'backups') })
        await db.initialize()
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('creates STRICT audit_runs table passing backup-schema-guard DDL validation', async () => {
        const run = db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: 'a'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            fixedCounts: { critical: 0, high: 2, moderate: 1, low: 0 },
            auditedAt: '2026-12-12T10:00:00.000Z',
        })
        expect(run.id).toBeGreaterThan(0)
        expect(run.fixedCounts).toEqual({ critical: 0, high: 2, moderate: 1, low: 0 })
        expect(db.getLatestAuditRunId('memory-journal-mcp')).toBe(run.id)

        const exported = await db.exportToFile('audit-runs-ddl-check')
        const inspectDb = new Database(exported.path, { readonly: true, fileMustExist: true })
        try {
            expect(() => assertSafeBackupSchemaPreIntegrity(inspectDb)).not.toThrow()
            const tableInfo = inspectDb
                .prepare<unknown[], { strict: number }>(
                    "SELECT strict FROM pragma_table_list WHERE name = 'audit_runs'"
                )
                .get()
            expect(tableInfo?.strict).toBe(1)
        } finally {
            inspectDb.close()
        }
    })

    it('enforces same-workspace active entry_id ownership inside recordAuditRun transaction and ON DELETE SET NULL', () => {
        const ownEntry = db.createEntry({
            content: 'Convergence decision',
            entryType: 'project_decision',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })
        const foreignEntry = db.createEntry({
            content: 'Foreign workspace decision',
            entryType: 'project_decision',
            workspaceId: 'other-repo',
            projectNumber: 9,
        })
        const deletedEntry = db.createEntry({
            content: 'Deleted decision',
            entryType: 'project_decision',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })
        db.deleteEntry(deletedEntry.id, false, 'memory-journal-mcp')

        expect(() =>
            db.recordAuditRun({
                workspaceId: '*',
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'b'.repeat(40),
                passCount: 2,
                outcome: 'converged',
            })
        ).toThrow(ValidationError)

        expect(() =>
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'b'.repeat(40),
                passCount: 2,
                outcome: 'converged',
                entryId: 999999,
            })
        ).toThrow(ResourceNotFoundError)

        let foreignErr: unknown
        try {
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'b'.repeat(40),
                passCount: 2,
                outcome: 'converged',
                entryId: foreignEntry.id,
            })
        } catch (err) {
            foreignErr = err
        }
        expect(foreignErr).toBeInstanceOf(ResourceNotFoundError)
        expect((foreignErr as ResourceNotFoundError).suggestion).toContain('omit entry_id')

        expect(() =>
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'b'.repeat(40),
                passCount: 2,
                outcome: 'converged',
                entryId: deletedEntry.id,
            })
        ).toThrow(ResourceNotFoundError)

        const linked = db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['src/auth'],
            headSha: 'c'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            entryId: ownEntry.id,
        })
        expect(linked.entryId).toBe(ownEntry.id)

        // Hard delete sets entry_id to NULL cleanly via FK ON DELETE SET NULL
        db.deleteEntry(ownEntry.id, true, 'memory-journal-mcp')
        const listed = db.listAuditRuns({ workspaceId: 'memory-journal-mcp' })
        expect(listed.total).toBe(1)
        expect(listed.runs[0]?.entryId).toBeNull()
    })

    it('uses idx_audit_runs_ws_kind_at and idx_audit_runs_ws_at pre- and post-ANALYZE', () => {
        const kinds = ['code-quality', 'comments', 'performance', 'security', 'doc-audit']
        for (let i = 0; i < 40; i++) {
            const kind = kinds[i % kinds.length] ?? 'security'
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
                auditKind: kind,
                tier: kind === 'doc-audit' ? 'supplementary' : 'core',
                scopePaths: i % 2 === 0 ? ['*'] : ['src/handlers'],
                headSha: i.toString(16).padStart(40, '0'),
                passCount: 2,
                outcome: 'converged',
                auditedAt: new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString(),
            })
        }

        const partitioned = db.getRecentAuditRunsByKind('memory-journal-mcp', 3)
        expect(partitioned).toHaveLength(5 * 3)

        const inspectDb = new Database(dbPath, { readonly: false, fileMustExist: true })
        try {
            const checkPlans = (): void => {
                const byKindPlan = inspectDb
                    .prepare<unknown[], { detail: string }>(
                        `EXPLAIN QUERY PLAN
                         SELECT id FROM (
                             SELECT id,
                                    ROW_NUMBER() OVER (
                                        PARTITION BY audit_kind
                                        ORDER BY audited_at DESC, id DESC
                                    ) AS rn
                             FROM audit_runs
                             WHERE workspace_id = ?
                         ) WHERE rn <= ?`
                    )
                    .all('memory-journal-mcp', 16)
                    .map((r) => r.detail)
                    .join(' | ')
                expect(byKindPlan).toContain('idx_audit_runs_ws_kind_at')

                const latestPlan = inspectDb
                    .prepare<unknown[], { detail: string }>(
                        `EXPLAIN QUERY PLAN
                         SELECT id FROM audit_runs
                         WHERE workspace_id = ?
                         ORDER BY audited_at DESC, id DESC
                         LIMIT 1`
                    )
                    .all('memory-journal-mcp')
                    .map((r) => r.detail)
                    .join(' | ')
                expect(latestPlan).toContain('idx_audit_runs_ws_at')
            }

            checkPlans()
            inspectDb.exec('ANALYZE;')
            checkPlans()
        } finally {
            inspectDb.close()
        }
    })

    it('keeps SQL and JS importance trust multipliers in exact lockstep across baseline, converged, and failed states', () => {
        const cases: {
            trustScore: number | 'null-in-db' | undefined
            validationStatus: 'passed' | 'none' | 'failed'
            expectedMultiplier: number
        }[] = [
            { trustScore: 'null-in-db', validationStatus: 'passed', expectedMultiplier: 0.94 },
            { trustScore: undefined, validationStatus: 'passed', expectedMultiplier: 1.23 },
            { trustScore: 0.25, validationStatus: 'passed', expectedMultiplier: 0.94 },
            { trustScore: 0.25, validationStatus: 'none', expectedMultiplier: 0.94 },
            { trustScore: 1.0, validationStatus: 'passed', expectedMultiplier: 1.8 },
            { trustScore: 0.25, validationStatus: 'failed', expectedMultiplier: 0.39 },
            { trustScore: 0.0, validationStatus: 'failed', expectedMultiplier: 0.1 },
        ]

        const createdIds: number[] = []
        for (const c of cases) {
            const entry = db.createEntry({
                content: `Entry ${String(c.trustScore)} ${c.validationStatus}`,
                entryType: 'project_decision',
                significanceType: 'decision',
                impactScore: 0.8,
                ...(typeof c.trustScore === 'number' ? { trustScore: c.trustScore } : {}),
                validationStatus: c.validationStatus,
                workspaceId: 'ws-parity',
            })
            if (c.trustScore === 'null-in-db') {
                const rawMut = new Database(dbPath, { readonly: false, fileMustExist: true })
                try {
                    rawMut
                        .prepare('UPDATE memory_journal SET trust_score = NULL WHERE id = ?')
                        .run(entry.id)
                } finally {
                    rawMut.close()
                }
            }
            createdIds.push(entry.id)
            const jsImp = db.calculateImportance(entry.id, 'ws-parity')
            expect(jsImp?.breakdown.trustModifier).toBe(c.expectedMultiplier)
        }

        // Baseline 0.25 decision with impact 0.8 stays comfortably above briefing threshold (0.30)
        const baselineDecision = db.calculateImportance(createdIds[2] ?? 0, 'ws-parity')
        expect(baselineDecision?.score).toBeGreaterThanOrEqual(0.3)

        const rawDb = new Database(dbPath, { readonly: true, fileMustExist: true })
        try {
            const sqlRows = rawDb
                .prepare<[string, string], { id: number; sqlScore: number }>(
                    `WITH ${buildImportanceCte(true)}
                     SELECT e.id, ${buildImportanceSqlExpression()} AS sqlScore
                     FROM memory_journal e
                     LEFT JOIN rel_stats rs ON rs.entry_id = e.id
                     LEFT JOIN anchor_stats ans ON ans.entry_id = e.id
                     LEFT JOIN entry_feedback ef ON ef.entry_id = e.id
                     WHERE e.workspace_id = ? AND e.deleted_at IS NULL`
                )
                .all('ws-parity', 'ws-parity')
            const batchMap = db.getImportanceScoresByIds(createdIds, 'ws-parity')
            for (const row of sqlRows) {
                const jsSingle = db.calculateImportance(row.id, 'ws-parity')
                const jsBatch = batchMap.get(row.id)
                expect(row.sqlScore).toBe(jsSingle?.score)
                expect(row.sqlScore).toBe(jsBatch?.score)
            }
        } finally {
            rawDb.close()
        }
    })

    it('threads and preserves audit_profile across PROJECT_REGISTRY_SCHEMA, CLI helper, and project admin tools', async () => {
        const repoDir = path.join(tempDir, 'sample-repo')
        fs.mkdirSync(repoDir, { recursive: true })
        const cfgFile = path.join(tempDir, 'memory-journal.config.json')
        fs.writeFileSync(cfgFile, '{}', 'utf-8')

        const validated = validateProjectRegistryObject({
            'sample-repo': {
                path: repoDir,
                project_number: 5,
                audit_profile: ['doc-audit', 'briefing-audit', 'doc-audit'],
            },
        })
        expect(validated?.['sample-repo']?.audit_profile).toEqual(['doc-audit', 'briefing-audit'])

        expect(() =>
            validateProjectRegistryObject({
                'sample-repo': {
                    path: repoDir,
                    audit_profile: ['Invalid_Upper'],
                },
            })
        ).toThrow()

        const extracted = extractStoredProjectRegistry(validated)
        expect(extracted['sample-repo']?.audit_profile).toEqual(['doc-audit', 'briefing-audit'])

        const prevCfgEnv = process.env['MEMORY_JOURNAL_CONFIG']
        process.env['MEMORY_JOURNAL_CONFIG'] = cfgFile
        try {
            const tools = getProjectTools({ db, config: {} })
            const registerTool = tools.find((t) => t.name === 'register_project')!
            const updateTool = tools.find((t) => t.name === 'update_project')!
            const getTool = tools.find((t) => t.name === 'get_project')!

            const regRes = (await registerTool.handler({
                name: 'sample-repo',
                absolute_path: repoDir,
                project_number: 5,
                audit_profile: ['doc-audit', 'dynamic-audit'],
            })) as { success: boolean; project?: { audit_profile?: string[] } }
            expect(regRes.success).toBe(true)
            expect(regRes.project?.audit_profile).toEqual(['doc-audit', 'dynamic-audit'])

            // Omitting audit_profile on update_project preserves existing audit_profile
            const updRes = (await updateTool.handler({
                name: 'sample-repo',
                project_number: 6,
            })) as { success: boolean; project?: { project_number?: number; audit_profile?: string[] } }
            expect(updRes.success).toBe(true)
            expect(updRes.project?.project_number).toBe(6)
            expect(updRes.project?.audit_profile).toEqual(['doc-audit', 'dynamic-audit'])

            const getRes = (await getTool.handler({ name: 'sample-repo' })) as {
                success: boolean
                project?: { audit_profile?: string[] }
            }
            expect(getRes.success).toBe(true)
            expect(getRes.project?.audit_profile).toEqual(['doc-audit', 'dynamic-audit'])

            const badProfileRes = (await updateTool.handler({
                name: 'sample-repo',
                audit_profile: ['BAD SLUG'],
            })) as { success: boolean; code?: string }
            expect(badProfileRes.success).toBe(false)
            expect(badProfileRes.code).toBe('VALIDATION_ERROR')

            // Passing null clears audit_profile back to default
            const clearRes = (await updateTool.handler({
                name: 'sample-repo',
                audit_profile: null,
            })) as { success: boolean; project?: { audit_profile?: string[] } }
            expect(clearRes.success).toBe(true)
            expect(clearRes.project?.audit_profile).toBeUndefined()
            const getCleared = (await getTool.handler({ name: 'sample-repo' })) as {
                success: boolean
                project?: { audit_profile?: string[] }
            }
            expect(getCleared.success).toBe(true)
            expect(getCleared.project?.audit_profile).toBeUndefined()
        } finally {
            if (prevCfgEnv === undefined) {
                Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            } else {
                process.env['MEMORY_JOURNAL_CONFIG'] = prevCfgEnv
            }
        }
    })

    it('matches History-Confidence (< 0.8) and validation === failed in fetchCommits techDebtAudit', async () => {
        const gitDir = path.join(tempDir, 'git-debt-repo')
        fs.mkdirSync(gitDir, { recursive: true })
        const git = (args: string[]): void => {
            execFileSync('git', args, { cwd: gitDir, stdio: 'ignore', windowsHide: true })
        }
        git(['init'])
        git(['config', 'user.name', 'Test'])
        git(['config', 'user.email', 'test@example.com'])

        fs.writeFileSync(path.join(gitDir, 'a.ts'), 'export const a = 1\n')
        git(['add', 'a.ts'])
        git([
            'commit',
            '-m',
            'feat(core): unaudited baseline\n\nHistory-Impact: 0.75\nHistory-Confidence: 0.25\nHistory-Validation: passed',
        ])

        fs.writeFileSync(path.join(gitDir, 'a.ts'), 'export const a = 2\n')
        git(['add', 'a.ts'])
        git([
            'commit',
            '-m',
            'feat(core): converged clean\n\nHistory-Impact: 0.85\nHistory-Confidence: 0.95\nHistory-Validation: passed',
        ])

        fs.writeFileSync(path.join(gitDir, 'a.ts'), 'export const a = 3\n')
        git(['add', 'a.ts'])
        git([
            'commit',
            '-m',
            'fix(core): failed check\n\nHistory-Impact: 0.60\nHistory-Confidence: 0.95\nHistory-Validation: failed',
        ])

        const debt = await fetchCommits({ techDebtAudit: true, summary: true }, gitDir)
        const subjects = debt.map((c) => c.cleanSubject ?? c.subject)
        expect(subjects).toHaveLength(2)
        expect(subjects[0]).toContain('failed check')
        expect(subjects[1]).toContain('unaudited baseline')
    })

    it('fails closed on invalid projectNumber, entryId, and limit arguments in audit_runs storage', () => {
        for (const badProject of [0, -1, 1.5, Number.NaN]) {
            expect(() =>
                db.recordAuditRun({
                    workspaceId: 'memory-journal-mcp',
                    projectNumber: badProject,
                    auditKind: 'security',
                    tier: 'core',
                    scopePaths: ['*'],
                    headSha: 'd'.repeat(40),
                    passCount: 1,
                    outcome: 'passed',
                })
            ).toThrow(ValidationError)
        }
        for (const badEntryId of [0, -5, 2.2, Number.NaN]) {
            expect(() =>
                db.recordAuditRun({
                    workspaceId: 'memory-journal-mcp',
                    auditKind: 'security',
                    tier: 'core',
                    scopePaths: ['*'],
                    headSha: 'd'.repeat(40),
                    passCount: 1,
                    outcome: 'passed',
                    entryId: badEntryId,
                })
            ).toThrow(ValidationError)
        }

        db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: 'e'.repeat(40),
            passCount: 1,
            outcome: 'passed',
        })

        for (const bad of [0, -1, 1.5, Number.NaN]) {
            expect(db.listAuditRuns({ workspaceId: 'memory-journal-mcp', projectNumber: bad })).toEqual({
                runs: [],
                total: 0,
            })
            expect(db.listAuditRuns({ workspaceId: 'memory-journal-mcp', limit: bad })).toEqual({
                runs: [],
                total: 0,
            })
            expect(db.listAuditRuns({ workspaceId: 'memory-journal-mcp', offset: bad === 0 ? -1 : bad })).toEqual({
                runs: [],
                total: 0,
            })
            expect(db.getRecentAuditRunsByKind('memory-journal-mcp', bad)).toEqual([])
        }
    })

    it('trims padded auditKind and headSha before persisting in recordAuditRun', () => {
        const rec = db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: '  security  ',
            tier: 'core',
            scopePaths: ['src/index.ts'],
            headSha: `  ${'f'.repeat(40)}  `,
            passCount: 1,
            outcome: 'passed',
        })
        expect(rec.auditKind).toBe('security')
        expect(rec.headSha).toBe('f'.repeat(40))
        expect(() =>
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['src/index.ts'],
                headSha: 'f'.repeat(40),
                passCount: 1,
                outcome: 'passed',
                openCounts: { critical: -1, high: 0, moderate: 0, low: 0 },
            })
        ).toThrow(ValidationError)
    })

    it('filters listAuditRuns by exact 40-char, prefix 7-char, and uppercase headSha, failing soft on invalid values', () => {
        const shaA = 'a1b2c3d4' + '0'.repeat(32)
        const shaB = 'f9e8d7c6' + '1'.repeat(32)
        db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['src/a.ts'],
            headSha: shaA,
            passCount: 1,
            outcome: 'passed',
        })
        db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/b.ts'],
            headSha: shaB,
            passCount: 1,
            outcome: 'passed',
        })

        expect(
            db.listAuditRuns({ workspaceId: 'memory-journal-mcp', headSha: shaA }).runs.map((r) => r.headSha)
        ).toEqual([shaA])
        expect(
            db.listAuditRuns({ workspaceId: 'memory-journal-mcp', headSha: 'A1B2C3D' }).runs.map((r) => r.headSha)
        ).toEqual([shaA])
        expect(
            db.listAuditRuns({ workspaceId: 'memory-journal-mcp', headSha: 'not-a-sha' })
        ).toEqual({ runs: [], total: 0 })
        expect(
            db.listAuditRuns({ workspaceId: 'memory-journal-mcp', headSha: 'abc' })
        ).toEqual({ runs: [], total: 0 })
    })

    it('rejects non-canonical or prototype-key auditKind at the adapter write boundary', () => {
        for (const badKind of ['__proto__', 'constructor', 'foo\nbar', 'BAD_KIND', '   ']) {
            expect(() =>
                db.recordAuditRun({
                    workspaceId: 'memory-journal-mcp',
                    projectNumber: 5,
                    auditKind: badKind,
                    tier: 'core',
                    scopePaths: ['src/a.ts'],
                    headSha: 'd'.repeat(40),
                    passCount: 1,
                    outcome: 'passed',
                })
            ).toThrow(ValidationError)
        }
    })

    it('aligns adapter tier validation with inferAndValidateTier for custom domain and supplementary slugs', () => {
        const customDomain = db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'custom-domain-audit',
            tier: 'domain',
            scopePaths: ['src/a.ts'],
            headSha: 'a'.repeat(40),
            passCount: 1,
            outcome: 'passed',
        })
        expect(customDomain.tier).toBe('domain')

        const builtinAsSupp = db.recordAuditRun({
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['README.md'],
            headSha: 'b'.repeat(40),
            passCount: 1,
            outcome: 'passed',
        })
        expect(builtinAsSupp.tier).toBe('supplementary')

        expect(() =>
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
                auditKind: 'security',
                tier: 'domain',
                scopePaths: ['src/a.ts'],
                headSha: 'c'.repeat(40),
                passCount: 1,
                outcome: 'passed',
            })
        ).toThrow(ValidationError)

        expect(() =>
            db.recordAuditRun({
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
                auditKind: 'custom-domain-audit',
                tier: 'core',
                scopePaths: ['src/a.ts'],
                headSha: 'c'.repeat(40),
                passCount: 1,
                outcome: 'passed',
            })
        ).toThrow(ValidationError)
    })
})
