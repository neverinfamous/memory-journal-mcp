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
    appendExcludedTagFilters,
    buildPositiveTagSeedCondition,
    decodeDateRangeCursor,
} from './date-range-filters.js'
import { chunkedInPredicate } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
import {
    excludesCommitNarrative,
    legacyCommitExclusionSql,
} from '../../../../utils/legacy-commit-narrative.js'

function buildRecentExcludeTagsFilter(
    excludeTags: string[] | undefined,
    tableAlias: string
): { sql: string; params: unknown[] } {
    if (excludeTags === undefined || excludeTags.length === 0) {
        return { sql: '', params: [] }
    }
    const expandedExcluded = expandTagFilterValues(excludeTags)
    const parts: string[] = []
    const params: unknown[] = []
    if (expandedExcluded.length > 0) {
        const membership = chunkedInPredicate(
            expandedExcluded,
            (placeholders) =>
                `NOT EXISTS (SELECT 1 FROM entry_tags et_ex JOIN tags t_ex ON et_ex.tag_id = t_ex.id WHERE et_ex.entry_id = ${tableAlias}.id AND LOWER(t_ex.name) IN (${placeholders}))`,
            'AND'
        )
        parts.push(membership.sql)
        params.push(...membership.params)
    }
    if (excludesCommitNarrative(expandedExcluded)) {
        parts.push(legacyCommitExclusionSql(tableAlias))
    }
    return {
        sql: parts.length > 0 ? ` AND ${parts.join(' AND ')}` : '',
        params,
    }
}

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
    const importanceExpr = buildImportanceSqlExpression()
    const scoped = workspaceId !== '*'
    const hasProject = projectNumber !== undefined
    const hasWsCte = scoped || hasProject || !includeArchived
    const cte = buildImportanceCte(scoped, {
        projectNumber: hasProject,
        includeArchived,
    })
    const excludeFilter = buildRecentExcludeTagsFilter(excludeTags, 'e')

    const params: unknown[] = []
    if (scoped) params.push(workspaceId)
    if (hasProject) params.push(projectNumber)
    if (!hasWsCte) {
        if (scoped) params.push(workspaceId)
        if (hasProject) params.push(projectNumber)
    }
    params.push(...excludeFilter.params)
    params.push(limit, actualOffset)

    const topFromClause = hasWsCte
        ? `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id LEFT JOIN rel_stats rs ON e.id = rs.entry_id LEFT JOIN anchor_stats ans ON e.id = ans.entry_id`
        : `FROM memory_journal e LEFT JOIN rel_stats rs ON e.id = rs.entry_id LEFT JOIN anchor_stats ans ON e.id = ans.entry_id`
    const topWhereSql = hasWsCte
        ? excludeFilter.sql !== ''
            ? `WHERE ${excludeFilter.sql.slice(5)}`
            : ''
        : `WHERE e.deleted_at IS NULL ${!includeArchived ? 'AND e.is_archived = 0' : ''} ${scoped ? 'AND e.workspace_id = ?' : ''} ${hasProject ? 'AND e.project_number = ?' : ''}${excludeFilter.sql}`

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
            JOIN memory_journal e ON e.id = top.id
            ORDER BY top.importanceScore DESC, e.timestamp DESC, e.id DESC
        `)
    const rows = stmt.all(params)
    const entries = rowsToEntries(tagsMgr, rows)

    if (entries.length === limit && limit > 0) {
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

    const params: unknown[] = []
    if (scopeId !== '*') {
        params.push(scopeId)
    }

    let projectCondition = ''
    if (projectNumber !== undefined) {
        projectCondition = ' AND project_number = ?'
        params.push(projectNumber)
    }

    const { cursorCondition, cursorParams, effectiveOffset } = decodeRecentTimestampCursor(
        cursor,
        offset
    )
    params.push(...cursorParams)

    const excludeFilter = buildRecentExcludeTagsFilter(excludeTags, 'memory_journal')
    params.push(...excludeFilter.params)

    const offsetClause = cursorCondition === '' && effectiveOffset > 0 ? ' OFFSET ?' : ''
    const stmt = db.prepare(`
        SELECT ${ENTRY_COLUMNS} FROM memory_journal 
        WHERE deleted_at IS NULL ${!includeArchived ? 'AND is_archived = 0' : ''} ${scopeId !== '*' ? 'AND workspace_id = ?' : ''} ${projectCondition} ${cursorCondition}${excludeFilter.sql}
        ORDER BY timestamp DESC, id DESC LIMIT ?${offsetClause}
    `)
    params.push(limit)
    if (offsetClause !== '') {
        params.push(effectiveOffset)
    }
    const rows = stmt.all(params)
    const entries = rowsToEntries(tagsMgr, rows)

    if (entries.length === limit && limit > 0) {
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
    const projectParam = projectNumber !== undefined ? [projectNumber] : []
    const rows = scoped
        ? stmt.all([scopeId, ...projectParam, limit, offset])
        : stmt.all([...projectParam, limit, offset])
    const entries = rowsToEntries(tagsMgr, rows)

    if (entries.length === limit && limit > 0) {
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

function buildDateRangeCteExtras(
    startDate: string,
    endDate: string,
    options: DateRangeQueryOptions | undefined
): { extraConds: string[]; extraParams: unknown[] } {
    const extraConds: string[] = []
    const extraParams: unknown[] = []
    if (startDate.length > 0) {
        extraConds.push('timestamp >= ?')
        extraParams.push(normalizeDateRangeStart(startDate))
    }
    if (endDate.length > 0) {
        extraConds.push('timestamp <= ?')
        extraParams.push(normalizeDateRangeEnd(endDate))
    }
    if (options?.entryType !== undefined) {
        extraConds.push('entry_type = ?')
        extraParams.push(options.entryType)
    }
    if (options?.isPersonal !== undefined) {
        extraConds.push('is_personal = ?')
        extraParams.push(options.isPersonal ? 1 : 0)
    }
    if (options?.issueNumber !== undefined) {
        extraConds.push('issue_number = ?')
        extraParams.push(options.issueNumber)
    }
    if (options?.prNumber !== undefined) {
        extraConds.push('pr_number = ?')
        extraParams.push(options.prNumber)
    }
    if (options?.workflowRunId !== undefined) {
        extraConds.push('workflow_run_id = ?')
        extraParams.push(options.workflowRunId)
    }
    const tagSeed = buildPositiveTagSeedCondition(options?.tags)
    if (tagSeed !== null) {
        extraConds.push(tagSeed.sql)
        extraParams.push(...tagSeed.params)
    }
    return { extraConds, extraParams }
}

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
    let cteExtraConds: string[] = []
    const conditions: string[] = []
    const params: unknown[] = []
    let hasWsCte = false

    if (useImportance) {
        if (scopedCte) params.push(targetWs)
        if (hasProject) params.push(options.projectNumber)
        const extras = buildDateRangeCteExtras(startDate, endDate, options)
        cteExtraConds = extras.extraConds
        params.push(...extras.extraParams)
        hasWsCte = scopedCte || hasProject || !includeArchived || cteExtraConds.length > 0
    }

    if (hasWsCte) {
        appendExcludedTagFilters(conditions, params, options?.excludeTags)
    } else {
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
        appendDateRangeFilters(conditions, params, options)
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
    params.push(limit, offset)
    const sql = formatDateRangeSql(
        conditions,
        useImportance,
        scopedCte,
        hasProject,
        includeArchived,
        cteExtraConds,
        hasWsCte,
        unscopedEntitySeek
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
    unscopedEntitySeek: boolean
): string {
    if (!useImportance) {
        const orderClause = unscopedEntitySeek ? '+e.timestamp DESC, +e.id DESC' : 'e.timestamp DESC, e.id DESC'
        return `
            SELECT ${ALIASED_ENTRY_COLUMNS} FROM memory_journal e
            WHERE ${conditions.join(' AND ')} ORDER BY ${orderClause} LIMIT ? OFFSET ?
        `
    }
    const cte = buildImportanceCte(scopedCte, {
        projectNumber: hasProject,
        includeArchived,
        extraConds,
    })
    const fromClause = hasWsCte
        ? `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id`
        : `FROM memory_journal e`
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return `
        WITH ${cte},
        top_ids AS MATERIALIZED (
            SELECT e.id, ${buildImportanceSqlExpression()} AS importanceScore
            ${fromClause}
            LEFT JOIN rel_stats rs ON e.id = rs.entry_id
            LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
            ${whereSql}
            ORDER BY importanceScore DESC, e.timestamp DESC, e.id DESC
            LIMIT ? OFFSET ?
        )
        SELECT ${ALIASED_ENTRY_COLUMNS}, top.importanceScore
        FROM top_ids top
        JOIN memory_journal e ON e.id = top.id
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
    const { sql, params, useImportance, offset, limit } = buildDateRangeQuery(
        startDate,
        endDate,
        options
    )
    const rows = db.prepare(sql).all(params)
    const entries = rowsToEntries(tagsMgr, rows)

    if (entries.length === limit && limit > 0) {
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
