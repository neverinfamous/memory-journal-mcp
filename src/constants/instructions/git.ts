export const GIT_HELP = `# Git History Mining

- **Commit Discovery**: Use \`get_commit_history\` to fetch sequential commit logs (or \`get_commit_history({ uncommitted: true, path? })\` for structured working-tree status/diffstat without raw \`git status\`) and \`search_commits({ query })\` to search commit **messages** by regular expression (does not filter by author). Pass \`summary: true\` to skip per-file diffstat computation on large batches.
- **Release Tracking**: Use \`get_release_info({ ref })\` to summarize the 10 commits at \`ref\` and \`get_unreleased_commits({ maxCount?, summary? })\` (\`default: 100\`, \`max: 5000\`) to list commits since the latest SemVer tag.
- **Repository Scope**: Pass \`repo\` (or \`workspace_id\`/\`project_number\`) when the server CWD is outside a registered git repository; blank/whitespace targets, queries, and filters reject with \`VALIDATION_ERROR\`.
- **Commit Analytics**: Use \`analyze_commit_patterns({ maxCount })\` (or \`max_count\`, default \`50\`) for author and entry-type breakdowns across recent commits.
- **Anchor Staleness Checks**: \`check_entry_staleness({ entry_id?, workspace_id?, project_number?, limit?, session_id?, include_invalidated? })\` verifies \`entry_anchors\` against current git history (ignores non-semantic \`docs\`/\`style\`/\`chore(docs|badges)\` commits and reverts \`stale\` anchors back to \`valid\` when no semantic commits remain; mutates staleness status; requires a registered \`projectRegistry\` entry \`path\` matching the target workspace — prefer \`workspace_id\`, as matching/unset \`repo\`/\`repo_name\` heals into \`workspace_id\` under default \`agentHealing\`, while conflicting \`repo\`, \`agentHealing: false\`, and \`cwd\` reject with \`VALIDATION_ERROR\`; blank/whitespace \`workspace_id\`/\`session_id\` and conflicting camelCase/snake_case aliases reject with \`VALIDATION_ERROR\`; \`limit\` bounds recent-entry scans \`1–50\`, capped at \`20\` single-workspace / \`8\` multi-workspace; \`include_invalidated\` defaults to \`false\`, and passing \`include_invalidated: true\` re-evaluates previously invalidated anchors and heals restored or companion-wiki files back to \`valid\` or \`stale\` if modified; optional \`session_id\` filters recent entries only when passed explicitly and is not auto-inherited from top-level \`mj_execute_code\` \`session_id\`; falls back to a non-symlink sibling \`<repo>.wiki\` repo when an anchor path is absent from the main repo).
- **Live Repo Map**: Read \`memory://repo-map/{+repo}\` (or \`memory://repo-map\`, alias \`memory://journal/repo-map\`; optional \`?path=<dir>&depth=1-4&max_entries=1-250&include_git=true|false&include_anchors=true|false\`) for a read-only file tree enriched with directory file counts, single-pass cached git recency, live SQLite \`entry_anchors\`, curated/header labels, and \`code-map.md\` discovery (also available offline via \`memory-journal-mcp admin repo-map\`).
- **Code Mode**: These tools are exposed under the \`mj.git.*\` namespace (e.g., \`mj.git.getCommitHistory()\`).

## Available Tools

- **History**: \`get_commit_history\`, \`search_commits\`
- **Releases**: \`get_release_info\`, \`get_unreleased_commits\`
- **Analytics**: \`analyze_commit_patterns\`, \`check_entry_staleness\`

`;
