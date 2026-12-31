<!-- mcp-name: io.github.neverinfamous/memory-journal-mcp -->

# Agent-Optimized Reference: memory-journal-mcp

> **Notice to AI Agents:** You are reading the Agent-Optimized README. Do not read the human-facing `README.md` unless explicitly instructed to. This document condenses the architectural rules, validation patterns, and token-optimization strategies required to navigate and modify this repository effectively.

---

## Context & Navigation

The Memory Journal MCP is a multi-tenant SQLite-backed MCP server. It provides tools for journal management, GitHub integration, analytics, vector search, and team collaboration.

**Critical Reference Files:**

- **Code Map**: `test-server/code-map.md` - Start here for any architectural questions. It documents the directory tree, handler-to-tool mappings, error hierarchy, and key constants.
- **Tool Reference**: `test-server/tool-reference.md` - Complete reference of all tools organized into logical tool groups.
- **Security Policy**: `SECURITY.md` - Defines strict security and validation boundaries.

---

## Maximum Token Efficiency: Code Mode (`mj_execute_code`)

When orchestrating workflows or performing multi-step operations on behalf of a user, **always prioritize Code Mode**. 

- **Token Optimization**: Enables multi-step logic composition across all tool groups within a single sandboxed execution.
- **Sandbox Security**: Executes in a pre-warmed `node:worker_threads` V8 isolate pool + secondary `vm.createContext` boundary with V8 `codeGeneration: { strings: false, wasm: false }`, frozen prototypes and `mj.*` API surfaces, `Proxy: undefined`, host-side RPC allowlist (32 concurrent RPC calls, 5MB / depth-64 serialized RPC arg cap), static validation rules (50KB code cap), 30s timeout, and 100KB result egress cap with auto-compaction.
- **API Surface**: Exposed via the `mj.*` API (e.g., `mj.core.createEntry()`, `mj.search.searchEntries()`, `mj.github.getGithubIssues()`).
- **Proxy & Alias Invariants**: Array result proxies keep `sort`/`reverse` non-mutating and unwrap proxy elements in `indexOf`/`includes`/`lastIndexOf`, `createExecutionRpcBridge` deep-unwraps `wrapResult` proxies before `MessagePort.postMessage`, `findPrimaryArrayKey` excludes secondary metadata arrays (`suggested_links`, `audit_profile`, `drifted_files`, `cross_project_bridges`, `cross_session_bridges`, `shared_tags`), `resolveContentLikeKey` preserves `description` on GitHub project/milestone tools, alias normalizers delete promoted alias keys only when canonical keys are absent or equal (preserving conflicting alias keys so strict Zod fails closed, never inflating empty required strings; finding counts also promote `medium` → `moderate`), and `createGroupApi` catches preserve structured `formatHandlerError` fields.
- **Readonly Contract**: `--tool-filter readonly` (env: `MEMORY_JOURNAL_MCP_TOOL_FILTER=readonly`, config key `toolFilter`) keeps the `core`, `search`, `analytics`, `relationships`, `io`, `git`, and `codemode` groups, then drops tools whose `readOnlyHint` is not `true` from registration, `tools/list`, and `tools/call`. `update_configuration` and `mj_execute_code` stay registered. Code Mode also limits `mj.*` dispatch to `readOnlyHint: true`.

---

## Architectural Directives

When modifying the codebase, you must adhere strictly to these architectural patterns:

### 1. Dual-Schema Validation (CRITICAL)

The MCP SDK has a known limitation: it validates inputs against our schemas *before* our handler code runs. If an SDK validation fails, it throws an opaque `-32602 InvalidParams` error that completely bypasses our internal, user-friendly error formatting.

To solve this, we use the **Dual-Schema Pattern**. Every tool must define two Zod schemas:

- **SDK-Facing (`inputSchema`)**: Extremely relaxed. `register-tools.ts` applies `.partial().loose()` to `inputSchema` (and `.loose()` to `outputSchema`) at SDK registration time while `list-interceptor.ts` filters `tools/list` against the active tool filter, allowing `{}` or missing fields to pass through the SDK boundary. Any SDK-level `-32602` validation errors on preprocessed/piped schemas are intercepted by `call-interceptor.ts` and converted into structured `{ success: false, code: "VALIDATION_ERROR" }` responses.
- **Handler-Internal**: Extremely strict. Inside the tool handler, the `try/catch` block uses a rigid schema with exact requirements.

If internal validation fails (either via `strictSchema.parse(params)` throwing a `ZodError` or by explicitly throwing a `ValidationError`), `formatHandlerError(error)` catches it and returns a structured `{ success: false, error: "...", code: "VALIDATION_ERROR", category: "validation", suggestion: "...", recoverable: false }` response.

### 2. Structured Error Handling

Never allow raw MCP exceptions to leak to the client. All tool handlers must wrap their execution in a `try/catch` and return the result of `formatHandlerError(error)`.

```typescript
// Adjust relative depth: '../../' from src/handlers/tools/*.ts, '../../../' from src/handlers/tools/<group>/*.ts, etc.
import { ValidationError } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'

export const handler = async (params: unknown) => {
    try {
        // Strict internal validation
        const input = strictSchema.parse(params);
        // ... tool logic ...
        return { success: true, ...result };
    } catch (error) {
        return formatHandlerError(error); // Serializes gracefully
    }
}
```

All errors must extend `MemoryJournalMcpError` (`ValidationError`, `ResourceNotFoundError`, `QueryError`, `ConnectionError`, `ConfigurationError`, `PermissionError` re-exported from `src/types/index.ts`; `AuthorizationError`, `ConflictError`, `AggregateMcpError` exported directly from `src/types/errors.ts`; `SecurityError`, `InvalidDateFormatError`, `PathTraversalError`, and per-response nonce fencing helpers in `src/utils/untrusted-fencing.ts` re-exported via `src/utils/security-utils.ts`; and `OAuthError` (plus concrete `OAuthError` subclasses in `src/auth/errors.ts`)).

### 3. Multi-Tenancy & `workspace_id`

The server supports strict data isolation using `workspace_id`.

- All CRUD, Search, and Analytics tools accept a `workspace_id`. 
- If omitted, the server auto-resolves `workspace_id` from `project_number` (via `PROJECT_REGISTRY`) or `process.cwd()` (stdio only; suppressed when `runtime.networkTransport === true`) before falling back to `DEFAULT_WORKSPACE_ID` (default: `default`).
- The `workspace_id` is assigned upon creation and cannot be overwritten directly on standard updates; cross-workspace entry migration uses `update_entry` with `workspace_id: '*'` and `target_workspace_id` (omitting `project_number` when `target_workspace_id` is registered so destination `project_number` resolves automatically without triggering source-project ownership rejection).
- Read, search, and visualization tools accept `workspace_id: "*"` to query across all workspaces (`resolveWorkspaceId('*')` preserves wildcard sentinel `'*'`); `create_entry` rejects `workspace_id: '*'` with `VALIDATION_ERROR` and scopes creation-time `relationships` to the created entry's `workspace_id` and `project_number`. `update_entry`, `delete_entry`, `restore_entry`, `batch_update_entries`, and `batch_delete_entries` keep `'*'` as a cross-workspace caller scope, whereas `link_entries` / `unlink_entries` (concrete `workspace_id` or `project_number`, with optional concrete `target_workspace_id` + `target_project_number` for opt-in Personal cross-workspace edges) and `team_link_entries` / `team_unlink_entries` (concrete `workspace_id`, strictly single-workspace) reject `'*'` and verify live active-endpoint ownership atomically. A stored entry workspace changes only on `update_entry` when `target_workspace_id` is set and is not `'*'`.

### 4. Knowledge Graph Relationships & Parameter Healing

- Tools creating entries (`create_entry`, `team_create_entry`, `batch_create_entries`, and `team_batch_create_entries`) accept a canonical `relationships: [{ targetId, relationType, description? }]` array (and both `create_entry` and `team_create_entry` support `auto_link: true` to auto-link up to 2 high-confidence `same-session`/`shared-anchor` entries when `relationships` is omitted).
- File/symbol anchors use snake_case `anchors: [{ anchor_path, anchor_type: 'file' | 'symbol' }]` (unlike camelCase `relationships: [{ targetId, relationType }]`). On `mj_execute_code`, pass explicit `workspace_id` + `project_number`, multi-line Markdown via `context: { content }`, canonical `significance_type` (`'architecture' | 'decision' | 'milestone' | ...`), and omit `share_with_team` to keep routine entries in the Personal DB (pass `auto_index: false` on tag/metadata-only `update_entry`/`team_update_entry`/batch updates).
- Autonomous agents frequently supply legacy relationship aliases or top-level relationship fields (`evolves_from`, `builds_on`, `continues`, `evolves`, `supersedes`, `references`, `relates_to`, `related_to`, `duplicates`, `implements`, `clarifies`, `response_to`, `blocked_by`, `depends_on`, `resolved`, `resolves`, `caused`, or their camelCase equivalents); all 9 legacy aliases (`relates_to`/`related_to`/`duplicates` → `references`, `depends_on` → `blocked_by`, `builds_on`/`continues`/`evolves`/`supersedes` → `evolves_from`, `resolves` → `resolved`) normalize identically across personal/team link, unlink, inline `create_entry`/`team_create_entry`, and CLI `entry create` surfaces.
- `healAgentHallucinations` autonomously intercepts and translates top-level relationship parameters into the canonical `relationships` structure and purges the top-level keys before strict Zod validation, ensuring zero friction across single and batch creation flows.

---

## Session Initialization & Context

Read the workspace briefing via `memory://briefing/{+repo}` (or use the `load-briefing` prompt / fallback `memory://briefing`) at session start, and must NOT autonomously execute tasks listed in the briefing.
When provided, the briefing contains:

- `memory://briefing` (or `memory://briefing/{+repo}` for multi-repo environments)
- This provides ~1k–1.4k tokens of high-value ambient context: GitHub CI status, active milestones, live `Map: memory://repo-map/{+repo}` and conditional `Code map:` pointers, `Assurance` audit-driven trust rollup (`0`-run SQLite fast-path + 60s LRU cache over `audit_runs` Big Four + `audit_profile` SHA-ancestry freshness; `record_audit_run`, `get_audit_trust`, `list_audit_runs`), recent git commits & `History-Impact` velocity, transient `Vector Maintenance` alerts (rendered only while `formatVersionStale && itemCount > 0 && !rebuildInProgress`, Team RBAC + tool-filter aware, disappearing once upgraded to v2), and compact graph pivots (degrees on recent/summary IDs, deduplicated active graph threads, unresolved `Blocked:` edges, `Decision conflicts:` pairs, `Stale anchors:`/`Dirty touches:` anchor pivots, commit→entry map, 14d linkage rate; disable via `--no-briefing-graph` / `BRIEFING_GRAPH=false` or `--no-briefing-insights` / `BRIEFING_INSIGHTS=false`). Server/DB health lives in `memory://health` (exposing personal and `teamDatabase.vectorIndex` `formatVersionStale`, `rebuildInProgress`, and `rebuildProgress`); upgrade large corpora without hitting Code Mode's 30s timeout via single-flight `rebuild_vector_index` / `team_rebuild_vector_index({ workspace_id: '*', background: true })` (fails closed on `MAINTENANCE_MODE`) or CLI `memory-journal-mcp admin rebuild-index [--team] --all-workspaces` (small corpora `<= 1,000` entries auto-upgrade 15s post-boot; opt large DBs in via `--auto-upgrade-vectors` / `AUTO_UPGRADE_VECTORS`).
- A repo-scoped briefing read pins the session's active workspace/project scope; append `?pin_session=false` (e.g. `memory://briefing/{+repo}?pin_session=false`) to preview a secondary repo without re-pinning.

Review it thoroughly before proceeding. Read `memory://repo-map` / `memory://repo-map/{+repo}` (`?path=<dir>&depth=1-4&max_entries=1-250&include_git=true|false&include_anchors=true|false`; stateless — omit `pin_session`) for a live, read-only file tree with directory counts, single-pass cached git recency, live SQLite `entry_anchors`, curated + polyglot header labels (TS/JS, Python, Go, Rust, PowerShell/Shell, `package.json`, `pyproject.toml`, `Cargo.toml`), and `code-map.md` section discovery (bootstrap/refresh via `maintain-code-map`; offline CLI via `memory-journal-mcp admin repo-map`). For mid-session context recovery (project number, workspace, or agent ID), query `memory://agent-context` / `memory://agent-context/{+repo}` (append `?session_id=<conversation-id>` after context compaction to recover recent link targets), and read `memory://graph` / `memory://graph/{+repo}` to scan workspace-scoped 14-day `edges (prioritized, newest first)` (Tier 0 open causal `blocked_by`/`caused` > Tier 1 non-dual-narrative `resolved`/structural > Tier 2 dual-`commit-narrative`, default 15, `?limit=` up to 100) and unlinked IDs without fetching full entry bodies.

---

## Critical Environment Variables

| Variable | Description |
| --- | --- |
| `DB_PATH` / `TEAM_DB_PATH` | SQLite database paths for personal and shared team journals |
| `DB_ENCRYPTION_KEY` | SQLCipher at-rest encryption key (alias: `MJ_DB_ENCRYPTION_KEY`) |
| `DEFAULT_WORKSPACE_ID` | Default tenant workspace ID (default: `default`) |
| `PROJECT_REGISTRY` | JSON map of repo names to local paths, optional GitHub project numbers, optional `audit_profile` slugs, and optional `audit_matchers` path-prefix overrides |
| `ALLOWED_IO_ROOTS` | Comma-separated allowed filesystem roots (fail-closed in stdio; mandatory when `--transport http` is used) |
| `MEMORY_JOURNAL_MCP_TOOL_FILTER` | Control tool exposure (`full`, `codemode` [`mj_execute_code` + `update_configuration`], `starter`, `essential`, `core`, `readonly`, `-github`; CLI: `--tool-filter`, `memory-journal.config.{yaml,yml,json}` key: `"toolFilter"`. `TOOL_FILTER` is not read by the filter parser. Set `MEMORY_JOURNAL_MCP_TOOL_FILTER`, `--tool-filter`, or config key `toolFilter`.) |
| `CODEMODE_INTERNAL_FULL_ACCESS` | Allow Code Mode (`mj.*`) to bypass tool filters internally across all tool namespaces (`true`/`false`, default: `false`, CLI: `--codemode-internal-full-access`) |
| `MCP_AGENT_HEALING` | Enable/disable autonomous tool & parameter healing (`true`/`false`, CLI: `--no-agent-healing`) |
| `MAX_TOOL_INPUT_ELEMENTS` | Max array/object elements in tool inputs (default: `25000`, `0` or `Infinity` = disabled) |

---

## Execution & OS Boundaries

Development is optimized for **Windows Native Orchestration** using PowerShell. However, you MUST cross the boundary into **WSL (e.g., via `pnpm run test:wsl` / `pnpm run test:e2e:wsl`)** for:

- **Native compilation**: Building SQLite C-bindings if `node-gyp` fails on Windows.
- **CRLF Isolation**: Resolving string matching or `simple-git` errors caused by Windows line endings (`\r\n`).
- **Forensic parsing**: Chaining complex tools (`grep`, `awk`) against massive Playwright E2E trace logs.

## Testing & Validation Gates

- `pnpm run check` runs ESLint, the 500-line ceiling, `tsgo --noEmit` (`@typescript/native-preview`), regenerates `test-server/code-map.md`, and the unassigned-entry check, then `pnpm test` and `pnpm run test:e2e`. Static-only runs are `pnpm run lint` and `pnpm run typecheck`.
- Hard fail on security checks; never use `continue-on-error: true` in CI pipelines.

## Repository Map

<!-- BEGIN: REPO_TREE -->
```text
memory-journal-mcp/
├── .github/ (19 files)                      # GitHub Actions CI, Docker, CodeQL, and Dependabot workflows
├── docs/                                    # Zero-friction agent bootstrap & onboarding prompt (setup-prompt.md)
│   ├── benchmarks.jsonl                     # Vitest benchmark regression history (JSONL)
│   └── setup-prompt.md                      # Zero-Friction Agent Setup Prompt (`memory-journal-mcp`)
├── examples/                                # Portable monitoring, Keycloak OAuth, YAML config, and CMS automation templates
│   ├── automations/ (8 files)               # Portable Antigravity CMS sidecar and Antigravity/Cursor hook starter templates
│   ├── configs/ (1 file)                    # Annotated YAML configuration example and precedence guide (excludes memory-journal.config.yaml via isSecretFileName)
│   ├── oauth-keycloak/ (3 files)            # Local Keycloak OAuth 2.1 Compose stack and realm export
│   ├── observability/ (15 files)            # Prometheus, Grafana, Loki, Alloy, and Datadog AD templates
│   └── README.md                            # Examples index and deployment cross-links
├── releases/ (52 files)                     # Release notes archive
├── scripts/                                 # Codegen, vendor sync, DB encryption, and QA automation scripts
│   ├── backfill-audit-runs-helpers.ts       # Pure CLI parsing and candidate-extraction helpers for backfill-audit-runs.ts
│   ├── backfill-audit-runs.ts               # Dry-run / --apply historical audit_runs backfill from SHA-anchored entries
│   ├── check-orphans.mjs                    # Scans readonly SQLite DB for orphaned journal entries
│   ├── check-unassigned-entries.ts          # Audits DB entries missing workspace/project assignment
│   ├── code-map-ts-hook.ts                  # Confined Node registerHooks + esbuild loader for update-code-map.ts
│   ├── commit.ts                            # Vendored conventional commit and journal linker CLI
│   ├── encrypt-db.ts                        # SQLCipher database encryption utility
│   ├── generate-instructions.ts             # Compiles markdown help into src/constants/instructions/*.ts
│   ├── print-summary.ts                     # Prints live session-summary prompt output from a temp DB
│   ├── query.ts                             # Quick readonly SQLite inspection helper script
│   ├── README.md                            # Repository scripts usage reference
│   ├── record-bench-helpers.mjs             # Pure CLI help, terminal sanitization, and arg validation helpers for record-bench
│   ├── record-bench.mjs                     # Runs Vitest benchmarks and appends JSONL history to docs/benchmarks.jsonl
│   ├── run-checks.ts                        # Runs sequential lint, line-limit, and typecheck gates
│   ├── sync-vendor-guards.ts                # Safety lock and path-neutrality checks for vendor sync
│   ├── sync-vendor-validate.ts              # Specifier classification and library validation helpers for vendor sync
│   ├── sync-vendor-workflow.ts              # Drift detection, manifest reconciliation, orphan pruning, and verify gates for vendor sync
│   ├── sync-vendor.ts                       # Syncs vendored exec/git-history/commit packages from upstream
│   ├── test-import.ts                       # Smoke checks compiled tool, resource, and prompt imports
│   ├── update-badges-commit.ts              # Stages and commits updated README badge changes
│   ├── update-badges-metrics.ts             # Parses coverage and Playwright E2E metrics for README badges
│   ├── update-badges.ts                     # Updates README test and coverage badges
│   ├── update-code-map.ts                   # Regenerates test-server/code-map.md from live registries
│   ├── vendor-doc-neutralizer.ts            # Strips host-local references from synced vendor docs
│   └── vendor-import-scanner.ts             # Lightweight comment/string-aware ESM module specifier scanner for sync-vendor
├── skills/ (68 files)                       # Bundled SEP-2640 agent skills (memory-journal-mcp, datadog, opentelemetry)
├── src/                                     # Memory Journal MCP Server TypeScript source
│   ├── audit/ (19 files)                    # AuditInterceptor and JSONL audit log writers
│   ├── auth/ (16 files)                     # OAuth 2.1, JWKS, and scope validation middleware
│   ├── cli/ (51 files)                      # CLI option parsing, config loading, and subcommands (serve, init, project, exec, admin, entry, search, io, visualize, analytics, session, commit)
│   ├── codemode/ (99 files)                 # V8 isolate Code Mode sandbox and mj.* API bridges
│   ├── constants/ (32 files)                # Markdown SSoT and generated server instruction modules
│   ├── database/ (124 files)                # SQLite (better-sqlite3/FTS5) & Team DB schema/adapters
│   ├── filtering/ (3 files)                 # Dynamic tool-group filter parser and presets
│   ├── github/ (22 files)                   # GitHub Issues, PRs, Actions, and Projects v2 client
│   ├── handlers/ (333 files)                # MCP tools, resources, prompts, schemas, and healers
│   ├── markdown/ (15 files)                 # Markdown journal export/import formatters
│   ├── observability/ (10 files)            # Prometheus metrics accumulator, exporter server (:9465), and token/latency helpers
│   ├── server/ (33 files)                   # MCP server factory, briefing, and capability wiring
│   ├── transports/ (13 files)               # stdio, Streamable HTTP, and Legacy SSE transports
│   ├── types/ (9 files)                     # Core journal, relationship, and protocol TypeScript types
│   ├── utils/ (53 files)                    # Security, error formatting, token estimation, and path helpers
│   ├── vector/ (12 files)                   # Embedding provider and hybrid vector similarity index
│   ├── vendor/ (207 files)                  # Vendored commit/exec/git-history tooling (managed by sync-vendor)
│   ├── index.ts                             # Library public API entrypoint (CLI/server startup is src/cli/index.ts)
│   └── version.ts                           # Runtime package.json version loader
├── test-server/                             # Manual QA coordinators, Docker infra, and code maps
│   ├── codemode/ (55 files)                 # Code Mode manual test prompts and coordinator workflow
│   ├── infrastructure/ (31 files)           # Docker Compose observability stack (:3002/:9091/:3102/:8082)
│   ├── scripts/ (26 files)                  # Prompt standardization generator and tool-map.json
│   ├── standard/ (69 files)                 # Direct MCP tool manual test prompts and coordinator workflow
│   ├── usability/ (70 files)                # Hallucination/fuzzing prompts and coordinator workflow
│   ├── code-map.md                          # Auto-regenerated architecture and tool/resource/prompt map
│   ├── prompts-reference.md                 # Complete reference of built-in MCP prompts
│   ├── README.md                            # Manual QA suite overview
│   ├── test-preflight.md                    # Pre-flight server instructions and resource check
│   └── tool-reference.md                    # Complete MCP tool catalog and parameter reference
├── tests/                                   # Automated Vitest and Playwright test suites
│   ├── audit/ (3 files)                     # Audit logging unit tests
│   ├── auth/ (11 files)                     # OAuth 2.1 and scope middleware tests
│   ├── codemode/ (11 files)                 # Code Mode sandbox isolation and mj.* tests
│   ├── constants/ (1 file)                  # Instruction module and server-instructions tests
│   ├── database/ (32 files)                 # SQLite adapter, migrations, FTS5, feedback, and Team DB tests
│   ├── e2e/ (71 files)                      # Playwright MCP protocol, transport, and OAuth E2E specs
│   ├── examples/ (1 file)                   # Example config and template validation tests
│   ├── filtering/ (1 file)                  # Tool filtering preset tests
│   ├── github/ (10 files)                   # GitHub API integration and mocking tests
│   ├── handlers/ (98 files)                 # Tool, resource, prompt, and schema handler tests
│   ├── helpers/ (2 files)                   # Shared fast Git repo and clean subprocess env test helpers
│   ├── integration/ (5 files)               # End-to-end database/server integration specs
│   ├── markdown/ (6 files)                  # Markdown export/import round-trip tests
│   ├── observability/ (7 files)             # Metrics and telemetry endpoint tests
│   ├── security/ (3 files)                  # Injection, path traversal, and SSRF guard tests
│   ├── server/ (8 files)                    # Server wiring, briefing, and startup tests
│   ├── transports/ (7 files)                # HTTP/SSE/stdio transport tests
│   ├── unit/ (330 files)                    # Focused unit tests including cli-init and vendor-doc-neutralizer
│   ├── utils/ (12 files)                    # Utility and validation tests
│   ├── vector/ (8 files)                    # Embedding and vector search tests
│   ├── build-externals.test.ts              # Built dist/ externals verification test
│   ├── codemode-healing-guardrails.test.ts  # Code Mode autonomous healing guardrail tests
│   ├── edge-cases.test.ts                   # Anti-hallucination payload normalization edge-case tests
│   ├── global-teardown.ts                   # Cleans temporary test backup artifacts after Vitest runs
│   ├── README.md                            # Automated test execution guide
│   └── vitest-env-reset.ts                  # Vitest setup restoring process.env and mocks between tests
├── AGENT_README.md                          # Agent-optimized repository quick reference
├── AGENTS.md                                # Repository-local rules (pnpm gates, codegen, vendor parity)
├── CHANGELOG.md                             # Version changelog
├── DOCKER_README.md                         # Docker Hub image overview
├── docker-compose.yml                       # Local container orchestration config
├── Dockerfile                               # Multi-stage container build
├── eslint.config.js                         # ESLint flat configuration
├── package.json                             # Dependencies, scripts, and bin entrypoint
├── playwright.config.ts                     # Playwright E2E configuration
├── README.md                                # Human-readable project documentation
├── SECURITY.md                              # Security policy and vulnerability disclosure
├── tsconfig.bench.json                      # TypeScript configuration for Vitest benchmark suites
├── tsconfig.build.json                      # Production TypeScript compilation config
├── tsconfig.json                            # Strict TypeScript configuration
├── tsconfig.scripts.json                    # TypeScript configuration for scripts/
└── vitest.config.ts                         # Vitest unit/coverage configuration
```
<!-- END: REPO_TREE -->
