/**
 * Snippet and section builders for the optimize-journal prompt (database health stats, unverified entries, workflow body, and standards/scripts).
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { logger } from '../../utils/logger.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { escapeCell, sliceUntrustedInline } from '../resources/fencing-helpers.js'

const MAX_OPTIMIZER_LOOKBACK = 2000
const MAX_OPTIMIZER_ENTRY_CHARS = 1200
const MAX_OPTIMIZER_SNIPPET_CHARS = 60_000
const OPTIMIZER_SNIPPET_NEWLINE_RE = /[\r\n\u2028\u2029]+/g

function readCountMap(raw: unknown): Record<string, number> | undefined {
    if (!isRecord(raw)) return undefined
    const out = createNullProtoRecord<number>()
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
        text += `| ${escapeCell(sliceUntrustedInline(rawName, 120))} | ${String(pNum)} | ${String(count)} |\n`
    }
    return text
}

function formatTopEntryTypes(stats: Record<string, unknown>): string {
    const entriesByType = readCountMap(stats['entriesByType'])
    if (entriesByType === undefined) return ''
    const types = Object.entries(entriesByType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([k, v]) => `${sliceUntrustedInline(k, 80)} (${String(v)})`)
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

        const totalTags =
            typeof db.countTags === 'function'
                ? db.countTags(workspaceId, projectNumber)
                : typeof db.listTags === 'function'
                  ? db.listTags(workspaceId, projectNumber).length
                  : 0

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

// [INVARIANT] Docs/config commit-narrative entries intentionally record validationStatus: 'none'
// at the 0.25 baseline; exempt only that exact baseline so inflated 'none' scores or unverified
// non-commit entries still surface for verification.
function isUnverifiedEntry(entry: unknown): entry is Record<string, unknown> {
    if (!isRecord(entry)) return false
    const status = entry['validationStatus']
    const trust = entry['trustScore']
    if (typeof trust !== 'number' || !Number.isFinite(trust)) return true
    if (status === 'none') {
        const tags = entry['tags']
        const isCommitNarrative =
            entry['entryType'] === 'technical_note' &&
            Array.isArray(tags) &&
            tags.includes('commit-narrative')
        return !(isCommitNarrative && trust === 0.25)
    }
    if (status !== 'passed' && status !== 'failed') return true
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

/** Build the list of recent entries that are unverified or have invalid/out-of-range trust scores. */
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

export interface OptimizeWorkflowBodyInput {
    targetDimension: string
    optionCHeading: string
    targetProject: string | undefined
    limitDisplay: string
    autoPruneArg: string
    mandatoryReport: string
}

export function buildOptimizeWorkflowBody(input: OptimizeWorkflowBodyInput): string {
    const {
        targetDimension,
        optionCHeading,
        targetProject,
        limitDisplay,
        autoPruneArg,
        mandatoryReport,
    } = input
    const scopeLabel =
        targetProject !== undefined && targetProject !== '' ? targetProject : 'all projects'
    return `## Workflow Execution Options

### Option A: Quick Health & Priority Workspace Unassigned Audit (Executed Automatically)
1. **Safety Backup & Retention**: Inspect \`memory://health\` first to check whether \`teamDatabase.configured\` is \`true\`. Call \`backup_journal\` and \`cleanup_backups({ keep_count: 15 })\` before any mutations (abort if backup creation fails); when \`teamDatabase.configured\` is \`true\`, also call \`team_backup\` (\`mj.team.teamBackup({})\`).
2. **Priority Zero-Tolerance Unassigned & Default Scan & Auto-Repair**:
   - Run \`mj.admin.getConsolidationPlan({ workspace_id: '*', older_than_days: 14, orphan_window_days: 14, sample_limit: 20 })\` in a \`readonly: true\` wildcard call first to surface \`scopeMismatches\`, \`nonPrimaryTypes\`, \`failedNonZeroTrust\`, \`compactionBacklog\`, \`recentOrphans\`, \`synonymTagGroups\`, \`anchorBacklog\`, and \`auditLedgerHealth\` in a single SQL pass (reserve the fallback \`getRecentEntries\` cursor scan below strictly for archived-history inspection).
   - **Auto-repair personal entries**: For \`workspaceId: 'default'\`, missing/invalid \`projectNumber\`, or misattributed projects, migrate immediately inside a concrete source-scoped \`mj_execute_code\` call (or direct \`update_entry\`; top-level \`workspace_id: '*'\` requires \`readonly: true\`) via \`mj.admin.updateEntry({ entry_id: id, workspace_id: '*', target_workspace_id: correctWorkspace })\`.
     - *Registered destination*: **Omit \`project_number\`** so \`projectRegistry\` resolves the destination project without triggering source-project ownership rejection.
     - *Unregistered / missing prior project*: Pass \`project_number: correctProject\`.
     - *Team DB stale project IDs*: Use \`mj.team.teamUpdateEntry({ entry_id: id, workspace_id: correctWorkspace, project_number: correctProject })\`.
   - **Root-Cause Investigation**: Investigate why any unassigned/default entries bypassed project assignment and formulate a remediation plan.

### Option B: Ground-Truth Verification, Staleness Sweep & Targeted Quality Audit (Executed Automatically)
1. **Ground-Truth Verification & Staleness Sweep**:
   - Cross-check recent \`session-summary\`, \`bug_fix\`, \`project_decision\`, and \`planning\` entries against Git/GitHub truth (\`mj.git.getCommitHistory\`, \`mj.github.getGithubIssues\`, \`mj.github.getGithubPrs\`). Reconcile unresolved 14-day \`Decision conflicts:\` (\`project_decision\` pairs sharing \`valid\`/\`pending\` anchors in \`memory://briefing/*\`) by linking genuinely superseding decisions via \`evolves_from\` (or \`resolved\`), leaving distinct co-existing decisions separate.
   - **Staleness checks**: Run batch \`mj.git.checkEntryStaleness\` **only** on workspaces where \`anchorBacklog\` reports \`pendingCount > 0\` or \`staleCount > 0\`.
     - *Flags*: Pass \`transitions_only: true\`, \`include_downstream_impact: true\`, and \`include_invalidated: true\`.
     - *Scan modes*: Use \`status_filter: 'pending' | 'stale'\` (\`limit <= 50\`, default \`20\` single / \`8\` multi, capped at \`20\`/workspace on \`'*'\`) or batch \`entry_ids\` (\`1..25\`).
     - *Chunking & timeouts*: Chunk \`{ entry_ids }\` / \`{ entry_id }\` sweeps to \`5–8\` entries per call (\`4–5\` for anchor-heavy entries and \`'pending'\`-anchored \`impacted_entries\`); never call \`checkEntryStaleness({ workspace_id: '*' })\` more than once without \`entry_id\`/\`entry_ids\` per script (30s worker cap).
     - *Downstream, recovery & IO roots*: \`include_downstream_impact: true\` surfaces 1-hop \`impacted_entries\` (\`implements\`, \`evolves_from\`, \`references\`, \`blocked_by\`, \`caused\`), and \`include_invalidated: true\` heals restored/companion-wiki anchors back to \`'valid'\`. Concrete workspace calls require the registered repository path to sit inside \`allowedIoRoots\` (wildcard \`'*'\` scans skip out-of-root workspaces). Reserve \`mj.core.markAnchorsStale\` for explicit overrides.
     - *Scope rules*: Do **NOT** pass \`readonly: true\` on \`mj_execute_code\` when calling \`checkEntryStaleness\` (it persists refreshed statuses). Pass \`workspace_id: '*'\` on inner \`getEntryById\`, and concrete \`workspace_id\` + \`project_number\` on \`linkEntries\` (never \`'*'\`).
   - **Audit-Trust Ledger Hygiene**: Run \`mj.git.listAuditRuns({ workspace_id: '*', limit: 500 })\` alongside \`mj.admin.listProjects({})\`:
     - *Repair drift*: Canonicalize rogue/unconfigured \`audit_kind\` slugs outside Big Four + each repo's \`audit_profile\` (and \`tier\`) when an unambiguous registered slug exists, and fix drifted \`project_number\` or unregistered \`workspace_id\` rows.
     - *Surface gaps*: Flag configured \`audit_profile\` slugs with \`0\` runs and workspaces where \`mj.git.getAuditTrust\` reports \`critical_blocker: true\` in Part 5 (\`CMS-04\` Handoff).
2. **Quality Dimension Audit (\`${targetDimension}\`)**:
   - \`unassigned\`: Audit only unassigned or default workspace entries.
   - \`relationships\`: Audit only orphan entries lacking graph anchors.
   - \`scores\`: Audit only entries with missing/out-of-range \`trust_score\`, \`validation_status: 'failed'\` with non-zero or invalid \`trust_score\` (\`trust_score !== 0\`), or unrated \`impact_score\` (preserving live audit-driven \`0.25\`–\`1.00\` \`trust_score\` values computed by \`memory-journal-mcp commit\` / \`mj.git.getAuditTrust\`).
   - \`tags\`: Audit entries with generic or empty tag arrays.
   - \`legacy-commits\`: Audit legacy commit narratives (\`autoContext\` containing \`session-commits\` or non-canonical \`entryType\`) lacking the \`commit-narrative\` tag or canonical \`technical_note\` type.
3. Process entries in sequential single-batch calls of **\`<= 25–30\`** entries per concrete \`workspace_id\` + \`project_number\` \`mj_execute_code\` invocation (1 batch per call; chunk any \`Promise.all\` fan-outs to \`<= 16\` concurrent \`mj.*\` calls under the 32 in-flight RPC cap).
   - Update metadata via \`mj.admin.batchUpdateEntries\`: copy read VM proxy arrays via \`Array.from(e.tags ?? [], String)\`, pass \`updates\` inline or confirm \`Array.isArray(context.updates)\`, and pass \`auto_index: false\` when \`content\` is unchanged.

${optionCHeading}
1. **Domain-Based Subagent Partitioning**: When \`>= 2\` project domains hold substantial compaction or curation backlogs, partition entries by **Project Workspace Domain** (otherwise run sequential concrete-scoped Code Mode batches directly; or focus exclusively on \`${scopeLabel}\` capped at \`${limitDisplay}\` entries). Domain partitioning preserves contextual coherence across commit narratives, retrospectives, and technical subsystem tags.
2. **Full Content, Episodic Compaction & 5-Dimension Single-Pass Optimization**:
   - Instruct subagents (or execute directly in Code Mode batches) to optimize all core entry dimensions while compacting and pruning noise simultaneously:
     - 🔗 **Graph Anchors**: Link related entries within the same project via \`mj.relationships.linkEntries({ from_entry_id, to_entry_id, relationship_type, workspace_id: domainWorkspaceId, project_number: domainProjectNumber })\` (never \`workspace_id: '*'\`).
       - *Types & shortcut*: Use canonical types (\`references\`, \`implements\`, \`evolves_from\`, \`resolved\`, \`blocked_by\`, \`caused\`, \`clarifies\`, \`response_to\`); pass \`relationships: [{ targetId, relationType }]\` on same-DB \`mj.core.createEntry\` calls.
       - *Pruning edges*: Remove stale/noise edges via \`mj.relationships.unlinkEntries\` (concrete scope only; omit \`relationship_type\` to drop all edges between the pair). Migration 035 normalizes 9 aliases and deduplicates atomically. Leave ephemeral auto-prune breadcrumbs (e.g., episodic-backup breadcrumbs) unlinked so they rotate out cleanly.
     - 🧠 **Episodic-to-Semantic Compaction**: When \`>10\` non-commit, non-summary entries older than \`14 days\` exist for the same feature, audit campaign, or recurring log stream (preserving protected tags like \`keep\`), synthesize a single semantic \`retrospective\` or \`project_decision\` entry linked via \`evolves_from\` (tagged \`semantic-summary\`, **NOT** \`session-summary\`) and archive raw fragments (\`is_archived: true\`, \`auto_index: false\`).
       - *Payload & conflict hygiene*: Pass multi-line Markdown via plain-object \`context: { content }\` (never serialized JSON strings). Omit raw historical file \`anchors\` and \`auto_context\` (or clear via \`updateEntry({ entry_id: id, anchors: [], auto_index: false })\`) so summaries never trigger false 14-day \`Decision conflicts:\`.
     - 🛡️ **Trust Calibration**:
       - *Preserve live scores*: Keep audit-driven \`trust_score\` values (\`0.25\` baseline scaling toward \`1.00\` via \`mj.git.getAuditTrust\`, \`0.00\` on failed validation or open Critical findings); never inflate unaudited \`0.25\`–\`0.89\` commit narratives to \`0.90\`–\`1.00\`.
       - *Fix invalid scores*: Zero out \`validation_status: 'failed'\` entries with \`trust_score !== 0\`, and backfill missing/out-of-range scores when \`validation_status !== 'failed'\` against \`mj.git.getAuditTrust({ workspace_id })\`.
     - 💥 **Impact Calibration**: Calibrate impact scores (\`impact_score\` between \`0.30\`–\`0.80\` based on blast radius).
     - 🏷️ **Tag Consolidation & Significance**:
       - *Enrich & clean*: Assign explicit \`significance_type\`, enrich empty/generic tag lists, and split any whitespace-smashed multi-tag strings or colon-prefixed legacy tags via \`mj.admin.batchUpdateEntries\` (\`auto_index: false\`) so \`optimizeDatabase\` prunes dead tag rows.
       - *Global merge*: Merge synonymous tags globally via \`mj.admin.mergeTags({ source_tag, target_tag, workspace_id: '*' })\` (never iterate per-workspace to avoid "Tag not found" on subsequent scopes).
     - 🧹 **Noise Pruning, Vector & Physical SQLite Maintenance**: Soft-delete zero-value transient noise (\`significanceType === null\`) via \`mj.admin.deleteEntry\` and run \`mj.admin.runAutoPrune(${autoPruneArg})\`.
       - *Personal vector index*: Check \`mj.search.getVectorIndexStats({})\` (skip if \`rebuildInProgress\` is \`true\`). On count drift or \`formatVersionStale: true\`, use \`mj.admin.rebuildVectorIndex({ workspace_id: '*', background: true })\` (or CLI \`memory-journal-mcp admin rebuild-index --all-workspaces\`) for large corpora \`>1,000\` entries; use synchronous \`mj.admin.rebuildVectorIndex(${autoPruneArg})\` only on small corpora.
       - *When \`teamDatabase.configured\` is \`true\`*:
         - *Enumerate*: Query per registered project in batches of \`<= 6\` via \`mj.team.teamGetRecent({ workspace_id: ws, project_number: cfg.project_number, limit: 200 })\` (never pass \`workspace_id: '*'\` to \`teamGetRecent\`/\`teamGetStatistics\`/\`teamListTags\`/\`teamGetEntryById\` or probe sequential IDs).
         - *Maintain*: Link/unlink/merge within concrete project scope, run \`mj.admin.runAutoPrune({ workspace_id: '*', target: 'team' })\`, and verify \`mj.team.teamGetVectorIndexStats({})\` (background rebuild or CLI \`--team --all-workspaces\` on drift/stale large corpora).
       - *Final optimization*: After any background rebuild finishes, call \`mj.admin.optimizeDatabase({ target: 'both', vacuum: 'auto' })\` for \`integrity_check\`, \`foreign_key_check\`, dead-tag/vector cleanup, FTS5/\`PRAGMA optimize\`, \`wal_checkpoint(TRUNCATE)\`, and conditional \`VACUUM\`.
3. **Subagent Batch Parallelization & Strict Isolation**:
   - Delegate domain project workloads to parallel subagents using the host's subagent delegation tool (inheriting the active model).
   - **Strict Isolation**: Subagents MUST NEVER write files to project directories; all scratch files must be saved in \`<scratch_dir>\` (a temporary directory outside the repository).
4. **Parent Agent Resource Reclamation Guarantee**:
   - As soon as each subagent reports completion, the parent agent MUST immediately terminate it using the host's subagent lifecycle tool to free system resources.

---

${mandatoryReport}`
}

const OPTIMIZE_QUALITY_STANDARD_SECTION = `## Standard of a Complete Entry (7 Core Quality Dimensions)
An entry is considered incomplete and worthy of auditing/enrichment if it lacks any of the following:
1. **Workspace & Project Binding (TOP PRIORITY #1)**: Explicit \`workspace_id\` and \`project_number\` matching a registered workspace (MUST NOT be \`default\` or \`0\`).
2. **Significance Classification**: \`significance_type\` (e.g., \`architecture\`, \`decision\`, \`milestone\`, \`breakthrough\`, \`lesson_learned\`, \`blocker_resolved\`, \`release\`, \`security\`) and non-zero \`importance\` score (0.0 to 1.0).
3. **Trust & Validation**: \`trust_score\` (0.0 to 1.0) and non-\`none\` \`validation_status\` (\`passed\` or \`failed\`; docs/config \`commit-narrative\` entries may stay \`none\` at the \`0.25\` baseline).
4. **Impact Assessment**: \`impact_score\` (0.0 to 1.0) reflecting downstream code or architecture impact.
5. **Relationships & Graph Anchors**: Inter-entry graph links (\`evolves_from\`, \`references\`, \`implements\`, \`resolved\`, \`blocked_by\`, \`caused\`, \`clarifies\`, \`response_to\`).
6. **Domain & Activity Tags**: Specific, searchable tags categorizing tech stack, subsystem, and activity type.
7. **Context & Git Lineage**: \`autoContext\` commit hashes, branch info, author context, or issue/PR links.`

const OPTIMIZE_CONSOLIDATION_PLAN_SCRIPT = `### 1. Deterministic Consolidation Plan (Preferred Phase 1–2 Discovery)
\`\`\`javascript
const plan = await mj.admin.getConsolidationPlan({
  workspace_id: '*',
  older_than_days: 14,
  orphan_window_days: 14,
  sample_limit: 20,
});
return plan;
\`\`\``

const OPTIMIZE_GRAPH_INSPECT_SCRIPT = `### 3. Inspect Full Relationship Graph Structure for a Project Domain
(Prefer reading \`memory://graph/{repo}\` first for the compact Markdown recent neighborhood and \`getStatistics({ project_breakdown: true, workspace_id: '*' }).relationshipComplexity.density\` for global linked ratio; \`visualizeRelationships\` walks the top \`limit\` entries — pass \`format: 'edges'\` | \`'mermaid'\` | \`'both'\`, never \`'json'\`.)
\`\`\`javascript
const graph = await mj.relationships.visualizeRelationships({
  workspace_id: '*',
  format: 'edges',
  limit: 100,
});
return graph;
\`\`\``

const OPTIMIZE_CODE_MODE_CONTRACT_BULLETS = `## Code Mode Contract & Consolidation Scripts
Do NOT use \`search_entries\` to dump the database. Follow these Code Mode contracts:
- **Scope**: Pass \`readonly: true\` on wildcard (\`workspace_id: '*'\`) read scans; pass concrete \`workspace_id\` + \`project_number\` on mutating calls (\`linkEntries\`, \`unlinkEntries\`, and \`checkEntryStaleness\` run outside \`readonly: true\`).
- **Shapes & pagination**: \`listProjects({}).projects\` is a workspace-keyed object map; \`getEntryById\` takes \`include_relationships\`; \`getRecentEntries\` uses \`cursor: res.next_cursor\` with \`limit <= 500\` and \`max_content_chars >= 50\`.`

export function buildOptimizeStandardsAndScripts(
    targetProject: string | undefined,
    scanLoopCondition: string,
    mjProjectNumber: number | undefined
): string {
    const logProjectSpec =
        mjProjectNumber !== undefined
            ? `\`workspace_id: 'memory-journal-mcp'\`, \`project_number: ${String(mjProjectNumber)}\``
            : "`workspace_id: 'memory-journal-mcp'` alongside `project_number` resolved dynamically from `memory://agent-context/memory-journal-mcp` or `mj.admin.listProjects()`"
    const scopeText = targetProject !== undefined && targetProject !== '' ? targetProject : 'all'
    return `${OPTIMIZE_QUALITY_STANDARD_SECTION}

---

## Safety Rules (MANDATORY)
1. **ZERO TOLERANCE FOR UNASSIGNED / DEFAULT ENTRIES (TOP PRIORITY #1)**: There MUST be no unassigned entries or entries assigned to 'default'. If any exist, migrate them to their proper project immediately. The agent MUST investigate why they ended up unassigned/in 'default' and include a root cause analysis and fix plan in the report.
2. **NEVER** use \`permanent: true\` unless explicitly asked to "hard delete".
3. **ALWAYS** call \`backup_journal\` (and \`cleanup_backups\` with \`keep_count: 15\`) before any batch mutation/delete. Abort if backup fails.
4. **NEVER** delete entries with \`significance_type\` set.
5. Max batch size: 30 entries per \`mj_execute_code\` call so synchronous \`sqlite-vec\` (\`vec0\`) vector re-indexing stays well within the 30s worker timeout.
6. **Log operations**: Create a journal entry with \`entry_type: 'maintenance'\`, ${logProjectSpec}, and tags \`['cms', 'cms-02-nrem-consolidation', 'database-optimizer', 'maintenance']\`.
7. **Execution Scope**: Systematically process entries across registered projects in \`PROJECT_REGISTRY\` (or restricted to \`${scopeText}\` if specified).

---

${OPTIMIZE_CODE_MODE_CONTRACT_BULLETS}

${OPTIMIZE_CONSOLIDATION_PLAN_SCRIPT}

### 2. Fallback Cursor Scan (When Inspecting Archived History)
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

${OPTIMIZE_GRAPH_INSPECT_SCRIPT}`
}
