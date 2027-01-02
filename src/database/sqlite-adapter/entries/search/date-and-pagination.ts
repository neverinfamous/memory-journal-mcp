import type { JournalEntry, EntryType } from '../../../../types/index.js'
import { ValidationError } from '../../../../types/errors.js'
import {
    ENTRY_COLUMNS,
    ALIASED_ENTRY_COLUMNS,
    type EntriesSharedContext,
    rowsToEntries,
} from '../shared.js'
import { buildImportanceSqlExpression, buildImportanceCte } from '../importance.js'
import { encodeCursor, decodeCursor, type SortBy } from './cursor.js'
import {
    effectiveWorkspace,
    normalizeDateRangeStart,
    normalizeDateRangeEnd,
} from '../../../workspace-scope.js'
import {
    appendDateRangeFilters,
    buildExcludedTagsCte,
    buildImportanceSeedExtras,
    decodeDateRangeCursor,
} from './date-range-filters.js'

/** Importance-ranked page of recent entries (offset-paginated). */
function getRecentEntriesByImportance(
    context: EntriesSharedContext,
    limit: number,
    cursor: string | undefined,
    includeArchived: boolean,
    workspaceId: string,
    projectNumber: number | undefined,
    offset: number,
    excludeTags?: string[]
): { entries: JournalEntry[]; nextCursor?: string } {
    const { db, tagsMgr } = context
    if (!Number.isSafeInteger(limit) || limit <= 0) return { entries: [] }
    if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
        return { entries: [] }
    }

    let actualOffset = offset
    if (cursor !== undefined && cursor !== '') {
        const decoded = decodeCursor(cursor)
        if (decoded === null) {
            throw new ValidationError('Invalid cursor format')
        }
        if ('offset' in decoded) {
            actualOffset = decoded.offset
        } else {
            throw new ValidationError(
                'Timestamp keyset cursor cannot be used with importance sorting; omit cursor or re-run from page 1.'
            )
        }
    }
    if (!Number.isSafeInteger(actualOffset) || actualOffset < 0) return { entries: [] }
    const importanceExpr = buildImportanceSqlExpression()
    const scoped = workspaceId !== '*'
    const hasProject = projectNumber !== undefined
    const exclCte = buildExcludedTagsCte(excludeTags, 'memory_journal', 240)
    const extraConds = exclCte !== undefined ? exclCte.conds : []
    const hasWsCte = scoped || hasProject || !includeArchived || extraConds.length > 0
    const baseCte = buildImportanceCte(scoped, {
        projectNumber: hasProject,
        includeArchived,
        extraConds,
    })
    const cte = exclCte !== undefined ? `${exclCte.cteSql},\n            ${baseCte}` : baseCte

    const fetchLimit = limit + 1
    const params: unknown[] = [...(exclCte !== undefined ? exclCte.cteParams : [])]
    if (scoped) params.push(workspaceId)
    if (hasProject) params.push(projectNumber)
    params.push(fetchLimit, actualOffset)

    const topFromClause = hasWsCte
        ? `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id LEFT JOIN rel_stats rs ON e.id = rs.entry_id LEFT JOIN anchor_stats ans ON e.id = ans.entry_id LEFT JOIN entry_feedback ef ON e.id = ef.entry_id`
        : `FROM memory_journal e LEFT JOIN rel_stats rs ON e.id = rs.entry_id LEFT JOIN anchor_stats ans ON e.id = ans.entry_id LEFT JOIN entry_feedback ef ON e.id = ef.entry_id`
    const topWhereSql = hasWsCte ? '' : 'WHERE e.deleted_at IS NULL'

    const stmt = db.prepare(`
            WITH ${cte},
            top_ids AS MATERIALIZED (
                SELECT e.id, ${importanceExpr} AS importanceScore
                ${topFromClause}
                ${topWhereSql}
                ORDER BY importanceScore DESC, e.timestamp DESC, e.id DESC
                LIMIT ? OFFSET ?
            )
            SELECT ${ALIASED_ENTRY_COLUMNS}, top.importanceScore
            FROM top_ids top
            CROSS JOIN memory_journal e ON e.id = top.id
            ORDER BY top.importanceScore DESC, e.timestamp DESC, e.id DESC
        `)
    const allRows = stmt.all(params)
    const hasMore = allRows.length > limit
    const entries = rowsToEntries(tagsMgr, hasMore ? allRows.slice(0, limit) : allRows)

    if (hasMore) {
        return { entries, nextCursor: encodeCursor({ offset: actualOffset + limit }) }
    }
    return { entries }
}

function decodeRecentTimestampCursor(
    cursor: string | undefined,
    offset: number
): { cursorCondition: string; cursorParams: unknown[]; effectiveOffset: number } {
    let cursorCondition = ''
    const cursorParams: unknown[] = []
    let effectiveOffset = offset
    if (cursor !== undefined && cursor !== '') {
        const decoded = decodeCursor(cursor)
        if (decoded === null) {
            throw new ValidationError('Invalid cursor format')
        }
        if ('t' in decoded) {
            cursorCondition = ' AND (timestamp < ? OR (timestamp = ? AND id < ?))'
            cursorParams.push(decoded.t, decoded.t, decoded.id)
        } else if ('offset' in decoded) {
            effectiveOffset = decoded.offset
        }
    }
    return { cursorCondition, cursorParams, effectiveOffset }
}

export function getRecentEntries(
    context: EntriesSharedContext,
    limit: number,
    sortBy: SortBy = 'timestamp',
    cursor?: string,
    includeArchived = false,
    workspaceId = 'default',
    projectNumber?: number,
    offset = 0,
    excludeTags?: string[]
): { entries: JournalEntry[]; nextCursor?: string } {
    const { db, tagsMgr } = context
    if (!Number.isSafeInteger(limit) || limit <= 0) return { entries: [] }
    const scopeId = effectiveWorkspace(workspaceId)

    if (sortBy === 'importance' || sortBy === 'blended') {
        return getRecentEntriesByImportance(
            context,
            limit,
            cursor,
            includeArchived,
            scopeId,
            projectNumber,
            offset,
            excludeTags
        )
    }

    const exclCte = buildExcludedTagsCte(excludeTags, 'memory_journal', 240)
    const params: unknown[] = [...(exclCte !== undefined ? exclCte.cteParams : [])]
    if (scopeId !== '*') params.push(scopeId)
    if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
        return { entries: [] }
    }
    const projectCondition = projectNumber !== undefined ? ' AND project_number = ?' : ''
    if (projectNumber !== undefined) params.push(projectNumber)

    const { cursorCondition, cursorParams, effectiveOffset } = decodeRecentTimestampCursor(
        cursor,
        offset
    )
    if (!Number.isSafeInteger(effectiveOffset) || effectiveOffset < 0) return { entries: [] }
    params.push(...cursorParams)

    const withClause = exclCte !== undefined ? `WITH ${exclCte.cteSql}\n        ` : ''
    const excludeSql = exclCte !== undefined ? ` AND ${exclCte.conds.join(' AND ')}` : ''
    const offsetClause = cursorCondition === '' && effectiveOffset > 0 ? ' OFFSET ?' : ''
    const stmt = db.prepare(`
        ${withClause}SELECT ${ENTRY_COLUMNS} FROM memory_journal 
        WHERE deleted_at IS NULL ${!includeArchived ? 'AND is_archived = 0' : ''} ${scopeId !== '*' ? 'AND workspace_id = ?' : ''} ${projectCondition} ${cursorCondition}${excludeSql}
        ORDER BY timestamp DESC, id DESC LIMIT ?${offsetClause}
    `)
    const fetchLimit = limit + 1
    params.push(fetchLimit)
    if (offsetClause !== '') {
        params.push(effectiveOffset)
    }
    const allRows = stmt.all(params)
    const hasMore = allRows.length > limit
    const entries = rowsToEntries(tagsMgr, hasMore ? allRows.slice(0, limit) : allRows)

    if (hasMore) {
        if (cursorCondition === '' && effectiveOffset > 0) {
            return { entries, nextCursor: encodeCursor({ offset: effectiveOffset + limit }) }
        }
        const last = entries[entries.length - 1]
        if (last !== undefined) {
            return { entries, nextCursor: encodeCursor({ t: last.timestamp, id: last.id }) }
        }
    }

    return { entries }
}

export function getEntriesPage(
    context: EntriesSharedContext,
    offset: number,
    limit: number,
    order: 'asc' | 'desc' = 'desc',
    workspaceId = 'default',
    projectNumber?: number
): { entries: JournalEntry[]; nextCursor?: string } {
    const { db, tagsMgr } = context
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(offset) || offset < 0) {
        return { entries: [] }
    }
    if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
        return { entries: [] }
    }
    const scopeId = effectiveWorkspace(workspaceId)

    const sortDir = order === 'asc' ? 'ASC' : 'DESC'
    const scoped = scopeId !== '*'
    const projectSql = projectNumber !== undefined ? ' AND project_number = ?' : ''

    const stmt = db.prepare(`
        SELECT ${ENTRY_COLUMNS} FROM memory_journal 
        WHERE deleted_at IS NULL ${scoped ? 'AND workspace_id = ?' : ''}${projectSql}
        ORDER BY timestamp ${sortDir}, id ${sortDir} 
        LIMIT ? OFFSET ?
    `)
    const fetchLimit = limit + 1
    const projectParam = projectNumber !== undefined ? [projectNumber] : []
    const allRows = scoped
        ? stmt.all([scopeId, ...projectParam, fetchLimit, offset])
        : stmt.all([...projectParam, fetchLimit, offset])
    const hasMore = allRows.length > limit
    const entries = rowsToEntries(tagsMgr, hasMore ? allRows.slice(0, limit) : allRows)

    if (hasMore) {
        return { entries, nextCursor: encodeCursor({ offset: offset + limit }) }
    }

    return { entries }
}

interface DateRangeQueryOptions {
    entryType?: EntryType
    tags?: string[]
    excludeTags?: string[]
    cursor?: string
    isPersonal?: boolean
    projectNumber?: number
    issueNumber?: number
    prNumber?: number
    workflowRunId?: number
    limit?: number
    sortBy?: SortBy
    includeArchived?: boolean
    workspaceId?: string
}

// [INVARIANT] Positional ? bind order (excl_tags -> ws_entries -> outer WHERE -> LIMIT/OFFSET) must match formatDateRangeSql verbatim.
function buildDateRangeQuery(
    startDate: string,
    endDate: string,
    options: DateRangeQueryOptions | undefined
): { sql: string; params: unknown[]; useImportance: boolean; offset: number; limit: number } {
    const targetWs = effectiveWorkspace(options?.workspaceId)
    const useImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const { offset, hasKeyset, keysetT, keysetId } = decodeDateRangeCursor(options?.cursor)

    if (hasKeyset && useImportance) {
        throw new ValidationError(
            'Timestamp keyset cursor cannot be used with importance sorting; omit cursor or re-run from page 1.'
        )
    }

    const scopedCte = targetWs !== '*'
    const hasProject = options?.projectNumber !== undefined
    const includeArchived = options?.includeArchived === true
    const exclCte = buildExcludedTagsCte(options?.excludeTags, useImportance ? 'memory_journal' : 'e', 240)
    let cteExtraConds: string[] = []
    const conditions: string[] = []
    const params: unknown[] = [...(exclCte !== undefined ? exclCte.cteParams : [])]
    let hasWsCte = false

    if (useImportance) {
        if (scopedCte) params.push(targetWs)
        if (hasProject) params.push(options.projectNumber)
        const extras = buildImportanceSeedExtras({ ...options, startDate, endDate }, false, 'memory_journal', exclCte !== undefined)
        cteExtraConds = extras.conds
        if (exclCte !== undefined) cteExtraConds.push(...exclCte.conds)
        params.push(...extras.params)
        hasWsCte = scopedCte || hasProject || !includeArchived || cteExtraConds.length > 0
    }

    if (!hasWsCte) {
        conditions.push('e.deleted_at IS NULL')
        if (startDate.length > 0) {
            conditions.push('e.timestamp >= ?')
            params.push(normalizeDateRangeStart(startDate))
        }
        if (targetWs !== '*') {
            conditions.push('e.workspace_id = ?')
            params.push(targetWs)
        }
        if (!includeArchived) conditions.push('e.is_archived = 0')
        if (endDate.length > 0) {
            conditions.push('e.timestamp <= ?')
            params.push(normalizeDateRangeEnd(endDate))
        }
        appendDateRangeFilters(conditions, params, options, exclCte !== undefined)
        if (exclCte !== undefined) conditions.push(...exclCte.conds)
        if (hasKeyset) {
            conditions.push(`(e.timestamp < ? OR (e.timestamp = ? AND e.id < ?))`)
            params.push(keysetT, keysetT, keysetId)
        }
    }

    const unscopedEntitySeek =
        targetWs === '*' &&
        (options?.issueNumber !== undefined ||
            options?.prNumber !== undefined ||
            options?.workflowRunId !== undefined)
    const limit = options?.limit ?? 500
    params.push(limit + 1, offset)
    const sql = formatDateRangeSql(
        conditions, useImportance, scopedCte, hasProject, includeArchived,
        cteExtraConds, hasWsCte, unscopedEntitySeek, exclCte?.cteSql
    )
    return { sql, params, useImportance, offset, limit }
}

function formatDateRangeSql(
    conditions: string[],
    useImportance: boolean,
    scopedCte: boolean,
    hasProject: boolean,
    includeArchived: boolean,
    extraConds: readonly string[],
    hasWsCte: boolean,
    unscopedEntitySeek: boolean,
    exclCteSql?: string
): string {
    const exclPrefix = exclCteSql !== undefined ? `${exclCteSql},\n                ` : ''
    if (!useImportance) {
        if (unscopedEntitySeek) {
            // [INVARIANT] Unary `+` stops SQLite from preferring timestamp index over selective entity index on `*` queries.
            return `
                WITH ${exclPrefix}top_ids AS MATERIALIZED (
                    SELECT e.id FROM memory_journal e
                    WHERE ${conditions.join(' AND ')}
                    ORDER BY +e.timestamp DESC, +e.id DESC
                    LIMIT ? OFFSET ?
                )
                SELECT ${ALIASED_ENTRY_COLUMNS}
                FROM top_ids top
                CROSS JOIN memory_journal e ON e.id = top.id
                ORDER BY e.timestamp DESC, e.id DESC
            `
        }
        const withClause = exclCteSql !== undefined ? `WITH ${exclCteSql}\n            ` : ''
        return `
            ${withClause}SELECT ${ALIASED_ENTRY_COLUMNS} FROM memory_journal e
            WHERE ${conditions.join(' AND ')} ORDER BY e.timestamp DESC, e.id DESC LIMIT ? OFFSET ?
        `
    }
    const cte = buildImportanceCte(scopedCte, { projectNumber: hasProject, includeArchived, extraConds })
    const fromClause = hasWsCte
        ? `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id`
        : `FROM memory_journal e`
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return `
        WITH ${exclPrefix}${cte},
        top_ids AS MATERIALIZED (
            SELECT e.id, ${buildImportanceSqlExpression()} AS importanceScore
            ${fromClause}
            LEFT JOIN rel_stats rs ON e.id = rs.entry_id
            LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
            LEFT JOIN entry_feedback ef ON e.id = ef.entry_id
            ${whereSql}
            ORDER BY importanceScore DESC, e.timestamp DESC, e.id DESC
            LIMIT ? OFFSET ?
        )
        SELECT ${ALIASED_ENTRY_COLUMNS}, top.importanceScore
        FROM top_ids top
        CROSS JOIN memory_journal e ON e.id = top.id
        ORDER BY top.importanceScore DESC, e.timestamp DESC, e.id DESC
    `
}

export function searchByDateRange(
    context: EntriesSharedContext,
    startDate: string,
    endDate: string,
    options?: DateRangeQueryOptions
): { entries: JournalEntry[]; nextCursor?: string } {
    const { db, tagsMgr } = context
    const rawLimit = options?.limit ?? 500
    if (!Number.isSafeInteger(rawLimit) || rawLimit <= 0) return { entries: [] }
    if (
        options?.projectNumber !== undefined &&
        (!Number.isSafeInteger(options.projectNumber) || options.projectNumber <= 0)
    ) {
        return { entries: [] }
    }
    const { sql, params, useImportance, offset, limit } = buildDateRangeQuery(
        startDate,
        endDate,
        options
    )
    if (!Number.isSafeInteger(offset) || offset < 0) return { entries: [] }
    const allRows = db.prepare(sql).all(params)
    const hasMore = allRows.length > limit
    const entries = rowsToEntries(tagsMgr, hasMore ? allRows.slice(0, limit) : allRows)

    if (hasMore) {
        if (!useImportance) {
            const last = entries[entries.length - 1]
            if (last !== undefined) {
                return { entries, nextCursor: encodeCursor({ t: last.timestamp, id: last.id }) }
            }
        } else {
            return { entries, nextCursor: encodeCursor({ offset: offset + limit }) }
        }
    }

    return { entries }
}
