/**
 * Memory Journal MCP Server - `maintain-code-map` Workflow Prompt Definition
 *
 * [INTENT] Guides agents through creating or refreshing an archetype-adaptive `docs/code-map.md`
 * (`ARCH_FLOW` Mermaid diagram + `BLAST_RADIUS` change-trigger matrix + archetype contract sections)
 * discovered automatically by `memory://briefing/{+repo}` and `memory://repo-map/{+repo}`.
 * [BOUNDARY] `READ`-scoped (`READ_PROMPT_NAMES`), enforces `.strict()` argument parsing, suppresses
 * ambient `process.cwd()` guidance when network transport is active (`isEffectiveNetworkTransport`), and never echoes
 * unregistered `workspace_id` inputs unfenced.
 */

import { z } from 'zod'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { BriefingConfig } from '../resources/shared.js'
import { sanitizeDisplayIdentifier } from '../resources/fencing-helpers.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import { exactRegistryKey } from '../../utils/write-scope.js'
import {
    emptyWorkspaceToUndefined,
    preprocessProjectNumber,
    validateAdversarialPromptScope,
} from './adversarial-args.js'
import { buildClosedLoopApplySentence } from './adversarial-audit-factory.js'
import type { InternalPromptDef } from './index.js'

export const CODE_MAP_MODES = ['auto', 'bootstrap', 'refresh'] as const
export type CodeMapMode = (typeof CODE_MAP_MODES)[number]

export const CODE_MAP_ARCHETYPES = [
    'auto',
    'web-api',
    'cli',
    'library',
    'monorepo',
    'mcp-server',
] as const
export type CodeMapArchetype = (typeof CODE_MAP_ARCHETYPES)[number]

const ARCHETYPE_ALIASES: Readonly<Record<string, CodeMapArchetype>> = {
    web: 'web-api',
    api: 'web-api',
    'full-stack': 'web-api',
    fullstack: 'web-api',
    service: 'web-api',
    lib: 'library',
    sdk: 'library',
    package: 'library',
    mcp: 'mcp-server',
}

const MAX_ENUM_INPUT_LEN = 64

function preprocessMode(val: unknown): unknown {
    if (typeof val !== 'string') return val
    if (val.length > MAX_ENUM_INPUT_LEN) return val
    const trimmed = val.trim().toLowerCase()
    return trimmed === '' ? undefined : trimmed
}

function preprocessArchetype(val: unknown): unknown {
    if (typeof val !== 'string') return val
    if (val.length > MAX_ENUM_INPUT_LEN) return val
    const trimmed = val.trim().toLowerCase()
    if (trimmed === '') return undefined
    return Object.hasOwn(ARCHETYPE_ALIASES, trimmed) ? ARCHETYPE_ALIASES[trimmed] : trimmed
}

const maintainCodeMapArgsSchema = z
    .object({
        mode: z.preprocess(preprocessMode, z.enum(CODE_MAP_MODES).optional()),
        archetype: z.preprocess(preprocessArchetype, z.enum(CODE_MAP_ARCHETYPES).optional()),
        workspace_id: z.preprocess(emptyWorkspaceToUndefined, z.string().max(255).optional()),
        project_number: z.preprocess(
            preprocessProjectNumber,
            z.number().int().positive().optional()
        ),
    })
    .strict()

const MAINTAIN_CODE_MAP_ARGUMENTS = [
    {
        name: 'mode',
        description:
            "Workflow mode ('auto' | 'bootstrap' | 'refresh', default: 'auto' — inspects whether a code-map.md already exists)",
        required: false,
    },
    {
        name: 'archetype',
        description:
            "Project architecture profile ('auto' | 'web-api' | 'cli' | 'library' | 'monorepo' | 'mcp-server'; aliases: web/api/fullstack/full-stack/service, lib/sdk/package, mcp; default: 'auto')",
        required: false,
    },
    {
        name: 'workspace_id',
        description: 'Optional registered workspace_id in projectRegistry',
        required: false,
    },
    {
        name: 'project_number',
        description: 'Optional GitHub/registry project number pair-validated with workspace_id',
        required: false,
    },
]

const ARCHETYPE_SECTION_SPECS: Readonly<Record<Exclude<CodeMapArchetype, 'auto'>, string>> = {
    'web-api':
        '- **Selected Archetype (`web-api` — Web / Full-Stack App or Backend Service)**:\n  - H2 #4: `## Routes, Middleware & API Contracts` (`34` chars) — primary HTTP/RPC routers, auth/session/validation middleware, and request/response schema boundaries.\n  - H2 #5: `## Data Models & External Services` (`31` chars) — ORM/SQLite/SQL schemas, migration directories, caches/queues, and third-party API clients.',
    cli: '- **Selected Archetype (`cli` — Command-Line Interface / Tooling)**:\n  - H2 #4: `## CLI Commands, Flags & Exit Codes` (`32` chars) — command groups, argv parser/schema definitions, stdout/stderr contracts, and exit-code conventions.\n  - H2 #5: `## Config, I/O & Subprocess Boundaries` (`35` chars) — config discovery order, filesystem containment, and child-process/network execution rules.',
    library:
        '- **Selected Archetype (`library` — Reusable Library / SDK / Package)**:\n  - H2 #4: `## Public Exports & Type Contracts` (`31` chars) — package entrypoints (`exports`), core public types/schemas, and stability/deprecation invariants.\n  - H2 #5: `## Build, Bundle & Compatibility Rules` (`35` chars) — bundler/compiler outputs, runtime compatibility targets, and zero-dependency or tree-shaking constraints.',
    monorepo:
        '- **Selected Archetype (`monorepo` — Multi-Package Workspace)**:\n  - H2 #4: `## Workspace Packages & Dependency DAG` (`35` chars) — `apps/*`, `packages/*`, or `crates/*` ownership table and allowed inter-package import directions.\n  - H2 #5: `## Shared Contracts & Build Pipeline` (`33` chars) — shared schema/config packages, task-runner topological order, and cross-package test gates.',
    'mcp-server':
        '- **Selected Archetype (`mcp-server` — Model Context Protocol Server)**:\n  - H2 #4: `## Tool, Resource & Prompt Architecture` (`36` chars) — tool groups/filtering, `memory://` or domain resources, prompts, transport/auth boundaries, and any repo-local `generate:code-map` markers.',
}

function buildArchetypeGuidance(archetype: CodeMapArchetype): string {
    if (archetype !== 'auto') {
        return ARCHETYPE_SECTION_SPECS[archetype]
    }
    return `- **Archetype Auto-Detection (\`archetype: "auto"\`)**: Classify the repository from its manifests and entrypoints, then include the matching H2 #4–#5 contract sections (all titles \`<= 40\` chars):
  - **\`monorepo\`** (\`pnpm-workspace.yaml\`, \`package.json#workspaces\`, \`Cargo.toml#[workspace]\`, \`uv\` workspace): \`## Workspace Packages & Dependency DAG\` + \`## Shared Contracts & Build Pipeline\`.
  - **\`mcp-server\`** (\`@modelcontextprotocol/*\`, \`mcp\` SDK): \`## Tool, Resource & Prompt Architecture\` (preserve and run any existing \`generate:code-map\` script/markers).
  - **\`web-api\`** (Next.js, React/Vite, Hono, Express, Fastify, FastAPI, Django, Flask, Gin, Axum): \`## Routes, Middleware & API Contracts\` + \`## Data Models & External Services\`.
  - **\`cli\`** (\`package.json#bin\`, \`[[bin]]\`, \`[project.scripts]\`, \`cmd/\`): \`## CLI Commands, Flags & Exit Codes\` + \`## Config, I/O & Subprocess Boundaries\`.
  - **\`library\`** (reusable SDK/package without HTTP server or primary CLI): \`## Public Exports & Type Contracts\` + \`## Build, Bundle & Compatibility Rules\`.`
}

function buildModeNote(mode: CodeMapMode): string {
    if (mode === 'bootstrap') {
        return '- **Mode (`bootstrap`)**: Create `docs/code-map.md` (unless `test-server/code-map.md` or root `code-map.md` already exists, in which case upgrade that existing file in place rather than creating a duplicate).'
    }
    if (mode === 'refresh') {
        return '- **Mode (`refresh`)**: Inspect recent commits since the code map\'s `Last updated:` date; fast-exit with zero edits if no entrypoints, routes, CLI flags, schemas, packages, or architectural boundaries changed.'
    }
    return '- **Mode (`auto`)**: Check `test-server/code-map.md`, `docs/code-map.md`, and `code-map.md` in that discovery order — refresh the existing file if found (fast-exiting if already accurate), otherwise create `docs/code-map.md`.'
}

function buildScopeLine(
    safeWs: string | undefined,
    projectNumber: number | undefined,
    suppliedUnregistered: boolean,
    isNetwork: boolean
): string {
    if (safeWs !== undefined) {
        const projNote =
            projectNumber !== undefined ? `, \`project_number: ${String(projectNumber)}\`` : ''
        return `- **Target Scope**: \`workspace_id: "${safeWs}"\`${projNote} — read \`memory://repo-map/${safeWs}?depth=2\` for live structure.`
    }
    if (suppliedUnregistered) {
        return '- **Target Scope**: The supplied `workspace_id` is not registered in `projectRegistry`. Verify registered keys via `list_projects` (`mj.admin.listProjects`) or register the repository first via `project-setup` before reading repo-scoped resources.'
    }
    if (isNetwork) {
        return '- **Target Scope**: Network transport active (ambient `process.cwd()` fallback disabled) — resolve a registered `<repo>` via `list_projects` and read `memory://repo-map/<repo>?depth=2`.'
    }
    return '- **Target Scope**: Read `memory://repo-map/<repo>?depth=2` for a registered project (or `memory://repo-map?depth=2` in single-repo local stdio mode).'
}

function buildMaintainCodeMapBody(options: {
    mode: CodeMapMode
    archetype: CodeMapArchetype
    matchedWorkspace: string | undefined
    projectNumber: number | undefined
    suppliedUnregistered: boolean
    isNetwork: boolean
}): string {
    const safeWs =
        options.matchedWorkspace !== undefined
            ? sanitizeDisplayIdentifier(options.matchedWorkspace)
            : undefined
    const repoUri = safeWs !== undefined ? `memory://repo-map/${safeWs}` : 'memory://repo-map/{+repo}'

    return `# Maintain Architecture Code Map Workflow (\`docs/code-map.md\`)

${buildScopeLine(safeWs, options.projectNumber, options.suppliedUnregistered, options.isNetwork)}
${buildModeNote(options.mode)}
${buildArchetypeGuidance(options.archetype)}

Follow these 4 steps sequentially so agents receive both the live directory tree (\`${repoUri}\`) and a token-budgeted architecture & blast-radius map:

## 1. Orient via Live Repo Map & Structural Delta
- Read \`${repoUri}?depth=2\` (stateless — omit \`pin_session\`) to inspect directory counts, polyglot file-header labels (TS/JS, Python, Go, Rust, PowerShell/Shell, \`package.json\`, \`pyproject.toml\`, \`Cargo.toml\`), git recency, and any existing \`Code map:\` line.
- When refreshing an existing code map, check recent commits via \`mj.git.getCommitHistory({ maxCount: 15, summary: true })\` (when registered). If no entrypoints, routes, CLI flags, schemas, packages, or architectural boundaries changed and all cited paths still exist on disk, **fast-exit without modifying files**.
- If multiple repositories are registered (\`mj.admin.listProjects\`), note any direct upstream/downstream peer repositories that share contracts with this codebase.

## 2. Author or Update \`docs/code-map.md\` Within the Discovery Window
- **Discovery & Budget Rules**: \`memory://briefing\` and \`memory://repo-map\` scan only the first **\`65,536\` UTF-8 bytes (\`64 KB\`)** of \`test-server/code-map.md\`, \`docs/code-map.md\`, or \`code-map.md\`, indexing \`Last updated: YYYY-MM-DD\` and the **first \`6\` \`## \` H2 headings** (each truncated at **\`40\` characters**).
- Keep all primary H2 titles \`<= 40\` characters and place these universal sections first:
  1. \`## Runtime & Architecture Boundaries\` (\`33\` chars): Stack, runtime/OS constraints, primary entrypoints, and trust/security boundaries.
  2. \`## Architecture & Request Flow\` (\`27\` chars): Enclose a single fenced \`\`\`mermaid \`flowchart TD\` (or \`flowchart LR\`, \`<= 40\` lines) inside \`<!-- BEGIN: ARCH_FLOW -->\` … \`<!-- END: ARCH_FLOW -->\`:
     - Quote every node label containing colons, slashes, or parentheses, citing **concrete repo-relative file or directory paths** (e.g. \`Entry["src/index.ts: HTTP entrypoint"] --> Auth["src/middleware/auth.ts: JWT guard"]\`).
     - Trace end-to-end execution from ingress -> auth/validation -> core domain -> storage/external APIs. Omit emojis, ASCII box art, HTML tags, and \`click\` directives.
  3. \`## Blast-Radius & Change-Trigger Matrix\` (\`36\` chars): Enclose a Markdown table (\`Change Trigger\` | \`Coupled Surfaces That Break If Missed\` | \`Verification Gate\`) inside \`<!-- BEGIN: BLAST_RADIUS -->\` … \`<!-- END: BLAST_RADIUS -->\`.
     - Cover high-coupling changes: schemas/migrations, auth/middleware, public routes/CLI flags/exports, env/config keys, and shared monorepo/peer-repo contracts.
  4. **H2 #4–#5 (Archetype Sections)**: Add the archetype-tailored contract section(s) listed above.
- **No Duplicate Static Directory Tree**: Do **not** paste a manual directory tree into \`docs/code-map.md\` (unless the repository already runs an automated \`generate:code-map\` script) — \`${repoUri}\` serves the live tree with zero commit churn. Add a 1-line pointer to \`${repoUri}\` instead.

## 3. Ground-Truth & Hygiene Verification
- Verify on disk that **every** repo-relative file and directory path cited inside \`ARCH_FLOW\` and \`BLAST_RADIUS\` actually exists (zero hallucinated or stale paths).
- Confirm zero machine-local home paths (\`C:\\Users\\...\`, \`/Users/...\`, \`/home/...\`), secrets, or credentials appear anywhere in the file, and verify total size is \`<= 65,536\` UTF-8 bytes.
- Re-read \`${repoUri}?depth=1\` to confirm the \`Code map:\` header line renders \`updated ... · sections: ...\` with all expected H2 headings.

## 4. Review & Commit Gate
- **Interactive Sessions**: Present a concise summary of created/updated sections and await user review before committing.
- **Pre-Authorized Scheduled Automations**: Stage only the explicit code-map path (never \`git add .\`) and commit locally without pushing.
- **Closed-Loop Self-Improvement (\`CM1\`–\`CMn\`)**: If archetype detection or section constraints encountered friction, note concise portable improvement proposals (or \`None needed\`). ${buildClosedLoopApplySentence({ proposalTags: '`CM*`', includeAuditRevision: false })}`
}

export function getMaintainCodeMapPromptDefinitions(): InternalPromptDef[] {
    return [
        {
            name: 'maintain-code-map',
            description:
                'Workflow to bootstrap or refresh a token-budgeted, archetype-adaptive architecture code map (docs/code-map.md with ARCH_FLOW Mermaid & BLAST_RADIUS matrix) discovered by memory://briefing and memory://repo-map. Optional parameters: mode, archetype, workspace_id, project_number',
            arguments: MAINTAIN_CODE_MAP_ARGUMENTS,
            icons: [ICON_PROMPT],
            handler: (
                args: Record<string, string>,
                _db: IDatabaseAdapter,
                _teamDb?: IDatabaseAdapter,
                _github?: unknown,
                briefingConfig?: BriefingConfig,
                runtime?: object | null
            ) => {
                const parsed = maintainCodeMapArgsSchema.parse(args ?? {})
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
                const suppliedUnregistered =
                    parsed.workspace_id !== undefined && matchedWorkspace === undefined

                return {
                    messages: [
                        {
                            role: 'user',
                            content: {
                                type: 'text',
                                text: buildMaintainCodeMapBody({
                                    mode: parsed.mode ?? 'auto',
                                    archetype: parsed.archetype ?? 'auto',
                                    matchedWorkspace,
                                    projectNumber: scope.projectNumber,
                                    suppliedUnregistered,
                                    isNetwork: isEffectiveNetworkTransport(runtime),
                                }),
                            },
                        },
                    ],
                }
            },
        },
    ]
}
