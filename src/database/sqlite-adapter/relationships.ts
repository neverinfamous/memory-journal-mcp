import type { Database } from 'better-sqlite3'
import type { Relationship, RelationshipType } from '../../types/index.js'
import type { NativeConnectionManager } from './native-connection.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { bucketInParams, DUAL_IN_PARAM_BUCKETS } from './row-helpers.js'
import {
    executeLinkEntriesMutation,
    executeUnlinkEntriesMutation,
    type RelationshipEndpointScope,
} from './relationship-mutations.js'
import {
    queryActiveThreads,
    queryAnchoredEntriesForPaths,
    queryDecisionConflicts,
    queryDownstreamImpact,
    queryEntriesSharingAnchors,
    queryEntriesSharingAnchorsBatch,
    queryEntryIdsByAnchorIds,
    queryEntryIdsByCommitShas,
    queryOpenBlockers,
    queryRecentLinkageStats,
    queryRecentNeighborhood,
    queryRelationshipDegrees,
    queryStaleAnchorSummary,
    querySupersededTargets,
    type ActiveThreadRow,
    type DecisionConflictPair,
    type DownstreamImpactEntry,
    type OpenBlockerEdge,
    type RecentLinkageStats,
    type RecentNeighborhood,
    type SharedAnchorPeer,
    type StaleAnchorSummary,
} from './graph-pivots.js'
import { CN_TAG_CTE_SQL } from './graph-pivots-signals.js'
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
        workspaceId?: string,
        endpointScope?: RelationshipEndpointScope
    ): Relationship {
        const inserted = executeLinkEntriesMutation(
            this.db,
            fromEntryId,
            toEntryId,
            relationshipType,
            description,
            workspaceId,
            endpointScope
        )
        if (inserted.duplicate !== true) {
            this.ctx.scheduleSave()
        }
        return inserted
    }

    unlinkEntries(
        fromEntryId: number,
        toEntryId: number,
        relationshipType?: RelationshipType,
        workspaceId?: string,
        endpointScope?: RelationshipEndpointScope
    ): { deletedCount: number } {
        const res = executeUnlinkEntriesMutation(
            this.db,
            fromEntryId,
            toEntryId,
            relationshipType,
            workspaceId,
            endpointScope
        )
        if (res.deletedCount > 0) {
            this.ctx.scheduleSave()
        }
        return res
    }

    /**
     * Relationships touching an entry. Omitted or blank `workspaceId` defaults to `'default'`;
     * unless `workspaceId === '*'`, both endpoints must belong to that effective workspace.
     */
    getRelationships(entryId: number, workspaceId?: string): Relationship[] {
        if (!Number.isSafeInteger(entryId) || entryId <= 0) return []
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const peerFilter = scoped
            ? 'mf.deleted_at IS NULL AND mt.deleted_at IS NULL AND mf.workspace_id = ? AND mt.workspace_id = ?'
            : 'mf.deleted_at IS NULL AND mt.deleted_at IS NULL'
        const buildParams = (first: unknown[]): unknown[] => (scoped ? [...first, scopeId, scopeId] : first)
        const rows = this.db
            .prepare<unknown[], Relationship>(
                `SELECT r.id as id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                        r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                 FROM relationships r
                 CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                 CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                 WHERE r.from_entry_id = ? AND r.from_entry_id != r.to_entry_id AND ${peerFilter}
                 UNION ALL
                 SELECT r.id as id, r.from_entry_id as fromEntryId, r.to_entry_id as toEntryId,
                        r.relationship_type as relationshipType, r.description, r.created_at as createdAt
                 FROM relationships r
                 CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                 CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                 WHERE r.to_entry_id = ? AND r.from_entry_id != ? AND ${peerFilter}
                 ORDER BY id ASC`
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
        const uniqueIds = Array.from(new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)))
        if (uniqueIds.length === 0) return result
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const wsFilter = scoped ? ' AND mf.workspace_id = ? AND mt.workspace_id = ?' : ''

        for (const id of uniqueIds) {
            result.set(id, [])
        }

        const seenRelIds = new Set<number>()
        for (const { placeholders, params } of bucketInParams(uniqueIds, DUAL_IN_PARAM_BUCKETS)) {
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

        for (const list of result.values()) {
            if (list.length > 1) {
                list.sort((a, b) => a.id - b.id)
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
        if (!Number.isSafeInteger(limit) || limit <= 0) return []
        const scopeId = effectiveWorkspace(workspaceId)
        const scoped = scopeId !== '*'
        const baseActiveFilter = `endpoint.deleted_at IS NULL AND peer.deleted_at IS NULL AND endpoint.is_archived = 0 AND peer.is_archived = 0`
        // [INTENT] Wildcard ('*') hub counts intentionally include cross-workspace bridge edges.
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
                `WITH ${CN_TAG_CTE_SQL},
                 top AS MATERIALIZED (
                     SELECT counts.entry_id, SUM(counts.link_count) as total_links
                     FROM (
                         ${linkFrom}
                         UNION ALL
                         ${linkTo}
                     ) counts
                     WHERE NOT EXISTS (
                         SELECT 1 FROM cn_tag ct
                         CROSS JOIN entry_tags et ON et.entry_id = counts.entry_id AND et.tag_id = ct.tag_id
                     )
                     GROUP BY counts.entry_id
                     ORDER BY total_links DESC, counts.entry_id DESC
                     LIMIT ?
                 )
                 SELECT top.entry_id, top.total_links, m.content
                 FROM top
                 CROSS JOIN memory_journal m ON m.id = top.entry_id
                 ORDER BY top.total_links DESC, top.entry_id DESC`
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
        // [INTENT] Wildcard ('*') orphan counts treat cross-workspace bridge edges as linked.
        const peerFilter = scoped ? ' AND p.workspace_id = ?' : ''
        const params: unknown[] = scoped ? [scopeId, scopeId, scopeId] : []

        const row = this.db
            .prepare<unknown[], { orphan_count: unknown }>(
                `SELECT COUNT(*) as orphan_count
                 FROM memory_journal e
                 WHERE e.deleted_at IS NULL${filter}
                   AND NOT EXISTS (
                       SELECT 1 FROM relationships r
                       CROSS JOIN memory_journal p ON p.id = r.to_entry_id
                       WHERE r.from_entry_id = e.id AND r.to_entry_id != r.from_entry_id AND p.deleted_at IS NULL${peerFilter}
                   )
                   AND NOT EXISTS (
                       SELECT 1 FROM relationships r
                       CROSS JOIN memory_journal p ON p.id = r.from_entry_id
                       WHERE r.to_entry_id = e.id AND r.from_entry_id != r.to_entry_id AND p.deleted_at IS NULL${peerFilter}
                   )`
            )
            .get(...params)

        return typeof row?.orphan_count === 'number' ? row.orphan_count : 0
    }

    // Graph pivots (briefing + memory://graph) — see graph-pivots.ts

    getRelationshipDegrees(entryIds: readonly number[], workspaceId?: string): Map<number, number> {
        return queryRelationshipDegrees(this.db, entryIds, workspaceId)
    }

    getActiveThreads(
        sinceIso: string,
        limit: number,
        workspaceId?: string,
        nowIso?: string
    ): ActiveThreadRow[] {
        return queryActiveThreads(this.db, sinceIso, limit, workspaceId, nowIso)
    }

    getSupersededTargets(sourceIds: readonly number[], workspaceId?: string): Set<number> {
        return querySupersededTargets(this.db, sourceIds, workspaceId)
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

    getDecisionConflicts(
        limit: number,
        workspaceId?: string,
        nowMs?: number
    ): DecisionConflictPair[] {
        return queryDecisionConflicts(this.db, limit, workspaceId, nowMs)
    }

    getEntryIdsByAnchorIds(anchorIds: readonly number[], workspaceId?: string): number[] {
        return queryEntryIdsByAnchorIds(this.db, anchorIds, workspaceId)
    }

    getDownstreamImpact(
        sourceEntryIds: readonly number[],
        workspaceId?: string,
        limit?: number
    ): DownstreamImpactEntry[] {
        return queryDownstreamImpact(this.db, sourceEntryIds, workspaceId, limit)
    }

    getStaleAnchorSummary(
        limit: number,
        workspaceId?: string,
        nowMs?: number
    ): StaleAnchorSummary {
        return queryStaleAnchorSummary(this.db, limit, workspaceId, nowMs)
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
