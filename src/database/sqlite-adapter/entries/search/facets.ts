import type { EntryType } from '../../../../types/index.js'
import { type EntriesSharedContext } from '../shared.js'
import {
    buildRelaxedFtsQuery,
    buildTrigramQuery,
    isFts5QueryError,
    isPlainProseMultiWord,
    sanitizeFtsQuery,
} from './fts-sanitizer.js'
import type { FtsTable } from './fts-query-builder.js'
import {
    appendStructuralFilterConditions,
    type StructuralFilterOptions,
} from './filter-clauses.js'
import { isMissingTableError } from '../../schema-errors.js'
import {
    effectiveWorkspace,
    normalizeDateRangeStart,
    normalizeDateRangeEnd,
} from '../../../workspace-scope.js'
import { sanitizeSearchQuery } from '../../../../utils/security-utils.js'
import { chunkedInPredicate, DUAL_IN_PARAM_BUCKETS } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
import { ValidationError } from '../../../../types/errors.js'
import {
    excludesCommitNarrative,
    legacyCommitExclusionSql,
} from '../../../../utils/legacy-commit-narrative.js'

export interface SearchFacetOptions extends StructuralFilterOptions {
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
    includeArchived?: boolean | undefined
    exactMatch?: boolean | undefined
    workspaceId?: string | undefined
}

export interface SearchFacetsResult {
    tags: { name: string; count: number }[]
    entryTypes: { name: string; count: number }[]
    degraded?: boolean
}

function buildBaseScopeConditions(
    options: SearchFacetOptions | undefined
): { conditions: string[]; params: unknown[] } {
    const params: unknown[] = []
    const conditions: string[] = ['e.deleted_at IS NULL']
    const targetWs = effectiveWorkspace(options?.workspaceId)
    if (targetWs !== '*') {
        conditions.push('e.workspace_id = ?')
        params.push(targetWs)
    }
    if (options?.includeArchived !== true) conditions.push('e.is_archived = 0')
    return { conditions, params }
}

function formatCombinedFacetRows(
    combined: { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] },
    degraded?: boolean
): SearchFacetsResult {
    return {
        tags: combined.tagsRows.map((r) => ({ name: r.name, count: r.cnt })),
        entryTypes: combined.entryTypesRows.map((r) => ({ name: r.name, count: r.cnt })),
        ...(degraded === true ? { degraded: true } : {}),
    }
}

function hasFacetHits(combined: {
    tagsRows: { name: string; cnt: number }[]
    entryTypesRows: { name: string; cnt: number }[]
}): boolean {
    return combined.tagsRows.length > 0 || combined.entryTypesRows.length > 0
}

function tryFtsTableFacetQuery(
    db: EntriesSharedContext['db'],
    ftsTable: FtsTable,
    ftsParam: string,
    baseFilterConds: string[],
    baseFilterParams: unknown[],
    expandedFilterTags: string[],
    verifyTokens: readonly string[] = []
): SearchFacetsResult | null {
    const ftsPred = ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`
    const conds = [...baseFilterConds, ftsPred]
    const params: unknown[] = [...baseFilterParams, ftsParam]
    for (const escapedTok of verifyTokens) {
        conds.push(`e.content LIKE '%' || ? || '%' ESCAPE '\\'`)
        params.push(escapedTok)
    }
    const combined = executeMaterializedFtsFacetQuery(db, ftsTable, conds, params, expandedFilterTags)
    return hasFacetHits(combined) ? formatCombinedFacetRows(combined) : null
}

export function getSearchFacets(
    context: EntriesSharedContext,
    queryStr: string,
    options?: SearchFacetOptions
): SearchFacetsResult {
    if (queryStr.length > 500) {
        throw new ValidationError('Search query exceeds maximum length of 500 characters. Please refine your search.')
    }
    const { db } = context
    const { conditions: scopeConds, params: scopeParams } = buildBaseScopeConditions(options)
    const expandedFilterTags =
        options?.tags !== undefined && options.tags.length > 0 ? expandTagFilterValues(options.tags) : []

    if (queryStr.length === 0) {
        return runNonFtsFacetQueries(db, scopeConds, scopeParams, expandedFilterTags, options)
    }

    const baseFilterConds = [...scopeConds]
    const baseFilterParams = [...scopeParams]
    appendFacetFilterConditions(baseFilterConds, baseFilterParams, { ...options, tags: undefined })

    const sanitizedQuery = sanitizeFtsQuery(queryStr)
    let ftsSyntaxFailed = false
    if (sanitizedQuery !== '') {
        try {
            const hit = tryFtsTableFacetQuery(db, 'fts_content', sanitizedQuery, baseFilterConds, baseFilterParams, expandedFilterTags)
            if (hit !== null) return hit
        } catch (err) {
            if (!isFts5QueryError(err)) throw err
            ftsSyntaxFailed = true
        }
    }

    const trigramPlan = buildTrigramQuery(queryStr)
    let trigramRan = false
    if (trigramPlan !== null && !isPlainProseMultiWord(queryStr)) {
        try {
            const hit = tryFtsTableFacetQuery(
                db, 'fts_trigram', trigramPlan.probeLikePattern,
                baseFilterConds, baseFilterParams, expandedFilterTags, trigramPlan.verifyTokens
            )
            trigramRan = true
            if (hit !== null) return hit
        } catch (err) {
            if (!isMissingTableError(err) && !isFts5QueryError(err)) throw err
        }
    }

    const relaxedExpr = buildRelaxedFtsQuery(queryStr, options?.exactMatch)
    if (relaxedExpr !== '') {
        try {
            const hit = tryFtsTableFacetQuery(db, 'fts_content', relaxedExpr, baseFilterConds, baseFilterParams, expandedFilterTags)
            if (hit !== null) return hit
        } catch (err) {
            if (!isFts5QueryError(err)) throw err
        }
    }

    const singleTokenTrigramMiss =
        trigramRan && trigramPlan !== null && trigramPlan.verifyTokens.length === 1 && !trigramPlan.truncated
    if (!singleTokenTrigramMiss) {
        const likeConds = [...baseFilterConds, `e.content LIKE '%' || ? || '%' ESCAPE '\\'`]
        const likeParams = [...baseFilterParams, sanitizeSearchQuery(queryStr)]
        const combined = executeMaterializedLikeFacetQuery(db, likeConds, likeParams, expandedFilterTags)
        if (hasFacetHits(combined) || sanitizedQuery === '' || ftsSyntaxFailed) {
            return formatCombinedFacetRows(combined, true)
        }
    }

    return {
        tags: [],
        entryTypes: [],
        ...(sanitizedQuery === '' || ftsSyntaxFailed ? { degraded: true } : {}),
    }
}

function runNonFtsFacetQueries(
    db: EntriesSharedContext['db'],
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[],
    options: SearchFacetOptions | undefined
): SearchFacetsResult {
    const conditions = [...baseConditions]
    const params = [...baseParams]
    const entryTypeConditions = [...baseConditions]
    const entryTypeParams = [...baseParams]
    if (expandedFilterTags.length > 0) {
        const membership = chunkedInPredicate(
            expandedFilterTags,
            (placeholders) =>
                `EXISTS (SELECT 1 FROM entry_tags et_f JOIN tags t_f ON et_f.tag_id = t_f.id WHERE et_f.entry_id = e.id AND LOWER(t_f.name) IN (${placeholders}))`,
            'OR'
        )
        entryTypeConditions.push(membership.sql)
        entryTypeParams.push(...membership.params)
    }
    appendFacetFilterConditions(conditions, params, options)
    appendFacetFilterConditions(entryTypeConditions, entryTypeParams, { ...options, tags: undefined })

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const entryTypesWhere =
        entryTypeConditions.length > 0 ? `WHERE ${entryTypeConditions.join(' AND ')}` : ''

    const tagsSql = `
        SELECT t.name, COUNT(*) AS cnt
        FROM memory_journal e
        JOIN entry_tags et ON e.id = et.entry_id
        JOIN tags t ON et.tag_id = t.id
        ${whereClause}
        GROUP BY t.name ORDER BY cnt DESC, t.name ASC LIMIT 20
    `
    const entryTypesSql = `
        SELECT e.entry_type AS name, COUNT(*) AS cnt
        FROM memory_journal e
        ${entryTypesWhere}
        GROUP BY e.entry_type ORDER BY cnt DESC, e.entry_type ASC
    `
    const tagsRows = db.prepare<unknown[], { name: string; cnt: number }>(tagsSql).all(params)
    const entryTypesRows = db
        .prepare<unknown[], { name: string; cnt: number }>(entryTypesSql)
        .all(entryTypeParams)

    return {
        tags: tagsRows.map((r) => ({ name: r.name, count: r.cnt })),
        entryTypes: entryTypesRows.map((r) => ({ name: r.name, count: r.cnt })),
    }
}

function buildFtsFacetTagClauses(
    expandedFilterTags: string[],
    baseParamCount: number
): {
    filterTagsCte: string
    filterTagsParams: unknown[]
    tagFilterSql: string
    tagFilterParams: unknown[]
    typeFilterSql: string
    typeFilterParams: unknown[]
} {
    if (expandedFilterTags.length === 0) {
        return {
            filterTagsCte: '',
            filterTagsParams: [],
            tagFilterSql: '',
            tagFilterParams: [],
            typeFilterSql: '',
            typeFilterParams: [],
        }
    }
    // [INVARIANT] M3: Keep combined multi-CTE binds safely <= 500 when excludeTags + tags are large.
    const paddedTagBinds =
        DUAL_IN_PARAM_BUCKETS.find((b) => b >= expandedFilterTags.length) ?? 240
    if (expandedFilterTags.length > 240 || baseParamCount + paddedTagBinds * 2 > 480) {
        return {
            filterTagsCte: 'filter_tags AS MATERIALIZED (SELECT value AS name FROM json_each(?)),\n        ',
            filterTagsParams: [JSON.stringify(expandedFilterTags)],
            tagFilterSql: 'WHERE LOWER(t.name) IN (SELECT name FROM filter_tags)',
            tagFilterParams: [],
            typeFilterSql:
                'WHERE EXISTS (SELECT 1 FROM entry_tags et_f JOIN tags t_f ON et_f.tag_id = t_f.id WHERE et_f.entry_id = b.id AND LOWER(t_f.name) IN (SELECT name FROM filter_tags))',
            typeFilterParams: [],
        }
    }
    const tagPred = chunkedInPredicate(
        expandedFilterTags,
        (placeholders) => `LOWER(t.name) IN (${placeholders})`,
        'OR'
    )
    const typePred = chunkedInPredicate(
        expandedFilterTags,
        (placeholders) =>
            `EXISTS (SELECT 1 FROM entry_tags et_f JOIN tags t_f ON et_f.tag_id = t_f.id WHERE et_f.entry_id = b.id AND LOWER(t_f.name) IN (${placeholders}))`,
        'OR'
    )
    return {
        filterTagsCte: '',
        filterTagsParams: [],
        tagFilterSql: `WHERE ${tagPred.sql}`,
        tagFilterParams: tagPred.params,
        typeFilterSql: `WHERE ${typePred.sql}`,
        typeFilterParams: typePred.params,
    }
}

function executeMaterializedBaseFacetQuery(
    db: EntriesSharedContext['db'],
    baseCteName: 'fts_base' | 'like_base',
    baseFromSql: string,
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[]
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    const baseWhere = baseConditions.length > 0 ? `WHERE ${baseConditions.join(' AND ')}` : ''
    const {
        filterTagsCte,
        filterTagsParams,
        tagFilterSql,
        tagFilterParams,
        typeFilterSql,
        typeFilterParams,
    } = buildFtsFacetTagClauses(expandedFilterTags, baseParams.length)
    const sql = `
        WITH ${filterTagsCte}${baseCteName} AS MATERIALIZED (
            SELECT e.id, e.entry_type
            ${baseFromSql}
            ${baseWhere}
        ),
        tag_facets AS (
            SELECT 'tag' AS kind, t.name AS name, COUNT(*) AS cnt
            FROM ${baseCteName} b
            JOIN entry_tags et ON b.id = et.entry_id
            JOIN tags t ON et.tag_id = t.id
            ${tagFilterSql}
            GROUP BY t.name ORDER BY cnt DESC, t.name ASC LIMIT 20
        ),
        type_facets AS (
            SELECT 'type' AS kind, b.entry_type AS name, COUNT(*) AS cnt
            FROM ${baseCteName} b
            ${typeFilterSql}
            GROUP BY b.entry_type ORDER BY cnt DESC, b.entry_type ASC
        )
        SELECT kind, name, cnt FROM tag_facets
        UNION ALL
        SELECT kind, name, cnt FROM type_facets
        ORDER BY kind ASC, cnt DESC, name ASC
    `
    const rows = db
        .prepare<unknown[], { kind: string; name: string; cnt: number }>(sql)
        .all(...filterTagsParams, ...baseParams, ...tagFilterParams, ...typeFilterParams)
    const tagsRows: { name: string; cnt: number }[] = []
    const entryTypesRows: { name: string; cnt: number }[] = []
    for (const row of rows) {
        if (row.kind === 'tag') tagsRows.push({ name: row.name, cnt: row.cnt })
        else entryTypesRows.push({ name: row.name, cnt: row.cnt })
    }
    return { tagsRows, entryTypesRows }
}

function executeMaterializedFtsFacetQuery(
    db: EntriesSharedContext['db'],
    ftsTable: FtsTable,
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[]
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    return executeMaterializedBaseFacetQuery(
        db,
        'fts_base',
        `FROM ${ftsTable} fts CROSS JOIN memory_journal e ON e.id = fts.rowid`,
        baseConditions,
        baseParams,
        expandedFilterTags
    )
}

function executeMaterializedLikeFacetQuery(
    db: EntriesSharedContext['db'],
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[]
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    return executeMaterializedBaseFacetQuery(
        db,
        'like_base',
        'FROM memory_journal e',
        baseConditions,
        baseParams,
        expandedFilterTags
    )
}

/** Replace any FTS5 `MATCH` or `fts.content LIKE` predicate with a parameterized `LIKE` clause. */
export function replaceFtsMatchWithLike(
    conditions: string[],
    params: unknown[],
    likeQuery: string
): { conditions: string[]; params: unknown[] } {
    const nextConditions: string[] = []
    const nextParams: unknown[] = []
    let paramIndex = 0
    for (const condition of conditions) {
        const marks = condition.match(/\?/g)?.length ?? 0
        if (
            condition.includes('fts_content MATCH') ||
            condition.includes('fts_trigram MATCH') ||
            condition.includes('fts.content LIKE')
        ) {
            nextConditions.push(`e.content LIKE '%' || ? || '%' ESCAPE '\\'`)
            nextParams.push(likeQuery)
            paramIndex += marks
            continue
        }
        nextConditions.push(condition)
        for (let i = 0; i < marks; i++) {
            nextParams.push(params[paramIndex])
            paramIndex += 1
        }
    }
    return { conditions: nextConditions, params: nextParams }
}

function appendFacetTagFilters(
    conditions: string[],
    params: unknown[],
    options: SearchFacetOptions | undefined
): void {
    if (options?.tags !== undefined && options.tags.length > 0) {
        const expandedTags = expandTagFilterValues(options.tags)
        if (expandedTags.length > 0) {
            const membership = chunkedInPredicate(
                expandedTags,
                (placeholders) => `LOWER(t.name) IN (${placeholders})`,
                'OR'
            )
            conditions.push(membership.sql)
            params.push(...membership.params)
        }
    }

    if (options?.excludeTags !== undefined && options.excludeTags.length > 0) {
        const expandedExcluded = expandTagFilterValues(options.excludeTags)
        if (expandedExcluded.length > 0) {
            const membership = chunkedInPredicate(
                expandedExcluded,
                (placeholders) =>
                    `NOT EXISTS (SELECT 1 FROM entry_tags et_ex JOIN tags t_ex ON et_ex.tag_id = t_ex.id WHERE et_ex.entry_id = e.id AND LOWER(t_ex.name) IN (${placeholders}))`,
                'AND'
            )
            conditions.push(membership.sql)
            params.push(...membership.params)
        }
        // [INVARIANT] M1 read-side fallback: untagged legacy session-commits rows are also excluded.
        if (excludesCommitNarrative(expandedExcluded)) {
            conditions.push(legacyCommitExclusionSql('e'))
        }
    }
}

/**
 * Appends the optional attribute/tag/date filter conditions for getSearchFacets.
 */
function appendFacetFilterConditions(
    conditions: string[],
    params: unknown[],
    options: SearchFacetOptions | undefined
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
    appendFacetTagFilters(conditions, params, options)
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
    appendStructuralFilterConditions(conditions, params, options, false)
}
