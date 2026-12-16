# Memory Journal MCP — Copilot Code Review Context

## Project Overview

Memory Journal MCP is a TypeScript MCP (Model Context Protocol) server providing persistent memory for AI agents. It has **a vast array of tools** across **multiple groups** (Core, Search, Analytics, Relationships, IO, Admin, GitHub, Git, Backup, Team, CodeMode), **dozens of resources**, and **multiple workflow prompts**.

**Stack**: TypeScript, Vitest, Zod (`zod` validation schemas), `better-sqlite3-multiple-ciphers` (aliased as `better-sqlite3` for SQLite + SQLCipher encryption), `sqlite-vec` (vector search), `@huggingface/transformers` (embeddings), `@octokit/rest` + `@octokit/graphql` (GitHub REST & Projects v2 GraphQL API), `simple-git`, `express` (Streamable HTTP), `jose` (OAuth 2.1).

## Session Context

If the user has loaded the project briefing context into the chat using the `load-briefing` prompt, review it to understand recent journal entries, GitHub status, and local Git status:

- **Recent journal entries** — what was just worked on by the development agent
- **GitHub status** — open issues, PRs, explicit CI workflow outcomes, milestones
- **Local Git status** — clean, modified, or untracked file counts
- **Workflow runs** — recent CI/CD results
- **Copilot review summaries** — your own recent review findings

For detailed session handoff context, search for entries tagged `session-summary` — these contain end-of-session notes from the development agent.

If you find issues during code review, use `create_entry` with tag `copilot-finding` to record them for the development agent to see in their next session briefing.

## Tooling Standards

- **Copilot CLI**: Always reference and use `gh copilot`, NOT the deprecated binary.
- **Package Manager**: Always use `pnpm`. Do not use npm or yarn for install, build, or test. Existing CI exceptions: `npm install -g pnpm@12.28.0`, `npm view` in `publish-npm.yml`, and `npx playwright install --with-deps` in `e2e.yml`. Do not add new npm or npx usage.

## Coding Standards

### Naming

- **Files and folders**: Always kebab-case (`database-adapter.ts`, `tool-filter.ts`, `copilot-tools.ts`)
- **Never** PascalCase or camelCase for filenames

### Modularity

- **File size limit**: Source files stay under ~500 lines
- **Split pattern**: `foo.ts` → `foo/` directory with sub-modules + `foo/index.ts` barrel re-export
- **Logical grouping**: Split by functional cohesion, not arbitrary line counts

### Type Safety

- **Strict TypeScript** — `tsconfig.json` enforces strict mode
- **Never use `eslint-disable`** to evade standards
- **Never use `any`** (`no-explicit-any` is an error). Never use `!` non-null assertions. `as` assertions are allowed when they pass the type-aware ESLint rules. Prefer a type guard or `satisfies` when an assertion is unnecessary. `@ts-ignore` is not an acceptable fix. `@ts-expect-error` fails `pnpm run lint` in `src/**/*.ts` (`@typescript-eslint/ban-ts-comment` sets `'ts-expect-error': true`) and is only permitted (with a description) in test/script files when `pnpm run lint` passes
- **Zod schemas** for all tool input validation
- **Output schemas** — All standard domain tools define Zod output schemas; error responses must pass validation. `mj_execute_code` sets `outputSchema: undefined`. Dummy healing tools set `outputSchema` to `FLEXIBLE_PASSTHROUGH_SCHEMA` (`z.looseObject` of the error fields), not a per-tool `*OutputSchema`.
- **Dual Schema Pattern**: All standard domain tool schemas separate strict internal validation (`*Schema` preprocessed by `healAgentHallucinations`), MCP wire input schemas (`*SchemaMcp` using `relaxedNumber()` to accept stringified numbers from LLMs), and output schemas (`*OutputSchema`). `mj_execute_code` sets `outputSchema: undefined`. Dummy healing tools set `outputSchema` to `FLEXIBLE_PASSTHROUGH_SCHEMA` (`z.looseObject` of the error fields), not a per-tool `*OutputSchema`. `argsSchema` is omitted only for zero-argument prompts. Prompts whose arguments are all optional still register optional string fields, because omitting the schema drops those values on `prompts/get`. An empty `z.object({})` is never used.

### Error Handling

All tool handlers catch errors and return structured error objects via `formatHandlerError(error)` instead of throwing raw MCP exceptions.
Every tool error return matches `{ success: false, error, code, category, suggestion?, recoverable, details? }` to ensure agents get classification, remediation hints, and recoverability signals.

- **Never** throw raw `McpError` exceptions from tool handlers which cause agents to crash.
- **Always** return `formatHandlerError(error)` from tool `catch` blocks; the registration layer (`src/server/mcp-server/tool-registration/register-tools.ts`) serializes via `getSerializedPayloadJson(result)` (compact JSON) into `{ content: [{ type: 'text', text: ... }] }` (alongside `structuredContent: result` when `outputSchema` is defined) and sets `isError: true` whenever `result['success'] === false` or an exception is caught.

### Token Estimation

Most JSON resource responses include `_meta.tokenEstimate` via `withResourceTokenMeta()` (`src/handlers/resources/shared.ts`) / `injectTokenEstimate()` (`src/observability/token-estimator.ts`) using `BYTES_PER_TOKEN_JSON` (`2.8` UTF-8 bytes/token, alongside `annotations.lastModified` where applicable), while tool call and resource observability in `src/observability/token-estimator.ts` use content-type-aware UTF-8 byte-to-token ratios (`4.0` bytes/token for prose, `2.8` for JSON, `3.2` for code).

### Database

- Versioned schema migrations in `src/database/migrations/` (orchestrated by `src/database/migrations/migration-manager.ts` using native better-sqlite3)
- Native connection tuning in `src/database/sqlite-adapter/native-connection.ts` and `src/database/sqlite-adapter/connection-pragmas.ts`: WAL mode, `busy_timeout = 5000`, `cache_size = -64000` (64MB), `sqlite-vec` `vec0` `chunk_size=256`, and a 256-entry bounded LRU prepared-statement cache (`installStatementCache`) with automatic DDL invalidation
- Backward compatible with self-healing legacy database retrofitting — never break existing data
- Consider index implications and virtual table join order (`CROSS JOIN` when driving from `fts_content` / `vec0`) for new queries

## Architectural Rules & Key Concepts

- **Multi-Tenancy**: `workspace_id` is a core concept across multi-tenancy. No split-brain allowed. Workspace orphan ratio is correctly calculated using `workspaceId` instead of hardcoded `default`.
- **Team Support**: Team database tools explicitly require `TEAM_DB_PATH`.
- **Metrics**: Tools support `trust_score`, `impact_score`, and `validation_status` (`passed` | `none` | `failed`) for analytics.
- **YAML Frontmatter**: Supported natively in entry commands (`memory-journal-mcp entry create`).
- **Docker Tags**: `docker-publish.yml` publishes `docker.io/writenotenow/memory-journal-mcp`. The multi-arch manifest is tagged `latest`, `v<package.json version>`, and `sha-<short>`. Platform images are tagged `sha-<short>-amd64` and `sha-<short>-arm64` before the manifest merge. Keep `DOCKER_README.md` within Docker Hub's 25,000-character full-description limit.
- **Dual-Schema Pattern**: All schemas must separate stringified input from strict internal domain types. Zod schemas are used.
- **Vendor Sync**: Ensure vendored libraries and scripts in `src/vendor/` (`commit`, `lib-agent-exec`, and `lib-git-history`, tracked in `src/vendor/VENDOR.json`) are kept in sync via `pnpm run sync:vendor` and validated via `pnpm run check:vendor-deps` (executed via `tsx scripts/sync-vendor.ts`).
- **Guardrails**: `GOTCHAS_HELP` (`src/constants/instructions/gotchas.ts`) documents critical usage gotchas (covering search/query, Team RBAC, concurrent edits, config/observability, GitHub/Kanban, content formatting, structural integrity, and sandbox execution), `memory://briefing` injects the session initialization guardrail, `healAgentHallucinations` (`src/handlers/tools/schemas/hallucination-healer.ts`) autonomously normalizes malformed tool arguments, and the session briefing health alert suggests `relationships` / `link_entries` (`mj.relationships.linkEntries`) when graph pivots are active (falling back to `optimize-journal` when graph pivots are disabled and orphan ratio > 20%).
- **Code Mode Error Proxy**: Code Mode API, Promise, and Worker proxies intercept and enrich errors with the `🛠️ AUTONOMOUS HEALING:` guidance prefix, while `worker-result-proxy.ts` prefixes `.error` with `[${code}]`.

## Architecture
```
src/
├── cli/                        # CLI entry point (Commander)
├── index.ts                    # Library entry point
├── audit/                      # JSONL audit log, audit resource
├── auth/                       # OAuth 2.1 authentication
├── codemode/                   # Sandboxed JS execution engine
├── constants/
│   ├── icons.ts                # Capability and entity icon constants
│   ├── instructions/           # Modular instruction sections (base, core, gotchas, templates, domain groups, markdown/)
│   └── server-instructions.ts  # Dynamic server instructions and HELP_CONTENT map (Single Source of Truth)
├── database/
│   ├── adapter-factory.ts      # Database adapter factory
│   ├── core/                   # Core database types and interfaces
│   ├── migrations/             # Versioned schema migrations (MigrationManager)
│   └── sqlite-adapter/         # SQLite operations via better-sqlite3
├── filtering/
│   ├── tool-constants.ts       # Tool groups and meta-group definitions (TOOL_GROUPS)
│   └── tool-filter.ts          # Tool filtering engine
├── github/
│   ├── commit-references/      # Commit reference parsing and correlation helpers
│   └── github-integration/     # GitHub API (@octokit/rest + GraphQL)
├── handlers/
│   ├── tools/                  # tool handlers (multiple groups)
│   ├── resources/              # resource handlers
│   └── prompts/                # prompt handlers
├── markdown/                   # Markdown import/export (round-trip frontmatter parsing)
├── observability/              # Metrics interceptor, token estimator, latency tracker, Prometheus server/formatter
├── server/
│   ├── mcp-server/             # MCP server setup & tool registration
│   ├── auto-prune.ts           # Startup & on-demand importance-based pruning
│   ├── registration.ts         # Resource & prompt capability registration
│   └── subscription-manager.ts # MCP resource subscription notifications
├── transports/
│   └── http/                   # HTTP/SSE transport (modularized)
├── types/                      # Type definitions + barrel
├── utils/                      # Config resolver/manager, workspace resolver, security utils, logger, error helpers, maintenance lock
├── vendor/                     # Vendored internal packages/scripts (commit, lib-agent-exec, lib-git-history)
├── vector/
│   └── vector-search-manager/  # Semantic search (sqlite-vec + transformers)
└── version.ts                  # Version SSoT (reads package.json)
```

## Key Reference Files

| File                                     | Purpose                                              |
| ---------------------------------------- | ---------------------------------------------------- |
| `src/constants/server-instructions.ts` | Server instructions (`generateStandardInstructions()`, `generateCodeModeInstructions()`, and `HELP_CONTENT` map; compiled from `src/constants/instructions/markdown/*.md` into `src/constants/instructions/*.ts` via `pnpm run generate:instructions`) |
| `test-server/code-map.md`                | File → tool/handler mapping                          |
| `test-server/tool-reference.md`          | Categorized tool inventory                       |
| `CONTRIBUTING.md`                        | Development setup and PR guidelines                  |

Do not copy tool, prompt, or resource totals out of `test-server/code-map.md` or `test-server/tool-reference.md`. Inventory is `getAllToolNames().length` and `getResources()`. Group membership belongs in `TOOL_GROUPS`.

## Review Checklist

When reviewing PRs, check for:

- [ ] Hardcoded tool/group counts — should be dynamic or use `getAllToolNames().length`
- [ ] Missing barrel exports in `src/types/index.ts` when new types are added
- [ ] `eslint-disable` usage — always forbidden
- [ ] `@ts-ignore` or `as any` — always forbidden
- [ ] Raw exceptions from tool handlers — forbidden. Must return structured JSON via `formatHandlerError(error)` with exact classification codes
- [ ] Files approaching 500 lines — flag for splitting
- [ ] New tools missing from `src/filtering/tool-constants.ts` `TOOL_GROUPS` (re-exported by `src/filtering/tool-filter.ts`)
- [ ] Missing Zod output schemas on new standard domain tools (`mj_execute_code` sets `outputSchema: undefined`. Dummy healing tools set `outputSchema` to `FLEXIBLE_PASSTHROUGH_SCHEMA` (`z.looseObject` of the error fields), not a per-tool `*OutputSchema`)
- [ ] Kebab-case violations in new filenames
- [ ] `continue-on-error: true` in workflow files — forbidden per project standards
