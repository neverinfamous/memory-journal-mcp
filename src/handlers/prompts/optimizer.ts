/**
 * Memory Journal MCP Server - Optimizer Prompt Definitions
 * [BOUNDARY] Requires admin scope (`requiresAdminScope: true`) and defaults to
 * cross-workspace (`'*'`) reads when `project` is omitted.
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
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { markUntrustedContent } from '../../utils/security-utils.js'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { coerceNumber } from '../../utils/query-helpers.js'
import { getCmsSupervisorPromptDefinitions } from './cms-supervisor.js'
import {
    buildOptimizeStandardsAndScripts,
    buildOptimizeWorkflowBody,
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
        (val) => {
            if (typeof val !== 'string') return val
            const trimmed = val.trim().toLowerCase()
            return trimmed === '' ? undefined : trimmed
        },
        z.enum(['quick', 'targeted', 'full']).optional().default('full')
    ),
    targetDimension: z.preprocess(
        (val) => {
            if (typeof val !== 'string') return val
            const trimmed = val.trim().toLowerCase()
            return trimmed === '' ? undefined : trimmed
        },
        z
            .enum(['unassigned', 'relationships', 'scores', 'tags', 'legacy-commits', 'all'])
            .optional()
            .default('all')
    ),
}).strict()

// [BOUNDARY] Validates rawProjectArg alongside targetProject because sanitizePromptTarget
// strips control characters and truncates oversized strings prior to scope resolution.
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

function buildExecutionBanner(
    isAutonomousFull: boolean,
    autoRun: boolean,
    targetProject: string | undefined,
    limitDisplay: string
): string {
    if (isAutonomousFull) {
        const hasProject = targetProject !== undefined && targetProject !== ''
        const scopePhrase = hasProject
            ? `project \`${fenceNonCanonicalRefOrKey(targetProject)}\``
            : `ALL projects (\`workspace_id: '*'\`)`
        const entryPhrase =
            limitDisplay === '0 (Unlimited / All Time)'
                ? 'ALL historical entries'
                : `up to \`${limitDisplay}\` entries`
        const hitlLine = autoRun
            ? `> - **DO NOT** pause to ask the user for confirmation, approval, or thoroughness preferences.
> - **Data-Plane First**: Mutate SQLite and Vector Index via MCP tools only and skip builds/tests during database curation.
> - **Post-Run Closed-Loop Self-Improvement**: After curation, trace Phase 1–3 data/ledger/graph/hook anomalies upstream:
>   - Ship fail-closed prevention fixes and regression tests on clean unlocked repos.
>   - Refine BOTH this \`optimize-journal\` prompt AND its executing automation/sidecar prompt (plus docs/instructions) using targeted validation (skipping builds/tests for data/markdown-only edits).`
            : `> - **Full-Depth Curation**: Execute Option A, Option B, AND Option C continuously (\`limit: ${limitDisplay}\`) using soft-deletion/archival as a safe first pass.
> - **Interactive Closed-Loop HITL**: After curation, present **Prompt & Automation Self-Improvement Proposals (\`AP1\`–\`APn\` / \`SP1\`–\`SPn\`)** for \`optimize-journal\`, its sidecar prompt, and docs — awaiting approval before editing repo files.
>   - Re-run targeted validation and rebuild/restart MCP if prompt handlers change.`
        return `> [!IMPORTANT]
> **${autoRun ? 'UNATTENDED ' : ''}FULL-DEPTH EXECUTION PROTOCOL (\`CMS-02\` NREM CONSOLIDATION — MANDATORY)**:
> \`mode: 'full'\` or \`autoRun: true\` is active. You MUST **execute all phases (Option A, Option B, AND Option C / Comprehensive Multi-Agent Domain Audit, Episodic-to-Semantic Compaction, Tag Consolidation & Graph Defrag)** continuously across ${scopePhrase} and ${entryPhrase} without stopping.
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

function buildMandatoryReportSection(isAutonomousFull: boolean, autoRun: boolean): string {
    const reportIntro = isAutonomousFull
        ? autoRun
            ? 'Every execution report MUST follow this exact 5-part Markdown layout (omit the Reference Parameters Addendum in unattended `autoRun` mode):'
            : 'Every execution report MUST follow this exact 5-part Markdown layout (omit the Reference Parameters Addendum in `full` mode):'
        : 'Every execution report MUST follow this exact 5-part Markdown layout plus the Reference Parameters Addendum:'
    const part5Lead = autoRun
        ? '- Proactive code, prompt, schema, instruction, documentation, or sidecar improvements implemented on clean unlocked repos (local commit SHAs + Targeted Code-vs-Docs Gate results, or `"No code/doc edits required"`).'
        : '- **Prompt & Automation Self-Improvement Proposals (`AP1`–`APn` / `SP1`–`SPn`)** awaiting user approval before editing repo files (or `"No code/doc edits required"`).'
    const parts4And5 = isAutonomousFull
        ? `4. **Executed Consolidation Phases (All Enabled by Default)**:
   - Phase 1 (Safety Backups & Retention): backup filenames, sizes, and retention count (Personal + Team when configured).
   - Phase 2 (Ground-Truth Verification, Staleness Sweep & 7-Dimension Calibration):
     - Git/GitHub verification, anchors checked/valid/stale/invalidated (+ 1-hop \`impacted_entries\`), and 14-day \`Decision conflicts:\` reconciled.
     - Audit-trust ledger hygiene (rogue \`audit_kind\` slugs, scope mismatches, active \`critical_blocker\` workspaces), normalized types, and batch enrichment counts.
   - Phase 3 (Parallel Domain Audit, Episodic Compaction, Graph Defrag, Global Tag Merge & Auto-Prune):
     - Workspace subagent partitioning/termination, semantic summaries & archived fragments, graph links/unlinks, global tag merges, auto-prune counts, and Team DB parity.
5. **Closed-Loop Self-Improvement & CMS-04 Handoff**:
   ${part5Lead}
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
1. **Global Database Health & Resource Metrics**: Summary of total entries (active vs archived), unique tags, active relationships & avg density, relationship types breakdown, orphan count & %, and DB/Vector Index health (Personal + Team when configured).
   - **SQLite Physical Maintenance** (\`mj.admin.optimizeDatabase({ target: 'both', vacuum: 'auto' })\`): Personal + Team \`integrity_check\`, \`foreign_key_check\`, dead tags pruned, stale vectors cleaned, FTS5/\`PRAGMA optimize\`, WAL truncate status, \`VACUUM\` executed or skipped reason, and DB size before/after.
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
    autoRun: boolean,
    targetScope?: { workspaceId: string; projectNumber?: number }
): string {
    return buildOptimizeWorkflowBody({
        targetDimension,
        optionCHeading,
        targetProject,
        limitDisplay,
        autoPruneArg: formatAutoPruneScopeArg(targetScope ?? targetProject),
        mandatoryReport: buildMandatoryReportSection(isAutonomousFull, autoRun),
    })
}

const ALLOWED_OPTIMIZE_PROMPT_KEYS = new Set(Object.keys(optimizeJournalArgsSchema.shape))

function parseOptimizePromptArgs(rawArgs: Record<string, string>): {
    lookback: number
    targetProject: string | undefined
    autoRun: boolean
    mode: string
    targetDimension: string
    isAutonomousFull: boolean
    entryLimit: number
} {
    for (const key of Object.keys(rawArgs)) {
        if (!ALLOWED_OPTIMIZE_PROMPT_KEYS.has(key)) {
            throw new ValidationError(
                `Unknown argument '${fenceNonCanonicalRefOrKey(sanitizePromptTarget(key).slice(0, 64))}' for optimize-journal prompt.`
            )
        }
    }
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
    // [INVARIANT] Blank/omitted mode resolves to schema default `'full'`; invalid non-empty
    // values fail safe to bounded `'quick'` so typos never escalate to unbounded `'full'`.
    const modeRes = optimizeJournalArgsSchema.shape.mode.safeParse(rawArgs['mode'])
    const mode = modeRes.success ? modeRes.data : 'quick'
    const dimRes = optimizeJournalArgsSchema.shape.targetDimension.safeParse(
        rawArgs['targetDimension']
    )
    const targetDimension = dimRes.success ? dimRes.data : 'all'
    const isAutonomousFull = autoRun || mode === 'full'
    const rawLimit = rawArgs['limit']
    const hasExplicitLimit = typeof rawLimit === 'string' && rawLimit.trim() !== ''
    const limitRes = optimizeJournalArgsSchema.shape.limit.safeParse(rawLimit)
    const entryLimit =
        limitRes.success && limitRes.data !== undefined
            ? limitRes.data
            : hasExplicitLimit
              ? 500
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
            ? ` | **Target Project**: \`${fenceNonCanonicalRefOrKey(params.targetProject)}\``
            : ''
    const limitDisplay = params.entryLimit === 0 ? '0 (Unlimited / All Time)' : String(params.entryLimit)
    const executionBanner = buildExecutionBanner(params.isAutonomousFull, params.autoRun, params.targetProject, limitDisplay)
    const optionCHeading = params.isAutonomousFull
        ? '### Option C: Comprehensive Multi-Agent Domain Audit, Episodic Compaction & Noise Pruning (Executed Automatically in Full/AutoRun Mode)'
        : '### Comprehensive Multi-Agent Domain Audit & Noise Pruning (Presented to User for Choice)'
    const scanLoopCondition =
        params.entryLimit === 0 ? 'for (let _page = 0; _page < 200; _page++)' : `while (processed < ${String(params.entryLimit)})`
    const standardsAndScripts = buildOptimizeStandardsAndScripts(params.targetProject, scanLoopCondition, params.mjProjectNumber)
    const workflowOptions = buildOptimizeWorkflowOptionsSection(
        params.targetDimension, optionCHeading, params.targetProject, limitDisplay, params.isAutonomousFull, params.autoRun, params.targetScope
    )

    return {
        messages: [
            {
                role: 'user' as const,
                content: {
                    type: 'text' as const,
                    text: `# Journal Optimizer & Verification Workflow

You are executing the guided workflow for intelligently pruning, verifying, consolidating, and auditing the global memory journal database. Every operation uses soft-deletion or archival as a safe first pass.

**Requested Mode**: \`${params.mode}\` | **Quality Dimension**: \`${params.targetDimension}\`${targetProjectText} | **Entry Limit**: \`${limitDisplay}\`${params.autoRun ? ' | **Auto-Run**: `true`' : ''}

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
                'Guided database pruning, graph verification, episodic-to-semantic compaction, and multi-agent audit workflow.',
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
