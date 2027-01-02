import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { ICON_CLOCK } from '../../constants/icons.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../utils/resource-annotations.js'
import type {
    InternalResourceDef,
    ResourceContext,
    ResourceResult,
} from './shared.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    safeDecodeUriSegment,
    sliceUntrustedInline,
    withResourceTokenMeta,
} from './shared.js'
import { extractPreview } from './core/briefing/preview-helpers.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import { workspacesForProject } from '../../utils/write-scope.js'

const positiveFiniteEnvNumber = (defaultVal: number): z.ZodType<number> =>
    z.preprocess((val: unknown) => {
        if (val === undefined || val === null) return undefined
        if (typeof val === 'number') return val
        if (typeof val === 'string') {
            const trimmed = val.trim()
            if (trimmed === '') return undefined
            if (/^(?:0\.\d+|[1-9]\d*(?:\.\d+)?)$/.test(trimmed)) {
                const parsed = Number(trimmed)
                if (Number.isFinite(parsed) && parsed > 0) return parsed
            }
            return NaN
        }
        return val
    }, z.number().positive().default(defaultVal))

const EnvConfig = z.object({
    STALENESS_ACTIVE_HOURS: positiveFiniteEnvNumber(24),
    STALENESS_RECENT_DAYS: positiveFiniteEnvNumber(7),
    STALENESS_STALE_DAYS: positiveFiniteEnvNumber(30),
})

interface StalenessEnv {
    STALENESS_ACTIVE_HOURS: number
    STALENESS_RECENT_DAYS: number
    STALENESS_STALE_DAYS: number
}

let cachedEnvKey: string | undefined
let cachedEnvConfig: StalenessEnv | undefined

function getEnvConfig(): StalenessEnv {
    const a = process.env['STALENESS_ACTIVE_HOURS']
    const r = process.env['STALENESS_RECENT_DAYS']
    const s = process.env['STALENESS_STALE_DAYS']
    const envKey = `${a ?? ''}\0${r ?? ''}\0${s ?? ''}`
    if (cachedEnvConfig !== undefined && cachedEnvKey === envKey) {
        return cachedEnvConfig
    }
    const parsed = EnvConfig.parse({
        STALENESS_ACTIVE_HOURS: a,
        STALENESS_RECENT_DAYS: r,
        STALENESS_STALE_DAYS: s,
    })
    cachedEnvKey = envKey
    cachedEnvConfig = parsed
    return parsed
}

function calculateStaleness(
    lastEntryDateStr: string | undefined,
    env: StalenessEnv = getEnvConfig(),
    now: number = Date.now()
): 'active' | 'recent' | 'stale' | 'inactive' {
    if (!lastEntryDateStr) return 'inactive'

    // [INVARIANT] SQLite space-separated timestamps are UTC without an offset; append 'Z' so Date parsing does not treat them as local time.
    const normalizedDateStr = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(
        lastEntryDateStr.trim()
    )
        ? `${lastEntryDateStr.trim().replace(' ', 'T')}Z`
        : lastEntryDateStr
    const lastDate = new Date(normalizedDateStr).getTime()
    if (!Number.isFinite(lastDate)) return 'inactive'
    const diffHours = (now - lastDate) / (1000 * 60 * 60)
    const diffDays = diffHours / 24

    if (diffHours <= env.STALENESS_ACTIVE_HOURS) return 'active'
    if (diffDays <= env.STALENESS_RECENT_DAYS) return 'recent'
    if (diffDays <= env.STALENESS_STALE_DAYS) return 'stale'
    return 'inactive'
}

interface StalenessProject {
    name: string
    project_number: number
    last_entry_date: string | null
    last_entry_id: number | null
    last_entry_type: string | null
}

function buildLowerLatestByProjectMap(
    latestByProject: Map<string, { id: number; timestamp: string; entryType: string }> | undefined
): Map<string, { id: number; timestamp: string; entryType: string }> | undefined {
    if (latestByProject === undefined) return undefined
    const lowerMap = new Map<string, { id: number; timestamp: string; entryType: string }>()
    for (const [k, v] of latestByProject) {
        const lower = k.toLowerCase()
        if (!lowerMap.has(lower)) lowerMap.set(lower, v)
    }
    return lowerMap
}

function findLatestByProjectCaseInsensitive(
    latestByProject: Map<string, { id: number; timestamp: string; entryType: string }>,
    lowerByProject: Map<string, { id: number; timestamp: string; entryType: string }> | undefined,
    name: string,
    projectNumber: number
): { id: number; timestamp: string; entryType: string } | undefined {
    const exact = latestByProject.get(`${name}:${String(projectNumber)}`)
    if (exact !== undefined) return exact
    const targetLower = `${name.toLowerCase()}:${String(projectNumber)}`
    if (lowerByProject !== undefined) return lowerByProject.get(targetLower)
    for (const [k, v] of latestByProject) {
        if (k.toLowerCase() === targetLower) return v
    }
    return undefined
}

const EMPTY_STALENESS_QUERY_KEYS = new Set<string>()

function handleStalenessOverviewResource(uri: string, context: ResourceContext): ResourceResult {
    parseAllowedResourceQuery(uri, EMPTY_STALENESS_QUERY_KEYS, 'memory://staleness')
    try {
        const registry =
            resolveEffectiveProjectRegistry(
                context.briefingConfig?.projectRegistry,
                context.runtime,
                context.briefingConfig?.allowedIoRoots
            ) ?? {}
        const result: Record<string, StalenessProject[]> = {
            active: [],
            recent: [],
            stale: [],
            inactive: [],
        }

        const thresholds = getEnvConfig()
        const now = Date.now()
        const latestByProject =
            typeof context.db.getLatestEntryPerProject === 'function'
                ? context.db.getLatestEntryPerProject()
                : undefined
        const lowerByProject = buildLowerLatestByProjectMap(latestByProject)
        for (const [name, entry] of Object.entries(registry)) {
            if (entry.project_number === undefined || entry.project_number === null) {
                continue
            }
            const latestEntry =
                latestByProject !== undefined
                    ? findLatestByProjectCaseInsensitive(
                          latestByProject,
                          lowerByProject,
                          name,
                          entry.project_number
                      )
                    : context.db.searchEntries('', {
                          projectNumber: entry.project_number,
                          workspaceId: name,
                          limit: 1,
                          sortBy: 'timestamp',
                          skipImportanceAttachment: true,
                      }).entries[0]
            const status = calculateStaleness(latestEntry?.timestamp, thresholds, now)
            const list = result[status] ?? []
            // [INVARIANT] Omit raw host `entry.path` to prevent filesystem layout disclosure.
            list.push({
                name: fenceNonCanonicalRefOrKey(name),
                project_number: entry.project_number,
                last_entry_date:
                    latestEntry?.timestamp !== undefined
                        ? fenceNonCanonicalRefOrKey(latestEntry.timestamp, true)
                        : null,
                last_entry_id: latestEntry?.id ?? null,
                last_entry_type:
                    latestEntry?.entryType !== undefined
                        ? fenceNonCanonicalRefOrKey(latestEntry.entryType)
                        : null,
            })
            result[status] = list
        }

        const responseData = { thresholds, projects: result }
        return { data: withResourceTokenMeta(responseData) }
    } catch (error) {
        if (error instanceof ProtocolError) throw error
        throw new ProtocolError(ProtocolErrorCode.InternalError, formatHandlerError(error).error)
    }
}

function parseStalenessProjectNumber(uri: string): number {
    const match = /^memory:\/\/staleness\/([^/?#]+)$/.exec(getBaseUri(uri))
    const rawId = match?.[1]
    if (rawId === undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid project number in URI')
    }
    const decoded = safeDecodeUriSegment(rawId)
    if (decoded !== rawId || !/^[1-9]\d*$/.test(rawId)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Project number must be a valid integer'
        )
    }
    const parsed = Number.parseInt(rawId, 10)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Project number must be a valid integer'
        )
    }
    return parsed
}

function countRecentWeekEntries(
    db: ResourceContext['db'],
    projectNumber: number,
    workspaceId: string
): { count: number; truncated: boolean } {
    const now = new Date()
    const oneWeekAgoFloor = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10)
    const nowIso = now.toISOString()
    if (typeof db.getStatistics === 'function') {
        const stats = db.getStatistics(
            'week',
            oneWeekAgoFloor,
            nowIso,
            false,
            workspaceId,
            projectNumber
        )
        if (typeof stats['totalEntries'] === 'number') {
            return { count: stats['totalEntries'], truncated: false }
        }
    }
    let total = 0
    let truncated = false
    let cursor: string | undefined
    for (let pageIndex = 0; pageIndex < 200; pageIndex++) {
        const page = db.searchByDateRange(oneWeekAgoFloor, nowIso, {
            projectNumber,
            workspaceId,
            limit: 500,
            ...(cursor !== undefined ? { cursor } : {}),
        })
        total += page.entries.length
        if (page.nextCursor === undefined || page.nextCursor === '' || page.nextCursor === cursor) {
            break
        }
        if (pageIndex === 199) {
            truncated = true
            logger.warning('countRecentWeekEntries hit 200-page cap; weekly_trend count may be truncated', {
                module: 'StalenessResource',
                workspaceId,
                projectNumber,
                total,
            })
        }
        cursor = page.nextCursor
    }
    return { count: total, truncated }
}

function buildProjectStalenessPayload(
    projectNumber: number,
    resolvedWorkspace: string,
    db: ResourceContext['db']
): ResourceResult {
    const searchResult = db.searchEntries('', {
        projectNumber,
        workspaceId: resolvedWorkspace,
        limit: 5,
        sortBy: 'timestamp',
        skipImportanceAttachment: true,
    })
    const facets = db.getSearchFacets('', {
        projectNumber,
        workspaceId: resolvedWorkspace,
    })
    const tagsBreakdown = createNullProtoRecord<number>()
    for (const tag of facets.tags) {
        const safeKey = fenceNonCanonicalRefOrKey(tag.name)
        tagsBreakdown[safeKey] = (tagsBreakdown[safeKey] ?? 0) + tag.count
    }
    const typeBreakdown = createNullProtoRecord<number>()
    for (const type of facets.entryTypes) {
        const safeKey = fenceNonCanonicalRefOrKey(type.name)
        typeBreakdown[safeKey] = (typeBreakdown[safeKey] ?? 0) + type.count
    }

    const recentWeek = countRecentWeekEntries(db, projectNumber, resolvedWorkspace)
    const status = calculateStaleness(searchResult.entries[0]?.timestamp, getEnvConfig())
    return {
        data: withResourceTokenMeta({
            project_number: projectNumber,
            status,
            last_5_entries: searchResult.entries.map((e) => ({
                id: e.id,
                timestamp: fenceNonCanonicalRefOrKey(e.timestamp, true),
                type: fenceNonCanonicalRefOrKey(e.entryType),
                preview: sliceUntrustedInline(extractPreview(e.content, 100), 101),
            })),
            tag_breakdown: tagsBreakdown,
            type_breakdown: typeBreakdown,
            weekly_trend: {
                new_entries_last_7_days: recentWeek.count,
                ...(recentWeek.truncated ? { truncated: true } : {}),
            },
        }),
    }
}

function handleProjectStalenessResource(uri: string, context: ResourceContext): ResourceResult {
    parseAllowedResourceQuery(uri, EMPTY_STALENESS_QUERY_KEYS, 'memory://staleness/{project_number}')
    try {
        const projectNumber = parseStalenessProjectNumber(uri)

        const registry =
            resolveEffectiveProjectRegistry(
                context.briefingConfig?.projectRegistry,
                context.runtime,
                context.briefingConfig?.allowedIoRoots
            ) ?? {}
        const matchingWorkspaces = workspacesForProject(projectNumber, registry)
        if (matchingWorkspaces.length > 1) {
            const fencedWorkspaces = matchingWorkspaces
                .map((ws) => fenceNonCanonicalRefOrKey(ws))
                .join(', ')
            return {
                data: withResourceTokenMeta({
                    project_number: projectNumber,
                    status: 'ambiguous',
                    error: `Project number ${String(projectNumber)} is registered to multiple workspaces (${fencedWorkspaces})`,
                    hint: 'Ensure each workspace has a unique project_number in PROJECT_REGISTRY.',
                }),
            }
        }
        const resolvedWorkspace = matchingWorkspaces[0]
        // [INVARIANT] Unregistered project numbers must not borrow the active workspace.
        if (resolvedWorkspace === undefined) {
            return {
                data: withResourceTokenMeta({
                    project_number: projectNumber,
                    status: 'unresolved',
                    error: `Project number ${String(projectNumber)} is not registered`,
                    hint: 'Add the project to PROJECT_REGISTRY to compute staleness.',
                }),
            }
        }

        return buildProjectStalenessPayload(projectNumber, resolvedWorkspace, context.db)
    } catch (error) {
        if (error instanceof ProtocolError) throw error
        throw new ProtocolError(ProtocolErrorCode.InternalError, formatHandlerError(error).error)
    }
}

export function getStalenessResourceDefinitions(): InternalResourceDef[] {
    return [
        {
            uri: 'memory://staleness',
            name: 'Project Staleness',
            title: 'Project Staleness Overview',
            description: 'Overview of project staleness based on recent journal entries.',
            mimeType: 'application/json',
            icons: [ICON_CLOCK],
            annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
            handler: handleStalenessOverviewResource,
        },
        {
            uri: 'memory://staleness/{project_number}',
            name: 'Project Staleness Details',
            title: 'Project Staleness Detailed Breakdown',
            description: 'Detailed staleness breakdown for a single project.',
            mimeType: 'application/json',
            icons: [ICON_CLOCK],
            annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
            handler: handleProjectStalenessResource,
        },
    ]
}
