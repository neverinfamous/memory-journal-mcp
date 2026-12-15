/**
 * Snippet builders for the optimize-journal prompt (database health stats, unverified entries).
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { logger } from '../../utils/logger.js'
import { markUntrustedContentInline } from '../../utils/security-utils.js'
import { isRecord } from '../../utils/type-guards.js'

const MAX_OPTIMIZER_LOOKBACK = 2000
const MAX_OPTIMIZER_ENTRY_CHARS = 1200
const MAX_OPTIMIZER_SNIPPET_CHARS = 60_000
const OPTIMIZER_SNIPPET_NEWLINE_RE = /[\r\n\u2028\u2029]+/g

function readCountMap(raw: unknown): Record<string, number> | undefined {
    if (!isRecord(raw)) return undefined
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'number') out[k] = v
    }
    return out
}

function formatRelationshipTypes(stats: Record<string, unknown>): string {
    const relSource =
        readCountMap(stats['relationshipBreakdown']) ?? readCountMap(stats['causalMetrics'])
    if (relSource === undefined) return ''
    const ref = relSource['references'] ?? 0
    const imp = relSource['implements'] ?? 0
    const evo = relSource['evolves_from'] ?? 0
    const res = relSource['resolved'] ?? relSource['resolves'] ?? 0
    const blk = relSource['blocked_by'] ?? 0
    const cau = relSource['caused'] ?? 0
    const cla = relSource['clarifies'] ?? 0
    const rsp = relSource['response_to'] ?? 0
    return `\n  - Relationship Types: ${String(ref)} references | ${String(imp)} implements | ${String(evo)} evolves_from | ${String(res)} resolved | ${String(blk)} blocked_by | ${String(cau)} caused | ${String(cla)} clarifies | ${String(rsp)} response_to`
}

function escapeBreakdownCell(text: string): string {
    return text.replace(/[\r\n\u2028\u2029]+/g, ' ').replaceAll('|', '\\|')
}

function formatProjectBreakdown(stats: Record<string, unknown>): string {
    const breakdown = stats['projectBreakdown']
    if (!Array.isArray(breakdown)) return ''
    let text = '\n\n**Project Breakdown:**\n| Project Name | Project # | Entries |\n|---|---|---|\n'
    for (const item of breakdown) {
        if (!isRecord(item)) continue
        const pNum = typeof item['project_number'] === 'number' ? item['project_number'] : 0
        const count = typeof item['entry_count'] === 'number' ? item['entry_count'] : 0
        const rawName =
            typeof item['name'] === 'string' && item['name'] !== ''
                ? item['name']
                : `Project ${String(pNum)}`
        text += `| ${markUntrustedContentInline(escapeBreakdownCell(rawName))} | ${String(pNum)} | ${String(count)} |\n`
    }
    return text
}

function formatTopEntryTypes(stats: Record<string, unknown>): string {
    const entriesByType = readCountMap(stats['entriesByType'])
    if (entriesByType === undefined) return ''
    const types = Object.entries(entriesByType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([k, v]) => `${markUntrustedContentInline(k.replace(/[\r\n\u2028\u2029]+/g, ' '))} (${String(v)})`)
        .join(', ')
    return `\n- Top Entry Types: ${types}`
}

/** Build the "Global Database Health" markdown block, or a placeholder if stats are unavailable. */
export function buildStatsSnippet(
    db: IDatabaseAdapter,
    workspaceId = '*',
    projectNumber?: number
): string {
    let statsSnippet = '_Could not fetch database statistics_'
    try {
        const stats = db.getStatistics(
            'week',
            undefined,
            undefined,
            projectNumber === undefined,
            workspaceId,
            projectNumber
        )
        const totalEntries =
            typeof stats['totalEntries'] === 'number' ? stats['totalEntries'] : 'Unknown'

        let totalRelationships: number | string = 'Unknown'
        let avgPerEntry: number | string = 'Unknown'
        let graphDensity = 'Unknown'
        const rc = stats['relationshipComplexity']
        if (isRecord(rc)) {
            totalRelationships =
                typeof rc['totalRelationships'] === 'number' ? rc['totalRelationships'] : 'Unknown'
            avgPerEntry = typeof rc['avgPerEntry'] === 'number' ? rc['avgPerEntry'] : 'Unknown'
            if (typeof rc['density'] === 'number') {
                graphDensity = (rc['density'] * 100).toFixed(2) + '%'
            }
        }

        let orphanCount: number | string = 'Unknown'
        let orphanDensity = 'Unknown'
        if (workspaceId === '*' && projectNumber !== undefined) {
            orphanCount = 'N/A (filtered by project_number)'
        } else {
            try {
                orphanCount = db.getOrphanCount(workspaceId)
                if (typeof totalEntries === 'number' && totalEntries > 0) {
                    orphanDensity = String(Math.round((orphanCount / totalEntries) * 100)) + '%'
                }
            } catch (orphanErr) {
                logger.debug('Failed to fetch orphan count for health snippet', { error: orphanErr })
            }
        }

        const projectBreakdownText = formatProjectBreakdown(stats)
        const causalMetricsText = formatRelationshipTypes(stats)
        const entryTypesText = formatTopEntryTypes(stats)

        const allTags =
            typeof db.listTags === 'function' ? db.listTags(workspaceId, projectNumber) : []
        const totalTags = allTags.length

        statsSnippet = `**Global Database Health & Relationship Graph Metrics:**
- Total Entries: ${String(totalEntries)}
- Total Unique Tags: ${String(totalTags)}
- Active Relationship Links: ${String(totalRelationships)} (Avg: ${String(avgPerEntry)}/entry | Density: ${graphDensity})${causalMetricsText}${entryTypesText}
- Orphans: ${String(orphanCount)} (${orphanDensity} density)${projectBreakdownText}`
    } catch (err) {
        logger.debug('Could not compute optimizer database health stats', {
            module: 'Optimizer',
            error: err instanceof Error ? err.message : String(err),
        })
    }
    return statsSnippet
}

function isUnverifiedEntry(entry: unknown): entry is Record<string, unknown> {
    if (!isRecord(entry)) return false
    const status = entry['validationStatus']
    const trust = entry['trustScore']
    if (status !== 'passed' && status !== 'failed') return true
    if (typeof trust !== 'number' || !Number.isFinite(trust)) return true
    return status === 'failed' ? trust !== 0 : trust < 0.25 || trust > 1
}

function formatSnippetPrimitive(val: unknown): string {
    if (val === undefined) return 'undefined'
    if (val === null) return 'null'
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
    if (typeof val === 'string') return val.replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' ')
    return 'invalid'
}

function formatUnverifiedEntryBlock(entry: Record<string, unknown>): string {
    const idText = formatSnippetPrimitive(entry['id'])
    const safeType =
        typeof entry['entryType'] === 'string'
            ? entry['entryType'].replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' ')
            : 'unknown'
    const rawTags = Array.isArray(entry['tags']) ? entry['tags'] : []
    const safeTags = rawTags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' '))
        .join(', ')
    const trustText = formatSnippetPrimitive(entry['trustScore'])
    const impactText = formatSnippetPrimitive(entry['impactScore'])
    const valText = formatSnippetPrimitive(entry['validationStatus'])
    const rawContent = typeof entry['content'] === 'string' ? entry['content'] : ''
    const body =
        rawContent.length > MAX_OPTIMIZER_ENTRY_CHARS
            ? `${rawContent.slice(0, MAX_OPTIMIZER_ENTRY_CHARS)}... [truncated]`
            : rawContent
    return `ID: ${idText} | Type: ${safeType} | Tags: ${safeTags}\nTrust: ${trustText} | Impact: ${impactText} | Validation: ${valText}\nContent:\n${body}\n---`
}

/** Build the list of recent entries that are unverified or low-trust. */
export function buildUnverifiedSnippet(
    db: IDatabaseAdapter,
    lookback: number,
    workspaceId = '*',
    projectNumber?: number
): string {
    const safeLookback =
        Number.isSafeInteger(lookback) && lookback > 0
            ? Math.min(lookback, MAX_OPTIMIZER_LOOKBACK)
            : 0
    if (safeLookback === 0) {
        return '_No unverified entries found._'
    }
    let unverifiedSnippet = '_No unverified entries found._'
    try {
        const fetchLimit = Math.min(Math.max(safeLookback * 3, 50), MAX_OPTIMIZER_LOOKBACK)
        const { entries } = db.getRecentEntries(
            fetchLimit,
            undefined,
            'timestamp',
            undefined,
            false,
            workspaceId,
            projectNumber
        )
        const chunks: string[] = []
        let totalChars = 0
        let truncatedByBudget = false
        for (const entry of entries) {
            if (!isUnverifiedEntry(entry)) continue
            const block = formatUnverifiedEntryBlock(entry)
            const sepLen = chunks.length > 0 ? 1 : 0
            const remaining = MAX_OPTIMIZER_SNIPPET_CHARS - totalChars - sepLen
            if (remaining <= 0) {
                truncatedByBudget = true
                break
            }
            if (block.length > remaining) {
                chunks.push(block.slice(0, remaining))
                totalChars = MAX_OPTIMIZER_SNIPPET_CHARS
                truncatedByBudget = true
                break
            }
            chunks.push(block)
            totalChars += sepLen + block.length
            if (chunks.length >= safeLookback) break
        }
        if (chunks.length > 0) {
            unverifiedSnippet = truncatedByBudget
                ? `${chunks.join('\n')}\n... [additional entries truncated]`
                : chunks.join('\n')
        }
    } catch (err) {
        logger.debug('Failed to fetch unverified entries for snippet', { error: err })
        unverifiedSnippet = '_Could not fetch unverified entries_'
    }
    return unverifiedSnippet
}

export function formatAutoPruneScopeArg(
    target: string | { workspaceId: string; projectNumber?: number } | undefined
): string {
    if (target === undefined || target === '') return '{ workspace_id: "*" }'
    if (typeof target !== 'string') {
        if (target.workspaceId === '*') {
            return target.projectNumber !== undefined
                ? `{ project_number: ${String(target.projectNumber)} }`
                : '{ workspace_id: "*" }'
        }
        return target.projectNumber !== undefined
            ? `{ workspace_id: ${JSON.stringify(target.workspaceId)}, project_number: ${String(target.projectNumber)} }`
            : `{ workspace_id: ${JSON.stringify(target.workspaceId)} }`
    }
    const numMatch = /^#?([1-9]\d*)$/.exec(target.trim())
    if (numMatch?.[1] !== undefined) {
        const parsed = Number(numMatch[1])
        if (Number.isSafeInteger(parsed) && parsed > 0) {
            return `{ project_number: ${String(parsed)} }`
        }
    }
    return `{ workspace_id: ${JSON.stringify(target)} }`
}

export function buildOptimizeStandardsAndScripts(
    targetProject: string | undefined,
    scanLoopCondition: string,
    mjProjectNumber: number | undefined
): string {
    const logProjectSpec =
        mjProjectNumber !== undefined
            ? `\`workspace_id: 'memory-journal-mcp'\`, \`project_number: ${String(mjProjectNumber)}\``
            : "`workspace_id: 'memory-journal-mcp'` alongside `project_number` resolved dynamically from `memory://agent-context/memory-journal-mcp` or `mj.admin.listProjects()`"
    return `## Standard of a Complete Entry (7 Core Quality Dimensions)
An entry is considered incomplete and worthy of auditing/enrichment if it lacks any of the following:
1. **Workspace & Project Binding (TOP PRIORITY #1)**: Explicit \`workspace_id\` and \`project_number\` matching a registered workspace (MUST NOT be \`default\` or \`0\`).
2. **Significance Classification**: \`significance_type\` (e.g., \`architecture\`, \`decision\`, \`milestone\`, \`breakthrough\`, \`lesson_learned\`, \`blocker_resolved\`, \`release\`, \`security\`) and non-zero \`importance\` score (0.0 to 1.0).
3. **Trust & Validation**: \`trust_score\` (0.0 to 1.0) and non-\`none\` \`validation_status\` (\`passed\` or \`failed\`).
4. **Impact Assessment**: \`impact_score\` (0.0 to 1.0) reflecting downstream code or architecture impact.
5. **Relationships & Graph Anchors**: Inter-entry graph links (\`evolves_from\`, \`references\`, \`implements\`, \`resolved\`, \`blocked_by\`, \`caused\`, \`clarifies\`, \`response_to\`).
6. **Domain & Activity Tags**: Specific, searchable tags categorizing tech stack, subsystem, and activity type.
7. **Context & Git Lineage**: \`autoContext\` commit hashes, branch info, author context, or issue/PR links.

---

## Safety Rules (MANDATORY)
1. **ZERO TOLERANCE FOR UNASSIGNED / DEFAULT ENTRIES (TOP PRIORITY #1)**: There MUST be no unassigned entries or entries assigned to 'default'. If any exist, migrate them to their proper project immediately. The agent MUST investigate why they ended up unassigned/in 'default' and include a root cause analysis and fix plan in the report.
2. **NEVER** use \`permanent: true\` unless explicitly asked to "hard delete".
3. **ALWAYS** call \`backup_journal\` (and \`cleanup_backups\` with \`keep_count: 15\`) before any batch mutation/delete. Abort if backup fails.
4. **NEVER** delete entries with \`significance_type\` set.
5. Max batch size: 30 entries per \`mj_execute_code\` call so synchronous \`sqlite-vec\` (\`vec0\`) vector re-indexing stays well within the 30s worker timeout.
6. **Log operations**: Create a journal entry with \`entry_type: 'maintenance'\`, ${logProjectSpec}, and tags \`['cms', 'cms-02-nrem-consolidation', 'database-optimizer', 'maintenance']\`.
7. **Execution Scope**: Systematically process entries across registered projects in \`PROJECT_REGISTRY\` (or restricted to \`${targetProject !== undefined && targetProject !== '' ? targetProject : 'all'}\` if specified).

---

## Code Mode Inspection & Graph Dump Scripts
Do NOT use \`search_entries\` to dump the database. Use these pre-optimized Code Mode scripts in \`mj_execute_code\` for fast, sandboxed execution:

### 1. Scan for Unassigned / Default Workspace Entries (Automated Option A)
> Pass \`readonly: true\` on the outer \`mj_execute_code\` call for wildcard (\`workspace_id: '*'\`) read scans. Keep \`limit <= 500\` on \`getRecentEntries\`, keep \`max_content_chars >= 50\` / \`max_content_bytes >= 50\` when passing \`compact: true\`, and paginate \`getRecentEntries\` / \`searchByDateRange\` with \`cursor: res.next_cursor\` (never \`offset\`).
\`\`\`javascript
const { projects = {} } = await mj.admin.listProjects({});
const unassigned = [];
let cursor = undefined;
let processed = 0;

${scanLoopCondition} {
  const res = await mj.core.getRecentEntries({ limit: 500, cursor, workspace_id: '*', include_archived: true, compact: true, max_content_chars: 120 });
  if (!res.entries || res.entries.length === 0) break;
  
  for (const entry of res.entries) {
    const expectedProj = projects[entry.workspaceId]?.project_number;
    if (!entry.projectNumber || entry.projectNumber <= 0 || entry.workspaceId === 'default' || !entry.projectName || (expectedProj !== undefined && entry.projectNumber !== expectedProj)) {
      unassigned.push({ id: entry.id, type: entry.entryType, workspace: entry.workspaceId, project: entry.projectNumber, expectedProject: expectedProj ?? null, snippet: entry.content ? entry.content.slice(0, 100) : '' });
    }
  }
  
  processed += res.entries.length;
  if (!res.hasMore) break;
  cursor = res.next_cursor;
}
return { processed, unassignedCount: unassigned.length, unassigned };
\`\`\`

### 2. Inspect Full Relationship Graph Structure for a Project Domain
(Prefer reading \`memory://graph/{repo}\` first for the compact Markdown recent neighborhood and \`getStatistics({ project_breakdown: true, workspace_id: '*' }).relationshipComplexity.density\` for global linked ratio; \`visualizeRelationships\` walks the top \`limit\` entries — pass \`format: 'edges'\` | \`'mermaid'\` | \`'both'\`, never \`'json'\`.)
\`\`\`javascript
const graph = await mj.relationships.visualizeRelationships({
  workspace_id: '*',
  format: 'edges',
  limit: 100,
});
return graph;
\`\`\``
}
