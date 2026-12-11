import {
    buildImportanceCte,
    buildImportanceSqlExpression,
    buildStatsCteBody,
} from './entries/importance.js'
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
    /** Undefined means database-wide (omitted workspaceId or '*'). */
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

function resolveLifecycleUpperIso(options: LifecycleOptions): string | undefined {
    const activeDays: number[] = []
    if (options.pruneOlderThanDays > 0) activeDays.push(options.pruneOlderThanDays)
    if (options.archiveOlderThanDays > 0) activeDays.push(options.archiveOlderThanDays)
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
    const cte = `
        seed_entries AS MATERIALIZED (
            SELECT id, workspace_id FROM memory_journal WHERE ${conditions.join(' AND ')}
        ),${buildStatsCteBody({ name: 'seed_entries', col: 'id' }, scopedWorkspace !== undefined)}
    `
    return { cte, cteParams, hasSeedCte: true }
}

function ageRangeFilter(
    col: string,
    days: number
): { sql: string; params: unknown[] } {
    if (days > 1) {
        const upperIso = new Date(Date.now() - (days - 1) * 86_400_000).toISOString()
        return {
            sql: `AND ${col} < ? AND julianday('now') - julianday(${col}) > ?`,
            params: [upperIso, days],
        }
    }
    return {
        sql: `AND julianday('now') - julianday(${col}) > ?`,
        params: [days],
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
    const sql = `
            SELECT id, importance_score
            FROM (
                SELECT e.id, ${importanceExpr} AS importance_score
                ${fromClause}
                LEFT JOIN rel_stats rs ON e.id = rs.entry_id
                LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
                WHERE ${baseWhere}
                  ${age.sql}
                  AND e.significance_type IS NULL
                  AND COALESCE(e.impact_score, 0.0) < 0.5
                  AND COALESCE(rs.rel_count, 0) = 0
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
    const sql = `
            SELECT id, importance_score
            FROM (
                SELECT e.id, ${importanceExpr} AS importance_score
                ${fromClause}
                LEFT JOIN rel_stats rs ON e.id = rs.entry_id
                LEFT JOIN anchor_stats ans ON e.id = ans.entry_id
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
    // Intentional: an omitted workspaceId (or '*') leaves lifecycle operations database-wide;
    // only an explicit workspace id scopes the candidates to that workspace.
    const rawWs = options.workspaceId?.trim()
    const scopedWorkspace =
        rawWs !== undefined && rawWs !== '' && rawWs !== '*' ? rawWs : undefined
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
