import type { Anchor, AnchorStatus } from '../../../types/index.js'
import type { EntriesSharedContext } from './shared.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { bucketInParams, runImmediateWriteTx, SCOPED_IN_PARAM_BUCKETS } from '../row-helpers.js'

export function getAnchorsByEntryIds(
    context: EntriesSharedContext,
    entryIds: number[],
    workspaceId?: string
): Map<number, Anchor[]> {
    const result = new Map<number, Anchor[]>()
    const safeIds = [...new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (safeIds.length === 0) return result

    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const wsClause = scopeId === '*' ? '' : ' AND mj.workspace_id = ?'
    for (const { placeholders, params } of bucketInParams(safeIds, SCOPED_IN_PARAM_BUCKETS)) {
        const stmt = db.prepare<unknown[], Anchor>(
            `SELECT ea.id, ea.entry_id as entryId, ea.anchor_path as anchorPath,
                    ea.anchor_type as anchorType, ea.status, ea.last_checked_at as lastCheckedAt,
                    ea.reviewed_at as reviewedAt
             FROM entry_anchors ea
             INNER JOIN memory_journal mj ON mj.id = ea.entry_id
             WHERE ea.entry_id IN (${placeholders}) AND mj.deleted_at IS NULL${wsClause}`
        )
        const rows = scopeId === '*' ? stmt.all(...params) : stmt.all(...params, scopeId)
        for (const row of rows) {
            let list = result.get(row.entryId)
            if (list === undefined) {
                list = []
                result.set(row.entryId, list)
            }
            list.push(row)
        }
    }
    return result
}

export function insertAnchors(
    context: EntriesSharedContext,
    entryId: number,
    anchors?: { anchorPath: string; anchorType: string; status?: string | undefined }[]
): void {
    if (!anchors || anchors.length === 0) return

    const { db } = context
    const stmt = db.prepare(`
        INSERT INTO entry_anchors (entry_id, anchor_path, anchor_type, status, last_checked_at)
        VALUES (?, ?, ?, ?, NULL)
    `)

    const runInsert = (): void => {
        for (const a of anchors) {
            stmt.run(entryId, a.anchorPath, a.anchorType, a.status ?? 'pending')
        }
    }
    if (db.inTransaction) {
        runInsert()
    } else {
        runImmediateWriteTx(db, runInsert)
    }
}

export function getAnchorsByEntryId(
    context: EntriesSharedContext,
    entryId: number,
    workspaceId?: string
): Anchor[] {
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    if (scopeId !== '*') {
        const stmt = db.prepare<unknown[], Anchor>(`
            SELECT ea.id, ea.entry_id as entryId, ea.anchor_path as anchorPath, ea.anchor_type as anchorType, ea.status, ea.last_checked_at as lastCheckedAt, ea.reviewed_at as reviewedAt
            FROM entry_anchors ea
            INNER JOIN memory_journal mj ON mj.id = ea.entry_id
            WHERE ea.entry_id = ? AND mj.workspace_id = ? AND mj.deleted_at IS NULL
        `)
        return stmt.all(entryId, scopeId)
    }
    const stmt = db.prepare<unknown[], Anchor>(`
        SELECT ea.id, ea.entry_id as entryId, ea.anchor_path as anchorPath, ea.anchor_type as anchorType, ea.status, ea.last_checked_at as lastCheckedAt, ea.reviewed_at as reviewedAt
        FROM entry_anchors ea
        INNER JOIN memory_journal mj ON mj.id = ea.entry_id
        WHERE ea.entry_id = ? AND mj.deleted_at IS NULL
    `)
    return stmt.all(entryId)
}

function buildRecentAnchoredEntriesSql(
    joinedClauses: readonly string[],
    narrowedStatusLiteral: "'pending'" | "'stale'" | undefined
): string {
    if (narrowedStatusLiteral !== undefined) {
        return `WITH anchored AS (
                     SELECT DISTINCT entry_id
                     FROM entry_anchors
                     WHERE status = ${narrowedStatusLiteral}
                 )
                 SELECT m.id AS id, m.timestamp AS timestamp
                 FROM anchored a
                 CROSS JOIN memory_journal m ON m.id = a.entry_id
                 WHERE ${joinedClauses.join(' AND ')}
                 ORDER BY
                     CASE
                         WHEN m.entry_type = 'project_decision' OR m.significance_type IS NOT NULL OR (typeof(m.impact_score) IN ('integer', 'real') AND m.impact_score >= 0.7) THEN 0
                         ELSE 1
                     END ASC,
                     m.timestamp DESC,
                     m.id DESC
                 LIMIT ?`
    }
    return `WITH anchored AS (
                 SELECT entry_id, MAX(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS has_stale
                 FROM entry_anchors
                 GROUP BY entry_id
             )
             SELECT m.id AS id, m.timestamp AS timestamp
             FROM anchored a
             CROSS JOIN memory_journal m ON m.id = a.entry_id
             WHERE ${joinedClauses.join(' AND ')}
             ORDER BY
                 CASE
                     WHEN a.has_stale = 1 THEN 0
                     WHEN m.entry_type = 'project_decision' OR m.significance_type IS NOT NULL OR (typeof(m.impact_score) IN ('integer', 'real') AND m.impact_score >= 0.7) THEN 1
                     ELSE 2
                 END ASC,
                 m.timestamp DESC,
                 m.id DESC
             LIMIT ?`
}

/**
 * Select anchored live non-archived entries for batch staleness sweeps so unanchored and
 * `commit-narrative` floods do not push persisted `stale` or high-signal anchored entries out of scope.
 * [INTENT] When `statusFilter` is `'pending'` or `'stale'`, push the literal status predicate down into
 * SQLite so partial covering indexes (`idx_entry_anchors_pending` / `idx_entry_anchors_stale`) match
 * and stale/valid entries never starve `pending` sweeps behind `LIMIT ?`.
 */
export function getRecentAnchoredEntries(
    context: EntriesSharedContext,
    limit: number,
    workspaceId?: string,
    projectNumber?: number,
    sessionId?: string,
    statusFilter?: 'pending' | 'stale' | 'all'
): { id: number; timestamp: string }[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const narrowedStatusLiteral =
        statusFilter === 'pending' ? "'pending'" : statusFilter === 'stale' ? "'stale'" : undefined
    const existsClause =
        narrowedStatusLiteral !== undefined
            ? `EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = m.id AND ea.status = ${narrowedStatusLiteral})`
            : 'EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = m.id)'
    const clauses = ['m.deleted_at IS NULL', 'm.is_archived = 0', existsClause]
    const params: unknown[] = []
    if (scopeId !== '*') {
        clauses.push('m.workspace_id = ?')
        params.push(scopeId)
    }
    if (projectNumber !== undefined) {
        if (!Number.isSafeInteger(projectNumber) || projectNumber <= 0) {
            return []
        }
        clauses.push('m.project_number = ?')
        params.push(projectNumber)
    }
    const trimmedSession = sessionId !== undefined && sessionId.trim() !== '' ? sessionId.trim() : undefined
    if (trimmedSession !== undefined) {
        clauses.push('m.session_id = ?')
        params.push(trimmedSession)
        params.push(limit)
        return db
            .prepare<unknown[], { id: number; timestamp: string }>(
                `SELECT m.id AS id, m.timestamp AS timestamp
                 FROM memory_journal m
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY m.timestamp DESC, m.id DESC
                 LIMIT ?`
            )
            .all(...params)
    }

    // [INTENT] Drive unscoped/workspace-scoped anchor sweeps from covering partial indexes
    // (`idx_entry_anchors_pending` / `idx_entry_anchors_stale` when narrowed, or
    // `idx_entry_anchors_entry_status_path` when unfiltered) so sparse-anchor journals do O(A) PK lookups.
    const joinedClauses = clauses.filter((c) => c !== existsClause)
    params.push(limit)
    return db
        .prepare<unknown[], { id: number; timestamp: string }>(
            buildRecentAnchoredEntriesSql(joinedClauses, narrowedStatusLiteral)
        )
        .all(...params)
}

/**
 * Update an anchor's status. The anchor must belong to an entry in `workspaceId`
 * (an omitted workspace means the default workspace); only an explicit '*' skips the scope.
 * Returns true when a row was changed.
 */
export function updateAnchorStatus(
    context: EntriesSharedContext,
    id: number,
    status: AnchorStatus,
    workspaceId?: string,
    projectNumber?: number
): boolean {
    const { db } = context
    const scope = effectiveWorkspace(workspaceId)
    const conditions = ['deleted_at IS NULL']
    const params: unknown[] = [status, id]
    if (scope !== '*') {
        conditions.push('workspace_id = ?')
        params.push(scope)
    }
    if (projectNumber !== undefined) {
        if (!Number.isSafeInteger(projectNumber) || projectNumber <= 0) {
            return false
        }
        conditions.push('project_number = ?')
        params.push(projectNumber)
    }
    // [INVARIANT] Only a `valid` transition stamps the ISO review baseline; other statuses leave it untouched
    // so a later staleness check counts commits since the last explicit/implicit review.
    const reviewStamp =
        status === 'valid' ? ", reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" : ''
    const result = db
        .prepare(
            `
        UPDATE entry_anchors
        SET status = ?, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')${reviewStamp}
        WHERE id = ?
          AND EXISTS (
              SELECT 1 FROM memory_journal mj
              WHERE mj.id = entry_anchors.entry_id AND ${conditions.join(' AND ')}
          )
    `
        )
        .run(...params)
    return result.changes > 0
}
