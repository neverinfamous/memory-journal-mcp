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
    type AuditPromptBodyContext,
} from './adversarial-audit-factory.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'
import { COMMENT_SCAN_CONTRACT } from './adversarial-scan-snippets.js'
import { buildAuditLanguageSection } from './language-profiles/index.js'

export const COMMENTS_PROMPT_REVISION = AUDIT_PROMPT_REVISION

const DETECTORS = `     1. **Stale, Contradictory, or Path-Leaking Comments & Docstrings (High)**: Flag comments, JSDoc, docstrings, godoc, rustdoc, or Comment-Based Help that contradict current runtime behavior, parameter names/types, error contracts, or file/symbol references, as well as machine-local paths, personal identifiers, or private repo names leaked into public or vendored files.
     2. **AST-Restating Noise, Dead Commented-Out Code & Bare Suppression Rationales (Moderate/Low)**: Flag trivial narration restating the next statement, dead commented-out code blocks, orphaned \`TODO\`/\`FIXME\` markers lacking context, detached doc blocks, and linter/type-checker suppression directives lacking a concise rationale explaining *why* they are needed. **Scope Partition**: audit suppression-rationale wording only — the presence of unsafe type/lint escape hatches themselves stays owned by \`adversarial-audit-code-quality\` Detector 6 (never re-file duplicate escape-hatch findings here). Skip generated, build, and vendored artifacts (\`*.d.ts\`, \`*.pb.go\`, \`*_gen.go\`, \`dist/\`, \`node_modules/\`, lockfiles).
     3. **Missing High-Value AOC Anchors (Moderate)**: Flag non-obvious invariants, ordering contracts, external side effects, trust/module boundaries, or maintenance traps that types and schemas cannot express, proposing concise \`[INTENT]\`/\`[INVARIANT]\`/\`[SIDE-EFFECT]\`/\`[BOUNDARY]\`/\`[AGENT-HINT]\` notes without bloating trivial code.`

function buildCommentsAuditBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('comments', ctx.language, ctx.rawTarget)
    return `# Adversarial Comment & Documentation Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Perform a focused comment, docstring, AOC tag, suppression-rationale, and stale-documentation audit on the target.
   - **Parent Baseline Scan**: ${COMMENT_SCAN_CONTRACT}
${languageSection}
   - **Orchestration & Large Targets**: For large targets, run parent-owned \`COMMENT_SCAN_OK\` first, then partition read-only subagents by subsystem/language (passing scan counts, active language gates, and parent conversation ID). For focused/changed-file audits (\`<= 20\` files), audit directly without subagents.
   ${buildSubagentProtocolGuidance('code')}
   - **Mandatory Comment Detectors**:
${DETECTORS}
   - **Invariants**: Make **zero runtime logic changes**; aim for a net-neutral or net-negative line delta; keep non-test source files \`<= 500\` lines; preserve SPDX license headers, compiler/linter pragmas (\`//go:build\`, \`#Requires\`, \`/// <reference>\`, \`// SAFETY:\`), and public API doc contracts.
   - **Convergence Bound**: In multi-pass loops, stop after **2 consecutive clean passes** (max **3** passes total).
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings grouped by detector and severity (**High**, **Moderate**, **Low**; zero High is valid), alongside ${buildClosedLoopProposalGuidance('adversarial-audit-comments')}
4. **HITL Approval**: Await user approval before editing files. Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes. Do not edit project files or add an audit plan file to the repository until approved.
5. **Post-Approval Verification**: Apply approved comment/docstring edits only (zero logic changes), run the target repository's linter and typecheck (run tests only if doc/codegen inputs changed), and verify files stay \`<= 500\` lines. ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'comments')}

If the Prior comment audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`comments-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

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
