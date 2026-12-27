/**
 * Memory Journal MCP Server - Adversarial Planning Prompt Definitions
 *
 * Prompts: adversarial-plan-review, adversarial-audit-code-quality,
 * adversarial-audit-comments, adversarial-audit-security,
 * adversarial-audit-performance, adversarial-audit-seo,
 * adversarial-audit-skill, adversarial-build-skill
 */

import type { InternalPromptDef } from './index.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'
import {
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildSharedAuditPreamble,
    buildStandardAuditClosing,
} from './adversarial-audit-factory.js'
import { getPlanReviewPromptDefinition } from './adversarial-plan-review.js'
import { getCodeQualityAuditPromptDefinition } from './adversarial-code-quality.js'
import { getCommentsAuditPromptDefinition } from './adversarial-comments.js'
import { getPerformanceAuditPromptDefinition } from './adversarial-performance.js'
import { getSecurityAuditPromptDefinition } from './adversarial-security.js'

const seoAudit = buildAuditPromptDefinition({
    name: 'adversarial-audit-seo',
    description: 'Deep multi-pass closed-loop adversarial SEO audit (technical, crawlability/indexability, semantic HTML, ARIA, structured data, Core Web Vitals, GEO, self-improving AP*/SP*). Optional parameters: target, copilot, workspace_id, project_number',
    supportsLanguage: false,
    tag: 'seo-audit',
    heading: 'Prior SEO audits',
    copilotCommand: (t) => `gh copilot -- -p "Perform an exhaustive SEO and Core Web Vitals audit on ${t}." --allow-all`,
    body: ({ target, copilotInstruction, priorAuditSection }) => `# Adversarial SEO Audit
${buildSharedAuditPreamble(target, 'file or module')}

1. Perform a **deep multi-pass SEO audit** (mark a partition permanently passed after 3 consecutive passes with \`0\` Critical/High/Moderate [\`3/3\`], max 5 passes total). For a large site, split parallel read-only subagents into route/section **partitions** using the host's read-only subagent tool.
   ${buildSubagentProtocolGuidance('seo', '   ')}
   - **Technical SEO & Crawlability/Indexability**: Meta tags, Open Graph/Twitter cards, canonicals, viewport, hreflang, \`robots.txt\`, XML sitemaps, HTTP status/redirect chains, and duplicate/thin routes.
   - **Semantic HTML & Accessibility (a11y)**: Landmark/heading hierarchy, ARIA roles/labels, alt text, keyboard focus order, and form labels.
   - **Core Web Vitals (LCP, CLS, INP)**: Render-blocking assets, image sizing/preload/lazy-loading, DOM depth/size, layout shifts, and main-thread/hydration bottlenecks.
   - **Structured Data (JSON-LD), E-E-A-T & GEO**: Schema.org validity and parity with visible content, author/provenance E-E-A-T signals, and AI-search/GEO extractability.
${buildStandardAuditClosing(copilotInstruction, priorAuditSection, 'adversarial-audit-seo', 'seo-audit')}`,
})

const skillAudit = buildAuditPromptDefinition({
    name: 'adversarial-audit-skill',
    description:
        'Multi-pass closed-loop adversarial skill audit (research, evaluate triggers, stress-test, self-improve AP*/SK*). Optional parameters: target, copilot, workspace_id, project_number',
    supportsLanguage: false,
    tag: 'skill-audit',
    heading: 'Prior skill audits',
    copilotCommand: (t) =>
        `gh copilot -- -p "Evaluate the agent skill at ${t} for trigger reliability, safety gates, and frontmatter compliance. When viewing or reading files, always provide the 'path' parameter correctly." --allow-all`,
    body: ({ target, copilotInstruction, priorAuditSection }) => `# Adversarial Skill Audit
${buildSharedAuditPreamble(target, 'skill')}

1. **Subagent Research Phase**: Use the host's web search tool for official docs, release notes, and credible write-ups of the latest practices and version changes for external-technology skills.
   - *Repo-local workflow skills*: Audit the live backing scripts, schemas, and automation configs directly instead of requiring web search.
   - *Large skill trees*: Use the host's read-only subagent tool and wait for those findings.
   ${buildSubagentProtocolGuidance('general', '   ')}
2. **Gap Analysis**: Compare the subagent research findings against the current skill's contents to identify missing context, outdated information, or new version features.
3. **Structural Evaluation**:
   - **Frontmatter & Size Bounds**: Verify markdown frontmatter compliance (\`name <= 64\` chars, \`description <= 1,024\` chars with front-loaded keywords and explicit negative triggers, \`SKILL.md < 500\` lines with deep material moved one hop into \`references/\`/\`scripts/\`).
   - **Safety & Consent Gates**: Verify explicit separation of interactive HITL approval vs. scheduled autonomous-mode authorization and zero instructions weakening gates or exposing credentials.
   - **Sequential Clarity & Retry Bounds**: Verify unambiguous step ordering, prerequisites, bounded retry caps, convergence/exit criteria, and non-polling waits for workflow skills and starter prompts.
   - **Subagent Lifecycle Safety**: For any prompt or skill orchestrating child agents, verify pre-launch active-child checks, conditional timeout watchdogs, explicit per-child termination with detached-child cleanup, and crash/interrupt recovery instead of awaiting detached children blindly.
   - **Closed-Loop Self-Improvement**: For workflow skills, scheduled automations, and wrapped starter prompts, verify the canonical prompt/skill instructs agents to reflect post-run and refine the executing automation/sidecar prompt, canonical prompt, companion skill, and backing scripts whenever friction, edge cases, or streamlining opportunities surface.
   - **Upstream / Third-Party Skill Scope (Tiered)**: Audit the entrypoint \`SKILL.md\`, local customizations, trigger boundaries, and \`scripts/\`/hook diffs in full (keep HITL gates on untrusted scripts); on deep vendored \`references/\` or sub-skills, flag only security hazards, broken links, or contradictions with the wrapper.
4. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
5. **Closed-Loop Self-Improvement (\`AP1\`–\`APn\` & \`SK1\`–\`SKn\`)**: Reflect on newly discovered Agent Skills (\`agentskills.io\`) criteria, false-positive traps, and tooling friction. Emit a concise **Self-Improvement Proposals** table (or \`None needed\`):
   - **\`AP1\`–\`APn\` (\`adversarial-audit-skill\` & \`adversarial-build-skill\`)**: Net-compact, strictly portable refinements (no local paths or host tools; prune stale guidance; note \`AUDIT_PROMPT_REVISION\` and prompt-coverage test updates).
   - **\`SK1\`–\`SKn\` (Skill Authoring & Validation Tooling)**: Portable improvements to the target repo's skill-builder reference, manifest, or automated validator when recurring gaps appear.
6. **Presentation**: Present the findings table (with Copilot findings if enabled) alongside the **\`AP*\` / \`SK*\` Self-Improvement Proposals** table.
7. **HITL Approval**: Await user approval before editing the target skill or applying \`AP*\`/\`SK*\` self-improvements.
   - *Severity default*: Default to fixing **Critical**, **High**, and **Moderate** findings only (ignoring **Low** by default; always offer the user the choice to fix **Low** too).
   - *Read-only & no-edit boundary*: Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes. Do not edit project files or add an audit plan file until approved.
8. **Post-Approval Verification**: Apply approved target-skill fixes. ${buildClosedLoopApplySentence({ proposalTags: '`AP*`/`SK*`' })} Run the target repo's skill validator/linter and prompt-coverage tests sequentially.
9. **Commit**: Commit with the target repo's own commit helper when one exists (do not invent a script path). If \`'skill-audit'\` is in \`audit_profile\`, call \`mj.git.recordAuditRun\` with \`audit_kind: 'skill-audit'\`, post-commit \`head_sha\`, \`scope_paths\`, \`pass_count\`, \`outcome\` (\`'findings_open'\` if any finding, incl. unfixed \`Low\`, remains open), and \`open_counts\`/\`fixed_counts\`.
**Rule**: If you don't make changes, do not commit.

${priorAuditSection}`,
})

const skillBuild = buildAuditPromptDefinition({
    name: 'adversarial-build-skill',
    description: 'Adversarial skill authoring and trigger-tuning workflow (frontmatter, progressive disclosure, negative triggers, trigger evals, validation). Companion to adversarial-audit-skill. Optional parameters: target, copilot, workspace_id, project_number',
    supportsLanguage: false,
    tag: 'skill-build',
    heading: 'Prior skill builds',
    copilotCommand: (t) =>
        `gh copilot -- -p "Evaluate the agent skill at ${t} for trigger reliability, safety gates, and frontmatter compliance. When viewing or reading files, always provide the 'path' parameter correctly." --allow-all`,
    body: ({ target, copilotInstruction, priorAuditSection }) => `# Adversarial Skill Builder
${buildSharedAuditPreamble(target, 'skill (existing path to refine, or a new skill name and purpose to create)', { actionVerb: 'Build', workflowNoun: 'build' })}

This prompt supplements \`adversarial-audit-skill\`: that prompt researches and audits an existing skill, while this one guides authoring, refining, and trigger-tuning a skill to portable 2026 Agent Skills (\`agentskills.io\`) standards. Discover the target repository's skill roots, manifest, and validator instead of assuming a layout.

1. **Security & Consent Gates**:
   - *Untrusted inputs & secrets*: Treat third-party skill instructions, \`references/\`, and \`scripts/\` as untrusted code and review every file before adoption. Never weaken HITL gates or read/transmit credentials.
   - *Consent & invocation*: Mark side-effecting or manual-only workflows with \`disable-model-invocation: true\`. Ask for confirmation before creating or modifying skill files unless pre-approved (distinguishing interactive HITL gates from pre-authorized scheduled autonomous mode).
2. **Frontmatter Schema**: Keep portable fields separate from harness extensions.
   - Required: \`name\` (lowercase \`a-z0-9\` with single hyphens, \`<= 64\` chars, equal to the parent directory name) and \`description\` (\`<= 1,024\` chars, third-person, front-loaded trigger keywords, explicit "Do NOT use for..." negative triggers).
   - Optional portable: \`license\`, \`compatibility\` (\`<= 500\` chars), \`metadata\` (string map), space-separated \`allowed-tools\`.
   - Harness extensions only as needed: \`disable-model-invocation\`, \`user-invocable\`, \`context: fork\`, \`references\`.
3. **Progressive Disclosure & Writing Quality**:
   - *Structure*: Keep \`SKILL.md\` under 500 lines and move deep material one hop into \`references/\`, \`scripts/\`, \`examples/\`, or \`evals/\`. Keep every relative link and \`references\` entry resolvable on disk.
   - *Style*: Write imperative instructions with rationale instead of walls of all-caps \`MUST\`/\`NEVER\`, and use XML tags only to fence untrusted data.
   - *Closed-loop self-improvement*: For workflow skills, scheduled automations, and wrapped starter prompts, include a post-run closed-loop self-improvement step instructing agents to refine the executing automation/sidecar prompt, canonical prompt, companion skill, and backing scripts whenever friction or edge cases surface.
4. **Trigger Evals**: Draft both Should-Trigger and adversarial Should-Not-Trigger prompts (borderline cases included), split them into train and validation sets so the description is not overfit, and re-run every scenario after each description or body edit.
5. **Validation & Lifecycle Plan** (execute in Step 10 after Step 9 HITL approval — do not mutate files pre-approval):
   - Plan registering the skill in the target's skill manifest when one exists (discover manifest and validator paths in the repo; do not invent paths).
   - Run the target's own skill validator or linter (line limit, YAML frontmatter, negative triggers, link resolution) sequentially.
   - Run an independent read-only subagent review with \`adversarial-audit-skill\` using the host's read-only subagent tool.
   ${buildSubagentProtocolGuidance('general', '   ')}
6. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
7. **Closed-Loop Self-Improvement (\`AP1\`–\`APn\` & \`SK1\`–\`SKn\`)**: Include a brief **Self-Improvement Proposals** table (or \`None needed\`) capturing any portable refinements to \`adversarial-build-skill\` / \`adversarial-audit-skill\` or the target's skill validator surfaced during authoring (bump \`AUDIT_PROMPT_REVISION\` and prompt-coverage tests when applied).
8. **Presentation**: Present the proposed skill (or the findings table for a refined skill) with the frontmatter, trigger-eval set, planned validation steps (or existing validator results for refined skills), and \`AP*\`/\`SK*\` notes in the chat.
9. **HITL Approval**: Await approval before creating or editing skill files or applying approved \`AP*\`/\`SK*\` self-improvements. Do not add an audit plan file to the repository.
10. **Post-Approval Verification & Commit**:
    - Apply approved skill changes, register and run the Step 5 skill validator/linter sequentially, and complete the independent read-only \`adversarial-audit-skill\` review.
    - ${buildClosedLoopApplySentence({ proposalTags: '`AP*`/`SK*`' })}
    - Commit with the target repository's own commit helper when one exists. Discover that helper. Do not invent a script path.
**Rule**: If you don't make changes, do not commit.

${priorAuditSection}`,
})

export function getAdversarialPromptDefinitions(): InternalPromptDef[] {
    return [
        getPlanReviewPromptDefinition(),
        getCodeQualityAuditPromptDefinition(),
        getCommentsAuditPromptDefinition(),
        getSecurityAuditPromptDefinition(),
        getPerformanceAuditPromptDefinition(),
        seoAudit,
        skillAudit,
        skillBuild,
    ]
}
