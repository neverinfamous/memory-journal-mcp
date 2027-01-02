# `commit` Runtime Modules (`src/`)

Path-neutral Conventional Commit CLI, pre-stage safety guards, dynamic audit-trust confidence resolver, daytime test-receipt promoter, and Memory Journal bridge.

## Usage

```bash
# Live bundled CLI (standalone repo)
node ./dist/commit.js --msg "feat(scope): summary" --impact 0.5 --history "Why this change was made" --journal --session-id <id> --add src/file.ts

# Unbuilt source CLI (local development)
bun ./bin/commit.ts --help
```

## Module Map

- `commit.ts` — Main orchestrator, `executeCommit()`, `main(rawArgv)`, and single-entry `runCliEntry()` latch.
- `commit-cli-schema.ts` — Zod `cliSchema`, `CONVENTIONAL_COMMIT_REGEX`, `CANONICAL_RELATION_TYPES` (re-exported), and `parseArguments()`.
- `commit-cli-normalize.ts` — CLI alias normalization (`-m`/`--message`, `--tag`), `CANONICAL_RELATION_TYPES`, and `--add-file` path loader.
- `commit-cli-help.ts` — `--help` output, invocation label detection, and strict numeric parsers.
- `commit-security.ts` — Secret/scratch path blocking, `O_NOFOLLOW` bounded file reads, private `0o600` temp files, and text redaction.
- `commit-git-paths.ts` — Canonical realpath normalization, `GIT_DIR` / worktree root resolution, and staged-deletion helpers.
- `commit-git-queries.ts` — Read-only `git` status, diff, and unmerged-index entry queries (`findUnmergedPaths` via `git ls-files -u`).
- `commit-stage.ts` — Explicit `--add` validation, conflict scanning, and `ensureStagedFilesWithModified()`.
- `commit-audit-trust.ts` — Queries `memory-journal-mcp` `audit-trust --stdin-json` to compute staged SHA-ancestry `--confidence`.
- `commit-changelog-advisory.ts` — Emits `CHANGELOG ADVISORY` (or fails pre-stage under `--strict-impact` / `COMMIT_STRICT_IMPACT=1`) when non-breaking `feat`/`perf` commits have `--impact < 0.4`.
- `commit-rewrite-flows.ts` — Cohesive `--amend` and `--rescore` orchestration flows.
- `commit-rewrite.ts` — Safe local-only `--amend` (tip commit) and zero-shell `git commit-tree` + atomic CAS `git update-ref` `--rescore <sha>` engine.
- `commit-trailers.ts` — Deterministic O(N) raw commit object and folded `History-*` trailer (`\u200B` continuation) parser and surgical trailer replacer.
- `commit-test-receipts.ts` — Promotes validated `<gitCommonDir>/info/test-receipts.jsonl` entries to the new `HEAD` SHA.
- `commit-journal.ts` — Generates structured commit history trailers and dispatches journal creation (re-exporting `resolveJournalTarget` and `ResolvedJournalTarget`).
- `commit-journal-target.ts` — Resolves `projectRegistry` and companion `.wiki` targets (`resolveJournalTarget`) with conflict protection.
- `commit-journal-remap.ts` — Synchronizes rewritten commit SHAs across `memory_journal` and `audit_runs` via `commit-remap.js --stdin-json`.
- `commit-journal-config.ts` — 5-tier JSON/YAML `projectRegistry` loader (static `yaml` import, `maxAliasCount: 25`).
- `commit-journal-trust.ts` — Pure package ownership, symlink-free `dist/cli.js` trust verification, and bounded realpath containment helpers.
- `commit-journal-bridge.ts` — Trusted-first `memory-journal-mcp` CLI resolver and Node in-process dynamic module bridge (falling back to subprocess execution).
- `commit-win-cmd.ts` — Subprocess spawner, global-store/`PATH` discovery, and Windows `.cmd` shim `cmd.exe` escaping helper for `memory-journal-mcp` CLI invocation.
