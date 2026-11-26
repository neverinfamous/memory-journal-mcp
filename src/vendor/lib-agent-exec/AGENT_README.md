# `lib-agent-exec` Runtime Specification

Universal CLI command wrapper and PowerShell proxy executor supporting synchronous commands, detached background processes, JSON payload execution, fail-closed safety interceptors, inline script healing, and WSL2 execution bridging.

## Execution Entrypoints

- **`dist/agent-exec.js`** (built from `bin/agent-exec.ts`): Single-file zero-install runtime used by `proxy/agent-exec-proxy.ps1` unless `AGENT_EXEC_USE_SOURCE=1` is set.
- **`src/agent-exec.ts`**: Portable library runner that can be executed directly with Bun (`bun src/agent-exec.ts ...`).

## Command Modes & Flags

- `--payload <file>` or positional `<payload.json>`: Execute a validated `ExecPayload` JSON file (`type: "command"`, `command`, `args`, optional `cwd`, `target: "host" | "wsl2"`, `wslDistro`, `timeoutMs`, `background`, `stdoutFile`, `stderrFile`, `stdinData`, `keepPayload`, webhook flags).
- `wsl2 <subcommand> [...]`: Direct WSL2 bridge subcommands (`distro`, `eval`, `exec`, `doctor`, `exec-windows`, etc.). Inline script evaluation inside WSL2 passes through path-translation and inline-script healers.
- `-h` / `--help`: Display CLI help and usage notes.

## Environment Overrides

- `AGENT_EXEC_GIT_HISTORY_SCRIPT`: Override discovery of `get-git-history-json.ts` when rewriting git inspection commands (`git status|log|diff|show|shortlog`).
- `AGENT_EXEC_COMMIT_SCRIPT`: Override discovery of `commit.ts` when rewriting guarded commit commands.
- `AGENT_EXEC_ISSUES_LOG`: Override destination path for `agent-exec-issues.jsonl` autonomous-healing diagnostics (defaults to `<packageRoot>/logs/agent-exec-issues.jsonl` in standalone repos, or `<repoRoot>/.agents/agent-exec-issues.jsonl` inside ecosystem repos; suppressed when `NODE_ENV=test`, `BUN_ENV=test`, or `AGENT_EXEC_SILENT=1`).
- `AGENT_EXEC_ENV_FILE` / `DD_API_KEY`: Override Datadog telemetry secret lookup.
- `AGENT_EXEC_BYPASS`: Bypass proxy wrapping when set to `1` in PowerShell proxy functions.

## Exit Code Contract

- `0`: Target command succeeded (or detached background process started).
- Non-zero (`1`–`255`): Blocked by a fail-closed safety interceptor, schema validation failure, executable resolution failure, timeout, or non-zero child exit code.
