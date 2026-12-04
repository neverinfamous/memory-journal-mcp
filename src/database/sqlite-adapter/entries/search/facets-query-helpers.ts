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

export function buildFtsFacetTagClauses(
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
export function appendFacetFilterConditions(
    conditions: string[],
    params: unknown[],
    options: SearchFacetOptions | undefined,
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
    appendStructuralFilterConditions(conditions, params, options, useAnchorSeedCte)
}
