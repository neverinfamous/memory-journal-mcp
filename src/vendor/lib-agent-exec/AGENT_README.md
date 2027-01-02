# `lib-agent-exec` Runtime Specification

Universal CLI command wrapper and PowerShell proxy executor supporting synchronous commands, detached background processes, JSON payload execution, fail-closed safety interceptors, inline script healing, and WSL2 execution bridging.

## Execution Entrypoints

- **`dist/agent-exec.js`** (built from `bin/agent-exec.ts`): Single-file zero-install runtime used by `proxy/agent-exec-proxy.ps1` unless `AGENT_EXEC_USE_SOURCE` is set to any non-empty value other than `0` (e.g., `AGENT_EXEC_USE_SOURCE=1`).
- **`src/agent-exec.ts`**: Portable library runner that can be executed directly with Bun (`bun src/agent-exec.ts ...`).
- **Package exports (`package.json`)**: `.` (`./src/execution-engine.ts`), `./command-builder` (`./src/command-builder.ts`), and `./schema` (`./src/schema.ts`).

## Core Parsing & Interception Subsystems

- **`src/argv/`** (`tool-specs.ts`, `argv-scanner.ts`, `pwsh-env-specs.ts`, `wrapper-unwrapper.ts`, `wrapper-helpers.ts`, `shell-cli-parsers.ts`): Single declarative source of truth for per-binary CLI option arities, short-option clusters, space-bundled flag normalization, inline shell invocation parsing, and recursive wrapper chain unwrapping (`sudo`, `doas`, `su -c`, `env -S`, `timeout`, `taskset`, `chrt`, `wsl`, `npm`/`pnpm`/`npx`/`bunx`).
- **`src/shell-ir/`** (`shell-escape-decode.ts`, `shell-heredoc.ts`, `shell-heredoc-spans.ts`, `shell-lexer-operators.ts`, `shell-param-expand.ts`, `shell-pwsh-quotes.ts`, `shell-quote-strip.ts`, `shell-segment-tokenizer.ts`, `shell-subst.ts`, `shell-lexer.ts`, `shell-parser.ts`): Leaf-layer (zero imports from `src/interceptors/`) single-pass `O(N)` shell lexer and `ShellProgramIR` command parser supporting `'posix'`, `'pwsh'`, and `'cmd'` dialects (quotes, ANSI-C `$'...'` escapes, line continuations, `#` / `<# ... #>` comments, redirections, heredocs/herestrings, and nested `$(...)` / `<(...)` / backtick substitutions).
- **`src/interceptors/`**: Modular command rewriters, path/flag healers, and typed command safety evaluators (`repl-command-evaluators.ts`, `repl-shell-wrapper-peeler.ts`, `repl-script-scanner.ts`) sharing lazy `ShellProgramIR` instances across shell-body guards.

## Command Modes & Flags

- `-p, --payload <json|file>`, `--payloadPath <path>`, or positional `<payload.json>`: Execute a validated `ExecPayload` JSON string or file (`type: "command" | "script" | "eval"`, optional `args`, `cwd`, `env`, `target: "windows" | "wsl2"`, `timeoutMs`, `stallTimeoutMs`, `maxBuffer`, `truncateOutputLength`, `stdoutFile`, `stderrFile`, `stdin`, `expectJsonEnvelope`, `integrationContext`, `templateOverride`, `keepPayload`, `bypassInterceptors`, `onSuccess`, `onFailure`, `webhookHeaders`, `webhookMethod`, `webhookPayloadTemplate`, `webhookTimeoutMs`).
- `--base64 <b64>`: Execute a base64-encoded UTF-8 `ExecPayload` JSON string.
- `--stdin-json`: Read a bounded UTF-8 `ExecPayload` JSON string from piped stdin (rejects interactive TTYs, enforces payload size/timeout caps, and cannot be combined with inline/file payload flags).
- `-t, --target <wsl2|windows>`: Override the execution target runtime (`windows` or `wsl2`; common aliases such as `wsl`, `linux`, `bash`, `win`, `pwsh`, and `cmd` normalize case-insensitively); inline script evaluation inside WSL2 passes through path-translation and inline-script healers.
- `--cwd <dir>` / `--timeout, --timeoutMs <ms>`: Override payload working directory or execution timeout in milliseconds.
- `--plugin <path>` / `--interceptors <path>`: Load workspace or custom interceptor plugin modules (`.js`/`.mjs`/`.cjs`/`.ts` only, non-symlink realpath containment enforced; `--interceptors` accepts up to 100 paths).
- `-v, -V, --version` / `-h, --help` / `--json`: Display CLI version or usage manual; `--json` formats version, manual, execution results, and errors as structured JSON.

## Environment Overrides

- `AGENT_EXEC_GIT_HISTORY_SCRIPT` / `GIT_HISTORY_USE_SOURCE`: Override discovery of the git-history helper when rewriting git inspection commands (`git status|log|diff|show|shortlog`) (prefers sibling `lib-git-history/dist/get-git-history-json.js` by default, falling back to `lib-git-history/bin/get-git-history-json.ts` when `GIT_HISTORY_USE_SOURCE` is set to a non-empty value other than `0`, e.g., `GIT_HISTORY_USE_SOURCE=1`).
- `AGENT_EXEC_COMMIT_SCRIPT` / `COMMIT_USE_SOURCE`: Override discovery of the commit helper when rewriting guarded commit commands (prefers sibling `commit/dist/commit.js` by default, falling back to `commit/bin/commit.ts` when `COMMIT_USE_SOURCE` is set to a non-empty value other than `0`, e.g., `COMMIT_USE_SOURCE=1`). Direct `bun <repo>/dist/commit.js ...` invocations (only pre-entry `--cwd` allowed, host targets, source mode off) are transparently run under `node` so the bundle's in-process SQLite bridge replaces two Node subprocess probes per `--journal` commit.
- `AGENT_EXEC_ISSUES_LOG`: Override destination path for `agent-exec-issues.jsonl` autonomous-healing diagnostics (defaults to `<installRoot>/agent-exec-issues.jsonl` when installed inside `.agents/`, otherwise `<packageRoot>/logs/agent-exec-issues.jsonl`; suppressed when `NODE_ENV=test`, `BUN_ENV=test`, or `AGENT_EXEC_SILENT=1`).
- `AGENT_EXEC_VERBOSE`: Set to `1` to emit routine `💡 AGENT INTERCEPT` forwarding banners (errors and `🛠️ AUTONOMOUS HEALING` hints always emit).
- `AGENT_EXEC_MAX_PAYLOAD_SIZE`: Override maximum allowed JSON payload size in bytes for CLI payload loading (default `10 MiB` / `10485760` bytes; positive safe integer).
- `AGENT_EXEC_VALIDATION_LOCK` / `AGENT_EXEC_VALIDATION_LOCK_TIMEOUT_MS`: Set to `0` or `false` to opt out of validation serialization locks, or override the lock wait timeout in milliseconds.
- `AGENT_WSL_CONCURRENCY`: Override the WSL2 concurrency semaphore limit (default `4`; positive safe integer).
- `WSL_USER`: Override the default Linux username used when building the default WSL2 `PATH` (`/home/<WSL_USER>/{.bun,.cargo,.local}/bin`; defaults to the host home directory basename or `ubuntu`).
- `AGENT_EXEC_ENV_FILE` / `DD_API_KEY` / `DD_SITE`: Override Datadog telemetry secret lookup (never read from untrusted `cwd`) and official Datadog site hostname (`datadoghq.com` default).
- `AGENT_EXEC_EVENTS_LOG` / `OTEL_EXPORTER_OTLP_ENDPOINT` / `AGENT_EXEC_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS` / `TRACEPARENT`: Configure local Alloy/Loki JSONL event logging and OTLP/HTTP metrics & logs export.
- `AGENT_EXEC_DISABLE_TELEMETRY` / `AGENT_EXEC_SILENT` / `AGENT_EXEC_TELEMETRY_TIMEOUT_MS` / `AGENT_EXEC_TELEMETRY_DEBUG` / `AGENT_EXEC_TELEMETRY_ASYNC`: Disable Datadog & OTLP telemetry (and JSONL writes via `AGENT_EXEC_SILENT=1`), tune HTTP timeout in ms (`100–5000`; default `1500` across all statuses), emit best-effort `TimeoutError`/`AbortError` stderr warnings on `success` exits when `AGENT_EXEC_TELEMETRY_DEBUG=1` (suppressed by default), or enable async exit telemetry (`AGENT_EXEC_TELEMETRY_ASYNC=1` skips network exit telemetry to Datadog/OTLP when no webhook is configured while `AGENT_EXEC_EVENTS_LOG` still persists synchronously, and awaits telemetry in parallel with the webhook when one is configured).
- `AGENT_EXEC_DISABLE_TEST_RECEIPTS`: Set to `1` to opt out of best-effort daytime Vitest/Playwright/Bun test execution receipt recording to `<gitCommonDir>/info/test-receipts.jsonl`.
- `AGENT_EXEC_ALLOW_BYPASS`: Set to `1` in trusted environments to permit external `bypassInterceptors: true` payloads; otherwise ignored (operator `--plugin` interceptors always run).
- `AGENT_EXEC_USE_SOURCE`: Set to any non-empty value other than `0` (e.g., `1`) to make `proxy/agent-exec-proxy.ps1` invoke `bin/agent-exec.ts` via Bun instead of the compiled `dist/agent-exec.js` bundle.
- PowerShell proxy bypass: Use `--agent-bypass`, `native <cmd>`, or `Disable-AgentExec` / `Enable-AgentExec` (`$global:AgentExecBypass`) in `proxy/agent-exec-proxy.ps1` (human-only; AI agents must never invoke).

## Exit Code Contract

- `0`: Target command succeeded (or detached background process started, or a graceful filtering tool such as non-quiet `grep`/`egrep`/`rg`/`git grep` [excluding `-q`/`--quiet`/`--silent`], non-quiet `git check-ignore`, `diff`, `git diff` [excluding `--quiet`/`--exit-code`], or `npm|pnpm outdated` exited `1` and was healed to `0`).
- Non-zero (`1`–`255`): Blocked by a fail-closed safety interceptor, schema validation failure, executable resolution failure, timeout, or non-zero child exit code.
