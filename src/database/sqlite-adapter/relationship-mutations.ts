/**
 * Atomic write mutations for `relationships` (`linkEntries` and `unlinkEntries`).
 */

import type { Database } from 'better-sqlite3'
import type { Relationship, RelationshipType } from '../../types/index.js'
import { QueryError, ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { runImmediateWriteTx } from './row-helpers.js'

export interface RelationshipEndpointScope {
    targetWorkspaceId?: string | undefined
    sourceProjectNumber?: number | undefined
    targetProjectNumber?: number | undefined
}

interface ScopedEndpointRow {
    id: number
    workspace_id: string
    project_number: number | null
}

function verifyScopedEndpoints(
    db: Database,
    fromEntryId: number,
    toEntryId: number,
    workspaceId: string | undefined,
    scopeId: string | undefined,
    scoped: boolean,
    endpointScope?: RelationshipEndpointScope
): void {
    const rawTargetWs = endpointScope?.targetWorkspaceId
    if (rawTargetWs !== undefined) {
        const trimmedTargetWs = rawTargetWs.trim()
        if (trimmedTargetWs === '') {
            throw new ValidationError('target_workspace_id cannot be blank.')
        }
        if (trimmedTargetWs === '*') {
            throw new ValidationError(
                "Wildcard target_workspace_id '*' is not supported for relationship mutations. Specify a concrete target_workspace_id."
            )
        }
    }
    const targetScopeId =
        rawTargetWs !== undefined ? effectiveWorkspace(rawTargetWs.trim()) : undefined

    const rows = db
        .prepare<unknown[], ScopedEndpointRow>(
            'SELECT id, workspace_id, project_number FROM memory_journal WHERE id IN (?, ?) AND deleted_at IS NULL'
        )
        .all(fromEntryId, toEntryId)
    let fromRow: ScopedEndpointRow | undefined
    let toRow: ScopedEndpointRow | undefined
    for (const row of rows) {
        if (row.id === fromEntryId) fromRow = row
        if (row.id === toEntryId) toRow = row
    }
    // [BOUNDARY] Throw ResourceNotFoundError (not ValidationError) inside the IMMEDIATE write tx
    // to prevent cross-workspace ID existence oracles and TOCTOU soft-delete/move races.
    if (fromRow === undefined || (scoped && fromRow.workspace_id !== scopeId)) {
        throw new ResourceNotFoundError('Entry', String(fromEntryId))
    }
    if (
        endpointScope?.sourceProjectNumber !== undefined &&
        fromRow.project_number !== endpointScope.sourceProjectNumber
    ) {
        throw new ResourceNotFoundError('Entry', String(fromEntryId))
    }
    const expectedTargetWs =
        targetScopeId ??
        (scoped ? scopeId : workspaceId === undefined ? fromRow.workspace_id : undefined)
    if (toRow === undefined || (expectedTargetWs !== undefined && toRow.workspace_id !== expectedTargetWs)) {
        throw new ResourceNotFoundError('Entry', String(toEntryId))
    }
    if (
        endpointScope?.targetProjectNumber !== undefined &&
        toRow.project_number !== endpointScope.targetProjectNumber
    ) {
        throw new ResourceNotFoundError('Entry', String(toEntryId))
    }
}

export function executeLinkEntriesMutation(
    db: Database,
    fromEntryId: number,
    toEntryId: number,
    relationshipType: RelationshipType,
    description?: string,
    workspaceId?: string,
    endpointScope?: RelationshipEndpointScope
): Relationship {
    if (fromEntryId === toEntryId) {
        throw new ValidationError(
            'Cannot create a self-referential relationship (from_entry_id === to_entry_id).'
        )
    }
    if (endpointScope?.targetWorkspaceId?.trim() === '*') {
        throw new ValidationError(
            "Wildcard target_workspace_id '*' is not supported for relationship mutations. Specify a concrete target_workspace_id."
        )
    }

    // [INVARIANT] A supplied workspace, including '', scopes the source endpoint ('' is default).
    // Omitted workspace stays unscoped so both endpoints must share one workspace unless targetWorkspaceId is passed. '*' stays unscoped for low-level adapter calls.
    const scopeId = workspaceId === undefined ? undefined : effectiveWorkspace(workspaceId)
    const scoped = scopeId !== undefined && scopeId !== '*'
    const createdAt = new Date().toISOString()

    const performInsert = (): Relationship => {
        verifyScopedEndpoints(
            db,
            fromEntryId,
            toEntryId,
            workspaceId,
            scopeId,
            scoped,
            endpointScope
        )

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
    workspaceId?: string,
    endpointScope?: RelationshipEndpointScope
): { deletedCount: number } {
    if (fromEntryId === toEntryId) {
        throw new ValidationError(
            'Cannot unlink a self-referential relationship (from_entry_id === to_entry_id).'
        )
    }
    // [BOUNDARY] Unlike low-level linkEntries (which permits adapter-internal '*'),
    // unlinkEntries fails closed on '*' at both handler and adapter boundaries.
    if (workspaceId?.trim() === '*') {
        throw new ValidationError(
            "Wildcard workspace_id '*' is not supported for unlinking relationships. Specify a concrete workspace_id."
        )
    }
    if (endpointScope?.targetWorkspaceId?.trim() === '*') {
        throw new ValidationError(
            "Wildcard target_workspace_id '*' is not supported for unlinking relationships. Specify a concrete target_workspace_id."
        )
    }
    const scopeId = workspaceId === undefined ? undefined : effectiveWorkspace(workspaceId)
    const scoped = scopeId !== undefined && scopeId !== '*'

    const performDelete = (): number => {
        verifyScopedEndpoints(
            db,
            fromEntryId,
            toEntryId,
            workspaceId,
            scopeId,
            scoped,
            endpointScope
        )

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
