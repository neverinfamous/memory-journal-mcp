import type { Database } from 'better-sqlite3'
import type { Relationship, RelationshipType } from '../../types/index.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import type { NativeConnectionManager } from './native-connection.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { bucketInParams, DUAL_IN_PARAM_BUCKETS, runImmediateWriteTx } from './row-helpers.js'
import {
    queryActiveThreads,
    queryAnchoredEntriesForPaths,
    queryEntriesSharingAnchors,
    queryEntriesSharingAnchorsBatch,
    queryEntryIdsByCommitShas,
    queryOpenBlockers,
    queryRecentLinkageStats,
    queryRecentNeighborhood,
    queryRelationshipDegrees,
    queryStaleAnchorSummary,
    type ActiveThreadRow,
    type OpenBlockerEdge,
    type RecentLinkageStats,
    type RecentNeighborhood,
    type SharedAnchorPeer,
    type StaleAnchorSummary,
} from './graph-pivots.js'
import { notCommitNarrativeSql } from './graph-pivots-signals.js'
import {
    queryRepoMapAnchors,
    type RepoMapAnchorSummary,
} from './repo-map-anchors.js'
import {
    queryNeighborSummariesForEntries,
    type NeighborSummary,
    type NeighborSummaryOptions,
} from './neighbor-summaries.js'

export type { NeighborSummary, NeighborSummaryOptions }

export class RelationshipsManager {
    private ctx: NativeConnectionManager

    constructor(ctx: NativeConnectionManager) {
        this.ctx = ctx
    }

    private get db(): Database {
        return this.ctx.getNativeDb()
    }

    linkEntries(
        fromEntryId: number,
        toEntryId: number,
        relationshipType: RelationshipType,
        description?: string,
        workspaceId?: string
    ): Relationship {
        if (fromEntryId === toEntryId) {
            throw new ValidationError(
                'Cannot create a self-referential relationship (from_entry_id === to_entry_id).'
            )
        }
        const db = this.db

        // [INVARIANT] A supplied workspace, including '', scopes both endpoints ('' is default).
        // Omitted workspace stays unscoped so both endpoints must share one workspace. '*' stays unscoped.
        const scopeId = workspaceId === undefined ? undefined : effectiveWorkspace(workspaceId)
        const scoped = scopeId !== undefined && scopeId !== '*'
        const createdAt = new Date().toISOString()
        const performInsert = (): number => {
            const rows = db
                .prepare<unknown[], { id: number; workspace_id: string }>(
                    `SELECT id, workspace_id FROM memory_journal WHERE id IN (?, ?) AND deleted_at IS NULL${scoped ? ' AND workspace_id = ?' : ''}`
                )
                .all(...(scoped ? [fromEntryId, toEntryId, scopeId] : [fromEntryId, toEntryId]))
            let fromRowWs: string | undefined
            let toRowWs: string | undefined
            for (const row of rows) {
                if (row.id === fromEntryId) fromRowWs = row.workspace_id
                if (row.id === toEntryId) toRowWs = row.workspace_id
            }
            if (fromRowWs === undefined) {
                throw new ResourceNotFoundError('Entry', String(fromEntryId))
            }
            if (toRowWs === undefined || (workspaceId === undefined && fromRowWs !== toRowWs)) {
                throw new ResourceNotFoundError('Entry', String(toEntryId))
            }

            const result = db
                .prepare(
                    `INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type, description, created_at)
                     VALUES (?, ?, ?, ?, ?)`
                )
                .run(fromEntryId, toEntryId, relationshipType, description ?? null, createdAt)

            return Number(result.lastInsertRowid)
        }
        const id = db.inTransaction
            ? performInsert()
            : typeof db.transaction === 'function'
              ? runImmediateWriteTx(db, performInsert)
              : performInsert()

        this.ctx.scheduleSave()

        return {
            id,
            fromEntryId,
            toEntryId,
            relationshipType,
            description: description ?? null,
            createdAt,
        }
    }

    /**
     * Relationships touching an entry. When `workspaceId` is provided (and not '*'), only
     * relationships whose both endpoints are in that workspace are returned.
     */
    getRelationships(entryId: number, workspaceId?: string): Relationship[] {
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const peerFilter = scoped
            ? 'mf.deleted_at IS NULL AND mt.deleted_at IS NULL AND mf.workspace_id = ? AND mt.workspace_id = ?'
            : 'mf.deleted_at IS NULL AND mt.deleted_at IS NULL'
        const buildParams = (first: unknown[]): unknown[] => (scoped ? [...first, scopeId, scopeId] : first)
        const rows = this.db
            .prepare<unknown[], Relationship>(
                `SELECT r.id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                        r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                 FROM relationships r
                 CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                 CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                 WHERE r.from_entry_id = ? AND r.from_entry_id != r.to_entry_id AND ${peerFilter}
                 UNION ALL
                 SELECT r.id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                        r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                 FROM relationships r
                 CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                 CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                 WHERE r.to_entry_id = ? AND r.from_entry_id != ? AND ${peerFilter}`
            )
            .all(...buildParams([entryId]), ...buildParams([entryId, entryId]))

        return rows
    }

    getRelationshipsForEntries(
        entryIds: number[],
        workspaceId?: string
    ): Map<number, Relationship[]> {
        const result = new Map<number, Relationship[]>()
        if (entryIds.length === 0) return result
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const wsFilter = scoped ? ' AND mf.workspace_id = ? AND mt.workspace_id = ?' : ''

        for (const id of entryIds) {
            result.set(id, [])
        }

        const seenRelIds = new Set<number>()
        for (const { placeholders, params } of bucketInParams(entryIds, DUAL_IN_PARAM_BUCKETS)) {
            const sql = `SELECT r.id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                                r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                         FROM relationships r
                         CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                         CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                         WHERE r.from_entry_id IN (${placeholders})
                           AND r.from_entry_id != r.to_entry_id
                           AND mf.deleted_at IS NULL AND mt.deleted_at IS NULL${wsFilter}
                         UNION ALL
                         SELECT r.id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                                r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                         FROM relationships r
                         CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                         CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                         WHERE r.to_entry_id IN (${placeholders})
                           AND r.from_entry_id != r.to_entry_id
                           AND mf.deleted_at IS NULL AND mt.deleted_at IS NULL${wsFilter}`
            const wsParams = scoped ? [scopeId, scopeId] : []
            const rows = this.db
                .prepare<unknown[], Relationship>(sql)
                .all(...params, ...wsParams, ...params, ...wsParams)

            for (const row of rows) {
                if (seenRelIds.has(row.id)) continue
                seenRelIds.add(row.id)

                const rel = {
                    id: row.id,
                    fromEntryId: row.fromEntryId,
                    toEntryId: row.toEntryId,
                    relationshipType: row.relationshipType,
                    description: row.description,
                    createdAt: row.createdAt,
                }
                const fromList = result.get(row.fromEntryId)
                if (fromList) {
                    fromList.push(rel)
                }
                if (row.fromEntryId !== row.toEntryId) {
                    const toList = result.get(row.toEntryId)
                    if (toList) {
                        toList.push(rel)
                    }
                }
            }
        }

        return result
    }

    getNeighborSummariesForEntries(
        entryIds: number[],
        opts?: NeighborSummaryOptions
    ): Map<number, NeighborSummary[]> {
        return queryNeighborSummariesForEntries(this.db, entryIds, opts)
    }

    /**
     * Get the top relationship hubs — entries with the most connections.
     * Used by the briefing resource to surface knowledge graph highlights.
     */
    getRelationshipHubs(
        limit: number,
        workspaceId?: string
    ): { entryId: number; content: string; totalLinks: number }[] {
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const baseActiveFilter = `endpoint.deleted_at IS NULL AND peer.deleted_at IS NULL AND endpoint.is_archived = 0 AND peer.is_archived = 0 AND ${notCommitNarrativeSql('endpoint')}`
        const peerFilter = scoped
            ? `${baseActiveFilter} AND endpoint.workspace_id = ? AND peer.workspace_id = ?`
            : baseActiveFilter
        const linkFrom = `SELECT r.from_entry_id as entry_id, COUNT(*) as link_count
               FROM relationships r
               JOIN memory_journal endpoint ON endpoint.id = r.from_entry_id
               JOIN memory_journal peer ON peer.id = r.to_entry_id
               WHERE ${peerFilter} AND r.from_entry_id != r.to_entry_id
               GROUP BY r.from_entry_id`
        const linkTo = `SELECT r.to_entry_id as entry_id, COUNT(*) as link_count
               FROM relationships r
               JOIN memory_journal endpoint ON endpoint.id = r.to_entry_id
               JOIN memory_journal peer ON peer.id = r.from_entry_id
               WHERE ${peerFilter} AND r.from_entry_id != r.to_entry_id
               GROUP BY r.to_entry_id`
        const params: unknown[] = scoped
            ? [scopeId, scopeId, scopeId, scopeId, limit]
            : [limit]
        const rows = this.db
            .prepare<unknown[], { entry_id: number; total_links: number; content: string }>(
                `WITH top AS MATERIALIZED (
                     SELECT counts.entry_id, SUM(counts.link_count) as total_links
                     FROM (
                         ${linkFrom}
                         UNION ALL
                         ${linkTo}
                     ) counts
                     GROUP BY counts.entry_id
                     ORDER BY total_links DESC, counts.entry_id DESC
                     LIMIT ?
                 )
                 SELECT top.entry_id, top.total_links, m.content
                 FROM top
                 JOIN memory_journal m ON top.entry_id = m.id`
            )
            .all(...params)

        return rows.map((row) => ({
            entryId: row.entry_id,
            totalLinks: row.total_links,
            content: row.content,
        }))
    }

    /**
     * Count entries with no relationships (orphans).
     * Used by the briefing resource to compute orphan ratio.
     */
    getOrphanCount(workspaceId?: string): number {
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const filter = scoped ? ' AND e.workspace_id = ?' : ''
        const peerFilter = scoped ? ' AND p.workspace_id = ?' : ''
        const params: unknown[] = scoped ? [scopeId, scopeId, scopeId] : []

        const row = this.db
            .prepare<unknown[], { orphan_count: unknown }>(
                `SELECT COUNT(*) as orphan_count
                 FROM memory_journal e
                 WHERE e.deleted_at IS NULL${filter}
                   AND NOT EXISTS (
                       SELECT 1 FROM relationships r
                       JOIN memory_journal p ON p.id = r.to_entry_id
                       WHERE r.from_entry_id = e.id AND r.to_entry_id != r.from_entry_id AND p.deleted_at IS NULL${peerFilter}
                   )
                   AND NOT EXISTS (
                       SELECT 1 FROM relationships r
                       JOIN memory_journal p ON p.id = r.from_entry_id
                       WHERE r.to_entry_id = e.id AND r.from_entry_id != r.to_entry_id AND p.deleted_at IS NULL${peerFilter}
                   )`
            )
            .get(...params)

        return typeof row?.orphan_count === 'number' ? row.orphan_count : 0
    }

    // ------------------------------------------------------------------
    // Graph pivots (briefing + memory://graph) — see graph-pivots.ts
    // ------------------------------------------------------------------

    getRelationshipDegrees(entryIds: readonly number[], workspaceId?: string): Map<number, number> {
        return queryRelationshipDegrees(this.db, entryIds, workspaceId)
    }

    getActiveThreads(sinceIso: string, limit: number, workspaceId?: string): ActiveThreadRow[] {
        return queryActiveThreads(this.db, sinceIso, limit, workspaceId)
    }

    getRecentLinkageStats(sinceIso: string, workspaceId?: string): RecentLinkageStats {
        return queryRecentLinkageStats(this.db, sinceIso, workspaceId)
    }

    getEntryIdsByCommitShas(shas: readonly string[], workspaceId?: string): Map<string, number> {
        return queryEntryIdsByCommitShas(this.db, shas, workspaceId)
    }

    getRecentNeighborhood(sinceIso: string, edgeLimit: number, workspaceId?: string): RecentNeighborhood {
        return queryRecentNeighborhood(this.db, sinceIso, edgeLimit, workspaceId)
    }

    getEntriesSharingAnchors(
        entryId: number,
        sinceIso: string,
        limit: number,
        workspaceId?: string,
        projectNumber?: number
    ): { entryId: number; entryType: string; content: string; sharedAnchors: number }[] {
        return queryEntriesSharingAnchors(
            this.db,
            entryId,
            sinceIso,
            limit,
            workspaceId,
            projectNumber
        )
    }

    getEntriesSharingAnchorsBatch(
        entryIds: readonly number[],
        sinceIso: string,
        limit: number,
        workspaceId?: string,
        projectNumber?: number
    ): Map<number, SharedAnchorPeer[]> {
        return queryEntriesSharingAnchorsBatch(
            this.db,
            entryIds,
            sinceIso,
            limit,
            workspaceId,
            projectNumber
        )
    }

    getOpenBlockers(limit: number, workspaceId?: string): OpenBlockerEdge[] {
        return queryOpenBlockers(this.db, limit, workspaceId)
    }

    getStaleAnchorSummary(limit: number, workspaceId?: string): StaleAnchorSummary {
        return queryStaleAnchorSummary(this.db, limit, workspaceId)
    }

    getAnchoredEntriesForPaths(
        dirtyPaths: readonly string[],
        limit: number,
        workspaceId?: string
    ): number[] {
        return queryAnchoredEntriesForPaths(this.db, dirtyPaths, limit, workspaceId)
    }

    getRepoMapAnchors(
        workspaceId?: string,
        projectNumber?: number,
        limit?: number
    ): RepoMapAnchorSummary {
        return queryRepoMapAnchors(this.db, workspaceId, projectNumber, limit)
    }
}
