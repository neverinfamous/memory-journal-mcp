/**
 * Team Export Tools - 1 tool
 *
 * Tools: team_export_entries
 */

import type { z } from 'zod'
import type { JournalEntry, ToolDefinition, ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { sendProgress } from '../../../utils/progress-utils.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { DATE_MIN_SENTINEL, DATE_MAX_SENTINEL } from '../schemas.js'
import {
    TEAM_DB_ERROR_RESPONSE,
    batchFetchAuthors,
    missingTeamProjectNumberError,
    resolveTeamProjectNumber,
} from './helpers.js'
import {
    TeamExportEntriesSchema,
    TeamExportEntriesSchemaMcp,
    TeamExportOutputSchema,
} from './schemas.js'
import { READ_ONLY } from '../../../utils/annotations.js'

type TeamExportEntriesInput = z.infer<typeof TeamExportEntriesSchema>
type TeamDbInstance = NonNullable<ToolContext['teamDb']>

interface TeamExportableEntry {
    id: number
    timestamp: string
    entryType: string
    content: string
    author: string | null
    tags?: string[]
    workspaceId?: string
}

function capTeamExportEntries<
    T extends {
        content: string
        author?: string | null
        tags?: readonly string[]
        autoContext?: string | null
    },
>(entries: T[]): { boundedEntries: T[]; truncated: boolean } {
    const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024
    let currentBytes = 0
    const boundedEntries: T[] = []
    let truncated = false

    for (const entry of entries) {
        let entrySize = Buffer.byteLength(entry.content, 'utf8') + 500
        if (typeof entry.author === 'string') entrySize += Buffer.byteLength(entry.author, 'utf8')
        if (typeof entry.autoContext === 'string') {
            entrySize += Buffer.byteLength(entry.autoContext, 'utf8')
        }
        if (Array.isArray(entry.tags)) {
            for (const tag of entry.tags) {
                if (typeof tag === 'string') entrySize += Buffer.byteLength(tag, 'utf8') + 4
            }
        }
        if (currentBytes + entrySize > MAX_PAYLOAD_BYTES) {
            truncated = true
            break
        }
        currentBytes += entrySize
        boundedEntries.push(entry)
    }

    return { boundedEntries, truncated }
}

function formatTeamExportMarkdown(enriched: TeamExportableEntry[], wsId: string): string {
    const lines: string[] = ['# Team Journal Export', '']
    // [INTENT] Partition wildcard exports so entries from different workspaces never interleave.
    const groups = new Map<string, TeamExportableEntry[]>()
    for (const entry of enriched) {
        const key = entry.workspaceId ?? wsId
        const bucket = groups.get(key) ?? []
        bucket.push(entry)
        groups.set(key, bucket)
    }
    const partitioned = groups.size > 1 || wsId.trim() === '*'
    for (const [groupWs, groupEntries] of groups) {
        if (partitioned) {
            lines.push(`# Workspace: ${groupWs}`, '')
        }
        for (const entry of groupEntries) {
            lines.push(`## Entry #${String(entry.id)}`)
            lines.push(`**Date:** ${entry.timestamp}`)
            lines.push(`**Type:** ${entry.entryType}`)
            if (entry.author) {
                lines.push(`**Author:** ${entry.author}`)
            }
            if (entry.tags !== undefined && entry.tags.length > 0) {
                lines.push(`**Tags:** ${entry.tags.join(', ')}`)
            }
            lines.push('', entry.content, '', '---', '')
        }
    }
    return lines.join('\n')
}

function fetchTeamExportEntries(
    teamDb: TeamDbInstance,
    input: TeamExportEntriesInput,
    wsId: string,
    alignedProject: number
): JournalEntry[] {
    const { start_date, end_date, entry_type, tags, limit } = input
    // When entry_type or tags filters are active, both are passed directly to searchByDateRange
    // (fetchLimit over-fetches defensively and line 139 re-checks entry_type in memory).
    const hasTypeFilter = Boolean(entry_type)
    const hasTagFilter = tags !== undefined && tags.length > 0
    const fetchLimit =
        hasTypeFilter || hasTagFilter ? Math.min(Math.max(limit * 5, 500), 5000) : limit
    const projectFilter = { projectNumber: alignedProject }

    let entries: JournalEntry[]
    if (start_date !== undefined || end_date !== undefined) {
        entries = teamDb.searchByDateRange(
            start_date ?? DATE_MIN_SENTINEL,
            end_date ?? DATE_MAX_SENTINEL,
            { entryType: entry_type, tags, limit: fetchLimit, workspaceId: wsId, ...projectFilter }
        ).entries
    } else if (hasTypeFilter || hasTagFilter) {
        entries = teamDb.searchByDateRange(DATE_MIN_SENTINEL, DATE_MAX_SENTINEL, {
            entryType: entry_type,
            tags,
            limit: fetchLimit,
            workspaceId: wsId,
            ...projectFilter,
        }).entries
    } else {
        entries = teamDb.getRecentEntries(
            fetchLimit,
            undefined,
            undefined,
            undefined,
            undefined,
            wsId,
            alignedProject
        ).entries
    }

    if (hasTypeFilter && entry_type !== undefined) {
        entries = entries.filter((e) => e.entryType === entry_type)
    }
    return entries.length > limit ? entries.slice(0, limit) : entries
}

async function executeTeamExportEntries(
    context: ToolContext,
    teamDb: TeamDbInstance,
    params: unknown
): Promise<Record<string, unknown>> {
    const input = TeamExportEntriesSchema.parse(params ?? {})
    const { format, start_date, end_date, project_number, workspace_id } = input
    const { progress } = context

    const wsId = resolveWorkspaceId(workspace_id, project_number, context.config)
    const alignedProject =
        resolveTeamProjectNumber(context, wsId, project_number, workspace_id) ?? undefined
    if (alignedProject === undefined) {
        return missingTeamProjectNumberError(
            'Missing project_number. Cross-tenant exports without project_number are not allowed.'
        )
    }
    if (start_date !== undefined && end_date !== undefined && start_date > end_date) {
        throw new ValidationError('start_date cannot be after end_date')
    }

    await sendProgress(progress, 0, 2, 'Fetching team entries...')

    const rawEntries = fetchTeamExportEntries(teamDb, input, wsId, alignedProject)
    const { boundedEntries, truncated } = capTeamExportEntries(rawEntries)

    await sendProgress(progress, 1, 2, 'Formatting export data...')
    const authorMap = batchFetchAuthors(
        teamDb,
        boundedEntries.map((e) => e.id)
    )
    const enriched = boundedEntries.map((e) => ({
        ...e,
        author: authorMap.get(e.id) ?? null,
    }))
    const data =
        format === 'markdown' ? formatTeamExportMarkdown(enriched, wsId) : JSON.stringify(enriched)

    await sendProgress(progress, 2, 2, 'Export complete')
    return { success: true, format, data, count: enriched.length, truncated }
}

export function getTeamExportTools(context: ToolContext): ToolDefinition[] {
    const { teamDb } = context

    return [
        {
            name: 'team_export_entries',
            title: 'Export Team Entries',
            description:
                'Export team entries in JSON or Markdown format with optional date range, type, and tag filters. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamExportEntriesSchemaMcp,
            outputSchema: TeamExportOutputSchema,
            annotations: READ_ONLY,
            handler: async (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return await executeTeamExportEntries(context, teamDb, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
