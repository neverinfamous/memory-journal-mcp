/**
 * Memory Journal MCP Server - Shared factory for `adversarial-audit-*` prompt definitions.
 * [INTENT] Every audit prompt shares argument parsing, target sanitization, the opt-in Copilot
 * step, and the prior-audit section; only the name, tag, Copilot command, and body differ.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ValidationError } from '../../types/errors.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import type { AuditLanguage } from './language-profiles/types.js'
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

export const AUDIT_PROMPT_REVISION = '2026-12-13-audit-pass178'

export interface SharedAuditPreambleOptions {
    label?: 'Target' | 'Topic'
    placeholder?: '{target}' | '{topic}'
    actionVerb?: 'Audit' | 'Review'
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
    return `Prompt revision: ${AUDIT_PROMPT_REVISION}.
${label}: ${target}

If the ${labelLower} is '${placeholder}', determine it from the user's request. If the user hasn't specified a ${targetKind}, ask them for it now.

This prompt is shared by every project. ${actionVerb} the repository the user named. Do not assume it is memory-journal-mcp or copy this server's directory layout, commit script, or normalizer filenames onto another codebase; discover them in the ${labelLower}.

If \`memory://briefing/{repo}\` cannot be read, continue the audit (and use \`memory://agent-context/{repo}\` rather than bare \`memory://agent-id\` for mid-task recovery in multi-project setups). Bind \`workspace_id\` and \`project_number\` only from the registry entry for the repository the user named. If that pair is missing, do not call \`create_entry\` or \`mj.core.createEntry\`. Record the resource failure.`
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

/** Shared closing steps for the lighter audit prompts (approval gate + commit rule). */
export function buildStandardAuditClosing(copilotInstruction: string, priorAuditSection: string): string {
    return `2. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
3. Present findings table (incorporating Copilot findings if applicable).
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes (run validation only after changes). Do not edit project files until the user approves the plan.
5. Commit with the target repository's own commit helper when one exists. Discover that helper. Do not invent a script path. Do not add an audit plan file to the repository.
**Rule**: If you don't make changes, do not commit.

${priorAuditSection}`
}

export function buildClosedLoopProposalGuidance(promptName: string): string {
    return `**Closed-Loop Self-Improvement (\`AP1\`–\`APn\` & \`SP1\`–\`SPn\`)**: Reflect on blind spots, false-positive traps, or diagnostic friction from this run and include a **Prompt Self-Improvement Proposals (\`AP1\`–\`APn\`)** table (or \`None needed\` when clean) for \`${promptName}\` or \`memory://help/audit/{lang}\` (100% repo-neutral failure classes only — NEVER append repo-specific symbol names, internal filenames, fix histories, machine-local paths, or host-specific tool names; note \`AUDIT_PROMPT_REVISION\` and prompt-test updates when applied). **Shift-Left Graduation First**: whenever a defect class can be enforced mechanically (ESLint/Ruff/\`PSScriptAnalyzer\`/\`golangci-lint\`/\`govulncheck\`/\`cargo clippy\`/\`cargo-deny\`, lifecycle/\`PreToolUse\` hook, schema/type check, or unit invariant test), graduate it into mechanical enforcement and prune redundant prose instead of lengthening the prompt. Emit paired **Starter Prompt Proposals (\`SP1\`–\`SPn\`)** routing repo/harness-specific invariants to \`AGENTS.md\` or the invoking starter prompt.`
}

export function buildClosedLoopApplySentence(): string {
    return 'At wrap-up, apply any user-approved `AP*`/`SP*` self-improvements (bumping `AUDIT_PROMPT_REVISION` and prompt tests, rebuilding/restarting the MCP server if prompt handlers changed) and approved starter prompt or companion skill updates.'
}

export function buildAuditCommitAndRunStep(
    stepNumber: number,
    auditKind: 'code-quality' | 'performance' | 'security'
): string {
    return `${String(stepNumber)}. Commit via the target repo's commit helper when one exists (omitting manual \`--confidence\` when validation passes). Do not add an audit plan file to the repository. When a registered \`(workspace_id, project_number)\` pair exists, record \`mj.git.recordAuditRun\` (\`audit_kind: '${auditKind}'\`, \`scope_paths\`, \`head_sha\`, \`pass_count\`, \`outcome: 'converged' | 'passed' | 'findings_open'\`, \`open_counts\`, \`fixed_counts\`, \`entry_id?\`, \`model?\` as \`"<model>"\` or \`"<model> (<effort>)"\`).\n**Rule**: If you don't make changes, do not commit.`
}
