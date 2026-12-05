/**
 * Briefing — Context Section Builders
 *
 * Builds the journal, team, rules-file, and skills-directory
 * context sections for the briefing resource.
 */

import { sliceUntrustedInline, type BriefingConfig, type ResourceContext } from '../../shared.js'
import type { JournalEntry } from '../../../../types/index.js'
import type { MirrorCandidate } from '../../../../utils/team-mirror.js'
import { extractPreview } from './preview-helpers.js'
import { logger } from '../../../../utils/logger.js'

export {
    buildGraphContext,
    buildTeamContext,
    type GraphSummary,
    type TeamContext,
} from './team-and-graph-context.js'

// ============================================================================
// Journal Context
// ============================================================================

/** Content preview length for briefing entry summaries */
const PREVIEW_LENGTH = 120

/** Unfenced multi-line preview (markers stripped, CMS-04 headings skipped, home paths redacted). */
export function cleanPreview(content: string | undefined | null, length: number): string {
    return extractPreview(content, length)
}

export interface JournalContext {
    totalEntries: number
    latestEntries: { id: number; timestamp: string; type: string; preview: string }[]
    latestSessionSummary?: { id: number; timestamp: string; type: string; preview: string } | undefined
    sessionSummaries?: { id: number; timestamp: string; type: string; preview: string }[] | undefined
    lastModified: string
    workspaceId?: string | undefined
    projectScoped?: boolean | undefined
    mirrorCandidates?: MirrorCandidate[] | undefined
}

export function extractEntries(result: JournalEntry[] | { entries: JournalEntry[] }): JournalEntry[] {
    if (Array.isArray(result)) return result
    return 'entries' in result ? result.entries : []
}



function hasEntryTag(entry: JournalEntry, targetLower: string): boolean {
    return Array.isArray(entry.tags) && entry.tags.some((tag) => tag.toLowerCase() === targetLower)
}

function fetchBriefingSummaries(
    context: ResourceContext,
    config: BriefingConfig,
    targetWs: string,
    projectNumber: number | null | undefined,
    filterImportant: (entries: JournalEntry[]) => JournalEntry[]
): JournalEntry[] {
    const summaryCap = config.summaryCount ?? 1
    if (summaryCap <= 0) return []
    const threshold = config.briefingImportanceThreshold ?? 0.3
    // [INTENT] `session-summary`-tagged rows unconditionally bypass `briefingImportanceThreshold`,
    // so fetching more than `summaryCap` wastes SQLite I/O; only the retrospective fallback needs extra candidates.
    const summaryEntries = extractEntries(
        context.db.searchEntries('', {
            limit: summaryCap,
            ...(typeof projectNumber === 'number' ? { projectNumber } : {}),
            tags: ['session-summary'],
            workspaceId: targetWs,
            sortBy: 'timestamp',
        })
    )

    const retroFetchLimit =
        threshold <= 0 ? Math.max(summaryCap, 5) : Math.max(20, summaryCap * 5)
    const rawRetroEntries =
        summaryEntries.length === 0
            ? extractEntries(
                  context.db.searchEntries('', {
                      limit: retroFetchLimit,
                      ...(typeof projectNumber === 'number' ? { projectNumber } : {}),
                      entryType: 'retrospective',
                      workspaceId: targetWs,
                      sortBy: 'timestamp',
                  })
              )
            : []

    let retroEntries = filterImportant(rawRetroEntries)
    if (retroEntries.length === 0 && rawRetroEntries.length > 0) {
        retroEntries = rawRetroEntries
    }

    return (summaryEntries.length > 0 ? summaryEntries : retroEntries).slice(
        0,
        config.summaryCount ?? 1
    )
}

function createImportanceFilter(
    context: ResourceContext,
    targetWs: string,
    threshold: number
): (entries: JournalEntry[]) => JournalEntry[] {
    if (threshold <= 0) {
        return (entries: JournalEntry[]): JournalEntry[] => entries
    }
    const importanceScoreCache = new Map<number, number>()
    return (entries: JournalEntry[]): JournalEntry[] => {
        if (entries.length === 0) return []
        const missingIds: number[] = []
        for (const e of entries) {
            if (e.importanceScore === undefined && !importanceScoreCache.has(e.id)) {
                missingIds.push(e.id)
            }
        }
        if (missingIds.length > 0) {
            if (typeof context.db.getImportanceScoresByIds === 'function') {
                const scoreMap = context.db.getImportanceScoresByIds(missingIds, targetWs)
                for (const id of missingIds) {
                    importanceScoreCache.set(id, scoreMap.get(id)?.score ?? 0)
                }
            } else if (typeof context.db.getEntriesByIdsWithImportance === 'function') {
                const hydratedMap = context.db.getEntriesByIdsWithImportance(missingIds, targetWs)
                for (const id of missingIds) {
                    importanceScoreCache.set(id, hydratedMap.get(id)?.importance.score ?? 0)
                }
            }
        }
        return entries.filter((e) => {
            const score =
                e.importanceScore ??
                importanceScoreCache.get(e.id) ??
                context.db.calculateImportance(e.id, targetWs)?.score ??
                0
            return score >= threshold
        })
    }
}

function collectMirrorCandidates(
    includeTeam: boolean,
    finalSummaryEntries: readonly JournalEntry[],
    rawRecentEntries: readonly JournalEntry[]
): MirrorCandidate[] {
    if (!includeTeam) return []
    const seenMirrorIds = new Set<number>()
    const mirrorCandidates: MirrorCandidate[] = []
    for (const e of [...finalSummaryEntries, ...rawRecentEntries]) {
        if (seenMirrorIds.has(e.id)) continue
        seenMirrorIds.add(e.id)
        mirrorCandidates.push({
            id: e.id,
            content: e.content,
            timestamp: e.timestamp,
            ...(e.workspaceId !== undefined ? { workspaceId: e.workspaceId } : {}),
        })
    }
    return mirrorCandidates
}

function formatSummaryEntries(
    summaryEntries: JournalEntry[]
): { id: number; timestamp: string; type: string; preview: string }[] {
    return summaryEntries.map((entry: JournalEntry) => {
        // [INTENT] First meaningful line: an H1 title, else the first Accomplished bullet (never a bare CMS-04 heading).
        const titleLine = extractPreview(entry.content, PREVIEW_LENGTH, { firstLineOnly: true })
        return {
            id: entry.id,
            timestamp: entry.timestamp,
            type: entry.entryType,
            preview: sliceUntrustedInline(titleLine, PREVIEW_LENGTH + 1),
        }
    })
}

/**
 * [BOUNDARY] SQLite failures degrade the Journal row instead of failing the whole briefing.
 */
export function safeBuildJournalContext(
    context: ResourceContext,
    config: BriefingConfig,
    projectNumber?: number | null,
    activeWorkspaceId?: string
): JournalContext {
    try {
        return buildJournalContext(context, config, projectNumber, activeWorkspaceId)
    } catch (error) {
        logger.warning('Briefing journal context failed (degraded)', {
            module: 'BRIEFING',
            operation: 'journal-context',
            error: error instanceof Error ? error.message : String(error),
        })
        return {
            totalEntries: 0,
            latestEntries: [],
            lastModified: new Date().toISOString(),
            workspaceId: activeWorkspaceId || config.defaultWorkspaceId || 'default',
            mirrorCandidates: [],
        }
    }
}

function selectLatestBriefingEntries(
    rawRecentEntries: readonly JournalEntry[],
    summaryIds: ReadonlySet<number>,
    filterImportant: (entries: JournalEntry[]) => JournalEntry[],
    entryCount: number,
    preferNonCommit: boolean,
    deprioritizeSummaries: boolean
): JournalEntry[] {
    // [INVARIANT] Strip displayed `summaryIds` and older `session-summary` rows BEFORE importance
    // filtering so summaries never crowd out `Latest:` or mask the empty-candidates fallback, while
    // still applying `filterImportant` to overflow `session-summary` entries unless all candidates
    // fall below the threshold.
    const remaining = rawRecentEntries.filter((e) => !summaryIds.has(e.id))
    const nonSummary = deprioritizeSummaries
        ? remaining.filter((e) => !hasEntryTag(e, 'session-summary'))
        : remaining
    const rawExtraSummaries = deprioritizeSummaries
        ? remaining.filter((e) => hasEntryTag(e, 'session-summary'))
        : []
    const importantNonSummary = filterImportant(nonSummary)
    const importantExtra = rawExtraSummaries.length > 0 ? filterImportant(rawExtraSummaries) : []
    const allSubThreshold = importantNonSummary.length === 0 && importantExtra.length === 0
    const candidates = allSubThreshold ? nonSummary : importantNonSummary
    const extraSummaries = allSubThreshold ? rawExtraSummaries : importantExtra
    if (!preferNonCommit) {
        return [...candidates, ...extraSummaries].slice(0, entryCount)
    }
    const primary: JournalEntry[] = []
    const maintenance: JournalEntry[] = []
    const commits: JournalEntry[] = []
    for (const e of candidates) {
        if (hasEntryTag(e, 'commit-narrative')) {
            commits.push(e)
        } else if (e.entryType === 'maintenance') {
            maintenance.push(e)
        } else {
            primary.push(e)
        }
    }
    return [...primary, ...maintenance, ...extraSummaries, ...commits].slice(0, entryCount)
}

function fetchRawRecentBriefingEntries(
    context: ResourceContext,
    config: BriefingConfig,
    targetWs: string,
    projectNumber: number | null | undefined,
    importanceThreshold: number
): JournalEntry[] {
    if (config.entryCount <= 0) return []
    const mirrorFloor = config.includeTeam ? config.entryCount * 3 : 0
    const recentLimit =
        importanceThreshold > 0
            ? Math.max(100, config.entryCount * 10, mirrorFloor)
            : Math.max(config.entryCount + (config.summaryCount ?? 1), mirrorFloor, 10)
    return extractEntries(
        context.db.searchEntries('', {
            limit: recentLimit,
            workspaceId: targetWs,
            ...(typeof projectNumber === 'number' ? { projectNumber } : {}),
            sortBy: 'timestamp',
        })
    )
}

export function buildJournalContext(
    context: ResourceContext,
    config: BriefingConfig,
    projectNumber?: number | null,
    activeWorkspaceId?: string
): JournalContext {
    const targetWs = activeWorkspaceId || config.defaultWorkspaceId || 'default'
    const scopedProject = typeof projectNumber === 'number' ? projectNumber : undefined
    const totalEntries =
        scopedProject !== undefined
            ? context.db.getActiveEntryCount(targetWs, scopedProject)
            : context.db.getActiveEntryCount(targetWs)
    if (totalEntries <= 0) {
        return {
            totalEntries: 0,
            latestEntries: [],
            latestSessionSummary: undefined,
            sessionSummaries: undefined,
            lastModified: new Date().toISOString(),
            workspaceId: targetWs,
            mirrorCandidates: [],
        }
    }

    const importanceThreshold = config.briefingImportanceThreshold ?? 0.3
    const filterImportant = createImportanceFilter(context, targetWs, importanceThreshold)

    const finalSummaryEntries = fetchBriefingSummaries(
        context,
        config,
        targetWs,
        projectNumber,
        filterImportant
    )
    const sessionSummaries =
        finalSummaryEntries.length > 0 ? formatSummaryEntries(finalSummaryEntries) : undefined
    const rawRecentEntries = fetchRawRecentBriefingEntries(
        context,
        config,
        targetWs,
        projectNumber,
        importanceThreshold
    )

    const summaryIds = new Set(finalSummaryEntries.map((e: JournalEntry) => e.id))
    const dedupedRecent = selectLatestBriefingEntries(
        rawRecentEntries,
        summaryIds,
        filterImportant,
        config.entryCount,
        config.commitCount > 0,
        (config.summaryCount ?? 1) > 0
    )

    const latestEntries = dedupedRecent.map((e: JournalEntry) => ({
        id: e.id,
        timestamp: e.timestamp,
        type: e.entryType,
        preview: sliceUntrustedInline(cleanPreview(e.content, PREVIEW_LENGTH), PREVIEW_LENGTH + 1),
    }))

    return {
        totalEntries,
        latestEntries,
        latestSessionSummary: sessionSummaries?.[0],
        sessionSummaries,
        lastModified:
            dedupedRecent[0]?.timestamp ??
            rawRecentEntries[0]?.timestamp ??
            finalSummaryEntries[0]?.timestamp ??
            new Date().toISOString(),
        workspaceId: targetWs,
        ...(scopedProject !== undefined ? { projectScoped: true } : {}),
        mirrorCandidates: collectMirrorCandidates(
            config.includeTeam,
            finalSummaryEntries,
            rawRecentEntries
        ),
    }
}
