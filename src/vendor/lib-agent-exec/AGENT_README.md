# `lib-agent-exec` Runtime Specification

Universal CLI command wrapper and PowerShell proxy executor supporting synchronous commands, detached background processes, JSON payload execution, fail-closed safety interceptors, inline script healing, and WSL2 execution bridging.

## Execution Entrypoints

- **`dist/agent-exec.js`** (built from `bin/agent-exec.ts`): Single-file zero-install runtime used by `proxy/agent-exec-proxy.ps1` unless `AGENT_EXEC_USE_SOURCE=1` is set.
- **`src/agent-exec.ts`**: Portable library runner that can be executed directly with Bun (`bun src/agent-exec.ts ...`).
- **Package exports (`package.json`)**: `.` (`./src/execution-engine.ts`), `./command-builder` (`./src/command-builder.ts`), and `./schema` (`./src/schema.ts`).

## Core Parsing & Interception Subsystems

- **`src/argv/`** (`tool-specs.ts`, `argv-scanner.ts`, `wrapper-unwrapper.ts`, `wrapper-helpers.ts`, `shell-cli-parsers.ts`): Single declarative source of truth for per-binary CLI option arities, short-option clusters, space-bundled flag normalization, inline shell invocation parsing, and recursive wrapper chain unwrapping (`sudo`, `doas`, `su -c`, `env -S`, `timeout`, `taskset`, `chrt`, `wsl`, `npm`/`pnpm`/`npx`/`bunx`).
- **`src/shell-ir/`** (`shell-subst.ts`, `shell-heredoc.ts`, `shell-quote-strip.ts`, `shell-segment-tokenizer.ts`, `shell-lexer.ts`, `shell-parser.ts`): Leaf-layer (zero imports from `src/interceptors/`) single-pass `O(N)` shell lexer and `ShellProgramIR` command parser supporting `'posix'`, `'pwsh'`, and `'cmd'` dialects (quotes, ANSI-C `$'...'` escapes, line continuations, `#` / `<# ... #>` comments, redirections, heredocs/herestrings, and nested `$(...)` / `<(...)` / backtick substitutions).
- **`src/interceptors/`**: Modular command rewriters, path/flag healers, and typed command safety evaluators (`repl-command-evaluators.ts`, `repl-shell-wrapper-peeler.ts`, `repl-script-scanner.ts`) sharing lazy `ShellProgramIR` instances across shell-body guards.

## Command Modes & Flags

- `-p, --payload <json|file>`, `--payloadPath <path>`, or positional `<payload.json>`: Execute a validated `ExecPayload` JSON string or file (`type: "command" | "script" | "eval"`, optional `cwd`, `target: "windows" | "wsl2"`, `timeoutMs`, `stallTimeoutMs`, `stdoutFile`, `stderrFile`, `stdin`, `keepPayload`, `bypassInterceptors`, webhook flags).
- `--base64 <b64>`: Execute a base64-encoded UTF-8 `ExecPayload` JSON string.
- `-t, --target <wsl2|windows>`: Override the execution target runtime (`windows` or `wsl2`); inline script evaluation inside WSL2 passes through path-translation and inline-script healers.
- `--cwd <dir>` / `--timeout, --timeoutMs <ms>`: Override payload working directory or execution timeout in milliseconds.
- `--plugin <path>` / `--interceptors <path>`: Load workspace or custom interceptor plugin modules.
- `-v, -V, --version` / `-h, --help` / `--json`: Display CLI version or structured/plain usage manual.

## Environment Overrides

- `AGENT_EXEC_GIT_HISTORY_SCRIPT`: Override discovery of `get-git-history-json.ts` when rewriting git inspection commands (`git status|log|diff|show|shortlog`).
- `AGENT_EXEC_COMMIT_SCRIPT`: Override discovery of `commit.ts` when rewriting guarded commit commands.
- `AGENT_EXEC_ISSUES_LOG`: Override destination path for `agent-exec-issues.jsonl` autonomous-healing diagnostics (defaults to `<packageRoot>/logs/agent-exec-issues.jsonl`; suppressed when `NODE_ENV=test`, `BUN_ENV=test`, or `AGENT_EXEC_SILENT=1`).
- `AGENT_EXEC_VERBOSE`: Set to `1` to emit routine `💡 AGENT INTERCEPT` forwarding banners (errors and `🛠️ AUTONOMOUS HEALING` hints always emit).
- `AGENT_EXEC_MAX_PAYLOAD_SIZE`: Override maximum allowed JSON payload size in bytes for CLI payload loading.
- `AGENT_EXEC_VALIDATION_LOCK` / `AGENT_EXEC_VALIDATION_LOCK_TIMEOUT_MS`: Set to `0` or `false` to opt out of validation serialization locks, or override the lock wait timeout in milliseconds.
- `AGENT_EXEC_ENV_FILE` / `DD_API_KEY` / `DD_SITE`: Override Datadog telemetry secret lookup (never read from untrusted `cwd`) and official Datadog site hostname (`datadoghq.com` default).
- `AGENT_EXEC_EVENTS_LOG` / `OTEL_EXPORTER_OTLP_ENDPOINT` / `AGENT_EXEC_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS` / `TRACEPARENT`: Configure local Alloy/Loki JSONL event logging and OTLP/HTTP metrics & logs export.
- `AGENT_EXEC_DISABLE_TELEMETRY` / `AGENT_EXEC_SILENT` / `AGENT_EXEC_TELEMETRY_TIMEOUT_MS` / `AGENT_EXEC_TELEMETRY_ASYNC`: Disable Datadog & OTLP telemetry (and JSONL writes via `AGENT_EXEC_SILENT=1`), tune HTTP timeout in ms (`100–5000`), or enable async exit telemetry (`AGENT_EXEC_TELEMETRY_ASYNC=1` skips network exit telemetry to Datadog/OTLP when no webhook is configured while `AGENT_EXEC_EVENTS_LOG` still persists synchronously, and awaits telemetry in parallel with the webhook when one is configured).
- `AGENT_EXEC_ALLOW_BYPASS`: Set to `1` in trusted environments to permit external `bypassInterceptors: true` payloads; otherwise ignored (operator `--plugin` interceptors always run).
- PowerShell proxy bypass: Use `--agent-bypass`, `native <cmd>`, or `Disable-AgentExec` / `Enable-AgentExec` (`$global:AgentExecBypass`) in `proxy/agent-exec-proxy.ps1` (human-only; AI agents must never invoke).

## Exit Code Contract

- `0`: Target command succeeded (or detached background process started, or a graceful filtering tool such as `grep`/`egrep`/`rg`/`git grep`/non-quiet `git check-ignore`/`diff`/`git diff`/`npm|pnpm outdated` exited `1` and was healed to `0`).
- Non-zero (`1`–`255`): Blocked by a fail-closed safety interceptor, schema validation failure, executable resolution failure, timeout, or non-zero child exit code.
