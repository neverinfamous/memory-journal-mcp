/**
 * Briefing Configuration Type & Defaults
 *
 * [INTENT] `shared.ts` re-exports `DEFAULT_BRIEFING_CONFIG` and `type BriefingConfig`
 * so existing `from './shared.js'` imports keep working (`MAX_BRIEFING_COUNT` is imported directly).
 */

import type { ProjectRegistryEntry } from '../../types/index.js'

/**
 * Configuration for the memory://briefing resource.
 * All values have sensible defaults — users opt-in via env vars or CLI flags.
 */
export interface BriefingConfig {
    /** Number of recent commits to include in git history (default: 3) */
    commitCount: number
    /** Number of recent journal entries to include (default: 3) */
    entryCount: number
    /** Number of recent session summaries to display (default: 1) */
    summaryCount?: number | undefined
    /** Include team DB entries in briefing preview (default: false) */
    includeTeam: boolean
    /** Number of open issues to list with titles; 0 = hide (default: 0) */
    issueCount: number
    /** Number of PRs to list with titles; 0 = hide unless prStatusBreakdown is true (default: 0) */
    prCount: number
    /** Show PR status breakdown (open/merged/closed) instead of simple count (default: false) */
    prStatusBreakdown: boolean
    /** Number of milestones to list in briefing; 0 = hide (default: 3) */
    milestoneCount?: number | undefined
    /** Path to the user's rules file (served via memory://rules) */
    rulesFilePath?: string | undefined
    /** Path to the user's skills directory (served via memory://skills) */
    skillsDirPath?: string | undefined
    /** Number of recent workflow runs to list; 0 = hide unless workflowStatusBreakdown is true (default: 0) */
    workflowCount: number
    /** Show workflow run status breakdown (passing/failing/pending) (default: false) */
    workflowStatusBreakdown: boolean
    /** Aggregate Copilot review state across recent PRs in briefing (default: false) */
    copilotReviews: boolean
    /** Workflow summary string for the memory://workflows resource (env: MEMORY_JOURNAL_WORKFLOW_SUMMARY) */
    workflowSummary?: string | undefined
    /** Default GitHub Project number for Kanban resources and issue tools (env: DEFAULT_PROJECT_NUMBER) */
    defaultProjectNumber?: number | undefined
    /** Default workspace ID for isolating journal entries */
    defaultWorkspaceId?: string | undefined
    /** Project registry mapping dynamic repo IDs to local paths and kanban boards */
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined

    /** Allowlisted directory roots for strict filesystem jailing of agent read access */
    allowedIoRoots?: string[] | undefined
    /** Minimum significance score for entries to be included in the briefing (default: 0.3) */
    briefingImportanceThreshold?: number | undefined
    /**
     * Graph & git pivots in the briefing (default: true): per-entry link degree (`↔N` / `⚪`),
     * commit→entry refs (`→#id`), recency-scoped active threads and 14-day unlinked rate.
     * Disable with `--no-briefing-graph`, `BRIEFING_GRAPH=false`, or config `briefingGraph: false`.
     */
    graphPivots?: boolean | undefined
    /**
     * Insights row (default: true): GitHub repo stats/traffic and the analytics digest.
     * `false` hides the row AND skips its GitHub API calls and digest query
     * (`--no-briefing-insights`, `BRIEFING_INSIGHTS=false`, config `briefingInsights: false`).
     */
    insights?: boolean | undefined
    /** Server instruction verbosity level forwarded to `memory://instructions`. */
    instructionLevel?: 'essential' | 'detailed' | 'full' | undefined
}

/** Shared upper bound (0..100) for all numeric briefing count options across CLI, config file, and hot-reload. */
export const MAX_BRIEFING_COUNT = 100

/** Default briefing configuration — preserves pre-existing behavior */
export const DEFAULT_BRIEFING_CONFIG: BriefingConfig = {
    commitCount: 3,
    entryCount: 3,
    summaryCount: 1,
    includeTeam: false,
    issueCount: 0,
    prCount: 0,
    prStatusBreakdown: false,
    milestoneCount: 3,
    workflowCount: 0,
    workflowStatusBreakdown: false,
    copilotReviews: false,
    briefingImportanceThreshold: 0.3,
    graphPivots: true,
    insights: true,
}
