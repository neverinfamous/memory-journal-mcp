/**
 * Search Group — Cross-Team Discovery
 *
 * Implements the cross_team_search tool which queries multiple configured
 * team databases in parallel for organization-wide discovery.
 */

import type { z } from 'zod'
import type { EntryOutputSchema } from '../schemas.js'
import {
    CrossTeamSearchSchema,
    CrossTeamSearchSchemaMcp,
    CrossTeamSearchOutputSchema,
} from './cross-team-schemas.js'
import {
    applyCompactAndTruncation,
    attachOneHopNeighbors,
} from './result-enrichment.js'
import { DatabaseAdapterFactory } from '../../../database/adapter-factory.js'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { ToolContext, ToolDefinition } from '../../../types/index.js'
import { AuthorizationError, ConfigurationError, PermissionError, ValidationError } from '../../../types/errors.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { enforceTeamRbac, getCallerIdentity } from '../team/rbac.js'
import { resolveTeamProjectNumber } from '../team/helpers.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { sanitizeAuthor, sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry } from '../../../utils/write-scope.js'
import { mergeMultipleSources, type EntryWithSource } from './helpers.js'
import { READ_ONLY } from '../../../utils/annotations.js'
import { logger } from '../../../utils/logger.js'

export { CrossTeamSearchSchema, CrossTeamSearchSchemaMcp, CrossTeamSearchOutputSchema }

let cacheGeneration = 0

// [SIDE-EFFECT] Module-level cache of lazy team DB adapters keyed by label; closes synchronously on path change, coalesces in-flight opens by `${label}\0${dbPath}`, and requires `closeCrossTeamAdapters()` on shutdown.
const adapterCache = new Map<string, { path: string; adapter: IDatabaseAdapter }>()
const initPromises = new Map<string, Promise<IDatabaseAdapter>>()

async function getOrCreateAdapter(label: string, dbPath: string): Promise<IDatabaseAdapter> {
    const existing = adapterCache.get(label)
    if (existing !== undefined) {
        if (existing.path === dbPath) {
            return existing.adapter
        }
        try {
            existing.adapter.close()
        } catch (closeErr: unknown) {
            logger.debug('Cross-team adapter close on path change failed', {
                module: 'CrossTeamSearch',
                label,
                error: closeErr instanceof Error ? closeErr.message : String(closeErr),
            })
        }
        adapterCache.delete(label)
    }
    const inflightKey = `${label}\0${dbPath}`
    const inflight = initPromises.get(inflightKey)
    if (inflight !== undefined) {
        return inflight
    }
    const gen = cacheGeneration
    let settled = false
    const ref: { current?: Promise<IDatabaseAdapter> } = {}
    const initTask = (async () => {
        let adapter: IDatabaseAdapter | undefined
        try {
            adapter = await DatabaseAdapterFactory.create(dbPath)
            await adapter.initialize()
            adapter.applyTeamSchema()
            if (gen !== cacheGeneration) {
                throw new ConfigurationError(
                    'Cross-team adapter cache was closed while initializing; retry the request.'
                )
            }
            const displaced = adapterCache.get(label)
            if (displaced !== undefined && displaced.adapter !== adapter) {
                try {
                    displaced.adapter.close()
                } catch (closeErr: unknown) {
                    logger.debug('Cross-team displaced adapter close failed', {
                        module: 'CrossTeamSearch',
                        label,
                        error: closeErr instanceof Error ? closeErr.message : String(closeErr),
                    })
                }
            }
            adapterCache.set(label, { path: dbPath, adapter })
            return adapter
        } catch (err) {
            if (adapter !== undefined) {
                try {
                    adapter.close()
                } catch (closeErr: unknown) {
                    logger.debug('Cross-team adapter close after init failure failed', {
                        module: 'CrossTeamSearch',
                        label,
                        error: closeErr instanceof Error ? closeErr.message : String(closeErr),
                    })
                }
            }
            throw err
        } finally {
            settled = true
            if (ref.current !== undefined && initPromises.get(inflightKey) === ref.current) {
                initPromises.delete(inflightKey)
            }
        }
    })()
    if (!settled) {
        ref.current = initTask
        initPromises.set(inflightKey, initTask)
    }
    return initTask
}

export function closeCrossTeamAdapters(): void {
    cacheGeneration++
    for (const [label, entry] of adapterCache.entries()) {
        try {
            entry.adapter.close()
        } catch (closeErr: unknown) {
            logger.debug('Cross-team adapter close during shutdown failed', {
                module: 'CrossTeamSearch',
                label,
                error: closeErr instanceof Error ? closeErr.message : String(closeErr),
            })
        }
    }
    adapterCache.clear()
    initPromises.clear()
}

export function resetCrossTeamCacheForTests(): void {
    closeCrossTeamAdapters()
}

type CrossTeamSearchArgs = z.infer<typeof CrossTeamSearchSchema>

function resolveCrossTeamTargetLabels(
    args: CrossTeamSearchArgs,
    context: ToolContext,
    additionalDbs: Record<string, string>
): string[] {
    const configuredSet = new Set(Object.keys(additionalDbs))
    if (context.teamDb) configuredSet.add('primary')
    const configuredLabels = Array.from(configuredSet)
    if (configuredLabels.length === 0) {
        throw new ConfigurationError(
            'Cross-team search requires ADDITIONAL_TEAM_DBS environment variable to be configured.'
        )
    }
    const targetLabels =
        args.team_dbs && args.team_dbs.length > 0
            ? Array.from(new Set(args.team_dbs)).filter((label) => configuredSet.has(label))
            : configuredLabels
    if (targetLabels.length === 0 && args.team_dbs && args.team_dbs.length > 0) {
        throw new ValidationError('None of the requested team DBs are configured.', {
            team_dbs: args.team_dbs,
        })
    }
    return targetLabels
}

interface SingleTeamDbResult {
    entries: EntryWithSource[]
    degraded?: boolean | undefined
    suggestions?: string[] | undefined
    matchStrategy?: 'fts' | 'trigram' | 'fts_relaxed' | 'like' | undefined
}

async function querySingleTeamDb(
    label: string,
    args: CrossTeamSearchArgs,
    context: ToolContext,
    additionalDbs: Record<string, string>,
    caller: ReturnType<typeof getCallerIdentity>,
    wsId: string,
    alignedProject: number | undefined,
    perDbLimit: number
): Promise<SingleTeamDbResult> {
    let adapter: IDatabaseAdapter
    if (label === 'primary') {
        if (!context.teamDb) throw new Error('Primary team database not configured')
        adapter = context.teamDb
        if (adapter.isTeamRbacActive?.()) {
            enforceTeamRbac(context, caller, 'viewer', wsId)
        }
    } else {
        const dbPath = additionalDbs[label]
        if (!dbPath) throw new Error(`Missing configured path for ${label}`)
        adapter = await getOrCreateAdapter(label, dbPath)
        if (adapter.isTeamRbacActive?.()) {
            enforceTeamRbac({ ...context, teamDb: adapter }, caller, 'viewer', wsId)
        }
    }

    const results = adapter.searchEntries(args.query, {
        limit: perDbLimit,
        tags: args.tags,
        ...(args.exclude_tags !== undefined ? { excludeTags: args.exclude_tags } : {}),
        entryType: args.entry_type,
        startDate: args.start_date,
        endDate: args.end_date,
        sortBy: args.sort_by,
        fuzzy_match: args.fuzzy_match,
        includeArchived: args.include_archived,
        ...(args.anchor_path !== undefined ? { anchorPath: args.anchor_path } : {}),
        ...(args.exclude_invalidated_anchors ? { excludeInvalidatedAnchors: true } : {}),
        ...(args.min_trust_score !== undefined ? { minTrustScore: args.min_trust_score } : {}),
        ...(args.validation_status !== undefined ? { validationStatus: args.validation_status } : {}),
        ...(args.session_id !== undefined ? { sessionId: args.session_id } : {}),
        workspaceId: wsId,
        ...(alignedProject !== undefined ? { projectNumber: alignedProject } : {}),
    })
    return {
        entries: results.entries.map((entry) => ({ ...entry, source: 'team' as const, team_db: label })),
        ...(results.degraded === true ? { degraded: true } : {}),
        ...(results.suggestions !== undefined && results.suggestions.length > 0
            ? { suggestions: results.suggestions }
            : {}),
        ...(results.matchStrategy !== undefined ? { matchStrategy: results.matchStrategy } : {}),
    }
}

function collectSettledTeamResults(
    settled: PromiseSettledResult<SingleTeamDbResult>[],
    targetLabels: string[]
): {
    sources: EntryWithSource[][]
    errors: { team_db: string; error: string }[]
    searched_dbs: string[]
    degraded: boolean
    suggestions: string[]
    matchStrategy?: 'fts' | 'trigram' | 'fts_relaxed' | 'like' | undefined
} {
    const sources: EntryWithSource[][] = []
    const errors: { team_db: string; error: string }[] = []
    const searched_dbs: string[] = []
    const suggestionSet = new Set<string>()
    let degraded = false
    let matchStrategy: 'fts' | 'trigram' | 'fts_relaxed' | 'like' | undefined
    let authFailure: Error | undefined

    for (let i = 0; i < settled.length; i++) {
        const label = targetLabels[i]
        const result = settled[i]
        if (!label || !result) continue
        if (result.status === 'fulfilled') {
            sources.push(result.value.entries)
            searched_dbs.push(label)
            if (result.value.degraded === true) degraded = true
            if (matchStrategy === undefined && result.value.matchStrategy !== undefined) {
                matchStrategy = result.value.matchStrategy
            }
            for (const s of result.value.suggestions ?? []) {
                suggestionSet.add(s)
            }
        } else {
            degraded = true
            if (authFailure === undefined && result.reason instanceof AuthorizationError) {
                authFailure = result.reason
            }
            const rawErrMsg =
                result.reason instanceof Error ? result.reason.message : String(result.reason)
            const logMessage = sanitizeErrorForLogging(rawErrMsg)
            const errorMessage = sanitizeErrorMessageForResponse(rawErrMsg)
            errors.push({ team_db: label, error: errorMessage })
            logger.error(`Cross-team search failed for DB: ${label}`, {
                module: 'CrossTeamSearch',
                error: logMessage,
            })
        }
    }
    if (searched_dbs.length === 0 && errors.length > 0 && authFailure !== undefined) {
        throw authFailure
    }
    return {
        sources,
        errors,
        searched_dbs,
        degraded,
        suggestions: Array.from(suggestionSet),
        ...(matchStrategy !== undefined ? { matchStrategy } : {}),
    }
}

function formatCrossTeamEntries(
    merged: ReturnType<typeof mergeMultipleSources>
): (z.infer<typeof EntryOutputSchema> & { team_db: string; author?: string | null })[] {
    return merged.map((entry) => {
        const rawAuthor = entry['author']
        const author =
            typeof rawAuthor === 'string'
                ? sanitizeAuthor(rawAuthor)
                : rawAuthor === null
                  ? null
                  : undefined
        return {
            ...entry,
            id: typeof entry['id'] === 'number' ? entry['id'] : 0,
            entryType: typeof entry['entryType'] === 'string' ? entry['entryType'] : 'other',
            isPersonal: typeof entry['isPersonal'] === 'boolean' ? entry['isPersonal'] : false,
            team_db: entry.team_db ?? '',
            source: entry.source,
            ...(author !== undefined ? { author } : {}),
        }
    })
}

function enrichCrossTeamMergedEntries(
    merged: EntryWithSource[],
    args: CrossTeamSearchArgs,
    context: ToolContext,
    wsId: string,
    alignedProject: number | undefined,
    searchedDbs: readonly string[]
): EntryWithSource[] {
    let next = merged
    if (args.include_neighbors) {
        // [INVARIANT] Gate neighbor lookups to searchedDbs (succeeded and RBAC-authorized), never raw targetLabels or unconditional context.teamDb.
        const allowedLabels = new Set(searchedDbs)
        const additionalAdapters = new Map<string, IDatabaseAdapter>()
        for (const [label, cached] of adapterCache.entries()) {
            if (allowedLabels.has(label)) {
                additionalAdapters.set(label, cached.adapter)
            }
        }
        if (context.teamDb !== undefined && allowedLabels.has('primary')) {
            additionalAdapters.set('primary', context.teamDb)
        }
        next = attachOneHopNeighbors(
            next,
            {
                teamDb: allowedLabels.has('primary') ? context.teamDb : undefined,
                additionalTeamAdapters: additionalAdapters,
            },
            { workspaceId: wsId, projectNumber: alignedProject, includeArchived: args.include_archived }
        )
    }
    if (
        args.compact ||
        args.max_content_chars !== undefined ||
        args.max_content_bytes !== undefined
    ) {
        next = applyCompactAndTruncation(next, {
            compact: args.compact,
            maxContentChars: args.max_content_chars,
            maxContentBytes: args.max_content_bytes,
        })
    }
    return next
}

export async function handleCrossTeamSearch(
    args: CrossTeamSearchArgs,
    context: ToolContext
): Promise<z.infer<typeof CrossTeamSearchOutputSchema>> {
    if (
        args.start_date !== undefined &&
        args.end_date !== undefined &&
        args.start_date > args.end_date
    ) {
        throw new ValidationError(
            `Invalid date range: start_date (${args.start_date}) is after end_date (${args.end_date})`,
            { suggestion: 'Ensure start_date is before or equal to end_date' }
        )
    }
    const { config } = context
    const wsId = resolveWorkspaceId(args.workspace_id, args.project_number, config)
    const activeRegistry = activeProjectRegistry(config?.projectRegistry, config)
    const hasActiveRegistry =
        activeRegistry !== undefined && Object.keys(activeRegistry).length > 0
    const resolvedProj = resolveTeamProjectNumber(
        context,
        wsId,
        args.project_number,
        args.workspace_id
    )
    const alignedProject = typeof resolvedProj === 'number' ? resolvedProj : undefined
    if (alignedProject === undefined && (wsId === '*' || hasActiveRegistry)) {
        throw new ValidationError(
            'cross_team_search requires an explicit project_number bound to the workspace'
        )
    }
    const additionalDbs: Record<string, string> = { ...(config?.additionalTeamDbs ?? {}) }
    const targetLabels = resolveCrossTeamTargetLabels(args, context, additionalDbs)

    const caller = getCallerIdentity()
    const perDbLimit = Math.min(args.limit * 2, 500)
    const settled = await Promise.allSettled(
        targetLabels.map((label) =>
            querySingleTeamDb(
                label,
                args,
                context,
                additionalDbs,
                caller,
                wsId,
                alignedProject,
                perDbLimit
            )
        )
    )

    const { sources, errors, searched_dbs, degraded, suggestions, matchStrategy } =
        collectSettledTeamResults(settled, targetLabels)
    const merged = enrichCrossTeamMergedEntries(
        mergeMultipleSources(sources, args.limit, args.sort_by), args, context, wsId, alignedProject, searched_dbs
    )
    const finalEntries = formatCrossTeamEntries(merged)

    const everySearchFailed = searched_dbs.length === 0 && errors.length > 0
    return {
        success: !everySearchFailed,
        entries: finalEntries,
        count: finalEntries.length,
        searched_dbs,
        degraded,
        ...(errors.length > 0 ? { errors } : {}),
        ...(matchStrategy !== undefined ? { matchStrategy } : {}),
        ...(suggestions.length > 0 ? { suggestions } : {}),
        ...(everySearchFailed
            ? {
                  error: 'Every team database query failed',
                  code: 'DATABASE_ERROR',
                  category: 'database',
                  suggestion: 'Verify team database paths and SQLite connectivity.',
                  recoverable: true,
              }
            : {}),
    }
}

export function getCrossTeamTools(context: ToolContext): ToolDefinition[] {


    return [
        {
            name: 'cross_team_search',
            title: 'Cross-Team Search',
            description: 'Search across multiple configured team databases simultaneously. Returns results with team_db labels.',
            group: 'search',
            capabilities: { requiresTeamScope: true },
            inputSchema: CrossTeamSearchSchemaMcp,
            outputSchema: CrossTeamSearchOutputSchema,
            handler: async (args: unknown) => {
                try {
                    enforceAccessBoundary(
                        'cross_team_search',
                        'tool',
                        { requiresTeamScope: true },
                        context.config?.runtime?.auditLogger
                    )
                    const parsed = CrossTeamSearchSchema.parse(args ?? {})
                    return await handleCrossTeamSearch(parsed, context)
                } catch (error) {
                    if (error instanceof PermissionError) throw error
                    return formatHandlerError(error)
                }
            },
            annotations: READ_ONLY,
        },
    ]
}
