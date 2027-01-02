import type { JournalEntry } from '../../../../types/index.js'
import {
    ALIASED_ENTRY_COLUMNS,
    ENTRY_COLUMNS,
    type EntriesSharedContext,
    rowsToEntries,
} from '../shared.js'
import { effectiveWorkspace } from '../../../workspace-scope.js'

export { getSearchFacets, type SearchFacetOptions } from './facets.js'

export function getEntriesAfter(
    context: EntriesSharedContext,
    limit: number,
    order: 'asc' | 'desc' = 'desc',
    workspaceId = 'default',
    projectNumber?: number,
    cursor?: { timestamp: string; id: number }
): JournalEntry[] {
    const { db, tagsMgr } = context
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
        return []
    }
    const scopeId = effectiveWorkspace(workspaceId)
    const sortDir = order === 'asc' ? 'ASC' : 'DESC'
    const cmpOp = order === 'asc' ? '>' : '<'
    const scoped = scopeId !== '*'
    const pnScoped = projectNumber !== undefined
    const cursorSql =
        cursor !== undefined
            ? ` AND (timestamp ${cmpOp} ? OR (timestamp = ? AND id ${cmpOp} ?))`
            : ''

    const stmt = db.prepare(`
        SELECT ${ENTRY_COLUMNS} FROM memory_journal
        WHERE deleted_at IS NULL${scoped ? ' AND workspace_id = ?' : ''}${pnScoped ? ' AND project_number = ?' : ''}${cursorSql}
        ORDER BY timestamp ${sortDir}, id ${sortDir}
        LIMIT ?
    `)
    const params: unknown[] = []
    if (scoped) params.push(scopeId)
    if (pnScoped) params.push(projectNumber)
    if (cursor !== undefined) params.push(cursor.timestamp, cursor.timestamp, cursor.id)
    params.push(limit)
    return rowsToEntries(tagsMgr, stmt.all(params))
}

export function getLatestEntryPerProject(
    context: EntriesSharedContext
): Map<string, { id: number; timestamp: string; entryType: string }> {
    const rows = context.db
        .prepare<
            unknown[],
            {
                workspace_id: string | null
                project_number: number
                id: number
                timestamp: string
                entry_type: string
            }
        >(
            `WITH top_ids AS MATERIALIZED (
                 SELECT workspace_id, project_number, id, timestamp
                 FROM (
                     SELECT workspace_id, project_number, id, timestamp,
                            ROW_NUMBER() OVER (
                                PARTITION BY workspace_id, project_number
                                ORDER BY timestamp DESC, id DESC
                            ) AS rn
                     FROM memory_journal
                     WHERE deleted_at IS NULL AND project_number IS NOT NULL
                 )
                 WHERE rn = 1
             )
             SELECT top.workspace_id, top.project_number, top.id, top.timestamp, m.entry_type
             FROM top_ids top
             CROSS JOIN memory_journal m ON m.id = top.id`
        )
        .all()
    const map = new Map<string, { id: number; timestamp: string; entryType: string }>()
    for (const r of rows) {
        const ws = r.workspace_id ?? 'default'
        map.set(`${ws}:${String(r.project_number)}`, {
            id: r.id,
            timestamp: r.timestamp,
            entryType: r.entry_type,
        })
    }
    return map
}

export function getEntriesByProject(
    context: EntriesSharedContext,
    projectNumber: number,
    limit = 50,
    workspaceId?: string
): JournalEntry[] {
    const { db, tagsMgr } = context
    if (
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        !Number.isSafeInteger(projectNumber) ||
        projectNumber <= 0
    ) {
        return []
    }
    const params: unknown[] = [projectNumber]
    let wsFilter = ''
    const scopeId = effectiveWorkspace(workspaceId)
    if (scopeId !== '*') {
        wsFilter = ' AND workspace_id = ?'
        params.push(scopeId)
    }
    params.push(limit)
    const rows = db
        .prepare(
            `SELECT ${ENTRY_COLUMNS} FROM memory_journal WHERE deleted_at IS NULL AND project_number = ?${wsFilter} ORDER BY timestamp DESC, id DESC LIMIT ?`
        )
        .all(...params)
    return rowsToEntries(tagsMgr, rows)
}

type CompositeScopedEntityColumn = 'issue_number' | 'pr_number' | 'workflow_run_id' | 'session_id'

function getEntriesByCompositeEntityColumn(
    context: EntriesSharedContext,
    column: CompositeScopedEntityColumn,
    value: number | string,
    limit: number,
    workspaceId?: string
): JournalEntry[] {
    const { db, tagsMgr } = context
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    if (column === 'session_id' && (typeof value !== 'string' || value.trim() === '')) return []
    if (
        column !== 'session_id' &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    ) {
        return []
    }
    const params: unknown[] = [value]
    const scopeId = effectiveWorkspace(workspaceId)
    const wsFilter = scopeId !== '*' ? ' AND workspace_id = ?' : ''
    if (scopeId !== '*') params.push(scopeId)
    params.push(limit)
    // [INVARIANT] Unary `+` on unscoped (`'*'`) queries keeps SQLite on the entity index instead of flipping to `idx_memory_journal_recent`.
    const sql =
        scopeId === '*'
            ? `WITH top_ids AS MATERIALIZED (
                   SELECT id FROM memory_journal
                   WHERE deleted_at IS NULL AND ${column} = ?
                   ORDER BY +timestamp DESC, +id DESC
                   LIMIT ?
               )
               SELECT ${ALIASED_ENTRY_COLUMNS}
               FROM top_ids top
               CROSS JOIN memory_journal e ON e.id = top.id
               ORDER BY e.timestamp DESC, e.id DESC`
            : `SELECT ${ENTRY_COLUMNS} FROM memory_journal WHERE deleted_at IS NULL AND ${column} = ?${wsFilter} ORDER BY timestamp DESC, id DESC LIMIT ?`
    const rows = db.prepare(sql).all(...params)
    return rowsToEntries(tagsMgr, rows)
}

export function getEntriesByIssue(
    context: EntriesSharedContext,
    issueNumber: number,
    limit = 50,
    workspaceId?: string
): JournalEntry[] {
    return getEntriesByCompositeEntityColumn(context, 'issue_number', issueNumber, limit, workspaceId)
}

export function getEntriesByPR(
    context: EntriesSharedContext,
    prNumber: number,
    limit = 50,
    workspaceId?: string
): JournalEntry[] {
    return getEntriesByCompositeEntityColumn(context, 'pr_number', prNumber, limit, workspaceId)
}

export function getEntriesByWorkflowRun(
    context: EntriesSharedContext,
    workflowRunId: number,
    limit = 50,
    workspaceId?: string
): JournalEntry[] {
    return getEntriesByCompositeEntityColumn(context, 'workflow_run_id', workflowRunId, limit, workspaceId)
}

export function getEntriesBySession(
    context: EntriesSharedContext,
    sessionId: string,
    limit = 50,
    workspaceId?: string
): JournalEntry[] {
    return getEntriesByCompositeEntityColumn(context, 'session_id', sessionId, limit, workspaceId)
}
