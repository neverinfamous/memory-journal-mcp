/**
 * Memory Journal MCP Server - Shared factory for `adversarial-audit-*` prompt definitions.
 * [INTENT] Every audit prompt shares argument parsing, target sanitization, the opt-in Copilot
 * step, and the prior-audit section; only name, description, tag, heading, supportsLanguage, Copilot command, and body differ.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ValidationError } from '../../types/errors.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import type { AuditLanguage } from './language-profiles/types.js'
import type { BIG_FOUR_CORE_AUDITS } from '../tools/audit-trust-paths.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import {
    auditArgsSchema,
    auditArgsNoLanguageSchema,
    AUDIT_ARGUMENTS,
    NON_LANGUAGE_AUDIT_ARGUMENTS,
    buildCopilotStep,
    buildPriorAuditSection,
    sanitizeCopilotTarget,
    sanitizePromptTarget,
    validateAdversarialPromptScope,
} from './adversarial-helpers.js'

export const AUDIT_PROMPT_REVISION = '2026-12-30-audit-pass213'

/** Shared all-severity defect remediation rule keeping stylistic/optional items out of findings. */
export function buildSeverityDefaultSentence(includeCritical = true): string {
    const severities = includeCritical
        ? '**Critical**, **High**, **Moderate**, and **Low**'
        : '**High**, **Moderate**, and **Low**'
    return `Fix all verified ${severities} defects in-band (leaving zero unfixed deferrals); keep stylistic fiddling and optional enhancements out of findings and route them to Suggestions.`
}

export interface SharedAuditPreambleOptions {
    label?: 'Target' | 'Topic'
    placeholder?: '{target}' | '{topic}'
    actionVerb?: 'Audit' | 'Review' | 'Build'
    workflowNoun?: 'audit' | 'review' | 'build'
}

export function buildSharedAuditPreamble(
    target: string,
    targetKind = 'file or module',
    options?: SharedAuditPreambleOptions
): string {
    const label = options?.label ?? 'Target'
    const labelLower = label.toLowerCase()
    const placeholder = options?.placeholder ?? '{target}'
    const actionVerb = options?.actionVerb ?? 'Audit'
    const workflowNoun = options?.workflowNoun ?? (actionVerb === 'Review' ? 'review' : 'audit')
    const renderedTarget = target === placeholder ? target : fenceNonCanonicalRefOrKey(target, true)
    return `Prompt revision: ${AUDIT_PROMPT_REVISION}.
${label}: ${renderedTarget}

If the ${labelLower} is '${placeholder}', determine it from the user's request. If the user hasn't specified a ${targetKind}, ask them for it now.

This prompt is shared by every project. ${actionVerb} the repository the user named. Do not assume it is memory-journal-mcp or copy this server's directory layout, commit script, or normalizer filenames onto another codebase; discover them in the ${labelLower}.

If \`memory://briefing/{repo}\` cannot be read, continue the ${workflowNoun} (and use \`memory://agent-context/{repo}\` rather than bare \`memory://agent-id\` for mid-task recovery in multi-project setups). Record the resource failure.`
}

export interface AuditPromptBodyContext {
    target: string
    rawTarget: string | undefined
    language: AuditLanguage | undefined
    copilotInstruction: string
    priorAuditSection: string
}

export interface AuditPromptSpec {
    name: string
    description: string
    /** Journal tag used to load prior audits (e.g. `security-audit`). */
    tag: string
    /** Heading of the prior-audit section. */
    heading: string
    /** Builds the opt-in `gh copilot` command for the sanitized target. */
    copilotCommand: (copilotTarget: string) => string
    /** Whether this prompt supports the `language` profile argument (default: `true`). */
    supportsLanguage?: boolean
    body: (ctx: AuditPromptBodyContext) => string
}

export function buildAuditPromptDefinition(spec: AuditPromptSpec): InternalPromptDef {
    const supportsLanguage = spec.supportsLanguage !== false
    return {
        name: spec.name,
        description: spec.description,
        icons: [ICON_PROMPT],
        arguments: supportsLanguage ? AUDIT_ARGUMENTS : NON_LANGUAGE_AUDIT_ARGUMENTS,
        handler: (
            args: Record<string, string> | undefined,
            db: IDatabaseAdapter,
            _teamDb?: IDatabaseAdapter,
            _github?: unknown,
            briefingConfig?: BriefingConfig,
            runtime?: object | null
        ) => {
            if (!supportsLanguage && args?.['language'] !== undefined) {
                throw new ValidationError(
                    `Prompt '${spec.name}' does not accept the 'language' argument.`
                )
            }
            const parsed = supportsLanguage
                ? auditArgsSchema.parse(args ?? {})
                : { ...auditArgsNoLanguageSchema.parse(args ?? {}), language: undefined }
            const scope = validateAdversarialPromptScope(
                parsed.workspace_id,
                parsed.project_number,
                briefingConfig,
                parsed.target,
                runtime
            )
            const target = sanitizePromptTarget(parsed.target ?? '{target}')
            const copilotInstruction = buildCopilotStep(
                parsed.copilot === 'true',
                spec.copilotCommand(sanitizeCopilotTarget(target))
            )
            const priorAuditSection = buildPriorAuditSection(
                db,
                spec.tag,
                spec.heading,
                briefingConfig,
                scope.effectiveWorkspaceId,
                parsed.target,
                runtime,
                scope.projectNumber
            )
            return {
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text: spec.body({
                                target,
                                rawTarget: parsed.target,
                                language: parsed.language,
                                copilotInstruction,
                                priorAuditSection,
                            }),
                        },
                    },
                ],
            }
        },
    }
}

/** Shared closing steps for non-Big-Four audit prompts (closed-loop AP/SP proposals, approval gate, and commit rule). */
export function buildStandardAuditClosing(
    copilotInstruction: string,
    priorAuditSection: string,
    promptName?: string,
    auditKind?: string
): string {
    const targetPromptName = promptName ?? 'this audit prompt'
    const recordRunHint =
        auditKind !== undefined
            ? `\n   - If \`'${auditKind}'\` is registered in the repo's \`audit_profile\`, call \`mj.git.recordAuditRun\` with \`audit_kind: '${auditKind}'\`, post-commit \`head_sha\`, \`scope_paths\`, \`pass_count\`, \`outcome\` (\`'findings_open'\` whenever \`>= 1\` finding, including unfixed \`Low\`, remains open), and \`open_counts\`/\`fixed_counts\`.`
            : ''
    return `2. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
3. Present findings table (incorporating Copilot findings if applicable) alongside ${buildClosedLoopProposalGuidance(targetPromptName, false)}
4. Await approval before applying fixes or approved \`AP*\`/\`SP*\` self-improvements:
   - *Severity default*: ${buildSeverityDefaultSentence()}
   - *Read-only & no-edit boundary*: Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes (run validation only after changes), and do not edit project files or add an audit plan file to the repository until the user approves the plan.
5. After approval, apply fixes sequentially and run the target repository's targeted validation gates. ${buildClosedLoopApplySentence()}
6. Commit with the target repository's own commit helper when one exists. Discover that helper. Do not invent a script path.${recordRunHint}
**Rule**: If you don't make changes, do not commit.

${priorAuditSection}`
}

export function buildClosedLoopProposalGuidance(
    promptName: string,
    includeLanguageHelp = true
): string {
    const targetSurface = includeLanguageHelp
        ? `\`${promptName}\` or \`memory://help/audit/{lang}\``
        : `\`${promptName}\``
    return `**Closed-Loop Self-Improvement (\`AP1\`–\`APn\` & \`SP1\`–\`SPn\`)**:
  - *Prompt Self-Improvement Proposals (\`AP1\`–\`APn\`)*: Log blind spots, false-positive traps, or tooling friction and emit a table (or \`None needed\`) for ${targetSurface}.
    - Keep proposals strictly 100% repo-neutral failure classes (NEVER append repo-specific symbol names, internal filenames, fix histories, host paths, or host tools; bump \`AUDIT_PROMPT_REVISION\` and tests when applied).
  - *Shift-Left Graduation First*: Graduate mechanically enforceable checks (linter, \`PreToolUse\` hook, schema/type check, or invariant test) and prune prose instead of lengthening the prompt.
  - *Starter Prompt Proposals (\`SP1\`–\`SPn\`)*: Route repo/harness invariants to \`AGENTS.md\` or the starter prompt.`
}

export interface ClosedLoopApplyOptions {
    proposalTags?: string
    includeAuditRevision?: boolean
}

export function buildClosedLoopApplySentence(options?: ClosedLoopApplyOptions): string {
    const proposalTags = options?.proposalTags ?? '`AP*`/`SP*`'
    const includeAuditRevision = options?.includeAuditRevision ?? true
    const revisionClause = includeAuditRevision
        ? 'bumping `AUDIT_PROMPT_REVISION` and prompt tests, '
        : 'updating prompt tests, '
    return `At wrap-up, apply any user-approved ${proposalTags} self-improvements (${revisionClause}rebuilding/restarting the MCP server if prompt handlers changed) and approved starter prompt or companion skill updates.`
}

export function buildUnifiedCrossAxisSentence(): string {
    return 'When fixes modify files, run one parallel changed-file pass before commit (`Critical`/`High`/`Moderate`/`Low` defects, no cascade): the other 3 Big Four axes for non-test code/script edits, plus intersecting `audit_profile` domains (excl. primary, `dynamic-test`, `fuzz-test`; esp. `doc-audit` on docs/skills/contracts).'
}

export function buildAuditCommitAndRunStep(
    stepNumber: number,
    auditKind: (typeof BIG_FOUR_CORE_AUDITS)[number]
): string {
    return `${String(stepNumber)}. Commit via the repo's commit helper when present (omit \`--confidence\` when validation passes). On registered \`(workspace_id, project_number)\`, call \`mj.git.recordAuditRun\` with \`audit_kind: '${auditKind}'\`, \`scope_paths\`, \`head_sha\`, \`pass_count\`, and \`entry_id?\`.
   - *Outcome & counts*: \`outcome\` is \`'converged'\` (\`3/3\` consecutive clean passes, \`pass_count >= 3\` [legacy DB \`>= 2\`] & \`0\` open), \`'passed'\` (\`pass_count >= 1\` & \`0\` open), or \`'findings_open'\` (\`>= 1\` open, including unfixed \`Low\`). Pass \`open_counts\`/\`fixed_counts\` as \`{ critical, high, moderate, low }\` and optional \`model\` as \`"<model>"\` or \`"<model> (<effort>)"\`.
**Rule**: If no changes, do not commit.`
}
