/**
 * Briefing Graph Pivot Signal Queries
 *
 * Zero-extra-git-I/O indexed SQLite queries surfaced conditionally in the session
 * briefing (0 tokens when empty):
 * - unresolved `blocked_by` causal edges
 * - persisted `entry_anchors` staleness summary
 * - dirty working-tree files overlapping anchored decisions/high-impact notes
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'

export interface OpenBlockerEdge {
    blockedId: number
    blockerId: number
}

export interface StaleAnchorSummary {
    totalStaleEntries: number
    entryIds: number[]
}

const MAX_DIRTY_PATH_LOOKUP = 20

function scopeOf(workspaceId: string | undefined): { scoped: boolean; id: string } {
    const id = effectiveWorkspace(workspaceId)
    return { scoped: id !== '*', id }
}

/**
 * Unresolved `blocked_by` edges in scope (neither endpoint targeted by a live `resolved` edge).
 */
export function queryOpenBlockers(
    db: Database,
    limit: number,
    workspaceId?: string
): OpenBlockerEdge[] {
    if (limit <= 0) return []
    const { scoped, id: ws } = scopeOf(workspaceId)
    const fromWs = scoped ? ' AND f.workspace_id = ?' : ''
    const toWs = scoped ? ' AND t.workspace_id = ?' : ''
    const resWs = scoped ? ' AND rm.workspace_id = ?' : ''
    const params: unknown[] = [
        ...(scoped ? [ws, ws, ws] : []),
        limit,
    ]
    const rows = db
        .prepare<unknown[], { blocked_id: number; blocker_id: number }>(
            `SELECT r.from_entry_id AS blocked_id, r.to_entry_id AS blocker_id
             FROM relationships r
             CROSS JOIN memory_journal f ON f.id = r.from_entry_id AND f.deleted_at IS NULL${fromWs}
             CROSS JOIN memory_journal t ON t.id = r.to_entry_id AND t.deleted_at IS NULL${toWs}
             WHERE r.relationship_type = 'blocked_by'
               AND r.from_entry_id != r.to_entry_id
               AND NOT EXISTS (
                   SELECT 1 FROM relationships res
                   CROSS JOIN memory_journal rm ON rm.id = res.from_entry_id AND rm.deleted_at IS NULL${resWs}
                   WHERE res.relationship_type IN ('resolved', 'resolves')
                     AND (res.to_entry_id = r.from_entry_id OR res.to_entry_id = r.to_entry_id)
               )
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT ?`
        )
        .all(...params)
    return rows.map((r) => ({ blockedId: r.blocked_id, blockerId: r.blocker_id }))
}

/**
 * Count distinct live in-scope entries carrying persisted `status = 'stale'` anchors.
 */
export function queryStaleAnchorSummary(
    db: Database,
    limit: number,
    workspaceId?: string
): StaleAnchorSummary {
    if (limit <= 0) return { totalStaleEntries: 0, entryIds: [] }
    const { scoped, id: ws } = scopeOf(workspaceId)
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    const countParams: unknown[] = scoped ? [ws] : []
    const totalRow = db
        .prepare<unknown[], { cnt: number }>(
            `SELECT COUNT(DISTINCT ea.entry_id) AS cnt
             FROM entry_anchors ea
             CROSS JOIN memory_journal m ON m.id = ea.entry_id AND m.deleted_at IS NULL${wsClause}
             WHERE ea.status = 'stale'`
        )
        .get(...countParams)
    const totalStaleEntries = totalRow?.cnt ?? 0
    if (totalStaleEntries === 0) return { totalStaleEntries: 0, entryIds: [] }

    const idRows = db
        .prepare<unknown[], { entry_id: number }>(
            `SELECT DISTINCT ea.entry_id AS entry_id
             FROM entry_anchors ea
             CROSS JOIN memory_journal m ON m.id = ea.entry_id AND m.deleted_at IS NULL${wsClause}
             WHERE ea.status = 'stale'
             ORDER BY ea.entry_id DESC
             LIMIT ?`
        )
        .all(...countParams, limit)
    return {
        totalStaleEntries,
        entryIds: idRows.map((r) => r.entry_id),
    }
}

function normalizeDirtyPath(raw: string): string {
    return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * Indexed lookup of high-signal entries (`project_decision`, significant, or high-impact;
 * excluding `commit-narrative`) anchored to any of `dirtyPaths`.
 */
export function queryAnchoredEntriesForPaths(
    db: Database,
    dirtyPaths: readonly string[],
    limit: number,
    workspaceId?: string
): number[] {
    if (limit <= 0 || dirtyPaths.length === 0) return []
    const normalized = [...new Set(dirtyPaths.map(normalizeDirtyPath).filter(Boolean))].slice(
        0,
        MAX_DIRTY_PATH_LOOKUP
    )
    if (normalized.length === 0) return []

    const { scoped, id: ws } = scopeOf(workspaceId)
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    const params: unknown[] = [JSON.stringify(normalized), ...(scoped ? [ws] : []), limit]
    const rows = db
        .prepare<unknown[], { entry_id: number }>(
            `WITH paths(p) AS (SELECT CAST(value AS TEXT) FROM json_each(?))
             SELECT DISTINCT m.id AS entry_id,
                    CASE WHEN m.entry_type = 'project_decision' THEN 0 ELSE 1 END AS prio
             FROM paths
             CROSS JOIN entry_anchors ea ON ea.anchor_path = paths.p
             CROSS JOIN memory_journal m ON m.id = ea.entry_id AND m.deleted_at IS NULL${wsClause}
             WHERE (m.entry_type = 'project_decision' OR m.significance_type IS NOT NULL OR COALESCE(m.impact_score, 0) >= 0.7)
               AND NOT EXISTS (
                   SELECT 1 FROM entry_tags et
                   CROSS JOIN tags t ON t.id = et.tag_id
                   WHERE et.entry_id = m.id AND t.name = 'commit-narrative'
               )
             ORDER BY prio ASC, m.id DESC
             LIMIT ?`
        )
        .all(...params)
    return rows.map((r) => r.entry_id)
}
