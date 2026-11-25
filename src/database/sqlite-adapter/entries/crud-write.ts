import type { JournalEntry } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import type { CreateEntryInput } from '../../core/interfaces.js'
import type { EntriesSharedContext } from './shared.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { bucketInParams, runImmediateWriteTx, SCOPED_IN_PARAM_BUCKETS } from '../row-helpers.js'
import { insertAnchors } from './anchors.js'
import { getEntryById, getEntriesByIds } from './crud-read.js'
import { normalizeTag, performUpdateEntry } from './crud-update.js'
import type { UpdateEntryInput } from './crud-update.js'
import { buildEntryInsertPayload, ENTRY_INSERT_COLUMNS } from './crud-write-helpers.js'

function buildInsertEntrySql(extraColumns: readonly string[]): string {
    const cols = [...ENTRY_INSERT_COLUMNS, ...extraColumns]
    const placeholders = cols.map(() => '?').join(', ')
    return `INSERT INTO memory_journal (${cols.join(', ')}) VALUES (${placeholders})`
}

const INSERT_SQL_BASE = buildInsertEntrySql([])
const INSERT_SQL_AUTHOR = buildInsertEntrySql(['author'])
const INSERT_SQL_ORIGIN = buildInsertEntrySql(['origin_personal_id'])
const INSERT_SQL_AUTHOR_ORIGIN = buildInsertEntrySql(['author', 'origin_personal_id'])

function getInsertEntrySql(columns: readonly string[]): string {
    if (columns.length === ENTRY_INSERT_COLUMNS.length) return INSERT_SQL_BASE
    if (columns.length === ENTRY_INSERT_COLUMNS.length + 2) return INSERT_SQL_AUTHOR_ORIGIN
    return columns[ENTRY_INSERT_COLUMNS.length] === 'author'
        ? INSERT_SQL_AUTHOR
        : INSERT_SQL_ORIGIN
}

export type { UpdateEntryInput }

/** Identifies the failing item (array index or entry id) inside an all-or-nothing batch transaction. */
class BatchTransactionError extends Error {
    constructor(
        public readonly key: number,
        public readonly batchError: Error
    ) {
        super('Batch transaction failed')
        this.name = 'BatchTransactionError'
    }
}

function toError(err: unknown): Error {
    return err instanceof Error ? err : new Error(String(err))
}

/**
 * Runs `body` in a single transaction. Returns null on success, or the failing item's key
 * (index/id; -1 when the failure was not attributable to a single item) and its error.
 */
function runBatchTransaction(
    db: EntriesSharedContext['db'],
    body: () => void
): { key: number; error: Error } | null {
    try {
        runImmediateWriteTx(db, body)
        return null
    } catch (err: unknown) {
        if (err instanceof BatchTransactionError) {
            return { key: err.key, error: err.batchError }
        }
        return { key: -1, error: toError(err) }
    }
}

export function validateEntryInput(input: CreateEntryInput): { normalizedTimestamp: string } {
    if (input.workspaceId?.trim() === '*') {
        throw new ValidationError(
            "workspace_id '*' is a read-only cross-workspace selector and cannot be used to create an entry. Pass a specific workspace_id."
        )
    }
    if (
        input.projectNumber !== undefined &&
        (!Number.isSafeInteger(input.projectNumber) || input.projectNumber <= 0)
    ) {
        throw new ValidationError('project_number must be a positive integer.')
    }
    const rawTimestamp = (input.timestamp ?? new Date().toISOString()).trim()

    // Reject calendar rollovers (e.g. 2026-02-31) and normalize broad ISO-8601 inputs to UTC ISO.
    const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt ])/.exec(rawTimestamp)
    if (ymdMatch !== null) {
        const year = Number(ymdMatch[1])
        const month = Number(ymdMatch[2])
        const day = Number(ymdMatch[3])
        const probe = new Date(Date.UTC(year, month - 1, day))
        if (
            probe.getUTCFullYear() !== year ||
            probe.getUTCMonth() !== month - 1 ||
            probe.getUTCDate() !== day
        ) {
            throw new ValidationError(
                `Invalid timestamp format: ${rawTimestamp}. Expected a valid ISO 8601 date or timestamp.`
            )
        }
    }

    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(rawTimestamp)
        ? `${rawTimestamp}T00:00:00.000Z`
        : rawTimestamp
    const parsedTimestamp = new Date(candidate)
    if (Number.isNaN(parsedTimestamp.getTime())) {
        throw new ValidationError(
            `Invalid timestamp format: ${rawTimestamp}. Expected an ISO 8601 date or timestamp.`
        )
    }

    return { normalizedTimestamp: parsedTimestamp.toISOString() }
}

function insertEntryRow(
    context: EntriesSharedContext,
    input: CreateEntryInput
): { insertId: number; entry: JournalEntry } {
    const { db, tagsMgr } = context
    const { normalizedTimestamp: timestamp } = validateEntryInput(input)

    const doInsert = (): { insertId: number; entry: JournalEntry } => {
        const { columns, values, entryTemplate } = buildEntryInsertPayload(
            context,
            input,
            timestamp
        )
        const stmt = db.prepare(getInsertEntrySql(columns))
        const result = stmt.run(...values)
        const insertId = Number(result.lastInsertRowid)

        let tags: string[] = []
        if (input.tags !== undefined && input.tags.length > 0) {
            const uniqueTags = Array.from(
                new Set(input.tags.map(normalizeTag).filter((t) => t.length > 0))
            )
            if (uniqueTags.length > 0) {
                tagsMgr.linkTagsToEntry(insertId, uniqueTags)
                tags = uniqueTags
            }
        }

        if (input.anchors !== undefined && input.anchors.length > 0) {
            insertAnchors(context, insertId, input.anchors)
        }
        return {
            insertId,
            entry: {
                id: insertId,
                ...entryTemplate,
                tags,
            },
        }
    }

    return db.inTransaction ? doInsert() : runImmediateWriteTx(db, doInsert)
}

export function createEntry(context: EntriesSharedContext, input: CreateEntryInput): JournalEntry {
    return insertEntryRow(context, input).entry
}

export function updateEntry(
    context: EntriesSharedContext,
    id: number,
    input: UpdateEntryInput
): JournalEntry | null {
    const updated = performUpdateEntry(context, id, input)
    if (!updated) return null

    const readWs = '*' // [INVARIANT] ownership already enforced; destination may be registry-canonicalized
    return getEntryById(context, id, readWs)
}

export function deleteEntry(
    context: EntriesSharedContext,
    id: number,
    permanent = false,
    workspaceId?: string
): boolean {
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const hasWorkspaceFilter = scopeId !== '*'

    if (permanent) {
        const stmt = db.prepare(
            hasWorkspaceFilter
                ? 'DELETE FROM memory_journal WHERE id = ? AND workspace_id = ?'
                : 'DELETE FROM memory_journal WHERE id = ?'
        )
        const result = hasWorkspaceFilter ? stmt.run(id, scopeId) : stmt.run(id)
        return result.changes > 0
    }

    const stmt = db.prepare(
        hasWorkspaceFilter
            ? 'UPDATE memory_journal SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND workspace_id = ?'
            : 'UPDATE memory_journal SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL'
    )
    const now = new Date().toISOString()
    const result = hasWorkspaceFilter ? stmt.run(now, id, scopeId) : stmt.run(now, id)
    return result.changes > 0
}

export function restoreEntry(
    context: EntriesSharedContext,
    id: number,
    workspaceId?: string
): boolean {
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const hasWorkspaceFilter = scopeId !== '*'
    const stmt = db.prepare(
        hasWorkspaceFilter
            ? 'UPDATE memory_journal SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL AND workspace_id = ?'
            : 'UPDATE memory_journal SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL'
    )
    const result = hasWorkspaceFilter ? stmt.run(id, scopeId) : stmt.run(id)
    return result.changes > 0
}

export function createEntries(
    context: EntriesSharedContext,
    inputs: CreateEntryInput[]
): { created: JournalEntry[]; errors: { index: number; error: Error }[] } {
    if (inputs.length === 0) return { created: [], errors: [] }

    const { db } = context
    const createdIds: number[] = []

    const failure = runBatchTransaction(db, () => {
        for (let i = 0; i < inputs.length; i++) {
            const input = inputs[i]
            if (input === undefined) continue
            try {
                createdIds.push(insertEntryRow(context, input).insertId)
            } catch (err) {
                throw new BatchTransactionError(i, toError(err))
            }
        }
    })
    if (failure !== null) {
        return { created: [], errors: [{ index: failure.key, error: failure.error }] }
    }

    const resultsMap = getEntriesByIds(context, createdIds, '*')
    const created: JournalEntry[] = []
    const errors: { index: number; error: Error }[] = []
    createdIds.forEach((id, index) => {
        const entry = resultsMap.get(id)
        if (entry === undefined) {
            errors.push({
                index,
                error: new Error(`Entry ${String(id)} was written but could not be read back.`),
            })
        } else {
            created.push(entry)
        }
    })

    return { created, errors }
}

export function updateEntries(
    context: EntriesSharedContext,
    updates: ({ id: number } & Parameters<typeof updateEntry>[2])[]
): { updated: JournalEntry[]; notFound: number[]; errors: { id: number; error: Error }[] } {
    if (updates.length === 0) return { updated: [], notFound: [], errors: [] }

    const { db } = context
    const notFound: number[] = []
    const updatedIds: number[] = []

    const failure = runBatchTransaction(db, () => {
        for (const input of updates) {
            try {
                const updated = performUpdateEntry(context, input.id, input)
                if (updated) {
                    updatedIds.push(input.id)
                } else {
                    notFound.push(input.id)
                }
            } catch (err) {
                throw new BatchTransactionError(input.id, toError(err))
            }
        }
    })
    if (failure !== null) {
        return {
            updated: [],
            notFound: [],
            errors: [{ id: failure.key, error: failure.error }],
        }
    }

    const resultsMap = getEntriesByIds(context, updatedIds, '*')
    const updated: JournalEntry[] = []
    const errors: { id: number; error: Error }[] = []
    for (const id of updatedIds) {
        const entry = resultsMap.get(id)
        if (entry === undefined) {
            errors.push({
                id,
                error: new Error(`Entry ${String(id)} was updated but could not be read back.`),
            })
        } else {
            updated.push(entry)
        }
    }

    return { updated, notFound, errors }
}

function findExistingIdsForDelete(
    db: EntriesSharedContext['db'],
    uniqueIds: number[],
    permanent: boolean,
    scopeId: string
): Set<number> {
    const existingIds = new Set<number>()
    const hasWorkspaceFilter = scopeId !== '*'
    const deletedFilter = permanent ? '' : ' AND deleted_at IS NULL'
    const wsClause = hasWorkspaceFilter ? ' AND workspace_id = ?' : ''
    for (const { placeholders, params } of bucketInParams(uniqueIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], { id: number }>(
                `SELECT id FROM memory_journal WHERE id IN (${placeholders})${deletedFilter}${wsClause}`
            )
            .all(...(hasWorkspaceFilter ? [...params, scopeId] : params))
        for (const row of rows) existingIds.add(row.id)
    }
    return existingIds
}

function executeChunkedDelete(
    db: EntriesSharedContext['db'],
    toDelete: number[],
    permanent: boolean,
    scopeId: string
): void {
    const hasWorkspaceFilter = scopeId !== '*'
    const now = permanent ? '' : new Date().toISOString()
    for (const { placeholders, params } of bucketInParams(toDelete, SCOPED_IN_PARAM_BUCKETS)) {
        if (permanent) {
            const sql = hasWorkspaceFilter
                ? `DELETE FROM memory_journal WHERE id IN (${placeholders}) AND workspace_id = ?`
                : `DELETE FROM memory_journal WHERE id IN (${placeholders})`
            db.prepare(sql).run(...(hasWorkspaceFilter ? [...params, scopeId] : params))
        } else {
            const sql = hasWorkspaceFilter
                ? `UPDATE memory_journal SET deleted_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL AND workspace_id = ?`
                : `UPDATE memory_journal SET deleted_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL`
            db.prepare(sql).run(...(hasWorkspaceFilter ? [now, ...params, scopeId] : [now, ...params]))
        }
    }
}

export function deleteEntries(
    context: EntriesSharedContext,
    ids: number[],
    permanent = false,
    workspaceId?: string
): { deleted: number[]; notFound: number[]; errors: { id: number; error: Error }[] } {
    const { db } = context
    if (ids.length === 0) return { deleted: [], notFound: [], errors: [] }

    const uniqueIds = Array.from(new Set(ids))
    const scopeId = effectiveWorkspace(workspaceId)
    let notFound: number[] = []
    const deleted: number[] = []
    const errors: { id: number; error: Error }[] = []

    try {
        runImmediateWriteTx(db, () => {
            const existingIds = findExistingIdsForDelete(db, uniqueIds, permanent, scopeId)
            notFound = uniqueIds.filter((id) => !existingIds.has(id))
            const toDelete = uniqueIds.filter((id) => existingIds.has(id))
            if (toDelete.length === 0) return

            executeChunkedDelete(db, toDelete, permanent, scopeId)
            deleted.push(...toDelete)
        })
    } catch (err: unknown) {
        // Only plain DB errors can surface here (no per-item BatchTransactionError is thrown).
        errors.push({ id: -1, error: toError(err) })
        return { deleted: [], notFound, errors }
    }

    return { deleted, notFound, errors }
}
