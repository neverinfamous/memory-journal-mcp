/**
 * Briefing — Graph row rendering.
 *
 * Legacy mode (pivots disabled): totals, causal counts, all-time hubs (now with previews).
 * Pivot mode: totals + density + 14-day unlinked rate, recency-scoped active threads
 * (falling back to all-time hubs), causal counts, and one-hop expansion pointers.
 */

import type { GraphSummary } from './context-section.js'
import {
    isRecentUnlinkedAlert,
    type BriefingGraphPivots,
    type BriefingToolNaming,
} from './graph-pivots-section.js'
import {
    escapeCell,
    fenceUntrustedList,
    sanitizeDisplayIdentifier,
    sliceUntrustedInline,
} from '../../fencing-helpers.js'
import { isForbiddenProjectKey } from '../../../../utils/write-scope.js'

const CONFLICT_ANCHOR_MAX_CHARS = 80

export interface GraphLineOptions {
    graphPivots?: BriefingGraphPivots
    toolNaming?: BriefingToolNaming
    /** Pre-resolved expansion hint (overrides `toolNaming` for mixed presets like `starter`). */
    expandToolHint?: string
    workspaceId?: string
    relationshipDensity?: number
}

function causalText(graphSummary: GraphSummary): string {
    return (
        Object.entries(graphSummary.causalMetrics)
            .filter(([_, count]) => count > 0)
            .map(([type, count]) => `${type}: ${String(count)}`)
            .join(', ') || 'none'
    )
}

function hubsText(graphSummary: GraphSummary): string {
    return fenceUntrustedList(
        graphSummary.topHubs.map((h) => `#${String(h.id)}${h.preview ? ` ${h.preview}` : ''}`.trim())
    )
}

function expandHint(opts: GraphLineOptions): string {
    if (opts.expandToolHint !== undefined) {
        return opts.expandToolHint === '' ? '' : `\`${opts.expandToolHint}\``
    }
    return opts.toolNaming === 'codemode'
        ? '`mj.relationships.visualizeRelationships({ entry_id, depth: 2 })`'
        : '`visualize_relationships`'
}

function formatDecisionConflictsText(
    conflicts: NonNullable<NonNullable<GraphLineOptions['graphPivots']>['decisionConflicts']>
): string {
    return conflicts
        .map((c) => {
            const fencedPath = escapeCell(
                sliceUntrustedInline(c.anchorPath, CONFLICT_ANCHOR_MAX_CHARS, '…')
            )
            const extra = c.sharedAnchorCount > 1 ? ` +${String(c.sharedAnchorCount - 1)}` : ''
            return `#${String(c.newerEntryId)} ↔ #${String(c.olderEntryId)} (${fencedPath}${extra})`
        })
        .join(', ')
}

function buildCausalAndSignalLine(
    graphSummary: GraphSummary,
    pivots: BriefingGraphPivots
): string {
    const causalParts = [`Causal: ${escapeCell(causalText(graphSummary))}`]
    if (pivots.openBlockers && pivots.openBlockers.length > 0) {
        const blockerText = pivots.openBlockers
            .map((b) => `#${String(b.blockedId)} ← #${String(b.blockerId)}`)
            .join(', ')
        causalParts.push(`Blocked: ${blockerText}`)
    }
    if (pivots.decisionConflicts && pivots.decisionConflicts.length > 0) {
        causalParts.push(`Decision conflicts: ${formatDecisionConflictsText(pivots.decisionConflicts)}`)
    }
    if (pivots.staleAnchors && pivots.staleAnchors.totalStaleEntries > 0) {
        const ids = pivots.staleAnchors.entryIds.map((id) => `#${String(id)}`).join(', ')
        const idSuffix = ids.length > 0 ? ` (${ids})` : ''
        causalParts.push(`Stale anchors: ${String(pivots.staleAnchors.totalStaleEntries)}${idSuffix}`)
    }
    return causalParts.join(' · ')
}

export function buildGraphLines(
    graphSummary: GraphSummary | undefined,
    opts: GraphLineOptions = {}
): string[] {
    const pivots = opts.graphPivots
    const hasPivotSignal =
        pivots !== undefined &&
        (pivots.unlinkedEntries > 0 ||
            (pivots.staleAnchors?.totalStaleEntries ?? 0) > 0 ||
            (pivots.openBlockers?.length ?? 0) > 0 ||
            (pivots.decisionConflicts?.length ?? 0) > 0)
    if (!graphSummary || (graphSummary.totalRelationships === 0 && !hasPivotSignal)) {
        return []
    }
    const orphanAlert =
        pivots === undefined && graphSummary.orphanRatio !== undefined && graphSummary.orphanRatio > 0.2
            ? '🔴 '
            : ''
    const resolvedExpand = expandHint(opts)

    if (pivots === undefined) {
        const useSuffix = resolvedExpand !== '' ? ` (use ${resolvedExpand})` : ''
        let graphText = `${orphanAlert}${String(graphSummary.totalRelationships)} relationships<br>Causal: ${escapeCell(causalText(graphSummary))}${useSuffix}`
        if (graphSummary.topHubs.length > 0) {
            graphText += `<br>Context Hubs: ${escapeCell(hubsText(graphSummary))}`
        }
        return [graphText]
    }

    const headParts = [`${String(graphSummary.totalRelationships)} relationships`]
    if (opts.relationshipDensity !== undefined) {
        headParts.push(`🔗 density ${escapeCell(String(opts.relationshipDensity))}`)
    }
    if (pivots.recentEntries > 0) {
        // [INVARIANT] Same threshold as the Journal Health alert (≥5 samples, >30% unlinked).
        const warn = isRecentUnlinkedAlert(pivots) ? ' ⚠️' : ''
        headParts.push(
            `Unlinked (${String(pivots.windowDays)}d): ${String(pivots.unlinkedEntries)}/${String(pivots.recentEntries)}${warn}`
        )
    }
    const lines = [headParts.join(' · ')]

    if (pivots.activeThreads.length > 0) {
        // [INTENT] `(+N)` marks recent-window links distinctly from all-time `↔N` entry degrees.
        const threads = fenceUntrustedList(
            pivots.activeThreads.map((t) => `#${String(t.id)} (${t.type}) ${t.preview} (+${String(t.links)})`)
        )
        lines.push(`Active threads (${String(pivots.windowDays)}d): ${escapeCell(threads)}`)
    } else if (graphSummary.topHubs.length > 0) {
        lines.push(`Hubs (all-time): ${escapeCell(hubsText(graphSummary))}`)
    }

    lines.push(buildCausalAndSignalLine(graphSummary, pivots))
    const rawWs = opts.workspaceId?.trim()
    const neighborhoodUri =
        rawWs !== undefined && rawWs !== '' && rawWs !== '*' && !isForbiddenProjectKey(rawWs)
            ? `\`memory://graph/${sanitizeDisplayIdentifier(rawWs)}\``
            : '`memory://graph`'
    lines.push(
        resolvedExpand !== ''
            ? `Expand: ${resolvedExpand} · Neighborhood: ${neighborhoodUri}`
            : `Neighborhood: ${neighborhoodUri}`
    )
    return [lines.join('<br>')]
}
