/**
 * Briefing — Context Section Builders
 *
 * Builds the journal context section for the briefing resource
 * and re-exports `buildTeamContext` and `buildGraphContext`.
 */

import { sliceUntrustedInline, type BriefingConfig, type ResourceContext } from '../../shared.js'
import type { JournalEntry } from '../../../../types/index.js'
import type { MirrorCandidate } from '../../../../utils/team-mirror.js'
import { extractPreview } from './preview-helpers.js'
import { logger } from '../../../../utils/logger.js'
import {
    collectMirrorCandidates,
    formatSummaryEntries,
    type BriefingEntryItem,
} from './summary-helpers.js'

export type { BriefingEntryItem }

export {
    buildGraphContext,
    buildTeamContext,
    type GraphSummary,
    type TeamContext,
} from './team-and-graph-context.js'

/** Content preview length for briefing latest entries */
const PREVIEW_LENGTH = 120

function toPositiveSafeProject(projectNumber: number | null | undefined): number | undefined {
    return typeof projectNumber === 'number' && Number.isSafeInteger(projectNumber) && projectNumber > 0
        ? projectNumber
        : undefined
}

/** Unfenced multi-line preview (markers stripped, session-summary headings skipped, home paths redacted). */
export function cleanPreview(content: string | undefined | null, length: number): string {
    return extractPreview(content, length)
}

export interface JournalContext {
    totalEntries: number
    latestEntries: BriefingEntryItem[]
    latestSessionSummary?: BriefingEntryItem | undefined
    sessionSummaries?: BriefingEntryItem[] | undefined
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
    const scopedProject = toPositiveSafeProject(projectNumber)
    // [INTENT] `session-summary`-tagged rows unconditionally bypass `briefingImportanceThreshold`,
    // so fetching more than `summaryCap` wastes SQLite I/O; only the retrospective fallback needs extra candidates.
    const summaryEntries = extractEntries(
        context.db.searchEntries('', {
            limit: summaryCap,
            ...(scopedProject !== undefined ? { projectNumber: scopedProject } : {}),
            tags: ['session-summary'],
            workspaceId: targetWs,
            sortBy: 'timestamp',
            skipImportanceAttachment: true,
        })
    )

    const retroFetchLimit =
        threshold <= 0 ? Math.max(summaryCap, 5) : Math.max(20, summaryCap * 5)
    const rawRetroEntries =
        summaryEntries.length === 0
            ? extractEntries(
                  context.db.searchEntries('', {
                      limit: retroFetchLimit,
                      ...(scopedProject !== undefined ? { projectNumber: scopedProject } : {}),
                      entryType: 'retrospective',
                      workspaceId: targetWs,
                      sortBy: 'timestamp',
                      ...(threshold <= 0 ? { skipImportanceAttachment: true } : {}),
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

function resolveBriefingTargetWorkspace(
    activeWorkspaceId: string | undefined,
    defaultWorkspaceId: string | undefined
): string {
    const active = activeWorkspaceId?.trim()
    if (active !== undefined && active !== '') return active
    const configured = defaultWorkspaceId?.trim()
    if (configured !== undefined && configured !== '') return configured
    return 'default'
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
            workspaceId: resolveBriefingTargetWorkspace(activeWorkspaceId, config.defaultWorkspaceId),
            mirrorCandidates: [],
        }
    }
}

function maintenanceTagSetKey(tags: readonly string[] | undefined): string | undefined {
    if (tags === undefined || tags.length === 0) return undefined
    const normalized = new Set<string>()
    for (const tag of tags) {
        if (typeof tag !== 'string') continue
        const clean = tag.trim().toLowerCase()
        if (clean.length > 0) normalized.add(clean)
    }
    if (normalized.size === 0) return undefined
    return [...normalized].sort().join('\u0000')
}

function dedupeMaintenanceEntries(entries: readonly JournalEntry[]): JournalEntry[] {
    const out: JournalEntry[] = []
    const seenKeys = new Set<string>()
    for (const e of entries) {
        const tagKey = maintenanceTagSetKey(e.tags)
        if (tagKey !== undefined) {
            if (seenKeys.has(tagKey)) continue
            seenKeys.add(tagKey)
        }
        out.push(e)
    }
    return out
}

export function selectLatestBriefingEntries(
    rawRecentEntries: readonly JournalEntry[],
    summaryIds: ReadonlySet<number>,
    filterImportant: (entries: JournalEntry[]) => JournalEntry[],
    entryCount: number,
    preferNonCommit: boolean,
    deprioritizeSummaries: boolean
): JournalEntry[] {
    if (entryCount <= 0) return []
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
    const corePool = preferNonCommit
        ? nonSummary.filter((e) => !hasEntryTag(e, 'commit-narrative'))
        : nonSummary
    const rawCommits = preferNonCommit
        ? nonSummary.filter((e) => hasEntryTag(e, 'commit-narrative'))
        : []
    const importantCore = filterImportant(corePool)
    const importantExtra = rawExtraSummaries.length > 0 ? filterImportant(rawExtraSummaries) : []
    const importantCommits = rawCommits.length > 0 ? filterImportant(rawCommits) : []
    const importantCoreIds = new Set(importantCore.map((e) => e.id))
    const rawPrimary = corePool.filter(
        (e) => e.entryType !== 'maintenance' && e.entryType !== 'test_entry'
    )
    const rawMaintPool = corePool.filter((e) => e.entryType === 'maintenance')
    const rawTest = corePool.filter((e) => e.entryType === 'test_entry')
    const importantPrimary = rawPrimary.filter((e) => importantCoreIds.has(e.id))
    const importantMaintPool = rawMaintPool.filter((e) => importantCoreIds.has(e.id))
    const importantTest = rawTest.filter((e) => importantCoreIds.has(e.id))
    const coreSubThreshold =
        importantPrimary.length === 0 &&
        importantMaintPool.length === 0 &&
        importantTest.length === 0
    const allSubThreshold =
        coreSubThreshold && importantExtra.length === 0 && importantCommits.length === 0
    // [INVARIANT] `primary` falls back to `rawPrimary` whenever zero `primary` candidates meet the
    // threshold so `maintenance`, `test_entry`, `extraSummaries`, or `commits` never evict decisions/fixes.
    const primary = importantPrimary.length > 0 ? importantPrimary : rawPrimary
    const selectedMaint = coreSubThreshold ? rawMaintPool : importantMaintPool
    const maintenance = preferNonCommit ? dedupeMaintenanceEntries(selectedMaint) : selectedMaint
    const testEntries = coreSubThreshold ? rawTest : importantTest
    const extraSummaries = allSubThreshold ? rawExtraSummaries : importantExtra
    const commits = allSubThreshold ? rawCommits : importantCommits
    return [...primary, ...maintenance, ...testEntries, ...extraSummaries, ...commits].slice(
        0,
        entryCount
    )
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
    // [INTENT] Commit-narrative rows saturate the recency window in busy repos (e.g., 83/100 in
    // a busy sibling repo) and would starve older `project_decision` entries before tiering; when commits are
    // enabled, fetch non-commit rows first and backfill via `fetchCommitNarrativeBackfill` only if
    // post-filter selection still has fewer than `entryCount` entries.
    const scopedProject = toPositiveSafeProject(projectNumber)
    return extractEntries(
        context.db.searchEntries('', {
            limit: recentLimit,
            workspaceId: targetWs,
            ...(scopedProject !== undefined ? { projectNumber: scopedProject } : {}),
            ...(config.commitCount > 0 ? { excludeTags: ['commit-narrative'] } : {}),
            sortBy: 'timestamp',
            ...(importanceThreshold <= 0 ? { skipImportanceAttachment: true } : {}),
        })
    )
}

function fetchCommitNarrativeBackfill(
    context: ResourceContext,
    config: BriefingConfig,
    targetWs: string,
    projectNumber: number | null | undefined,
    importanceThreshold: number,
    existing: readonly JournalEntry[]
): JournalEntry[] {
    const scopedProject = toPositiveSafeProject(projectNumber)
    const backfillLimit =
        importanceThreshold > 0 ? Math.max(config.entryCount * 3, 10) : config.entryCount
    const backfill = extractEntries(
        context.db.searchEntries('', {
            limit: backfillLimit,
            workspaceId: targetWs,
            ...(scopedProject !== undefined ? { projectNumber: scopedProject } : {}),
            tags: ['commit-narrative'],
            sortBy: 'timestamp',
            ...(importanceThreshold <= 0 ? { skipImportanceAttachment: true } : {}),
        })
    )
    if (backfill.length === 0) return [...existing]
    const seenIds = new Set(existing.map((e) => e.id))
    const merged = [...existing]
    for (const entry of backfill) {
        if (!seenIds.has(entry.id)) {
            seenIds.add(entry.id)
            merged.push(entry)
        }
    }
    return merged
}

function selectRecentWithBackfill(
    context: ResourceContext,
    config: BriefingConfig,
    targetWs: string,
    projectNumber: number | null | undefined,
    importanceThreshold: number,
    summaryIds: ReadonlySet<number>,
    filterImportant: (entries: JournalEntry[]) => JournalEntry[]
): { rawRecentEntries: JournalEntry[]; dedupedRecent: JournalEntry[] } {
    let rawRecentEntries = fetchRawRecentBriefingEntries(
        context,
        config,
        targetWs,
        projectNumber,
        importanceThreshold
    )
    const preferNonCommit = config.commitCount > 0
    const deprioritizeSummaries = (config.summaryCount ?? 1) > 0
    let dedupedRecent = selectLatestBriefingEntries(
        rawRecentEntries,
        summaryIds,
        filterImportant,
        config.entryCount,
        preferNonCommit,
        deprioritizeSummaries
    )
    if (preferNonCommit && config.entryCount > 0 && dedupedRecent.length < config.entryCount) {
        const withBackfill = fetchCommitNarrativeBackfill(
            context,
            config,
            targetWs,
            projectNumber,
            importanceThreshold,
            rawRecentEntries
        )
        if (withBackfill.length > rawRecentEntries.length) {
            rawRecentEntries = withBackfill
            dedupedRecent = selectLatestBriefingEntries(
                rawRecentEntries,
                summaryIds,
                filterImportant,
                config.entryCount,
                true,
                deprioritizeSummaries
            )
        }
    }
    return { rawRecentEntries, dedupedRecent }
}

export function buildJournalContext(
    context: ResourceContext,
    config: BriefingConfig,
    projectNumber?: number | null,
    activeWorkspaceId?: string
): JournalContext {
    const targetWs = resolveBriefingTargetWorkspace(activeWorkspaceId, config.defaultWorkspaceId)
    const scopedProject = toPositiveSafeProject(projectNumber)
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
    const summaryIds = new Set(finalSummaryEntries.map((e: JournalEntry) => e.id))
    const { rawRecentEntries, dedupedRecent } = selectRecentWithBackfill(
        context,
        config,
        targetWs,
        projectNumber,
        importanceThreshold,
        summaryIds,
        filterImportant
    )

    const latestEntries = dedupedRecent.map((e: JournalEntry) => ({
        id: e.id,
        timestamp: e.timestamp,
        type: e.entryType,
        preview: sliceUntrustedInline(cleanPreview(e.content, PREVIEW_LENGTH), PREVIEW_LENGTH + 1),
        rawDedupText: extractPreview(e.content, 240, { firstLineOnly: true }),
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
