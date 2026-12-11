/**
 * Briefing summary & team-mirror candidate formatting helpers.
 */

import { sliceUntrustedInline } from '../../shared.js'
import type { JournalEntry } from '../../../../types/index.js'
import type { MirrorCandidate } from '../../../../utils/team-mirror.js'
import { clipPreview, extractPreview } from './preview-helpers.js'

const SUMMARY_PREVIEW_LENGTH = 120

export interface BriefingEntryItem {
    id: number
    timestamp: string
    type: string
    preview: string
    rawDedupText?: string | undefined
}

export function collectMirrorCandidates(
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

export function formatSummaryEntries(summaryEntries: JournalEntry[]): BriefingEntryItem[] {
    return summaryEntries.map((entry: JournalEntry) => {
        // [INTENT] First meaningful line: an H1 title, else the first Accomplished bullet (never a bare session-summary heading).
        const rawDedupText = extractPreview(entry.content, 240, { firstLineOnly: true })
        const titleLine = clipPreview(rawDedupText, SUMMARY_PREVIEW_LENGTH)
        return {
            id: entry.id,
            timestamp: entry.timestamp,
            type: entry.entryType,
            preview: sliceUntrustedInline(titleLine, SUMMARY_PREVIEW_LENGTH + 1),
            rawDedupText,
        }
    })
}
