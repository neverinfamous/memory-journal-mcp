/**
 * Memory Journal MCP Server - `adversarial-plan-review` prompt definition.
 * [INTENT] Portable shift-left design gates distilled from Big Four (code-quality, comments, performance, and security) audits.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef, PromptMessage } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import {
    AUDIT_PROMPT_REVISION,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
} from './adversarial-audit-factory.js'
import {
    buildAuditLanguageSection,
    type AuditLanguage,
} from './language-profiles/index.js'
import {
    planReviewArgsSchema,
    PLAN_REVIEW_ARGUMENTS,
    buildCopilotStep,
    sanitizeCopilotTarget,
    sanitizePromptTarget,
    buildPlanReviewPriorContextSection,
    buildSubagentProtocolGuidance,
    validateAdversarialPromptScope,
} from './adversarial-helpers.js'

export const PLAN_REVIEW_PROMPT_REVISION = AUDIT_PROMPT_REVISION

/** Review depth profiles controlling which dimensions receive full scrutiny. */
export type ReviewDepth = 'light' | 'standard' | 'deep'

/**
 * Review dimension definitions with weights.
 * Weights reflect relative importance in the scoring rubric.
 */
export const REVIEW_DIMENSIONS = [
    {
        dimension: 'Correctness',
        weight: 3,
        focus: 'Logic errors, edge cases, race conditions, error handling gaps, incorrect assumptions about existing APIs',
    },
    {
        dimension: 'Security',
        weight: 3,
        focus: 'Injection vectors, auth/authz gaps, data boundary validation, secret handling, input sanitization',
    },
    {
        dimension: 'Performance',
        weight: 2,
        focus: 'Algorithmic complexity, unnecessary allocations, N+1 queries, missing caching opportunities, hot-path impact',
    },
    {
        dimension: 'Maintainability',
        weight: 2,
        focus: 'Coupling, cohesion, single-responsibility violations, naming clarity, testability, documentation debt',
    },
    {
        dimension: 'Completeness',
        weight: 1,
        focus: 'Missing tests, missing docs, migration gaps, rollback strategy, monitoring/observability',
    },
] as const

export function buildDimensionsTable(depth: ReviewDepth): string {
    const dimensionsToInclude =
        depth === 'light'
            ? REVIEW_DIMENSIONS.filter(
                  (d) => d.dimension === 'Correctness' || d.dimension === 'Security'
              )
            : REVIEW_DIMENSIONS

    const header = '| Dimension | Weight | Focus Areas |\n| --- | --- | --- |'
    const rows = dimensionsToInclude
        .map((d) => `| **${d.dimension}** | ${String(d.weight)} | ${d.focus} |`)
        .join('\n')

    const maxScore = dimensionsToInclude.reduce((sum, d) => sum + d.weight * 5, 0)
    const totalWeight = dimensionsToInclude.reduce((sum, d) => sum + d.weight, 0)

    let table = `${header}\n${rows}\n\nMax weighted score: ${String(maxScore)} (${String(totalWeight)} total weight × 5 max)`

    if (depth === 'deep') {
        table +=
            '\n\n**Deep review extensions:** Evaluate API backward compatibility, 6-month migration durability, and cross-project impact.'
    }

    return table
}

const MCP_SERVER_BLAST_RADIUS_GATE = `- **Conditional MCP Server Gate (MCP Targets Only)**:
  - *Activation*: Apply **only** when target manifests declare an MCP server (\`@modelcontextprotocol/*\`, \`mcp\`, \`rmcp\`, or MCP server entrypoints); skip with zero findings otherwise.
  - *Tools/Schemas & Prompts*: Trace tool/group filters, annotations (\`openWorldHint\`), relaxed SDK vs. strict handler schemas & error-mixin \`outputSchema\`, zero-arg vs. \`.optional()\` prompt \`argsSchema\`, and \`ResourceTemplate\` validation.
  - *Transport, Sandbox & Sessions*: Trace \`stdio\` stdout JSON-RPC purity, CLI/worker/sandbox bundle isolation & readonly/RPC caps, stateful/stateless HTTP sessions, \`notifications/progress\` flush, \`resources/subscribe\` quotas, and cache/skill metadata.
  - *Storage, Logging & Codegen*: Trace optional native/DB extension probes & degradation, \`O_NOFOLLOW\`/\`0o600\` JSONL rotation & snapshot pruning, and instruction/code-map/test generators + metrics docs.`

function buildShiftLeftDesignGates(depth: ReviewDepth): string {
    const coreGates = `#### Shift-Left Design Gates
- **Correctness & Code Quality**:
  - *Structural parsing over fragile regexes*: Reject multi-token/nested regexes or joined argv strings for CLI flags, shell/SQL/JS/Markdown/YAML syntax, URLs, or paths; require single-pass lexers/IRs, standard CLI option parsers / option-arity scanners, AST APIs, or standard URL/path parsers.
  - *Schema-to-handler & multi-surface parity*: Trace every schema field, alias, CLI flag, and URI query param across sibling surfaces (single/batch, personal/team, direct/sandbox/CLI/resources/importers); prevent silent drops, \`.default()\` masking aliases, loose numeric/boolean parsing, and blank-path fallbacks.
  - *Fail-closed contracts & dispatch*: Ban silent \`catch\` blocks and false \`success: true\` (pre-authz or dropped side effects), and prefer exact \`Map\`/\`switch\` dispatch over fuzzy \`startsWith\`/\`includes\`.
  - *Atomicity, migrations & teardown*:
    - Specify transaction/lock boundaries (immediate write transactions, backup-before-destructive-ops, rollback on partial failure) and teardown owners (scoped cleanup/finally, timer/handle unref or cancel, settle-all parallel subprocess teardown).
    - When migrations add \`UNIQUE\` indexes or canonicalize values, specify pre-index collision deduplication + self-constraint cleanup tested on seeded duplicate fixtures.
- **Security**:
  - *Ingress defense ordering*: Enforce *rate limit -> byte/element/depth caps -> authN/authZ/filter/readonly -> strict validation -> normalization/healing -> execution* (never run healers/splitters before caps/authz).
  - *New surface RBAC & audit parity*: When registering a new prompt, tool, or resource, verify RBAC/scope classification and audit-attribution allowlists include it; for new mutating tools/endpoints, trace readonly/filter blocklists, auth/scope override maps, ownership/RBAC checks, and schema-sweep E2E tests.
  - *Tenant scope & isolation*:
    - Specify ingress + storage scope pair-validation, distinguish explicit sentinels (\`default\`, \`*\`) from omitted scope, and ban heuristic write-path inference.
    - Require pre-handler authz extractors to cover every accepted alias and reject conflicting canonical-vs-alias inputs fail-closed; enforce per-request isolation (no module-global mutation across \`await\`).
  - *Path, env & SSRF confinement*: Require normalized relative-path containment and symlink-safe reads (non-following open + canonical path checks, platform reserved-device/UNC/ADS/case guards), subprocess env allowlisting, and SSRF-safe outbound fetches (DNS-pinned, no redirects, private-CIDR block, body caps).
  - *Egress fencing, maps & docs boundaries*: Require truncate-before-fencing + outer XML/nonce security fences applied *after* generic tag/HTML sanitizers + secret redaction across error/log/CLI outputs, tenant-filtered (or disabled) resource-update subscription broadcasts on per-principal resources, null-prototype/own-key dynamic maps, and \`SECURITY.md\` sync.`

    if (depth === 'light') {
        return coreGates
    }

    const standardAndDeepGates = `${coreGates}
- **Performance**:
  - *Query plans & indexes*:
    - Name target indexes (verifying \`JOIN\` order and \`WHERE\` table aliases actually probe new indexes), SARGable predicates, partial-index alignment, and \`AS MATERIALIZED\` on multi-ref CTEs.
    - Defer wide columns post-\`LIMIT\`, bucket \`IN (...)\` binds, add deterministic tie-breakers, use narrow projections (no \`SELECT *\` / full-row \`INSERT OR REPLACE\`), and verify with \`EXPLAIN QUERY PLAN\` (pre/post-\`ANALYZE\`).
  - *N+1 & async I/O*: Ban DB/vector/subprocess calls inside loops; batch upfront, defer heavy enrichment post-\`LIMIT\`, bound concurrent I/O, and ban blocking sync filesystem/subprocess calls on async handlers (and paired exists+stat double syscalls).
  - *Hot paths, caches & bundles*: Hoist schemas/regexes/collators, preserve reference-identity caches across normalizers, avoid hot-path object-shape mutations and duplicate serialization, and keep lightweight CLI/worker entrypoints free of heavy transitive imports.
- **Maintainability & Completeness**:
  - *File-size & complexity budget*: Check touched-file line counts up front; at \`>= 470\` lines (or when edits risk crossing \`500\`), include a cohesive helper extraction (functions \`<= 80\` lines, nesting \`<= 4\`).
  - *Comment, JSDoc & AOC hygiene*: Update or prune stale adjacent comments/JSDoc (no commented-out code or unjustified suppressions) and add canonical AOC tags (\`[INTENT]\`, \`[INVARIANT]\`, \`[SIDE-EFFECT]\`, \`[BOUNDARY]\`, \`[AGENT-HINT]\`) only for constraints types cannot express.
  - *Public/vendored path-neutrality & upstream SSoT*: Keep public/vendored files free of machine-local paths, private repo names, or internal links; route vendored/synced fixes to their upstream SSoT.
  - *Verification & rollback*: Specify targeted unit/regression tests, query-plan or isolated serial benchmark checks for hot paths, docs/codegen sync, and rollback steps.
${MCP_SERVER_BLAST_RADIUS_GATE}`

    if (depth === 'deep') {
        return `${standardAndDeepGates}
- **Deep Verification**: For multi-module or high-risk changes, optionally run read-only subagent codebase exploration to verify assumptions before finalizing using the host's read-only subagent tool.
${buildSubagentProtocolGuidance('plan')}`
    }

    return standardAndDeepGates
}

const PLAN_REVIEW_RUBRIC_AND_DISPOSITIONS = `#### Severity & Blocking Criteria
- **Critical**: Design permits cross-tenant/workspace bypass, authz bypass, silent data corruption/loss, or arbitrary code/command execution.
- **High**: Design permits false \`success: true\`, missing ingress cap/auth ordering, multi-token regex over non-regular grammar, unhandled failure/race, >500-line file growth, or unindexed/N+1 hot-path regression.
- **Moderate**: Partial validation/parity gap, suboptimal allocation, or maintainability coupling with existing backstops intact.
- **Low**: Minor naming, doc, or style debt.
- **Blocking threshold**: Any unresolved **Critical** or **High** finding, or any scored dimension \`< 4\`, is a blocking issue.

Produce a findings table:

| # | Dimension | Severity | Finding | Remediation |
| --- | --- | --- | --- | --- |

List any **blocking issues** that must be addressed before proceeding.

### Phase 3: Refinement & Re-Score (Agent A -> Agent B)

Address every finding with a disposition:

| Disposition | Meaning |
| --- | --- |
| **Accept** | Incorporate the suggestion |
| **Reject** | Explain why it doesn't apply |
| **Modify** | Accept the spirit, implement differently |

After refinement, Agent B must re-score each dimension and confirm zero unresolved blocking issues remain.`

function buildPlanReviewPromptText(
    topic: string,
    rawTopic: string | undefined,
    depth: ReviewDepth,
    language: AuditLanguage | undefined,
    dimensionsTable: string,
    copilotInstruction: string,
    priorContextSection: string
): string {
    const shiftLeftGates = buildShiftLeftDesignGates(depth)
    const languageSection = buildAuditLanguageSection('plan-review', language, rawTopic)

    const fencedTopic = topic === '{topic}' ? topic : fenceNonCanonicalRefOrKey(topic, true)
    const headingTopic = fencedTopic === topic ? `"${topic}"` : fencedTopic
    return `# Adversarial Plan Review: ${headingTopic}

${buildSharedAuditPreamble(topic, 'topic or module', { label: 'Topic', placeholder: '{topic}', actionVerb: 'Review' })}

**Depth**: ${depth}

## Protocol

Execute a multi-pass adversarial planning workflow for this topic. You will alternate between two roles:

1. **Agent A (Planner)** — Ground the plan in the live codebase, draft a structured plan, then refine it based on critique
2. **Agent B (Reviewer)** — Critically review the plan against shift-left quality, security, and performance gates, scoring each dimension and flagging blocking weaknesses

### Phase 1: Codebase Grounding & Draft Plan (Agent A)

${languageSection}

Read the target files, verify all cited APIs, schemas, and indexes, and check line counts for any touched files \`>= 470\` lines (watch-list ceiling \`500\`) before drafting.

Produce a plan with these sections:
- **Scope**: What is included and explicitly excluded
- **Context**: Background, motivation, dependencies on existing systems
- **Proposed Changes**: Grouped by component, with file-level detail (including helper extractions for \`>= 470\`-line files)
- **Trust/Data Boundaries & Invariants**: Ingress defense ordering, scope/tenant isolation, fail-closed validation, path/SSRF/egress rules, and parser/query invariants
- **Task Ordering**: Numbered sequence with dependencies and parallelization
- **Risk Assessment**: Table with Risk, Likelihood, Impact, Mitigation
- **Verification Strategy**: Unit/regression tests, \`EXPLAIN QUERY PLAN\` / benchmark checks, and docs/codegen sync
- **Open Questions**: Anything requiring user input

### Phase 2: Adversarial Review (Agent B)

Switch to a skeptical reviewer mindset. Score each dimension 1–5:

${dimensionsTable}

${shiftLeftGates}

${PLAN_REVIEW_RUBRIC_AND_DISPOSITIONS}

### Phase 4: External Validation (Copilot — Opt-In)

${copilotInstruction}

### Phase 5: Present to User & HITL Approval

Present the refined plan as markdown in the chat with the initial vs. final score, all disposition decisions, and Copilot feedback (if enabled).

${buildClosedLoopProposalGuidance('adversarial-plan-review')}

**HITL Approval Gate**: Do not edit project files, write plan files inside the repository, or commit until the user explicitly approves the plan.

**Post-Approval Closed-Loop Step**: ${buildClosedLoopApplySentence()}

${priorContextSection}`
}

function handlePlanReviewPrompt(
    args: Record<string, string> | undefined,
    db: IDatabaseAdapter,
    briefingConfig?: BriefingConfig,
    runtime?: object | null
): { messages: PromptMessage[] } {
    const parsed = planReviewArgsSchema.parse(args ?? {})
    const scope = validateAdversarialPromptScope(
        parsed.workspace_id,
        parsed.project_number,
        briefingConfig,
        parsed.topic,
        runtime
    )
    const topic = sanitizePromptTarget(parsed.topic ?? '{topic}')
    const depth: ReviewDepth = parsed.depth ?? 'deep'
    const useCopilot = parsed.copilot === 'true'

    const priorContextSection = buildPlanReviewPriorContextSection(
        db,
        topic,
        parsed.topic,
        briefingConfig,
        scope.effectiveWorkspaceId,
        runtime,
        scope.projectNumber
    )

    const dimensionsTable = buildDimensionsTable(depth)
    const copilotInstruction = buildCopilotStep(
        useCopilot,
        `gh copilot -- -p "Review the plan for ${sanitizeCopilotTarget(topic)} at <scratch_dir>/plan.md for correctness and edge cases. Explore the codebase to verify assumptions. When viewing or reading files, always provide the 'path' parameter correctly. Never write plan files inside the repository. What did we miss?" --allow-all`
    )

    return {
        messages: [
            {
                role: 'user' as const,
                content: {
                    type: 'text' as const,
                    text: buildPlanReviewPromptText(
                        topic,
                        parsed.topic,
                        depth,
                        parsed.language,
                        dimensionsTable,
                        copilotInstruction,
                        priorContextSection
                    ),
                },
            },
        ],
    }
}

export function getPlanReviewPromptDefinition(): InternalPromptDef {
    return {
        name: 'adversarial-plan-review',
        description:
            'Bootstrap an adversarial planning workflow with structured review dimensions, scoring rubric, multi-language shift-left gates, and prior plan context from the journal. Optional parameters: topic, depth, language, copilot, workspace_id, project_number.',
        icons: [ICON_PROMPT],
        arguments: PLAN_REVIEW_ARGUMENTS,
        handler: (
            args: Record<string, string> | undefined,
            db: IDatabaseAdapter,
            _teamDb?: IDatabaseAdapter,
            _github?: unknown,
            briefingConfig?: BriefingConfig,
            runtime?: object | null
        ) => handlePlanReviewPrompt(args, db, briefingConfig, runtime),
    }
}
