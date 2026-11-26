# Agent Execution Bridge (`agent-exec.ts`)

> **[INTENT]**: Provides a hardened execution substrate. **[DEPENDENCY]**: Relies heavily on Zod schemas and ts-pattern routing. **[AGENT-HINT]**: Do not attempt to bypass interceptors natively unless strictly testing proxy behaviors.
> **🛡️ Adversarial Audit Status: Fully Compliant**
> This infrastructure module has been exhaustively audited against the `/cli-development` standards. It strictly enforces standard stream routing (all diagnostic output to `stderr`, reserved payload output to `stdout`), validates inputs via `zod`, leverages `ts-pattern` for deterministic routing, and guarantees deterministic execution without hanging processes.
**Purpose**: This module functions as a **hardened, deterministic execution substrate** for AI agents. It shields you from the inherent unreliability of interactive shell environments (hanging processes, TTY bugs, quoting flaws) by providing a robust, non-interactive execution bridge.

✨ **NEW: PowerShell Proxy Interceptors** ✨
You no longer need to manually craft JSON payloads for most standard commands! The PowerShell environment now automatically intercepts native CLI tools (`git`, `docker`, `bun`, `npm`, `npx`, `bunx`, `pnpm`, `gh`, `node`, `python`, etc.) via proxy functions. When you execute `run_command("bun run lint")`, the proxy seamlessly intercepts it and routes it through `lib-agent-exec` securely under the hood.

You only need to manually pass a JSON payload (as described below) if you are executing complex scripts or raw `eval` code snippets that are not natively intercepted. By pairing this deterministic execution with a deterministic repository model (`lib-git-history`), we eliminate the two largest sources of friction in agentic workflows.

> [!TIP]
> **CLI Manual**: You can dynamically view the comprehensive CLI manual and pipeline usage guide by running the host's `agent-exec.ts --help` wrapper (append `--json` for structured JSON output). CLI flags include `--cwd <dir>`, `--timeout <ms>` / `--timeoutMs <ms>` (blank values are rejected), `--plugin <path>`, and `--interceptors <path>` (both realpath-contained within workspace roots) to load workspace interceptor plugins at runtime.

## ⚠️ The `&&` Pipeline Chaining Rule & WSL2 Linux Support

> [!WARNING]
> Antigravity `run_command` executes in **Windows PowerShell 5.1 (`powershell.exe`)**, which does **not** support native `&&` or `||` (local human terminals run **PowerShell 7.7**). `PreToolUse` folds top-level `&&` and `||` chains into conditional `$LASTEXITCODE` guards while denying nested `&&`/`||` inside blocks/subexpressions and empty chain operands.
> 
> **Rule of Thumb:**
> 1. For native Windows command separation, **MUST** use semicolons (`;`).
> 2. Whenever you must chain complex commands natively or utilize robust Unix pipelines, pass an inline raw JSON string with `"target": "wsl2"` directly to `agent-exec.ts` (no scratch JSON file needed). This routes the command into Linux/bash, supporting `&&`, `||`, `|`, and POSIX shell features.

## 🐳 Docker CLI & Native WSL2 Engine (No Docker Desktop)

We use **native WSL2 `docker-ce` + Compose v5** inside WSL2 (`docker-interceptor`), and **do NOT have Docker Desktop installed**.
- When neither the Windows `docker_engine` named pipe nor `DOCKER_HOST` is present, the interceptor automatically routes `docker` / `docker compose` commands to native WSL2 `docker-ce`.
- When executing container orchestration natively on Windows, remember that paths passed to volume mounts might require `wslpath` translation or UNC paths (`\\wsl.localhost\...`) depending on the execution context.
- When running `docker` commands, the proxy interceptors automatically strip interactive TTY flags (`-t`, `--tty`, `-i`) and prevent hanging TUI apps.

## 🧹 Scratch Workspace Protocol

> [!CAUTION]
> **STRICT SCRATCH FILE POLICY**: Agents often mistakenly create temporary files, scripts, or payloads in `.agents/scratch`, `.agents/scripts/scratch-repo`, or the root workspace. This is **STRICTLY FORBIDDEN**.
> 
> **ALWAYS** write your payloads, scripts, and temporary files exclusively to the isolated conversation directory:
> `<appDataDir>\brain\<conversation-id>\scratch\`
> 
> NEVER leave payload JSONs or scratch files in the active project workspace.

## 🚪 Interactive Mode & Bypassing the Proxy

If you are a **human user** attempting to run interactive commands natively in your PowerShell terminal (e.g., `gh auth login`), the proxy interceptor will normally block them. *(Routine `💡 AGENT INTERCEPT` forwarding banners stay suppressed by default unless `AGENT_EXEC_VERBOSE=1` is set; blocking errors and `🛠️ AUTONOMOUS HEALING` hints always emit.)* You can bypass the proxy using the following methods:

1. **Per-Command Flag**: Append `--agent-bypass` to any command.
   *Example*: `gh auth login --agent-bypass`
2. **Native Passthrough Alias**: Prepend `native` to any command.
   *Example*: `native gh auth login`
3. **Interactive Session Toggle (Current Shell Only)**: In a persistent PowerShell session, run `Disable-AgentExec` / `Enable-AgentExec` (sets `$global:AgentExecBypass` for that shell session). Note that single-command agent shells start cleanly without cross-process bypass files.
4. **Dist Bundle vs. Source Routing (`AGENT_EXEC_USE_SOURCE=1`)**: The PowerShell proxy prefers the pre-built bundle (`dist/agent-exec/agent-exec.js`, falling back to `agent-exec.ts`) so in-progress source edits never break active terminals. Set `$env:AGENT_EXEC_USE_SOURCE = '1'` in one shell to test unbuilt source changes, and run `bun run build` after verified edits to smoke-test and atomically promote the bundle live.

## Payload Schemas

There are three execution types (`command`, `script`, `eval`). Payloads can be provided via a `.json` file path, passed directly as a raw JSON string literal, or auto-wrapped by the PowerShell proxy interceptors.

> [!NOTE]
> **Payload Validation**: Ensures `command`, `script`, and `eval` schemas strictly adhere to Zod definitions and `ts-pattern` routing.

### 1. Command Payload
Used for executing standard CLI binaries.
```json
{
  "type": "command",
  "command": "git",
  "args": ["rev-parse", "HEAD"],
  "cwd": "C:\\path\\to\\dir", // Optional
  "env": { "CUSTOM_VAR": "value", "IS_TRUE": true, "PORT": 8080 }, // Optional (numbers and booleans are automatically coerced to strings)
  "stdin": "input string", // Optional (max 10MB UTF-8 string; validated via z.string().max(10MB))
  "stdoutFile": "C:\\path\\to\\out.log", // Optional
  "stderrFile": "C:\\path\\to\\err.log", // Optional
  "maxBuffer": 10485760, // Optional
  "truncateOutputLength": 1048576, // Optional
  "keepPayload": false, // Optional
  "bypassInterceptors": false, // Optional (INTERNAL ONLY — reserved for internal stall-bypass exemptions; agents MUST NEVER set bypassInterceptors: true)
  "timeoutMs": 30000, // Optional
  "stallTimeoutMs": 10000, // Optional
  "expectJsonEnvelope": false, // Optional
  "integrationContext": { "key": "value" }, // Optional (arbitrary context object passed to interceptors)
  "templateOverride": "docker exec app {{code}}", // Optional (custom CLI command-wrapper template string containing {{code}})
  "onSuccess": ["http://localhost:9999/success"], // Optional (string or array of strings)
  "onFailure": "http://localhost:9999/fail", // Optional (string or array of strings)
  "webhookMethod": "POST", // Optional (GET, POST, PUT, PATCH, DELETE)
  "webhookHeaders": { "Authorization": "Bearer my-token" }, // Optional
  "webhookPayloadTemplate": { "status": "{{envelope.status}}", "data": "{{envelope.data}}" }, // Optional (Accepts string, object, or array)
  "webhookTimeoutMs": 5000, // Optional
  "target": "wsl2" // Optional ("wsl2" | "windows"; preprocessors auto-map "wsl"/"linux"/"ubuntu"/"debian"/"posix"/"bash"/"sh" to "wsl2", and "native"/"win"/"win32"/"pwsh"/"powershell"/"cmd" to "windows")
}
```
**CRITICAL**: Do NOT pass arguments containing spaces as part of the `command` string. Use the `args` array. (e.g. `{"command": "gh pr view"}` is invalid. Use `{"command": "gh", "args": ["pr", "view"]}`).

### 2. Script Payload
Used for executing a script file (e.g. `.ts`, `.py`, `.sh`).
```json
{
  "type": "script",
  "scriptPath": "C:\\path\\to\\script.ts", // Can also be a relative path (resolves against the payload's 'cwd')
  "args": ["--flag", "value"],
  "interpreter": "bun" // Optional (e.g., bun, python, node, bash, pwsh)
}
```

### 3. Eval Payload
Used for executing raw code snippets dynamically.
```json
{
  "type": "eval",
  "code": "console.log('Hello from eval!');",
  "interpreter": "bun" // Optional (auto-detected by code syntax; defaults to bun on Windows / bash on wsl2)
}
```


### Structured JSON Envelopes (`expectJsonEnvelope`)
All payload types (`command`, `script`, `eval`) support an optional boolean flag: `"expectJsonEnvelope": true`. 
When enabled, the execution bridge will actively parse the final output line of `stdout` for a structured JSON envelope. 
**CRITICAL**: The envelope MUST strictly match the schema (`{"status": "success" | "error"}`). If `status` is missing or contains any other value (e.g. `"in-progress"`), it will degrade gracefully and be printed to `stdout` as normal text, without overriding the exit code.
- **Smart Exit Codes**: If the envelope status is `"error"`, the physical process exit code is automatically overridden to a failure (even if the shell script exited `0`).
- **Webhook Integration**: Exposes the `{{envelope.data}}` and `{{envelope.status}}` template variables for use within `webhookPayloadTemplate`. Features like `webhookMethod`, `webhookHeaders`, `onSuccess`, and `onFailure` are fully supported for complex integrations.

## 🛠️ Autonomous Healing & Error Recovery

The execution bridge features two distinct layers of autonomous healing:

### 1. Seamless Interception (No Errors Thrown)
When executing `agent-exec.ts` directly, the infrastructure will detect if you accidentally provided a raw command string or raw JSON literal instead of the required `.json` file path. When this happens, it will **autonomously heal** your request by parsing the payload directly in memory and continuing execution seamlessly without throwing an error. You do not need to intervene.

### 2. Guided Banners & Recovery Hints
- **`💡 AGENT INTERCEPT`**: Informational notice when the bridge auto-extends timeouts (e.g., deterministic workflow scripts, builds, test suites) or forwards passthrough args cleanly. No retry needed.
- **`🛠️ AUTONOMOUS HEALING`**: Emitted when `agent-exec` intercepts an unsafe command or blocks/heals a flag. Read the explicit guidance in the intercept message and immediately re-invoke with the corrected tool or arguments.

## Troubleshooting & Common Issues

### WSL2 Test Flakiness
When running the full test suite via `bun test`, WSL2-related tests may occasionally timeout or fail (e.g., `grep -E` tests or generic stream boundaries) due to high concurrency overloading the host's WSL instance. If you encounter WSL timeouts during a full suite run, run the failing tests in isolation to verify if they are genuinely broken.

### Zombie Processes
If you interrupt tests (or if a specific stress test fails), you might leave orphaned `node` or `wsl` processes holding file locks.

## Security & Reliability (Interception Rules)

To ensure non-interactive reliability, `agent-exec.ts` actively intercepts and modifies commands to prevent hanging and false positives (`bypassInterceptors` in the schema is reserved strictly for internal interceptor stall-bypass exemptions — AI agents MUST NEVER pass `"bypassInterceptors": true` in payloads):


- **Graceful Filtering Tools**: Commands like `grep`, `egrep`, `rg`, `diff`, and `git diff` return exit code `1` when no matches/differences are found. Similarly, package manager commands like `npm outdated` or `pnpm outdated` return `1` when updates are available. The bridge automatically treats code `1` for these tools as a clean `0` success, preventing false-positive pipeline failures. This behavior correctly applies even when these commands are executed indirectly via shell wrappers (e.g. `wsl`, `bash -c`, or `powershell`), within command and shell `eval` payloads, AND when the agent requests a JSON envelope (e.g., `--json`), outputting `status: "success"` instead of an error.
- **Quiet Interception, Target Routing & Piped Stdin**: Per-command `💡 AGENT INTERCEPT` forwarding banners are quiet by default (`AGENT_EXEC_VERBOSE=1` opts in; `🛠️ AUTONOMOUS HEALING` errors/hints are always emitted). Piped PowerShell input forwards inside `payload.stdin` over UTF-8 without Windows BOM corruption (and single delegated runner commands such as `pnpm exec tsx` with non-empty `stdin` run non-interactively instead of tripping REPL blocks). Top-level `--version`/`-v`/`--help`/`-h` checks on `pnpm`/`npm`/`yarn`/`bun` pass through without lockfile rewriting. WSL2-targeted `pwsh -c ...` invocations rewrite transparently to `bash -c`, `sudo` / `ping` receive `-n` / `-c 4` on `wsl2`, `gh api` reassembles PowerShell ScriptBlock-split `{owner}`/`{repo}`/`{branch}` path placeholders, and `docker` auto-routes to `wsl2` when neither the Windows `docker_engine` named pipe nor an explicit `DOCKER_HOST` is present.
- **Search & Filter Safety**: `rg` preserves `--` end-of-flags, known `-E <encoding>` values (e.g. `utf-8`), `-r <replacement>`, and `--files-with-matches`, auto-injects `--pcre2` for look-around assertions (`(?=`, `(?!`, `(?<=`, `(?<!`), injects `--` before single-hyphen regex patterns, splits space-separated multi-target path strings into individual arguments, skips unhealed non-existent extra targets (with an explicit warning) when concrete targets exist, and drops 0-match Win32 globs alongside concrete targets instead of injecting a global `-g` filter (while standalone unmatched Win32 `rg` globs still rewrite to `-g <glob> <dir>`). Fragmented PowerShell quotes also reassemble `\|` alternation closings and recover SQLite `ORDER BY`/`GROUP BY` column commas and `sqlite_master`/`sqlite_schema` `type='...'` literals. Path healing guards `.test`/`.spec` files against stripping to production source files or compound directories and never hijacks missing `src/` directories or TypeScript files to compiled `dist/`/`build/`/`out/` output. `grep`/`eval` recursive exclusions skip directories explicitly targeted by path, and `ls -R <dir>` only rewrites to `find` when a glob pattern is present.
- **Telemetry Secret Redaction & Quoting**: `redactPayloadForLog` / `redactTelemetryText` redact URL credentials, `Bearer`/`Basic` tokens, `cookie`/`set-cookie`/`x-*`/key/token/secret headers and fields before writing `.agents/agent-exec-issues.jsonl` or Datadog logs; `formatForCmdExe` doubles trailing backslashes before closing quotes; and `escapePwshSingleQuoted` escapes PowerShell single quotes cleanly.
- **TTY Flag Stripping**: Docker TTY flags (`-t`, `--tty`) and interactive flags (`-i`) are automatically stripped (while skipping value-flag operands like `-w /work`).
- **PowerShell Padding**: If `pwsh` is called, `-NonInteractive -NoProfile` flags are forcefully injected.
- **Indefinite Blocking Prevention**: Utilities that inherently run indefinitely like `watch` and `tail -f` are blocked entirely, while `docker logs -f` / `docker compose logs -f` transparently auto-heal by stripping `-f`/`--follow` and injecting `--tail` bounds when omitted.
- **TUI & Interactive App Blocking**: TUI apps (`vim`, `nano`, `less`, etc.) are blocked natively, wrapped via `wsl`, or launched inside containers via `docker exec`/`docker run` to prevent the agent from hanging.
- **Interactive REPL Blocks**: Attempting to launch `node`, `python`, or `bash` without arguments or a script file will be intercepted and terminated immediately to prevent hanging.
- **Shell Wrapper Blocking**: Wrapping standard tools (`git`, `docker`, `gh`, `npm`, `npx`, `bunx`, etc.) inside inline shell invocations (e.g., `pwsh -c "git log"`) bypasses the interceptor pipeline and is strictly blocked across native commands, `eval` snippets, and `script` payloads. Invoke the tool directly via a `command` payload, or write the raw script commands without an inline shell wrapper.
- **Prompt Detection & Stall Prevention**: Deep heuristic regexes detect unexpected interactive prompts (including standard package manager queries, `inquirer.js` progress flows, editor blocks like `Waiting for Emacs...`, standard TTY forced shells like `bash$`, `sh$`, and `bash-5.1$`, `title:`, `body:`, and `y/n` confirmations) and terminate the process to prevent indefinite hanging. Long-running quality gates (`lint`, `typecheck`, `test`, `build`) and package installation/resolution commands (`install`, `ci`, `add`, `update`, `dedupe` across `pnpm`, `npm`, `yarn`, and `bun`) automatically receive extended timeouts and internal runtime stall-bypass exemptions.
- **Per-Repo Validation Lock Queue (`validation-lock.ts`)**: Heavy repo-wide or shared-artifact validation commands (`build`, `tsup`, `typecheck`/`tsc`, `playwright`/`test:e2e`, `check`, and repo-wide or directory-containing `lint` / `eslint src/ ...` or `test`/`bench`) automatically acquire an atomic per-repository lock file under the OS temp directory (reclaiming dead-PID or expired locks) so concurrent agents queue cleanly rather than racing on `dist/`, `.tsbuildinfo`, or E2E ports. Targeted file-only checks (`eslint <files>` and `vitest`/`bun test <files>`) stay lock-free; set `AGENT_EXEC_VALIDATION_LOCK=0` to opt out.
- **Git Interception**: History/inspection commands (`git log`, `git shortlog`, `git show`, `git diff`, `git status`) are transparently rewritten to `get-git-history-json.ts` (Frictionless Recovery), while raw `git commit` without `-m`, `--amend`, interactive patching (`-p`), and interactive rebasing (`-i`) are blocked in favor of the deterministic wrappers (the host's `get-git-history-json.ts` wrapper and `pnpm exec tsx scripts/commit.ts`), and already-staged deletions (`D <path>`) in `git rm`, `git add [-u]`, and `commit.ts --add` are healed idempotently without exit-128 pathspec errors. Additionally, `resolveAgentScriptFallback` transparently resolves missing `.agents/scripts/<name>` calls to repo-local `scripts/<name>` (such as `scripts/commit.ts`) or upstream `.agents/scripts/<name>`. In `commit.ts`, you MUST explicitly pass `--impact <0.0-1.0>`, `--confidence <0.0-1.0>`, and `--validation <passed|none|failed>` (they are strictly required and never defaulted). `commit.ts` also supports **Autonomous Healing** (auto-corrects conventional commit message formatting, maps deprecated `--trust` to `--confidence`, normalizes `--relate` aliases `resolves`/`depends_on`/`relates_to`, auto-enables `--journal` when `--journal-project` is provided, emits `auto_link: true` unless `--no-auto-link` is passed, supports `--dry-run-links`, auto-resolves `workspace_id` and `project_number` from `memory-journal.config.json`, supports `--session-id`, and auto-recovers `--add` paths containing spaces).
- **Quote Stripping**: Spurious quotes around arguments are stripped since the shell execution is bypassed.

## 🪤 Common PowerShell Hallucination Traps

Agents frequently hallucinate Unix tools or specific flags that break natively in PowerShell:

1. **`curl` & `wget`**: PowerShell natively aliases these to `Invoke-WebRequest`. Unix flags like `-s`, `-D`, or `-L` fail in raw PowerShell (e.g., `Missing an argument for parameter 'SessionVariable'`).
   * **Fix**: Prefer native `search_web`. When CLI HTTP requests are needed, `lib-agent-exec` automatically routes `curl`/`wget` to WSL2 (Frictionless Recovery), or you may invoke `curl.exe` explicitly.
2. **`cat`, `ls`, `grep` & Native PowerShell Cmdlets**: PowerShell aliases `cat` to `Get-Content` and `ls` to `Get-ChildItem`, and lacks native Unix `grep` (`Select-String`).
   * **Fix**: **ALWAYS** prefer declared agent-native tools first (`read_file`, `edit_file`, `write_file`), and use `Get-ChildItem` or `rg` for directory discovery and code search.
   * **WSL2 & Native Search Recovery**: Inside `agent-exec` payloads/`eval`, standalone `ls`, `dir`, `grep`, `cat`, `find`, `sed`, and `awk` route to WSL2 with Windows-to-WSL path conversion (`C:\...` -> `/mnt/c/...`) and recursive exclusions (`node_modules`, `.git`, `dist`) (bare interactive PowerShell `ls`/`dir`/`cat` remain native cmdlets). Native `rg` and `jq` binaries run directly on Windows whenever installed on `PATH` (falling back to WSL2 only when absent or targeting Linux-only POSIX paths).
   * **Workspace Boundary Fallback**: For paths outside workspace roots, use `rg -n "pattern" "C:\path\outside\workspace"` or `Get-ChildItem`.
3. **`gh run view --log`**: If a GitHub Action job is still running, this command exits with code 1 instead of waiting.
   * **Fix**: Do NOT poll this in a loop. Use the `schedule` tool to set an asynchronous timer to check back later.

## Environment Variables & Immutability

The bridge standardizes the environment to enforce non-interactive behaviors. Key **immutable** environment variables enforced by `environment.ts` (over 40 total; attempts to override emit a warning and are ignored) include:

- `CI` (Always `1`)
- `NO_COLOR` (Always `1`)
- `PAGER` (Disabled to prevent `less`/`cat` blocking)
- `GIT_EDITOR`, `GH_EDITOR`, `EDITOR`, `VISUAL`, `GIT_SEQUENCE_EDITOR` (Always `true`)
- `GIT_ASKPASS`, `SSH_ASKPASS` (Always `agent-exec-blocked`)
- `GIT_TERMINAL_PROMPT`, `GH_PROMPT_DISABLED`

## Stream Management & Output
- **ANSI Stripping**: The bridge utilizes native C++ Node APIs (`util.stripVTControlCharacters`) to comprehensively strip terminal escape codes in real-time.
- **Carriage Returns**: Backspaces (`\b`) and carriage returns (`\r`) from animated progress bars are automatically resolved linearly ($O(N)$) before output.
- **Real-Time Flushing**: To ensure interactive prompts and paused progress bars are visible to agents, the `StreamManager` employs a 200ms inactivity timer to flush pending non-newline-terminated strings.
- **Truncation**: Output is strictly capped. If a command exceeds the `maxBuffer` limit (default 10MB), the process tree will be forcibly terminated. You may specify `stdoutFile` or `stderrFile` in the payload to redirect massive outputs to disk and raise the buffer limit to 1GB. To prevent graceful truncation from triggering a `maxBuffer` crash, you can specify `truncateOutputLength` which limits the stored buffer and protects memory without killing the process.

## 🧪 Usability & Hallucination Testing

If you modify interceptors or execution logic, programmatic `bun test` passes alone are **not enough**. Always verify real-world tool invocations against common agent failure modes (for example, `&&` chains, embedded pipelines, and quote stripping) using end-to-end usability tests alongside the unit suite.

---

## 📈 Continuous Self-Improvement
As an agent operating within this workspace, you are expected to practice continuous self-improvement. If you identify gaps, ambiguities, or missing instructions during an audit or execution task, **proactively update this `AGENT_README.md`** and relevant testing prompts. You are empowered to refine your own processes.
