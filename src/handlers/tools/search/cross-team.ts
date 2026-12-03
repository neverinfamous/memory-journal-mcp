/**
 * Search Group — Cross-Team Discovery
 *
 * Implements the cross_team_search tool which queries multiple configured
 * team databases in parallel for organization-wide discovery.
 */

import { z } from 'zod'
import { healSearchPayload } from '../schemas/hallucination-healer.js'
import {
    ENTRY_TYPES,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    EntryOutputSchema,
    MAX_QUERY_LIMIT,
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { DatabaseAdapterFactory } from '../../../database/adapter-factory.js'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { ToolContext, ToolDefinition } from '../../../types/index.js'
import { ConfigurationError, PermissionError, ValidationError } from '../../../types/errors.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { enforceTeamRbac, getCallerIdentity } from '../team/rbac.js'
import { resolveTeamProjectNumber } from '../team/helpers.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { sanitizeAuthor, sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry } from '../../../utils/write-scope.js'
import { mergeMultipleSources, type EntryWithSource } from './helpers.js'
import { logger } from '../../../utils/logger.js'

// ============================================================================
// Schemas
// ============================================================================

export const CrossTeamSearchSchema = z.preprocess(
    healSearchPayload,
    z.object({
        query: z.string().min(1).max(250).refine((v) => v.trim().length > 0, {
            message: 'query cannot be empty or whitespace.',
        }),
        team_dbs: z.array(z.string().max(100)).max(50).optional().describe(
            'Specific team DB labels to search. Omit to search all configured DBs.'
        ),
        tags: z.array(z.string().max(100)).max(100).optional(),
        exclude_tags: z.array(z.string().max(100)).max(100).optional(),
        project_number: StrictProjectNumberSchema,
        workspace_id: StrictWorkspaceIdSchema.optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        entry_type: z.enum(ENTRY_TYPES).optional(),
        start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(20),
        sort_by: z.enum(['timestamp', 'importance']).optional().default('timestamp').describe(
            'Sort results by timestamp (default) or importance score'
        ),
        include_archived: z.boolean().optional().default(false),
        fuzzy_match: z.boolean().optional().default(false),
    }).strict()
)

export const CrossTeamSearchSchemaMcp = z.preprocess(
    healSearchPayload,
    z.object({
        query: z.string().optional().describe('The search query string (use `query`, not `q`)'),
        team_dbs: z.array(z.string()).optional().describe(
            'Specific team DB labels to search. Omit to search all configured DBs.'
        ),
        tags: z.array(z.string()).optional().describe(
            'Filter results by tags (matches entries with any of the listed tags)'
        ),
        exclude_tags: z.array(z.string()).optional().describe(
            'Exclude entries having any of these tags'
        ),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
        workspace_id: z.string().optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        entry_type: z.string().optional().describe('Filter results by entry type'),
        start_date: z.string().optional().describe('Filter results on or after this date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('Filter results on or before this date (YYYY-MM-DD)'),
        limit: relaxedNumber().optional().default(20).describe(
            `Maximum entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 20)`
        ),
        sort_by: z.string().optional().default('timestamp').describe(
            'Sort results by timestamp (default) or importance score'
        ),
        include_archived: z.boolean().optional().default(false).describe(
            'Include archived entries in results (default: false)'
        ),
        fuzzy_match: z.boolean().optional().default(false).describe(
            'If true and no exact FTS5 results found, returns typo-tolerant suggestions'
        ),
    }).strict()
)

export const CrossTeamSearchOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entries: z
            .array(
                EntryOutputSchema.extend({
                    team_db: z.string(),
                    author: z.string().nullable().optional(),
                })
            )
            .optional(),
        count: z.number().optional(),
        searched_dbs: z.array(z.string()).optional(),
        degraded: z.boolean().optional(),
        matchStrategy: z.enum(['fts', 'trigram', 'fts_relaxed', 'like']).optional(),
        suggestions: z.array(z.string()).optional(),
        errors: z
            .array(
                z.object({
                    team_db: z.string(),
                    error: z.string(),
                })
            )
            .optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

// ============================================================================
// State
// ============================================================================

// Module-level cache for lazily initialized team DB adapters, keyed by label and verified by resolved path.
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
    const promise = (async () => {
        const adapter = await DatabaseAdapterFactory.create(dbPath)
        try {
            await adapter.initialize()
            adapter.applyTeamSchema()
            adapterCache.set(label, { path: dbPath, adapter })
            return adapter
        } catch (err) {
            try {
                adapter.close()
            } catch (closeErr: unknown) {
                logger.debug('Cross-team adapter close after init failure failed', {
                    module: 'CrossTeamSearch',
                    label,
                    error: closeErr instanceof Error ? closeErr.message : String(closeErr),
                })
            }
            throw err
        } finally {
            initPromises.delete(inflightKey)
        }
    })()
    initPromises.set(inflightKey, promise)
    return promise
}

export function closeCrossTeamAdapters(): void {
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

// ============================================================================
// Handler
// ============================================================================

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
            if (authFailure === undefined && result.reason instanceof Error && result.reason.name === 'AuthorizationError') {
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
            team_db: entry.team_db || '',
            source: entry.source,
            ...(author !== undefined ? { author } : {}),
        }
    })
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
    const activeRegistry = activeProjectRegistry(config?.projectRegistry)
    const hasActiveRegistry =
        activeRegistry !== undefined && Object.keys(activeRegistry).length > 0
    const resolvedProj = resolveTeamProjectNumber(
        context,
        wsId,
        args.project_number,
        args.workspace_id
    )
    const alignedProject = typeof resolvedProj === 'number' ? resolvedProj : undefined
    if ((wsId === '*' || hasActiveRegistry) && alignedProject === undefined) {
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
    const finalEntries = formatCrossTeamEntries(mergeMultipleSources(sources, args.limit, args.sort_by))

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
        ...(everySearchFailed ? { error: 'Every team database query failed', code: 'DATABASE_ERROR' } : {}),
    }
}

// ============================================================================
// Tool Definition
// ============================================================================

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
            annotations: {
                openWorldHint: false,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
            },
        },
    ]
}
