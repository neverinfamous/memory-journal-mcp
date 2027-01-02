import type {
    JournalEntry,
    EntryType,
    ImportanceResult,
    EntryFeedbackDetail,
    RecordEntryFeedbackInput,
    RecordEntryFeedbackResult,
    EntryRevision,
    AnchorStatus,
    Anchor,
    ToolHandlerConfig,
} from '../../../types/index.js'
import type { CreateEntryInput } from '../../core/interfaces.js'
import type { NativeConnectionManager } from '../native-connection.js'
import type { TagsManager } from '../tags.js'

import type { EntriesSharedContext } from './shared.js'
import {
    createEntry,
    getEntryById,
    hasActiveEntry,
    getActiveEntryIds,
    getEntriesByIds,
    getEntryByIdIncludeDeleted,
    getEntriesByIdsIncludeDeleted,
    getActiveEntryCount,
    updateEntry,
    deleteEntry,
    createEntries,
    updateEntries,
    deleteEntries,
    getEntryHistory,
    restoreEntry,
    getDeletedEntries,
} from './crud.js'
import {
    getRecentEntries as getRecentEntriesQuery,
    getEntriesPage,
    getEntriesAfter,
    searchEntries,
    getSearchFacets,
    searchByDateRange,
    getEntriesByProject,
    getEntriesByIssue,
    getEntriesByPR,
    getEntriesByWorkflowRun,
    getEntriesBySession,
    getLatestEntryPerProject,
    type SortBy,
} from './search/index.js'
export { levenshteinDistance, buildVocabulary, findFuzzyMatches, expandFuzzyQuery } from './fuzzy-matcher.js'
import { calculateImportance, getEntriesByIdsWithImportance, getImportanceScoresByIds } from './importance.js'
import { getEntryFeedback, recordEntryFeedback } from './feedback.js'
import { getGraphSummaryStats, getStatistics, type GraphSummaryStats } from './statistics.js'
import {
    updateAnchorStatus,
    getAnchorsByEntryId,
    getAnchorsByEntryIds,
    getRecentAnchoredEntries,
} from './anchors.js'

export class EntriesManager {
    private sharedContext: EntriesSharedContext

    constructor(ctx: NativeConnectionManager, tagsMgr: TagsManager, config?: ToolHandlerConfig) {
        this.sharedContext = {
            ctx,
            tagsMgr,
            config,
            get db() {
                return ctx.getNativeDb()
            },
        }
    }

    createEntry(input: CreateEntryInput): JournalEntry {
        return createEntry(this.sharedContext, input)
    }

    getEntryById(id: number, workspaceId?: string): JournalEntry | null {
        return getEntryById(this.sharedContext, id, workspaceId)
    }

    hasActiveEntry(id: number): boolean {
        return hasActiveEntry(this.sharedContext, id)
    }

    getActiveEntryIds(ids: readonly number[]): Set<number> {
        return getActiveEntryIds(this.sharedContext, ids)
    }

    getEntriesByIds(ids: number[], workspaceId?: string): Map<number, JournalEntry> {
        return getEntriesByIds(this.sharedContext, ids, workspaceId)
    }

    getEntriesByIdsWithImportance(
        ids: number[],
        workspaceId?: string
    ): Map<number, { entry: JournalEntry; importance: ImportanceResult }> {
        return getEntriesByIdsWithImportance(this.sharedContext, ids, workspaceId)
    }

    getImportanceScoresByIds(
        entryIds: number[],
        workspaceId?: string
    ): Map<number, ImportanceResult> {
        return getImportanceScoresByIds(this.sharedContext, entryIds, workspaceId)
    }

    getEntryByIdIncludeDeleted(id: number, workspaceId?: string): JournalEntry | null {
        return getEntryByIdIncludeDeleted(this.sharedContext, id, workspaceId)
    }

    getEntriesByIdsIncludeDeleted(ids: number[], workspaceId?: string): Map<number, JournalEntry> {
        return getEntriesByIdsIncludeDeleted(this.sharedContext, ids, workspaceId)
    }

    getActiveEntryCount(workspaceId?: string, projectNumber?: number): number {
        return getActiveEntryCount(this.sharedContext, workspaceId, projectNumber)
    }

    updateEntry(
        id: number,
        input: {
            content?: string
            entryType?: EntryType
            tags?: string[]
            isPersonal?: boolean
            significanceType?: string | null
            autoContext?: string | null
            projectNumber?: number | null
            projectOwner?: string | null
            issueNumber?: number | null
            issueUrl?: string | null
            prNumber?: number | null
            prUrl?: string | null
            prStatus?: string | null
            workflowRunId?: number | null
            workflowName?: string | null
            workflowStatus?: string | null
            isArchived?: boolean
            expectedVersion?: number
            workspaceId?: string
            anchors?: { anchorPath: string; anchorType: string; status?: string | undefined }[]
            trustScore?: number
            impactScore?: number
            validationStatus?: 'passed' | 'failed' | 'none'
            sessionId?: string | null
            targetWorkspaceId?: string
        }
    ): JournalEntry | null {
        return updateEntry(this.sharedContext, id, input)
    }

    deleteEntry(id: number, permanent = false, workspaceId?: string): boolean {
        return deleteEntry(this.sharedContext, id, permanent, workspaceId)
    }

    createEntries(inputs: CreateEntryInput[]): { created: JournalEntry[]; errors: { index: number; error: Error }[] } {
        return createEntries(this.sharedContext, inputs)
    }

    updateEntries(
        updates: {
            id: number
            content?: string
            entryType?: EntryType
            tags?: string[]
            isPersonal?: boolean
            significanceType?: string | null
            autoContext?: string | null
            projectNumber?: number | null
            projectOwner?: string | null
            issueNumber?: number | null
            issueUrl?: string | null
            prNumber?: number | null
            prUrl?: string | null
            prStatus?: string | null
            workflowRunId?: number | null
            workflowName?: string | null
            workflowStatus?: string | null
            isArchived?: boolean
            expectedVersion?: number
            workspaceId?: string
            anchors?: { anchorPath: string; anchorType: string; status?: string | undefined }[]
            trustScore?: number
            impactScore?: number
            validationStatus?: 'passed' | 'failed' | 'none'
            sessionId?: string | null
            targetWorkspaceId?: string
        }[]
    ): { updated: JournalEntry[]; notFound: number[]; errors: { id: number; error: Error }[] } {
        return updateEntries(this.sharedContext, updates)
    }

    deleteEntries(ids: number[], permanent = false, workspaceId?: string): { deleted: number[]; notFound: number[]; errors: { id: number; error: Error }[] } {
        return deleteEntries(this.sharedContext, ids, permanent, workspaceId)
    }

    getRecentEntries(
        limit = 10,
        isPersonal?: boolean,
        sortBy?: SortBy,
        cursor?: string,
        includeArchived?: boolean,
        workspaceId?: string,
        projectNumber?: number,
        offset?: number,
        excludeTags?: string[]
    ): { entries: JournalEntry[]; nextCursor?: string | undefined } {
        if (isPersonal !== undefined) {
            return searchEntries(this.sharedContext, '', {
                limit,
                isPersonal,
                sortBy,
                cursor,
                includeArchived,
                workspaceId,
                projectNumber,
                offset,
                excludeTags,
            })
        }
        // [INVARIANT] Coerce `sortBy === 'blended'` (requires FTS rank) to `'importance'` when `isPersonal === undefined`.
        const recentSortBy: SortBy = sortBy === 'blended' ? 'importance' : (sortBy ?? 'timestamp')
        return getRecentEntriesQuery(
            this.sharedContext,
            limit,
            recentSortBy,
            cursor,
            includeArchived,
            workspaceId,
            projectNumber,
            offset,
            excludeTags
        )
    }

    getEntriesPage(
        offset: number,
        limit: number,
        order: 'asc' | 'desc' = 'desc',
        workspaceId = 'default',
        projectNumber?: number
    ): { entries: JournalEntry[]; nextCursor?: string } {
        return getEntriesPage(this.sharedContext, offset, limit, order, workspaceId, projectNumber)
    }

    getEntriesAfter(
        limit: number,
        order: 'asc' | 'desc' = 'desc',
        workspaceId = 'default',
        projectNumber?: number,
        cursor?: { timestamp: string; id: number }
    ): JournalEntry[] {
        return getEntriesAfter(this.sharedContext, limit, order, workspaceId, projectNumber, cursor)
    }

    searchEntries(
        queryStr: string,
        options?: {
            limit?: number
            isPersonal?: boolean
            projectNumber?: number
            issueNumber?: number
            prNumber?: number
            prStatus?: string
            workflowRunId?: number
            tags?: string[]
            excludeTags?: string[]
            entryType?: EntryType
            startDate?: string
            endDate?: string
            sortBy?: SortBy
            cursor?: string
            includeArchived?: boolean
            includeHighlights?: boolean
            fuzzy_match?: boolean
            auto_correct?: boolean
            exactMatch?: boolean
            anchorPath?: string
            excludeInvalidatedAnchors?: boolean
            minTrustScore?: number
            validationStatus?: 'passed' | 'none' | 'failed'
            sessionId?: string
            skipImportanceAttachment?: boolean
            skipLikeFallback?: boolean
            workspaceId?: string
            offset?: number
        }
    ): {
        entries: JournalEntry[]
        nextCursor?: string | undefined
        degraded?: boolean | undefined
        matchStrategy?: 'fts' | 'trigram' | 'fts_relaxed' | 'like' | undefined
        highlights?: { id: number; snippet: string }[] | undefined
        suggestions?: string[] | undefined
        correctedQuery?: string | undefined
    } {
        return searchEntries(this.sharedContext, queryStr, options)
    }

    getSearchFacets(
        queryStr: string,
        options?: {
            isPersonal?: boolean
            projectNumber?: number
            issueNumber?: number
            prNumber?: number
            prStatus?: string
            workflowRunId?: number
            tags?: string[]
            excludeTags?: string[]
            entryType?: EntryType
            startDate?: string
            endDate?: string
            includeArchived?: boolean
            exactMatch?: boolean
            anchorPath?: string
            excludeInvalidatedAnchors?: boolean
            minTrustScore?: number
            validationStatus?: 'passed' | 'none' | 'failed'
            sessionId?: string
            workspaceId?: string
        }
    ): { tags: { name: string; count: number }[]; entryTypes: { name: string; count: number }[]; degraded?: boolean } {
        return getSearchFacets(this.sharedContext, queryStr, options)
    }

    searchByDateRange(
        startDate: string,
        endDate: string,
        options?: {
            entryType?: EntryType
            tags?: string[]
            excludeTags?: string[]
            isPersonal?: boolean
            projectNumber?: number
            issueNumber?: number
            prNumber?: number
            workflowRunId?: number
            limit?: number
            sortBy?: SortBy
            cursor?: string
            includeArchived?: boolean
            workspaceId?: string
        }
    ): { entries: JournalEntry[]; nextCursor?: string; degraded?: boolean } {
        return searchByDateRange(this.sharedContext, startDate, endDate, options)
    }

    calculateImportance(entryId: number, workspaceId?: string): ImportanceResult | null {
        return calculateImportance(this.sharedContext, entryId, workspaceId)
    }

    getGraphSummaryStats(workspaceId?: string, precomputedActiveCount?: number): GraphSummaryStats {
        return getGraphSummaryStats(this.sharedContext, workspaceId, precomputedActiveCount)
    }

    getStatistics(
        groupBy: 'day' | 'week' | 'month' | 'year' = 'week',
        startDate?: string,
        endDate?: string,
        projectBreakdown?: boolean,
        workspaceId?: string,
        projectNumber?: number
    ): Record<string, unknown> {
        return getStatistics(
            this.sharedContext,
            groupBy,
            startDate,
            endDate,
            projectBreakdown,
            workspaceId,
            projectNumber
        )
    }

    getEntryHistory(id: number, workspaceId?: string): EntryRevision[] {
        return getEntryHistory(this.sharedContext, id, workspaceId)
    }

    restoreEntry(id: number, workspaceId?: string): boolean {
        return restoreEntry(this.sharedContext, id, workspaceId)
    }

    getDeletedEntries(options?: { limit?: number; offset?: number; workspaceId?: string; projectNumber?: number }): { entries: JournalEntry[]; count: number } {
        return getDeletedEntries(this.sharedContext, options)
    }

    updateAnchorStatus(
        id: number,
        status: AnchorStatus,
        workspaceId?: string,
        projectNumber?: number
    ): boolean {
        return updateAnchorStatus(this.sharedContext, id, status, workspaceId, projectNumber)
    }

    getAnchorsByEntryId(entryId: number, workspaceId?: string): Anchor[] {
        return getAnchorsByEntryId(this.sharedContext, entryId, workspaceId)
    }

    getAnchorsByEntryIds(entryIds: number[], workspaceId?: string): Map<number, Anchor[]> {
        return getAnchorsByEntryIds(this.sharedContext, entryIds, workspaceId)
    }

    getRecentAnchoredEntries(
        limit: number,
        workspaceId?: string,
        projectNumber?: number,
        sessionId?: string,
        statusFilter?: 'pending' | 'stale' | 'all'
    ): { id: number; timestamp: string }[] {
        return getRecentAnchoredEntries(
            this.sharedContext,
            limit,
            workspaceId,
            projectNumber,
            sessionId,
            statusFilter
        )
    }

    getEntriesByProject(projectNumber: number, limit = 50, workspaceId?: string): JournalEntry[] {
        return getEntriesByProject(this.sharedContext, projectNumber, limit, workspaceId)
    }

    getEntriesByIssue(issueNumber: number, limit = 50, workspaceId?: string): JournalEntry[] {
        return getEntriesByIssue(this.sharedContext, issueNumber, limit, workspaceId)
    }

    getEntriesByPR(prNumber: number, limit = 50, workspaceId?: string): JournalEntry[] {
        return getEntriesByPR(this.sharedContext, prNumber, limit, workspaceId)
    }

    getEntriesByWorkflowRun(workflowRunId: number, limit = 50, workspaceId?: string): JournalEntry[] {
        return getEntriesByWorkflowRun(this.sharedContext, workflowRunId, limit, workspaceId)
    }

    getEntriesBySession(sessionId: string, limit = 50, workspaceId?: string): JournalEntry[] {
        return getEntriesBySession(this.sharedContext, sessionId, limit, workspaceId)
    }

    getLatestEntryPerProject(): Map<string, { id: number; timestamp: string; entryType: string }> {
        return getLatestEntryPerProject(this.sharedContext)
    }

    recordEntryFeedback(input: RecordEntryFeedbackInput): RecordEntryFeedbackResult {
        return recordEntryFeedback(this.sharedContext, input)
    }

    getEntryFeedback(entryId: number, workspaceId?: string): EntryFeedbackDetail | null {
        return getEntryFeedback(this.sharedContext, entryId, workspaceId)
    }
}
