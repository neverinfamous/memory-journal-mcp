import type {
    CrossProjectInsightsOptions,
    CrossProjectInsightsResult,
} from '../../core/vector-and-admin-interfaces.js'
import type { NativeConnectionManager } from '../native-connection.js'
import {
    effectiveWorkspace,
    normalizeDateRangeStart,
    normalizeDateRangeEnd,
} from '../../workspace-scope.js'
import { bucketInParams } from '../row-helpers.js'
import {
    queryCrossWorkspaceBridges,
    queryCrossSessionBridges,
    querySharedCrossProjectTags,
} from './cross-project-bridges.js'

export { visualizeRelationships, getRecentGraphRelationships } from './cross-project-graph.js'

const TOP_TAG_BUCKETS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 450] as const

function buildInsightsFilterState(options: CrossProjectInsightsOptions): {
    where: string
    sqlParams: unknown[]
    scopeId: string
    wsFilter: string
    wsParams: unknown[]
    startBound: string | undefined
    endBound: string | undefined
} {
    let where = 'WHERE deleted_at IS NULL AND project_number IS NOT NULL'
    const sqlParams: unknown[] = []
    const scopeId = effectiveWorkspace(options.workspaceId)
    let wsFilter = scopeId !== '*' ? ' AND workspace_id = ?' : ''
    const wsParams: unknown[] = scopeId !== '*' ? [scopeId] : []

    where += wsFilter
    sqlParams.push(...wsParams)
    if (options.projectNumber !== undefined) {
        where += ' AND project_number = ?'
        sqlParams.push(options.projectNumber)
        wsFilter += ' AND project_number = ?'
        wsParams.push(options.projectNumber)
    }

    let startBound: string | undefined
    let endBound: string | undefined
    if (options.startDate !== undefined && options.startDate.length > 0) {
        const start = normalizeDateRangeStart(options.startDate)
        where += ' AND timestamp >= ?'
        sqlParams.push(start)
        startBound = start
    }
    if (options.endDate !== undefined && options.endDate.length > 0) {
        const end = normalizeDateRangeEnd(options.endDate)
        where += ' AND timestamp <= ?'
        sqlParams.push(end)
        endBound = end
    }

    return { where, sqlParams, scopeId, wsFilter, wsParams, startBound, endBound }
}

export function getCrossProjectInsights(
    connection: NativeConnectionManager,
    options: CrossProjectInsightsOptions
): CrossProjectInsightsResult {
    if (
        !Number.isFinite(options.inactiveThresholdDays) ||
        options.inactiveThresholdDays < 0 ||
        options.inactiveThresholdDays > 36_500
    ) {
        throw new RangeError(
            `inactiveThresholdDays must be a finite number between 0 and 36500 (received ${String(options.inactiveThresholdDays)})`
        )
    }
    if (!Number.isSafeInteger(options.minEntries) || options.minEntries < 0) {
        throw new RangeError(
            `minEntries must be a non-negative safe integer (received ${String(options.minEntries)})`
        )
    }
    if (
        options.projectNumber !== undefined &&
        (!Number.isSafeInteger(options.projectNumber) || options.projectNumber <= 0)
    ) {
        return { projects: [], inactiveProjects: [] }
    }
    const { where, sqlParams, scopeId, wsFilter, wsParams, startBound, endBound } =
        buildInsightsFilterState(options)

    const db = connection.getNativeDb()
    const projects = db
        .prepare<unknown[], Record<string, unknown>>(
            `
        SELECT project_number, COUNT(*) as entry_count,
               SUBSTR(MIN(timestamp), 1, 10) as first_entry,
               SUBSTR(MAX(timestamp), 1, 10) as last_entry,
               COUNT(DISTINCT SUBSTR(timestamp, 1, 10)) as active_days
        FROM memory_journal ${where}
        GROUP BY project_number
        HAVING entry_count >= ?
        ORDER BY entry_count DESC, project_number ASC
        `
        )
        .all(...sqlParams, options.minEntries)

    attachTopTags(connection, projects, scopeId, startBound, endBound)

    const inactiveProjects =
        startBound === undefined && endBound === undefined && options.minEntries <= 1
            ? deriveInactiveProjectsFromSummary(projects, options.inactiveThresholdDays)
            : queryInactiveProjects(
                  connection,
                  options.inactiveThresholdDays,
                  wsFilter,
                  wsParams
              )

    const includeSignals =
        options.includeCrossWorkspaceSignals === true &&
        scopeId === '*' &&
        options.projectNumber === undefined
    if (!includeSignals) {
        return { projects, inactiveProjects }
    }

    const bounds = { startBound, endBound }
    return {
        projects,
        inactiveProjects,
        crossProjectBridges: queryCrossWorkspaceBridges(db, bounds),
        crossSessionBridges: queryCrossSessionBridges(db, bounds),
        sharedTags: querySharedCrossProjectTags(db, bounds),
    }
}

function deriveInactiveProjectsFromSummary(
    projects: Record<string, unknown>[],
    inactiveThresholdDays: number
): { project_number: number; last_entry_date: string }[] {
    if (
        !Number.isFinite(inactiveThresholdDays) ||
        inactiveThresholdDays < 0 ||
        inactiveThresholdDays > 36_500
    ) {
        throw new RangeError('inactiveThresholdDays must be a finite number between 0 and 36500')
    }
    const cutoffDate = new Date(Date.now() - inactiveThresholdDays * 86_400_000)
        .toISOString()
        .slice(0, 10)
    const inactive: { project_number: number; last_entry_date: string }[] = []
    for (const p of projects) {
        const pn = p['project_number']
        const lastEntry = p['last_entry']
        if (typeof pn === 'number' && typeof lastEntry === 'string' && lastEntry < cutoffDate) {
            inactive.push({ project_number: pn, last_entry_date: lastEntry })
        }
    }
    inactive.sort((a, b) => {
        if (a.last_entry_date < b.last_entry_date) return -1
        if (a.last_entry_date > b.last_entry_date) return 1
        return a.project_number - b.project_number
    })
    return inactive
}

/** Attach each project's top 5 tags as `top_tags`. */
function attachTopTags(
    connection: NativeConnectionManager,
    projects: Record<string, unknown>[],
    scopeId: string,
    startDate?: string,
    endDate?: string
): void {
    if (projects.length === 0) return

    const uniqueProjectNumbers = Array.from(
        new Set(
            projects
                .map((p) => p['project_number'])
                .filter((pn): pn is number => typeof pn === 'number')
        )
    )
    const mjWsFilter = scopeId !== '*' ? ' AND mj.workspace_id = ?' : ''
    // [INVARIANT] Bind only the workspace param here; project filtering is already
    // expressed by the IN (...) list, so extra project params would overflow the binds.
    const wsOnly: unknown[] = scopeId !== '*' ? [scopeId] : []
    const dateClauses: string[] = []
    const dateParams: unknown[] = []
    if (startDate !== undefined) {
        dateClauses.push('AND mj.timestamp >= ?')
        dateParams.push(startDate)
    }
    if (endDate !== undefined) {
        dateClauses.push('AND mj.timestamp <= ?')
        dateParams.push(endDate)
    }
    const dateFilter = dateClauses.length > 0 ? ` ${dateClauses.join(' ')}` : ''
    const tagMap = new Map<number, { name: string; count: number }[]>()
    const nativeDb = connection.getNativeDb()

    for (const { placeholders, params } of bucketInParams(uniqueProjectNumbers, TOP_TAG_BUCKETS)) {
        const tagRows = nativeDb
            .prepare<unknown[], { project_number: number; name: string; count: number }>(
                `
            SELECT project_number, name, count
            FROM (
                SELECT
                    mj.project_number AS project_number,
                    t.name AS name,
                    COUNT(*) AS count,
                    ROW_NUMBER() OVER (PARTITION BY mj.project_number ORDER BY COUNT(*) DESC, t.name ASC) AS rn
                FROM memory_journal mj
                JOIN entry_tags et ON mj.id = et.entry_id
                JOIN tags t ON et.tag_id = t.id
                WHERE mj.deleted_at IS NULL AND mj.project_number IN (${placeholders})${mjWsFilter}${dateFilter}
                GROUP BY mj.project_number, t.name
            )
            WHERE rn <= 5
            ORDER BY project_number ASC, count DESC, name ASC
            `
            )
            .all(...params, ...wsOnly, ...dateParams)
        for (const row of tagRows) {
            let list = tagMap.get(row.project_number)
            if (list === undefined) {
                list = []
                tagMap.set(row.project_number, list)
            }
            list.push({ name: row.name, count: row.count })
        }
    }

    for (const p of projects) {
        const pn = p['project_number']
        p['top_tags'] = typeof pn === 'number' ? (tagMap.get(pn) ?? []) : []
    }
}

/** Projects whose last entry is older than the inactivity threshold. */
function queryInactiveProjects(
    connection: NativeConnectionManager,
    inactiveThresholdDays: number,
    wsFilter: string,
    wsParams: unknown[]
): { project_number: number; last_entry_date: string }[] {
    const safeDays = Number.isFinite(inactiveThresholdDays)
        ? Math.min(Math.max(0, inactiveThresholdDays), 36_500)
        : 0
    const msPerDay = 86_400_000
    const cutoffDate = new Date(Date.now() - safeDays * msPerDay)
        .toISOString()
        .split('T')[0]

    return connection
        .getNativeDb()
        .prepare<unknown[], { project_number: number; last_entry_date: string }>(
            `
        SELECT project_number, MAX(SUBSTR(timestamp, 1, 10)) as last_entry_date
        FROM memory_journal
        WHERE deleted_at IS NULL AND project_number IS NOT NULL${wsFilter}
        GROUP BY project_number
        HAVING last_entry_date < ?
        ORDER BY last_entry_date ASC, project_number ASC
        `
        )
        .all(...wsParams, cutoffDate)
}
