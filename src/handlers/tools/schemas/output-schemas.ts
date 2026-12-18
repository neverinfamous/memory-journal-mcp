/**
 * Cross-Group Output Schemas for Tool Handlers
 */

import { z } from 'zod'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { MAX_CONTENT_LENGTH } from './constants-and-primitives.js'

export const BatchResultOutputSchema = z
    .object({
        success: z.boolean().optional(),
        count: z.number().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

/**
 * Schema for a journal entry in output responses.
 * Uses camelCase to match actual database output format.
 */
export const EntryOutputSchema = z
    .object({
        id: z.number(),
        content: z.string().max(MAX_CONTENT_LENGTH),
        entryType: z.string(),
        isPersonal: z.boolean(),
        timestamp: z.string(),
        tags: z.array(z.string()).optional(),
        significanceType: z.string().nullable().optional(),
        autoContext: z
            .string()
            .nullable()
            .optional()
            .describe('@deprecated Use author and flagMetadata instead'),
        author: z.string().nullable().optional(),
        flagMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
        deletedAt: z.string().nullable().optional(),
        isArchived: z.boolean().optional(),
        projectNumber: z.number().nullable().optional(),
        projectName: z
            .string()
            .optional()
            .describe('Injected repository or project name resolved from projectRegistry'),
        projectOwner: z.string().nullable().optional(),
        issueNumber: z.number().nullable().optional(),
        issueUrl: z.string().nullable().optional(),
        prNumber: z.number().nullable().optional(),
        prUrl: z.string().nullable().optional(),
        prStatus: z.string().nullable().optional(),
        workflowRunId: z.number().nullable().optional(),
        workflowName: z.string().nullable().optional(),
        workflowStatus: z.string().nullable().optional(),
        workspaceId: z.string().optional().describe('Workspace isolation identifier'),
        source: z.enum(['personal', 'team']).optional(),
        alsoInTeam: z
            .number()
            .optional()
            .describe(
                'Team entry ID mirroring this personal entry (share_with_team); the team duplicate was collapsed from merged results'
            ),
        originPersonalId: z
            .number()
            .optional()
            .describe('Team entries only: personal entry ID this team row was mirrored from'),
        importanceScore: z
            .number()
            .optional()
            .describe(
                'Importance score (0.0-2.07), attached on FTS searches and when sort_by is importance or blended'
            ),
        trustScore: z.number().optional(),
        impactScore: z.number().optional(),
        validationStatus: z.string().optional(),
        version: z.number().optional(),
        sessionId: z.string().nullable().optional(),
        similarity: z.number().optional(),
        contentLength: z.number().optional(),
        truncated: z.boolean().optional(),
        neighbors: z
            .array(
                z.object({
                    id: z.number(),
                    direction: z.enum(['outgoing', 'incoming']),
                    relationshipType: z.string(),
                    entryType: z.string(),
                    preview: z.string(),
                    timestamp: z.string(),
                    author: z.string().nullable().optional(),
                })
            )
            .optional(),
    })
    .extend(ErrorFieldsMixin.shape)

/**
 * Schema for list of entries with count.
 * Used by get_recent_entries, search_entries, search_by_date_range.
 */
export const EntriesListOutputSchema = z
    .object({
        entries: z.array(EntryOutputSchema).optional(),
        count: z.number().optional(),
        searchMode: z.string().optional(),
        matchStrategy: z.enum(['fts', 'trigram', 'fts_relaxed', 'like']).optional(),
        degraded: z
            .boolean()
            .optional()
            .describe(
                'True if the search degraded to a slower fallback method due to infrastructure failure'
            ),
        next_cursor: z.string().optional().describe('Cursor for the next page of results'),
        highlights: z
            .array(
                z.object({
                    id: z.number(),
                    snippet: z.string(),
                    source: z.enum(['personal', 'team']).optional(),
                })
            )
            .optional()
            .describe('Search highlight snippets when include_highlights is true'),
        facets: z
            .object({
                tags: z.array(z.object({ name: z.string(), count: z.number() })),
                entryTypes: z.array(z.object({ name: z.string(), count: z.number() })),
                degraded: z.boolean().optional(),
            })
            .optional()
            .describe('Distribution counts when include_facets is true'),
        suggestions: z
            .array(z.string())
            .optional()
            .describe('Fuzzy matches when fuzzy_match=true and no exact results were found'),
        correctedQuery: z
            .string()
            .optional()
            .describe('The corrected query when auto_correct=true and a confident match was found'),
        query_id: z
            .string()
            .optional()
            .describe('Stateless 16-hex recall correlation ID for record_search_feedback'),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

/**
 * Schema for a single entry revision (snapshot).
 */
export const EntryRevisionOutputSchema = z
    .object({
        id: z.number(),
        entryId: z.number(),
        revisionNumber: z.number(),
        contentSnapshot: z.string(),
        changedAt: z.string(),
        changedBy: z.string().nullable().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

/**
 * Schema for a relationship between entries.
 */
export const RelationshipOutputSchema = z
    .object({
        id: z.number(),
        fromEntryId: z.number(),
        toEntryId: z.number(),
        relationshipType: z.string(),
        description: z.string().nullable().optional(),
        createdAt: z.string(),
    })
    .extend(ErrorFieldsMixin.shape)

/**
 * Schema for a persisted entry code/file anchor.
 */
export const AnchorOutputSchema = z.object({
    id: z.number().optional(),
    entryId: z.number(),
    anchorPath: z.string(),
    anchorType: z.string(),
    status: z.string(),
    lastCheckedAt: z.string().nullable().optional(),
    reviewedAt: z.string().nullable().optional(),
})

/**
 * Importance score breakdown schema.
 */
export const ImportanceBreakdownSchema = z.object({
    significance: z.number(),
    relationships: z.number(),
    causal: z.number(),
    recency: z.number(),
    trustModifier: z.number().optional(),
    feedbackModifier: z.number().optional(),
    supersessionModifier: z.number().optional(),
})

/**
 * Per-entry recall feedback state hydrated on `get_entry_by_id`.
 */
export const EntryFeedbackDetailOutputSchema = z.object({
    usefulCount: z.number(),
    notUsefulCount: z.number(),
    netScore: z.number(),
    multiplier: z.number(),
    lastQueryId: z.string().nullable().optional(),
    lastFeedbackAt: z.string().optional(),
})

/**
 * Workspace/project/date-scoped recall feedback aggregate attached to `get_statistics`.
 */
export const FeedbackSummaryOutputSchema = z.object({
    ratedEntries: z.number(),
    totalUseful: z.number(),
    totalNotUseful: z.number(),
    netPositiveEntries: z.number(),
    netNegativeEntries: z.number(),
})

/**
 * Tag with usage count.
 */
export const TagOutputSchema = z
    .object({
        name: z.string(),
        count: z.number().nullable(),
    })
    .extend(ErrorFieldsMixin.shape)
