import type { EntryType } from '../../../../types/index.js'
import { ValidationError } from '../../../../types/errors.js'
import { ALIASED_ENTRY_COLUMNS, type EntriesSharedContext } from '../shared.js'
import {
    buildImportanceSqlExpression,
    buildImportanceCte,
    buildScopedFtsImportanceCte,
} from '../importance.js'
import { sanitizeSearchQuery } from '../../../../utils/security-utils.js'
import { decodeCursor, type MatchStrategy, type SortBy } from './cursor.js'
import { sanitizeFtsQuery } from './fts-sanitizer.js'
import {
    appendStructuralFilterConditions,
    buildAnchorSeedCte,
    normalizeSearchAnchorPath,
    type StructuralFilterOptions,
} from './filter-clauses.js'

export type FtsTable = 'fts_content' | 'fts_trigram'
import {
    effectiveWorkspace,
    normalizeDateRangeStart,
    normalizeDateRangeEnd,
} from '../../../workspace-scope.js'
import {
    appendCombinedTagFilters,
    appendExcludedTagFilters,
    buildImportanceSeedExtras,
    buildTagSeedCte,
} from './date-range-filters.js'

export interface SearchQueryOptions extends StructuralFilterOptions {
    limit?: number | undefined
    isPersonal?: boolean | undefined
    projectNumber?: number | undefined
    issueNumber?: number | undefined
    prNumber?: number | undefined
    prStatus?: string | undefined
    workflowRunId?: number | undefined
    tags?: string[] | undefined
    excludeTags?: string[] | undefined
    entryType?: EntryType | undefined
    startDate?: string | undefined
    endDate?: string | undefined
    sortBy?: SortBy | undefined
    includeArchived?: boolean | undefined
    includeHighlights?: boolean | undefined
    exactMatch?: boolean | undefined
    skipImportanceAttachment?: boolean | undefined
    skipLikeFallback?: boolean | undefined
    workspaceId?: string | undefined
}

export interface SearchPosition {
    offset: number
    hasKeyset: boolean
    keysetT: string
    keysetId: number
    degradedCursor: boolean
    strategy?: MatchStrategy | undefined
}

export function readSearchPosition(options?: {
    cursor?: string | undefined
    offset?: number | undefined
}): SearchPosition {
    let offset = options?.offset ?? 0
    let keysetT = ''
    let keysetId = 0
    let hasKeyset = false
    let degradedCursor = false
    let strategy: MatchStrategy | undefined
    if (options?.cursor !== undefined && options.cursor !== '') {
        const decoded = decodeCursor(options.cursor)
        if (decoded === null) {
            throw new ValidationError('Invalid pagination cursor. Re-run the search without a cursor.')
        }
        if ('t' in decoded) {
            hasKeyset = true
            offset = 0
            keysetT = decoded.t
            keysetId = decoded.id
        } else {
            offset = decoded.offset
            degradedCursor = decoded.degraded === true
            strategy = decoded.strategy
        }
    }
    return { offset, hasKeyset, keysetT, keysetId, degradedCursor, strategy }
}

interface SearchSqlParts {
    ctePrefix: string
    fromClause: string
    orderExpr: string
    outerOrderExpr: string
    importanceCol: string
    hasMaterializedTopIds: boolean
}

function selectSearchFromClause(
    useMaterializedFtsOuter: boolean,
    useFts: boolean,
    ftsTable: FtsTable,
    needsImportance: boolean,
    hasWsCte: boolean,
    anchorSeedCteSql: string | undefined,
    tagSeedCteSql: string | undefined,
    joinClause: string
): string {
    if (useMaterializedFtsOuter) {
        return `FROM fts_hits fts CROSS JOIN memory_journal e ON e.id = fts.entry_id ${joinClause}`
    }
    if (useFts) return `FROM ${ftsTable} fts CROSS JOIN memory_journal e ON e.id = fts.rowid ${joinClause}`
    if (needsImportance && hasWsCte) {
        return `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id ${joinClause}`
    }
    if (anchorSeedCteSql !== undefined) {
        return `FROM anchor_hits ah CROSS JOIN memory_journal e ON e.id = ah.entry_id ${joinClause}`
    }
    if (tagSeedCteSql !== undefined) {
        return `FROM tag_hits th CROSS JOIN memory_journal e ON e.id = th.entry_id ${joinClause}`
    }
    return `FROM memory_journal e ${joinClause}`
}

function buildSearchSqlParts(
    options: SearchQueryOptions | undefined,
    useFts: boolean,
    targetWs: string,
    hasQuery: boolean,
    useMaterializedFtsOuter: boolean,
    hasWsCte: boolean,
    ftsTable: FtsTable,
    ftsHitsLimit: number | undefined,
    anchorSeedCteSql: string | undefined,
    tagSeedCteSql: string | undefined,
    importanceSeedExtraConds: readonly string[],
    ftsExtraConds: readonly string[]
): SearchSqlParts {
    const needsImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const importanceCol = needsImportance ? `, ${buildImportanceSqlExpression()} AS importanceScore` : ''
    const hasProject = options?.projectNumber !== undefined
    const includeArchived = options?.includeArchived === true

    const cteSegments: string[] = []
    if (anchorSeedCteSql !== undefined) cteSegments.push(anchorSeedCteSql)
    if (tagSeedCteSql !== undefined) cteSegments.push(tagSeedCteSql)
    if (needsImportance) {
        cteSegments.push(
            useFts && hasQuery
                ? buildScopedFtsImportanceCte(targetWs !== '*', {
                      ftsTable,
                      includeArchived,
                      projectNumber: hasProject,
                      ...(ftsHitsLimit !== undefined ? { maxHits: ftsHitsLimit } : {}),
                      ...(ftsExtraConds.length > 0 ? { extraConds: ftsExtraConds } : {}),
                  })
                : buildImportanceCte(targetWs !== '*', {
                      projectNumber: hasProject,
                      includeArchived,
                      extraConds: importanceSeedExtraConds,
                  })
        )
    }
    const ctePrefix = cteSegments.length > 0 ? `WITH ${cteSegments.join(',\n')},` : ''
    const joinClause = needsImportance
        ? `LEFT JOIN rel_stats rs ON e.id = rs.entry_id LEFT JOIN anchor_stats ans ON e.id = ans.entry_id`
        : ''
    const fromClause = selectSearchFromClause(
        useMaterializedFtsOuter, useFts, ftsTable, needsImportance, hasWsCte, anchorSeedCteSql, tagSeedCteSql, joinClause
    )

    let orderExpr = 'e.timestamp DESC, e.id DESC'
    let outerOrderExpr = 'e.timestamp DESC, e.id DESC'
    if (options?.sortBy === 'blended' && useFts) {
        const rankExpr = useMaterializedFtsOuter ? 'fts.fts_rank' : 'rank'
        orderExpr = `((-${rankExpr}) * (1.0 + 0.35 * importanceScore)) DESC, e.timestamp DESC, e.id DESC`
        outerOrderExpr = `((-top.fts_rank) * (1.0 + 0.35 * top.importanceScore)) DESC, e.timestamp DESC, e.id DESC`
    } else if (needsImportance) {
        orderExpr = `importanceScore DESC, e.timestamp DESC, e.id DESC`
        outerOrderExpr = `top.importanceScore DESC, e.timestamp DESC, e.id DESC`
    } else if (useFts) {
        orderExpr = `fts.rank, e.timestamp DESC, e.id DESC`
        outerOrderExpr = `top.fts_rank, e.timestamp DESC, e.id DESC`
    } else if (
        targetWs === '*' &&
        anchorSeedCteSql === undefined &&
        tagSeedCteSql === undefined &&
        (options?.issueNumber !== undefined ||
            options?.prNumber !== undefined ||
            options?.workflowRunId !== undefined ||
            (options?.sessionId !== undefined && options.sessionId.trim() !== ''))
    ) {
        orderExpr = '+e.timestamp DESC, +e.id DESC'
    }

    const hasMaterializedTopIds = useFts || needsImportance || anchorSeedCteSql !== undefined
    return { ctePrefix, fromClause, orderExpr, outerOrderExpr, importanceCol, hasMaterializedTopIds }
}

function appendFilterConditions(
    conditions: string[],
    params: unknown[],
    options: SearchQueryOptions | undefined,
    useAnchorSeedCte: boolean,
    skipTagSeed: boolean
): void {
    if (options?.isPersonal !== undefined) {
        conditions.push(`e.is_personal = ?`)
        params.push(options.isPersonal ? 1 : 0)
    }
    if (options?.projectNumber !== undefined) {
        conditions.push(`e.project_number = ?`)
        params.push(options.projectNumber)
    }
    if (options?.issueNumber !== undefined) {
        conditions.push(`e.issue_number = ?`)
        params.push(options.issueNumber)
    }
    if (options?.prNumber !== undefined) {
        conditions.push(`e.pr_number = ?`)
        params.push(options.prNumber)
    }
    if (options?.prStatus !== undefined) {
        conditions.push(`e.pr_status = ?`)
        params.push(options.prStatus)
    }
    if (options?.workflowRunId !== undefined) {
        conditions.push(`e.workflow_run_id = ?`)
        params.push(options.workflowRunId)
    }
    appendCombinedTagFilters(conditions, params, options?.tags, options?.excludeTags, skipTagSeed)
    if (options?.entryType !== undefined) {
        conditions.push(`e.entry_type = ?`)
        params.push(options.entryType)
    }
    if (options?.startDate !== undefined && options.startDate.length > 0) {
        conditions.push(`e.timestamp >= ?`)
        params.push(normalizeDateRangeStart(options.startDate))
    }
    if (options?.endDate !== undefined && options.endDate.length > 0) {
        conditions.push(`e.timestamp <= ?`)
        params.push(normalizeDateRangeEnd(options.endDate))
    }
    appendStructuralFilterConditions(conditions, params, options, useAnchorSeedCte)
}

function formatFinalSearchSql(
    parts: SearchSqlParts,
    whereSql: string,
    useFts: boolean,
    needsImportance: boolean,
    useMaterializedFtsOuter: boolean,
    hasTagSeedCte: boolean
): string {
    if (parts.hasMaterializedTopIds) {
        const selectIds = useMaterializedFtsOuter
            ? 'SELECT e.id, fts.fts_rank'
            : useFts
              ? 'SELECT e.id, fts.rank AS fts_rank'
              : 'SELECT e.id'
        return `
            ${parts.ctePrefix === '' ? 'WITH' : parts.ctePrefix}
            top_ids AS MATERIALIZED (
                ${selectIds}${parts.importanceCol}
                ${parts.fromClause}
                ${whereSql}
                ORDER BY ${parts.orderExpr}
                LIMIT ? OFFSET ?
            )
            SELECT ${ALIASED_ENTRY_COLUMNS}${needsImportance ? ', top.importanceScore' : ''}
            FROM top_ids top
            CROSS JOIN memory_journal e ON e.id = top.id
            ORDER BY ${parts.outerOrderExpr}
        `
    }
    const leadingWith = hasTagSeedCte ? parts.ctePrefix.slice(0, -1) : ''
    return `
            ${leadingWith}
            SELECT ${ALIASED_ENTRY_COLUMNS}
            ${parts.fromClause}
            ${whereSql}
            ORDER BY ${parts.orderExpr}
            LIMIT ? OFFSET ?
        `
}

function appendQueryTextConditions(
    conditions: string[],
    params: unknown[],
    queryStr: string,
    useFts: boolean,
    useMaterializedFtsOuter: boolean,
    sanitizedFts: string,
    ftsTable: FtsTable,
    verifyTokens: readonly string[] | undefined
): void {
    if (queryStr.length === 0 || useMaterializedFtsOuter) return
    if (useFts) {
        conditions.push(ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`)
        params.push(sanitizedFts)
    } else {
        conditions.push(`e.content LIKE '%' || ? || '%' ESCAPE '\\'`)
        params.push(sanitizeSearchQuery(queryStr))
    }
    if (useFts && verifyTokens !== undefined && verifyTokens.length > 0) {
        for (const escapedTok of verifyTokens) {
            conditions.push(`e.content LIKE '%' || ? || '%' ESCAPE '\\'`)
            params.push(escapedTok)
        }
    }
}

function collectInitialSearchParams(args: {
    anchorSeedParams: readonly string[] | undefined
    tagSeedParams: readonly string[] | undefined
    needsImportance: boolean
    useFts: boolean
    hasQuery: boolean
    sanitizedFts: string
    targetWs: string
    projectNumber: number | undefined
    ftsHitsLimit: number | undefined
    importanceSeedExtraParams: readonly unknown[]
    ftsExtraParams: readonly unknown[]
}): unknown[] {
    const params: unknown[] = []
    if (args.anchorSeedParams !== undefined) params.push(...args.anchorSeedParams)
    if (args.tagSeedParams !== undefined) params.push(...args.tagSeedParams)
    if (!args.needsImportance) return params
    if (args.useFts && args.hasQuery) {
        params.push(args.sanitizedFts)
        if (args.targetWs !== '*') params.push(args.targetWs)
        if (args.projectNumber !== undefined) params.push(args.projectNumber)
        params.push(...args.ftsExtraParams)
        if (args.ftsHitsLimit !== undefined) params.push(args.ftsHitsLimit)
    } else {
        if (args.targetWs !== '*') params.push(args.targetWs)
        if (args.projectNumber !== undefined) params.push(args.projectNumber)
        params.push(...args.importanceSeedExtraParams)
    }
    return params
}

function buildOuterWhereConditions(args: {
    hasSeededImportance: boolean
    targetWs: string
    options: SearchQueryOptions | undefined
    queryStr: string
    useFts: boolean
    useMaterializedFtsOuter: boolean
    sanitizedFts: string
    ftsTable: FtsTable
    verifyTokens: readonly string[] | undefined
    useAnchorSeedCte: boolean
    useTagSeedCte: boolean
    hasKeyset: boolean
    needsImportance: boolean
    keysetT: string
    keysetId: number
    params: unknown[]
}): string {
    const conditions: string[] = []
    const { options, params } = args
    if (!args.hasSeededImportance) {
        conditions.push('e.deleted_at IS NULL')
        if (args.targetWs !== '*') {
            conditions.push('e.workspace_id = ?')
            params.push(args.targetWs)
        }
        if (options?.includeArchived !== true) conditions.push('e.is_archived = 0')
    }
    appendQueryTextConditions(
        conditions, params, args.queryStr, args.useFts, args.useMaterializedFtsOuter,
        args.sanitizedFts, args.ftsTable, args.verifyTokens
    )
    if (args.hasSeededImportance) {
        if (options?.prStatus !== undefined) {
            conditions.push(`e.pr_status = ?`)
            params.push(options.prStatus)
        }
        appendExcludedTagFilters(conditions, params, options?.excludeTags)
        if (options?.excludeInvalidatedAnchors === true) {
            conditions.push(
                `NOT EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = e.id AND ea.status = 'invalidated')`
            )
        }
    } else {
        appendFilterConditions(conditions, params, options, args.useAnchorSeedCte, args.useTagSeedCte)
    }
    if (args.hasKeyset) {
        if (args.useFts || args.needsImportance) {
            throw new ValidationError(
                'Timestamp keyset cursor cannot be used with FTS or importance-sorted queries; omit cursor or re-run from page 1.'
            )
        }
        conditions.push(`(e.timestamp < ? OR (e.timestamp = ? AND e.id < ?))`)
        params.push(args.keysetT, args.keysetT, args.keysetId)
    }
    return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
}

export function buildSearchQuery(
    queryStr: string,
    options: SearchQueryOptions | undefined,
    useFts: boolean,
    offset: number,
    hasKeyset: boolean,
    keysetT: string,
    keysetId: number,
    preSanitizedFts?: string,
    ftsTable: FtsTable = 'fts_content',
    verifyTokens?: readonly string[],
    ftsHitsLimit?: number,
    useSelectiveTagSeed = false
): { sql: string; params: unknown[] } {
    const needsImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const targetWs = effectiveWorkspace(options?.workspaceId)
    const hasQuery = queryStr.length > 0
    const sanitizedFts = useFts && hasQuery ? (preSanitizedFts ?? sanitizeFtsQuery(queryStr)) : ''
    const useMaterializedFtsOuter = needsImportance && useFts && hasQuery
    const anchorSeed =
        (!useFts || useMaterializedFtsOuter) &&
        options?.anchorPath !== undefined &&
        options.anchorPath.trim() !== ''
            ? buildAnchorSeedCte(normalizeSearchAnchorPath(options.anchorPath))
            : undefined
    const tagSeed =
        !useFts && !needsImportance && anchorSeed === undefined && useSelectiveTagSeed
            ? buildTagSeedCte(options?.tags)
            : undefined
    const ftsExtra = useMaterializedFtsOuter
        ? buildImportanceSeedExtras(options, anchorSeed !== undefined, 'mj')
        : { conds: [], params: [] }
    if (useMaterializedFtsOuter && verifyTokens !== undefined && verifyTokens.length > 0) {
        for (const escapedTok of verifyTokens) {
            ftsExtra.conds.push(`mj.content LIKE '%' || ? || '%' ESCAPE '\\'`)
            ftsExtra.params.push(escapedTok)
        }
    }
    const importanceSeedExtras =
        needsImportance && !useMaterializedFtsOuter
            ? buildImportanceSeedExtras(options, anchorSeed !== undefined)
            : { conds: [], params: [] }
    const hasWsCte =
        needsImportance &&
        !useMaterializedFtsOuter &&
        (targetWs !== '*' ||
            options?.projectNumber !== undefined ||
            options?.includeArchived !== true ||
            importanceSeedExtras.conds.length > 0)
    const parts = buildSearchSqlParts(
        options, useFts, targetWs, hasQuery, useMaterializedFtsOuter, hasWsCte, ftsTable, ftsHitsLimit,
        anchorSeed?.cteSql, tagSeed?.cteSql, importanceSeedExtras.conds, ftsExtra.conds
    )
    const params = collectInitialSearchParams({
        anchorSeedParams: anchorSeed?.params, tagSeedParams: tagSeed?.params, needsImportance,
        useFts, hasQuery, sanitizedFts, targetWs, projectNumber: options?.projectNumber,
        ftsHitsLimit, importanceSeedExtraParams: importanceSeedExtras.params, ftsExtraParams: ftsExtra.params,
    })
    const whereSql = buildOuterWhereConditions({
        hasSeededImportance: useMaterializedFtsOuter || hasWsCte, targetWs, options, queryStr,
        useFts, useMaterializedFtsOuter, sanitizedFts, ftsTable, verifyTokens,
        useAnchorSeedCte: anchorSeed !== undefined, useTagSeedCte: tagSeed !== undefined,
        hasKeyset, needsImportance, keysetT, keysetId, params,
    })
    params.push(options?.limit ?? 10, offset)
    const sql = formatFinalSearchSql(
        parts, whereSql, useFts, needsImportance, useMaterializedFtsOuter, tagSeed !== undefined
    )
    return { sql, params }
}

export type { EntriesSharedContext }
