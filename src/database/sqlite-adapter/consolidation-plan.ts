/**
 * Deterministic read-only NREM consolidation planner (re-exports `checkAuditLedgerAnomalies` from `consolidation-audit-ledger.ts`).
 *
 * [INVARIANT] Never emits `projectRegistry[ws].path` or local filesystem paths in output payloads.
 * [INVARIANT] Table-qualifies `memory_journal.id` inside correlated `NOT EXISTS` subqueries.
 */

import type { Database } from 'better-sqlite3'
import type { RegistryEntry } from '../../utils/workspace-registry-match.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import {
    checkAuditLedgerAnomalies,
    type AuditLedgerAnomaly,
    type AuditLedgerHealth,
} from './consolidation-audit-ledger.js'
import { isMissingTableError } from './schema-errors.js'

export { checkAuditLedgerAnomalies, type AuditLedgerAnomaly, type AuditLedgerHealth }

const PRIMARY_ENTRY_TYPES_SET = new Set<string>([
    'technical_note',
    'project_decision',
    'bug_fix',
    'feature_implementation',
    'planning',
    'retrospective',
    'maintenance',
])
const COMPACTION_EXCLUDED_TAGS = [
    'keep',
    'never-prune',
    'semantic-summary',
    'session-summary',
    'commit-narrative',
    'session-commits',
] as const

const MAX_SYNONYM_GROUPS = 50
const MAX_TAG_SCAN_ROWS = 5000
const TAG_SEPARATOR_RE = /[_ ]+/g
const TAG_TRAILING_S_RE = /s$/

export interface AnchorBacklogWorkspaceSummary {
    workspaceId: string
    pendingCount: number
    staleCount: number
}

export interface ConsolidationPlanOptions {
    workspaceId?: string | undefined
    olderThanDays?: number | undefined
    orphanWindowDays?: number | undefined
    sampleLimit?: number | undefined
    projectRegistry?: Record<string, RegistryEntry | undefined> | undefined
}

export interface WorkspaceBacklogSummary {
    workspaceId: string
    count: number
    sampleIds: number[]
}

export interface ConsolidationPlanResult {
    workspaceId: string
    activeEntryCount: number
    scopeMismatches: {
        count: number
        sample: { id: number; workspaceId: string; projectNumber: number | null; expectedProjectNumber: number | null }[]
    }
    nonPrimaryTypes: {
        count: number
        byType: Record<string, number>
        sample: { id: number; workspaceId: string; entryType: string }[]
    }
    failedNonZeroTrust: {
        count: number
        sample: { id: number; workspaceId: string; trustScore: number }[]
    }
    compactionBacklog: {
        olderThanDays: number
        totalCandidates: number
        eligibleWorkspaces: number
        byWorkspace: WorkspaceBacklogSummary[]
    }
    recentOrphans: {
        windowDays: number
        totalOrphans: number
        byWorkspace: WorkspaceBacklogSummary[]
    }
    synonymTagGroups: {
        totalGroups: number
        groups: { normalized: string; tags: { name: string; usageCount: number }[] }[]
    }
    anchorBacklog: {
        totalPending: number
        totalStale: number
        byWorkspace: AnchorBacklogWorkspaceSummary[]
    }
    auditLedgerHealth: AuditLedgerHealth
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
    const floored = Math.trunc(raw)
    if (floored < min) return min
    if (floored > max) return max
    return floored
}

/**
 * SQL for per-status `anchorBacklog` aggregation; exported so `EXPLAIN QUERY PLAN` tests verify
 * covering partial-index probes (`idx_entry_anchors_pending` / `idx_entry_anchors_stale`).
 */
export function buildAnchorBacklogStatusSql(status: 'pending' | 'stale', scoped: boolean): string {
    const statusLiteral =
        status === 'pending'
            ? "'pending'"
            : status === 'stale'
              ? "'stale'"
              : (() => {
                    throw new RangeError(`Unsupported anchor backlog status: ${String(status)}`)
                })()
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    return `SELECT m.workspace_id AS workspace_id, COUNT(*) AS cnt
            FROM entry_anchors ea
            CROSS JOIN memory_journal m
              ON m.id = ea.entry_id
             AND m.deleted_at IS NULL
             AND m.is_archived = 0${wsClause}
            WHERE ea.status = ${statusLiteral}
            GROUP BY m.workspace_id`
}

function queryAnchorBacklog(
    db: Database,
    scopeId: string
): ConsolidationPlanResult['anchorBacklog'] {
    const scoped = scopeId !== '*'
    const params = scoped ? [scopeId] : []
    try {
        const pendingRows = db
            .prepare<unknown[], { workspace_id: string; cnt: number }>(
                buildAnchorBacklogStatusSql('pending', scoped)
            )
            .all(...params)
        const staleRows = db
            .prepare<unknown[], { workspace_id: string; cnt: number }>(
                buildAnchorBacklogStatusSql('stale', scoped)
            )
            .all(...params)

        const byWs = new Map<string, { pendingCount: number; staleCount: number }>()
        let totalPending = 0
        let totalStale = 0

        for (const r of pendingRows) {
            totalPending += r.cnt
            byWs.set(r.workspace_id, { pendingCount: r.cnt, staleCount: 0 })
        }
        for (const r of staleRows) {
            totalStale += r.cnt
            const existing = byWs.get(r.workspace_id)
            if (existing !== undefined) existing.staleCount = r.cnt
            else byWs.set(r.workspace_id, { pendingCount: 0, staleCount: r.cnt })
        }

        const byWorkspace = Array.from(byWs.entries())
            .map(([workspaceId, counts]) => ({ workspaceId, ...counts }))
            .sort(
                (a, b) =>
                    b.pendingCount - a.pendingCount ||
                    b.staleCount - a.staleCount ||
                    a.workspaceId.localeCompare(b.workspaceId)
            )

        return { totalPending, totalStale, byWorkspace }
    } catch (err: unknown) {
        if (isMissingTableError(err)) {
            return { totalPending: 0, totalStale: 0, byWorkspace: [] }
        }
        throw err
    }
}

interface ActiveScanRow {
    id: number
    workspace_id: string
    project_number: number | null
    entry_type: string
    validation_status: string | null
    trust_score: number | null
}

function scanActiveEntriesStreaming(
    db: Database,
    scopeId: string,
    sampleLimit: number,
    projectRegistry?: Record<string, RegistryEntry | undefined>
): Pick<
    ConsolidationPlanResult,
    'activeEntryCount' | 'scopeMismatches' | 'nonPrimaryTypes' | 'failedNonZeroTrust'
> {
    const expectedMap = new Map<string, number>()
    if (projectRegistry !== undefined) {
        for (const [ws, cfg] of Object.entries(projectRegistry)) {
            if (typeof cfg?.project_number === 'number') expectedMap.set(ws, cfg.project_number)
        }
    }

    const wsFilter = scopeId !== '*' ? 'AND workspace_id = ?' : ''
    const wsParams = scopeId !== '*' ? [scopeId] : []
    const iter = db
        .prepare<unknown[], ActiveScanRow>(
            `SELECT id, workspace_id, project_number, entry_type, validation_status, trust_score
             FROM memory_journal
             WHERE deleted_at IS NULL AND is_archived = 0 ${wsFilter}
             ORDER BY timestamp DESC, id DESC`
        )
        .iterate(...wsParams)

    let activeEntryCount = 0
    let scopeMismatchCount = 0
    const scopeSample: ConsolidationPlanResult['scopeMismatches']['sample'] = []
    let nonPrimaryCount = 0
    const byType = createNullProtoRecord<number>()
    const nonPrimarySample: ConsolidationPlanResult['nonPrimaryTypes']['sample'] = []
    let failedCount = 0
    const failedSample: ConsolidationPlanResult['failedNonZeroTrust']['sample'] = []

    for (const r of iter) {
        activeEntryCount++
        const expected = expectedMap.get(r.workspace_id) ?? null
        if (r.workspace_id === '' || r.workspace_id === 'default' || (expected !== null && r.project_number !== expected)) {
            scopeMismatchCount++
            if (scopeSample.length < sampleLimit) {
                scopeSample.push({
                    id: r.id,
                    workspaceId: r.workspace_id,
                    projectNumber: r.project_number,
                    expectedProjectNumber: expected,
                })
            }
        }
        if (!PRIMARY_ENTRY_TYPES_SET.has(r.entry_type)) {
            nonPrimaryCount++
            byType[r.entry_type] = (byType[r.entry_type] ?? 0) + 1
            if (nonPrimarySample.length < sampleLimit) {
                nonPrimarySample.push({ id: r.id, workspaceId: r.workspace_id, entryType: r.entry_type })
            }
        }
        if (r.validation_status === 'failed' && typeof r.trust_score === 'number' && r.trust_score > 0) {
            failedCount++
            if (failedSample.length < sampleLimit) {
                failedSample.push({ id: r.id, workspaceId: r.workspace_id, trustScore: r.trust_score })
            }
        }
    }

    return {
        activeEntryCount,
        scopeMismatches: { count: scopeMismatchCount, sample: scopeSample },
        nonPrimaryTypes: { count: nonPrimaryCount, byType, sample: nonPrimarySample },
        failedNonZeroTrust: { count: failedCount, sample: failedSample },
    }
}

function collectStreamedWorkspaceBuckets(
    iter: IterableIterator<{ id: number; workspace_id: string }>,
    sampleLimit: number
): { total: number; byWorkspace: WorkspaceBacklogSummary[] } {
    let total = 0
    const map = new Map<string, { count: number; sampleIds: number[] }>()
    for (const r of iter) {
        total++
        let bucket = map.get(r.workspace_id)
        if (bucket === undefined) {
            bucket = { count: 0, sampleIds: [] }
            map.set(r.workspace_id, bucket)
        }
        bucket.count++
        if (bucket.sampleIds.length < sampleLimit) bucket.sampleIds.push(r.id)
    }
    const byWorkspace = Array.from(map.entries())
        .map(([workspaceId, b]) => ({ workspaceId, count: b.count, sampleIds: b.sampleIds }))
        .sort((a, b) => b.count - a.count || a.workspaceId.localeCompare(b.workspaceId))
    return { total, byWorkspace }
}

function querySynonymTags(db: Database, scopeId: string): ConsolidationPlanResult['synonymTagGroups'] {
    const rows =
        scopeId === '*'
            ? db
                  .prepare<unknown[], { name: string; usage_count: number }>(
                      `SELECT name, usage_count FROM tags WHERE usage_count > 0 ORDER BY usage_count DESC, name ASC LIMIT ?`
                  )
                  .all(MAX_TAG_SCAN_ROWS)
            : db
                  .prepare<unknown[], { name: string; usage_count: number }>(
                      `SELECT t.name, COUNT(et.entry_id) AS usage_count
                       FROM tags t
                       JOIN entry_tags et ON et.tag_id = t.id
                       JOIN memory_journal mj ON mj.id = et.entry_id
                       WHERE mj.deleted_at IS NULL AND mj.is_archived = 0 AND mj.workspace_id = ?
                       GROUP BY t.id, t.name
                       ORDER BY usage_count DESC, t.name ASC
                       LIMIT ?`
                  )
                  .all(scopeId, MAX_TAG_SCAN_ROWS)

    const byNorm = new Map<string, { name: string; usageCount: number }[]>()
    for (const r of rows) {
        const norm = r.name.toLowerCase().replace(TAG_SEPARATOR_RE, '-').replace(TAG_TRAILING_S_RE, '')
        const arr = byNorm.get(norm)
        if (arr === undefined) byNorm.set(norm, [{ name: r.name, usageCount: r.usage_count }])
        else arr.push({ name: r.name, usageCount: r.usage_count })
    }

    const groups: { normalized: string; tags: { name: string; usageCount: number }[] }[] = []
    for (const [normalized, tags] of byNorm.entries()) {
        if (tags.length > 1) groups.push({ normalized, tags })
    }
    return { totalGroups: groups.length, groups: groups.slice(0, MAX_SYNONYM_GROUPS) }
}

function queryCompactionAndOrphans(
    db: Database,
    scopeId: string,
    olderThanDays: number,
    orphanWindowDays: number,
    sampleLimit: number
): Pick<ConsolidationPlanResult, 'compactionBacklog' | 'recentOrphans'> {
    const wsFilter = scopeId !== '*' ? 'AND memory_journal.workspace_id = ?' : ''
    const wsParams = scopeId !== '*' ? [scopeId] : []
    const compactionCutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString()
    const excludedTagsJson = JSON.stringify(COMPACTION_EXCLUDED_TAGS)
    // [INVARIANT] Materialized excluded_tag_ids (compactionIter) + two separate relationship NOT EXISTS (orphanIter) enable covering index probes.
    const compactionIter = db
        .prepare<unknown[], { id: number; workspace_id: string }>(
            `WITH excluded_tag_ids AS MATERIALIZED (
                 SELECT id AS tag_id FROM tags WHERE name IN (SELECT value FROM json_each(?))
             )
             SELECT memory_journal.id, memory_journal.workspace_id
             FROM memory_journal
             WHERE memory_journal.deleted_at IS NULL
               AND memory_journal.is_archived = 0
               AND memory_journal.timestamp < ?
               ${wsFilter}
               AND NOT EXISTS (
                   SELECT 1
                   FROM entry_tags et
                   WHERE et.entry_id = memory_journal.id
                     AND et.tag_id IN (SELECT tag_id FROM excluded_tag_ids)
               )
             ORDER BY memory_journal.timestamp DESC, memory_journal.id DESC`
        )
        .iterate(excludedTagsJson, compactionCutoff, ...wsParams)
    const compaction = collectStreamedWorkspaceBuckets(compactionIter, sampleLimit)

    const orphanCutoff = new Date(Date.now() - orphanWindowDays * 86_400_000).toISOString()
    const orphanIter = db
        .prepare<unknown[], { id: number; workspace_id: string }>(
            `SELECT memory_journal.id, memory_journal.workspace_id
             FROM memory_journal
             WHERE memory_journal.deleted_at IS NULL
               AND memory_journal.is_archived = 0
               AND memory_journal.timestamp >= ?
               ${wsFilter}
               AND NOT EXISTS (
                   SELECT 1 FROM relationships r
                   CROSS JOIN memory_journal p ON p.id = r.to_entry_id
                   WHERE r.from_entry_id = memory_journal.id
                     AND r.from_entry_id != r.to_entry_id
                     AND p.deleted_at IS NULL
               )
               AND NOT EXISTS (
                   SELECT 1 FROM relationships r
                   CROSS JOIN memory_journal p ON p.id = r.from_entry_id
                   WHERE r.to_entry_id = memory_journal.id
                     AND r.from_entry_id != r.to_entry_id
                     AND p.deleted_at IS NULL
               )
             ORDER BY memory_journal.timestamp DESC, memory_journal.id DESC`
        )
        .iterate(orphanCutoff, ...wsParams)
    const orphans = collectStreamedWorkspaceBuckets(orphanIter, sampleLimit)

    return {
        compactionBacklog: {
            olderThanDays,
            totalCandidates: compaction.total,
            eligibleWorkspaces: compaction.byWorkspace.filter((w) => w.count > 10).length,
            byWorkspace: compaction.byWorkspace,
        },
        recentOrphans: {
            windowDays: orphanWindowDays,
            totalOrphans: orphans.total,
            byWorkspace: orphans.byWorkspace,
        },
    }
}

/** Build a deterministic, bounded NREM consolidation plan via bounded read-only queries. */
export function buildConsolidationPlan(
    db: Database,
    options: ConsolidationPlanOptions = {}
): ConsolidationPlanResult {
    const rawWs = options.workspaceId?.trim()
    const scopeId = rawWs !== undefined && rawWs !== '' ? rawWs : '*'
    const olderThanDays = clampInt(options.olderThanDays, 14, 1, 365)
    const orphanWindowDays = clampInt(options.orphanWindowDays, 14, 1, 90)
    const sampleLimit = clampInt(options.sampleLimit, 20, 1, 50)

    const { activeEntryCount, scopeMismatches, nonPrimaryTypes, failedNonZeroTrust } =
        scanActiveEntriesStreaming(db, scopeId, sampleLimit, options.projectRegistry)
    const { compactionBacklog, recentOrphans } = queryCompactionAndOrphans(
        db,
        scopeId,
        olderThanDays,
        orphanWindowDays,
        sampleLimit
    )
    const synonymTagGroups = querySynonymTags(db, scopeId)
    const anchorBacklog = queryAnchorBacklog(db, scopeId)
    const auditLedgerHealth = checkAuditLedgerAnomalies(db, options.projectRegistry, scopeId)

    return {
        workspaceId: scopeId,
        activeEntryCount,
        scopeMismatches,
        nonPrimaryTypes,
        failedNonZeroTrust,
        compactionBacklog,
        recentOrphans,
        synonymTagGroups,
        anchorBacklog,
        auditLedgerHealth,
    }
}
