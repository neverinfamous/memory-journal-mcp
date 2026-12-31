/**
 * Shared-Anchor Peer Queries (Write-Time Suggestion & Batch Prefetch)
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'
import { isMissingTableError } from './schema-errors.js'

function hasCommitNarrativeTag(db: Database): boolean {
    try {
        const row = db
            .prepare<[], { id: number }>("SELECT id FROM tags WHERE LOWER(name) = 'commit-narrative' LIMIT 1")
            .get()
        return row !== undefined
    } catch (error) {
        if (isMissingTableError(error)) return false
        throw error
    }
}

function runWithOptionalTagSchema<T>(db: Database, execute: (includeTagCte: boolean) => T): T {
    if (!hasCommitNarrativeTag(db)) {
        return execute(false)
    }
    try {
        return execute(true)
    } catch (error) {
        if (isMissingTableError(error)) {
            return execute(false)
        }
        throw error
    }
}

function scopeOf(workspaceId?: string): { scoped: boolean; id: string } {
    const id = effectiveWorkspace(workspaceId)
    return { scoped: id !== '*', id }
}

function utcDateFloor(iso: string): string {
    const ms = Date.parse(iso)
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : iso.slice(0, 10)
}

/** ISO timestamp `days` days before now (UTC). */
export function isoDaysAgo(days: number, now: number = Date.now()): string {
    return new Date(now - Math.max(0, days) * 86_400_000).toISOString()
}

export interface SharedAnchorPeer {
    entryId: number
    entryType: string
    content: string
    sharedAnchors: number
    projectNumber?: number | null | undefined
}

function buildSharedAnchorScopeSql(
    sinceIso: string,
    workspaceId?: string,
    projectNumber?: number
): {
    invalidProject: boolean
    entryWs: string
    mineWs: string
    mineProj: string
    projClause: string
    scoped: boolean
    ws: string
    hasProj: boolean
    sinceFloor: string
} {
    const invalidProject =
        projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)
    const { scoped, id: ws } = scopeOf(workspaceId)
    const hasProj = projectNumber !== undefined
    return {
        invalidProject,
        // [INVARIANT] Wildcard ('*') anchor queries still enforce same-workspace non-archived peers and self-loop exclusion.
        entryWs: scoped ? ' AND m.workspace_id = ?' : ' AND m.workspace_id = me.workspace_id',
        mineWs: scoped ? ' AND me.workspace_id = ?' : '',
        mineProj: hasProj ? ' AND me.project_number = ?' : '',
        projClause: hasProj ? ' AND m.project_number = ?' : '',
        scoped,
        ws,
        hasProj,
        sinceFloor: utcDateFloor(sinceIso),
    }
}

function buildSingleSharedAnchorsSql(
    scope: ReturnType<typeof buildSharedAnchorScopeSql>,
    includeTagCte: boolean
): string {
    const cnCte = includeTagCte
        ? `cn_tag AS MATERIALIZED (
                 SELECT id AS tag_id FROM tags WHERE LOWER(name) = 'commit-narrative'
             ),`
        : ''
    const narrativeExpr = includeTagCte
        ? `EXISTS (
                            SELECT 1 FROM cn_tag ct
                            CROSS JOIN entry_tags et ON et.entry_id = m.id AND et.tag_id = ct.tag_id
                        )`
        : '0'
    return `WITH ${cnCte}
             top_ids AS MATERIALIZED (
                 SELECT m.id AS entry_id,
                        COUNT(DISTINCT other.anchor_path) AS shared,
                        ${narrativeExpr} AS is_narrative,
                        CASE WHEN m.entry_type IN ('project_decision', 'bug_fix') THEN 0 ELSE 1 END AS prio
                 FROM entry_anchors mine
                 CROSS JOIN memory_journal me ON me.id = mine.entry_id AND me.deleted_at IS NULL${scope.mineWs}${scope.mineProj}
                 CROSS JOIN entry_anchors other ON other.anchor_path = mine.anchor_path AND other.entry_id != mine.entry_id
                 CROSS JOIN memory_journal m ON m.id = other.entry_id AND m.deleted_at IS NULL AND m.is_archived = 0${scope.entryWs}
                 WHERE mine.entry_id = ?
                   -- [INVARIANT] YYYY-MM-DD floor enables SARGable index scans across ' '/'T' separators; julianday() enforces the exact sub-day cutoff.
                   AND m.timestamp >= ? AND julianday(m.timestamp) >= julianday(?)${scope.projClause}
                 GROUP BY m.id
                 ORDER BY is_narrative ASC, prio ASC, shared DESC, m.id DESC
                 LIMIT ?
             )
             SELECT top.entry_id, m.entry_type AS entry_type, m.content AS content, top.shared
             FROM top_ids top
             CROSS JOIN memory_journal m ON m.id = top.entry_id
             ORDER BY top.is_narrative ASC, top.prio ASC, top.shared DESC, top.entry_id DESC`
}

/**
 * Live in-scope entries (created on/after `sinceIso`) sharing at least one anchor path with
 * `entryId`, prioritizing non-`commit-narrative` peers (`project_decision`/`bug_fix` first), then
 * shared-anchor count and recency (backfilling with commit narratives when needed).
 */
export function queryEntriesSharingAnchors(
    db: Database,
    entryId: number,
    sinceIso: string,
    limit: number,
    workspaceId?: string,
    projectNumber?: number
): { entryId: number; entryType: string; content: string; sharedAnchors: number }[] {
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(entryId) || entryId <= 0) {
        return []
    }
    const scope = buildSharedAnchorScopeSql(sinceIso, workspaceId, projectNumber)
    if (scope.invalidProject) return []
    const params: unknown[] = [
        ...(scope.scoped ? [scope.ws] : []),
        ...(scope.hasProj ? [projectNumber] : []),
        ...(scope.scoped ? [scope.ws] : []),
        entryId,
        scope.sinceFloor,
        sinceIso,
        ...(scope.hasProj ? [projectNumber] : []),
        limit,
    ]
    const rows = runWithOptionalTagSchema(db, (includeTagCte) =>
        db
            .prepare<
                unknown[],
                { entry_id: number; entry_type: string; content: string; shared: number }
            >(buildSingleSharedAnchorsSql(scope, includeTagCte))
            .all(...params)
    )
    return rows.map((r) => ({
        entryId: r.entry_id,
        entryType: r.entry_type,
        content: r.content,
        sharedAnchors: r.shared,
    }))
}

function buildBatchSharedAnchorsSql(
    scope: ReturnType<typeof buildSharedAnchorScopeSql>,
    includeTagCte: boolean
): string {
    const cnCte = includeTagCte
        ? `cn_tag AS MATERIALIZED (
                SELECT id AS tag_id FROM tags WHERE LOWER(name) = 'commit-narrative'
            ),`
        : ''
    const narrativeOrder = includeTagCte
        ? `EXISTS (
                                SELECT 1 FROM cn_tag ct
                                CROSS JOIN entry_tags et ON et.entry_id = m.id AND et.tag_id = ct.tag_id
                            ) ASC,`
        : ''
    return `WITH ${cnCte}
            seed_ids AS MATERIALIZED (
                SELECT CAST(value AS INTEGER) AS id FROM json_each(?)
            ),
            ranked AS (
                SELECT
                    mine.entry_id AS source_id,
                    m.id AS entry_id,
                    COUNT(DISTINCT other.anchor_path) AS shared,
                    ROW_NUMBER() OVER (
                        PARTITION BY mine.entry_id
                        ORDER BY
                            ${narrativeOrder}
                            CASE WHEN m.entry_type IN ('project_decision', 'bug_fix') THEN 0 ELSE 1 END ASC,
                            COUNT(DISTINCT other.anchor_path) DESC,
                            m.id DESC
                    ) AS rn
                FROM seed_ids s
                CROSS JOIN entry_anchors mine ON mine.entry_id = s.id
                CROSS JOIN memory_journal me ON me.id = mine.entry_id AND me.deleted_at IS NULL${scope.mineWs}${scope.mineProj}
                CROSS JOIN entry_anchors other ON other.anchor_path = mine.anchor_path AND other.entry_id != mine.entry_id
                CROSS JOIN memory_journal m ON m.id = other.entry_id AND m.deleted_at IS NULL AND m.is_archived = 0${scope.entryWs}
                WHERE m.timestamp >= ? AND julianday(m.timestamp) >= julianday(?)${scope.projClause}
                GROUP BY mine.entry_id, m.id
            )
            SELECT r.source_id, r.entry_id, m.entry_type AS entry_type, m.content AS content, r.shared, m.project_number AS project_number
            FROM ranked r
            CROSS JOIN memory_journal m ON m.id = r.entry_id
            WHERE r.rn <= ?
            ORDER BY r.source_id ASC, r.rn ASC`
}

/**
 * Batch sibling of `queryEntriesSharingAnchors` for `auto_link` entry batches: returns up to
 * `limit` recent in-scope peers per requested `entryId` in one query, recording empty arrays
 * for IDs with zero peers so callers avoid per-entry fallback retries.
 */
export function queryEntriesSharingAnchorsBatch(
    db: Database,
    entryIds: readonly number[],
    sinceIso: string,
    limit: number,
    workspaceId?: string,
    projectNumber?: number
): Map<number, SharedAnchorPeer[]> {
    const out = new Map<number, SharedAnchorPeer[]>()
    if (entryIds.length === 0) return out
    const uniqueIds = Array.from(new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)))
    if (uniqueIds.length === 0) return out
    for (const id of uniqueIds) out.set(id, [])
    if (!Number.isSafeInteger(limit) || limit <= 0) return out
    const scope = buildSharedAnchorScopeSql(sinceIso, workspaceId, projectNumber)
    if (scope.invalidProject) return out
    const params: unknown[] = [
        JSON.stringify(uniqueIds),
        ...(scope.scoped ? [scope.ws] : []),
        ...(scope.hasProj ? [projectNumber] : []),
        ...(scope.scoped ? [scope.ws] : []),
        scope.sinceFloor,
        sinceIso,
        ...(scope.hasProj ? [projectNumber] : []),
        limit,
    ]
    const rows = runWithOptionalTagSchema(db, (includeTagCte) =>
        db
            .prepare<
                unknown[],
                {
                    source_id: number
                    entry_id: number
                    entry_type: string
                    content: string
                    shared: number
                    project_number: number | null
                }
            >(buildBatchSharedAnchorsSql(scope, includeTagCte))
            .all(...params)
    )
    for (const r of rows) {
        out.get(r.source_id)?.push({
            entryId: r.entry_id,
            entryType: r.entry_type,
            content: r.content,
            sharedAnchors: r.shared,
            projectNumber: r.project_number,
        })
    }
    return out
}
