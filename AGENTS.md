# `memory-journal-mcp` Repository Rules

## Package Manager & Quality Gates (`pnpm`)

- Always use `pnpm` (`pnpm install`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run build`, `pnpm exec vitest run <file>`, `$env:PLAYWRIGHT_WORKERS='1'; pnpm exec playwright test`). Never run `bun install` or `bun test` here, and never use raw `npm`/`npx`/`yarn`.
- Never run `lint`, `typecheck`, `build`, `vitest`, or `playwright` concurrently; execute them sequentially one at a time.

## Codegen & Vendored Boundaries

- Never edit generated TypeScript files (`src/constants/instructions/*.ts`) directly: edit `src/constants/instructions/markdown/*.md` and run `pnpm run generate:instructions`.
- Regenerate `test-server/code-map.md` with `pnpm run generate:code-map` after structural changes.
- Keep `src/vendor/` (`VENDOR.json`), `skills/memory-journal-mcp/SKILL.md`, `DOCKER_README.md` (`< 25,000` chars), and all docs 100% path-neutral (no local home-directory paths or private workspace names). Verify vendor parity with `pnpm run sync:vendor -- --check`, `pnpm run sync:vendor:drift`, `pnpm run test:vendor`, or `pnpm run sync:vendor:verify` (`sync:vendor -- --stage --json` deterministically stages synced files).

## Commits & Logs

- Commit explicit `--add <path>` targets via `pnpm exec tsx scripts/commit.ts --msg "type(scope): summary" --impact <0.1-1.0> --confidence <0.1-1.0> --validation <passed|none|failed> --journal --journal-project 5 --session-id <id> --add <path>` (never `--add .`, never raw `git commit`, never auto-push).
- Never truncate `logs/agent-issues.jsonl` with `Clear-Content` while running; use `node -e "require('node:fs').truncateSync('logs/agent-issues.jsonl', 0)"`.

## Domain Invariants (SQLite, Code Mode & Benchmarks)

- **Bundled Skills:** `skills/{memory-journal-mcp,opentelemetry,datadog}/` are served over SEP-2640 and whitelisted explicitly in `package.json` `files` (never a blanket `skills/`). `skills/datadog/**` sub-skills and `LICENSE` are vendored read-only from `adamic` via `sync-memory-journal-skills.ts` (edit only `SKILL.md` and `NOTICE.md` here); every skill must load with zero warnings (`tests/server/bundled-skills.test.ts`) and stay 100% path-neutral.

- **SQLite:** Set `PRAGMA trusted_schema = OFF` on every connection, wrap read-then-write mutations and migrations in `.immediate()` transactions, pair `PRAGMA integrity_check` with `PRAGMA foreign_key_check`, fail closed on `wal_checkpoint(TRUNCATE)` (`busy === 0`), exclude self-loops (`from_entry_id != to_entry_id`), add deterministic `, id DESC` tie-breakers, bucket `IN (...)` binds (`<= 500`, `<= 240`/side on dual `OR ... IN` or `json_each(?)`), and mark multi-ref CTEs `AS MATERIALIZED`.
- **Code Mode & Dual Schemas:** Place `"use strict";` at line 1 (not solely inside an IIFE), close RPC bridges/timers and latch `ended = true` before egress `toJSON()` or error formatting, snapshot VM objects into bounded null-prototype clones, never put `.default()` on canonical keys in relaxed SDK schemas when handlers promote aliases post-parse, and verify `splitting: false` + `external` parity on `dist/worker-script.js`.
- **Benchmarks:** Run Vitest benchmarks with `--no-file-parallelism` on realistic seeded data (with runtime `logger.setLevel('error')` + post-seed `ANALYZE`).
