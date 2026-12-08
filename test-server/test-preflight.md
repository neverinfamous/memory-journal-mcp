# MCP Server Pre-Flight Check — memory-journal-mcp

> **CRITICAL:** You MUST pass `use_test_db: true` as a top-level parameter in ALL MCP tool calls to ensure tests hit the test database instead of production.


> **Purpose:** Validate that tiered instructions and resources are working correctly before running full test passes. Run this in a fresh conversation with the server enabled.

Do NOT read any files from disk. Answer using ONLY what you received via MCP initialization and resource reads.

## Step 1: Instructions Audit

Report exactly what you received in the MCP server instructions during initialization:

- Paste the FULL raw text you received (use a code block)
- Character count of the instructions
- Does it mention `memory://briefing`? (It should)
- Does it contain Code Mode namespace reference (`mj.*`)? (Omitted at `essential`; present at `detailed`/`full` when Code Mode is enabled)
- What instruction tier does the content suggest? (`essential` omits Code Mode reference; `detailed` ~21KB with Code Mode; `full` includes all topic references)

## Step 2: Resource Access

Read `memory://briefing`. Report:

- Did it succeed?
- Does it return `text/markdown` containing the briefing Markdown table (with per-response `<untrusted_remote_content_<32-hex>>` fences and conditional `Graph` pivots such as `Decision conflicts:` when present) and `> **Directive:**` footer?
- What key sections are present? (entry counts, GitHub, milestones, etc.)

Read `memory://health`. Report:

- Did it succeed?
- What database backend and tool filter status does it show?

## Step 3: Instructions Resource

Read `memory://instructions`. Report:

- Did it succeed?
- Approximate character count
- Does it match the active `instructionLevel` instructions (while full tool parameter tables live on `memory://help/{group}`)?
- Are `memory://help/{group}` resources readable for enabled tool groups?

## Step 4: Tool Inventory

List the tool groups you see and count of tools per group. Do NOT call any tools — just report what's in your tool list.

## Step 5: Verdict

Based on steps 1-4, answer:

| #   | Check                                                                  | Result   |
| --- | ---------------------------------------------------------------------- | -------- |
| 1   | Initialization instructions are tiered (not the full 30KB reference)   | ✅ or ❌ |
| 2   | Instructions mention `memory://briefing` as required first action      | ✅ or ❌ |
| 3   | `memory://briefing` returns `text/markdown` with briefing table and Directive footer | ✅ or ❌ |
| 4   | `memory://health` is readable and shows server status                  | ✅ or ❌ |
| 5   | `memory://instructions` mirrors the configured `instructionLevel` (parameter tables in `memory://help/{group}`) | ✅ or ❌ |
| 6   | Tool count matches expected for configured `--tool-filter`             | ✅ or ❌ |
| 7   | No full parameter tables leaked into initialization instructions       | ✅ or ❌ |
