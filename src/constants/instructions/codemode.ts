export const CODEMODE_HELP = `# Code Mode API Reference

In Code Mode (\`mj_execute_code\`), you do NOT have native MCP tool schemas. You must orchestrate the server using the \`mj.*\` API inside the sandbox.

## Sandbox Environment
- **Top-Level \`mj_execute_code\` Parameters:** Pass \`workspace_id\`, \`project_number\`, optional \`repo\` (alias: \`repository\`; only needed when overriding an unregistered \`git\`/\`github\` target — registered repos resolve automatically from \`workspace_id\` + \`project_number\`), \`session_id\` (active conversation UUID) — tags created entries and telemetry (inheriting into \`batchCreateEntries\`/\`teamBatchCreateEntries\` items with missing/blank \`session_id\`) without auto-filtering \`searchEntries\`/\`recordSearchFeedback\`/\`teamSearch\`/\`crossTeamSearch\`/\`checkEntryStaleness\`/\`recordAuditRun\`/\`getAuditTrust\`/\`listAuditRuns\` or overwriting \`session_id\` on \`updateEntry\`/\`teamUpdateEntry\` (and stripped from \`batchUpdateEntries\`/\`teamBatchUpdateEntries\` envelopes) unless passed explicitly in inner args — \`context\` (JSON object, array, or auto-parsed JSON string — e.g. \`{ content }\`, \`{ entry }\`, or \`JSON.stringify({ plan: [...] })\` for nested arrays to avoid MCP client null coercion), \`readonly\`, \`dry_run\`, \`auto_version\` (default \`true\`), \`max_result_size\`, and \`timeout\` alongside \`code\`.
- **Schema Introspection:** Call \`await mj.<group>.<method>.schema()\` (e.g. \`await mj.core.createEntry.schema()\`) at any time — including when \`readonly: true\` — to inspect parameter definitions before calling unfamiliar methods. Call \`mj.help()\` (\`{ groups, totalMethods, usage }\`) or \`mj.<group>.help()\` for namespace discovery.
- **Network:** Disabled. \`fetch()\` is blocked and returns a 403 \`VALIDATION_ERROR\` shim by default (or is \`undefined\` when \`--no-agent-healing\` / \`MCP_AGENT_HEALING=false\` is enabled). Node network modules are stripped.
- **Native Modules & Shims:** \`child_process\`, \`require()\`, \`import\`, and real disk I/O are blocked. A deterministic \`path\` shim and a read-only virtual \`fs\` (\`context.content\`) exist, while \`fs\` write calls throw \`VALIDATION_ERROR\`. Pass file contents or external markdown via \`context\` (accessible inside JS code as \`context\` or \`ctx\`). Keys inside \`context\` are not bare top-level globals — access \`context.<key>\` / \`ctx.<key>\` (or destructure \`const { content } = context\`).
- **Globals:** \`createEntry()\`, \`find()\`, \`recent()\`, \`searchEntries()\`, \`deleteEntry()\`, \`linkEntries()\`, \`unlinkEntries()\`, \`help()\` work without the \`mj.\` prefix.
- **Positional Arguments:** \`createEntry("note")\`, \`searchEntries("performance")\`, \`mj.backup.backupJournal("snapshot")\`.
- **Anchors & Team Discovery:** Attach canonical file/symbol anchors \`anchors: [{ anchor_path: "src/foo.ts", anchor_type: "file" }]\` on \`mj.core.createEntry\` / \`mj.team.teamCreateEntry\` / \`mj.team.teamBatchCreateEntries\` (plus \`auto_link\`), or replace \`anchors\` (triggering vector re-indexing) on \`mj.admin.updateEntry\` / \`mj.admin.batchUpdateEntries\` and \`mj.team.teamUpdateEntry\` / \`mj.team.teamBatchUpdateEntries\` (pass optional \`auto_index: false\` on single or per-item batch updates to skip vector re-indexing on tag/metadata-only edits). Omit \`share_with_team\` to keep routine entries in the Personal DB (pass \`share_with_team: true\` only when intentionally publishing team-shared entries). Discover valid team IDs via \`mj.team.teamGetRecent\` or \`mj.team.teamSearch\` instead of probing sequential IDs. (Parameter alias healing is summarized under \`Aliases:\` in the server instructions.)
- **Arrays & Methods:** Proxies seamlessly support native array properties/methods (e.g., \`.length\`, \`[0]\`, \`.map()\`, \`.filter()\`, \`.includes()\`, \`.slice()\`, \`.concat()\`, \`.sort()\`, \`.reverse()\`). Calling an unsupported method returns an actionable \`VALIDATION_ERROR\` rather than crashing.
- **Async/Await:** Do NOT access \`Promise\` objects synchronously. Always \`await\` async operations. Missing \`await\` statements will be intercepted and return an actionable \`VALIDATION_ERROR\`.
- **SQL Translation & Auto-Healing:** Code Mode executes JavaScript via the \`mj.*\` API. If raw SQL statements are passed against the \`memory_journal\` table (e.g., \`SELECT * FROM memory_journal LIMIT 10\`), the server translates them to \`mj.core.getRecentEntries({ limit: 10 })\` or \`mj.search.searchEntries({ query: "..." })\`. Prefer \`mj.*\` methods directly.
- **Direct SQLite & Prepared Statements:** Do NOT execute direct SQLite statements or driver preparations (e.g. \`const db = mj.getDatabase(); db.prepare(...)\`). Use high-level \`mj.*\` API calls instead: \`mj.admin.updateEntry({ entry_id: ..., content: ... })\` to update entries, and \`mj.core.createEntry({ ... })\` to insert entries. The sandbox automatically translates prepared statement updates and queries into safe \`mj.*\` method invocations.
- **Template Literals & Backticks:** When passing multi-line strings or markdown with embedded backticks (e.g. inline code blocks like \`\` \`.npmrc\` \`\`), avoid raw unescaped backticks inside a template literal. Either escape them (\`\` \\\` \`\`) or pass the string safely via the \`context\` parameter and access it as \`context.myContent\`.
- **Quotes & Escaping:** When passing strings with single quotes, double quotes, or backticks in Code Mode, avoid double-escaping backslashes (e.g. \`\\\\'\` or \`\\\\"\`), which prematurely terminates string literals in JavaScript. Pass complex content safely via \`context.content\`.
- **Payload Objects & Raw JSON:** When calling Code Mode, structured dictionary objects (via \`payload\`, \`entry\`, or as a raw JSON string in \`code\`) containing task summaries, notes, changes, status, or action directives (e.g., \`{ action: "create", task: "...", changes: [...], notes: "..." }\`) are automatically translated and synthesized into type-safe \`mj.core.createEntry(...)\` or \`mj.admin.updateEntry(...)\` calls.
- **Result Size Cap, RPC Bounds & Auto-Compaction:** By default, Code Mode enforces a 100KB result serialization boundary, a 32 concurrent in-flight RPC call limit, and a 5MB / depth-64 serialized RPC argument cap (\`serialized-byte-bounds.ts\`) to protect LLM context windows and host memory. For broad scans, pass \`compact: true\`, \`max_content_chars\` (\`50–50000\`), or \`max_content_bytes\` (\`50–150000\` UTF-8 bytes across the 4 search methods plus \`mj.core.getRecentEntries\`; \`getEntryById\` takes \`compact\`/\`max_content_chars\`) on \`mj.search.searchEntries\` / \`mj.search.searchByDateRange\` / \`mj.core.getRecentEntries\` / \`mj.core.getEntryById\` / \`mj.team.teamSearch\` / \`mj.search.crossTeamSearch\` first; for full multi-entry payloads, pass \`max_result_size: <bytes>\` (e.g. \`200 * 1024\` or \`500 * 1024\`, up to 50MB) in \`mj_execute_code\` parameters or context. When structured results exceed the limit, the sandbox automatically compacts oversized markdown content and long arrays so execution succeeds seamlessly.

## API Namespace Map

### \`mj.core\`
- \`createEntry(params)\`
- \`getEntryById(params)\`
- \`getRecentEntries(params)\`
- \`getEntryHistory(params)\`
- \`listTags(params)\`
- \`markAnchorsStale(params)\`
*(Diagnostic testing tools \`test_simple\`, \`test_error_handling\`, and \`trigger_progress\` are direct-MCP diagnostics omitted from routine Code Mode workflows.)*

### \`mj.search\`
- \`searchEntries(params)\`
- \`searchByDateRange(params)\`
- \`semanticSearch(params)\`
- \`getVectorIndexStats({})\` *(database-wide; takes no parameters; reports \`formatVersionStale\`, \`rebuildInProgress\`, \`rebuildProgress\`)*
- \`listDeletedEntries(params)\`
- \`crossTeamSearch(params)\`
- \`recordSearchFeedback(params)\` *(pass Personal DB \`entry_ids\` from \`hits.filter((e) => e.source !== 'team')\` + \`useful: boolean\` or \`reset: true\`, optional \`query_id\`)*

### \`mj.analytics\`
- \`getStatistics(params)\` (or \`getStats()\`)
- \`getCrossProjectInsights(params)\` (or \`getInsights()\`)

### \`mj.relationships\`
- \`linkEntries(params)\`
- \`unlinkEntries(params)\`
- \`visualizeRelationships(params)\` *(accepts \`format: 'mermaid' | 'edges' | 'both'\`; normalizes \`format: 'json'\` → \`'edges'\`)*

### \`mj.io\`
- \`exportEntries(params)\`
- \`exportMarkdown(params)\`
- \`importMarkdown(params)\`
- \`importExternal(params)\`

### \`mj.admin\`
- \`updateConfiguration(params)\` *(host MCP tool \`update_configuration\` only by default; stripped inside \`mj_execute_code\` unless \`--codemode-internal-full-access\` is set)*
- \`registerProject(params)\`
- \`updateProject(params)\`
- \`deleteProject(params)\`
- \`getProject(params)\`
- \`listProjects(params)\`
- \`updateEntry(params)\`
- \`deleteEntry(params)\`
- \`restoreEntry(params)\`
- \`rebuildVectorIndex(params)\` *(pass \`{ workspace_id: '*', background: true }\` on large corpora to avoid 30s Code Mode timeout)*
- \`addToVectorIndex(params)\`
- \`mergeTags(params)\`
- \`batchCreateEntries(params)\`
- \`batchUpdateEntries(params)\`
- \`batchDeleteEntries(params)\`
- \`runAutoPrune(params)\`
- \`optimizeDatabase(params)\`
- \`getConsolidationPlan(params)\`
- \`searchAuditLog(params)\`

### \`mj.github\`
- \`getGithubIssues(params)\`
- \`getGithubPrs(params)\`
- \`getGithubIssue(params)\`
- \`getGithubPr(params)\`
- \`getGithubContext(params)\`
- \`getKanbanBoard(params)\`
- \`moveKanbanItem(params)\`
- \`addKanbanItem(params)\`
- \`deleteKanbanItem(params)\`
- \`createGithubProject(params)\`
- \`createGithubIssueWithEntry(params)\`
- \`closeGithubIssueWithEntry(params)\`
- \`getGithubMilestones(params)\`
- \`getGithubMilestone(params)\`
- \`createGithubMilestone(params)\`
- \`updateGithubMilestone(params)\`
- \`deleteGithubMilestone(params)\`
- \`getRepoInsights(params)\`
- \`getCopilotReviews(params)\`

### \`mj.git\`
- \`getCommitHistory(params)\`
- \`searchCommits(params)\`
- \`getReleaseInfo(params)\`
- \`getUnreleasedCommits(params)\`
- \`analyzeCommitPatterns(params)\`
- \`checkEntryStaleness(params)\`
- \`recordAuditRun({ workspace_id, project_number, audit_kind, head_sha, pass_count, outcome, tier?, scope_paths?, open_counts?, fixed_counts?, entry_id?, model?, audited_at? })\` (\`outcome\` must be \`'converged'\` [\`3/3\` consecutive clean passes; DB min \`pass_count >= 2\`, \`0\` open (including low)] | \`'passed'\` [\`pass_count >= 1\`, \`0\` open (including low)] | \`'findings_open'\` [\`>= 1\` open] — never \`'clean'\` or \`'pass'\`; \`open_counts\`/\`fixed_counts\` use \`{ critical, high, moderate, low }\`, with \`medium\` accepted as alias for \`moderate\`)
- \`getAuditTrust({ workspace_id?, project_number?, paths? })\` (accepts only \`workspace_id\`, \`project_number\`, \`paths\` — never \`head_sha\`, \`audit_kind\`, \`include_runs\`, or \`include_history\`; Code Mode heals \`scope_paths\` → \`paths\` and strips no-op \`include_drifted_files: true\` / \`include_details: true\`; always evaluates live HEAD and returns \`drifted_files\` and \`by_audit_kind\` by default; use \`listAuditRuns\` for run history)
- \`listAuditRuns({ workspace_id?, project_number?, audit_kind?, tier?, outcome?, model?, head_sha?, since?, limit?, offset? })\`

### \`mj.backup\`
- \`backupJournal(params)\`
- \`listBackups(params)\`
- \`restoreBackup(params)\`
- \`cleanupBackups(params)\`

### \`mj.team\`
- \`teamCreateEntry(params)\`, \`teamGetEntryById(params)\` (or \`read()\`), \`teamGetRecent(params)\`, \`teamListTags(params)\`
- \`teamSearch(params)\`, \`teamSearchByDateRange(params)\`, \`teamSemanticSearch(params)\`
- \`teamUpdateEntry(params)\`, \`teamDeleteEntry(params)\`, \`teamRestoreEntry(params)\`, \`teamListDeletedEntries(params)\` (or \`trash()\`)
- \`teamMergeTags(params)\`, \`teamLinkEntries(params)\`, \`teamUnlinkEntries(params)\`, \`teamVisualizeRelationships(params)\`
- \`teamBatchCreateEntries(params)\`, \`teamBatchUpdateEntries(params)\`, \`teamBatchDeleteEntries(params)\`
- \`teamGetStatistics(params)\` (or \`stats()\`), \`teamGetCrossProjectInsights(params)\`, \`teamGetCollaborationMatrix(params)\`
- \`teamExportEntries(params)\` (or \`export()\`), \`teamExportMarkdown(params)\`, \`teamImportMarkdown(params)\` (or \`importMd()\`), \`teamImportExternal(params)\`
- \`teamBackup(params)\`, \`teamListBackups(params)\`
- \`teamGetVectorIndexStats(params)\`, \`teamRebuildVectorIndex(params)\`, \`teamAddToVectorIndex(params)\`
- \`teamAddMember(params)\`, \`teamRemoveMember(params)\`, \`teamUpdateMemberRole(params)\`, \`teamListMembers(params)\`, \`teamGetMember(params)\`
- \`teamAddAuthorAlias(params)\`, \`teamRemoveAuthorAlias(params)\`, \`teamListAuthorAliases(params)\`, \`teamResolveAuthor(params)\`, \`teamConsolidateAuthors(params)\`

**Rule:** When \`mj_execute_code\` is the only registered tool (e.g., Code Mode), all tool actions must be performed using the \`mj.*\` namespaces listed above inside the code sandbox. Do NOT attempt to call the original tool names as direct MCP operations. CLI commands are exempt from this and should be run in the terminal.`;
