/**
 * Memory Journal MCP Server - `onboard-audit` Admin Prompt Definition
 * [INTENT] Guides repository administrators through classifying, configuring, and verifying
 * audit kinds in `projectRegistry` (`audit_profile` / `audit_matchers`) and `record_audit_run`.
 * [BOUNDARY] Enforces `SCOPES.ADMIN` (`requiresAdminScope: true`) and `.strict()` argument
 * validation; never echoes unregistered raw `workspace_id` inputs unfenced.
 */

import { z } from 'zod'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { BriefingConfig } from '../resources/shared.js'
import {
    BIG_FOUR_CORE_AUDITS,
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    KNOWN_DOMAIN_AUDIT_SET,
    MAX_SCOPE_PATHS,
} from '../tools/audit-trust-paths.js'
import {
    AUDIT_PROFILE_SLUG_RE,
    MAX_AUDIT_MATCHER_KEYS,
    MAX_AUDIT_MATCHER_PREFIXES,
    MAX_AUDIT_PROFILE_ITEMS,
} from '../../utils/audit-profile-guards.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { exactRegistryKey } from '../../utils/write-scope.js'
import {
    emptyToUndefined,
    emptyWorkspaceToUndefined,
    preprocessProjectNumber,
    validateAdversarialPromptScope,
} from './adversarial-args.js'
import { buildClosedLoopApplySentence } from './adversarial-audit-factory.js'
import type { InternalPromptDef } from './index.js'

const onboardAuditArgsSchema = z
    .object({
        audit_kind: z.preprocess(
            emptyToUndefined,
            z
                .string()
                .regex(AUDIT_PROFILE_SLUG_RE, {
                    error: 'Invalid audit_kind: expected lowercase slug matching /^[a-z][a-z0-9-]{1,63}$/.',
                })
                .optional()
        ),
        workspace_id: z.preprocess(emptyWorkspaceToUndefined, z.string().max(255).optional()),
        project_number: z.preprocess(
            preprocessProjectNumber,
            z.number().int().positive().optional()
        ),
    })
    .strict()

const ONBOARD_AUDIT_ARGUMENTS = [
    {
        name: 'audit_kind',
        description:
            'Candidate audit slug to classify and onboard (lowercase ^[a-z][a-z0-9-]{1,63}$, e.g. doc-audit, sql-audit)',
        required: false,
    },
    {
        name: 'workspace_id',
        description: 'Registered project workspace_id in projectRegistry (exact key match)',
        required: false,
    },
    {
        name: 'project_number',
        description: 'GitHub/registry project number pair-validated with workspace_id',
        required: false,
    },
]

function buildUnregisteredWorkspaceGuidance(): string {
    return `# Onboard Audit Kind — Project Registration Required

The supplied \`workspace_id\` is not an exact registered key in \`projectRegistry\`.

1. **Register First**: Register the repository before configuring \`audit_profile\` or \`audit_matchers\`:
   - Invoke the \`project-setup\` prompt or call \`mj.admin.registerProject\` (\`register_project\`) with the project's canonical \`workspace_id\`, repository path, and \`project_number\`.
2. **Re-run Onboarding**: Once \`get_project\` confirms the registered entry, re-run \`onboard-audit\` with the exact registered \`workspace_id\` and \`project_number\`.

Do not mutate \`projectRegistry\` or call \`update_project\` until the project exists and the user approves the exact configuration diff.`
}

function buildAuditKindClassificationNote(auditKind: string | undefined): string {
    if (auditKind === undefined) {
        return '- **Candidate `audit_kind`**: Not supplied yet — ask the user for the workflow name and classify it in Step 2.'
    }
    if (BIG_FOUR_CORE_AUDIT_SET.has(auditKind)) {
        return `- **Candidate \`audit_kind\`: \`${auditKind}\` (Big Four Core Audit)**: **No registry change is needed.** Core slugs (\`${BIG_FOUR_CORE_AUDITS.join('`, `')}\`) are built into the core trust tier (0.55 by default; 0.40/0.44 with \`'dynamic-test'\`, or 0.52/0.61 with \`'test-audit'\` only — see Step 2) and must **never** be added to \`audit_profile\` or \`audit_matchers\`. Record runs directly via \`record_audit_run\` (\`mj.git.recordAuditRun\`) with \`audit_kind: '${auditKind}'\`.`
    }
    if (KNOWN_DOMAIN_AUDIT_SET.has(auditKind)) {
        return `- **Candidate \`audit_kind\`: \`${auditKind}\` (Built-in Domain Audit)**: Add \`'${auditKind}'\` to \`audit_profile\` via Step 5 (optionally overriding its default path matchers in \`audit_matchers\`).`
    }
    return `- **Candidate \`audit_kind\`: \`${auditKind}\` (Custom Supplementary Audit)**: Add \`'${auditKind}'\` to \`audit_profile\` and map its repo-relative path prefixes in \`audit_matchers\` via Step 5.`
}

function buildOnboardAuditBody(
    auditKind: string | undefined,
    matchedWorkspace: string | undefined,
    projectNumber: number | undefined
): string {
    const coreList = BIG_FOUR_CORE_AUDITS.map((s) => `\`${s}\``).join(', ')
    const domainList = Array.from(KNOWN_DOMAIN_AUDIT_SET)
        .map((s) => `\`${s}\``)
        .join(', ')
    const defaultProfile = DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE.map((s) => `\`${s}\``).join(', ')
    const scopeLine =
        matchedWorkspace !== undefined
            ? `- **Registered Target**: \`workspace_id: "${fenceNonCanonicalRefOrKey(matchedWorkspace)}"\`${projectNumber !== undefined ? `, \`project_number: ${String(projectNumber)}\`` : ''}`
            : '- **Registered Target**: Determine the exact registered `workspace_id` and `project_number` via `list_projects` / `get_project` before making any changes.'

    return `# Onboard Audit Kind Workflow (Admin)

${scopeLine}
${buildAuditKindClassificationNote(auditKind)}

Follow these steps sequentially to classify and onboard an audit kind into audit-driven trust:

1. **Audit vs. Operational Check**: Confirm the workflow is a repeatable verification/assurance audit (produces findings counts and pass/converged/findings_open outcomes). Operational maintenance jobs (backups, syncs, release scripts) do not belong in \`audit_runs\`.
2. **Slug & Tier Classification**:
   - Slugs must match \`/^[a-z][a-z0-9-]{1,63}$/\`.
   - **Big Four Core** (${coreList}): **No registry change** — call \`record_audit_run\` directly. Core slugs must **never** appear in \`audit_profile\` or \`audit_matchers\`.
   - **Built-in Domain** (${domainList}): Supported out of the box when listed in \`audit_profile\`.
     - *Default supplementary profile*: When omitted, defaults to ${defaultProfile}.
     - *Tiered runtime weights*: Adding \`'dynamic-test'\` and/or \`'test-audit'\` activates order-preserving weights (\`dynamic-test > Big Four each > test-audit > supplementary\`): \`0.25 + 0.40 Big4 + 0.20 dynamic-test + 0.15 supp\` (only \`dynamic-test\`), \`0.25 + 0.52 Big4 + 0.12 test-audit + 0.11 supp\` (only \`test-audit\`; \`0.61 + 0.14\` sole), or \`0.25 + 0.40 Big4 + 0.18 dynamic-test + 0.09 test-audit + 0.08 supp\` (both; \`0.44 + 0.22 + 0.09\` when \`N=2\`).
     - *Opt-in exclusion*: \`'fuzz-test'\` stays excluded by default.
   - **Custom Supplementary**: Any other valid slug added to \`audit_profile\` with repo-relative path prefixes in \`audit_matchers\`.
3. **Verify Real Paths & Matching Semantics**:
   - Inspect the target repository on disk to confirm every proposed \`audit_matchers\` prefix exists.
   - \`scopePathCoversFile\` matches exact file paths (e.g. \`README.md\`) or directory prefixes (e.g. \`src/auth\` covers \`src/auth/*\` without trailing slashes; never use \`*\`, leading \`/\`, backslashes, or \`..\`).
   - Enforced limits: \`scope_paths <= ${String(MAX_SCOPE_PATHS)}\`, \`audit_profile <= ${String(MAX_AUDIT_PROFILE_ITEMS)}\` items, \`audit_matchers <= ${String(MAX_AUDIT_MATCHER_KEYS)}\` keys with \`<= ${String(MAX_AUDIT_MATCHER_PREFIXES)}\` prefixes per key.
4. **HITL Gate**: Never mutate \`projectRegistry\` in scheduled/autonomous mode without explicit pre-authorization. Present the proposed \`audit_profile\` / \`audit_matchers\` diff and await explicit user approval.
5. **Read-Merge-Write & Verify (\`get_project\` → merge → \`update_project\` → \`get_audit_trust\`)**:
   - Call \`get_project\` (\`mj.admin.getProject\`) first (mandatory) to inspect current \`audit_profile\` and \`audit_matchers\`.
   - **Merge** the new slug/prefixes with existing entries (\`update_project\` replaces whole fields; keep \`doc-audit\` unless the user intentionally drops it).
   - Apply via \`update_project\` (\`mj.admin.updateProject\`, requires admin scope).
   - Call \`get_audit_trust\` (\`mj.git.getAuditTrust\`) once to verify the updated trust breakdown, then report the result.
6. **Repo-Local Starter Prompt**: Author or update the repository's starter prompt so completed runs call \`record_audit_run\` (\`mj.git.recordAuditRun\`) with the onboarded \`audit_kind\`, normalized \`scope_paths\`, \`head_sha\`, \`pass_count\`, \`outcome\`, and \`open_counts\`/\`fixed_counts\`.
7. **External Audit Tools**: For external scanners/linters outside MCP, persist results via \`node dist/cli/commands/audit-trust.js --record-stdin-json\`.
8. **New Built-in Domain Slugs**: Promoting a slug into the built-in domain set (${domainList}) is an **upstream maintainer PR only** in \`memory-journal-mcp\`.
9. **Closed-Loop Self-Improvement (\`AP1\`–\`APn\`)**: If onboarding surfaces schema friction, unclear limits, or matcher edge cases, include a brief portable **Prompt Self-Improvement Proposals (\`AP1\`–\`APn\`)** table (or \`None needed\`) for \`onboard-audit\` or companion docs. ${buildClosedLoopApplySentence({ proposalTags: '`AP*`', includeAuditRevision: false })}`
}

export function getAuditOnboardingPromptDefinitions(): InternalPromptDef[] {
    return [
        {
            name: 'onboard-audit',
            description:
                'Admin-scoped workflow to classify and onboard core, domain, or custom supplementary audit kinds into projectRegistry (get_project -> merge -> update_project -> get_audit_trust) and record_audit_run. Optional parameters: audit_kind, workspace_id, project_number',
            arguments: ONBOARD_AUDIT_ARGUMENTS,
            icons: [ICON_PROMPT],
            capabilities: { requiresAdminScope: true },
            handler: (
                args: Record<string, string>,
                _db: IDatabaseAdapter,
                _teamDb?: IDatabaseAdapter,
                _github?: unknown,
                briefingConfig?: BriefingConfig,
                runtime?: object | null
            ) => {
                const parsed = onboardAuditArgsSchema.parse(args ?? {})
                const scope = validateAdversarialPromptScope(
                    parsed.workspace_id,
                    parsed.project_number,
                    briefingConfig,
                    undefined,
                    runtime
                )
                const registry = resolveEffectiveProjectRegistry(
                    briefingConfig?.projectRegistry,
                    runtime,
                    briefingConfig?.allowedIoRoots
                )
                const matchedWorkspace =
                    scope.effectiveWorkspaceId !== undefined && registry !== undefined
                        ? exactRegistryKey(scope.effectiveWorkspaceId, registry)
                        : undefined

                if (parsed.workspace_id !== undefined && matchedWorkspace === undefined) {
                    return {
                        messages: [
                            {
                                role: 'user',
                                content: {
                                    type: 'text',
                                    text: buildUnregisteredWorkspaceGuidance(),
                                },
                            },
                        ],
                    }
                }

                return {
                    messages: [
                        {
                            role: 'user',
                            content: {
                                type: 'text',
                                text: buildOnboardAuditBody(
                                    parsed.audit_kind,
                                    matchedWorkspace,
                                    scope.projectNumber
                                ),
                            },
                        },
                    ],
                }
            },
        },
    ]
}
