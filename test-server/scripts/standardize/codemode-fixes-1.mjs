import { normalizeLatencyPercentileKeys } from './helpers.mjs';

export function applyCodemodeFixes1(file, fixedContent) {
  if (file === 'test-cm-github-part-2b.md') {
    const cm4ProjectSection = [
      '### 25.4b Project v2 Creation (`createGithubProject`) & Manual UI Cleanup Reminder',
      '',
      '```javascript',
      '// 1. Strict boundaries & validation errors:',
      'const blankErr = await mj.github.createGithubProject({ title: "   " })',
      'const badTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 0 })',
      'const missingTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 99999 })',
      '',
      '// 2. Live creation with template cloning + param aliases:',
      'const created = await mj.github.createGithubProject({',
      '  title: "[TEST] CM4 Board",',
      '  template_project_number: 5,',
      '  description: "Disposable Code Mode test board",',
      '  public: false,',
      '})',
      '// Verify method & param aliases (name, short_description, template_project, template, link_repo: false):',
      'const aliasCreated = await mj.github.createProject({',
      '  name: "[TEST] CM4 Alias Board",',
      '  short_description: "Disposable alias test board",',
      '  template_project: 5,',
      '  link_repo: false,',
      '})',
      '',
      'return {',
      '  blankErrCode: blankErr.code,',
      '  badTplCode: badTplErr.code,',
      '  missingTplCode: missingTplErr.code,',
      '  createdProject: created.success ? { number: created.projectNumber, title: created.title, url: created.url, copiedFrom: created.copiedFromProjectNumber, statusCount: created.statusOptions?.length ?? 0, hasNextStep: !!created.nextStep } : created,',
      '  aliasProject: aliasCreated.success ? { number: aliasCreated.projectNumber, title: aliasCreated.title, url: aliasCreated.url, linkedToRepo: aliasCreated.linkedToRepo } : aliasCreated,',
      '}',
      '```',
      '',
      '> [!IMPORTANT]',
      '> **GitHub UI Cleanup Reminder:** Record the `title`, `#projectNumber`, and `url` of EVERY disposable test project created by `createGithubProject` / `createProject` (e.g., `[TEST] CM4 Board`, `[TEST] CM4 Alias Board`) and **explicitly remind the user in your final summary to delete those test project(s) in the GitHub UI** (do NOT rely on `gh project delete` or leave them unreported).',
      '',
      '### 25.5 Repo Insights & Copilot Reviews',
    ].join('\n');
    if (/### 25\.4b[\s\S]*?(?=### 25\.5 Repo Insights & Copilot Reviews)/.test(fixedContent)) {
      fixedContent = fixedContent.replace(
        /### 25\.4b[\s\S]*?(?=### 25\.5 Repo Insights & Copilot Reviews)/,
        cm4ProjectSection.replace(/### 25\.5 Repo Insights & Copilot Reviews$/, '')
      );
    } else {
      fixedContent = fixedContent.replace(/### 25\.5 Repo Insights & Copilot Reviews/, cm4ProjectSection);
    }
    fixedContent = fixedContent.replace(
      /(Run after all Phase 25 tests\. Check for any unclosed test issues or milestones\.)/,
      'Run after all Phase 25 tests. Check for any unclosed test issues or milestones, and collect any disposable GitHub test projects (`title`, `#projectNumber`, `url`) for the final GitHub UI deletion reminder.'
    );
    if (!fixedContent.includes('Disposable test projects recorded for GitHub UI deletion')) {
      fixedContent = fixedContent.replace(
        /- All test artifacts cleaned up/,
        '- `createGithubProject` passes live creation, template cloning (`template_project_number: 5`), method/param aliases, and boundary error checks\n- Disposable test projects recorded for GitHub UI deletion (`title`, `#projectNumber`, `url`) and surfaced to the user in the final summary\n- All other test artifacts cleaned up'
      );
    }
    fixedContent = fixedContent.replace(
      '  allSections: !!all,',
      "  allSections: all.success !== false && typeof all.stars === 'number',"
    );
    fixedContent = fixedContent.replace(
      'query: "CM4 Test: Code Mode Issue", mode: "fts", is_personal: true, include_team: false, limit: 10',
      'query: "CM4 Test: Code Mode Issue", mode: "fts", include_team: false, limit: 10'
    );
  }
  if (file === 'test-cm-kanban-lifecycle.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Phase 25.1 — Automates the testing of `mj.github` Kanban integrations (`addKanbanItem`, `moveKanbanItem`, `deleteKanbanItem`, `getKanbanBoard`, plus `createGithubProject` live creation, template cloning, aliases, and boundary checks) natively via sandbox.'
    );
    const cm6ProjectSection = [
      '### 25.1.2 `createGithubProject` Live Creation, Aliases & Boundary Check',
      '',
      '```javascript',
      'const emptyRes = await mj.github.createGithubProject({})',
      'const badTpl = await mj.github.createGithubProject({ title: "CM6 Board", template_project_number: -1 })',
      'const created = await mj.github.createGithubProject({',
      '  title: "[TEST] CM6 Board",',
      '  template_project_number: 5,',
      '  description: "Disposable Kanban lifecycle board",',
      '  public: false,',
      '})',
      'const aliasCheck = await mj.github.createKanbanBoard({',
      '  name: "[TEST] CM6 Alias Board",',
      '  template: 5,',
      '  link_repo: false,',
      '})',
      'return {',
      '  emptyCode: emptyRes.code,',
      '  badTplCode: badTpl.code,',
      '  created: created.success ? { projectId: created.projectId, projectNumber: created.projectNumber, title: created.title, url: created.url, copiedFromProjectNumber: created.copiedFromProjectNumber, statusFieldId: created.statusFieldId, statusOptions: created.statusOptions } : created,',
      '  aliasCheck: aliasCheck.success ? { projectNumber: aliasCheck.projectNumber, title: aliasCheck.title, url: aliasCheck.url, linkedToRepo: aliasCheck.linkedToRepo } : aliasCheck,',
      '}',
      '```',
      '',
      '> [!IMPORTANT]',
      '> **GitHub UI Cleanup Reminder:** Record the `title`, `#projectNumber`, and `url` of EVERY disposable test project created by `createGithubProject` / `createKanbanBoard` and **explicitly remind the user in your final summary to delete those test project(s) in the GitHub UI**.',
      '',
      '## Success Criteria',
    ].join('\n');
    if (/### 25\.1\.2[\s\S]*?(?=## Success Criteria)/.test(fixedContent)) {
      fixedContent = fixedContent.replace(
        /### 25\.1\.2[\s\S]*?(?=## Success Criteria)/,
        cm6ProjectSection.replace(/## Success Criteria$/, '')
      );
    } else {
      fixedContent = fixedContent.replace(/## Success Criteria/, cm6ProjectSection);
    }
    if (!fixedContent.includes('`createGithubProject` passes live creation')) {
      fixedContent = fixedContent.replace(
        /- The issue is safely restored back to default standalone status with no remnant project linkage\./,
        '- The issue is safely restored back to default standalone status with no remnant project linkage.\n- `createGithubProject` passes live creation, template cloning, alias, and boundary checks, and any created disposable test project(s) (`title`, `#projectNumber`, `url`) are surfaced to the user for deletion in the GitHub UI.'
      );
    }
  }

  const PROJECT_5_KEEP_CODEMODE = new Set([
    'test-cm-github-part-1.md',
    'test-cm-github-part-2b.md',
    'test-cm-kanban-lifecycle.md',
    'test-cm-payload-optimization-part-1.md',
  ]);
  if (!PROJECT_5_KEEP_CODEMODE.has(file)) {
    fixedContent = fixedContent.replace(/project #5/gi, 'workspace test-ws');
  }

  if (file === 'test-cm-github-part-1.md') {
    fixedContent = fixedContent.replace(
      /const issueNum = issues\.issues\?\.\[0\]\?\.number\r?\n/,
      'const issueNum = issues.issues?.[0]?.number ?? closedIssues.issues?.[0]?.number\n'
    );
    fixedContent = fixedContent.replace(
      / {2}issueMilestoneField: typeof issues\.issues\?\.\[0\]\?\.milestone,/,
      '  issueMilestoneField: typeof (issues.issues?.[0] ?? closedIssues.issues?.[0])?.milestone,'
    );
    fixedContent = fixedContent.replace(
      /\| Nonexistent Kanban[ \t]*\| `return await mj\.github\.getKanbanBoard\(\{ project_number: 99999 \}\);`[ \t]*\| Structured error with project not found[ \t]*\|/,
      '| Nonexistent Kanban    | `return await mj.github.getKanbanBoard({ project_number: 99999 });`        | Structured `VALIDATION_ERROR` (`uses project_number 5, not 99999`) under pinned `memory-journal-mcp` scope, or `RESOURCE_NOT_FOUND` (`Project #99999 not found...`) under `workspace_id: "*", readonly: true` with `owner: "neverinfamous"` |'
    );
  }

  if (file === 'test-cm-error-matrix-part-3.md') {
    fixedContent = fixedContent
      .replace(
        '# Re-Test memory-journal-mcp — Code Mode: Error Matrix & Zod Sweeps (Part 2)',
        '# Re-Test memory-journal-mcp — Code Mode: Error Matrix & Zod Sweeps (Part 3)'
      )
      .replace(
        /mj\.github\.getKanbanBoard\(\{\s*workspace_id:\s*99999\s*\}\)/g,
        'mj.github.getKanbanBoard({ project_number: 99999 })'
      );
  }
  if (file === 'test-cm-hallucination-smoothing-part-1.md') {
    fixedContent = fixedContent
      .replace(
        /mj\.team\.teamSearch\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}sort: 'priority'/g,
        "mj.team.teamSearch({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  sort: 'priority'"
      )
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", text: 'Alias entry' \}\)/g,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, text: \'Alias entry\' })'
      )
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'Confidence alias', confidence: 0\.9 \}\)/g,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'Confidence alias\', confidence: 0.9 })'
      )
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'History test' \}\)/g,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'History test\' })'
      )
      .replace(
        /const c2 = await mj\.admin\.config\(\{ briefing_entries: 4 \}\)/g,
        'const c2 = await mj.admin.config({ briefing_entries: 10 })'
      );
    const fullAccessNote = '> [!NOTE]\n> `mj.admin.config(...)` aliases to `update_configuration`, which requires `--codemode-internal-full-access` inside `mj_execute_code`: expect `success === true` when enabled, and structured `PERMISSION_DENIED` referencing `update_configuration` when disabled.';
    const configAliasLine = "  configAlias: (c1.success === true && c2.success === true) || (c1.code === 'PERMISSION_DENIED' && c2.code === 'PERMISSION_DENIED' && c1.error?.includes('update_configuration') === true && c2.error?.includes('update_configuration') === true),";
    if (!fixedContent.includes('--codemode-internal-full-access')) {
      fixedContent = fixedContent.replace(
        '### 31.2 Method Aliases & read_query Wrapper\n\n```javascript',
        `### 31.2 Method Aliases & read_query Wrapper\n\n${fullAccessNote}\n\n\`\`\`javascript`
      );
    } else {
      fixedContent = fixedContent.replace(
        /> \[!NOTE\]\n> `mj\.admin\.config\(\.\.\.\)` aliases to `update_configuration`[^\n]*/,
        fullAccessNote
      );
    }
    fixedContent = fixedContent.replace(/ {2}configAlias:[^\n]+/, configAliasLine);
  }
  if (file === 'test-cm-hallucination-smoothing-part-2.md') {
    fixedContent = fixedContent.replace(
      /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'x' \}\)/g,
      'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'x\' })'
    );
    fixedContent = fixedContent.replace(
      /await mj\.admin\.deleteEntry\(\{\s*id:\s*createResult\.id,\s*permanent:\s*true\s*\}\)/g,
      'await mj.admin.deleteEntry({ entry_id: createResult.id, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      / {2}\/\/ 4\. readResource URI handler\r?\n {2}let uriError = false\r?\n {2}try \{\r?\n {4}await readResource\('memory:\/\/recent'\)\r?\n {2}\} catch \(e\) \{\r?\n {4}uriError = e\.message\.includes\('mj\.core\.getRecentEntries'\)\r?\n {2}\}/,
      "  // 4. readResource URI handler (known top-level URI delegates; mj.core.readResource & unmapped URIs return structured guidance errors)\n  const delegatedResource = await readResource('memory://recent')\n  const coreResource = await mj.core.readResource('memory://recent')\n  const unmappedResource = await readResource('memory://significant')\n  const uriError =\n    delegatedResource.success === true &&\n    Array.isArray(delegatedResource.entries) &&\n    coreResource.success === false &&\n    coreResource.error.includes('mj.core.getRecentEntries') &&\n    unmappedResource.success === false &&\n    unmappedResource.error.includes('mj.search.searchEntries')"
    );
    fixedContent = fixedContent.replace(
      / {4}arrayProxiesHardened = typeof len === 'number' && Array\.isArray\(mapRes\) && Array\.isArray\(filRes\)/,
      '    arrayProxiesHardened = typeof len === \'number\' && len > 0 && item != null && idx === 0 && inc === true && Array.isArray(mapRes) && Array.isArray(filRes)'
    );
    fixedContent = fixedContent.replace(
      /\| `uriErrorHandled`[ \t]*\| `true` \(intercepted URI read\)[ \t]*\|/,
      '| `uriErrorHandled`      | `true` (delegated known URI & structured guidance error on `mj.core.readResource` / unmapped URI) |'
    );
    fixedContent = fixedContent.replace(
      /`mode` → `instruction_level`/g,
      '`confidence` → `trust_score`'
    );
    fixedContent = fixedContent.replace(
      /^- `readResource\("memory:\/\/\.\.\."\)` throws a structured guidance error pointing to tools$/m,
      '- `readResource("memory://...")` delegates known top-level URIs and returns a structured guidance error pointing to tools for `mj.core.readResource` / unmapped URIs'
    );
  }
  if (file === 'test-cm-sandbox-basics-part-1.md') {
    fixedContent = fixedContent.replace(
      /\| Fetch unavailable \| `return typeof fetch;`[ \t]*\| `\{ success: true, result: "undefined" \}`[ \t]*\|/,
      '| Fetch blocked (403) | `return await fetch("http://localhost:3000/metrics");` | `{ success: true, result: { success: false, code: "VALIDATION_ERROR", ok: false, status: 403, ... } }` |'
    );
  }
  if (file === 'test-cm-sandbox-basics-part-2.md') {
    fixedContent = fixedContent.replace(
      /- `fetch` is explicitly `undefined` \(Code Mode cannot scrape `\/metrics` directly\)/,
      '- `fetch()` is blocked with a 403 `VALIDATION_ERROR` response object (Code Mode cannot scrape `/metrics` directly)'
    );
    fixedContent = normalizeLatencyPercentileKeys(fixedContent);
    fixedContent = fixedContent.replace(
      /^- Verified index schema via `_executeRawQueryUnsafe` check returning all three new composite and partial indexes\r?\n/gm,
      ''
    );
    fixedContent = fixedContent.replace(
      '| Graceful empty          | Read `memory://metrics/latency` on a fresh server with no prior tool calls                                                                    | Returns `note: No latency data recorded yet.` (graceful empty state)                                                                         |',
      '| Graceful empty          | Read `memory://metrics/latency` on a fresh server with no prior tool calls *(fresh-server / unit-test only — N/A on a warm shared MCP server)* | Returns `note: No latency data recorded yet.` (graceful empty state)                                                                         |'
    );
    fixedContent = fixedContent.replace(
      '| Resources empty         | Read `memory://metrics/resources` on a fresh server with no prior reads | Returns `note: No resource reads recorded yet.` (graceful empty state) |',
      '| Resources empty         | Read `memory://metrics/resources` on a fresh server with no prior reads *(fresh-server / unit-test only — N/A on a warm shared MCP server)* | Returns `note: No resource reads recorded yet.` (graceful empty state) |'
    );
  }
  if (file === 'test-cm-security.md') {
    fixedContent = fixedContent.replace(
      /\| Empty code[ \t]*\| `code: ""`[ \t]*\| `\{ success: false, error: "\.\.\." \}` — pre-execution validation \|/,
      '| Empty code      | `code: ""`                          | `{ success: true, result: { status: "active", ... }, _healing_note: "..." }` (auto-healed status; `VALIDATION_ERROR` when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| Whitespace only \| `code: " {3}"` \(if treated as empty\) \| Structured error or executes with `undefined` result[ \t]*\|/,
      '| Whitespace only | `code: "   "` (if treated as empty) | `{ success: true, result: { status: "active", ... }, _healing_note: "..." }` (auto-healed status; `VALIDATION_ERROR` when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| process is undefined[ \t]*\| `return typeof process;`[ \t]*\| `result: "undefined"` \|/,
      '| process is neutralized  | `return typeof process;`    | `result: "object"` (frozen neutralization shim `{ exit, env: {} }`; direct `process.*` in code is blocked pre-sandbox) |'
    );
    fixedContent = fixedContent.replace(
      /\| setTimeout is undefined \| `return typeof setTimeout;` \| `result: "undefined"` \|/,
      '| setTimeout available    | `return typeof setTimeout;` | `result: "function"` (bounded safe timer capped at 30s; `setInterval`/`setImmediate` are `undefined`) |'
    );
    fixedContent = fixedContent.replace(
      /\| globalThis is undefined \| `return typeof globalThis;` \| `result: "undefined"` \|/,
      '| globalThis is mj shim   | `return typeof globalThis;` | `result: "object"` (aliased to frozen `mj` shim proxy, not host `globalThis`; direct `globalThis.*` in code is blocked pre-sandbox) |'
    );
    fixedContent = fixedContent.replace(
      /^- Empty code returns structured error \(not raw MCP error\)$/m,
      '- Empty/whitespace code gracefully auto-heals to active sandbox status (or structured `VALIDATION_ERROR` when healing is disabled)'
    );
    fixedContent = fixedContent.replace(
      /^- Nulled globals confirmed: `process`, `require`, `setTimeout`, `globalThis` are all `undefined`$/m,
      '- Sandbox globals verified: `require` is `undefined`, `process` is neutralized (`{ exit, env: {} }`), `setTimeout` is bounded safe timer (`function`), and `globalThis` is aliased to frozen `mj` shim (`object`)'
    );
  }
  if (file === 'test-cm-crud-part-1a.md') {
    fixedContent = fixedContent.replace(
      /const entry = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'CM3 full-params test entry',/,
      'const entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'CM3 full-params test entry\','
    );
    fixedContent = fixedContent.replace(
      /\| `projectNumber`\s*\|\s*`5`\s*\|/,
      '| `projectNumber`  | `999`              |'
    );
    fixedContent = fixedContent.replace(
      /const entry = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'CM3 shared entry for team verification',/,
      'const entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'CM3 shared entry for team verification\','
    );
    fixedContent = fixedContent.replace(
      /const entryA = await mj\.core\.createEntry\(\{\r?\n {2}content: 'CM3 workspace-a entry',\r?\n {2}workspace_id: 'ws-a'\r?\n\}\)/,
      'const entryA = await mj.core.createEntry({\n  content: \'CM3 workspace-a entry\',\n  workspace_id: \'ws-a\',\n  project_number: 999\n})'
    );
    fixedContent = fixedContent.replace(
      /\| Invalid type\s*\| `return await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "test", entry_type: "invalid" \}\);`\s*\|\s*`\{ success: false, error: "\.\.\." \}` listing valid types\s*\|/,
      '| Invalid type         | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid" });`        | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| Invalid significance\s*\| `return await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "test", significance_type: "invalid" \}\);`\s*\|\s*`\{ success: false, error: "\.\.\." \}` listing valid types\s*\|/,
      '| Invalid significance | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "test", significance_type: "invalid" });` | `{ success: true, entry: { significanceType: null, tags: ["significance:invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| Empty content\s*\| `return await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "" \}\);`\s*\|\s*`\{ success: false, error: "\.\.\." \}` min length error\s*\|/,
      '| Empty content        | `return await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "" });`                                   | `{ success: false, error: "..." }` min length error (`VALIDATION_ERROR`) |'
    );
  }
  if (file === 'test-cm-crud-part-2a.md') {
    fixedContent = fixedContent.replace(
      /\| Invalid type\s*\| `return await mj\.admin\.updateEntry\(\{ entry_id: 1, entry_type: "invalid" \}\);`\s*\|\s*`\{ success: false, error: "\.\.\." \}`\s*\|/,
      '| Invalid type | `return await mj.admin.updateEntry({ entry_id: 1, entry_type: "invalid" });` | `{ success: true, entry: { entryType: "other", ... } }` (auto-healed under default `agentHealing` without overwriting existing tags; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
  }
  if (file === 'test-cm-team-crud-part-2.md') {
    fixedContent = fixedContent.replace(
      /\| Invalid type\s*\| `return await mj\.team\.teamCreateEntry\(\{ workspace_id: "test-ws", content: "test", entry_type: "invalid" \}\);`\s*\|\s*`\{ success: false, error: "\.\.\." \}`\s*\|/,
      '| Invalid type       | `return await mj.team.teamCreateEntry({ workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid" });`           | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /^- Invalid `type` on team create returns structured error$/m,
      '- Invalid `entry_type` on team create auto-heals to `entryType: "other"` with tag `["invalid"]` under default `agentHealing` (returns `VALIDATION_ERROR` when `--no-agent-healing` is set)'
    );
  }
  if (file === 'test-cm-crud-advanced-part-1a.md') {
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws",\s+content: 'CM3 personal toggle test' \}\)/,
      'const created = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'CM3 personal toggle test\' })'
    );
    fixedContent = fixedContent.replace(
      /\| issueUrl auto-populated \| `const ctx = await mj\.github\.getGithubContext\(\{\}\); const r = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "CM3 issue link", issue_number: 1 \}\); return \{ success: r\.success, issueUrl: r\.entry\?\.issueUrl \};` \| `success: true`, `issueUrl` contains github URL or is auto-populated \|/,
      '| issueUrl auto-populated | `const ctx = await mj.github.getGithubContext({ repo: "memory-journal-mcp" }); const r = await mj.core.createEntry({ workspace_id: "memory-journal-mcp", project_number: 5, content: "CM3 issue link", issue_number: 1 }); return { success: r.success, issueUrl: r.entry?.issueUrl };` | `success: true`, `issueUrl` contains github URL or is auto-populated (uses registered repo `memory-journal-mcp` / `project_number: 5`, since unregistered `test-ws` deliberately blocks CWD GitHub URL auto-population) |'
    );
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws",\s+content: 'CM3 history test v1' \}\)/,
      'const created = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'CM3 history test v1\' })'
    );
  }
  return fixedContent;
}
