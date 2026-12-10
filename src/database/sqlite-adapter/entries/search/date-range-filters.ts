import type { EntryType } from '../../../../types/index.js'
import { ValidationError } from '../../../../types/errors.js'
import { decodeCursor } from './cursor.js'
import { chunkedInPredicate } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
import {
    excludesCommitNarrative,
    legacyCommitExclusionSql,
} from '../../../../utils/legacy-commit-narrative.js'
import { normalizeDateRangeStart, normalizeDateRangeEnd } from '../../../workspace-scope.js'

/**
 * Decodes a pagination cursor into keyset/offset state for `searchByDateRange`.
 */
export function decodeDateRangeCursor(cursor: string | undefined): {
    offset: number
    hasKeyset: boolean
    keysetT: string
    keysetId: number
} {
    let offset = 0
    let hasKeyset = false
    let keysetT = ''
    let keysetId = 0
    if (cursor !== undefined && cursor !== '') {
        const decoded = decodeCursor(cursor)
        if (decoded === null) {
            throw new ValidationError('Invalid cursor format')
        }
        if ('t' in decoded) {
            hasKeyset = true
            keysetT = decoded.t
            keysetId = decoded.id
        } else if ('offset' in decoded) {
            offset = decoded.offset
        }
    }
    return { offset, hasKeyset, keysetT, keysetId }
}

const MAX_INLINE_POSITIVE_TAG_SEED = 180
export const MAX_COMBINED_INLINE_TAGS_BUDGET = 180

export interface ImportanceSeedExtraOptions {
    tags?: string[] | undefined
    excludeTags?: string[] | undefined
    entryType?: EntryType | undefined
    isPersonal?: boolean | undefined
    issueNumber?: number | undefined
    prNumber?: number | undefined
    prStatus?: string | undefined
    workflowRunId?: number | undefined
    sessionId?: string | undefined
    validationStatus?: 'passed' | 'none' | 'failed' | undefined
    minTrustScore?: number | undefined
    startDate?: string | undefined
    endDate?: string | undefined
    excludeInvalidatedAnchors?: boolean | undefined
}

function buildPositiveTagSeedFromExpanded(
    expandedTags: readonly string[],
    idExpr: string,
    maxInline: number
): { sql: string; params: unknown[] } | null {
    if (expandedTags.length === 0) return null
    return chunkedInPredicate(
        expandedTags,
        (placeholders) =>
            `${idExpr} IN (SELECT et.entry_id FROM tags t JOIN entry_tags et ON et.tag_id = t.id WHERE LOWER(t.name) IN (${placeholders}))`,
        'OR',
        maxInline
    )
}

/**
 * [INTENT] Builds a standalone positive-tag membership predicate for CTE seeding
 * (`ws_entries` or `fts_hits`) so importance aggregation runs only over matching rows.
 */
export function buildPositiveTagSeedCondition(
    tags: readonly string[] | undefined,
    idExpr = 'id',
    maxInline = MAX_INLINE_POSITIVE_TAG_SEED
): { sql: string; params: unknown[] } | null {
    if (tags === undefined || tags.length === 0) return null
    return buildPositiveTagSeedFromExpanded(expandTagFilterValues(tags), idExpr, maxInline)
}

function appendImportanceScalarExtras(
    conds: string[],
    params: unknown[],
    options: ImportanceSeedExtraOptions | undefined,
    prefix: string
): void {
    if (options?.entryType !== undefined) {
        conds.push(`${prefix}entry_type = ?`)
        params.push(options.entryType)
    }
    if (typeof options?.isPersonal === 'boolean') {
        conds.push(`${prefix}is_personal = ?`)
        params.push(options.isPersonal ? 1 : 0)
    }
    if (options?.issueNumber !== undefined) {
        conds.push(`${prefix}issue_number = ?`)
        params.push(options.issueNumber)
    }
    if (options?.prNumber !== undefined) {
        conds.push(`${prefix}pr_number = ?`)
        params.push(options.prNumber)
    }
    if (options?.prStatus !== undefined) {
        conds.push(`${prefix}pr_status = ?`)
        params.push(options.prStatus)
    }
    if (options?.workflowRunId !== undefined) {
        conds.push(`${prefix}workflow_run_id = ?`)
        params.push(options.workflowRunId)
    }
    if (options?.sessionId !== undefined && options.sessionId.trim() !== '') {
        conds.push(`${prefix}session_id = ?`)
        params.push(options.sessionId.trim())
    }
    if (options?.validationStatus === 'passed' || options?.validationStatus === 'failed') {
        // [INVARIANT] Unwrapped column + explicit literal inequality lets SQLite prove partial-index eligibility for idx_memory_journal_ws_validation.
        conds.push(`${prefix}validation_status = ? AND ${prefix}validation_status != 'none'`)
        params.push(options.validationStatus)
    } else if (options?.validationStatus === 'none') {
        conds.push(`(${prefix}validation_status = 'none' OR ${prefix}validation_status IS NULL)`)
    }
    if (
        options?.minTrustScore !== undefined &&
        Number.isFinite(options.minTrustScore) &&
        options.minTrustScore >= 0 &&
        options.minTrustScore <= 1
    ) {
        conds.push(`COALESCE(${prefix}trust_score, 0.5) >= ?`)
        params.push(options.minTrustScore)
    }
    if (options?.startDate !== undefined && options.startDate.length > 0) {
        conds.push(`${prefix}timestamp >= ?`)
        params.push(normalizeDateRangeStart(options.startDate))
    }
    if (options?.endDate !== undefined && options.endDate.length > 0) {
        conds.push(`${prefix}timestamp <= ?`)
        params.push(normalizeDateRangeEnd(options.endDate))
    }
    if (options?.excludeInvalidatedAnchors === true) {
        const anchorEntryId = prefix !== '' ? `${prefix}id` : 'memory_journal.id'
        conds.push(
            `NOT EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = ${anchorEntryId} AND ea.status = 'invalidated')`
        )
    }
}

/**
 * [INTENT] Build seed predicates for `ws_entries` (`tableAlias = ''`) or `fts_hits` (`tableAlias = 'mj'`)
 * so structural/tag/exclusion/date filters restrict `rel_stats`/`anchor_stats` and `fts_hits` `LIMIT` upfront.
 */
export function buildImportanceSeedExtras(
    options: ImportanceSeedExtraOptions | undefined,
    hasAnchorSeed: boolean,
    tableAlias = 'memory_journal',
    skipExcludeTags = false
): {
    conds: string[]
    params: unknown[]
} {
    const prefix = tableAlias !== '' ? `${tableAlias}.` : ''
    const conds: string[] = []
    const params: unknown[] = []
    if (hasAnchorSeed) {
        conds.push(`${prefix}id IN (SELECT entry_id FROM anchor_hits)`)
    }
    const expandedTags =
        options?.tags !== undefined && options.tags.length > 0
            ? expandTagFilterValues(options.tags)
            : []
    const expandedExcluded =
        !skipExcludeTags && options?.excludeTags !== undefined && options.excludeTags.length > 0
            ? expandTagFilterValues(options.excludeTags)
            : []
    const tagMaxInline =
        expandedTags.length + expandedExcluded.length > MAX_COMBINED_INLINE_TAGS_BUDGET
            ? 0
            : MAX_INLINE_POSITIVE_TAG_SEED

    const tagSeed = buildPositiveTagSeedFromExpanded(expandedTags, `${prefix}id`, tagMaxInline)
    if (tagSeed !== null) {
        conds.push(tagSeed.sql)
        params.push(...tagSeed.params)
    }
    appendExcludedTagFiltersFromExpanded(conds, params, expandedExcluded, tagMaxInline, tableAlias)
    appendImportanceScalarExtras(conds, params, options, prefix)
    return { conds, params }
}

function appendExcludedTagFiltersFromExpanded(
    conditions: string[],
    params: unknown[],
    expandedExcluded: readonly string[],
    maxInline: number,
    tableAlias: string
): void {
    if (expandedExcluded.length === 0) return
    const idExpr = tableAlias !== '' ? `${tableAlias}.id` : 'memory_journal.id'
    const membership = chunkedInPredicate(
        expandedExcluded,
        (placeholders) =>
            `NOT EXISTS (SELECT 1 FROM entry_tags et_ex JOIN tags t_ex ON et_ex.tag_id = t_ex.id WHERE et_ex.entry_id = ${idExpr} AND LOWER(t_ex.name) IN (${placeholders}))`,
        'AND',
        maxInline
    )
    conditions.push(membership.sql)
    params.push(...membership.params)
    // [INVARIANT] Read-side fallback: untagged legacy session-commits rows are also excluded.
    if (excludesCommitNarrative(expandedExcluded)) {
        conditions.push(legacyCommitExclusionSql(tableAlias))
    }
}

/**
 * Build a materialized `excl_tags` CTE for CTE-backed queries (`getRecentEntriesByImportance`).
 */
export function buildExcludedTagsCte(
    excludeTags: readonly string[] | undefined,
    tableAlias = 'e',
    maxInline = 240
): { cteSql: string; cteParams: unknown[]; conds: string[] } | undefined {
    if (excludeTags === undefined || excludeTags.length === 0) return undefined
    const expandedExcluded = expandTagFilterValues(excludeTags)
    if (expandedExcluded.length === 0) return undefined
    const lowered = expandedExcluded.map((t) => t.toLowerCase())
    const idExpr = tableAlias !== '' ? `${tableAlias}.id` : 'memory_journal.id'
    const membership = chunkedInPredicate(
        lowered,
        (placeholders) => `LOWER(name) IN (${placeholders})`,
        'OR',
        maxInline
    )
    const conds = [
        `NOT EXISTS (SELECT 1 FROM excl_tags ct CROSS JOIN entry_tags et ON et.entry_id = ${idExpr} AND et.tag_id = ct.tag_id)`,
    ]
    if (excludesCommitNarrative(expandedExcluded)) {
        conds.push(legacyCommitExclusionSql(tableAlias))
    }
    return {
        cteSql: `excl_tags AS MATERIALIZED (SELECT id AS tag_id FROM tags WHERE ${membership.sql})`,
        cteParams: membership.params,
        conds,
    }
}

/**
 * Append `excludeTags` (plus legacy commit-narrative exclusion) onto `conditions`/`params`.
 */
export function appendExcludedTagFilters(
    conditions: string[],
    params: unknown[],
    excludeTags: string[] | undefined,
    maxInline = 240,
    tableAlias = 'e'
): void {
    if (excludeTags === undefined || excludeTags.length === 0) return
    appendExcludedTagFiltersFromExpanded(
        conditions,
        params,
        expandTagFilterValues(excludeTags),
        maxInline,
        tableAlias
    )
}

/** Build a materialized seed CTE for selective positive tag queries. */
export function buildTagSeedCte(tags: readonly string[] | undefined): {
    cteSql: string
    params: string[]
} | undefined {
    if (tags === undefined || tags.length === 0) return undefined
    const expanded = expandTagFilterValues(tags)
    if (expanded.length === 0) return undefined
    const pred = chunkedInPredicate(
        expanded,
        (placeholders) => `LOWER(t.name) IN (${placeholders})`,
        'OR',
        MAX_INLINE_POSITIVE_TAG_SEED
    )
    return {
        cteSql: `tag_hits AS MATERIALIZED (SELECT DISTINCT et.entry_id FROM tags t JOIN entry_tags et ON et.tag_id = t.id WHERE ${pred.sql})`,
        params: pred.params,
    }
}

/**
 * Append positive and excluded tag predicates sharing one `<= 500` combined SQL bind budget.
 */
export function appendCombinedTagFilters(
    conditions: string[],
    params: unknown[],
    tags: string[] | undefined,
    excludeTags: string[] | undefined,
    skipPositive = false,
    skipExclude = false
): void {
    const expandedTags = !skipPositive && tags !== undefined && tags.length > 0 ? expandTagFilterValues(tags) : []
    const expandedExcluded =
        !skipExclude && excludeTags !== undefined && excludeTags.length > 0
            ? expandTagFilterValues(excludeTags)
            : []
    const tagMaxInline =
        expandedTags.length + expandedExcluded.length > MAX_COMBINED_INLINE_TAGS_BUDGET ? 0 : 240
    if (expandedTags.length > 0) {
        const membership = chunkedInPredicate(
            expandedTags,
            (placeholders) =>
                `EXISTS (SELECT 1 FROM entry_tags et JOIN tags t ON et.tag_id = t.id WHERE et.entry_id = e.id AND LOWER(t.name) IN (${placeholders}))`,
            'OR',
            tagMaxInline
        )
        conditions.push(membership.sql)
        params.push(...membership.params)
    }
    appendExcludedTagFiltersFromExpanded(conditions, params, expandedExcluded, tagMaxInline, 'e')
}

/**
 * Appends the optional tag/type/attribute filter conditions for `searchByDateRange`.
 */
export function appendDateRangeFilters(
    conditions: string[],
    params: unknown[],
    options:
        | {
              entryType?: EntryType
              tags?: string[]
              excludeTags?: string[]
              isPersonal?: boolean
              projectNumber?: number
              issueNumber?: number
              prNumber?: number
              workflowRunId?: number
          }
        | undefined,
    skipExclude = false
): void {
    appendCombinedTagFilters(conditions, params, options?.tags, options?.excludeTags, false, skipExclude)

    if (options?.entryType !== undefined) {
        conditions.push(`e.entry_type = ?`)
        params.push(options.entryType)
    }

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

    if (options?.workflowRunId !== undefined) {
        conditions.push(`e.workflow_run_id = ?`)
        params.push(options.workflowRunId)
    }
}
