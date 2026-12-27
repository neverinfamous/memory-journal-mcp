# MCP Prompts Reference

This document provides a comprehensive reference for all native MCP prompts exposed by the Memory Journal server.

## Overview

Prompts are predefined templates that the agent can use to inject formatted messages into the context window. They act as "guided workflow kickoffs," ensuring the agent has the exact instructions, context, or constraints needed for specific tasks. Parameterized prompts enforce `.strict()` `argsSchema` validation (unknown arguments such as `language` on `adversarial-audit-seo`, `adversarial-audit-skill`, and `adversarial-build-skill` fail with `-32602`), whereas zero-argument prompts omit `argsSchema` and ignore supplied arguments.

---

## 1. Session & Workflow Prompts

These prompts are used to initialize sessions, manage entries, and handle core journal operations.

### `load-briefing`
**Description**: Load one or more project briefings to initialize your session context. Pass project names or leave blank to see the full list and choose interactively.
- **Arguments**:
  - `projects` (optional) - Comma-separated project names or numbers (e.g., `memory-journal-mcp`, `frontend-app`, `5`, `5,12`)
- **Behavior**:
  - **No args**: Returns a formatted markdown table of all registered projects and instructs the agent to ask the user which to load.
  - **With args**: Resolves the requested projects (exact match > case-insensitive exact > slug exact > project number; multiple partial matches report `ambiguous` and single/none report `notFound`) and instructs the agent to call `read_resource` on the corresponding URIs.

### `session-summary`
**Description**: Create a formatted session summary entry.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `team-session-summary` *(Team)*
**Description**: Create a formatted team session summary entry.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `create-entry`
**Description**: Create a structured mid-thread journal entry.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `create-team-entry` *(Team)*
**Description**: Create a structured mid-thread team journal entry.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `update-entry`
**Description**: Safely update an existing mid-thread entry or session summary.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `update-team-entry` *(Team)*
**Description**: Safely update an existing team entry or team session summary.
- **Arguments**:
  - `workspace_id` (optional) - Target workspace ID (rejects `*`).
  - `project_number` (optional) - Target GitHub project number.

### `project-setup` *(Admin)*
**Description**: Guide for initializing and registering a new project in the memory-journal-mcp global registry
- **Arguments**: None

---

## 2. Analytics Prompts

These prompts aggregate metrics and synthesize insights for agile ceremonies or reporting.

### `prepare-standup`
**Description**: Prepare a daily standup summary (Yesterday, Today, Blockers).
- **Arguments**: None

### `prepare-retro`
**Description**: Prepare data and talking points for a sprint retrospective.
- **Arguments**: None

### `weekly-digest`
**Description**: Create a weekly digest formatted day-by-day.
- **Arguments**: None

### `goal-tracker`
**Description**: Milestone and achievement tracking based on significant entries.
- **Arguments**: None

---

## 3. GitHub Prompts

These prompts orchestrate multi-step GitHub interactions.

### `issue-commander`
**Description**: Issue triage, milestone sprinting, and roadmap kickoff with HITL checkpoints.
- **Arguments**:
  - `project_number` (optional) - GitHub project number (falls back to unambiguously configured `defaultProjectNumber`).
  - `workflow_type` (optional) - Commander workflow: `triage` or `milestone`.

### `project-status-summary`
**Description**: Generate a comprehensive status summary for a GitHub project.
- **Arguments**:
  - `project_number` (optional) - GitHub project number (falls back to unambiguously configured `defaultProjectNumber`).

### `project-milestone-tracker`
**Description**: Track progress against a specific project milestone.
- **Arguments**:
  - `project_number` (optional) - GitHub project number (falls back to unambiguously configured `defaultProjectNumber`).

### `pr-commander`
**Description**: Pull request summary, review prep, and dependency updates with validation gates.
- **Arguments**:
  - `pr_number` (optional) - Pull request number for the commander workflow.
  - `workflow_type` (optional) - Commander workflow: `summary`, `review`, or `dependencies`.

### `pr-summary`
**Description**: Generate a summary of a Pull Request.
- **Arguments**:
  - `pr_number` (required) - The ID of the PR.

### `code-review-prep`
**Description**: Prepare for a code review session.
- **Arguments**:
  - `pr_number` (required) - The ID of the PR.

### `pr-retrospective`
**Description**: Generate a retrospective for a closed/merged PR.
- **Arguments**:
  - `pr_number` (required) - The ID of the PR.

### `actions-failure-digest`
**Description**: Analyze recent GitHub Actions failures and suggest fixes.
- **Arguments**: None

---

## 4. Git Prompts

These prompts manage local git repository interactions.

### `commit`
**Description**: Procedure for committing code changes with intelligent validation gates.
- **Arguments**:
  - `validation` (optional) - Validation level to run before committing (`lint`, `none`, `full`). Default: `lint`.

### `quickcommit`
**Description**: Quick commit for configuration, documentation, Markdown, and text files — skips lint/typecheck, commits directly.
- **Arguments**: None

---

## 5. Adversarial Prompts

These prompts execute deep, parallelized audits using subagents.

### `adversarial-plan-review`
**Description**: Comprehensive architectural review with multi-language Shift-Left Design Gates (schema, SQLite, security, watch-list boundaries).
- **Arguments**:
  - `topic` (optional) - The topic or feature to review.
  - `depth` (optional) - Review depth profile (`light` | `standard` | `deep`, default: `deep`).
  - `language` (optional) - Language profile (`auto` | `typescript` | `python` | `powershell` | `go` | `rust` | `polyglot`; aliases: `ts`/`js`, `py`, `ps1`/`pwsh`, `golang`, `rs`; default: `auto`).
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior review context.
  - `project_number` (optional) - Target GitHub project number for prior review context.

### `adversarial-audit-code-quality`
**Description**: Multi-language deep code quality audit (`typescript`, `python`, `powershell`, `go`, `rust`, paired with `memory://help/audit/{lang}`) with Shift-Left Audit-to-Prevention Graduation and repo-neutral detector portability.
- **Arguments**:
  - `target` (optional) - The directory or file to audit.
  - `language` (optional) - Language profile (`auto` | `typescript` | `python` | `powershell` | `go` | `rust` | `polyglot`; default: `auto`).
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-audit-comments`
**Description**: Multi-language comment, docstring, AOC tag, suppression-rationale, and stale-documentation audit (`typescript`, `python`, `powershell`, `go`, `rust`, paired with `memory://help/audit/{lang}`) recording `audit_kind: 'comments'` with zero runtime logic changes.
- **Arguments**:
  - `target` (optional) - The directory or file to audit.
  - `language` (optional) - Language profile (`auto` | `typescript` | `python` | `powershell` | `go` | `rust` | `polyglot`; default: `auto`).
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-audit-security`
**Description**: Multi-language deep security audit (`typescript`, `python`, `powershell`, `go`, `rust`, paired with `memory://help/audit/{lang}`) with Shift-Left Audit-to-Prevention Graduation and repo-neutral detector portability.
- **Arguments**:
  - `target` (optional) - The directory or file to audit.
  - `language` (optional) - Language profile (`auto` | `typescript` | `python` | `powershell` | `go` | `rust` | `polyglot`; default: `auto`).
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-audit-performance`
**Description**: Multi-language deep performance audit (`typescript`, `python`, `powershell`, `go`, `rust`, paired with `memory://help/audit/{lang}`) with Shift-Left Audit-to-Prevention Graduation and repo-neutral detector portability.
- **Arguments**:
  - `target` (optional) - The directory or file to audit.
  - `language` (optional) - Language profile (`auto` | `typescript` | `python` | `powershell` | `go` | `rust` | `polyglot`; default: `auto`).
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-audit-seo`
**Description**: Deep multi-pass closed-loop SEO audit (technical, crawlability/indexability, semantic HTML, ARIA, Core Web Vitals, JSON-LD/E-E-A-T/GEO, self-improving `AP*`/`SP*`).
- **Arguments**:
  - `target` (optional) - The directory or file to audit.
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-audit-skill`
**Description**: Audit an agent skill configuration.
- **Arguments**:
  - `target` (optional) - The skill to audit.
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior audit context.
  - `project_number` (optional) - Target GitHub project number for prior audit context.

### `adversarial-build-skill`
**Description**: Author, refine, and trigger-tune an agent skill (frontmatter, progressive disclosure, negative triggers, trigger evals, validation). Companion to `adversarial-audit-skill`.
- **Arguments**:
  - `target` (optional) - The skill path to refine, or the name and purpose of a new skill.
  - `copilot` (optional) - Opt-in to external GitHub Copilot CLI validation (`true` | `false`, default: `false`).
  - `workspace_id` (optional) - Target workspace ID for prior skill-build context.
  - `project_number` (optional) - Target GitHub project number for prior skill-build context.

---

## 6. Optimizer & Cognitive Management System (CMS) Prompts

These prompts focus on maintaining system health, consolidating memory (`CMS-02`), and supervising autonomous passes (`CMS-04`).

### `maintain-code-map`
**Description**: READ-scoped workflow to bootstrap or refresh an archetype-adaptive architecture code map (`docs/code-map.md` with `ARCH_FLOW` Mermaid & `BLAST_RADIUS` matrix) discovered automatically by `memory://briefing/{+repo}` and `memory://repo-map/{+repo}` without duplicating the live directory tree.
- **Arguments**:
  - `mode` (optional) - `'auto'` | `'bootstrap'` | `'refresh'` (default: `'auto'`).
  - `archetype` (optional) - `'auto'` | `'web-api'` | `'cli'` | `'library'` | `'monorepo'` | `'mcp-server'` (aliases: `web`/`api`/`fullstack`/`full-stack`/`service`, `lib`/`sdk`/`package`, `mcp`; default: `'auto'`).
  - `workspace_id` (optional) - Registered `workspace_id` in `projectRegistry`.
  - `project_number` (optional) - GitHub/registry project number pair-validated with `workspace_id`.

### `onboard-audit` *(Admin)*
**Description**: Admin-scoped workflow (`requiresAdminScope: true`) to classify and onboard core, built-in domain, or custom supplementary audit kinds into `projectRegistry` (`get_project` → merge → `update_project` → `get_audit_trust`) and `record_audit_run`.
- **Arguments**:
  - `audit_kind` (optional) - Candidate lowercase audit slug (`^[a-z][a-z0-9-]{1,63}$`).
  - `workspace_id` (optional) - Exact registered `workspace_id` in `projectRegistry`.
  - `project_number` (optional) - GitHub/registry project number pair-validated with `workspace_id`.

### `optimize-journal` *(Admin)*
**Description**: Guided database pruning, graph verification, episodic-to-semantic compaction, and multi-agent audit workflow (`CMS-02` NREM Consolidation).
- **Arguments**:
  - `lookback` (optional): Number of recent entries to inspect for unverified status (default: `10`)
  - `limit` (optional): Entry processing cap (`0` = unlimited across all history; default: `0` in `full` / `autoRun` mode, or `500` in `quick` / `targeted`)
  - `project` (optional): Target project name or number (omit to optimize all projects globally)
  - `autoRun` (optional): Boolean (`true` | `false`), bypasses interactive handover and executes all phases including Multi-Agent Domain Audit automatically (default: `false`)
  - `mode` (optional): `'quick'` | `'targeted'` | `'full'` (default: `'full'`; `'full'` runs full-depth curation across all history, pair with `autoRun: 'true'` for unattended file edits)
  - `targetDimension` (optional): `'unassigned'` | `'relationships'` | `'scores'` | `'tags'` | `'legacy-commits'` | `'all'` (default: `'all'`)

### `cms-rem-supervisor` *(Admin)*
**Description**: REM Meta-Cognitive Supervisor & Self-Adaptation workflow (`CMS-04`). Audits recent NREM consolidation (`CMS-02`) mutations and soft-deletions, mines cross-run telemetry and unresolved blockers, and enforces the Dirty-Tree Conditional Single-Pass Validation Gate.
- **Arguments**:
  - `lookbackHours` (optional): Hours to look back for `CMS-02` maintenance entries and soft-deleted entries (default: `24`)
  - `autoRestore` (optional): Boolean (`true` | `false`), automatically restores any high-significance entry erroneously soft-deleted (default: `true`)
