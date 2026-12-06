/**
 * [INTENT] Extracted from `user-message-sections.ts` (file-size headroom): Config and Insights
 * row builders for the briefing user message.
 */

import { escapeCell } from '../../fencing-helpers.js'
import type { BriefingGitHub } from './github-section.js'
import type { BriefingInsights } from './insights-section.js'
import type { BriefingUserMessageOptions } from './user-message-sections.js'

/** Build actionable `**Config**` lines (omitting redundant defaults). */
export function buildConfigLines(opts: BriefingUserMessageOptions): string[] {
    const configLines: string[] = []
    if (opts.isReadonly) configLines.push('mode: readonly')

    const missing: string[] = []
    if (opts.includeTeam === true && opts.teamConfigured === false) {
        missing.push('team: no (TEAM_DB_PATH unset)')
    }
    if (opts.githubConfigured === false && opts.githubFeaturesEnabled !== false) {
        missing.push('github: no (token unset)')
    }
    if (missing.length > 0) configLines.push(missing.join(' · '))

    if (opts.ioRootCount !== undefined && opts.ioRootCount > 0) {
        configLines.push(`IO: ${String(opts.ioRootCount)} root${opts.ioRootCount !== 1 ? 's' : ''}`)
    }
    return configLines
}

/** Build `**Insights**` lines from GitHub stats/traffic and journal analytics digest. */
export function buildInsightsLines(opts: BriefingUserMessageOptions): string[] {
    const insightsLines: string[] = []
    appendRepoInsights(opts.github, insightsLines)
    // [INTENT] With graph pivots on, density moves to the Graph row next to the other graph metrics.
    appendAnalyticsInsights(opts.analyticsInsights, insightsLines, opts.graphPivots === undefined)
    return insightsLines
}

function appendRepoInsights(github: BriefingGitHub | null, insightsLines: string[]): void {
    if (github?.insights) {
        const parts: string[] = []
        if (github.insights.stars !== null) parts.push(`⭐ ${String(github.insights.stars)}`)
        if (github.insights.forks !== null) parts.push(`🍴 ${String(github.insights.forks)}`)
        if (github.insights.clones14d !== undefined) parts.push(`📦 ${String(github.insights.clones14d)}`)
        if (github.insights.views14d !== undefined) parts.push(`👁️ ${String(github.insights.views14d)}`)
        if (parts.length > 0) {
            const trafficNote =
                github.insights.clones14d !== undefined || github.insights.views14d !== undefined
                    ? ' (14d)'
                    : ''
            insightsLines.push(`${parts.join(' · ')}${trafficNote}`)
        }
    }
}

function appendAnalyticsInsights(
    analyticsInsights: BriefingInsights | undefined,
    insightsLines: string[],
    includeDensity = true
): void {
    if (analyticsInsights === undefined) return
    insightsLines.push(`📈 ${escapeCell(analyticsInsights.activityTrend)}`)
    const metricParts: string[] = []
    if (analyticsInsights.significanceSpike !== null)
        metricParts.push(`🔥 ${escapeCell(analyticsInsights.significanceSpike)}`)
    if (includeDensity && analyticsInsights.relationshipDensity !== undefined)
        metricParts.push(`🔗 Density: ${escapeCell(String(analyticsInsights.relationshipDensity))}`)
    if (metricParts.length > 0) insightsLines.push(metricParts.join(' · '))
    if (analyticsInsights.staleProjects.length > 0)
        insightsLines.push(`💤 ${String(analyticsInsights.staleProjects.length)} stale projects`)
}
