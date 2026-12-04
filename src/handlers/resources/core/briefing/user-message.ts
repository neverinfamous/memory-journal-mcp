/**
 * Briefing — User Message Formatter
 *
 * Formats the briefing as a hybrid markdown layout:
 * - Table rows for dense groups (GitHub, Journal, System) — compresses
 *   data points using `<br>` and `·` separators for human readability.
 * - Flat lines for metrics/analytics — emoji-heavy content reads better
 *   as standalone lines.
 */

import {
    assembleBriefingTable,
    buildConfigLines,
    buildFlagsAlert,
    buildGitHistoryLines,
    buildGithubParts,
    buildGraphLines,
    buildInsightsLines,
    buildJournalParts,
    buildTrackingParts,
    formatCiDisplay,
    type BriefingUserMessageOptions,
} from './user-message-sections.js'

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
    if (opts.isReadonly === true) {
        return `ℹ️ **Vector Maintenance:** Legacy v1 embeddings detected (${scopeLabel}, ${String(notice.itemCount)} vectors). Run \`memory-journal-mcp admin rebuild-index --all-workspaces\`${notice.scope === 'team' ? ' (with `--team`)' : ''} to upgrade to v2 chunk-pooled recall.\n\n`
    }
    const isCodemode = opts.toolNaming === 'codemode'
    const mcpAction =
        notice.scope === 'team'
            ? isCodemode
                ? "`mj.team.teamRebuildVectorIndex({ workspace_id: '*', background: true })`"
                : "`team_rebuild_vector_index({ workspace_id: '*', background: true })`"
            : isCodemode
              ? "`mj.admin.rebuildVectorIndex({ workspace_id: '*', background: true })`"
              : "`rebuild_vector_index({ workspace_id: '*', background: true })`"
    const cliAction =
        notice.scope === 'team'
            ? '`memory-journal-mcp admin rebuild-index --team --all-workspaces`'
            : '`memory-journal-mcp admin rebuild-index --all-workspaces`'
    return `ℹ️ **Vector Maintenance:** Legacy v1 embeddings detected (${scopeLabel}, ${String(notice.itemCount)} vectors). Run ${mcpAction} or ${cliAction} to upgrade to v2 chunk-pooled recall.\n\n`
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
