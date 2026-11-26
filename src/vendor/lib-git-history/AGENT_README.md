# `lib-git-history` CLI & Library Specification

Zero-shell Git history, diff, and working-tree extractor producing deterministic JSON (or Markdown changelogs) for programmatic inspection.

## CLI Entrypoint

Run via `bun ./bin/get-git-history-json.ts [options]` (or `bun ./src/cli.ts [options]`):

- `--cwd <dir>`: Repository root directory to inspect (fail-closed if blank or non-directory).
- `--uncommitted`: Emit JSON summary of staged, unstaged, untracked, and conflicted working-tree files (with optional `--stats` / `--diff`).
- `-n <N>` / `--max-count <N>`: Positive integer commit limit.
- `--summary`: Lightweight output omitting patch bodies and exhaustive path arrays.
- `--stats`: Include per-commit or uncommitted file insertion/deletion counts and `fileCount`.
- `--diff`: Include bounded patch hunks.
- `--commit <rev>` / `--range <a..b>`: Inspect specific commits or ranges.
- `--path <file>` / `--author <pattern>` / `--since <expr>` / `--until <expr>` / `--search <regex>`: Filter history safely via explicit git argument arrays.
- `--shortlog`: Group commits by author.
- `--changelog`: Emit Markdown changelog grouped by Conventional Commit types.
- `--`: Explicit end-of-options separator so positional revisions or paths are never misinterpreted as flags.

## Library API

Exports typed entrypoints from `src/index.ts` and `src/cli.ts` for in-process callers needing validated structured git metadata without shell spawning.
