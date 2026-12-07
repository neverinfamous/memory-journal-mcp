/**
 * Atomic write mutations for `relationships` (`linkEntries` and `unlinkEntries`).
 */

import type { Database } from 'better-sqlite3'
import type { Relationship, RelationshipType } from '../../types/index.js'
import { QueryError, ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { runImmediateWriteTx } from './row-helpers.js'

function verifyScopedEndpoints(
    db: Database,
    fromEntryId: number,
    toEntryId: number,
    workspaceId: string | undefined,
    scopeId: string | undefined,
    scoped: boolean
): void {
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
}

export function executeLinkEntriesMutation(
    db: Database,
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

    // [INVARIANT] A supplied workspace, including '', scopes both endpoints ('' is default).
    // Omitted workspace stays unscoped so both endpoints must share one workspace. '*' stays unscoped.
    const scopeId = workspaceId === undefined ? undefined : effectiveWorkspace(workspaceId)
    const scoped = scopeId !== undefined && scopeId !== '*'
    const createdAt = new Date().toISOString()

    const performInsert = (): Relationship => {
        verifyScopedEndpoints(db, fromEntryId, toEntryId, workspaceId, scopeId, scoped)

        const result = db
            .prepare(
                `INSERT OR IGNORE INTO relationships (from_entry_id, to_entry_id, relationship_type, description, created_at)
                 VALUES (?, ?, ?, ?, ?)`
            )
            .run(fromEntryId, toEntryId, relationshipType, description ?? null, createdAt)

        if (result.changes === 0) {
            const existing = db
                .prepare<
                    unknown[],
                    {
                        id: number
                        fromEntryId: number
                        toEntryId: number
                        relationshipType: RelationshipType
                        description: string | null
                        createdAt: string
                    }
                >(
                    `SELECT id, from_entry_id AS fromEntryId, to_entry_id AS toEntryId,
                            relationship_type AS relationshipType, description, created_at AS createdAt
                     FROM relationships
                     WHERE from_entry_id = ? AND to_entry_id = ? AND relationship_type = ?`
                )
                .get(fromEntryId, toEntryId, relationshipType)
            if (existing !== undefined) {
                return { ...existing, duplicate: true }
            }
            throw new QueryError(
                `Failed to insert or locate relationship (${String(fromEntryId)} -> ${String(toEntryId)}, ${relationshipType})`
            )
        }

        return {
            id: Number(result.lastInsertRowid),
            fromEntryId,
            toEntryId,
            relationshipType,
            description: description ?? null,
            createdAt,
        }
    }

    return db.inTransaction
        ? performInsert()
        : typeof db.transaction === 'function'
          ? runImmediateWriteTx(db, performInsert)
          : performInsert()
}

export function executeUnlinkEntriesMutation(
    db: Database,
    fromEntryId: number,
    toEntryId: number,
    relationshipType?: RelationshipType,
    workspaceId?: string
): { deletedCount: number } {
    if (fromEntryId === toEntryId) {
        throw new ValidationError(
            'Cannot unlink a self-referential relationship (from_entry_id === to_entry_id).'
        )
    }
    if (workspaceId?.trim() === '*') {
        throw new ValidationError(
            "Wildcard workspace_id '*' is not supported for unlinking relationships. Specify a concrete workspace_id."
        )
    }
    const scopeId = workspaceId === undefined ? undefined : effectiveWorkspace(workspaceId)
    const scoped = scopeId !== undefined && scopeId !== '*'

    const performDelete = (): number => {
        verifyScopedEndpoints(db, fromEntryId, toEntryId, workspaceId, scopeId, scoped)

        const result =
            relationshipType !== undefined
                ? db
                      .prepare(
                          `DELETE FROM relationships
                           WHERE from_entry_id = ? AND to_entry_id = ? AND relationship_type = ?`
                      )
                      .run(fromEntryId, toEntryId, relationshipType)
                : db
                      .prepare(
                          `DELETE FROM relationships
                           WHERE from_entry_id = ? AND to_entry_id = ?`
                      )
                      .run(fromEntryId, toEntryId)
        return result.changes
    }

    const deletedCount = db.inTransaction
        ? performDelete()
        : typeof db.transaction === 'function'
          ? runImmediateWriteTx(db, performDelete)
          : performDelete()

    return { deletedCount }
}
