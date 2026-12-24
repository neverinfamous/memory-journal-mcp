/**
 * Memory Journal MCP Server - `adversarial-audit-comments` prompt definition.
 * [INTENT] Portable, repo-neutral comment, docstring, AOC tag, suppression-rationale,
 * and stale-documentation audit prompt recording `audit_kind: 'comments'`.
 */

import type { InternalPromptDef } from './index.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditCommitAndRunStep,
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
    buildUnifiedCrossAxisSentence,
    type AuditPromptBodyContext,
} from './adversarial-audit-factory.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'
import { COMMENT_SCAN_CONTRACT } from './adversarial-scan-snippets.js'
import { buildAuditLanguageSection } from './language-profiles/index.js'

export const COMMENTS_PROMPT_REVISION = AUDIT_PROMPT_REVISION

const DETECTORS = `     1. **Stale, Contradictory, or Path-Leaking Comments & Docstrings (High)**: Flag comments, JSDoc, docstrings, godoc, rustdoc, or Comment-Based Help that contradict current runtime behavior, parameter names/types, error contracts, or file/symbol references, as well as machine-local paths, personal identifiers, or private repo names leaked into public or vendored files.
     2. **AST-Restating Noise, Dead Commented-Out Code & Bare Suppression Rationales (Moderate/Low)**:
        - *Noise & rationale checks*: Flag trivial narration restating the next statement, dead commented-out code blocks, orphaned \`TODO\`/\`FIXME\` markers lacking context, detached doc blocks, ephemeral audit/subplan tags or file-extraction provenance headers, and linter/type-checker suppression directives lacking a concise rationale explaining *why* they are needed.
        - *Scope partition*: Audit suppression-rationale wording only — the presence of unsafe type/lint escape hatches themselves stays owned by \`adversarial-audit-code-quality\` Detector 6 (never re-file duplicate escape-hatch findings here).
        - *Skipped artifacts*: Skip generated, build, and vendored artifacts (\`*.d.ts\`, \`*.pb.go\`, \`*_gen.go\`, \`dist/\`, \`node_modules/\`, lockfiles).
     3. **Missing High-Value AOC Anchors (Moderate)**: Flag non-obvious invariants, ordering contracts, external side effects, trust/module boundaries, or maintenance traps that types and schemas cannot express, proposing concise \`[INTENT]\`/\`[INVARIANT]\`/\`[SIDE-EFFECT]\`/\`[BOUNDARY]\`/\`[AGENT-HINT]\` notes without bloating trivial code.`

function buildCommentsAuditBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('comments', ctx.language, ctx.rawTarget)
    return `# Adversarial Comment & Documentation Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Perform a focused comment, docstring, AOC tag, suppression-rationale, and stale-documentation audit on the target.
   - **Parent Baseline Scan**: ${COMMENT_SCAN_CONTRACT}
${languageSection}
   - **Orchestration & Large Targets**: For large targets, run parent-owned \`COMMENT_SCAN_OK\` first, then split into file-bounded **partitions** across read-only subagents (passing scan counts, active language gates, and parent conversation ID). For focused/changed-file audits (\`<= 20\` files), audit directly without subagents.
   ${buildSubagentProtocolGuidance('comments', '   ')}
   - **Mandatory Comment Detectors**:
${DETECTORS}
   - **Invariants**: Make **zero runtime logic changes**; aim for a net-neutral or net-negative line delta; keep non-test source files \`<= 500\` lines; preserve SPDX license headers, compiler/linter pragmas (\`//go:build\`, \`#Requires\`, \`/// <reference>\`, \`// SAFETY:\`), and public API doc contracts.
   - **Severity & Convergence**:
     - *Caps & convergence*: Cap parent table at 12 Moderate, 8 Low. Record \`open_counts.critical: 0\` (comments audits are non-logic). In multi-pass loops, \`3\` consecutive clean passes [\`3/3\`] mark a partition permanently passed (max **5** passes total); unfixed \`Low\` keeps \`recordAuditRun\` at \`'findings_open'\`.
     - *Remediation default*: Default to fixing **High** and **Moderate** findings only (ignoring **Low** by default, while always presenting **Low** findings and offering the user the choice to fix **Low** issues at approval).
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings grouped by detector and severity (**High**, **Moderate**, **Low**; zero High is valid), alongside ${buildClosedLoopProposalGuidance('adversarial-audit-comments')}
4. **HITL Approval**: Await user approval before editing files. Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes. Do not edit project files or add an audit plan file to the repository until approved.
5. **Post-Approval Verification**:
   - *Edits & checks*: Apply approved comment/docstring edits only (zero logic changes), run the target repository's linter and typecheck (run tests only if doc/codegen inputs changed), and verify files stay \`<= 500\` lines.
   - *Cross-axis guard*: ${buildUnifiedCrossAxisSentence()}
   - *Closed-loop wrap-up*: ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'comments')}

${ctx.priorAuditSection}`
}

export function getCommentsAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-comments',
        description:
            'Multi-pass adversarial comment, docstring, AOC tag, suppression-rationale, and stale-documentation audit across TypeScript/JS, Python, PowerShell, Go, and Rust (not for runtime code-quality, security, or performance defects). Optional parameters: target, language, copilot, workspace_id, project_number',
        tag: 'comments-audit',
        heading: 'Prior comment audits',
        supportsLanguage: true,
        copilotCommand: (t) =>
            `gh copilot -- -p "Audit comments, docstrings, AOC tags, and suppression rationales in ${t}. Focus on stale or contradictory comments, AST-restating noise, dead commented-out code, and missing high-value invariants without changing runtime logic." --allow-all`,
        body: (ctx) => buildCommentsAuditBody(ctx),
    })
}
