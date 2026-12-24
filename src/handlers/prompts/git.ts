/**
 * Memory Journal MCP Server - Git History Prompts
 *
 * Prompts: commit, quickcommit
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import { ValidationError } from '../../types/errors.js'
import { sanitizeDisplayIdentifier } from '../resources/fencing-helpers.js'
import type { InternalPromptDef } from './index.js'

const VALID_COMMIT_VALIDATIONS = new Set(['lint', 'none', 'full'])

function buildCommitInvocationBody(includeValidationParamNote: boolean): string {
    const validationParamNote = includeValidationParamNote
        ? " Distinct from this prompt's `validation` parameter (`lint` / `none` / `full`)."
        : ''
    return `Stage your changes and commit. Use the bundled \`memory-journal-mcp commit\` CLI as the primary commit method (or a repository-local wrapper such as \`pnpm exec tsx scripts/commit.ts\` if present). Otherwise, fall back to standard \`git commit\` with Conventional Commits format.

> [!WARNING]
> **DO NOT USE \`git add .\`, \`git commit -a\`, OR \`--add .\`**. Stage ONLY the specific files you modified (e.g., \`--add src/foo.ts\`) to avoid committing in-progress work from other agents or humans. Only stage all files if the user explicitly asks you to commit everything.

> [!WARNING]
> **Scratch & Sensitive File Guards:** \`memory-journal-mcp commit\` **aborts before staging** on:
> - **Scratch paths**: \`scratch/\`, \`.agents/scratch/\`, \`*scratch.[cm]?[jt]s\`.
> - **Sensitive files & conflicts**: \`.env*\` (excluding templates), \`secrets.env\`, \`*.pem\`, \`*.key\`, \`*.p12\`, \`*.pfx\`, \`id_ed25519\`/\`id_rsa\`, \`*issues.jsonl\`, \`.agents/cache/\`, or unmerged conflict states.
> - **Temp files**: Write temporary files (including \`--history-file\` payloads) to a temporary directory outside the repository.

> **PowerShell Note:** When running commands in Windows PowerShell 5.1, separate sequential commands with semicolons (\`;\`) rather than \`&&\` or \`||\`.

**\`memory-journal-mcp commit\` CLI Reference:**
\`\`\`bash
memory-journal-mcp commit --msg "type(scope): subject" --impact <0.0-1.0> [--confidence <0.0-1.0>] [--validation <passed|none|failed>] --add <path> [--add <path2> | --add-file <path>] [--no-history | --history "<summary>" | --history-file <path>] [--journal]
\`\`\`

Key flags:
- \`--msg\` / \`-m\` / \`--message\` **(Required)**: Conventional commit subject (\`type(scope): subject\`). Also accepted as the first positional argument.
- \`--impact <0.0-1.0>\` **(Required)**: Blast radius score. Must be provided explicitly (no default). Score user-visible \`feat\`/\`perf\` commits \`>= 0.4\` so release notes include them (\`CHANGELOG ADVISORY\` warns below \`0.4\`).
- \`--confidence <0.0-1.0>\` *(Optional)*: Verification rigor score (\`--trust\` is a deprecated alias). When omitted, \`memory-journal-mcp commit\` automatically computes audit-driven dynamic trust from \`audit_runs\` + staged SHA-ancestry freshness (\`0.25\` baseline/new-file fallback, \`+1\` pending edit decay, \`0.00\` on \`--validation failed\` or open Critical findings).
- \`--validation <passed|none|failed>\` *(Optional, default: \`passed\`)*: Validation outcome (\`passed\`, \`none\`, or \`failed\`; aliases \`pass\`→\`passed\`, \`fail\`→\`failed\`, \`skip\`→\`none\`).${validationParamNote}
- \`--add <path>\` / \`--add-file <path>\`: Explicit file path(s) to stage (repeatable \`--add\`, positional arguments after the subject, or newline-delimited \`--add-file\` outside the repo for large diffs).
- \`--history "<text>"\` / \`--history-file <path>\` / \`--no-history\`: Narrative for the \`History-Entry\` trailer and journal body. For multi-line text, write to a temp file outside the repo and pass \`--history-file\`; pass \`--no-history\` on trivial changes to avoid missing-history warnings.
- \`--journal\`: Create an automated \`commit-narrative\` journal entry with committed file \`anchors\` and \`auto_link: true\` (\`workspace_id\` and \`project_number\` auto-resolve from config/CWD).
- \`--journal-project <id>\`: Optionally assert/override the numeric project ID for the journal entry (auto-enables \`--journal\` and rejects cross-workspace conflicts).
- \`--session-id <id>\`, \`--tags <tag>\`, \`--relate <id[:type]>\`, \`--significance <type>\`, \`--category <cat>\`, \`--cwd <path>\`, \`--no-auto-link\`, \`--dry-run-links\`: Optional journal attribution, linking, and working-directory controls.

**Scoring Guide (CRITICAL: Do NOT rubber-stamp 1.0!):**
- \`--impact\`: \`0.1-0.2\` (trivial docs/chores) | \`0.3-0.5\` (standard fixes/features) | \`0.6-0.8\` (cross-module features) | \`0.9-1.0\` (core architecture/breaking/security)
- \`--confidence\` *(omit to auto-compute from \`audit_runs\`; pass manually only when overriding)*:
  - \`0.0\`: Failed validation or open Critical findings (\`--validation failed\`).
  - \`0.25\`: Unaudited baseline, brand-new un-audited files, or skipped validation (\`--validation none\`).
  - \`0.6-0.8\`: Partially audited or decayed modules where targeted lint/typecheck passed (\`--validation passed\`).
  - \`0.85-1.0\`: Converged Big Four + \`audit_profile\` modules verified with passing mechanical gates (\`--validation passed\`; never inflate unaudited typo/chore edits to \`1.0\`).
- \`--validation\`: \`passed\` (default; gates ran and passed), \`none\` (gates intentionally skipped, e.g. \`quickcommit\` or prompt \`validation=none\`), or \`failed\` (gates failed).`
}

const JOURNAL_ENTRY_BODY = `For substantive changes (impact >= 0.4), ensure a journal entry is created:
- **Primary:** Pass \`--journal\` (and \`--session-id <id>\` / \`--relate <id>:<type>\` when applicable) to \`memory-journal-mcp commit\` to automate journal creation, file \`anchors\`, and heuristic linking.
- **Fallback:** Without the commit wrapper, create the entry via Code Mode (\`mj.core.createEntry\`), \`create_entry\`, \`memory-journal-mcp entry create\`, or the \`create-entry\` prompt with explicit \`workspace_id\`, \`project_number\`, \`session_id\`, \`tags: ["commit-narrative", ...]\`, scores (\`impact_score\`, audit-grounded \`trust_score\`, \`validation_status\`), and \`auto_context: { commits: ["<sha>"] }\`.`

function buildCommitPromptDefinition(): InternalPromptDef {
    return {
        name: 'commit',
        description: 'Procedure for committing code changes with intelligent validation gates',
        icons: [ICON_PROMPT],
        arguments: [
            {
                name: 'validation',
                description:
                    'Validation level: lint (default, lint+typecheck), none (skip), full (all checks+tests)',
                required: false,
            },
        ],
        handler: (args: Record<string, string> | undefined, _db: IDatabaseAdapter) => {
            const rawValidation = args?.['validation']?.trim().toLowerCase()
            const validation =
                rawValidation !== undefined && rawValidation !== '' ? rawValidation : 'lint'
            if (!VALID_COMMIT_VALIDATIONS.has(validation)) {
                throw new ValidationError(
                    `Invalid validation level '${sanitizeDisplayIdentifier(args?.['validation'] ?? '', 64)}'. Expected one of: lint, none, full.`
                )
            }

            let validationText: string
            if (validation === 'none') {
                validationText = `\n## 1. Validation (Bypassed)\n> [!NOTE]\n> **Validation Bypassed**: You are executing a quick commit. Validation gates have been bypassed. Only proceed if you are confident the changes are safe or trivial.`
            } else if (validation === 'lint') {
                validationText = `\n## 1. Validation (MANDATORY)\nYou MUST run the project's linting and type-checking tools before committing.\n- Consult the project's config files (\`package.json\`, \`Makefile\`, \`pyproject.toml\`, etc.) to determine the appropriate command (e.g., standard lint/check scripts, \`cargo clippy\`, \`ruff check .\`).\n- If any gate fails, attempt to auto-fix the issue or request human-in-the-loop (HITL) assistance.\n- **Graceful Fallback**: If you cannot determine the appropriate validation command for this project, warn the user, proceed without validation, and lower your confidence score.`
            } else {
                validationText = `\n## 1. Validation (MANDATORY)\nYou MUST run the project's full validation suite (linting, type-checking, build, tests) before committing.\n- Consult the project's config files (\`package.json\`, \`Makefile\`, \`pyproject.toml\`, etc.) to determine the appropriate command (e.g., standard check/test scripts, \`cargo test\`, \`pytest\`).\n- If any gate fails, attempt to auto-fix the issue or request human-in-the-loop (HITL) assistance.\n- **Graceful Fallback**: If you cannot determine the appropriate validation command for this project, warn the user, proceed without validation, and lower your confidence score.`
            }

            const promptText = `# Git History Commit Workflow

You are initiating a high-integrity procedure for committing code changes. You must follow these steps EXACTLY.
${validationText}

## 2. Commit Invocation
${buildCommitInvocationBody(true)}

## 3. Journal Entry
${JOURNAL_ENTRY_BODY}`

            return {
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text: promptText,
                        },
                    },
                ],
            }
        },
    }
}

function buildQuickCommitPromptDefinition(): InternalPromptDef {
    return {
        name: 'quickcommit',
        description:
            'Quick commit for configuration, documentation, Markdown, and text files — skips lint/typecheck, commits directly',
        icons: [ICON_PROMPT],
        handler: (_args: Record<string, string> | undefined, _db: IDatabaseAdapter) => {
            const promptText = `# Quick Commit Workflow

For non-application file changes (configuration, documentation, Markdown, text files, or changes already verified externally). Skips lint/typecheck — pass \`--validation none\` (and \`--no-history\` for trivial edits unless recording a substantive narrative). Use the \`commit\` prompt for application source code.

## 1. Commit Invocation
${buildCommitInvocationBody(false)}

## 2. Journal Entry
${JOURNAL_ENTRY_BODY}`

            return {
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text: promptText,
                        },
                    },
                ],
            }
        },
    }
}

export function getGitPromptDefinitions(): InternalPromptDef[] {
    return [buildCommitPromptDefinition(), buildQuickCommitPromptDefinition()]
}
