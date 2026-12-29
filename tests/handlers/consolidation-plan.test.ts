import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database as BetterSqliteDb } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildAnchorBacklogStatusSql } from '../../src/database/sqlite-adapter/consolidation-plan.js'

function getNativeDb(db: DatabaseAdapter): BetterSqliteDb {
    return (db as unknown as { connection: { getNativeDb(): BetterSqliteDb } }).connection.getNativeDb()
}
import {
    getConsolidationTools,
    GetConsolidationPlanSchema,
    GetConsolidationPlanSchemaMcp,
} from '../../src/handlers/tools/admin/consolidation-tools.js'
import { normalizeAndAliasToolCall } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import {
    coerceNumericStringIds,
    extractMetadataContextAliases,
    normalizeGenericFieldAliases,
} from '../../src/codemode/normalizers/generic-field-aliases.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/project-alias-helpers.js'
import { getLifecycleTools } from '../../src/handlers/tools/admin/lifecycle-tools.js'
import { getAuditTrustTools } from '../../src/handlers/tools/audit-trust.js'
import type { ToolContext } from '../../src/types/index.js'
import type { RegistryEntry } from '../../src/utils/workspace-registry-match.js'

const REGISTRY: Record<string, RegistryEntry> = {
    'repo-a': {
        path: '/tmp/secret-local-path/repo-a',
        project_number: 5,
        audit_profile: ['doc-audit', 'test-audit'],
    },
    'repo-b': {
        path: '/tmp/secret-local-path/repo-b',
        project_number: 9,
        audit_profile: ['doc-audit'],
    },
}

describe('get_consolidation_plan, optimize_database auditLedgerHealth & list_audit_runs since', () => {
    let db: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
    })

    function makeContext(): ToolContext {
        return {
            db,
            config: {
                projectRegistry: REGISTRY,
                defaultWorkspaceId: 'repo-a',
                defaultProjectNumber: 5,
            },
        } as unknown as ToolContext
    }

    it('detects scope mismatches, non-primary types, failed trust, >14d compaction, 14d orphans, synonym tags, and audit ledger anomalies without leaking paths', async () => {
        const nativeDb = getNativeDb(db)
        const oldTs = new Date(Date.now() - 20 * 86_400_000).toISOString()
        const recentTs = new Date(Date.now() - 2 * 86_400_000).toISOString()

        // 1. Default workspace + wrong project_number
        const e1 = db.createEntry({
            content: 'Unassigned default entry',
            entryType: 'other',
            workspaceId: 'default',
            projectNumber: 1,
            validationStatus: 'failed',
            trustScore: 0.75,
            tags: ['My_Tag'],
        })
        // 2. Wrong project_number on registered repo-a (expected 5, got 99) + synonym tag
        db.createEntry({
            content: 'Misattributed repo-a entry',
            entryType: 'technical_note',
            workspaceId: 'repo-a',
            projectNumber: 99,
            tags: ['my-tags'],
        })
        // 3. Old compaction candidate (>14d, not protected)
        const oldCandidate = db.createEntry({
            content: 'Old episodic note',
            entryType: 'technical_note',
            workspaceId: 'repo-a',
            projectNumber: 5,
            tags: ['feature-x'],
        })
        nativeDb.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(oldTs, oldCandidate.id)

        // 4. Old protected entry (>14d, tagged keep -> excluded from compaction)
        const oldKept = db.createEntry({
            content: 'Old kept note',
            entryType: 'technical_note',
            workspaceId: 'repo-a',
            projectNumber: 5,
            tags: ['keep'],
        })
        nativeDb.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(oldTs, oldKept.id)

        // 5. Recent linked pair vs recent orphan
        const linkedA = db.createEntry({
            content: 'Linked A',
            entryType: 'technical_note',
            workspaceId: 'repo-a',
            projectNumber: 5,
        })
        const linkedB = db.createEntry({
            content: 'Linked B',
            entryType: 'technical_note',
            workspaceId: 'repo-a',
            projectNumber: 5,
        })
        nativeDb.prepare('UPDATE memory_journal SET timestamp = ? WHERE id IN (?, ?)').run(recentTs, linkedA.id, linkedB.id)
        db.linkEntries(linkedA.id, linkedB.id, 'references', undefined, 'repo-a')

        // 6. Seed audit_runs with 1 valid run, 1 rogue slug, and 1 scope mismatch
        db.recordAuditRun({
            workspaceId: 'repo-a',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['README.md'],
            headSha: 'aaaa1111',
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            auditedAt: '2026-12-10T00:00:00.000Z',
        })
        db.recordAuditRun({
            workspaceId: 'repo-a',
            projectNumber: 5,
            auditKind: 'rogue-audit-slug',
            tier: 'supplementary',
            scopePaths: ['src/index.ts'],
            headSha: 'bbbb2222',
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1, high: 0, moderate: 0, low: 0 },
            auditedAt: '2026-12-20T00:00:00.000Z',
        })
        db.recordAuditRun({
            workspaceId: 'repo-b',
            projectNumber: 77,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['README.md'],
            headSha: 'cccc3333',
            passCount: 1,
            outcome: 'passed',
            openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            auditedAt: '2026-12-21T00:00:00.000Z',
        })

        const ctx = makeContext()
        const planTool = getConsolidationTools(ctx).find((t) => t.name === 'get_consolidation_plan')!
        const res = (await planTool.handler({ workspace_id: '*' })) as Record<string, unknown>

        expect(res['success']).toBe(true)
        expect(JSON.stringify(res)).not.toContain('secret-local-path')

        const scopeMismatches = res['scopeMismatches'] as { count: number }
        expect(scopeMismatches.count).toBe(2)

        const nonPrimary = res['nonPrimaryTypes'] as { count: number; byType: Record<string, number> }
        expect(nonPrimary.count).toBe(1)
        expect(nonPrimary.byType['other']).toBe(1)

        const failedTrust = res['failedNonZeroTrust'] as { count: number; sample: { id: number }[] }
        expect(failedTrust.count).toBe(1)
        expect(failedTrust.sample[0]?.id).toBe(e1.id)

        const compaction = res['compactionBacklog'] as {
            totalCandidates: number
            byWorkspace: { workspaceId: string; count: number; sampleIds: number[] }[]
        }
        expect(compaction.totalCandidates).toBe(1)
        expect(compaction.byWorkspace[0]?.sampleIds).toContain(oldCandidate.id)
        expect(compaction.byWorkspace[0]?.sampleIds).not.toContain(oldKept.id)

        const recentOrphans = res['recentOrphans'] as {
            windowDays: number
            totalOrphans: number
            byWorkspace: { workspaceId: string; count: number; sampleIds: number[] }[]
        }
        const allOrphanIds = recentOrphans.byWorkspace.flatMap((w) => w.sampleIds)
        expect(recentOrphans.totalOrphans).toBe(2)
        expect(allOrphanIds).toContain(e1.id)
        expect(allOrphanIds).not.toContain(linkedA.id)
        expect(allOrphanIds).not.toContain(linkedB.id)

        const synonyms = res['synonymTagGroups'] as { totalGroups: number }
        expect(synonyms.totalGroups).toBe(1)

        const ledger = res['auditLedgerHealth'] as {
            checked: boolean
            rogueSlugCount: number
            scopeMismatchCount: number
            openCriticalRunCount: number
        }
        expect(ledger.checked).toBe(true)
        expect(ledger.rogueSlugCount).toBe(1)
        expect(ledger.scopeMismatchCount).toBe(1)
        expect(ledger.openCriticalRunCount).toBe(1)

        // Verify optimize_database surfaces advisory auditLedgerHealth without failing integrityOk
        const optTool = getLifecycleTools(ctx).find((t) => t.name === 'optimize_database')!
        const optRes = (await optTool.handler({ target: 'personal', dry_run: true })) as Record<string, unknown>
        expect(optRes['success']).toBe(true)
        expect(optRes['integrityOk']).toBe(true)
        const optLedger = optRes['auditLedgerHealth'] as typeof ledger
        expect(optLedger.rogueSlugCount).toBe(1)
        expect(optLedger.scopeMismatchCount).toBe(1)

        // Verify list_audit_runs since filter (ISO-8601)
        const listTool = getAuditTrustTools(ctx).find((t) => t.name === 'list_audit_runs')!
        const sinceRes = (await listTool.handler({
            workspace_id: '*',
            since: '2026-12-19T00:00:00Z',
        })) as { success: boolean; total: number; runs: { head_sha: string }[] }
        expect(sinceRes.success).toBe(true)
        expect(sinceRes.total).toBe(2)
        expect(sinceRes.runs.map((r) => r.head_sha)).toEqual(['cccc3333', 'bbbb2222'])

        // Invalid since timestamp fails closed
        const badSince = (await listTool.handler({
            workspace_id: '*',
            since: 'not-a-date',
        })) as { success: boolean; code: string }
        expect(badSince.success).toBe(false)
        expect(badSince.code).toBe('VALIDATION_ERROR')
    })

    it('uses idx_audit_runs_ws_at index for list_audit_runs with workspace_id + since', () => {
        const nativeDb = getNativeDb(db)
        const plan = nativeDb
            .prepare(
                `EXPLAIN QUERY PLAN
                 SELECT id FROM audit_runs
                 WHERE workspace_id = ? AND audited_at >= ?
                 ORDER BY audited_at DESC, id DESC
                 LIMIT 50 OFFSET 0`
            )
            .all('repo-a', '2026-12-01T00:00:00.000Z') as { detail: string }[]
        const details = plan.map((r) => r.detail).join(' | ')
        expect(details).toContain('idx_audit_runs_ws_at')
    })

    it('uses relaxed .partial().loose() MCP schema and strict handler schema, skips project_number injection on project alias healing, and throws QueryError when adapter lacks getConsolidationPlan', async () => {
        // 1. Relaxed MCP schema accepts unknown keys so they reach formatHandlerError
        expect(GetConsolidationPlanSchemaMcp.safeParse({ unknown_key: 1 }).success).toBe(true)
        // Strict handler schema rejects unknown keys (including project_number)
        expect(GetConsolidationPlanSchema.safeParse({ workspace_id: 'repo-a', project_number: 5 }).success).toBe(false)

        // 2. Direct MCP call-arg-normalizer resolves workspace_id from project alias WITHOUT injecting project_number
        const reqParams = {
            name: 'get_consolidation_plan',
            arguments: { project: 'repo-a' } as Record<string, unknown>,
        }
        normalizeAndAliasToolCall(reqParams, REGISTRY, true)
        expect(reqParams.arguments['workspace_id']).toBe('repo-a')
        expect(reqParams.arguments['project_number']).toBeUndefined()

        // 3. Code Mode generic-field-aliases resolves workspace_id without injecting project_number
        const snapshot = captureActiveProjectRegistryState()
        setActiveProjectRegistry(REGISTRY)
        try {
            const cmArgs: Record<string, unknown> = { project: 'repo-a' }
            const cmErr = normalizeGenericFieldAliases(cmArgs, 'getConsolidationPlan')
            expect(cmErr).toBeUndefined()
            expect(cmArgs['workspace_id']).toBe('repo-a')
            expect(cmArgs['project_number']).toBeUndefined()

            // 3b. Direct MCP numeric project hint does not inject project_number
            const numericHintParams = {
                name: 'get_consolidation_plan',
                arguments: { project: '5' } as Record<string, unknown>,
            }
            normalizeAndAliasToolCall(numericHintParams, REGISTRY, true)
            expect(numericHintParams.arguments['project_number']).toBeUndefined()

            // 3c. Code Mode extractMetadataContextAliases skips hoisting project_number when opted out
            const metaArgs: Record<string, unknown> = { metadata: { project_number: 5, workspace_id: 'repo-a' } }
            extractMetadataContextAliases(metaArgs, true, true)
            expect(metaArgs['project_number']).toBeUndefined()
            expect(metaArgs['workspace_id']).toBe('repo-a')

            // 3d. Code Mode coerceNumericStringIds does not inject numeric project_number for registered name
            const coerceArgs: Record<string, unknown> = { project_number: 'repo-a' }
            const coerceErr = coerceNumericStringIds(coerceArgs, 'getConsolidationPlan')
            expect(coerceErr).toBeUndefined()
            expect(coerceArgs['project_number']).toBeUndefined()
            expect(coerceArgs['workspace_id']).toBe('repo-a')
        } finally {
            restoreActiveProjectRegistryState(snapshot)
        }

        // 4. Explicit project_number still fails closed with VALIDATION_ERROR
        const tool = getConsolidationTools(makeContext()).find((t) => t.name === 'get_consolidation_plan')!
        const explicitProj = (await tool.handler({ workspace_id: 'repo-a', project_number: 5 })) as {
            success: boolean
            code: string
        }
        expect(explicitProj.success).toBe(false)
        expect(explicitProj.code).toBe('VALIDATION_ERROR')

        // 5. Missing db.getConsolidationPlan throws QueryError (QUERY_ERROR, not INTERNAL_ERROR)
        const noOpCtx = {
            db: {},
            config: { projectRegistry: REGISTRY },
        } as unknown as ToolContext
        const noOpTool = getConsolidationTools(noOpCtx).find((t) => t.name === 'get_consolidation_plan')!
        const noOpRes = (await noOpTool.handler({ workspace_id: 'repo-a' })) as {
            success: boolean
            code: string
        }
        expect(noOpRes.success).toBe(false)
        expect(noOpRes.code).toBe('QUERY_FAILED')
    })

    it('reports pending/stale anchorBacklog per workspace (excluding archived/deleted) and probes partial indexes pre/post-ANALYZE', async () => {
        const ePending = db.createEntry({
            content: 'Entry with pending anchor in repo-b',
            workspaceId: 'repo-b',
            projectNumber: 9,
            anchors: [
                { anchorPath: 'src/p1.ts', anchorType: 'file' },
                { anchorPath: 'src/p2.ts', anchorType: 'file' },
            ],
        })
        const eStale = db.createEntry({
            content: 'Entry with stale anchor in repo-a',
            workspaceId: 'repo-a',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/s1.ts', anchorType: 'file' }],
        })
        const staleAnchors = db.getAnchorsByEntryId(eStale.id, 'repo-a')
        db.updateAnchorStatus(staleAnchors[0]!.id, 'stale', 'repo-a')

        // Archived entry with pending anchor must be excluded from anchorBacklog
        const eArchived = db.createEntry({
            content: 'Archived entry with pending anchor',
            workspaceId: 'repo-a',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/arch.ts', anchorType: 'file' }],
        })
        const nativeDb = getNativeDb(db)
        nativeDb.prepare('UPDATE memory_journal SET is_archived = 1 WHERE id = ?').run(eArchived.id)
        expect(ePending.id).toBeGreaterThan(0)

        const planTool = getConsolidationTools(makeContext()).find((t) => t.name === 'get_consolidation_plan')!
        const allRes = (await planTool.handler({ workspace_id: '*' })) as {
            success: boolean
            anchorBacklog: {
                totalPending: number
                totalStale: number
                byWorkspace: { workspaceId: string; pendingCount: number; staleCount: number }[]
            }
        }
        expect(allRes.success).toBe(true)
        expect(allRes.anchorBacklog).toEqual({
            totalPending: 2,
            totalStale: 1,
            byWorkspace: [
                { workspaceId: 'repo-b', pendingCount: 2, staleCount: 0 },
                { workspaceId: 'repo-a', pendingCount: 0, staleCount: 1 },
            ],
        })

        const scopedRes = (await planTool.handler({ workspace_id: 'repo-a' })) as {
            success: boolean
            anchorBacklog: {
                totalPending: number
                totalStale: number
                byWorkspace: { workspaceId: string; pendingCount: number; staleCount: number }[]
            }
        }
        expect(scopedRes.success).toBe(true)
        expect(scopedRes.anchorBacklog).toEqual({
            totalPending: 0,
            totalStale: 1,
            byWorkspace: [{ workspaceId: 'repo-a', pendingCount: 0, staleCount: 1 }],
        })

        // Verify EXPLAIN QUERY PLAN uses partial covering indexes pre- and post-ANALYZE
        const assertPlans = (): void => {
            const pendingPlan = nativeDb
                .prepare(`EXPLAIN QUERY PLAN ${buildAnchorBacklogStatusSql('pending', false)}`)
                .all() as { detail: string }[]
            expect(pendingPlan.map((r) => r.detail).join(' | ')).toContain('idx_entry_anchors_pending')

            const stalePlan = nativeDb
                .prepare(`EXPLAIN QUERY PLAN ${buildAnchorBacklogStatusSql('stale', true)}`)
                .all('repo-a') as { detail: string }[]
            expect(stalePlan.map((r) => r.detail).join(' | ')).toContain('idx_entry_anchors_stale')
        }
        assertPlans()
        nativeDb.exec('ANALYZE')
        assertPlans()
    })
})
