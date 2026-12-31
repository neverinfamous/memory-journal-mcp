import {
    buildAnchorSeedCte,
    normalizeSearchAnchorPath,
} from './filter-clauses.js'
import {
    appendFacetFilterConditions,
    buildFtsFacetTagClauses,
    type SearchFacetOptions,
} from './facets-query-helpers.js'
export type { SearchFacetOptions } from './facets-query-helpers.js'

import { type EntriesSharedContext } from '../shared.js'
import {
    buildRelaxedFtsQuery,
    buildTrigramQuery,
    isFts5QueryError,
    isPlainProseMultiWord,
    sanitizeFtsQuery,
} from './fts-sanitizer.js'
import type { FtsTable } from './fts-query-builder.js'
import { isMissingTableError } from '../../schema-errors.js'
import { effectiveWorkspace } from '../../../workspace-scope.js'
import { sanitizeSearchQuery } from '../../../../utils/security-utils.js'
import { expandTagFilterValues } from '../../tags.js'
import { buildExcludedTagsCte } from './date-range-filters.js'
import { ValidationError } from '../../../../types/errors.js'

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
    verifyTokens: readonly string[] = [],
    exclCte?: { cteSql: string; cteParams: unknown[]; conds: string[] }
): SearchFacetsResult | null {
    const ftsPred = ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`
    const conds = [...baseFilterConds, ftsPred]
    const params: unknown[] = [...baseFilterParams, ftsParam]
    for (const escapedTok of verifyTokens) {
        conds.push(`e.content LIKE '%' || ? || '%' ESCAPE '\\'`)
        params.push(escapedTok)
    }
    const combined = executeMaterializedFtsFacetQuery(
        db, ftsTable, conds, params, expandedFilterTags, exclCte
    )
    return hasFacetHits(combined) ? formatCombinedFacetRows(combined) : null
}

/**
 * [BOUNDARY] Throws `ValidationError` when `queryStr.length > 500`, returns empty facets for invalid `projectNumber`,
 * and falls back on `isFts5QueryError` (plus `isMissingTableError` for `fts_trigram`; other DB errors propagate).
 */
export function getSearchFacets(
    context: EntriesSharedContext,
    queryStr: string,
    options?: SearchFacetOptions
): SearchFacetsResult {
    if (queryStr.length > 500) {
        throw new ValidationError('Search query exceeds maximum length of 500 characters. Please refine your search.')
    }
    if (
        options?.projectNumber !== undefined &&
        (!Number.isSafeInteger(options.projectNumber) || options.projectNumber <= 0)
    ) {
        return { tags: [], entryTypes: [] }
    }
    const { db } = context
    const { conditions: scopeConds, params: scopeParams } = buildBaseScopeConditions(options)
    const expandedFilterTags =
        options?.tags !== undefined && options.tags.length > 0 ? expandTagFilterValues(options.tags) : []

    if (queryStr.length === 0) {
        return runNonFtsFacetQueries(db, scopeConds, scopeParams, expandedFilterTags, options)
    }

    const exclCte = buildExcludedTagsCte(options?.excludeTags, 'e', 240)
    const baseFilterConds = [...scopeConds, ...(exclCte?.conds ?? [])]
    const baseFilterParams = [...scopeParams]
    appendFacetFilterConditions(baseFilterConds, baseFilterParams, { ...options, tags: undefined }, false, exclCte !== undefined)

    const sanitizedQuery = sanitizeFtsQuery(queryStr)
    let ftsSyntaxFailed = false
    if (sanitizedQuery !== '') {
        try {
            const hit = tryFtsTableFacetQuery(db, 'fts_content', sanitizedQuery, baseFilterConds, baseFilterParams, expandedFilterTags, [], exclCte)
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
                baseFilterConds, baseFilterParams, expandedFilterTags, trigramPlan.verifyTokens, exclCte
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
            const hit = tryFtsTableFacetQuery(db, 'fts_content', relaxedExpr, baseFilterConds, baseFilterParams, expandedFilterTags, [], exclCte)
            if (hit !== null) return hit
        } catch (err) {
            if (!isFts5QueryError(err)) throw err
        }
    }

    const exhaustiveTrigramMiss = trigramRan && trigramPlan !== null && !trigramPlan.truncated
    if (!exhaustiveTrigramMiss) {
        const likeConds = [...baseFilterConds, `e.content LIKE '%' || ? || '%' ESCAPE '\\'`]
        const likeParams = [...baseFilterParams, sanitizeSearchQuery(queryStr)]
        const combined = executeMaterializedLikeFacetQuery(db, likeConds, likeParams, expandedFilterTags, exclCte)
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

function hasNarrowNonFtsFacetFilter(options: SearchFacetOptions | undefined): boolean {
    if (options === undefined) return false
    return (
        (options.tags !== undefined && options.tags.length > 0) ||
        (options.excludeTags !== undefined && options.excludeTags.length > 0) ||
        options.entryType !== undefined ||
        options.projectNumber !== undefined ||
        options.issueNumber !== undefined ||
        options.prNumber !== undefined ||
        options.prStatus !== undefined ||
        options.workflowRunId !== undefined ||
        (options.startDate !== undefined && options.startDate.length > 0) ||
        (options.endDate !== undefined && options.endDate.length > 0) ||
        options.isPersonal !== undefined ||
        options.excludeInvalidatedAnchors === true ||
        options.minTrustScore !== undefined ||
        options.validationStatus !== undefined ||
        (options.sessionId !== undefined && options.sessionId.trim() !== '')
    )
}

function runNonFtsFacetQueries(
    db: EntriesSharedContext['db'],
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[],
    options: SearchFacetOptions | undefined
): SearchFacetsResult {
    const exclCte = buildExcludedTagsCte(options?.excludeTags, 'e', 240)
    if (options?.anchorPath !== undefined && options.anchorPath.trim() !== '') {
        const anchorSeed = buildAnchorSeedCte(normalizeSearchAnchorPath(options.anchorPath))
        const seededConds = [...baseConditions, ...(exclCte?.conds ?? [])]
        const seededParams = [...baseParams]
        appendFacetFilterConditions(seededConds, seededParams, { ...options, tags: undefined }, true, exclCte !== undefined)
        const combined = executeMaterializedBaseFacetQuery(
            db,
            'like_base',
            'FROM anchor_hits ah CROSS JOIN memory_journal e ON e.id = ah.entry_id',
            seededConds,
            seededParams,
            expandedFilterTags,
            anchorSeed,
            expandedFilterTags.length > 0,
            exclCte
        )
        return formatCombinedFacetRows(combined)
    }

    const hasWorkspaceScope = baseConditions.some((c) => c.startsWith('e.workspace_id ='))
    if (hasNarrowNonFtsFacetFilter(options)) {
        const seededConds = [...baseConditions, ...(exclCte?.conds ?? [])]
        const seededParams = [...baseParams]
        appendFacetFilterConditions(seededConds, seededParams, { ...options, tags: undefined }, false, exclCte !== undefined)
        const combined = executeMaterializedBaseFacetQuery(
            db,
            'like_base',
            'FROM memory_journal e',
            seededConds,
            seededParams,
            expandedFilterTags,
            undefined,
            expandedFilterTags.length > 0,
            exclCte
        )
        return formatCombinedFacetRows(combined)
    }

    return runUnfilteredFacetQueries(db, baseConditions, baseParams, hasWorkspaceScope, options)
}

function runUnfilteredFacetQueries(
    db: EntriesSharedContext['db'],
    baseConditions: string[],
    baseParams: unknown[],
    hasWorkspaceScope: boolean,
    options: SearchFacetOptions | undefined
): SearchFacetsResult {
    const conditions = [...baseConditions]
    const params = [...baseParams]
    const entryTypeConditions = [...baseConditions]
    const entryTypeParams = [...baseParams]
    appendFacetFilterConditions(conditions, params, options)
    appendFacetFilterConditions(entryTypeConditions, entryTypeParams, { ...options, tags: undefined })

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const entryTypesWhere =
        entryTypeConditions.length > 0 ? `WHERE ${entryTypeConditions.join(' AND ')}` : ''
    // [INVARIANT] CROSS JOIN pins memory_journal as outer table when workspace-scoped; plain JOIN lets unscoped queries drive from tags/entry_tags.
    const tagJoinKeyword = hasWorkspaceScope ? 'CROSS JOIN' : 'JOIN'

    const tagsSql = `
        SELECT t.name, COUNT(*) AS cnt
        FROM memory_journal e
        ${tagJoinKeyword} entry_tags et ON e.id = et.entry_id
        ${tagJoinKeyword} tags t ON et.tag_id = t.id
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

function executeMaterializedBaseFacetQuery(
    db: EntriesSharedContext['db'],
    baseCteName: 'fts_base' | 'like_base',
    baseFromSql: string,
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[],
    leadingSeedCte?: { cteSql: string; params: string[] },
    preFilterBaseByTags = false,
    exclCte?: { cteSql: string; cteParams: unknown[]; conds: string[] }
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    const exclParams = exclCte?.cteParams ?? []
    const seedParams = leadingSeedCte?.params ?? []
    const {
        filterTagsCte,
        filterTagsParams,
        baseTagSql,
        baseTagParams,
        tagFilterSql,
        tagFilterParams,
        typeFilterSql,
        typeFilterParams,
    } = buildFtsFacetTagClauses(
        expandedFilterTags,
        baseParams.length + seedParams.length + exclParams.length,
        preFilterBaseByTags
    )
    const effectiveBaseConds = baseTagSql !== '' ? [...baseConditions, baseTagSql] : baseConditions
    const effectiveBaseParams = baseTagParams.length > 0 ? [...baseParams, ...baseTagParams] : baseParams
    const baseWhere =
        effectiveBaseConds.length > 0 ? `WHERE ${effectiveBaseConds.join(' AND ')}` : ''
    const exclCtePrefix = exclCte !== undefined ? `${exclCte.cteSql},\n        ` : ''
    const seedCtePrefix = leadingSeedCte !== undefined ? `${leadingSeedCte.cteSql},\n        ` : ''
    const sql = `
        WITH ${exclCtePrefix}${seedCtePrefix}${filterTagsCte}${baseCteName} AS MATERIALIZED (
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
            GROUP BY b.entry_type
        )
        SELECT kind, name, cnt FROM tag_facets
        UNION ALL
        SELECT kind, name, cnt FROM type_facets
        ORDER BY kind ASC, cnt DESC, name ASC
    `
    const rows = db
        .prepare<unknown[], { kind: string; name: string; cnt: number }>(sql)
        .all(
            ...exclParams,
            ...seedParams,
            ...filterTagsParams,
            ...effectiveBaseParams,
            ...tagFilterParams,
            ...typeFilterParams
        )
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
    expandedFilterTags: string[],
    exclCte?: { cteSql: string; cteParams: unknown[]; conds: string[] }
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    return executeMaterializedBaseFacetQuery(
        db,
        'fts_base',
        `FROM ${ftsTable} fts CROSS JOIN memory_journal e ON e.id = fts.rowid`,
        baseConditions,
        baseParams,
        expandedFilterTags,
        undefined,
        false,
        exclCte
    )
}

function executeMaterializedLikeFacetQuery(
    db: EntriesSharedContext['db'],
    baseConditions: string[],
    baseParams: unknown[],
    expandedFilterTags: string[],
    exclCte?: { cteSql: string; cteParams: unknown[]; conds: string[] }
): { tagsRows: { name: string; cnt: number }[]; entryTypesRows: { name: string; cnt: number }[] } {
    return executeMaterializedBaseFacetQuery(
        db,
        'like_base',
        'FROM memory_journal e',
        baseConditions,
        baseParams,
        expandedFilterTags,
        undefined,
        expandedFilterTags.length > 0,
        exclCte
    )
}
