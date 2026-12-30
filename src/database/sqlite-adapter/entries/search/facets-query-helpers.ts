import type { EntryType } from '../../../../types/index.js'
import {
    appendStructuralFilterConditions,
    type StructuralFilterOptions,
} from './filter-clauses.js'
import {
    normalizeDateRangeEnd,
    normalizeDateRangeStart,
} from '../../../workspace-scope.js'
import { chunkedInPredicate, DUAL_IN_PARAM_BUCKETS } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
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

interface FacetTagClausesResult {
    filterTagsCte: string
    filterTagsParams: unknown[]
    baseTagSql: string
    baseTagParams: unknown[]
    tagFilterSql: string
    tagFilterParams: unknown[]
    typeFilterSql: string
    typeFilterParams: unknown[]
}

function buildMaterializedFacetTagClauses(
    expandedFilterTags: string[],
    preFilterBaseByTags: boolean
): FacetTagClausesResult {
    return {
        filterTagsCte:
            'filter_tags AS MATERIALIZED (SELECT value AS name FROM json_each(?)),\n        ',
        filterTagsParams: [JSON.stringify(expandedFilterTags)],
        baseTagSql: preFilterBaseByTags
            ? 'e.id IN (SELECT et_f.entry_id FROM filter_tags ft JOIN tags t_f ON LOWER(t_f.name) = ft.name JOIN entry_tags et_f ON et_f.tag_id = t_f.id)'
            : '',
        baseTagParams: [],
        tagFilterSql: 'WHERE LOWER(t.name) IN (SELECT name FROM filter_tags)',
        tagFilterParams: [],
        typeFilterSql: preFilterBaseByTags
            ? ''
            : 'WHERE EXISTS (SELECT 1 FROM entry_tags et_f JOIN tags t_f ON et_f.tag_id = t_f.id WHERE et_f.entry_id = b.id AND LOWER(t_f.name) IN (SELECT name FROM filter_tags))',
        typeFilterParams: [],
    }
}

export function buildFtsFacetTagClauses(
    expandedFilterTags: string[],
    baseParamCount: number,
    preFilterBaseByTags = false
): {
    filterTagsCte: string
    filterTagsParams: unknown[]
    baseTagSql: string
    baseTagParams: unknown[]
    tagFilterSql: string
    tagFilterParams: unknown[]
    typeFilterSql: string
    typeFilterParams: unknown[]
} {
    if (expandedFilterTags.length === 0) {
        return {
            filterTagsCte: '',
            filterTagsParams: [],
            baseTagSql: '',
            baseTagParams: [],
            tagFilterSql: '',
            tagFilterParams: [],
            typeFilterSql: '',
            typeFilterParams: [],
        }
    }
    // [INVARIANT] Keep combined multi-CTE binds safely <= 500 when excludeTags + tags are large.
    const paddedTagBinds =
        DUAL_IN_PARAM_BUCKETS.find((b) => b >= expandedFilterTags.length) ?? 240
    if (expandedFilterTags.length > 240 || baseParamCount + paddedTagBinds * 2 > 480) {
        return buildMaterializedFacetTagClauses(expandedFilterTags, preFilterBaseByTags)
    }
    const tagPred = chunkedInPredicate(
        expandedFilterTags,
        (placeholders) => `LOWER(t.name) IN (${placeholders})`,
        'OR'
    )
    if (preFilterBaseByTags) {
        const basePred = chunkedInPredicate(
            expandedFilterTags,
            (placeholders) =>
                `e.id IN (SELECT et_f.entry_id FROM tags t_f JOIN entry_tags et_f ON et_f.tag_id = t_f.id WHERE LOWER(t_f.name) IN (${placeholders}))`,
            'OR'
        )
        return {
            filterTagsCte: '',
            filterTagsParams: [],
            baseTagSql: basePred.sql,
            baseTagParams: basePred.params,
            tagFilterSql: `WHERE ${tagPred.sql}`,
            tagFilterParams: tagPred.params,
            typeFilterSql: '',
            typeFilterParams: [],
        }
    }
    const typePred = chunkedInPredicate(
        expandedFilterTags,
        (placeholders) =>
            `EXISTS (SELECT 1 FROM entry_tags et_f JOIN tags t_f ON et_f.tag_id = t_f.id WHERE et_f.entry_id = b.id AND LOWER(t_f.name) IN (${placeholders}))`,
        'OR'
    )
    return {
        filterTagsCte: '',
        filterTagsParams: [],
        baseTagSql: '',
        baseTagParams: [],
        tagFilterSql: `WHERE ${tagPred.sql}`,
        tagFilterParams: tagPred.params,
        typeFilterSql: `WHERE ${typePred.sql}`,
        typeFilterParams: typePred.params,
    }
}

function appendFacetTagFilters(
    conditions: string[],
    params: unknown[],
    options: SearchFacetOptions | undefined,
    skipExcludeTags = false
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

    if (!skipExcludeTags && options?.excludeTags !== undefined && options.excludeTags.length > 0) {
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
        // [INVARIANT] Read-side fallback: untagged legacy session-commits rows are also excluded.
        if (excludesCommitNarrative(expandedExcluded)) {
            conditions.push(legacyCommitExclusionSql('e'))
        }
    }
}

/**
 * Appends the optional attribute/tag/date filter conditions for getSearchFacets.
 * [INVARIANT] Non-empty `options.tags` emits `LOWER(t.name) IN (...)` requiring an outer `tags t` join; callers without `t` must pass `tags: undefined`.
 */
export function appendFacetFilterConditions(
    conditions: string[],
    params: unknown[],
    options: SearchFacetOptions | undefined,
    useAnchorSeedCte = false,
    skipExcludeTags = false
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
    appendFacetTagFilters(conditions, params, options, skipExcludeTags)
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
