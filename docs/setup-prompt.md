# Zero-Friction Agent Setup Prompt (`memory-journal-mcp`)

Copy and paste the prompt below into your AI coding assistant (**Google Antigravity**, **Claude Code**, **Cursor**, **OpenAI Codex CLI**, **VS Code**, **GitHub Copilot CLI**, or **Gemini CLI**) to configure `memory-journal-mcp` automatically with backup-safe, idempotent settings.

---

## Copy-Paste Agent Bootstrap Prompt

```markdown
Set up `memory-journal-mcp` for this environment and repository:

1. Identify which MCP client you are running in (`antigravity`, `claude-code`, `cursor`, `codex`, `vscode`, `copilot`, `gemini`, or `generic`).
2. Preview the onboarding configuration first without modifying any files:
   ```bash
   npx -y memory-journal-mcp init --agent <client> --register-project --dry-run
   ```
   - Optional flags:
     - `--tool-filter codemode` for maximum token savings (~90% smaller tool list via `mj_execute_code`)
     - `--project-number <n>` if this repository tracks a numbered GitHub Project v2 board
     - `--runner global` if `memory-journal-mcp` is installed globally (`npm install -g memory-journal-mcp`)
     - `--scope user` to configure your user-level client profile instead of the current project directory (`antigravity` defaults to `user` automatically)
3. Apply the configuration (this preserves existing MCP servers and creates a `.bak` backup if updating an existing file):
   ```bash
   npx -y memory-journal-mcp init --agent <client> --register-project
   ```
4. Reload or refresh MCP servers in your client UI/session so `memory-journal-mcp` connects.
5. Verify orientation and persistent recall:
   - Read `memory://briefing/<repo-name>` once to confirm workspace resolution and database health.
   - Read `memory://repo-map/<repo-name>` for live polyglot structural repository orientation.
6. *(Optional)* Bootstrap an agent-optimized Architecture Code Map (`docs/code-map.md`):
   - Invoke the `maintain-code-map` MCP prompt (`mode: "bootstrap"`, `archetype: "auto"`) to generate a path-grounded `ARCH_FLOW` Mermaid diagram, `BLAST_RADIUS` change-trigger matrix, and project-specific contract sections automatically surfaced in `memory://briefing/<repo-name>` and `memory://repo-map/<repo-name>`.
```

---

## Supported `--agent` Targets

| `--agent` | Default `--scope` | Project Config Path | User Config Path | Format & Root Key |
| :--- | :---: | :--- | :--- | :--- |
| `antigravity` | `user` | *(use `--config-path`)* | `~/.gemini/config/mcp_config.json` | JSON (`mcpServers`) |
| `claude-code` | `project` | `./.mcp.json` | `~/.claude.json` | JSON (`mcpServers`) |
| `cursor` | `project` | `./.cursor/mcp.json` | `~/.cursor/mcp.json` | JSON (`mcpServers`) |
| `codex` | `project` | `./.codex/config.toml` | `~/.codex/config.toml` | TOML (`[mcp_servers.memory-journal-mcp]`) |
| `vscode` | `project` | `./.vscode/mcp.json` | *(use `--config-path`)* | JSON (`servers`, `"type": "stdio"`) |
| `copilot` | `project` | `./.mcp.json` | `~/.copilot/mcp-config.json` | JSON (`mcpServers`, `"type": "stdio"`, `"tools": ["*"]`) |
| `gemini` | `project` | `./.gemini/settings.json` | `~/.gemini/settings.json` | JSON (`mcpServers`) |
| `generic` | `project` | `./.mcp.json` | `~/.mcp.json` | JSON (`mcpServers`) |

---

## Post-Setup Recall Feedback Workflow

Once `memory-journal-mcp` is active, agents can continuously calibrate recall ranking:

1. **Search with hybrid/semantic recall:** `search_entries` and `semantic_search` emit a stateless 16-hex `query_id` on text queries.
2. **Rate Personal DB hits:** Pass Personal DB entry IDs (`hits.filter((e) => e.source !== 'team').map((e) => e.id)`) to `record_search_feedback` (or `mj.search.recordSearchFeedback` in Code Mode) with `useful: true` or `useful: false` and `query_id` (or `reset: true` to clear prior ratings).
3. **Inspect calibration:** `get_entry_by_id` exposes `feedback` and `importanceBreakdown.{feedbackModifier,supersessionModifier}` (`feedbackModifier` in `(0.85, 1.15)`, `supersessionModifier` in `[0.50, 1.00]`), while `get_statistics` reports aggregate `feedbackSummary`. Rewriting an entry's `content` via `update_entry` automatically clears stale feedback.
