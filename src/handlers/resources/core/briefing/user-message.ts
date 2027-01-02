/**
 * Briefing — User Message Formatter
 *
 * Formats the briefing as a markdown table layout:
 * - Table rows for dense groups (GitHub, Tracking, Journal, Assurance, Config,
 *   Insights, Graph, Git History) — compresses data points using
 *   `<br>` and `·` separators for human readability.
 */

import {
    assembleBriefingTable,
    buildFlagsAlert,
    buildGitHistoryLines,
    buildGithubParts,
    buildGraphLines,
    buildJournalParts,
    buildTrackingParts,
    formatCiDisplay,
    type BriefingUserMessageOptions,
} from './user-message-sections.js'
import { buildConfigLines, buildInsightsLines } from './user-message-config-insights.js'
import { formatBriefingAssuranceLine } from './audit-section.js'

export type { BriefingUserMessageOptions }

/**
 * Format a transient one-line vector maintenance notice (rendered only while `formatVersionStale`
 * is true and no rebuild is already running; omitted permanently once upgraded to v2).
 */
function buildVectorUpgradeNoticeAlert(opts: BriefingUserMessageOptions): string {
    const notice = opts.vectorUpgradeNotice
    if (notice === undefined) return ''
    const scopeLabel =
        notice.scope === 'both'
            ? 'personal + team'
            : notice.scope === 'team'
              ? 'team'
              : 'personal'
    const cliActions: string[] = []
    if (notice.scope === 'personal' || notice.scope === 'both') {
        cliActions.push('`memory-journal-mcp admin rebuild-index --all-workspaces`')
    }
    if (notice.scope === 'team' || notice.scope === 'both') {
        cliActions.push('`memory-journal-mcp admin rebuild-index --team --all-workspaces`')
    }
    const cliText = cliActions.join(' and ')
    if (opts.isReadonly === true) {
        return `ℹ️ **Vector Maintenance:** Legacy v1 embeddings detected (${scopeLabel}, ${String(notice.itemCount)} vectors). Run ${cliText} to upgrade to v2 chunk-pooled recall.\n\n`
    }
    const mcpActions: string[] = []
    if (
        (notice.scope === 'personal' || notice.scope === 'both') &&
        notice.personalToolHint !== undefined &&
        notice.personalToolHint !== ''
    ) {
        mcpActions.push(`\`${notice.personalToolHint}({ workspace_id: '*', background: true })\``)
    }
    if (
        (notice.scope === 'team' || notice.scope === 'both') &&
        notice.teamToolHint !== undefined &&
        notice.teamToolHint !== ''
    ) {
        mcpActions.push(`\`${notice.teamToolHint}({ workspace_id: '*', background: true })\``)
    }
    const actionText =
        mcpActions.length > 0 ? `${mcpActions.join(' + ')} or ${cliText}` : cliText
    return `ℹ️ **Vector Maintenance:** Legacy v1 embeddings detected (${scopeLabel}, ${String(notice.itemCount)} vectors). Run ${actionText} to upgrade to v2 chunk-pooled recall.\n\n`
}

/**
 * Build the user-facing markdown output for the briefing.
 */
export function formatUserMessage(opts: BriefingUserMessageOptions): string {
    const ciDisplay = formatCiDisplay(opts)
    const table = assembleBriefingTable({
        githubParts: buildGithubParts(opts, ciDisplay),
        trackingParts: buildTrackingParts(opts.github),
        journalParts: buildJournalParts(opts),
        assuranceLine: formatBriefingAssuranceLine(opts.auditAssurance),
        configLines: buildConfigLines(opts),
        insightsLines: buildInsightsLines(opts),
        graphLines: buildGraphLines(opts.graphSummary, {
            ...(opts.graphPivots !== undefined ? { graphPivots: opts.graphPivots } : {}),
            ...(opts.toolNaming !== undefined ? { toolNaming: opts.toolNaming } : {}),
            ...(opts.toolHints?.expand !== undefined
                ? { expandToolHint: opts.toolHints.expand }
                : {}),
            ...(opts.workspaceId !== undefined ? { workspaceId: opts.workspaceId } : {}),
            ...(opts.analyticsInsights?.relationshipDensity !== undefined
                ? { relationshipDensity: opts.analyticsInsights.relationshipDensity }
                : {}),
        }),
        gitHistoryLines: buildGitHistoryLines(opts),
    })
    const footer = `\n\n> **Directive:** Context ingested. Await explicit user instruction before execution.`
    return `${buildFlagsAlert(opts)}${buildVectorUpgradeNoticeAlert(opts)}${table}${footer}`
}
