/**
 * Memory Journal MCP Server - Optimizer Prompt Definitions
 *
 * Prompts: optimize-journal, cms-rem-supervisor
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    exactRegistryKey,
    isForbiddenProjectKey,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { sanitizePromptTarget } from './adversarial-helpers.js'
import { markUntrustedContent } from '../../utils/security-utils.js'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { coerceNumber } from '../../utils/query-helpers.js'
import { getCmsSupervisorPromptDefinitions } from './cms-supervisor.js'
import {
    buildOptimizeStandardsAndScripts,
    buildStatsSnippet,
    buildUnverifiedSnippet,
    formatAutoPruneScopeArg,
} from './optimizer-snippets.js'

export const optimizeJournalArgsSchema = z.object({
    lookback: z.preprocess(
        coerceNumber,
        z.number().int().min(1).max(2000).optional().default(10)
    ),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(50000).optional()),
    project: z.preprocess(
        (val) =>
            typeof val === 'string' &&
            val.length <= 255 &&
            !PROJECT_KEY_CONTROL_CHAR_RE.test(val)
                ? val.trim()
                : val,
        z.string().optional()
    ),
    autoRun: z.preprocess(
        (val) => {
            if (typeof val === 'boolean') return val
            if (typeof val !== 'string') return val
            const trimmed = val.trim().toLowerCase()
            if (trimmed === '') return undefined
            if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true
            if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return false
            return val
        },
        z.boolean().optional().default(false)
    ),
    mode: z.preprocess(
        (val) => (typeof val === 'string' ? val.toLowerCase() : val),
        z.enum(['quick', 'targeted', 'full']).optional().default('full')
    ),
    targetDimension: z.preprocess(
        (val) => (typeof val === 'string' ? val.toLowerCase() : val),
        z
            .enum(['unassigned', 'relationships', 'scores', 'tags', 'legacy-commits', 'all'])
            .optional()
            .default('all')
    ),
})

function resolveOptimizeTargetScope(
    targetProject: string | undefined,
    registry: BriefingConfig['projectRegistry'],
    rawProjectArg?: string
): { workspaceId: string; projectNumber?: number } {
    if (
        rawProjectArg !== undefined &&
        rawProjectArg !== '' &&
        (rawProjectArg.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(rawProjectArg))
    ) {
        throw new ValidationError('Invalid project identifier.')
    }
    if (targetProject === undefined || targetProject === '') {
        return { workspaceId: '*' }
    }
    const trimmedTarget = targetProject.trim()
    if (
        trimmedTarget !== '*' &&
        (isForbiddenProjectKey(rawProjectArg ?? targetProject) || isForbiddenProjectKey(targetProject))
    ) {
        throw new ValidationError(`Invalid project '${targetProject}'.`)
    }
    const matchedKey = exactRegistryKey(trimmedTarget, registry)
    if (matchedKey !== undefined) {
        const matchedNum = registry?.[matchedKey]?.project_number
        return matchedNum !== undefined
            ? { workspaceId: matchedKey, projectNumber: matchedNum }
            : { workspaceId: matchedKey }
    }
    if (/^#?[+-]?\d+$/.test(trimmedTarget)) {
        const parsedNum = /^#?([1-9]\d*)$/.test(trimmedTarget)
            ? parseCanonicalPositiveInt(trimmedTarget.replace(/^#/, ''))
            : undefined
        if (parsedNum === undefined) {
            throw new ValidationError(
                `Invalid project '${targetProject}'. Expected a canonical positive integer or a registered project name.`
            )
        }
        const uniqueWorkspace = uniqueWorkspaceForProject(parsedNum, registry)
        if (registry !== undefined && Object.keys(registry).length > 0 && uniqueWorkspace === undefined) {
            throw new ValidationError(
                `project_number ${String(parsedNum)} is not a unique registered project.`
            )
        }
        if (uniqueWorkspace === undefined) {
            return { workspaceId: '*', projectNumber: parsedNum }
        }
        return { workspaceId: uniqueWorkspace, projectNumber: parsedNum }
    }
    return { workspaceId: trimmedTarget }
}

function buildExecutionBanner(isAutonomousFull: boolean, autoRun: boolean): string {
    if (isAutonomousFull) {
        const hitlLine = autoRun
            ? `> - **DO NOT** pause to ask the user for confirmation, approval, or thoroughness preferences.
> - **Data-Plane First & Post-Run Closed-Loop Self-Improvement**: Mutate SQLite and Vector Index via MCP tools only and skip builds/tests during database curation. After completing curation, actively reflect on friction, edge cases, redundant steps, or better checks from this run and proactively refine BOTH this \`optimize-journal\` prompt AND its executing client automation/sidecar prompt (plus schemas, instructions, or docs) cleanly on unlocked repos using a targeted single-pass validation gate (skipping builds/tests when only data or markdown docs changed).`
            : `> - **Full-Depth Curation & Interactive Closed-Loop HITL**: Execute all database curation phases (Option A, Option B, AND Option C) continuously at full depth (\`limit: 0\`) using soft-deletion/archival as a safe first pass. After completing curation, actively reflect on friction, edge cases, redundant steps, or better checks from this run and present **Prompt & Automation Self-Improvement Proposals (\`AP1\`–\`APn\` / \`SP1\`–\`SPn\`)** for \`optimize-journal\`, its executing automation/sidecar prompt, and companion docs — awaiting explicit user approval before editing repository files (re-run targeted validation and rebuild/restart the MCP server if prompt handlers change).`
        return `> [!IMPORTANT]
> **${autoRun ? 'UNATTENDED ' : ''}FULL-DEPTH EXECUTION PROTOCOL (\`CMS-02\` NREM CONSOLIDATION — MANDATORY)**:
> \`mode: 'full'\` or \`autoRun: true\` is active. You MUST **execute all phases (Option A, Option B, AND Option C / Comprehensive Multi-Agent Domain Audit, Episodic-to-Semantic Compaction, Tag Consolidation & Graph Defrag)** continuously across ALL projects (\`workspace_id: '*'\`) and ALL historical entries without stopping.
${hitlLine}`
    }
    return `> [!IMPORTANT]
> **AUTOMATED INITIAL EXECUTION PROTOCOL (MANDATORY)**:
> When this prompt starts, you MUST **automatically execute Option A and Option B** first without waiting for additional user instructions:
> 1. **Option A (Safety Backup & Priority Unassigned Scan)**: Immediately create a database safety backup via \`backup_journal\` and run the unassigned workspace scan across all projects (\`workspace_id: '*'\`). If any default/unassigned entries are found, auto-repair/migrate them immediately and formulate a root-cause analysis.
> 2. **Option B (Targeted Quality Dimension Scan)**: Perform a fast baseline scan of recent entries lacking relationships, trust/impact scores, or technical subsystem tags.
> 3. **Report Initial Findings**: Present the mandatory health summary, safety backup details, unassigned status, and any observed prompt/automation self-improvement proposals (awaiting user approval before editing files in interactive mode) to the user.

> [!TIP]
> **INTERACTIVE HANDOVER FOR COMPREHENSIVE MULTI-AGENT DOMAIN AUDIT**:
> Upon completing the initial automated execution (Option A & B), present **Comprehensive Multi-Agent Domain Audit & Noise Pruning** to the user as an available next step.
> Explicitly inform the user that they can choose to execute it directly or customize it with natural commands, such as:
> - *"Proceed with Comprehensive Multi-Agent Domain Audit"*
> - *"Do it across all entries (limit: 0)"*
> - *"Run Multi-Agent Audit on project my-project"*
> - *"Run Multi-Agent Audit focusing on missing relationships and noise pruning"*`
}

function buildMandatoryReportSection(isAutonomousFull: boolean): string {
    const reportIntro = isAutonomousFull
        ? 'Every execution report MUST follow this exact 5-part Markdown layout (omit the Reference Parameters Addendum in unattended `full` / `autoRun` mode):'
        : 'Every execution report MUST follow this exact 5-part Markdown layout plus the Reference Parameters Addendum:'
    const parts4And5 = isAutonomousFull
        ? `4. **Executed Consolidation Phases (All Enabled by Default)**:
   - Phase 1 (Safety Backups & Retention): backup filenames, sizes, and retention count (Personal + Team when configured).
   - Phase 2 (Ground-Truth Verification, Staleness Sweep & 7-Dimension Calibration): Git/GitHub verification summary, anchors checked/valid/stale/invalidated (plus 1-hop \`impacted_entries\` recalibrated), 14-day \`Decision conflicts:\` reconciled, audit-trust ledger hygiene (rogue \`audit_kind\` slugs, scope mismatches, active \`critical_blocker\` workspaces), normalized types, and batch trust/impact/tag enrichment counts.
   - Phase 3 (Parallel Domain Audit, Episodic Compaction, Graph Defrag, Global Tag Merge & Auto-Prune): workspace subagent partitioning and immediate termination of finished child subagents, semantic summaries created and fragments archived, orphan links created & stale/erroneous edges unlinked, global synonym tag merges, auto-prune counts, and Team DB parity.
5. **Closed-Loop Self-Improvement & CMS-04 Handoff**:
   - Proactive code, prompt, schema, instruction, documentation, or sidecar improvements implemented on clean locked repos (local commit SHAs + Targeted Code-vs-Docs Gate results, or \`"No code/doc edits required"\`).
   - Any unresolvable blockers (plus audit-trust ledger anomalies: rogue \`audit_kind\` slugs, scope mismatches, or \`critical_blocker: true\` workspaces) logged to \`logs/agent-issues.jsonl\` or surfaced for \`CMS-04\` triage (or \`"None"\`).`
        : `4. **Default Workflow Options (Options A & B — Enabled by Default)**:
   - Detailed breakdown of Option A (Safety Backup & Priority Unassigned Scan - Executed Automatically).
   - Detailed breakdown of Option B (Ground-Truth, Staleness & Targeted Quality Dimension Audit - Executed Automatically).
5. **Option C: Comprehensive Multi-Agent Domain Audit, Episodic Compaction & Noise Pruning (Available Next Step — On Request)**:
   - Domain-based subagent partitioning description.
   - 5-Dimension single-pass optimization, episodic compaction & noise pruning breakdown.
   - Subagent parallelization & parent agent resource reclamation guarantee.`
    const referenceAddendum = isAutonomousFull
        ? ''
        : `

---

### Addendum: Optimization Reference Parameters
Include the reference table of configurable prompt parameters (\`mode\`, \`targetDimension\`, \`project\`, \`limit\`, \`lookback\`, \`autoRun\`) formatted with single-line markdown table rows:
| Parameter | Type / Values | Default | Purpose |
| :--- | :--- | :---: | :--- |
| \`mode\` | \`'quick'\` \\| \`'targeted'\` \\| \`'full'\` | \`'full'\` | Controls overall execution depth (\`'full'\` runs all tiers across all history; pass \`autoRun: true\` for unattended file edits). |
| \`targetDimension\` | \`'unassigned'\` \\| \`'relationships'\` \\| \`'scores'\` \\| \`'tags'\` \\| \`'legacy-commits'\` \\| \`'all'\` | \`'all'\` | Narrows optimization to specific quality defects. |
| \`project\` | Project name or number (e.g., \`'my-project'\` or \`123\`) | \`undefined\` (all) | Restricts analysis/pruning to a single project domain. |
| \`limit\` | Number (\`0\` = unlimited, or \`1 – 50000\`) | \`0\` in \`full\`/\`autoRun\` (\`500\` in \`quick\`/\`targeted\`) | Processing cap for entry auditing (\`0\` scans all history). |
| \`lookback\` | Number (\`1 – 2000\`) | \`10\` | Recent unverified entry lookback window. |
| \`autoRun\` | Boolean (\`true\` \\| \`false\`) | \`false\` | Enables unattended maximum-depth execution without stopping. |`

    return `## Mandatory Report Structure
${reportIntro}
1. **Global Database Health & Resource Metrics**: Summary of total entries (active vs archived), unique tags, active relationships & avg density, relationship types breakdown, orphan count & %, DB/Vector Index health (Personal + Team when configured), and **SQLite Physical Maintenance** (\`mj.admin.optimizeDatabase({ target: 'both', vacuum: 'auto' })\`: Personal + Team \`integrity_check\`, \`foreign_key_check\`, dead tags pruned, stale vectors cleaned, FTS5/\`PRAGMA optimize\`, WAL truncate status, \`VACUUM\` executed or skipped reason, and DB size before/after).
2. **Project & Workspace Matrix Table**: A complete table listing entry counts and unassigned status across ALL registered projects (Note: Always retrieve global multi-project breakdown using \`mj.analytics.getStatistics({ project_breakdown: true, workspace_id: '*' })\` or \`mj.analytics.getCrossProjectInsights({ workspace_id: '*' })\`):
   | Project Name | Project # | Total Entries | Unassigned / Default | Status |
3. **Unassigned / Default Workspace Investigation & Fix Plan**:
   - Details of any migrated entries.
   - Root cause analysis explaining how the misallocation occurred.
   - Actionable fix plan / task recommendations to prevent future occurrences (or "Zero unassigned entries found" if clear).
${parts4And5}${referenceAddendum}`
}

function buildOptimizeWorkflowOptionsSection(
    targetDimension: string,
    optionCHeading: string,
    targetProject: string | undefined,
    limitDisplay: string,
    isAutonomousFull: boolean,
    targetScope?: { workspaceId: string; projectNumber?: number }
): string {
    const autoPruneArg = formatAutoPruneScopeArg(targetScope ?? targetProject)
    const mandatoryReport = buildMandatoryReportSection(isAutonomousFull)
    return `## Workflow Execution Options

### Option A: Quick Health & Priority Workspace Unassigned Audit (Executed Automatically)
1. **Safety Backup & Retention**: Inspect \`memory://health\` first to check whether \`teamDatabase.configured\` is \`true\`. Call \`backup_journal\` and \`cleanup_backups({ keep_count: 15 })\` before any mutations (abort if backup creation fails); when \`teamDatabase.configured\` is \`true\`, also call \`team_backup\` (\`mj.team.teamBackup({})\`).
2. **Priority Zero-Tolerance Unassigned & Default Scan & Auto-Repair**:
   - Run the Unassigned Scan script across all workspaces (\`workspace_id: '*'\`).
   - Auto-repair entries: if an entry belongs to \`workspaceId: 'default'\`, has a missing/invalid \`projectNumber\`, or was misattributed to another project, migrate it immediately inside a concrete source-scoped \`mj_execute_code\` call (passing the source entry's concrete \`workspace_id\` and \`project_number\`, or using direct \`update_entry\`; under host hooks top-level \`workspace_id: '*'\` requires \`readonly: true\`) via \`mj.admin.updateEntry({ entry_id: id, workspace_id: '*', target_workspace_id: correctWorkspace })\` (**omit \`project_number\`** on \`updateEntry\` when \`correctWorkspace\` is registered so \`projectRegistry\` resolves the destination \`project_number\` without triggering source-project ownership rejection; pass \`project_number: correctProject\` only when \`correctWorkspace\` is unregistered or the source entry has no prior \`projectNumber\`; use \`mj.team.teamUpdateEntry({ entry_id: id, workspace_id: correctWorkspace, project_number: correctProject })\` for stale Team DB project IDs on registered workspaces).
   - **Root-Cause Investigation**: Investigate why any unassigned/default entries bypassed project assignment and formulate a remediation plan.

### Option B: Ground-Truth Verification, Staleness Sweep & Targeted Quality Audit (Executed Automatically)
1. **Ground-Truth Verification & Staleness Sweep**:
   - Cross-check recent \`session-summary\`, \`bug_fix\`, \`project_decision\`, and \`planning\` entries against Git/GitHub truth (\`mj.git.getCommitHistory\`, \`mj.github.getGithubIssues\`, \`mj.github.getGithubPrs\`), and reconcile unresolved 14-day \`Decision conflicts:\` (\`project_decision\` pairs sharing \`valid\`/\`pending\` anchors in \`memory://briefing/*\`) by linking genuinely superseding decisions via \`evolves_from\` (or \`resolved\`), leaving genuinely distinct co-existing decisions separate.
   - Run \`mj.git.checkEntryStaleness({ entry_id: id, workspace_id: '*', include_downstream_impact: true })\` (or workspace-scoped scans with \`limit <= 50\`, capped at \`20\` single-workspace / \`8\` multi-workspace; \`checkEntryStaleness\` resolves \`'pending'\` anchors alongside \`'stale'\`/\`'invalidated'\`; chunk \`{ entry_id }\` sweeps to \`5–8\` entries per sandbox call — or \`4–5\` for anchor-heavy entries and \`'pending'\`-anchored \`impacted_entries\` to avoid 30s worker timeouts — pass \`include_downstream_impact: true\` so 1-hop \`impacted_entries\` (\`implements\`, \`evolves_from\`, \`references\`, \`blocked_by\`, \`caused\`) are re-verified and recalibrated immediately, and pass \`include_invalidated: true\` to re-verify restored or companion-wiki anchors so unchanged files heal back to \`'valid'\`, reserving \`mj.core.markAnchorsStale\` for explicit overrides and inspecting its returned \`impacted_entries\` on \`'invalidated'\` transitions; do **NOT** pass \`readonly: true\` to \`mj_execute_code\` when calling \`checkEntryStaleness\`, because it persists refreshed anchor statuses; do **NOT** call \`checkEntryStaleness({ workspace_id: '*' })\` more than once without \`entry_id\` in a single script to avoid 30s worker timeouts; pass \`workspace_id: '*'\` on inner \`getEntryById\` calls across domains, and pass the entry's concrete \`workspace_id\` and \`project_number\` on \`linkEntries\` — never \`workspace_id: '*'\` on \`linkEntries\`, while \`createEntry\` \`relationships\` resolves target IDs strictly within the same database).
   - **Audit-Trust Ledger Hygiene (Read-Only)**: Under \`readonly: true\`, run \`mj.git.listAuditRuns({ workspace_id: '*', limit: 500 })\` alongside \`mj.admin.listProjects({})\` to flag (a) rogue/unconfigured \`audit_kind\` slugs outside Big Four + each repo's \`audit_profile\` (or configured \`audit_profile\` slugs with \`0\` runs), (b) runs with unregistered \`workspace_id\` or drifted \`project_number\`, and (c) workspaces where \`mj.git.getAuditTrust\` reports \`critical_blocker: true\`. Never mutate or prune \`audit_runs\` (append-only ledger); surface anomalies in Part 5 (\`CMS-04\` Handoff).
2. **Quality Dimension Audit (\`${targetDimension}\`)**:
   - \`unassigned\`: Audit only unassigned or default workspace entries.
   - \`relationships\`: Audit only orphan entries lacking graph anchors.
   - \`scores\`: Audit only entries with missing/out-of-range \`trust_score\`, \`validation_status: 'failed'\` with non-zero or invalid \`trust_score\` (\`trust_score !== 0\`), or unrated \`impact_score\` (preserving live audit-driven \`0.25\`–\`1.00\` \`trust_score\` values computed by \`commit.ts\` / \`mj.git.getAuditTrust\`).
   - \`tags\`: Audit entries with generic or empty tag arrays.
   - \`legacy-commits\`: Audit legacy commit narratives (\`autoContext\` containing \`session-commits\` or non-canonical \`entryType\`) lacking the \`commit-narrative\` tag or canonical \`technical_note\` type.
3. Process entries in sequential single-batch calls of **\`<= 25–30\`** entries per concrete \`workspace_id\` + \`project_number\` \`mj_execute_code\` invocation (1 batch per call — avoid multi-batch loops inside a single worker run to stay well within sandbox memory/timeout budgets, and chunk any \`Promise.all\` fan-outs to \`<= 16\` concurrent \`mj.*\` calls to stay under the 32 in-flight RPC cap), updating metadata via \`mj.admin.batchUpdateEntries\` (copy read VM proxy arrays via \`Array.from(e.tags ?? [], String)\` instead of passing proxy arrays back across RPC, pass \`updates\` inline or confirm \`Array.isArray(context.updates)\` before calling \`batchUpdateEntries\`, and pass \`auto_index: false\` on metadata-only or archive-only batches where \`content\` is unchanged).

${optionCHeading}
1. **Domain-Based Subagent Partitioning**: When \`>= 2\` project domains hold substantial compaction or curation backlogs, partition entries by **Project Workspace Domain** (otherwise run sequential concrete-scoped Code Mode batches directly; or focus exclusively on \`${targetProject !== undefined && targetProject !== '' ? targetProject : 'all projects'}\` capped at \`${limitDisplay}\` entries). Domain partitioning preserves contextual coherence across commit narratives, retrospectives, and technical subsystem tags.
2. **Full Content, Episodic Compaction & 5-Dimension Single-Pass Optimization**:
   - Instruct subagents (or execute directly in Code Mode batches) to optimize all core entry dimensions while compacting and pruning noise simultaneously:
     - 🔗 **Graph Anchors**: Link related entries within the same project workspace via Code Mode (\`mj.relationships.linkEntries({ from_entry_id, to_entry_id, relationship_type, workspace_id: domainWorkspaceId, project_number: domainProjectNumber })\` — never pass \`workspace_id: '*'\` to \`linkEntries\`; for same-DB references when creating maintenance/compaction entries, pass \`relationships: [{ targetId, relationType }]\` directly to \`mj.core.createEntry\`) using canonical relationship types (\`references\`, \`implements\`, \`evolves_from\`, \`resolved\`, \`blocked_by\`, \`caused\`, \`clarifies\`, \`response_to\`); prune stale, erroneous, or noise edges via \`mj.relationships.unlinkEntries({ from_entry_id, to_entry_id, relationship_type, workspace_id: domainWorkspaceId, project_number: domainProjectNumber })\` (concrete scope only — never \`workspace_id: '*'\`; omit \`relationship_type\` to remove all edges between the pair; Migration 035 enforces canonical 9-alias normalization and atomic \`INSERT OR IGNORE\` dedup); leave ephemeral auto-prune breadcrumbs (e.g., \`cms-01-episodic-backup\` or fast-exit logs) unlinked so they rotate out cleanly.
     - 🧠 **Episodic-to-Semantic Compaction**: When \`>10\` non-commit, non-summary entries older than \`14 days\` exist for the same feature, audit campaign, or recurring log stream (including \`test_entry\`, \`development_note\`, \`bug_fix\`, \`technical_note\`, \`project_decision\`, \`feature_implementation\`, \`other\`, \`personal_reflection\`, non-summary \`retrospective\`, or daily maintenance logs — while preserving entries carrying protected tags like \`keep\`), synthesize a single semantic \`retrospective\` or \`project_decision\` entry (pass multi-line Markdown bodies via plain-object \`context: { content }\`, never serialized JSON strings; omit raw historical file \`anchors\` and \`auto_context\` — or clear auto-extracted commit anchors via \`mj.admin.updateEntry({ entry_id: id, anchors: [], auto_index: false })\` — so synthesized baseline summaries never trigger false 14-day \`Decision conflicts:\` against newer active decisions) linked via \`evolves_from\` (tagged \`semantic-summary\`; do **NOT** tag synthesized compaction entries with \`session-summary\`, which is reserved for end-of-session 4-header retrospectives) and archive the raw fragments (\`is_archived: true\`, \`auto_index: false\`).
     - 🛡️ **Trust Calibration**: Preserve live audit-driven \`trust_score\` values (\`0.25\` baseline scaling toward \`1.00\` via \`mj.git.getAuditTrust\`, \`0.00\` on failed validation or open Critical findings); zero out \`validation_status: 'failed'\` entries with non-zero or invalid \`trust_score\` (\`trust_score !== 0\`), backfill missing/out-of-range \`trust_score\` when \`validation_status !== 'failed'\` against \`mj.git.getAuditTrust({ workspace_id })\`, and never inflate unaudited \`0.25\`–\`0.89\` commit narratives to \`0.90\`–\`1.00\`.
     - 💥 **Impact Calibration**: Calibrate impact scores (\`impact_score\` between \`0.30\`–\`0.80\` based on blast radius).
     - 🏷️ **Tag Consolidation & Significance**: Assign explicit \`significance_type\`, enrich empty/generic tag lists, split any whitespace-smashed multi-tag strings or colon-prefixed legacy tags via \`mj.admin.batchUpdateEntries\` (\`auto_index: false\`) so \`optimizeDatabase\` prunes the zero-usage dead tag rows, and merge synonymous tags globally via \`mj.admin.mergeTags({ source_tag, target_tag, workspace_id: '*' })\` (never iterate per-workspace to avoid "Tag not found" on subsequent scopes).
     - 🧹 **Noise Pruning, Auto-Prune, Vector, Physical SQLite & Team Parity**: Soft-delete zero-value transient noise (\`significanceType === null\`) via \`mj.admin.deleteEntry\`, run \`mj.admin.runAutoPrune(${autoPruneArg})\`, and verify \`mj.search.getVectorIndexStats({})\` (skipping if \`rebuildInProgress\` is \`true\`, otherwise rebuilding via \`mj.admin.rebuildVectorIndex({ workspace_id: '*', background: true })\` — or CLI \`memory-journal-mcp admin rebuild-index --all-workspaces\` — on count drift or \`formatVersionStale: true\` for large corpora >1,000 entries to stay within the 30s Code Mode worker timeout; only pass synchronous \`mj.admin.rebuildVectorIndex(${autoPruneArg})\` on small corpora). When \`teamDatabase.configured\` is \`true\`, enumerate Team DB entries per registered project using bounded \`Promise.all\` batches (\`const { projects = {} } = await mj.admin.listProjects({}); const entriesList = Object.entries(projects); for (let i = 0; i < entriesList.length; i += 6) { await Promise.all(entriesList.slice(i, i + 6).map(([ws, cfg]) => mj.team.teamGetRecent({ workspace_id: ws, project_number: cfg.project_number, limit: 200 }))); }\` — **never** pass \`workspace_id: '*'\` to \`teamGetRecent\`/\`teamGetStatistics\`/\`teamListTags\`/\`teamGetEntryById\` or probe sequential entry IDs across workspaces), link unlinked team entries (\`mj.team.teamLinkEntries\`) and prune stale/erroneous team edges (\`mj.team.teamUnlinkEntries\`, concrete scope only — never \`workspace_id: '*'\`) within the same project, merge duplicate team tags (\`mj.team.teamMergeTags\`) if needed, prune Team DB via \`mj.admin.runAutoPrune({ workspace_id: '*', target: 'team' })\`, and verify \`mj.team.teamGetVectorIndexStats({})\` (skipping if \`rebuildInProgress\` is \`true\`, otherwise rebuilding via \`mj.team.teamRebuildVectorIndex({ workspace_id: '*', background: true })\` — or CLI \`--team --all-workspaces\` — on count drift or \`formatVersionStale: true\` on large corpora, or \`${autoPruneArg}\` on small corpora). Finish (after any background rebuild completes) by calling \`mj.admin.optimizeDatabase({ target: 'both', vacuum: 'auto' })\` to run \`PRAGMA integrity_check\`, \`PRAGMA foreign_key_check\`, dead-tag pruning, stale vector cleanup, FTS5 \`optimize\`, \`PRAGMA optimize\`, \`wal_checkpoint(TRUNCATE)\`, and conditional \`VACUUM\` (with automatic post-\`VACUUM\` WAL truncation).
3. **Subagent Batch Parallelization & Strict Isolation**:
   - Delegate domain project workloads to parallel subagents using the host's subagent delegation tool (inheriting the active model).
   - **Strict Isolation**: Subagents MUST NEVER write files to project directories; all scratch files must be saved in \`<scratch_dir>\` (a temporary directory outside the repository).
4. **Parent Agent Resource Reclamation Guarantee**:
   - As soon as each subagent reports completion, the parent agent MUST immediately terminate it using the host's subagent lifecycle tool to free system resources.

---

${mandatoryReport}`
}

function parseOptimizePromptArgs(rawArgs: Record<string, string>): {
    lookback: number
    targetProject: string | undefined
    autoRun: boolean
    mode: string
    targetDimension: string
    isAutonomousFull: boolean
    entryLimit: number
} {
    const lookbackRes = optimizeJournalArgsSchema.shape.lookback.safeParse(rawArgs['lookback'])
    const lookback = lookbackRes.success ? lookbackRes.data : 10
    const projectRes = optimizeJournalArgsSchema.shape.project.safeParse(rawArgs['project'])
    const rawTargetProject = projectRes.success ? projectRes.data : undefined
    const targetProject =
        rawTargetProject !== undefined && rawTargetProject !== ''
            ? sanitizePromptTarget(rawTargetProject)
            : undefined
    const autoRunRes = optimizeJournalArgsSchema.shape.autoRun.safeParse(rawArgs['autoRun'])
    const autoRun = autoRunRes.success ? autoRunRes.data : false
    const modeRes = optimizeJournalArgsSchema.shape.mode.safeParse(rawArgs['mode'])
    const mode = modeRes.success ? modeRes.data : 'full'
    const dimRes = optimizeJournalArgsSchema.shape.targetDimension.safeParse(
        rawArgs['targetDimension']
    )
    const targetDimension = dimRes.success ? dimRes.data : 'all'
    const isAutonomousFull = autoRun || mode === 'full'
    const limitRes = optimizeJournalArgsSchema.shape.limit.safeParse(rawArgs['limit'])
    const entryLimit =
        limitRes.success && limitRes.data !== undefined
            ? limitRes.data
            : isAutonomousFull
              ? 0
              : 500
    return {
        lookback,
        targetProject,
        autoRun,
        mode,
        targetDimension,
        isAutonomousFull,
        entryLimit,
    }
}

function buildOptimizePromptResponse(params: {
    mode: string
    targetDimension: string
    targetProject: string | undefined
    targetScope: { workspaceId: string; projectNumber?: number }
    entryLimit: number
    autoRun: boolean
    isAutonomousFull: boolean
    statsSnippet: string
    unverifiedSnippet: string
    mjProjectNumber: number | undefined
}): { messages: { role: 'user'; content: { type: 'text'; text: string } }[] } {
    const targetProjectText =
        params.targetProject !== undefined && params.targetProject !== ''
            ? ` | **Target Project**: \`${params.targetProject}\``
            : ''
    const limitDisplay =
        params.entryLimit === 0 ? '0 (Unlimited / All Time)' : String(params.entryLimit)
    const limitText = ` | **Entry Limit**: \`${limitDisplay}\``
    const autoRunText = params.autoRun ? ` | **Auto-Run**: \`true\`` : ''
    const executionBanner = buildExecutionBanner(params.isAutonomousFull, params.autoRun)
    const optionCHeading = params.isAutonomousFull
        ? '### Option C: Comprehensive Multi-Agent Domain Audit, Episodic Compaction & Noise Pruning (Executed Automatically in Full/AutoRun Mode)'
        : '### Comprehensive Multi-Agent Domain Audit & Noise Pruning (Presented to User for Choice)'
    const scanLoopCondition =
        params.entryLimit === 0
            ? 'for (let _page = 0; _page < 200; _page++)'
            : `while (processed < ${String(params.entryLimit)})`

    const standardsAndScripts = buildOptimizeStandardsAndScripts(
        params.targetProject,
        scanLoopCondition,
        params.mjProjectNumber
    )
    const workflowOptions = buildOptimizeWorkflowOptionsSection(
        params.targetDimension,
        optionCHeading,
        params.targetProject,
        limitDisplay,
        params.isAutonomousFull,
        params.targetScope
    )

    return {
        messages: [
            {
                role: 'user' as const,
                content: {
                    type: 'text' as const,
                    text: `# Journal Optimizer & Verification Workflow

You are executing the guided workflow for intelligently pruning, verifying, consolidating, and auditing the global memory journal database. Every operation uses soft-deletion or archival as a safe first pass.

**Requested Mode**: \`${params.mode}\` | **Quality Dimension**: \`${params.targetDimension}\`${targetProjectText}${limitText}${autoRunText}

${params.statsSnippet}

## Unverified Recent Entries
${markUntrustedContent(params.unverifiedSnippet)}

${executionBanner}

---

${standardsAndScripts}

---

${workflowOptions}
`,
                },
            },
        ],
    }
}

export function getOptimizerPromptDefinitions(): InternalPromptDef[] {
    return [
        {
            name: 'optimize-journal',
            description:
                "Guided database pruning, graph verification, episodic-to-semantic compaction, and multi-agent audit workflow. Optional arguments: `lookback` (Number of recent entries, default: 10), `limit` (Entry processing cap; pass `0` for unlimited across all history, default: 0 in full/autoRun mode or 500 in quick/targeted), `project` (Target project name or number, optional), `autoRun` (boolean, default: false), `mode` ('quick' | 'targeted' | 'full', default: 'full'), `targetDimension` ('unassigned' | 'relationships' | 'scores' | 'tags' | 'legacy-commits' | 'all', default: 'all').",
            icons: [ICON_PROMPT],
            capabilities: { requiresAdminScope: true },
            arguments: [
                {
                    name: 'lookback',
                    description: 'Number of recent entries to inspect for unverified status (default: 10)',
                    required: false,
                },
                {
                    name: 'limit',
                    description: 'Entry processing cap (0 = unlimited across all time, default: 0 in full/autoRun mode or 500 in quick/targeted)',
                    required: false,
                },
                {
                    name: 'project',
                    description: 'Target project name or number (omit to optimize all projects globally)',
                    required: false,
                },
                {
                    name: 'autoRun',
                    description: 'Set to "true" to execute all phases including Multi-Agent Domain Audit without interactive stopping',
                    required: false,
                },
                {
                    name: 'mode',
                    description: "Execution depth: 'quick' | 'targeted' | 'full' (default: 'full')",
                    required: false,
                },
                {
                    name: 'targetDimension',
                    description: "Quality dimension filter: 'unassigned' | 'relationships' | 'scores' | 'tags' | 'legacy-commits' | 'all' (default: 'all')",
                    required: false,
                },
            ],
            handler: (
                args: Record<string, string> | undefined,
                db: IDatabaseAdapter,
                _teamDb?: unknown,
                _github?: unknown,
                briefingConfig?: Partial<BriefingConfig>,
                runtime?: object | null
            ) => {
                // [INVARIANT] Parse each field independently so one invalid numeric/enum
                // option (e.g., lookback) never discards `project` scope or valid siblings.
                const rawArgs = args ?? {}
                const parsed = parseOptimizePromptArgs(rawArgs)
                const registry = resolveEffectiveProjectRegistry(
                    briefingConfig?.projectRegistry,
                    runtime,
                    briefingConfig?.allowedIoRoots
                )
                const targetScope = resolveOptimizeTargetScope(
                    parsed.targetProject,
                    registry,
                    rawArgs['project']
                )
                const statsSnippet = buildStatsSnippet(db, targetScope.workspaceId, targetScope.projectNumber)
                const unverifiedSnippet = buildUnverifiedSnippet(
                    db,
                    parsed.lookback,
                    targetScope.workspaceId,
                    targetScope.projectNumber
                )
                const mjRegistryKey = exactRegistryKey('memory-journal-mcp', registry)
                const mjProjectNumber = mjRegistryKey !== undefined ? registry?.[mjRegistryKey]?.project_number : undefined

                return buildOptimizePromptResponse({ ...parsed, targetScope, statsSnippet, unverifiedSnippet, mjProjectNumber })
            },
        },
        ...getCmsSupervisorPromptDefinitions(),
    ]
}
