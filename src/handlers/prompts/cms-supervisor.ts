/**
 * Memory Journal MCP Server - CMS REM Meta-Cognitive Supervisor Prompt Definitions
 * [BOUNDARY] Requires admin scope (`requiresAdminScope: true`) and strict argument validation;
 * intentionally performs cross-workspace (`'*'`) reads with graceful fallback on DB errors.
 *
 * Prompts: cms-rem-supervisor
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef, PromptMessage } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import { exactRegistryKey } from '../../utils/write-scope.js'
import { markUntrustedContent } from '../../utils/security-utils.js'
import { sanitizeDisplayIdentifier } from '../resources/fencing-helpers.js'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'

function parseSupervisorLookbackHours(val: unknown): unknown {
    if (val === undefined) return undefined
    if (typeof val === 'number') return val
    if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed === '') return undefined
        if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && String(parsed) === trimmed) return parsed
        }
    }
    return val
}

function parseSupervisorBoolean(val: unknown): unknown {
    if (val === undefined) return undefined
    if (typeof val === 'boolean') return val
    if (typeof val === 'string') {
        const normalized = val.trim().toLowerCase()
        if (normalized === '') return undefined
        if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
            return true
        }
        if (
            normalized === 'false' ||
            normalized === '0' ||
            normalized === 'no' ||
            normalized === 'off' ||
            normalized === 'disabled'
        ) {
            return false
        }
    }
    return val
}

const cmsSupervisorArgsSchema = z
    .object({
        lookbackHours: z.preprocess(
            parseSupervisorLookbackHours,
            z.number().int().min(1).max(168).optional().default(24)
        ),
        autoRestore: z.preprocess(parseSupervisorBoolean, z.boolean().optional().default(true)),
    })
    .strict()

function fetchLatestNremSnippet(db: IDatabaseAdapter): string {
    try {
        const searchRes = db.searchEntries('', {
            tags: ['database-optimizer'],
            limit: 1,
            workspaceId: '*',
        })
        const latest = searchRes.entries[0]
        if (latest !== undefined) {
            return `ID: #${String(latest.id)} | Timestamp: ${latest.timestamp} | Type: ${latest.entryType} | Tags: ${latest.tags.join(', ')}\n${latest.content.slice(0, 1200)}`
        }
        return '_No recent CMS-02 / database-optimizer entry found._'
    } catch (error: unknown) {
        logger.warning('CMS supervisor could not read the latest NREM entry', {
            error: error instanceof Error ? error.message : String(error),
        })
        return '_Latest NREM entry query failed._'
    }
}

function fetchDeletedEntriesSnapshot(db: IDatabaseAdapter, lookbackHours: number): string {
    try {
        const deletedRes = db.getDeletedEntries({ limit: 25, workspaceId: '*' })
        if (deletedRes.entries.length === 0) {
            return `_No soft-deleted entries found (lookback window: ${String(lookbackHours)}h)._`
        }
        const cutoffMs = Date.now() - lookbackHours * 3600_000
        let flaggedDeletionsCount = 0
        const rows = deletedRes.entries.map((e) => {
            const isHighValue =
                e.significanceType !== null ||
                (e.impactScore !== undefined && e.impactScore >= 0.5)
            const deletedMs =
                e.deletedAt !== undefined && e.deletedAt !== null ? Date.parse(e.deletedAt) : NaN
            // [INVARIANT] Unparseable/missing deletedAt fails open into the lookback window so high-value deletions are never silently skipped.
            const inWindow = Number.isNaN(deletedMs) || deletedMs >= cutoffMs
            if (isHighValue && inWindow) flaggedDeletionsCount++
            const flag = isHighValue
                ? inWindow
                    ? '⚠️ [HIGH-VALUE CANDIDATE FOR RESTORE] '
                    : '⏳ [OUTSIDE LOOKBACK WINDOW] '
                : ''
            return `${flag}ID: #${String(e.id)} | Type: ${e.entryType} | Significance: ${String(e.significanceType)} | Impact: ${String(e.impactScore)} | DeletedAt: ${String(e.deletedAt)}\nSnippet: ${e.content.slice(0, 140)}`
        })
        return (
            `Total Soft-Deleted Count: ${String(deletedRes.count)} (Lookback Window: ${String(lookbackHours)}h | Flagged High-Value in window: ${String(flaggedDeletionsCount)})\n` +
            rows.join('\n---\n')
        )
    } catch (error: unknown) {
        logger.warning('CMS supervisor could not read soft-deleted entries', {
            error: error instanceof Error ? error.message : String(error),
        })
        return '_Soft-deleted entry query failed._'
    }
}

interface CmsSupervisorPromptParams {
    lookbackHours: number
    autoRestore: boolean
    totalEntries: number | string
    orphanCount: number | string
    latestNremSnippet: string
    deletedSnippet: string
    supervisorProjectLabel: string
    supervisorProjectField: string
}

const CMS_SUPERVISOR_PHASE_B_AND_C = `### Phase B — Cross-Run Experience, Telemetry Mining & Closed-Loop Self-Improvement
1. Inspect \`logs/agent-issues.jsonl\` and \`logs/mcp-audit.jsonl\` (ignoring \`useTestDb: true\` entries from \`use_test_db: true\` test calls) for recurring tool validation failures, parameter hallucinations, or unhandled edge cases.
   - When reproducing telemetry payloads in committed \`tests/\`, always replace real \`session_id\` / \`sessionId\` UUIDs and workspace names with synthetic placeholders like \`00000000-0000-4000-8000-000000000001\` and \`'test-ws'\`.
2. Review the **Root-Cause Investigation** section of the latest \`CMS-02\` maintenance entry and recent \`session-summary\` \`## Unfinished / Blocked\` sections across projects.
3. Follow the **Two-Tier Healing Hierarchy** — **Prevent** first (coerce, normalize, or alias hallucinatory inputs seamlessly), **Mitigate** only when safe inference risks data loss (throw pre-validation error prefixed verbatim with \`🛠️ AUTONOMOUS HEALING: \`) — across the **6 Architectural Healing Layers**:
   - **Layer 1**: Zod \`.describe()\` hints and \`src/constants/instructions/markdown/*.md\` compiled via \`pnpm run generate:instructions\` (never edit auto-generated instruction \`.ts\` outputs directly; preserve per-response 128-bit \`<untrusted_remote_content_<32-hex>>\` nonce fencing across tools, resources, prompts, and Code Mode).
   - **Layer 2**: Dispatcher normalizers (\`hallucination-healer.ts\`, \`group-factory.ts\`, param normalizers) for \`snake_case\`/\`camelCase\`, coercion, and defaults.
   - **Layer 3**: Sandbox proxies (\`worker-api-proxy.ts\`, \`worker-result-proxy.ts\`, \`namespace-shims.ts\`) for missing \`await\` and safe fallbacks.
   - **Layer 4**: \`METHOD_ALIASES\` (\`src/codemode/constants/method-aliases.ts\`) obeying the same-group resolution invariant (every alias resolves to a real method in its own group, except explicit cross-group healing aliases redirected by \`worker-api-proxy-core.ts\` via \`methodToGroup\` when healing is enabled).
   - **Layer 5**: CLI synonyms, catch-all args, and \`addHelpText\` guardrails.
   - **Layer 6**: Native tools first, verify apparent line-shift type errors with \`pnpm run typecheck\`, and never pass \`-CommandType Application\` to \`Get-Command\` under PowerShell proxy functions (on Windows PowerShell hosts).
4. **Closed-Loop Self-Improvement**: Beyond logged telemetry failures, proactively apply deterministic bug fixes and workflow/prompt/tool/schema/instruction optimizations noticed during the run.
   - Eligible surfaces include this \`cms-rem-supervisor\` prompt, \`optimize-journal\`, client automation configs, and connected docs on clean unlocked repositories (never touch foreign WIP).
5. **Only when impacted by Phase A/B findings**, check and update \`memory-journal-mcp\` documentation when schemas, tools, Code Mode aliases, CLI flags, prompts, or supervisor rules change:
   - *Core docs*: \`AGENT_README.md\`, \`README.md\`, \`DOCKER_README.md\` (strictly \`< 25,000\` UTF-8 bytes), and \`SECURITY.md\`.
   - *Bundled skills*: \`skills/{memory-journal-mcp,opentelemetry,datadog}/SKILL.md\` (datadog sub-skills are vendored read-only; edit only its root \`SKILL.md\` and \`NOTICE.md\`).
   - *Generated files*: \`src/constants/instructions/markdown/*.md\` via \`pnpm run generate:instructions\` and \`test-server/code-map.md\` via \`pnpm run generate:code-map\`.
   - *Reference & wiki*: \`test-server/tool-reference.md\`, \`test-server/prompts-reference.md\`, and affected wiki pages including \`Automations.md\`.

### Phase C — Batched Adaptation & Targeted Single-Pass Validation Gate
> [!IMPORTANT]
> **LOAD OPTIMIZATION INVARIANT (DIRTY-TREE CONDITIONAL SINGLE-PASS VALIDATION GATE)**:
> Full-suite validation is reserved for interactive audits, \`prepublishOnly\`, and CI. Automated \`CMS-04\` runs MUST skip validation when clean/docs-only and run **targeted-only** checks when code or instructions changed.
> **PRE-FLIGHT BASELINE**: Capture uncommitted files (via \`mj.git.getCommitHistory({ uncommitted: true })\` or \`git diff --name-only\`) and active \`vitest\`/\`playwright\`/\`tsc\` processes before editing.
> **CONCURRENT-AGENT ISOLATION & HITL GUARDRAIL**: Never overwrite or stage foreign WIP files from another active session. Do NOT modify executable source code or global environment files without explicit user approval unless running in an explicitly approved autonomous maintenance session.

1. Record the pre-flight baseline of already-uncommitted files, then apply all approved code, schema, prompt, or documentation fixes in a single cohesive batch without touching foreign WIP files.
2. Re-check working tree status against the pre-flight baseline (\`mj.git.getCommitHistory({ uncommitted: true })\`, or standalone Git diff/status excluding pre-existing WIP).
3. **If \`0\` files were modified/added by this \`CMS-04\` run**:
   - **SKIP** \`lint\`, \`typecheck\`, \`build\`, \`pnpm exec vitest run\`, and \`pnpm exec playwright test\` completely! Proceed directly to step 5 / Phase D.
4. **If \`>= 1\` files were modified by this \`CMS-04\` run**:
   - **Docs/markdown-only edits** (no \`src/\`, \`scripts/\`, or \`tests/\` code touched): skip \`build\`/\`vitest\`/\`playwright\` completely and commit explicit paths with \`--validation none\`.
   - **Code, test, or instruction edits**: terminate stalled audit subagents (via the host's subagent lifecycle tool), verify no competing \`vitest\`, \`playwright\`, or \`tsc\` process is active, and run the **Targeted Single-Pass Gate strictly sequentially once** (never concurrently; never run full test suites, \`pnpm run test:e2e\`, \`pretest:e2e\`, or \`update-badges.ts\`):
     1. Targeted \`pnpm exec eslint <modified-files>\`
     2. \`pnpm run typecheck\`
     3. Targeted \`pnpm exec vitest run <affected-test-files>\`
     4. **ONLY when runtime \`src/\` or markdown instructions changed**: \`pnpm run build\` (restart the MCP server after \`dist/\` rebuilds), then \`pnpm exec playwright test --workers=1 <affected-e2e-specs>\` (clean up orphaned test/browser processes after \`vitest\`/\`playwright\`, preserving the test exit code)
   - Commit **ONLY explicit paths modified by this \`CMS-04\` run** (never \`git add .\` or \`--add .\`) via \`commit.ts\` (\`--add <changed_files>\`) in hook-guarded workspaces, or explicit \`git commit -m "fix(cms): <summary>" -- <changed_files>\` in standalone hosts.
5. If any wiki pages (e.g., \`Automations.md\`, \`Prompts.md\`, \`Tools.md\`) or client automation configs (\`AGENTS.md\`, \`sidecars/\`) were improved, commit those explicit changes separately in their respective repositories.`

function buildCmsSupervisorText(params: CmsSupervisorPromptParams): string {
    return `# CMS-04: REM Meta-Cognitive Supervisor & Self-Adaptation Workflow

You are executing the **REM Meta-Cognitive Supervisor (\`CMS-04\`)** workflow across the global memory journal ecosystem.
**Lookback Window**: \`${String(params.lookbackHours)}h\` | **Auto-Restore High-Value Deletions**: \`${String(params.autoRestore)}\`
**Active Global Entries**: \`${String(params.totalEntries)}\` | **Current Orphans**: \`${String(params.orphanCount)}\`

## Latest NREM Consolidation (\`CMS-02\`) Report Snapshot
${markUntrustedContent(params.latestNremSnippet)}

## Recent Soft-Deleted Entries Audit
${markUntrustedContent(params.deletedSnippet)}

---

## Execution Protocol (Execute All 4 Phases Without Stopping)

### Phase A — Post-NREM Supervisor Audit & Safety Rollback
1. **Verify \`CMS-02\` Pruning Safety**:
   - Run the inspection pass with \`readonly: true\` on \`mj_execute_code\`: inspect the recent soft-deleted entries above (or query \`await mj.search.listDeletedEntries({ limit: 50, workspace_id: '*' })\` and \`await mj.admin.searchAuditLog({ limit: 100, category: 'write' })\`).
   - Flag any soft-deleted entry from the last \`${String(params.lookbackHours)}h\` with \`significanceType !== null\`, \`impactScore >= 0.5\`, or active relationships (excluding documented intentional duplicate/test deletions in the latest \`CMS-02\` handoff notes; do not call \`mj.relationships.getRelationships\` on soft-deleted IDs, as it returns \`Entry not found\`).
     - ${params.autoRestore ? `When flagged (\`autoRestore\` is on): run a separate non-\`readonly\` write call (omitting top-level \`workspace_id: '*'\`) to **immediately restore it** via \`await mj.admin.restoreEntry({ entry_id, workspace_id: entryWorkspaceId })\` and record the false-positive pruning pattern.` : `When flagged (\`autoRestore\` is off): **do NOT restore it automatically**; list it as a restore candidate with its id, workspace, and reason, and record the false-positive pruning pattern for user review.`}
2. **Global Invariant Verification**:
   - Confirm \`0\` unassigned (\`workspaceId === 'default'\` or \`projectNumber <= 0\`) entries exist across \`workspace_id: '*'\` via \`mj.core.getRecentEntries({ workspace_id: 'default', limit: 50 })\` and cursor-paginated \`mj.core.getRecentEntries({ workspace_id: '*', limit: 100 })\`.
   - Never call \`search_entries\` without a \`query\` or non-default filter.
     - *Fetching tagged summaries*: Filter by \`tags\` via \`searchEntries({ tags: [...], workspace_id: '*', compact: true, max_content_bytes: 1200 })\` (or filter \`getRecentEntries({ workspace_id: '*', limit: 200 })\` in JS, since \`query\` ranks by relevance before \`limit\`).
   - Spot-check any unresolved \`Decision conflicts:\` in \`memory://briefing/memory-journal-mcp\` for missed or false \`evolves_from\`/\`resolved\` supersession links.
   - Check vector index parity via \`await mj.search.getVectorIndexStats({})\`:
     - *Drift threshold*: Trigger a rebuild when \`!rebuildInProgress\` and (\`formatVersionStale\` is true or \`Math.abs(totalEntries - itemCount) > Math.max(25, Math.ceil(totalEntries * 0.01))\`).
     - *Rebuild execution*: Run \`await mj.admin.rebuildVectorIndex({ workspace_id: '*', background: true })\` in a separate non-\`readonly\` call (omit top-level \`workspace_id: '*'\`), or CLI \`memory-journal-mcp admin rebuild-index --all-workspaces\` for corpora \`>1,000\` entries.

${CMS_SUPERVISOR_PHASE_B_AND_C}

### Phase D — Telemetry Cleanup & Supervisor Journal Entry
1. If \`logs/agent-issues.jsonl\` contained issues that were resolved and validated in Phase C, truncate it safely in-place via \`node -e "require('node:fs').truncateSync('logs/agent-issues.jsonl', 0)"\` (never unlink or use shell \`Clear-Content\` while the server holds the file handle).
2. Log the completed supervisor run in \`memory-journal-mcp\` (${params.supervisorProjectLabel}, Personal DB — omit \`share_with_team\`) using \`mj.core.createEntry\` with:
   - \`workspace_id: 'memory-journal-mcp'\`, ${params.supervisorProjectField}
   - \`entry_type: 'maintenance'\`
   - \`significance_type: 'milestone'\`
   - \`tags: ['cms', 'cms-04-rem-supervisor', 'meta-learning', 'maintenance']\`
   - \`trust_score\` grounded in live \`mj.git.getAuditTrust({ workspace_id: 'memory-journal-mcp' })\` (never hardcoded \`1.0\`), \`impact_score: 0.6\`, \`validation_status: 'passed'\`
   - Link via \`relationships: [{ targetId: <prior_cms04_id>, relationType: 'evolves_from' }, { targetId: <latest_cms02_id>, relationType: 'references' }]\` (or top-level \`evolves_from\` and \`references\` fields).
`
}

function parseCmsSupervisorArgs(rawArgs: Record<string, string>): {
    lookbackHours: number
    autoRestore: boolean
} {
    for (const key of Object.keys(rawArgs)) {
        if (key !== 'lookbackHours' && key !== 'autoRestore') {
            const safeKey = sanitizeDisplayIdentifier(key, 64)
            throw new ValidationError(
                `Unexpected argument '${safeKey}' for cms-rem-supervisor prompt. Allowed: lookbackHours, autoRestore.`
            )
        }
    }
    const lookbackRes = cmsSupervisorArgsSchema.shape.lookbackHours.safeParse(rawArgs['lookbackHours'])
    if (!lookbackRes.success) {
        const safeVal = sanitizeDisplayIdentifier(String(rawArgs['lookbackHours']), 64)
        throw new ValidationError(
            `Invalid lookbackHours value '${safeVal}'. Expected an integer between 1 and 168.`
        )
    }
    const restoreRes = cmsSupervisorArgsSchema.shape.autoRestore.safeParse(rawArgs['autoRestore'])
    if (!restoreRes.success) {
        const safeVal = sanitizeDisplayIdentifier(String(rawArgs['autoRestore']), 64)
        throw new ValidationError(
            `Invalid autoRestore value '${safeVal}'. Expected boolean (true/false, on/off, yes/no, 1/0, disabled).`
        )
    }
    return {
        lookbackHours: lookbackRes.data,
        autoRestore: restoreRes.data,
    }
}

function handleCmsSupervisorPrompt(
    args: Record<string, string> | undefined,
    db: IDatabaseAdapter,
    briefingConfig?: Partial<BriefingConfig>,
    runtime?: object | null
): { messages: PromptMessage[] } {
    const { lookbackHours, autoRestore } = parseCmsSupervisorArgs(args ?? {})
    const registry = resolveEffectiveProjectRegistry(
        briefingConfig?.projectRegistry,
        runtime,
        briefingConfig?.allowedIoRoots
    )
    const mjKey = exactRegistryKey('memory-journal-mcp', registry)
    const mjProjectNumber = mjKey !== undefined ? registry?.[mjKey]?.project_number : undefined
    const supervisorProjectLabel =
        mjProjectNumber !== undefined
            ? `project #${String(mjProjectNumber)}`
            : 'its resolved registry `project_number` (via `memory://agent-context/memory-journal-mcp` or `mj.admin.listProjects()`)'
    const supervisorProjectField =
        mjProjectNumber !== undefined
            ? `\`project_number: ${String(mjProjectNumber)}\``
            : '`project_number: <resolved_project_number>`'
    const latestNremSnippet = fetchLatestNremSnippet(db)
    const deletedSnippet = fetchDeletedEntriesSnapshot(db, lookbackHours)

    let orphanCount: number | string = 'Unknown'
    let totalEntries: number | string = 'Unknown'
    try {
        totalEntries = db.getActiveEntryCount('*')
        orphanCount = db.getOrphanCount('*')
    } catch (err) {
        logger.debug('Could not read entry/orphan counts for CMS supervisor prompt', {
            module: 'CmsSupervisor',
            error: err instanceof Error ? err.message : String(err),
        })
    }

    return {
        messages: [
            {
                role: 'user' as const,
                content: {
                    type: 'text' as const,
                    text: buildCmsSupervisorText({
                        lookbackHours,
                        autoRestore,
                        totalEntries,
                        orphanCount,
                        latestNremSnippet,
                        deletedSnippet,
                        supervisorProjectLabel,
                        supervisorProjectField,
                    }),
                },
            },
        ],
    }
}

export function getCmsSupervisorPromptDefinitions(): InternalPromptDef[] {
    return [
        {
            name: 'cms-rem-supervisor',
            description:
                'REM Meta-Cognitive Supervisor & Self-Adaptation workflow (CMS-04). Audits recent NREM consolidation (CMS-02) mutations and soft-deletions, mines cross-run telemetry and unresolved blockers, and enforces the Dirty-Tree Conditional Single-Pass Validation Gate.',
            icons: [ICON_PROMPT],
            capabilities: { requiresAdminScope: true },
            arguments: [
                {
                    name: 'lookbackHours',
                    description: 'Hours to look back for CMS-02 maintenance entries and soft-deleted entries (default: 24)',
                    required: false,
                },
                {
                    name: 'autoRestore',
                    description: 'Set to "true" to automatically restore any high-significance entry erroneously soft-deleted (default: true)',
                    required: false,
                },
            ],
            handler: (
                args: Record<string, string> | undefined,
                db: IDatabaseAdapter,
                _teamDb?: IDatabaseAdapter,
                _github?: unknown,
                briefingConfig?: Partial<BriefingConfig>,
                runtime?: object | null
            ) => handleCmsSupervisorPrompt(args, db, briefingConfig, runtime),
        },
    ]
}
