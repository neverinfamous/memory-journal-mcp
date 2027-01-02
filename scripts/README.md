# Scripts Directory

> **Agent Protocol:** This directory contains automation and diagnostic scripts for the `memory-journal-mcp` repository. Run `.mjs` files and native Node TS scripts (such as `update-code-map.ts`) with `node`, and other `.ts` scripts via `pnpm exec tsx` or their mapped `package.json` command.

## Script Execution Guidelines

- **TypeScript Scripts (`*.ts`)**: Execute via their mapped `package.json` command (native `node scripts/update-code-map.ts` for `generate:code-map`, or `pnpm exec tsx <script-name>` for other `.ts` scripts). Do not use `ts-node`.
- **Node Modules (`*.mjs`)**: Execute using standard Node (`node <script-name>`).

## Inventory

| Script | Purpose | Execution Pattern |
|--------|---------|-------------------|
| `commit.ts` | Vendored conventional commit wrapper and Memory Journal linker CLI (delegates to `src/vendor/commit/commit.js`). | `pnpm run commit` / `pnpm exec tsx scripts/commit.ts` |
| `backfill-audit-runs.ts` | Idempotent historical `audit_runs` backfill from SHA-anchored audit journal entries (dry-run by default; pass `--apply`, `--workspace <id>`, `--config <path>`, `--db <path>`, `--limit <n>`, `--json`). | `pnpm exec tsx scripts/backfill-audit-runs.ts [--apply] [--json]` |
| `backfill-audit-runs-helpers.ts` | Historical entry parsing, SHA extraction, and dry-run/apply helper utilities imported by `backfill-audit-runs.ts`. | Imported by `scripts/backfill-audit-runs.ts` |
| `record-bench.mjs` | Runs isolated Vitest benchmarks and appends structured JSONL snapshots to `docs/benchmarks.jsonl`. | `pnpm run bench:record` |
| `record-bench-helpers.mjs` | Pure CLI help, terminal sanitization, and argument validation helpers imported by `record-bench.mjs`. | Imported by `scripts/record-bench.mjs` |
| `update-badges.ts` | Scans test outputs to generate coverage and E2E badges, updates `README.md` and `DOCKER_README.md`, and locally auto-commits modified badge files when run outside `GITHUB_ACTIONS`. | `pnpm exec tsx scripts/update-badges.ts` |
| `run-checks.ts` | Core diagnostic runner. Executes 4 checks when run without a target: ESLint + file-length ceiling check (`<= 500` lines), TypeScript `tsgo --noEmit` typecheck (default, `tsconfig.scripts.json`, and `tsconfig.bench.json`), `update-code-map.ts` code-map generation, and `check-unassigned-entries.ts` workspace isolation validation. | `pnpm exec tsx scripts/run-checks.ts [lint\|typecheck] [--no-cache]` |
| `update-code-map.ts` | Regenerates `test-server/code-map.md` marker tables (`TOOL_MAPPING` from `TOOL_GROUPS`, `RESOURCES`, `PROMPTS`) natively under `node`. | `pnpm run generate:code-map` / `node scripts/update-code-map.ts [--check]` |
| `code-map-ts-hook.ts` | Confined Node `registerHooks` + `esbuild` loader for `src/*.ts` imported by `update-code-map.ts`. | Imported by `scripts/update-code-map.ts` |
| `generate-instructions.ts` | Compiles Markdown help sources in `src/constants/instructions/markdown/*.md` into TypeScript instruction modules in `src/constants/instructions/*.ts`. | `pnpm run generate:instructions` |
| `check-unassigned-entries.ts` | Validates workspace isolation by auditing active entries where `deleted_at IS NULL AND (workspace_id = 'default' OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR project_number <= 0 OR project_number IS NULL)` (resolving database path via `MEMORY_JOURNAL_DB_PATH` → `DB_PATH` → `MEMORY_JOURNAL_CONFIG` / `~/.gemini/config/memory-journal.config.json` `dbPath` → `./data/mj-production.db` → `~/.gemini/antigravity/memory-journal.db`, and encryption key via `MJ_DB_ENCRYPTION_KEY` → `DB_ENCRYPTION_KEY` → `~/.gemini/config/mcp_config.json`; supports `--strict`). | `pnpm run check:unassigned` / `pnpm exec tsx scripts/check-unassigned-entries.ts` |
| `test-import.ts` | Lightweight diagnostic script to verify that tool, resource, and prompt handlers load correctly without server startup. | `pnpm exec tsx scripts/test-import.ts` |
| `encrypt-db.ts` | Utility to encrypt an existing plaintext SQLite database into a new SQLCipher-encrypted copy via `PRAGMA rekey` (uses `MJ_DB_ENCRYPTION_KEY` or `DB_ENCRYPTION_KEY` from the environment). | `pnpm run encrypt-db -- --in <src.db> --out <enc.db>` |
| `check-orphans.mjs` | Diagnostic script to identify entries missing strict `workspace_id` (`NULL`, blank, or `'default'`) or `project_number` (`<= 0` or `NULL`). Resolves `cliArg ?? DB_PATH ?? data/memory_journal.db` and supports `MJ_DB_ENCRYPTION_KEY` / `DB_ENCRYPTION_KEY`. | `node scripts/check-orphans.mjs [path]` |
| `query.ts` | Readonly SQLite diagnostic helper that lists active journal entries missing `session_id` (supports SQLCipher `MJ_DB_ENCRYPTION_KEY` / `DB_ENCRYPTION_KEY`). | `pnpm exec tsx scripts/query.ts` |
| `sync-vendor.ts` | Synchronizes vendor libraries from upstream tooling into `src/vendor/` with exclusive `.test-output/sync-vendor.lock` PID locking, atomic write-if-changed updates, manifest reconciliation, and foreign-WIP / `.git/index.lock` collision guards (supports `--check`, `--drift`, `--sync-manifest`, `--metadata-only`, `--json`, `--stage`, `--lib <name>`, `--upstream-root <path>`, `--allow-dirty`, `--test`, and `--verify`; executed via `tsx`). | `pnpm run sync:vendor` / `pnpm run sync:vendor:drift` / `pnpm run sync:vendor:verify` / `pnpm run test:vendor` / `pnpm run check:vendor-deps` / `pnpm exec tsx scripts/sync-vendor.ts` |
| `sync-vendor-guards.ts` | Concurrency lock, git worktree collision guard, and atomic write-if-changed helpers imported by `sync-vendor.ts`. | Imported by `scripts/sync-vendor.ts` |
| `sync-vendor-validate.ts` | Import specifier classification and vendor library validation helpers imported by `sync-vendor.ts`. | Imported by `scripts/sync-vendor.ts` |
| `vendor-doc-neutralizer.ts` | Strips host-local `.agents/scripts` invocations from synced vendor Markdown docs so vendored copies stay path-neutral. | Imported by `scripts/sync-vendor.ts` |
| `vendor-import-scanner.ts` | Lightweight comment/string/template/regex-aware ESM module specifier scanner used by `sync-vendor.ts` (avoiding `typescript` compiler cold-start overhead). | Imported by `scripts/sync-vendor.ts` |
| `print-summary.ts` | Utility to test the `session-summary` prompt generation output using the current repository context. | `pnpm exec tsx scripts/print-summary.ts` |
| `sync-vendor-workflow.ts` | Drift detection, manifest reconciliation, orphan pruning, verify gate runner, and upstream diff workflow helpers imported by `scripts/sync-vendor.ts`. | Imported by `scripts/sync-vendor.ts` |
| `update-badges-commit.ts` | Stages and commits updated README badge changes imported by `scripts/update-badges.ts`. | Imported by `scripts/update-badges.ts` |
| `update-badges-metrics.ts` | Parses Vitest coverage and Playwright E2E metrics imported by `scripts/update-badges.ts`. | Imported by `scripts/update-badges.ts` |

## Best Practices

1. **Working Directory:** Always execute scripts from the repository root (`<repo-root>`) unless a specific script documents otherwise.
2. **Environment Variables:** Some scripts may require `.env` or `secrets.env` (e.g., database keys). Ensure context is loaded if modifying these scripts.
