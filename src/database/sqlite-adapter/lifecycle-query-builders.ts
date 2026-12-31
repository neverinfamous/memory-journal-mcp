import {
    buildImportanceCte,
    buildImportanceSqlExpression,
    buildStatsCteBody,
} from './entries/importance.js'
import { ValidationError } from '../../types/errors.js'
import { expandTagFilterValues } from './tags.js'
import { bucketInParams, SCOPED_IN_PARAM_BUCKETS } from './row-helpers.js'

export interface LifecycleOptions {
    archiveOlderThanDays: number
    pruneOlderThanDays: number
    hardDeleteOlderThanDays: number
    importanceThreshold: number
    dryRun?: boolean
    excludeTags?: string[]
    workspaceId?: string
    projectNumber?: number
}

export interface LifecycleResult {
    archivedCount: number
    prunedCount: number
    hardDeletedCount: number
    candidates?: {
        archived: { id: number; importance_score: number }[]
        pruned: { id: number; importance_score: number }[]
        hardDeleted: { id: number; age_days: number }[]
    }
}

export interface CandidateQuery {
    sql: string
    params: unknown[]
}

export interface CandidateQueries {
    hardDelete: CandidateQuery
    prune: CandidateQuery
    archive: CandidateQuery
    cte: string
    cteParams: unknown[]
}

interface CandidateScope {
    excludeTags: string[]
    /** Undefined means database-wide (omitted, blank, or '*' workspaceId). */
    scopedWorkspace: string | undefined
    scopedProject: number | undefined
}

function buildExcludedTagsCte(tags: string[]): { cteSql: string; params: string[] } | undefined {
    if (tags.length === 0) return undefined
    const lowered = tags.map((t) => t.toLowerCase())
    if (lowered.length > 240) {
        return {
            cteSql: `excl_tags AS MATERIALIZED (
                SELECT id AS tag_id FROM tags WHERE LOWER(name) IN (SELECT value FROM json_each(?))
            )`,
            params: [JSON.stringify(lowered)],
        }
    }
    const branches: string[] = []
    const params: string[] = []
    for (const chunk of bucketInParams(lowered, SCOPED_IN_PARAM_BUCKETS)) {
        branches.push(`SELECT id AS tag_id FROM tags WHERE LOWER(name) IN (${chunk.placeholders})`)
        params.push(...chunk.params)
    }
    return {
        cteSql: `excl_tags AS MATERIALIZED (${branches.join(' UNION ')})`,
        params,
    }
}

const tagExclusionSql = (idColumn: string, hasExcludedTags: boolean): string =>
    hasExcludedTags
        ? `AND NOT EXISTS (
                SELECT 1 FROM excl_tags ct
                CROSS JOIN entry_tags et ON et.entry_id = ${idColumn} AND et.tag_id = ct.tag_id
            )`
        : ''

const MAX_LIFECYCLE_DAYS = 36_500

function clampLifecycleDays(days: number): number {
    if (days === Number.POSITIVE_INFINITY) return MAX_LIFECYCLE_DAYS
    if (!Number.isFinite(days) || days < 0) return 0
    return Math.min(days, MAX_LIFECYCLE_DAYS)
}

function resolveLifecycleUpperIso(options: LifecycleOptions): string | undefined {
    const activeDays: number[] = []
    if (options.pruneOlderThanDays > 0) activeDays.push(clampLifecycleDays(options.pruneOlderThanDays))
    if (options.archiveOlderThanDays > 0) activeDays.push(clampLifecycleDays(options.archiveOlderThanDays))
    if (activeDays.length === 0 || activeDays.some((d) => d <= 1)) return undefined
    const minDays = Math.min(...activeDays)
    return new Date(Date.now() - (minDays - 1) * 86_400_000).toISOString()
}

function buildLifecycleImportanceCte(
    scopedWorkspace: string | undefined,
    scopedProject: number | undefined,
    upperIso: string | undefined
): { cte: string; cteParams: unknown[]; hasSeedCte: boolean } {
    if (scopedWorkspace === undefined && scopedProject === undefined && upperIso === undefined) {
        return { cte: buildImportanceCte(false), cteParams: [], hasSeedCte: false }
    }
    const conditions = ['deleted_at IS NULL']
    const cteParams: unknown[] = []
    if (scopedWorkspace !== undefined) {
        conditions.push('workspace_id = ?')
        cteParams.push(scopedWorkspace)
    }
    if (scopedProject !== undefined) {
        conditions.push('project_number = ?')
        cteParams.push(scopedProject)
    }
    if (upperIso !== undefined) {
        conditions.push('timestamp < ?')
        cteParams.push(upperIso)
    }
    // [INVARIANT] Omit workspace_id from seed_entries when unscoped so idx_memory_journal_recent
    // and idx_memory_journal_project_recent remain covering indexes without wide-table heap lookups.
    const seedCols = scopedWorkspace !== undefined ? 'id, workspace_id' : 'id'
    const cte = `
        seed_entries AS MATERIALIZED (
            SELECT ${seedCols} FROM memory_journal WHERE ${conditions.join(' AND ')}
        ),${buildStatsCteBody({ name: 'seed_entries', col: 'id' }, scopedWorkspace !== undefined)}
    `
    return { cte, cteParams, hasSeedCte: true }
}

// [INVARIANT] Pair a 24h-slack ISO '< ?' bound (when days > 1) with exact julianday() comparison
// so SQLite can range-seek timestamp/deleted_at indexes before evaluating julianday().
function ageRangeFilter(
    col: string,
    days: number
): { sql: string; params: unknown[] } {
    const safeDays = clampLifecycleDays(days)
    if (safeDays > 1) {
        const upperIso = new Date(Date.now() - (safeDays - 1) * 86_400_000).toISOString()
        return {
            sql: `AND ${col} < ? AND julianday('now') - julianday(${col}) > ?`,
            params: [upperIso, safeDays],
        }
    }
    return {
        sql: `AND julianday('now') - julianday(${col}) > ?`,
        params: [safeDays],
    }
}

function buildHardDeleteQuery(
    options: LifecycleOptions,
    scope: CandidateScope,
    exclCte: { cteSql: string; params: string[] } | undefined
): CandidateQuery {
    const { scopedWorkspace, scopedProject } = scope
    const age = ageRangeFilter('deleted_at', options.hardDeleteOlderThanDays)
    const tagExclusion = tagExclusionSql('memory_journal.id', exclCte !== undefined)
    const ctePrefix = exclCte !== undefined ? `WITH ${exclCte.cteSql}\n            ` : ''
    const sql = `${ctePrefix}SELECT id, CAST((julianday('now') - julianday(deleted_at)) AS INTEGER) as age_days
            FROM memory_journal
            WHERE deleted_at IS NOT NULL
              ${age.sql}
              ${tagExclusion}
              ${scopedWorkspace !== undefined ? 'AND workspace_id = ?' : ''}
              ${scopedProject !== undefined ? 'AND project_number = ?' : ''}
        `
    const params: unknown[] = [
        ...(exclCte !== undefined ? exclCte.params : []),
        ...age.params,
        ...(scopedWorkspace !== undefined ? [scopedWorkspace] : []),
        ...(scopedProject !== undefined ? [scopedProject] : []),
    ]
    return { sql, params }
}

function buildPruneQuery(
    options: LifecycleOptions,
    scope: CandidateScope,
    importanceExpr: string,
    hasSeedCte: boolean,
    hasExcludedTags: boolean
): CandidateQuery {
    const { scopedWorkspace, scopedProject } = scope
    const age = ageRangeFilter('e.timestamp', options.pruneOlderThanDays)
    const tagExclusion = tagExclusionSql('e.id', hasExcludedTags)
    const fromClause = hasSeedCte
        ? 'FROM seed_entries s CROSS JOIN memory_journal e ON e.id = s.id'
        : 'FROM memory_journal e'
    const baseWhere = hasSeedCte ? '1=1' : 'e.deleted_at IS NULL'
    const scopeSql = hasSeedCte
        ? ''
        : `${scopedWorkspace !== undefined ? ' AND e.workspace_id = ?' : ''}${scopedProject !== undefined ? ' AND e.project_number = ?' : ''}`
    // [INVARIANT] When scopedPeerWorkspace excludes foreign-workspace peers from `rel_stats` to keep
    // single-workspace importance ranking tenant-isolated, two separate covering-index NOT EXISTS probes
    // (idx_relationships_from_to_type and idx_relationships_to_from_type, zero OR) still protect entries
    // participating in live cross-workspace bridges from being soft-deleted by workspace-scoped auto-prune.
    const crossWsLinkGuardSql =
        scopedWorkspace !== undefined
            ? `
                  AND NOT EXISTS (
                      SELECT 1 FROM relationships r_out
                      CROSS JOIN memory_journal p_out ON p_out.id = r_out.to_entry_id
                      WHERE r_out.from_entry_id = e.id AND r_out.from_entry_id != r_out.to_entry_id AND p_out.deleted_at IS NULL
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM relationships r_in
                      CROSS JOIN memory_journal p_in ON p_in.id = r_in.from_entry_id
                      WHERE r_in.to_entry_id = e.id AND r_in.from_entry_id != r_in.to_entry_id AND p_in.deleted_at IS NULL
                  )`
            : ''
    const sql = `
            SELECT id, importance_score
            FROM (
                SELECT e.id, ${importanceExpr} AS importance_score
                ${fromClause}
                LEFT JOIN rel_stats rs ON e.id = rs.entry_id
                LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
                LEFT JOIN entry_feedback ef ON e.id = ef.entry_id
                WHERE ${baseWhere}
                  ${age.sql}
                  AND e.significance_type IS NULL
                  AND COALESCE(e.impact_score, 0.0) < 0.5
                  AND COALESCE(rs.rel_count, 0) = 0${crossWsLinkGuardSql}
                  ${tagExclusion}${scopeSql}
            )
            WHERE importance_score < ?
        `
    const params: unknown[] = [
        ...age.params,
        ...(hasSeedCte || scopedWorkspace === undefined ? [] : [scopedWorkspace]),
        ...(hasSeedCte || scopedProject === undefined ? [] : [scopedProject]),
        options.importanceThreshold,
    ]
    return { sql, params }
}

function buildArchiveQuery(
    options: LifecycleOptions,
    scope: CandidateScope,
    importanceExpr: string,
    hasSeedCte: boolean,
    hasExcludedTags: boolean
): CandidateQuery {
    const { scopedWorkspace, scopedProject } = scope
    const age = ageRangeFilter('e.timestamp', options.archiveOlderThanDays)
    const tagExclusion = tagExclusionSql('e.id', hasExcludedTags)
    const fromClause = hasSeedCte
        ? 'FROM seed_entries s CROSS JOIN memory_journal e ON e.id = s.id'
        : 'FROM memory_journal e'
    const baseWhere = hasSeedCte ? 'e.is_archived = 0' : 'e.deleted_at IS NULL AND e.is_archived = 0'
    const scopeSql = hasSeedCte
        ? ''
        : `${scopedWorkspace !== undefined ? ' AND e.workspace_id = ?' : ''}${scopedProject !== undefined ? ' AND e.project_number = ?' : ''}`
    // [INTENT] Archive is non-destructive (is_archived = 1 keeps entries and cross-workspace bridges readable),
    // so unlike buildPruneQuery it omits rel_count = 0 and crossWsLinkGuardSql.
    const sql = `
            SELECT id, importance_score
            FROM (
                SELECT e.id, ${importanceExpr} AS importance_score
                ${fromClause}
                LEFT JOIN rel_stats rs ON e.id = rs.entry_id
                LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
                LEFT JOIN entry_feedback ef ON e.id = ef.entry_id
                WHERE ${baseWhere}
                ${age.sql}
                ${tagExclusion}${scopeSql}
            )
            WHERE importance_score < ?
        `
    const params: unknown[] = [
        ...age.params,
        ...(hasSeedCte || scopedWorkspace === undefined ? [] : [scopedWorkspace]),
        ...(hasSeedCte || scopedProject === undefined ? [] : [scopedProject]),
        options.importanceThreshold,
    ]
    return { sql, params }
}

/** Build the hard-delete, prune and archive candidate SELECT statements with their params. */
export function buildCandidateQueries(options: LifecycleOptions): CandidateQueries {
    const importanceExpr = buildImportanceSqlExpression()
    // Intentional: an omitted, blank, or '*' workspaceId leaves lifecycle operations database-wide;
    // only an explicit workspace id scopes the candidates to that workspace.
    const rawWs = options.workspaceId?.trim()
    const scopedWorkspace =
        rawWs !== undefined && rawWs !== '' && rawWs !== '*' ? rawWs : undefined
    if (
        options.projectNumber !== undefined &&
        (!Number.isSafeInteger(options.projectNumber) || options.projectNumber <= 0)
    ) {
        throw new ValidationError('projectNumber must be a positive safe integer')
    }
    if (!Number.isFinite(options.archiveOlderThanDays) || options.archiveOlderThanDays < 0) {
        throw new ValidationError('archiveOlderThanDays must be a finite non-negative number')
    }
    if (!Number.isFinite(options.pruneOlderThanDays) || options.pruneOlderThanDays < 0) {
        throw new ValidationError('pruneOlderThanDays must be a finite non-negative number')
    }
    if (!Number.isFinite(options.hardDeleteOlderThanDays) || options.hardDeleteOlderThanDays < 0) {
        throw new ValidationError('hardDeleteOlderThanDays must be a finite non-negative number')
    }
    if (!Number.isFinite(options.importanceThreshold) || options.importanceThreshold < 0) {
        throw new ValidationError('importanceThreshold must be a finite non-negative number')
    }
    const scope: CandidateScope = {
        excludeTags: expandTagFilterValues(options.excludeTags ?? []),
        scopedWorkspace,
        scopedProject: options.projectNumber,
    }
    const upperIso = resolveLifecycleUpperIso(options)
    const { cte, cteParams, hasSeedCte } = buildLifecycleImportanceCte(
        scopedWorkspace,
        scope.scopedProject,
        upperIso
    )
    const exclCte = buildExcludedTagsCte(scope.excludeTags)
    const combinedCte =
        exclCte !== undefined ? `${cte.trimEnd().replace(/,\s*$/, '')},\n        ${exclCte.cteSql}` : cte
    const combinedCteParams =
        exclCte !== undefined ? [...cteParams, ...exclCte.params] : cteParams
    const hasExcludedTags = exclCte !== undefined

    return {
        hardDelete: buildHardDeleteQuery(options, scope, exclCte),
        prune: buildPruneQuery(options, scope, importanceExpr, hasSeedCte, hasExcludedTags),
        archive: buildArchiveQuery(options, scope, importanceExpr, hasSeedCte, hasExcludedTags),
        cte: combinedCte,
        cteParams: combinedCteParams,
    }
}
