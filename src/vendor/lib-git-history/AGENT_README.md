# `lib-git-history` CLI & Library Specification

Zero-shell Git history, diff, and working-tree extractor producing deterministic JSON (plus Markdown/Slack/custom outputs) for programmatic inspection.

## CLI Entrypoint

Run via `bun ./dist/get-git-history-json.js [options]` (after `bun run build`), `bun ./bin/get-git-history-json.ts [options]` (unbuilt source; or `GIT_HISTORY_USE_SOURCE=1` for `bench:cold` and caller wrappers), or the installed `git-history-json` binary (`src/cli.ts` is the CLI flag parser, validator & help printer, not a standalone runner):

- **Filtering:** `-n, --limit <n>`, `-r, --range <range>`, `--since`/`--after <date>`, `--until`/`--before <date>`, `-a, --author <name>`, `-p, --path <path>`
- **Semantic filtering:** `-c, --category <cat>`, `-t, --type <type>`, `-b, --breaking`, `--impact <impact>`, `--confidence <conf>`, `--changelog-only`
- **Search:** `-s, --search <query>` (commit message substring), `-g, --grep <query>` (commit message regex), `-G, --patch-search <q>` (diff regex via `git log -G`), `-S, --pickaxe <query>` (diff string changes via `git log -S`)
- **Content & formatting:** `--uncommitted`, `-f, --format <fmt>` (`json`, `json-array`, `markdown`, `slack`, or custom formatter path — `.ts`/`.js`/`.mjs`/`.cjs`/`.mts`/`.cts` modules, or other contained files such as `.hbs`/`.txt` compiled as Handlebars templates), `--summary`, `--stats`, `--files-only` (with `--uncommitted`), `--no-body`, `--include-patch`, `--jsonl`, `-U, --diff-context <n>`, `--max-body-length <n>`, `--max-patch-length <n>`
- **Git behavior & integration:** `--first-parent`, `--include-merges`, `--all`, `--reverse`, `--diff-filter <filter>`, `--issue-tracker <url>`, `--issue-pattern <regex>`, `--mailmap <file>`, `--slack-map <file>`, `--package-version`, `--cwd <dir>` (repeatable with `--uncommitted`), `--stream-to-file <file>`, `--cache`, `-h, --help`

## Library API

Exports typed entrypoints defined in `package.json`:

- `.` (`./src/parser.ts`): Commit history parser
- `./runner` (`./src/git-runner.ts`): Zero-shell git runner (`execFileSync` / `spawn`, `shell: false`)
- `./schema` (`./src/schema.ts`): Strict Zod v4 schemas and `CliArgs` types
- `./uncommitted` (`./src/uncommitted.ts`): Uncommitted working-tree status & diffstat extractor

## Constraints & Environment

- **Flag constraints:** `--search` and `--grep` are mutually exclusive; `--files-only` and repeatable `--cwd` (up to 64 paths) require `--uncommitted`; `-U`/`--diff-context` implies patch output unless `--summary`, `--no-body`, `--stats`, or `--files-only` is set.
- **Diagnostics:** Set `AGENT_EXEC_VERBOSE=1` or `true` to enable verbose `stderr` diagnostics in `bin/get-git-history-json.ts`.
