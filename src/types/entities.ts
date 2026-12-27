/**
 * Memory Journal MCP Server - Database Entity Types
 */

import { createNullProtoRecord } from '../utils/type-guards.js'

/**
 * Entry types for journal entries
 */
export const ENTRY_TYPES = [
    'personal_reflection',
    'project_decision',
    'technical_achievement',
    'bug_fix',
    'feature_implementation',
    'code_review',
    'meeting_notes',
    'learning',
    'research',
    'planning',
    'retrospective',
    'standup',
    'technical_note',
    'development_note',
    'enhancement',
    'milestone',
    'system_integration_test',
    'test_entry',
    'plan_draft',
    'adversarial_review',
    'plan_refinement',
    'plan_finalized',
    'copilot_validation',
    'maintenance',
    'other',
] as const

export type EntryType = typeof ENTRY_TYPES[number]

/**
 * Significance types for important entries
 */
export const SIGNIFICANCE_TYPES = [
    'milestone',
    'breakthrough',
    'decision',
    'architecture',
    'lesson_learned',
    'blocker_resolved',
    'release',
    'security',
] as const

export type SignificanceType = typeof SIGNIFICANCE_TYPES[number] | null

/**
 * Relationship types between entries
 *
 * Standard types:
 * - evolves_from: Entry builds upon previous work
 * - references: Entry mentions or links to another
 * - implements: Entry implements a spec/design
 * - clarifies: Entry explains or clarifies another
 * - response_to: Entry responds to a question/issue
 *
 * Causal types (for decision tracing):
 * - blocked_by: Entry was blocked by another (e.g., blocker → resolution)
 * - resolved: Entry resolved/fixed an issue from another
 * - caused: Entry caused or led to another outcome
 */
export const RELATIONSHIP_TYPES = [
    'evolves_from',
    'references',
    'implements',
    'clarifies',
    'response_to',
    'blocked_by',
    'resolved',
    'caused',
] as const

export type RelationshipType = typeof RELATIONSHIP_TYPES[number]

/**
 * Journal entry entity
 */
export interface JournalEntry {
    id: number
    entryType: EntryType
    content: string
    timestamp: string
    isPersonal: boolean
    significanceType: SignificanceType
    autoContext: string | null
    deletedAt: string | null
    isArchived: boolean
    tags: string[]
    // GitHub integration fields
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
    // Analytics & search
    importanceScore?: number
    trustScore?: number
    impactScore?: number
    validationStatus?: 'passed' | 'failed' | 'none'
    // Concurrency versioning
    version: number
    workspaceId?: string
    sessionId?: string | null
}

/**
 * Anchor status representing the validity of an external reference
 */
export type AnchorStatus = 'pending' | 'valid' | 'stale' | 'invalidated' | 'unresolvable'

/**
 * Anchor entity representing a referenced file or dependency
 */
export interface Anchor {
    id?: number
    entryId: number
    anchorPath: string
    anchorType: string
    status: AnchorStatus
    lastCheckedAt?: string
    /** ISO review baseline stamped when the anchor is marked `valid`; `null`/absent means never reviewed. */
    reviewedAt?: string | null
}

/**
 * Entry revision entity for history tracking
 */
export interface EntryRevision {
    id: number
    entryId: number
    revisionNumber: number
    contentSnapshot: string
    changedAt: string
    changedBy: string | null
}

/**
 * Tag entity
 */
export interface Tag {
    id: number
    name: string
    usageCount: number
}

/**
 * Relationship entity
 */
export interface Relationship {
    id: number
    fromEntryId: number
    toEntryId: number
    relationshipType: RelationshipType
    description: string | null
    createdAt: string
    /** Present and true when `linkEntries` matched an existing `(from, to, type)` edge idempotently. */
    duplicate?: boolean | undefined
}

/**
 * Embedding entity for vector search
 */
export interface Embedding {
    entryId: number
    embedding: Float32Array
    modelName: string
}

/**
 * Importance scoring breakdown showing weighted component contributions
 */
export interface ImportanceBreakdown {
    /** Significance type and impact contribution (weight: 0.30) */
    significance: number
    /** Directional, peer-trust-weighted relationship authority contribution (weight: 0.35) */
    relationships: number
    /** Directional, peer-trust-weighted causal authority contribution (weight: 0.20) */
    causal: number
    /** Recency decay contribution (weight: 0.15) */
    recency: number
    /** Trust and anchor validity contribution (weight modifier) */
    trustModifier?: number | undefined
    /** Recall feedback multiplier contribution rounded to 2 decimals in [0.85, 1.15] (1.0 neutral) */
    feedbackModifier?: number | undefined
    /** Supersession discount multiplier in [0.50, 1.00] (1.0 neutral) */
    supersessionModifier?: number | undefined
}

/**
 * Per-entry recall feedback state hydrated on `get_entry_by_id` and returned by `record_search_feedback`
 */
export interface EntryFeedbackDetail {
    entryId?: number | undefined
    usefulCount: number
    notUsefulCount: number
    netScore: number
    multiplier: number
    lastQueryId?: string | null | undefined
    lastFeedbackAt?: string | undefined
}

/**
 * Workspace/project/date-scoped recall feedback aggregate attached to `get_statistics`
 */
export interface FeedbackSummary {
    ratedEntries: number
    totalUseful: number
    totalNotUseful: number
    netPositiveEntries: number
    netNegativeEntries: number
}

/**
 * Input payload for `IDatabaseAdapter.recordEntryFeedback`
 */
export interface RecordEntryFeedbackInput {
    entryIds: readonly number[]
    useful?: boolean | undefined
    reset?: boolean | undefined
    workspaceId: string
    projectNumber?: number | undefined
    queryId?: string | undefined
}

/**
 * Result payload returned by `IDatabaseAdapter.recordEntryFeedback`
 */
export interface RecordEntryFeedbackResult {
    action: 'recorded' | 'reset'
    recordedCount: number
    resetCount: number
    entries: EntryFeedbackDetail[]
}

/**
 * Importance calculation result with total score and component breakdown
 */
export interface ImportanceResult {
    /** Total importance score (0.0-2.07) */
    score: number
    /** Weighted component contributions */
    breakdown: ImportanceBreakdown
    /** Optional hydrated recall feedback row (null when unrated) */
    feedback?: EntryFeedbackDetail | null | undefined
}

/**
 * Input for creating a new entry
 */
export interface CreateEntryInput {
    content: string
    entryType?: EntryType | undefined
    tags?: string[] | undefined
    isPersonal?: boolean | undefined
    significanceType?: SignificanceType | undefined
    autoContext?: string | undefined
    isArchived?: boolean | undefined
    timestamp?: string | undefined
    projectNumber?: number | undefined
    projectOwner?: string | undefined
    issueNumber?: number | undefined
    issueUrl?: string | undefined
    prNumber?: number | undefined
    prUrl?: string | undefined
    prStatus?: 'draft' | 'open' | 'merged' | 'closed' | undefined
    workflowRunId?: number | undefined
    workflowName?: string | undefined
    workflowStatus?: 'queued' | 'in_progress' | 'completed' | undefined
    author?: string | undefined
    workspaceId?: string | undefined
    trustScore?: number | undefined
    impactScore?: number | undefined
    validationStatus?: 'passed' | 'failed' | 'none' | undefined
    anchors?: { anchorPath: string; anchorType: string }[] | undefined
    sessionId?: string | undefined
    /**
     * Team mirrors only: personal entry ID this team row was shared from (migration 020).
     * Ignored by databases without the `origin_personal_id` column.
     */
    originPersonalId?: number | undefined
}

/** Input for creating a team entry (typed alias extending `CreateEntryInput` for team handlers). */
export interface CreateTeamEntryInput extends CreateEntryInput {
    author?: string | undefined
    workspaceId?: string | undefined
}

/** Maximum character length for a tag name */
export const MAX_TAG_LENGTH = 100

/** Control characters and Unicode line/paragraph separators disallowed in tag names */
export const TAG_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

/**
 * Common hallucinated tags -> canonical tags
 */
export const TAG_ALIASES: Record<string, string> = createNullProtoRecord<string>({
    'session_summary': 'session-summary',
    'team_session_summary': 'session-summary',
    'team-session-summary': 'session-summary',
    'team session summary': 'session-summary',
    'commit_narrative': 'commit-narrative',
    'bug_fix': 'bug-fix',
    'feature_implementation': 'feature',
})
