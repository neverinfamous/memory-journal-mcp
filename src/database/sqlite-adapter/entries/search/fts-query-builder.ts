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
import { chunkedInPredicate } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
import { buildPositiveTagSeedCondition } from './date-range-filters.js'
import {
    excludesCommitNarrative,
    legacyCommitExclusionSql,
} from '../../../../utils/legacy-commit-narrative.js'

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
}

function buildImportanceSeedExtras(
    options: SearchQueryOptions | undefined,
    hasAnchorSeed: boolean
): {
    conds: string[]
    params: unknown[]
} {
    const conds: string[] = []
    const params: unknown[] = []
    if (hasAnchorSeed) {
        conds.push('id IN (SELECT entry_id FROM anchor_hits)')
    }
    const tagSeed = buildPositiveTagSeedCondition(options?.tags)
    if (tagSeed !== null) {
        conds.push(tagSeed.sql)
        params.push(...tagSeed.params)
    }
    if (options?.entryType !== undefined) {
        conds.push('entry_type = ?')
        params.push(options.entryType)
    }
    if (typeof options?.isPersonal === 'boolean') {
        conds.push('is_personal = ?')
        params.push(options.isPersonal ? 1 : 0)
    }
    if (options?.issueNumber !== undefined) {
        conds.push('issue_number = ?')
        params.push(options.issueNumber)
    }
    if (options?.prNumber !== undefined) {
        conds.push('pr_number = ?')
        params.push(options.prNumber)
    }
    if (options?.workflowRunId !== undefined) {
        conds.push('workflow_run_id = ?')
        params.push(options.workflowRunId)
    }
    if (options?.sessionId !== undefined && options.sessionId.trim() !== '') {
        conds.push('session_id = ?')
        params.push(options.sessionId.trim())
    }
    if (options?.validationStatus === 'passed' || options?.validationStatus === 'failed') {
        conds.push(`validation_status = ? AND validation_status != 'none'`)
        params.push(options.validationStatus)
    } else if (options?.validationStatus === 'none') {
        conds.push(`(validation_status = 'none' OR validation_status IS NULL)`)
    }
    if (
        options?.minTrustScore !== undefined &&
        Number.isFinite(options.minTrustScore) &&
        options.minTrustScore >= 0 &&
        options.minTrustScore <= 1
    ) {
        conds.push('COALESCE(trust_score, 0.5) >= ?')
        params.push(options.minTrustScore)
    }
    if (options?.startDate !== undefined && options.startDate.length > 0) {
        conds.push('timestamp >= ?')
        params.push(normalizeDateRangeStart(options.startDate))
    }
    if (options?.endDate !== undefined && options.endDate.length > 0) {
        conds.push('timestamp <= ?')
        params.push(normalizeDateRangeEnd(options.endDate))
    }
    return { conds, params }
}

function buildSearchSqlParts(
    options: SearchQueryOptions | undefined,
    useFts: boolean,
    targetWs: string,
    hasQuery: boolean,
    useMaterializedFtsOuter: boolean,
    ftsTable: FtsTable,
    ftsHitsLimit: number | undefined,
    anchorSeedCteSql: string | undefined,
    importanceSeedExtraConds: readonly string[]
): SearchSqlParts {
    const needsImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const importanceCol = needsImportance
        ? `, ${buildImportanceSqlExpression()} AS importanceScore`
        : ''
    const hasProject = options?.projectNumber !== undefined
    const includeArchived = options?.includeArchived === true

    const cteSegments: string[] = []
    if (anchorSeedCteSql !== undefined) cteSegments.push(anchorSeedCteSql)
    if (needsImportance) {
        cteSegments.push(
            useFts && hasQuery
                ? buildScopedFtsImportanceCte(targetWs !== '*', {
                      ftsTable,
                      includeArchived,
                      projectNumber: hasProject,
                      ...(ftsHitsLimit !== undefined ? { maxHits: ftsHitsLimit } : {}),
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

    let fromClause: string
    if (useMaterializedFtsOuter) {
        fromClause = `FROM fts_hits fts CROSS JOIN memory_journal e ON e.id = fts.entry_id ${joinClause}`
    } else if (useFts) {
        fromClause = `FROM ${ftsTable} fts CROSS JOIN memory_journal e ON e.id = fts.rowid ${joinClause}`
    } else if (anchorSeedCteSql !== undefined) {
        fromClause = `FROM anchor_hits ah CROSS JOIN memory_journal e ON e.id = ah.entry_id ${joinClause}`
    } else {
        fromClause = `FROM memory_journal e ${joinClause}`
    }

    let orderExpr: string
    let outerOrderExpr: string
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
    } else {
        const useUnscopedEntitySeek =
            targetWs === '*' &&
            anchorSeedCteSql === undefined &&
            (options?.issueNumber !== undefined ||
                options?.prNumber !== undefined ||
                options?.workflowRunId !== undefined ||
                (options?.sessionId !== undefined && options.sessionId.trim() !== ''))
        orderExpr = useUnscopedEntitySeek ? '+e.timestamp DESC, +e.id DESC' : 'e.timestamp DESC, e.id DESC'
        outerOrderExpr = 'e.timestamp DESC, e.id DESC'
    }

    return { ctePrefix, fromClause, orderExpr, outerOrderExpr, importanceCol }
}

function entryTagExistsSql(placeholders: string, negated: boolean): string {
    const exists = `EXISTS (SELECT 1 FROM entry_tags et JOIN tags t ON et.tag_id = t.id WHERE et.entry_id = e.id AND LOWER(t.name) IN (${placeholders}))`
    return negated ? `NOT ${exists}` : exists
}

function appendTagMembership(
    conditions: string[],
    params: unknown[],
    tags: string[] | undefined,
    negated: boolean
): string[] {
    if (tags === undefined || tags.length === 0) return []
    const expanded = expandTagFilterValues(tags)
    if (expanded.length === 0) return []
    const membership = chunkedInPredicate(
        expanded,
        (placeholders) => entryTagExistsSql(placeholders, negated),
        negated ? 'AND' : 'OR'
    )
    conditions.push(membership.sql)
    params.push(...membership.params)
    return expanded
}

function appendFilterConditions(
    conditions: string[],
    params: unknown[],
    options: SearchQueryOptions | undefined,
    useAnchorSeedCte = false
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
    appendTagMembership(conditions, params, options?.tags, false)
    const expandedExcludedTags = appendTagMembership(conditions, params, options?.excludeTags, true)
    // [INVARIANT] M1 read-side fallback: untagged legacy session-commits rows are also excluded.
    if (expandedExcludedTags.length > 0 && excludesCommitNarrative(expandedExcludedTags)) {
        conditions.push(legacyCommitExclusionSql('e'))
    }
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
    hasAnchorSeedCte: boolean
): string {
    if (useFts || needsImportance || hasAnchorSeedCte) {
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
    const leadingWith = hasAnchorSeedCte ? parts.ctePrefix.slice(0, -1) : ''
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
    if (queryStr.length === 0) return
    if (useFts && !useMaterializedFtsOuter) {
        conditions.push(ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`)
        params.push(sanitizedFts)
    } else if (!useFts) {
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
    needsImportance: boolean
    useFts: boolean
    hasQuery: boolean
    sanitizedFts: string
    targetWs: string
    projectNumber: number | undefined
    ftsHitsLimit: number | undefined
    importanceSeedExtraParams: readonly unknown[]
}): unknown[] {
    const params: unknown[] = []
    if (args.anchorSeedParams !== undefined) params.push(...args.anchorSeedParams)
    if (!args.needsImportance) return params
    if (args.useFts && args.hasQuery) {
        params.push(args.sanitizedFts)
        if (args.targetWs !== '*') params.push(args.targetWs)
        if (args.projectNumber !== undefined) params.push(args.projectNumber)
        if (args.ftsHitsLimit !== undefined) params.push(args.ftsHitsLimit)
    } else {
        if (args.targetWs !== '*') params.push(args.targetWs)
        if (args.projectNumber !== undefined) params.push(args.projectNumber)
        params.push(...args.importanceSeedExtraParams)
    }
    return params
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
    ftsHitsLimit?: number
): { sql: string; params: unknown[] } {
    const needsImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const targetWs = effectiveWorkspace(options?.workspaceId)
    const hasQuery = queryStr.length > 0
    const sanitizedFts = useFts && hasQuery ? (preSanitizedFts ?? sanitizeFtsQuery(queryStr)) : ''
    const useMaterializedFtsOuter = needsImportance && useFts && hasQuery
    const anchorSeed =
        !useFts && options?.anchorPath !== undefined && options.anchorPath.trim() !== ''
            ? buildAnchorSeedCte(normalizeSearchAnchorPath(options.anchorPath))
            : undefined
    const importanceSeedExtras =
        needsImportance && !(useFts && hasQuery)
            ? buildImportanceSeedExtras(options, anchorSeed !== undefined)
            : { conds: [], params: [] }
    const parts = buildSearchSqlParts(
        options, useFts, targetWs, hasQuery, useMaterializedFtsOuter, ftsTable, ftsHitsLimit, anchorSeed?.cteSql, importanceSeedExtras.conds
    )
    const params = collectInitialSearchParams({
        anchorSeedParams: anchorSeed?.params, needsImportance, useFts, hasQuery, sanitizedFts,
        targetWs, projectNumber: options?.projectNumber, ftsHitsLimit, importanceSeedExtraParams: importanceSeedExtras.params,
    })
    const conditions: string[] = ['e.deleted_at IS NULL']
    if (targetWs !== '*' && !useMaterializedFtsOuter) {
        conditions.push('e.workspace_id = ?')
        params.push(targetWs)
    }
    if (options?.includeArchived !== true && !useMaterializedFtsOuter) conditions.push('e.is_archived = 0')
    appendQueryTextConditions(conditions, params, queryStr, useFts, useMaterializedFtsOuter, sanitizedFts, ftsTable, verifyTokens)
    appendFilterConditions(conditions, params, options, anchorSeed !== undefined)
    if (hasKeyset) {
        if (useFts || needsImportance) {
            throw new ValidationError(
                'Timestamp keyset cursor cannot be used with FTS or importance-sorted queries; omit cursor or re-run from page 1.'
            )
        }
        conditions.push(`(e.timestamp < ? OR (e.timestamp = ? AND e.id < ?))`)
        params.push(keysetT, keysetT, keysetId)
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(options?.limit ?? 10, offset)
    const sql = formatFinalSearchSql(parts, whereSql, useFts, needsImportance, useMaterializedFtsOuter, anchorSeed !== undefined)
    return { sql, params }
}

export type { EntriesSharedContext }
