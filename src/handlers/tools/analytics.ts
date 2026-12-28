/**
 * Analytics Tool Group - 2 tools
 *
 * Tools: get_statistics, get_cross_project_insights
 */

import type { ErrorResponse } from '../../types/error-types.js'
import type { ToolDefinition, ToolContext } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { getRequestContext } from '../../utils/request-context.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { resolveWorkspaceId } from '../../utils/workspace-resolver.js'
import { activeProjectRegistry, alignedProjectFilter } from '../../utils/write-scope.js'
import { READ_ONLY } from '../../utils/annotations.js'
import {
    StatisticsOutputSchema,
    CrossProjectInsightsOutputSchema,
    GetStatisticsSchema,
    GetStatisticsSchemaMcp,
    CrossProjectInsightsInputSchema,
    CrossProjectInsightsInputSchemaMcp,
} from './analytics-schemas.js'

const INACTIVE_THRESHOLD_DAYS = 7

const PROJECT_NUMBER_ERROR =
    'project_number must be a positive safe integer or positive integer string'

/**
 * A positive integer project_number selects/filters a project. Decimal integer strings are coerced.
 * Any other present value (0, negative, float, non-numeric) is rejected.
 */
function coerceAnalyticsProjectNumber(projectNumber: unknown): number | undefined {
    if (projectNumber === undefined) return undefined
    if (typeof projectNumber === 'number') {
        if (!Number.isSafeInteger(projectNumber) || projectNumber <= 0) {
            throw new ValidationError(PROJECT_NUMBER_ERROR)
        }
        return projectNumber
    }
    if (typeof projectNumber === 'string') {
        const trimmed = projectNumber.trim()
        if (/^[1-9]\d*$/.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === trimmed) {
                return parsed
            }
        }
    }
    throw new ValidationError(PROJECT_NUMBER_ERROR)
}

function fenceRelationshipTypesRecord(raw: Record<string, number>): Record<string, number> {
    const out = createNullProtoRecord<number>()
    for (const k of Object.keys(raw)) {
        const count = raw[k]
        if (typeof count === 'number') {
            const safeKey = fenceNonCanonicalRefOrKey(k)
            out[safeKey] = (out[safeKey] ?? 0) + count
        }
    }
    return out
}

function fenceProjectSummaryItem(p: Record<string, unknown>): Record<string, unknown> {
    let next = p
    if (typeof p['workspace_id'] === 'string') {
        const safeWs = fenceNonCanonicalRefOrKey(p['workspace_id'])
        if (safeWs !== p['workspace_id']) next = { ...next, workspace_id: safeWs }
    }
    if (Array.isArray(p['top_tags'])) {
        const safeTopTags = p['top_tags'].map((t: unknown) =>
            isRecord(t) && typeof t['name'] === 'string'
                ? { ...t, name: fenceNonCanonicalRefOrKey(t['name'], true) }
                : t
        )
        next = { ...next, top_tags: safeTopTags }
    }
    return next
}

function buildFencedCrossSignalFields(
    results: ReturnType<ToolContext['db']['getCrossProjectInsights']>
): Record<string, unknown> {
    return {
        ...(results.crossProjectBridges !== undefined
            ? {
                  cross_project_bridges: results.crossProjectBridges.map((b) => ({
                      ...b,
                      from_workspace: fenceNonCanonicalRefOrKey(b.from_workspace),
                      to_workspace: fenceNonCanonicalRefOrKey(b.to_workspace),
                      relationship_types: fenceRelationshipTypesRecord(b.relationship_types),
                      sample_edges: b.sample_edges.map((e) => ({
                          ...e,
                          from_workspace: fenceNonCanonicalRefOrKey(e.from_workspace),
                          to_workspace: fenceNonCanonicalRefOrKey(e.to_workspace),
                          relationship_type: fenceNonCanonicalRefOrKey(e.relationship_type),
                      })),
                  })),
              }
            : {}),
        ...(results.crossSessionBridges !== undefined
            ? {
                  cross_session_bridges: results.crossSessionBridges.map((s) => ({
                      ...s,
                      from_workspace: fenceNonCanonicalRefOrKey(s.from_workspace),
                      to_workspace: fenceNonCanonicalRefOrKey(s.to_workspace),
                  })),
              }
            : {}),
        ...(results.sharedTags !== undefined
            ? {
                  shared_tags: results.sharedTags.map((t) => ({
                      ...t,
                      name: fenceNonCanonicalRefOrKey(t.name, true),
                  })),
              }
            : {}),
    }
}

function formatCrossProjectInsightsResponse(
    results: ReturnType<ToolContext['db']['getCrossProjectInsights']>,
    minEntries: number
): Record<string, unknown> {
    const crossSignals = buildFencedCrossSignalFields(results)
    const safeInactive = results.inactiveProjects.map(fenceProjectSummaryItem)
    if (results.projects.length === 0) {
        return {
            success: true,
            project_count: 0,
            total_entries: 0,
            projects: [],
            inactive_projects: safeInactive,
            inactiveThresholdDays: INACTIVE_THRESHOLD_DAYS,
            time_distribution: [],
            ...crossSignals,
            message: `No projects found with at least ${String(minEntries)} entries`,
        }
    }

    const totalEntries = results.projects.reduce((sum: number, p: Record<string, unknown>) => {
        const count = p['entry_count']
        return sum + (typeof count === 'number' ? count : Number(count ?? 0))
    }, 0)

    const distribution = results.projects.slice(0, 5).map((p: Record<string, unknown>) => {
        const projNum = typeof p['project_number'] === 'number' ? p['project_number'] : Number(p['project_number'] ?? 0)
        const entryCount = typeof p['entry_count'] === 'number' ? p['entry_count'] : Number(p['entry_count'] ?? 0)
        return {
            project_number: projNum,
            percentage: (totalEntries > 0 ? (entryCount / totalEntries) * 100 : 0).toFixed(1),
        }
    })

    return {
        success: true,
        project_count: results.projects.length,
        total_entries: totalEntries,
        projects: results.projects.map(fenceProjectSummaryItem),
        inactive_projects: safeInactive,
        inactiveThresholdDays: INACTIVE_THRESHOLD_DAYS,
        time_distribution: distribution,
        ...crossSignals,
    }
}

const STATISTICS_HINT_KEYS = ['timeframe', 'period', 'time'] as const

function isStatisticsArgRecord(params: unknown): params is Record<string, unknown> {
    return typeof params === 'object' && params !== null && !Array.isArray(params)
}

/** Map documented hint keys (timeframe, period, time) onto group_by before the strict parse. */
function omitNonStrictStatisticsKeys(params: unknown): unknown {
    // [BOUNDARY] Preserve alias/hint keys for strict rejection when agent healing is disabled.
    if (getRequestContext()?.agentHealing === false) return params
    if (!isStatisticsArgRecord(params)) return params
    let hasDefinedHint = false
    const definedHintVals: string[] = []
    for (const hintKey of STATISTICS_HINT_KEYS) {
        const raw = params[hintKey]
        if (raw === undefined) continue
        hasDefinedHint = true
        if (typeof raw !== 'string' || raw.trim() === '') return params
        definedHintVals.push(raw.trim())
    }
    if (!hasDefinedHint) return params
    const targetGroupBy = definedHintVals[0]
    if (definedHintVals.some((v) => v !== targetGroupBy)) return params
    const existingGroupBy = params['group_by']
    if (existingGroupBy !== undefined && typeof existingGroupBy !== 'string') return params
    if (typeof existingGroupBy === 'string' && existingGroupBy.trim() !== targetGroupBy) return params

    const cleaned: Record<string, unknown> = createNullProtoRecord()
    for (const [k, v] of Object.entries(params)) {
        if (k !== 'timeframe' && k !== 'period' && k !== 'time') cleaned[k] = v
    }
    if (cleaned['group_by'] === undefined) cleaned['group_by'] = targetGroupBy
    return cleaned
}

/** Strip anti-hallucination hint fields before strict cross-project schema parsing. */
export function omitNonStrictCrossProjectKeys(params: unknown): unknown {
    // [BOUNDARY] Preserve noise keys for strict rejection when agent healing is disabled.
    if (getRequestContext()?.agentHealing === false) return params
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        return params
    }
    if (!('query' in params) && !('limit' in params)) {
        return params
    }
    const cleaned: Record<string, unknown> = createNullProtoRecord()
    for (const k in params) {
        if (!Object.hasOwn(params, k)) continue
        if (k !== 'query' && k !== 'limit') {
            cleaned[k] = Reflect.get(params, k)
        }
    }
    return cleaned
}

function executeGetStatistics(
    params: unknown,
    context: ToolContext
): Record<string, unknown> | ErrorResponse {
    try {
        const {
            group_by,
            start_date,
            end_date,
            project_breakdown,
            workspace_id,
            project_number,
        } = GetStatisticsSchema.parse(omitNonStrictStatisticsKeys(params ?? {}))
        if (start_date !== undefined && end_date !== undefined && start_date > end_date) {
            throw new ValidationError(`Invalid date range: start_date (${start_date}) is after end_date (${end_date})`, {
                suggestion: 'Ensure start_date is before or equal to end_date',
            })
        }
        const resolvedProjectNumber = coerceAnalyticsProjectNumber(project_number)
        // [INTENT] project_breakdown spans all registered projects, so default the
        // scope to '*' unless the caller named a workspace/project explicitly.
        const wsId =
            project_breakdown &&
            workspace_id === undefined &&
            resolvedProjectNumber === undefined
                ? '*'
                : resolveWorkspaceId(workspace_id, resolvedProjectNumber, context.config)
        const effectiveProjectFilter = alignedProjectFilter(
            wsId,
            resolvedProjectNumber,
            activeProjectRegistry(context.config?.projectRegistry, context.config)
        )
        const stats = context.db.getStatistics(
            group_by,
            start_date,
            end_date,
            project_breakdown,
            wsId,
            ...(effectiveProjectFilter !== undefined ? [effectiveProjectFilter] : [])
        )
        const safeStats: Record<string, unknown> = isRecord(stats) ? { ...stats } : {}
        if (Array.isArray(safeStats['projectBreakdown'])) {
            safeStats['projectBreakdown'] = safeStats['projectBreakdown'].map((item: unknown) =>
                isRecord(item) && typeof item['name'] === 'string'
                    ? { ...item, name: fenceNonCanonicalRefOrKey(item['name'], true) }
                    : item
            )
        }
        return { success: true, ...safeStats, groupBy: group_by }
    } catch (err) {
        return formatHandlerError(err)
    }
}

function executeGetCrossProjectInsights(
    params: unknown,
    context: ToolContext
): Record<string, unknown> | ErrorResponse {
    try {
        const input = CrossProjectInsightsInputSchema.parse(
            omitNonStrictCrossProjectKeys(params ?? {})
        )
        if (
            input.start_date !== undefined &&
            input.end_date !== undefined &&
            input.start_date > input.end_date
        ) {
            throw new ValidationError(
                `Invalid date range: start_date (${input.start_date}) is after end_date (${input.end_date})`,
                { suggestion: 'Ensure start_date is before or equal to end_date' }
            )
        }
        const resolvedProjectNumber = coerceAnalyticsProjectNumber(input.project_number)
        // [INTENT] Cross-project insights span all projects unless workspace_id or
        // project_number is specified by the caller.
        const wsId =
            input.workspace_id === undefined && resolvedProjectNumber === undefined
                ? '*'
                : resolveWorkspaceId(input.workspace_id, resolvedProjectNumber, context.config)
        const effectiveProjectFilter = alignedProjectFilter(
            wsId,
            resolvedProjectNumber,
            activeProjectRegistry(context.config?.projectRegistry, context.config)
        )

        const results = context.db.getCrossProjectInsights({
            startDate: input.start_date,
            endDate: input.end_date,
            minEntries: input.min_entries,
            inactiveThresholdDays: INACTIVE_THRESHOLD_DAYS,
            workspaceId: wsId,
            includeCrossWorkspaceSignals: wsId === '*' && effectiveProjectFilter === undefined,
            ...(effectiveProjectFilter !== undefined
                ? { projectNumber: effectiveProjectFilter }
                : {}),
        })

        return formatCrossProjectInsightsResponse(results, input.min_entries)
    } catch (err) {
        return formatHandlerError(err)
    }
}

export function getAnalyticsTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'get_statistics',
            title: 'Get Statistics',
            description:
                'Get journal statistics and analytics, including optional project breakdown',
            group: 'analytics',
            inputSchema: GetStatisticsSchemaMcp,
            outputSchema: StatisticsOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => executeGetStatistics(params, context),
        },
        {
            name: 'get_cross_project_insights',
            title: 'Get Cross-Project Insights',
            description:
                'Analyze patterns across all GitHub Projects tracked in journal entries. Use for architecture planning.',
            group: 'analytics',
            inputSchema: CrossProjectInsightsInputSchemaMcp,
            outputSchema: CrossProjectInsightsOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => executeGetCrossProjectInsights(params, context),
        },
    ]
}
