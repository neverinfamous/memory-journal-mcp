# Notice: bundled Datadog skills

This directory vendors the MIT-licensed Datadog agent skills from `datadog-labs/agent-skills` (see `LICENSE`, Copyright (c) 2026 Datadog), adapted for `memory-journal-mcp`.

## Changes from upstream

- `SKILL.md` (root): rewritten as the memory-journal-mcp edition (adds the Datadog integration section, drops host-specific content).
- SEP-2640 conformance: `name` frontmatter set to the directory name in `dd-audit/*`, `dd-browser-sdk/upgrade-v{5,6,7}`, and `dd-security/csm/ownership-agent`; the `description` of `agent-observability/agent-observability-eval-pipeline` was shortened to <= 1,024 characters.
- Omitted: Rust/npm packaging files, upstream `README.md`, and `evals/` harness data (not skill content).

## Behavior notes

- The Python helpers under `agent-observability/**/scripts/` (`load_env.py`, `env_setup_template.py`, `publish_dataset.py`) are upstream, unmodified. `load_env.py` and the generated experiment template import any `KEY=VALUE` from discovered `.env` files and `~/.datadog/credentials` (shell variables always win), because generated experiments also need LLM provider keys. Review them before running, and never commit the `.env` files they read.
