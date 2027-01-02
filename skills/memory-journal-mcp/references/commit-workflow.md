# Commit Workflow Reference (`memory-journal-mcp commit`)

Portable commit procedure for repositories using `memory-journal-mcp`. Pairs atomic Conventional Commits, pre-stage safety guards, structured `History-*` trailers, and optional automated Memory Journal entry linking.

## 1. Choose Validation Mode

- **Code changes (`commit` workflow):** Run the repository's lint and typecheck gates (or full test suite for higher-risk changes) sequentially before committing. `--validation` defaults to `passed` and `--confidence` auto-computes from `audit_runs` + staged Git SHA-ancestry decay when omitted (`0.25` baseline/new-file fallback; `0.00` if `--validation failed`). If gates fail, fix first or ask the user.
- **Docs/config/already-verified changes (`quickcommit` workflow):** Skip lint/typecheck and pass `--validation none` (plus `--no-history` on trivial edits unless recording a narrative).

## 2. Commit Invocation

Use the bundled `memory-journal-mcp commit` subcommand (or a repo-local wrapper such as `pnpm exec tsx scripts/commit.ts` when present):

```bash
memory-journal-mcp commit \
  --msg "type(scope): concise subject" \
  --impact <0.0-1.0> \
  [--confidence <0.0-1.0>] \
  [--validation <passed|none|failed>] \
  --add <path1> [--add <path2>] \
  [--no-history | --history "<summary>" | --history-file <path>] \
  [--journal] [--session-id <id>] [--relate <id>:<type>]
```

### Required & Optional Flags

| Flag | Required | Notes |
| --- | --- | --- |
| `--msg`, `-m`, `--message` (or 1st positional) | Yes | Conventional Commit subject (`type(scope): subject`, <= 200 chars). |
| `--impact <0.0-1.0>` | Yes | Blast radius score (no default). Release notes omit non-fix, non-breaking commits below `0.4` (a `CHANGELOG ADVISORY` warning flags user-visible `feat`/`perf` commits scored `< 0.4`). |
| `--confidence <0.0-1.0>` | Optional | Explicit verification rigor override (`--trust` is deprecated). When omitted, auto-computes pre-trailer from `audit_runs` + staged file SHA-ancestry decay (`+1` pending semantic edit on modified files, `0.25` baseline/new-file fallback, `0.00` when `--validation failed`) so `History-Confidence:` and `--journal` `trust:` match identically. |
| `--validation <passed\|none\|failed>` | Optional | Gate outcome (default: `passed`; aliases `pass`→`passed`, `fail`→`failed`, `skip`→`none`). |
| `--add <path>` | Recommended | Repeatable explicit paths to stage (never `--add .`, `git add .`, or `git commit -a`). |
| `--add-file <path>` | Optional | Read newline-delimited explicit paths to stage from a file outside the repo (useful for large diffs). |
| `--history`, `--history-file`, `--no-history` | Recommended | Narrative for `History-Entry` trailer & journal body. Write multi-line narratives to a temp file outside the repo and pass `--history-file`; pass `--no-history` on trivial commits to avoid missing-history warnings. |
| `--journal` | Optional | Auto-create a `commit-narrative` journal entry with file `anchors` and `auto_link: true`. Resolves `workspace_id` & `project_number` from `PROJECT_REGISTRY`, `MEMORY_JOURNAL_CONFIG`, `./memory-journal.config.{yaml,yml,json}`, `~/.gemini/config/memory-journal.config.{json,yaml}`, or `~/.memory-journal/config.json`. |
| `--journal-project <id>` | Optional | Assert/override numeric project ID (auto-enables `--journal`; rejects cross-workspace conflicts). |
| `--session-id <id>` | Optional | Attach conversation/session ID to the automated journal entry. |
| `--tags <tag>` / `--tag <tag>` | Optional | Additional journal tags (repeatable or comma-separated; <= 100 chars each). Use `--tags agent-friction` to flag recurring tooling/CLI/hook/skill/rule/MCP friction for triage. |
| `--relate <id[:type]>` | Optional | Link to existing entries (`evolves_from`, `references`, `implements`, `clarifies`, `response_to`, `blocked_by`, `resolved`, `caused`; aliases `resolves`, `depends_on`, `relates_to`, `related_to`, `builds_on`). Use `--relate <id>:resolved` when committing a same-workspace fix for an `agent-friction` entry. |
| `--significance <type>` | Optional | Canonical types when `--journal` is set: `milestone`, `breakthrough`, `decision`, `architecture`, `lesson_learned`, `blocker_resolved`, `release`, `security`. |
| `--category <cat>` | Optional | Override `History-Category` (`Added`, `Changed`, `Fixed`, `Removed`, `Security`, `Deprecated`). |
| `--cwd <path>` | Optional | Run git operations in an explicit repository directory. |
| `--no-auto-link`, `--dry-run-links` | Optional | Disable frontmatter `auto_link: true` or preview `suggested_links` without persisting. |
| `--amend` | Optional | Amend the local unpushed tip commit (reuses HEAD message/history when omitted; updates journal/audit SHAs). |
| `--rescore <sha>` | Optional | Rewrite `History-Impact` (and optional `--category`) on a local unpushed commit via zero-shell Git plumbing. |
| `--strict-impact` | Optional | Fail pre-commit when a non-breaking `feat`/`perf` commit is scored below `0.4` (env: `COMMIT_STRICT_IMPACT=1`). |

## 3. Scoring Guide

Omit `--confidence` on standard commits so audit-driven dynamic trust (`0.25` baseline + `0.55` Big Four + `0.20` `audit_profile` SHA-ancestry freshness by default; reweighted across 4 modes when `dynamic-test`/`test-audit` are enabled in `audit_profile`) scores staged files automatically. Do not rubber-stamp `1.0` without full verification:

- **`--impact`**: `0.1–0.2` trivial docs/chores | `0.3–0.5` standard fixes/features | `0.6–0.8` cross-module features | `0.9–1.0` core architecture, breaking changes, or security fixes (score user-visible `feat`/`perf` commits `>= 0.4` so release notes include them).
- **`--confidence` (when overriding manually)**:
  - `0.00`: Failed validation (`--validation failed`) or open Critical audit findings.
  - `0.25`: Unaudited baseline, brand-new files without covering `audit_runs`, or unverified changes (`--validation none`).
  - `0.6–0.8`: Partial or decayed audit coverage verified with lint/typecheck/targeted tests (`--validation passed`).
  - `0.85–1.0`: Converged multi-pass Big Four + `audit_profile` runs with passing tests/checks (`--validation passed`).

## 4. Built-In Safety Guards

`memory-journal-mcp commit` fails closed **before** mutating `.git/index` if:
- Any `--add` target or staged file matches scratch paths (`scratch/`, `.agents/scratch/`, `*scratch.[cm]?[jt]s`).
- Any target or staged file matches sensitive files (`.env*` excluding `.example`/`.sample`/`.template`/`.schema`, `secrets.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`, `*issues.jsonl`, `.agents/cache/`).
- The repository has merge/rebase/cherry-pick/revert conflicts (`MERGE_HEAD`, `rebase-*`, or unmerged `UU` index entries).

## 5. Manual Journal Fallback (Without Commit Wrapper)

When using plain `git commit` for substantive changes (`impact > 0.4`), record the entry via Code Mode (`mj.core.createEntry`), `create_entry`, or `memory-journal-mcp entry create` with:
- Explicit `workspace_id`, `project_number`, and `session_id`
- `tags: ["commit-narrative", ...]`
- `impact_score`, `trust_score`, and `validation_status`
- `auto_context: { commits: ["<sha>"] }` (auto-populates file `anchors` if `anchors` are omitted)
- Causal/structural `relationships` where applicable (capture the *why*, rejected alternatives, invariants, and risks rather than restating raw commit diffs).
