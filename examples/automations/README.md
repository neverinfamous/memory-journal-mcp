# Portable Cognitive Management System (CMS) Automation Templates

Copyable, path-neutral starter configurations for running **Memory Journal MCP** nightly maintenance (`CMS-02`), REM supervision (`CMS-04`), optional twice-daily architecture code-map refresh (`CMS-08`), optional Experience-Plane friction triage (`CMS-11`), and session lifecycle hooks in **Google Antigravity** and **Cursor**.

> For architecture details, OS-level `cron` / Task Scheduler alternatives, and full multi-client instructions, see the [Automations Wiki Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations).

## Included Templates

| File | Client | Purpose |
| --- | --- | --- |
| [`antigravity/cms-02-optimize-journal.sidecar.json`](./antigravity/cms-02-optimize-journal.sidecar.json) | Antigravity | Nightly (`02:00 AM`) `CMS-02` NREM memory consolidation, staleness sweep, vector parity, and SQLite `VACUUM`/WAL optimization. |
| [`antigravity/cms-04-rem-supervisor.sidecar.json`](./antigravity/cms-04-rem-supervisor.sidecar.json) | Antigravity | Nightly (`04:45 AM`) `CMS-04` REM meta-cognitive supervisor auditing deletions, `agent-issues.jsonl`, and `audit_runs` trust health. |
| [`antigravity/cms-08-maintain-code-map.sidecar.json`](./antigravity/cms-08-maintain-code-map.sidecar.json) | Antigravity | Optional twice-daily (`08:00 AM` & `08:00 PM`) `CMS-08` Structure-Plane drift check and refresh of `docs/code-map.md` (`ARCH_FLOW` & `BLAST_RADIUS`) via `maintain-code-map`. |
| [`antigravity/cms-11-agent-friction.sidecar.json`](./antigravity/cms-11-agent-friction.sidecar.json) | Antigravity | Optional daily (`10:00 AM`) `CMS-11` Experience-Plane triage of entries tagged `agent-friction` (`<= 3` bounded root-cause fixes per run). |
| [`antigravity/hooks.json`](./antigravity/hooks.json) | Antigravity | Minimal `SessionStart` / `PreToolUse` / `PostToolUse` / `Stop` lifecycle hook configuration wired to `lifecycle-hook.mjs` (`Stop` is a no-op extension point returning `{}` by default). |
| [`antigravity/lifecycle-hook.mjs`](./antigravity/lifecycle-hook.mjs) | Antigravity | Working zero-dependency ESM starter hook (session context anchor, `mj_execute_code` scope/team guards, bare `memory://` redirect, secret-file edit block, optional `MEMORY_JOURNAL_ISSUES_LOG` failure logging; `Stop` returns `{}` as a no-op extension point). |
| [`cursor/hooks.json`](./cursor/hooks.json) | Cursor | Minimal Cursor lifecycle hook skeleton (`sessionStart`, `beforeShellExecution`, `stop`). |

## Placeholder Substitution

Before copying a template into your local client configuration directory (for example `~/.gemini/config/sidecars/<name>/sidecar.json` or `.cursor/hooks.json`), replace every placeholder:

| Placeholder | Replace With |
| --- | --- |
| `PATH_TO_MEMORY_JOURNAL_MCP` | Absolute path to your local `memory-journal-mcp` checkout (e.g., `/path/to/memory-journal-mcp`). |
| `PATH_TO_YOUR_REPO` | Absolute path to your target application/library repository (used by `cms-08-maintain-code-map.sidecar.json`). |
| `YOUR_WORKSPACE_ID` | Registered `workspace_id` from `memory-journal.config.json` (e.g., `my-app`). |
| `YOUR_PROJECT_NUMBER` | Linked GitHub Project v2 number (or omit if using local-only workspaces). |
| `America/New_York` | Your local IANA timezone (`CRON_TZ=<tz>`). |

> [!NOTE]
> [`antigravity/lifecycle-hook.mjs`](./antigravity/lifecycle-hook.mjs) is a ready-to-run zero-dependency starter hook (set optional `MEMORY_JOURNAL_ISSUES_LOG` to enable `PostToolUse` failure logging). Cursor's `session-start-hook.mjs`, `pre-shell-hook.mjs`, and `stop-hook.mjs` remain user-authored placeholders; adapt them for your workspace conventions following the [Automations Wiki Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations).

## Windows `cmd.exe` Safety Note (Antigravity Sidecars)

On Windows, Antigravity executes `sidecar.json` `args` through `cmd.exe`. Keep the final prompt element in `args`:
1. On a **single line** (no `\r` or `\n`),
2. Free of `cmd.exe` metacharacters (`&`, `|`, `<`, `>`, `%`, `^`), and
3. Comfortably under `7,200` characters (`8,191` Windows command-line ceiling).
