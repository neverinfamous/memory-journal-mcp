import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const toolMapPath = path.join(__dirname, 'tool-map.json');
const toolMapData = JSON.parse(fs.readFileSync(toolMapPath, 'utf8'));
const reverseMap = {};
const isCheckMode = process.argv.includes('--check');
const driftedFiles = [];
const missingHeaderFiles = [];

const templatePath = path.join(__dirname, 'prompt-template.md');
const PREREQUISITES_BLOCK_RE = /\*\*Prerequisites:\*\*[\s\S]*?(?=\r?\n---)/;

function injectPromptBoilerplate(text, filePath, toolExecutionInstruction) {
  if (!fs.existsSync(templatePath)) return text;
  if (!PREREQUISITES_BLOCK_RE.test(text)) {
    const rel = path.relative(path.join(__dirname, '..'), filePath);
    missingHeaderFiles.push(rel);
    driftedFiles.push(`${rel} (missing **Prerequisites:** ... --- header)`);
    return text;
  }
  const templateContent = fs
    .readFileSync(templatePath, 'utf8')
    .replace('{{TOOL_EXECUTION_INSTRUCTION}}', toolExecutionInstruction);
  return text
    .replace(PREREQUISITES_BLOCK_RE, templateContent.trim())
    .replace(/\r?\n- Agent reports (?:the )?Total Token Estimate[^\r\n]*/g, '');
}

function writeIfChanged(filePath, oldContent, newContent) {
  if (oldContent === newContent) return false;
  if (isCheckMode) {
    driftedFiles.push(path.relative(path.join(__dirname, '..'), filePath));
    return false;
  }
  fs.writeFileSync(filePath, newContent);
  return true;
}

const hallucinationFixes = {
  'github_create_issue': 'create_github_issue_with_entry',
  'github_close_issue': 'close_github_issue_with_entry',
  'repo_insights': 'get_repo_insights',
  'copilot_reviews': 'get_copilot_reviews',
  'add_author_alias': 'team_add_author_alias',
  'remove_author_alias': 'team_remove_author_alias',
  'list_author_aliases': 'team_list_author_aliases',
  'resolve_author': 'team_resolve_author',
  'consolidate_authors': 'team_consolidate_authors'
};

function fixHallucinations(text) {
  let fixed = text;
  for (const [bad, good] of Object.entries(hallucinationFixes)) {
    // We use a regex with negative lookbehind/lookahead to avoid matching substring parts,
    // but \\b works for these tool names since they are composed of word chars.
    fixed = fixed.replace(new RegExp('\\b' + bad + '\\b', 'g'), good);
  }
  return fixed;
}

function normalizeLatencyPercentileKeys(text) {
  return text
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`, `minMs`, `maxMs`/g, '`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`')
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`/g, '`p50_ms`, `p95_ms`, `p99_ms`');
}

function fixFormatting(text) {
  let fixed = text;
  // Fix bad regex replace resulting in > workspace_id: "test-ws", > content:
  fixed = fixed.replace(/> workspace_id: "test-ws", >\s*content:/g, '>   workspace_id: "test-ws",\n>   content:');
  
  // Clean up duplicate workspace_id caused by replacing project_number: 5 in an object that already has workspace_id
  fixed = fixed.replace(/workspace_id:\s*"test-ws",([^}]+?),\s*workspace_id:\s*"test-ws"/g, 'workspace_id: "test-ws",$1');
  
  // Clean up edge cases where it appears twice back-to-back
  fixed = fixed.replace(/workspace_id:\s*"test-ws",\s*workspace_id:\s*"test-ws"/g, 'workspace_id: "test-ws"');
  
  // Fix backslash paths and rewrite legacy .agents/scripts/commit.ts calls to scripts/commit.ts
  fixed = fixed.replace(/`bun \.\\\\\.agents\\\\scripts\\\\commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');
  fixed = fixed.replace(/`bun \.\\.agents\\scripts\\commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');
  fixed = fixed.replace(/`bun \.\/\.agents\/scripts\/commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');

  // Strip control characters (excluding newline/carriage return/tab) that corrupted files
  fixed = fixed.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]+/g, '');

  // Fix specific typos caused by previous corruption (idempotent)
  fixed = fixed.replace(/\b(?:f+)?uzzy_match\b/g, 'fuzzy_match');
  fixed = fixed.replace(/\b(?:e+)?xact_match\b/g, 'exact_match');
  fixed = fixed.replace(/\b(?:e+)?ntry_type\b/g, 'entry_type');
  fixed = fixed.replace(/\b(?:e+)?nd_date\b/g, 'end_date');
  fixed = fixed.replace(/\(\s*(?:e+)?ntry_id\)/g, '(entry_id)');
  fixed = fixed.replace(/\butoContext\b/g, 'autoContext');

  // Use the repo typecheck script (pnpm-only policy) and explicit staging instead of `npx tsc` / `--add .`
  fixed = fixed.replace(/\bnpx tsc --noEmit\b/g, 'pnpm run typecheck');
  fixed = fixed.replace(/--journal --add \.` utility\./g, '--journal --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`).');
  
  return fixed;
}

// Build reverse map: file -> tools
for (const [tool, files] of Object.entries(toolMapData.toolMap)) {
  if (tool === 'mj_execute_code') {
    if (!reverseMap['test-usability-codemode.md']) {
      reverseMap['test-usability-codemode.md'] = [];
    }
    if (!reverseMap['test-usability-codemode.md'].includes('mj_execute_code')) {
      reverseMap['test-usability-codemode.md'].push('mj_execute_code');
    }
    continue;
  }
  for (const file of files) {
    if (!reverseMap[file]) {
      reverseMap[file] = [];
    }
    reverseMap[file].push(tool);
  }
}

const usabilityDir = path.join(__dirname, '..', 'usability');

const files = fs.readdirSync(usabilityDir).filter(f => f.endsWith('.md') && f.startsWith('test-'));

let updated = 0;

for (const file of files) {
  const filePath = path.join(usabilityDir, file);
  let content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  
  let targetPrefix = 'Use the `mj_execute_code` tool to interact with the following tools in this test pass:';
  let idx = lines.findIndex(l => l.includes(targetPrefix));
  if (idx === -1) {
    targetPrefix = 'Use the following tools in this test pass:';
    idx = lines.findIndex(l => l.includes(targetPrefix));
  }
  if (idx === -1) {
    targetPrefix = 'Use direct tool calls to interact with tools that accept workspace contextualization (e.g., `search_entries`, `get_recent_entries`, `get_statistics`) in this test pass.';
    idx = lines.findIndex(l => l.includes(targetPrefix));
  }
  if (idx === -1) {
    targetPrefix = 'Use direct tool calls to interact with tools that accept workspace contextualization in this test pass:';
    idx = lines.findIndex(l => l.includes(targetPrefix));
  }
  
  if (idx !== -1) {
    // Fix logic flaw: usability tests should test tools directly, not via Code Mode
    if (lines[idx].includes('`mj_execute_code`')) {
      lines[idx] = 'Use the following tools in this test pass:';
    }
    if (lines[idx].includes('workspace contextualization')) {
      lines[idx] = 'Use direct tool calls to interact with tools that accept workspace contextualization in this test pass:';
    }
    
    const assignedTools = reverseMap[file] || [];
    // Format the tools line as backticked, comma-separated list
    const toolsLine = assignedTools.map(t => `\`${t}\``).join(', ');
    
    // Clean up empty lines and old tools lines
    while (idx + 1 < lines.length && (lines[idx + 1].trim() === '' || lines[idx + 1].startsWith('`') || lines[idx + 1].includes('`'))) {
        lines.splice(idx + 1, 1);
    }
    
    // Insert an empty line, the tools line, and another empty line
    if (toolsLine) {
        lines.splice(idx + 1, 0, '', toolsLine, '');
    } else {
        lines.splice(idx + 1, 0, '');
    }
  }
  
  let updatedContent = lines.join('\n');
  
  // Fix logic flaw: replace "using Code Mode (`mj_execute_code`)" on direct usability files only
  if (file !== 'test-usability-codemode.md') {
    updatedContent = updatedContent.replace(/using Code Mode \(`mj_execute_code`\)/g, 'using direct tool calls');
  }
  
  // Fix logic flaw: edit generator script instead of markdown file directly
  updatedContent = updatedContent.replace(/edit this markdown file directly/g, 'edit the generator scripts directly');
  
  
  // Fix logic flaw: remove any lingering '(including `mj_execute_code`)' since usability tests don't use Code Mode
  updatedContent = updatedContent.replace(/\(including `mj_execute_code`\)/g, '');
  
  // Fix hallucinated parameter drift in mutation tests
  updatedContent = updatedContent.replace(/ or `permanent: true`/g, '');
  
  // Fix legacy healing references to the maintainer skill
  updatedContent = updatedContent.replace(
    /(?:the\s+`\/heal-mcp-server`\s+skill|skills\/mj-mcp-heal\/SKILL\.md|\/mcp:memory-journal-mcp:mcp-heal prompt|`?\.agents\/workflows\/heal-mcp-server\.md`?\s*\(`?\/heal-mcp-server`?\))/g,
    'the `/mcp-audit` anti-hallucination guide (`references/anti-hallucination-healing.md`)'
  );
  
  // Fix logic flaw: remove parameter drift hallucination (use_test_db)
  updatedContent = updatedContent.replace(/\n>\s*\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
  updatedContent = updatedContent.replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '');
  
  updatedContent = updatedContent.replace(/project #5/gi, 'workspace test-ws');
  
  // Fix logic flaw: replace local verification block with the master boilerplate from prompt-template.md
  const templatePath = path.join(__dirname, 'prompt-template.md');
  if (fs.existsSync(templatePath)) {
    let templateContent = fs.readFileSync(templatePath, 'utf8');
    // Usability tests are standard testing tools directly
    templateContent = templateContent.replace('{{TOOL_EXECUTION_INSTRUCTION}}', '**Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests.');
    const localVerifMatch = templateContent.match(/3\. \*\*Local Verification\*\*[\s\S]*?(?=\n5\.|$)/);
    if (localVerifMatch) {
       let verifText = localVerifMatch[0];
       // Rename 3. and 4. to 1. and 2. 
       verifText = verifText.replace(/^3\./, '1.').replace(/\n4\./, '\n2.');
       // Update commit args for usability (keep explicit `--add <path>` staging; never emit `--add .`)
       verifText = verifText.replace(/--msg "[^"]+" --impact <0\.1-1\.0> --confidence <0\.1-1\.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path>/, '--msg "test(usability): optimize tool usage" --impact 0.5 --confidence 1.0 --validation passed --journal --journal-project 5 --session-id <id> --add <path>');
       
       // Replace in usability file
       const verifRegex = /1\. Run `pnpm run lint`[\s\S]*?(?=4\. Conclude the test and report your findings\.)/;
       updatedContent = updatedContent.replace(verifRegex, verifText + '\n');
    }
  }

  // Rewrite any remaining legacy .agents/scripts/commit.ts calls to scripts/commit.ts
  updatedContent = updatedContent.replace(/`bun \.\/\.agents\/scripts\/commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');
  
  // Fix hallucinated project admin parameters
  updatedContent = updatedContent.replace(/project_number: <new_project_number>/g, 'name: "test-proj"');
  updatedContent = updatedContent.replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj", is_active: false');
  updatedContent = updatedContent.replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"');
  updatedContent = updatedContent.replace(/project_name: "test-proj"/g, 'name: "test-proj"');
  updatedContent = updatedContent.replace(/project_name: "ghost"/g, 'name: "ghost"');
  

  updatedContent = fixHallucinations(updatedContent);
  updatedContent = fixFormatting(updatedContent);
  
  if (writeIfChanged(filePath, content, updatedContent)) {
    updated++;
  }
}

const standardDir = path.join(__dirname, '..', 'standard');

const standardFiles = fs.readdirSync(standardDir).filter(f => f.endsWith('.md') && f !== 'README.md' && f !== 'coordinator-workflow.md' && f !== 'tool-group-requirements.md');

for (const file of standardFiles) {
  const filePath = path.join(standardDir, file);
  let content = fs.readFileSync(filePath, 'utf8');
  const assignedTools = reverseMap[file] || [];
  
  let fixedContent = fixHallucinations(content);
  // Fix standard IO part2 hallucination
  if (file === 'test-tool-group-io-part2.md') {
    fixedContent = fixedContent.replace(/\| `export_entries` \| [^\n]+\n/g, '');
  }
  // Fix analytics part2
  if (file === 'test-tool-group-analytics-part2.md') {
    fixedContent = fixedContent.replace(/get_statistics/g, 'get_cross_project_insights');
  }
  // Fix relationships part2
  if (file === 'test-tool-group-relationships-part2.md') {
    fixedContent = fixedContent.replace(/\| `link_entries` \| [^\n]+\n/g, '');
  }

  
  // Fix hallucinated project admin parameters
  fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev", github_repo: "user\/test-proj"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
  fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
  fixedContent = fixedContent.replace(/project_number: <new_project_number>/g, 'name: "test-proj"');
  fixedContent = fixedContent.replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj", is_active: false');
  fixedContent = fixedContent.replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"');
  fixedContent = fixedContent.replace(/project_name: "test-proj"/g, 'name: "test-proj"');
  fixedContent = fixedContent.replace(/project_name: "ghost"/g, 'name: "ghost"');
  
  
  // Fix logic flaw: remove parameter drift hallucination (use_test_db)
  fixedContent = fixedContent.replace(/\n>\s*\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
  fixedContent = fixedContent.replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '');
  fixedContent = fixedContent.replace(/> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');

  const PROJECT_5_KEEP_STANDARD = new Set([
    'test-github-issue-cycle.md',
    'test-github-kanban.md',
    'test-github-milestones.md',
    'test-github-read.md',
    'test-kanban-lifecycle.md',
    'test-payload-optimization-body.md',
    'test-payload-optimization-kanban.md',
    'test-resources-template.md',
    'test-seed.md',
    'test-tool-group-github-part1.md',
    'test-tool-group-github-part2.md',
  ]);
  if (!PROJECT_5_KEEP_STANDARD.has(file)) {
    fixedContent = fixedContent.replace(/project #5/gi, 'workspace test-ws');
  }

  if (file === 'test-github-read.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** 7 GitHub read-only tools (`get_github_context`, `get_github_issues`, `get_github_issue`, `get_github_prs`, `get_github_pr`, `get_repo_insights`, `get_copilot_reviews`) and strict validation/scope boundaries (using `use_test_db: true`).'
    );
    const githubReadBody = [
      '## Phase 13: GitHub Read-Only Tools (7 tools)',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_github_context`, `get_github_issues`, `get_github_issue`, `get_github_prs`, `get_github_pr`, `get_repo_insights`, `get_copilot_reviews`) so `mj-production.db` and `memory-journal-team.db` stay untouched.',
      '> - Pass `workspace_id: "memory-journal-mcp"` (or `repo: "memory-journal-mcp"` / `project_number: 5`) for happy paths when running outside repo CWD or in multi-project environments. Omitting the target repo returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) on `get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`, `get_repo_insights`, and `get_copilot_reviews`.',
      '> - `get_github_context` degrades gracefully to `{ repoName: null, issueCount: 0, ... }` when unscoped outside a git repo without `DEFAULT_WORKSPACE_ID` (`tests/e2e/payloads-github-degradation.spec.ts`), returns `VALIDATION_ERROR` when `DEFAULT_WORKSPACE_ID` conflicts (`tests/unit/audit-pass33-security-scope.test.ts`), and returns `CONFIGURATION_ERROR` when `owner`-only or unregistered `repo: "test-ws"` is provided.',
      '> - `get_copilot_reviews` must be executed live against both a Copilot-reviewed PR with inline comments (e.g. `#541`) and an unreviewed PR (e.g. `#653`), while no-`GITHUB_TOKEN` degradation (`CONFIGURATION_ERROR`) is verified via `tests/handlers/github-tool-handlers.test.ts` and `tests/e2e/payloads-github-degradation.spec.ts`.',
      '',
      '### 13.1 Read-Only Tools',
      '',
      '| Test                  | Command/Action                                                                                       | Expected Result                                                                                                          |',
      '| --------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Context               | `get_github_context(workspace_id: "memory-journal-mcp", use_test_db: true)` (also `repo` & `project_number: 5`) | Returns `repoName`, `branch`, `commit`, `remoteUrl`, open `issues`, open `pullRequests`, `issueCount`, `prCount`         |',
      '| List issues           | `get_github_issues(workspace_id: "memory-journal-mcp", limit: 5, use_test_db: true)`                 | Returns open issues with fenced titles/milestones                                                                        |',
      '| Issue milestone data  | `get_github_issues(workspace_id: "memory-journal-mcp", state: "closed", limit: 30, use_test_db: true)` | Issues include `milestone` object (`{ number, title }`, e.g., `#621`) when assigned or `null`                            |',
      '| Get issue             | `get_github_issue(issue_number: <N>, include_comments: true, truncate_body: 50, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns fenced issue details, `bodyTruncated`, and fenced `comments` array (also accepts `issue_id` alias)               |',
      '| List PRs              | `get_github_prs(workspace_id: "memory-journal-mcp", limit: 5, use_test_db: true)`                    | Returns open PRs                                                                                                         |',
      '| List closed issues    | `get_github_issues(workspace_id: "memory-journal-mcp", state: "closed", limit: 3, use_test_db: true)` | Returns closed issues                                                                                                    |',
      '| List all issues       | `get_github_issues(workspace_id: "memory-journal-mcp", state: "all", limit: 3, use_test_db: true)`   | Returns open and closed issues                                                                                           |',
      '| List closed PRs       | `get_github_prs(workspace_id: "memory-journal-mcp", state: "closed", limit: 3, use_test_db: true)`   | Returns closed/merged PRs                                                                                                |',
      '| List all PRs          | `get_github_prs(workspace_id: "memory-journal-mcp", state: "all", limit: 20, use_test_db: true)`     | Returns open, closed, and merged PRs                                                                                     |',
      '| Get PR                | `get_github_pr(pr_number: <N>, truncate_body: 100, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns fenced PR details including `state`, `draft`, `bodyTruncated` (also accepts `pr_id` alias)                       |',
      '| Get nonexistent issue | `get_github_issue(issue_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`      | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "Issue #999999 not found" }`                     |',
      '| Get nonexistent PR    | `get_github_pr(pr_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`            | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "PR #999999 not found" }`                        |',
      '',
      '### 13.5 Repository Insights Tool',
      '',
      '| Test              | Command/Action                                                                              | Expected Result                                                           |',
      '| ----------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |',
      '| Default (stars)   | `get_repo_insights(workspace_id: "memory-journal-mcp", use_test_db: true)`                  | Returns `stars`, `forks`, `watchers`, `openIssues`                        |',
      '| Traffic section   | `get_repo_insights(sections: "traffic", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns 14-day `clones` and `views` aggregates                            |',
      '| Referrers section | `get_repo_insights(sections: "referrers", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns top 5 fenced referral sources                                     |',
      '| Paths section     | `get_repo_insights(sections: "paths", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns top 5 fenced popular content paths                                |',
      '| Multi & all       | `get_repo_insights(sections: ["stars", "traffic"], ...)` and `sections: "all"`              | Returns requested subset / full payload (`size`, `defaultBranch`, traffic, referrers, paths) |',
      '',
      '### 13.6 Copilot Review Tool',
      '',
      '| Test                  | Command/Action                                                                                   | Expected Result                                                                                                          |',
      '| --------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Reviewed PR           | `get_copilot_reviews(pr_number: <known_reviewed_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `state` (`approved`/`changes_requested`/`commented`), `commentCount`, fenced `comments` (`path`, `line`, `body`) |',
      '| Unreviewed PR         | `get_copilot_reviews(pr_number: <unreviewed_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `state: "none"`, `commentCount: 0`, empty `comments`                                                             |',
      '| Nonexistent PR        | `get_copilot_reviews(pr_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`  | Structured `RESOURCE_NOT_FOUND` (`"PR #999999 not found"`)                                                              |',
      '| Omitted target repo   | `get_copilot_reviews(pr_number: 1, use_test_db: true)`                                           | Structured `CONFIGURATION_ERROR` (`requiresUserInput: true`) in multi-workspace environments                             |',
      '| No GitHub integration | Server without `GITHUB_TOKEN` (`tests/handlers/github-tool-handlers.test.ts` / `payloads-github-degradation.spec.ts`) | Returns `{ success: false, code: "CONFIGURATION_ERROR", error: "GitHub integration not available" }`                     |',
      '',
      '### 13.7 Strict Schema & Boundary Validation',
      '',
      '| Test                      | Command/Action                                                                                                                               | Expected Result                                                                                                           |',
      '| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Omitted & invalid scope   | Omit target on list/detail/insights/copilot tools; pass `workspace_id: "   "` / `""` / `"default"` / `"*"` alone, `owner: ""`, `repo: "../../etc"`, `project_number: 0` | Omitted repo returns `CONFIGURATION_ERROR`; blank, `"default"`, `"*"` alone, traversal paths, and `0` return `VALIDATION_ERROR` |',
      '| Bounds, enums & required  | `{}` on `get_github_issue` / `get_github_pr` / `get_copilot_reviews`; `limit: 0`/`501`/`"abc"`; `issue_number`/`pr_number: 0`/`-1`/`"abc"`; `truncate_body: -1`/`"abc"`; `state: "invalid"`; `sections: "invalid"` / `["stars", "invalid"]` / `123` | Structured `VALIDATION_ERROR` with zero raw `-32602` leakage (`zod-sweep.spec.ts`, `stdio-transport.spec.ts`)             |',
      '| Strict keys & conflicts   | `unknown_key_xyz: 123` on all 7 tools; `get_github_context(path: "src")`; `get_github_issues(q: "bug")`; conflicting `issue_number`+`issue_id` / `pr_number`+`pr_id` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` without `-32602` leakage                          |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_github_context`, `get_github_issues` (`open`, `closed`, `all`), `get_github_issue`, `get_github_prs` (`open`, `closed`, `all`), and `get_github_pr` return fenced repository, issue (including `milestone`), and PR payloads, and return `RESOURCE_NOT_FOUND` for `#999999`.',
      '- `get_repo_insights` returns the requested `stars`, `traffic`, `referrers`, `paths`, subset array, or `all` payload.',
      '- `get_copilot_reviews` executes live and returns review `state` and fenced inline Copilot `comments` on reviewed PRs (matching both `copilot-pull-request-reviewer[bot]` and `Copilot`), `state: "none"` on unreviewed PRs, `RESOURCE_NOT_FOUND` on `#999999`, and `CONFIGURATION_ERROR` when target repo is omitted or `GITHUB_TOKEN` is absent.',
      '- Strict schema, scope, alias-conflict, and boundary checks reject blank fields, invalid enums/bounds/types, unknown `.strict()` keys, and missing required IDs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 13: GitHub Integration[\s\S]*$/, githubReadBody);
  }

  if (file === 'test-github-issue-cycle.md' || file === 'test-github-kanban.md' || file === 'test-github-milestones.md') {
    fixedContent = fixedContent.replace(/\bDEFAULT_WORKSPACE_ID\b/g, 'DEFAULT_PROJECT_NUMBER');
    fixedContent = fixedContent.replace(/error:\s*"workspace_id required when move_to_done is true"/g, 'error: "project_number required when move_to_done is true"');
  }
  if (file === 'test-github-kanban.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** GitHub Project v2 Kanban board reads, resource inspection (`memory://kanban/{project_number}`), item status moves (`move_kanban_item`), and strict validation/scope boundaries (using `use_test_db: true` and a disposable `[TEST]` issue cleaned up afterward).'
    );
    const kanbanBody = [
      '### 13.3 Kanban Tools',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on ALL Direct MCP calls (`create_github_issue_with_entry`, `get_kanban_board`, `move_kanban_item`, `delete_kanban_item`) so `mj-production.db` and `memory-journal-team.db` remain untouched.',
      '> - Never mutate existing Project #5 items permanently: create a disposable `[TEST]` issue (`create_github_issue_with_entry(title: "[TEST] Kanban Verification", project_number: 5, initial_status: "Backlog", workspace_id: "memory-journal-mcp", use_test_db: true)`), test `move_kanban_item` against that temporary item ID, then remove it (`delete_kanban_item` + `gh issue delete <N> --yes`) and verify Project #5 returns to baseline (`totalItems: 10`, zero open issues).',
      '> - When `projectRegistry` is active, `get_kanban_board(project_number: 99999)` without `owner` fails closed with `VALIDATION_ERROR` (`project_number 99999 is not registered in projectRegistry...`), while passing an explicit `owner` (`get_kanban_board(project_number: 99999, owner: "neverinfamous")`) returns `RESOURCE_NOT_FOUND` (`Project #99999 not found or Status field not configured`). Similarly, `memory://kanban/99999` returns `{ status: "unresolved" }` when unregistered, and `memory://kanban/abc` rejects with `Invalid project number`.',
      '',
      '| Test                | Command/Action                                                                                       | Expected Result                                                                                           |',
      '| ------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |',
      '| Get board           | `get_kanban_board(project_number: 5, use_test_db: true)`                                             | Returns board structure with columns, `statusOptions`, `itemCount`, and fenced items                      |',
      '| Kanban resource     | Read `memory://kanban/5` (plus `memory://kanban/99999` and `memory://kanban/abc`)                    | JSON board data (`totalItems: 10` at baseline); `99999` returns `status: "unresolved"`; `abc` throws `Invalid project number` |',
      '| Move item           | `move_kanban_item(project_number: 5, item_id: <temp_id>, target_status: "In Progress", use_test_db: true)` | Disposable item status updated (`newStatus: "In progress"`)                                               |',
      '| Move invalid status | `move_kanban_item(project_number: 5, item_id: <temp_id>, target_status: "Nonexistent", use_test_db: true)` | Structured `VALIDATION_ERROR` with `availableStatuses` array listing valid options                        |',
      '| Board nonexistent   | `get_kanban_board(project_number: 99999, owner: "neverinfamous", use_test_db: true)`                 | Structured `RESOURCE_NOT_FOUND` (`Project #99999 not found...`); without `owner`, `VALIDATION_ERROR` when `projectRegistry` is active |',
      '| Strict validation   | Blank/whitespace `item_id`/`target_status`/`owner`/`repo`/`workspace_id`, bounds (`0`/`-1`/`"abc"`, `item_limit: -1`/`101`), unknown keys, conflicting aliases, `workspace_id: "*"` on writes | Structured `VALIDATION_ERROR` with zero raw `-32602` leakage                                              |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_kanban_board(project_number: 5)` and `memory://kanban/5` return the board structure with columns, `statusOptions`, `itemCount`, and fenced item metadata.',
      '- `move_kanban_item` updates the disposable `[TEST]` item status cleanly and returns `VALIDATION_ERROR` with `availableStatuses` for `"Nonexistent"`.',
      '- `get_kanban_board(project_number: 99999)` fails closed with `VALIDATION_ERROR` when unregistered without `owner` and returns `RESOURCE_NOT_FOUND` (`Project #99999 not found...`) with explicit `owner`; `memory://kanban/99999` returns `status: "unresolved"` and `memory://kanban/abc` rejects with `Invalid project number`.',
      '- Strict schema and scope guards reject blank fields, out-of-range bounds, unknown `.strict()` keys, conflicting aliases, and `workspace_id: "*"` on Kanban mutations without `-32602` leakage.',
      '- Disposable Kanban item and GitHub issue are cleaned up so Project #5 returns cleanly to its baseline (`totalItems: 10`, zero open test issues).',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 13\.3 Kanban Tools[\s\S]*$/, kanbanBody);
  }
  if (file === 'test-kanban-lifecycle.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Full Kanban lifecycle (`get_kanban_board`, `add_kanban_item`, `move_kanban_item`, `delete_kanban_item`, `create_github_project` validation + optional disposable create/delete, plus `get_github_issue` survival check) and strict validation/scope boundaries (using `use_test_db: true` and a fresh disposable `[TEST]` issue cleaned up afterward).'
    );
    const kanbanLifecycleBody = [
      '## 13.5.1 Board Discovery & Payload Optimization',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_kanban_board`, `add_kanban_item`, `move_kanban_item`, `delete_kanban_item`, `create_github_project`, `get_github_issue`) so `mj-production.db` and `memory-journal-team.db` stay untouched.',
      '> - Pass `workspace_id: "memory-journal-mcp", project_number: 5` (or `repo: "memory-journal-mcp"`) for happy paths in multi-workspace environments. Omitting the target repo/project returns `CONFIGURATION_ERROR` (`requiresUserInput: true`).',
      '> - Never touch existing Project #5 backlog items: create a fresh disposable `[TEST] Kanban Lifecycle Verification` issue WITHOUT adding it to Project #5 first (`gh issue create --title "[TEST] Kanban Lifecycle Verification" --body "Temporary"`), execute `get_kanban_board` → `add_kanban_item` → `move_kanban_item` → `delete_kanban_item` → `get_github_issue` (confirm `state: "OPEN"`), then delete the temporary issue (`gh issue delete <N> --yes`) and verify Project #5 returns to baseline (`totalItems: 10`, zero open issues). If testing live `create_github_project`, immediately delete any disposable project afterward via `gh project delete <N> --owner neverinfamous`.',
      '',
      '| #   | Test                                       | Command                                                                                                 | Expected Result                                                                                                               |',
      '| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |',
      '| 1   | Diagnose columns without pulling full body | `get_kanban_board(summary_only: true, project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `summaryOnly: true`, columns with `itemCount` and `items: []`, and `itemDirectory` (`id`, `title`, `status`)          |',
      '| 2   | Item-limit parity and truncation           | `get_kanban_board(item_limit: 0, ...)` and `get_kanban_board(item_limit: 2, ...)`                       | `item_limit: 0` matches `summary_only: true`; `item_limit: 2` caps column `items` at 2 with `truncated: true` when `itemCount > 2` |',
      '',
      '## 13.5.2 Lifecycle: Add -> Move -> Delete (+ Optional Project Create)',
      '',
      '| #   | Test                           | Command                                                                                                                               | Expected Result                                                                                                           |',
      '| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |',
      '| 3   | Link existing issue to Project | `add_kanban_item(issue_number: <temp>, project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)`                     | Returns `success: true`, `itemId`; re-calling on the same issue is idempotent (same `itemId`); `999999` returns `RESOURCE_NOT_FOUND` |',
      '| 4   | Move issue to target status    | `move_kanban_item(project_number: 5, item_id: "<ID>", target_status: "In Progress", workspace_id: "memory-journal-mcp", use_test_db: true)` | Moves item (`newStatus: "In progress"`); `"Nonexistent"` returns `VALIDATION_ERROR` with `availableStatuses`              |',
      '| 5   | Untether item from Project     | `delete_kanban_item(project_number: 5, item_id: "<ID>", workspace_id: "memory-journal-mcp", use_test_db: true)` then `get_github_issue(issue_number: <temp>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Removes item from board (`totalItems` returns to `10`) and underlying issue stays `OPEN` (NOT closed)                     |',
      '| 6   | Create & clean up Kanban board | `create_github_project(title: "[TEST] Disposable Board", template_project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)` then `get_kanban_board` + `gh project delete <N> --owner neverinfamous` | Returns `success: true`, `projectNumber`, `url`, `statusOptions`, `nextStep` (and `copiedFromProjectNumber: 5`); disposable board deleted afterward |',
      '',
      '## 13.5.3 Strict Schema & Boundary Validation',
      '',
      '| #   | Test                        | Command/Action                                                                                                                                             | Expected Result                                                                                   |',
      '| --- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |',
      '| 7   | Scope, wildcards & blanks   | Omitted target (`CONFIGURATION_ERROR`), unregistered workspace, blank `item_id`/`target_status`/`title`/`owner`/`repo`/`workspace_id`, `workspace_id: "*"` (read w/ target OK; alone or on writes rejected) | Structured `CONFIGURATION_ERROR` / `VALIDATION_ERROR` with zero raw `-32602` leakage              |',
      '| 8   | Bounds, strict & conflicts  | `{}` on required-param tools, `project_number`/`issue_number`/`template_project_number`: `0`/`-1`/`"abc"`, `item_limit`: `-1`/`101`/`"abc"`/`1.5`, nonexistent `item_id` (`GITHUB_API_ERROR`), conflicting `issue_number`+`issue_id`/`issue`, `unknown_key: "abc"`, type mismatches (`item_id: 123`, `title: 123`, `summary_only: "true"`) | Structured `VALIDATION_ERROR` / `GITHUB_API_ERROR` with zero raw `-32602` leakage (`zod-sweep.spec.ts`, `github-tool-handlers.test.ts`, `create-github-project.test.ts`) |',
      '',
      '### Verification Checks',
      '',
      '- `add_kanban_item` resolves integer `issue_number` (issues or PRs) to `nodeId`, is idempotent for already-linked items, and returns `RESOURCE_NOT_FOUND` for missing issues (`999999`).',
      '- `move_kanban_item` moves items dynamically across columns (case-insensitive, trimmed `target_status`) and returns `availableStatuses` on unknown statuses.',
      '- `delete_kanban_item` untethers the item from the project without closing the underlying Issue/PR, and temporary `[TEST]` issue cleanup leaves Project #5 at baseline (`totalItems: 10`, zero open issues).',
      '- `create_github_project` validates required `title`, `template_project_number` bounds, and `workspace_id: "*"` fail-closed, and cleans up any disposable project created during live checks.',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Complete `get_kanban_board` → `add_kanban_item` → `move_kanban_item` → `delete_kanban_item` pipeline succeeds consecutively with `use_test_db: true`.',
      '- `summary_only: true` and `item_limit: 0` return `summaryOnly: true`, empty column `items`, `itemCount`, and `itemDirectory`.',
      '- Underlying disposable `[TEST]` issue remains `OPEN` after `delete_kanban_item` and is deleted afterward so Project #5 returns cleanly to baseline (`totalItems: 10`, zero open issues).',
      '- `create_github_project` passes validation/boundary checks and (if exercised live) cleans up the disposable project afterward.',
      '- Strict schema, scope, alias-conflict, wildcard, and boundary checks reject invalid inputs without raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 13\.5\.1 Board Discovery[\s\S]*$/, kanbanLifecycleBody);
  }
  if (file === 'test-github-milestones.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** GitHub milestone read/CRUD lifecycle (`get_github_milestones`, `get_github_milestone`, `create_github_milestone`, `update_github_milestone`, `delete_github_milestone`), milestone MCP resources (`memory://github/milestones/{+repo}`, `memory://milestones/{+repo}/{number}`), and strict validation/scope boundaries (using `use_test_db: true` and a disposable `[TEST]` milestone cleaned up afterward).'
    );
    const milestonesBody = [
      '### 13.4 Milestone Tools',
      '',
      '> [!CAUTION]',
      '> These tools **create, modify, and delete real GitHub milestones**. Clean up all disposable `[TEST]` milestones after testing.',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on ALL Direct MCP calls (`get_github_milestones`, `get_github_milestone`, `create_github_milestone`, `update_github_milestone`, `delete_github_milestone`) so `mj-production.db` and `memory-journal-team.db` remain untouched.',
      '> - When running outside repo CWD with multi-project `projectRegistry`, pass explicit `workspace_id: "memory-journal-mcp"` (or `repo` / `project_number: 5`) for happy paths, and use repo-scoped resource URIs (`memory://github/milestones/memory-journal-mcp`, `memory://milestones/memory-journal-mcp/<N>`). Omitting target repo on tools returns `CONFIGURATION_ERROR` (`requiresUserInput: true`), and unscoped `memory://github/milestones` / `memory://milestones/<N>` fail closed (`Workspace \'default\' does not have a registered repository path.`).',
      '> - `due_on` accepts both `YYYY-MM-DD` and ISO-8601 timestamps (as well as `null` to omit/clear).',
      '> - Clean up any disposable milestone with `delete_github_milestone(milestone_number: <new>, confirm: true, workspace_id: "memory-journal-mcp", use_test_db: true)` and confirm `memory://github/milestones/memory-journal-mcp` and `get_github_milestones(state: "all")` contain only baseline milestones (`#2`, `#87`, `#130` open; `#115` closed; zero `[TEST]` / `Test Milestone` artifacts).',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                         |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |',
      '| List milestones         | `get_github_milestones(state: "open", workspace_id: "memory-journal-mcp", use_test_db: true)`                      | Returns open milestones array with `completionPercentage`, `openIssues`, `closedIssues`                                 |',
      '| List all & closed       | `get_github_milestones(state: "all" / "closed", workspace_id: "memory-journal-mcp", use_test_db: true)`            | Returns open+closed / closed milestones                                                                                 |',
      '| Get milestone detail    | `get_github_milestone(milestone_number: <N>, workspace_id: "memory-journal-mcp", use_test_db: true)`               | Returns single milestone with full fenced metadata and `completionPercentage`                                           |',
      '| Create milestone        | `create_github_milestone(title: "[TEST] Milestone Verification", description: "Testing", due_on: "2027-01-15", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, created milestone with number and URL (`YYYY-MM-DD`, ISO-8601, or `null` accepted)             |',
      '| Update milestone        | `update_github_milestone(milestone_number: <new>, title: "[TEST] Milestone Updated", description: "Updated", due_on: "2027-02-20T12:00:00Z", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, updated milestone with fenced metadata                                                         |',
      '| Clear due_on & close    | `update_github_milestone(milestone_number: <new>, due_on: null, ...)` then `update_github_milestone(milestone_number: <new>, state: "closed", ...)` | `dueOn` clears to `null`, then milestone `state` transitions to `"closed"`                                              |',
      '| Delete milestone        | `delete_github_milestone(milestone_number: <new>, confirm: true, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, milestone removed from GitHub                                                                  |',
      '| Nonexistent milestone   | `get_github_milestone(milestone_number: 999999, ...)`, `update_github_milestone(milestone_number: 999999, ...)`, `delete_github_milestone(milestone_number: 999999, confirm: true, ...)` | `get_github_milestone` returns `RESOURCE_NOT_FOUND` (`"Milestone #999999 not found"`); `update`/`delete` return `GITHUB_API_ERROR` (`category: "github"`) |',
      '| Milestone resources     | Read `memory://github/milestones/memory-journal-mcp` (plus `memory://github/milestones`, `memory://github/milestones/nonexistent-repo`, `memory://github/milestones/bad/repo/extra`) | Scoped resource lists open milestones with completion %; unscoped/unregistered return structured `error`; invalid slug throws `Invalid repository name format` |',
      '| Milestone detail res    | Read `memory://milestones/memory-journal-mcp/<N>` (plus `.../999999`, `.../abc`, `.../0`, `memory://milestones/wrongowner/memory-journal-mcp/<N>`) | Returns milestone with `completionPercentage`, `openIssues`, `closedIssues`, and `hint`; `999999` rejects `not found`; `abc`/`0` reject `Invalid milestone number`; owner mismatch rejects |',
      '| Strict validation/scope | Omitted target (`CONFIGURATION_ERROR`), unregistered workspace, conflicting aliases, `workspace_id: "*"` (allowed with `repo` on reads, rejected on writes), blank fields, unknown `.strict()` keys, bounds (`0`/`-1`/`"abc"`, `limit: 0`/`101`), invalid `due_on` (`2026-02-30`), `confirm: false` | Structured `VALIDATION_ERROR` / `CONFIGURATION_ERROR` with zero raw `-32602` leakage                                     |',
      '',
      '### 13.7 GitHub Test Cleanup',
      '',
      '> [!IMPORTANT]',
      '> After GitHub testing, ensure all disposable `[TEST]` milestones are deleted and baseline milestones remain intact.',
      '',
      '| Cleanup Step           | Command/Action                                                                                                      |',
      '| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |',
      '| Verify no orphans      | Re-read `memory://github/milestones/memory-journal-mcp` and `get_github_milestones(state: "all", workspace_id: "memory-journal-mcp", use_test_db: true)` to confirm baseline only |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_github_milestones` (`open`, `closed`, `all`) and `get_github_milestone` return fenced milestone data with `completionPercentage` and issue counts, and return `RESOURCE_NOT_FOUND` for nonexistent milestones (`999999`).',
      '- Milestone CRUD lifecycle works end-to-end (`create_github_milestone` → `update_github_milestone` including `due_on: null` & `state: "closed"` → `delete_github_milestone` with `confirm: true`).',
      '- `memory://github/milestones/{+repo}` and `memory://milestones/{+repo}/{number}` return open milestones and milestone detail with completion %, issue counts, and hint, while invalid/nonexistent/owner-mismatched URIs fail cleanly.',
      '- Strict schema and scope guards reject omitted/unregistered targets, conflicting aliases, `workspace_id: "*"` on writes, blank fields, unknown `.strict()` keys, invalid `due_on`/bounds, and `confirm: false` without raw `-32602` leakage.',
      '- All disposable `[TEST]` milestones are deleted after testing, leaving baseline milestones intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 13\.4 Milestone Tools[\s\S]*$/, milestonesBody);
  }
  if (file === 'test-tool-group-search-part1.md' || file === 'test-tool-group-search-part2.md') {
    fixedContent = fixedContent.replace(
      /\r?\n- Agent reports the Total Token Estimate in the final summary \(using the `memory:\/\/metrics\/tokens` and `memory:\/\/metrics\/summary` server resources, DO NOT use scripts to parse filesystem responses\)\. The tokens tracked should only count the estimated tokens that actually entered the context window\./g,
      ''
    );
  }
  if (file === 'test-core-infra.md' || file === 'test-resources-template.md') {
    fixedContent = normalizeLatencyPercentileKeys(fixedContent);
  }
  if (file === 'test-resources-static.md') {
    const resourcesStaticBody = [
      '## Phase 10: All Resources',
      '',
      '> [!NOTE]',
      '> - `read_resource` is read-only against primary DBs. Never mutate production or team DBs; pass `use_test_db: true` on any live tool call if invoked.',
      '> - When host `PreToolUse` hooks rewrite bare `memory://briefing`, `memory://graph`, `memory://repo-map`, `memory://agent-id`, `memory://agent-context`, or `memory://journal/*` URIs to `/{repo}` templates, verify direct bare resolution via `tests/handlers/resource-handlers.test.ts`, `tests/e2e/resources.spec.ts`, and `tests/e2e/resources-complete.spec.ts`.',
      '> - When `RULES_FILE_PATH`, `MEMORY_JOURNAL_WORKFLOW_SUMMARY`, or `TEAM_DB_PATH` are configured on the live host, verify their unconfigured `-32602` / `-32002` error paths via `tests/handlers/resource-handler-coverage.test.ts`, `tests/handlers/insights-resources.test.ts`, `tests/handlers/team-resource-handlers.test.ts`, and `tests/e2e/resources-complete.spec.ts`.',
      '',
      '### 1.1 Static Resources',
      '',
      '| Resource           | URI                                    | Test                                                                                                                                                                     |',
      '| ------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |',
      '| Briefing           | `memory://briefing`                    | Returns pre-formatted Markdown string containing a dense 2-column context table (`**GitHub**`, `**Journal**`, etc.) + directive footer                                   |',
      '| Instructions       | `memory://instructions`                | Full server instructions — verify it references enabled tools (up to 110) and key resources                                                                              |',
      '| Recent entries     | `memory://recent`                      | Read, verify 10 entries with typed fields                                                                                                                                |',
      '| Significant        | `memory://significant`                 | Verify entries have `importance`, sorted by importance (primary), timestamp (secondary)                                                                                  |',
      '| Significant order  | `memory://significant`                 | Compare adjacent entries: `entries[0].importance >= entries[1].importance` etc.                                                                                          |',
      '| Health             | `memory://health`                      | Shows DB stats, tool filter status, vector index health, team DB status, audit status, metrics summary                                                                   |',
      '| GitHub status      | `memory://github/status`               | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary (includes milestones)                                                                                    |',
      '| GitHub milestones  | `memory://github/milestones`           | Open milestones with completion percentages                                                                                                                              |',
      '| Actions recent     | `memory://actions/recent`              | Recent workflow runs (verify graceful DB fallback output when GitHub unavailable / no workflow entries exist)                                                            |',
      '| Team recent        | `memory://team/recent`                 | Author-enriched entries, `source: "team"`, `count` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                                            |',
      '| Team statistics    | `memory://team/statistics`             | `configured: true`, `authors` array with `{ author, count }`, `source: "team"` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                |',
      '| Help index         | `memory://help`                        | Lists all tool groups with counts, descriptions, `staticTopics`, and `totalTools`                                                                                        |',
      '| Graph neighborhood | `memory://graph`                       | Summary of recent 14-day relationships, node degrees, and unlinked entry IDs                                                                                             |',
      '| Repo map           | `memory://repo-map`                    | Directory tree, live file counts, cached git recency, and SQLite entry anchors                                                                                           |',
      '| Tools catalog      | `memory://tools/available`             | Runtime Markdown summary of active tool filter state and currently enabled/disabled tools                                                                                |',
      '| Rules              | `memory://rules`                       | Rules file content (requires `RULES_FILE_PATH`); throws `-32602` `InvalidParams` when not set                                                                            |',
      '| Workflows          | `memory://workflows`                   | Workflow summary (requires `MEMORY_JOURNAL_WORKFLOW_SUMMARY` or `--workflow-summary`); throws `-32602` `InvalidParams` when not set                                      |',
      '| Skills             | `memory://skills`                      | Indexed skills listing (bundled shipped skills + user-configured skills via `SKILLS_DIR_PATH`)                                                                           |',
      '| Metrics summary    | `memory://metrics/summary`             | Session metrics YAML: `up_since`, `as_of`, `total_calls`, `total_errors`, `error_rate_pct`, `total_duration_ms`, `avg_duration_ms`, token totals, `total_resource_reads`, `tools_called`, `resources_read` |',
      '| Metrics tokens     | `memory://metrics/tokens`              | Per-tool token breakdown YAML: `tool`, `calls`, `input_tokens`, `output_tokens`, `avg_output_tokens` (sorted by `output_tokens` desc, or graceful empty note)            |',
      '| Metrics system     | `memory://metrics/system`              | Process system metrics YAML: `up_since`, `uptime_seconds`, `process_memory_mb`, `node_version`, `platform`, `as_of`                                                      |',
      '| Metrics users      | `memory://metrics/users`               | Per-user metrics YAML (when OAuth user identifiers are active, or graceful empty note)                                                                                   |',
      '| Metrics latency    | `memory://metrics/latency`             | Per-tool latency percentiles (`p50_ms`/`p95_ms`/`p99_ms`) with `min_ms`/`max_ms` bounds (or graceful empty note)                                                         |',
      '| Metrics resources  | `memory://metrics/resources`           | Resource read telemetry YAML: `as_of` and per-URI `uri`, `read_count`, `error_count` (or graceful empty note)                                                             |',
      '| Audit log          | `memory://audit`                       | Last 50 audit entries with `session_summary` (`total_tokens`, `total_duration_ms`, `error_count`, `dropped_count`, `redact_mode`), or graceful unconfigured note         |',
      '| Insights digest    | `memory://insights/digest`             | Workspace digest snapshot (`source: "computed"` or `"persisted"`; throws `-32603` `InternalError` only when neither live compute nor persisted snapshot is available)      |',
      '| Insights team      | `memory://insights/team-collaboration` | Team collaboration matrix with `authorActivity` and `impactFactor` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                          |',
      '| Project staleness  | `memory://staleness`                   | Overview of staleness across all registered projects (`thresholds` and `active`/`recent`/`stale`/`inactive` buckets)                                                     |',
      '',
      '### 1.1b Static Alias Resources (9 aliases — 36 static total)',
      '',
      '| Alias URI                    | Canonical Target               | Verification                                                    |',
      '| ---------------------------- | ------------------------------ | --------------------------------------------------------------- |',
      '| `memory://journal/recent`    | `memory://recent`              | Resolves recent entries payload identically                     |',
      '| `memory://journal/briefing`  | `memory://briefing`            | Resolves briefing Markdown table identically                    |',
      '| `memory://journal/repo-map`  | `memory://repo-map`            | Resolves repo map payload identically                           |',
      '| `memory://entries/recent`    | `memory://recent`              | Resolves recent entries payload identically                     |',
      '| `memory://status`            | `memory://health`              | Resolves server health stats identically                        |',
      '| `memory://server`            | `memory://health`              | Resolves server health stats identically                        |',
      '| `memory://tools`             | `memory://help`                | Resolves tool group help index identically                      |',
      '| `memory://agent-id`          | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |',
      '| `memory://agent-context`     | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |',
      '',
      '### 1.1c Error Paths & Telemetry',
      '',
      '| Check                     | URI / Trigger                              | Expected Result                                                                                                                       |',
      '| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Unknown static URI        | `memory://nonexistent`                     | Throws `-32002` (`Resource not found: memory://nonexistent`) and increments `error_count` in `memory://metrics/resources` + `total_resource_reads` in `memory://metrics/summary` |',
      '| Oversized URI (> 8192 B)  | `memory://briefing?q=<8193+ UTF-8 bytes>`  | Throws `-32602 InvalidParams` (`Resource URI exceeds maximum allowed length (8192 bytes)`) — verified via `tests/unit/audit-pass50-security-regression.test.ts` |',
      '| Unconfigured optional     | `memory://rules`, `memory://workflows`, `memory://team/*`, `memory://insights/team-collaboration` | Fail closed with `-32602 InvalidParams` (`rules`, `workflows`) or `-32002 ResourceNotFound` (`team/*`, `insights/team-collaboration`) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 27 core static MCP resources and 9 static aliases (36 total) return expected `mimeType`, structured data/markdown, and documented unconfigured error codes (`-32602` for `rules`/`workflows`, `-32002` for `team/*` & `insights/team-collaboration`, `-32603` when no digest exists).',
      '- `memory://significant` entries include `importance` sorted descending (primary) and by timestamp descending (secondary).',
      '- Unknown static URIs (e.g. `memory://nonexistent`) fail closed with `-32002` `Resource not found` and increment `memory://metrics/resources` error telemetry (`error_count`) and `memory://metrics/summary` `total_resource_reads`.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 10: All Resources[\s\S]*$/, resourcesStaticBody);
  }
  if (file === 'test-resources-template.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** All 21 template MCP resources (happy path + error/boundary paths + telemetry verification). See `test-resources-static.md` for the 36 static resources.'
    );
    const resourcesTemplateBody = [
      '## Phase 10: Template Resources (21 templates)',
      '',
      '> [!NOTE]',
      '> - `read_resource` is read-only against primary DBs. Never mutate production or team DBs; pass `use_test_db: true` on any live tool call if invoked.',
      '> - Pass `?pin_session=false` when inspecting `memory://briefing/<repo>`, `memory://agent-context/<repo>`, or `memory://agent-id/<repo>` to avoid mutating sticky session state, and do not substitute bare static aliases (`memory://agent-id`, `memory://briefing`, `memory://graph`, `memory://repo-map`) for `/{+repo}` templates.',
      '> - In multi-project `projectRegistry` setups, target `memory-journal-mcp` / project `5` (and baseline milestone `#2`) for happy paths. Note `memory://issues/55/entries` and `memory://prs/67/entries` return `count: 0` cleanly when no primary-DB entries reference `#55`/`#67`, while `memory://prs/67/timeline` returns live merged `prMetadata` once the session is pinned to `memory-journal-mcp` (if pinned to another repo without PR `#67` or unpinned `default`, it degrades cleanly to `prMetadata: null`).',
      '> - `memory://help/{group}` respects active `tool_filter` unless `codemodeInternalFullAccess` is enabled; verify all 11 API groups (`core`..`codemode`), `export` alias, and static topics (`gotchas`, `templates`).',
      '',
      '### 1.2 Template Resources — Happy Path',
      '',
      '> [!CAUTION]',
      '> Issue and PR template URIs require the `/entries` or `/timeline` suffix — they are **NOT** bare `memory://issues/{number}` or `memory://prs/{number}`. Using bare URIs throws `-32002 ResourceNotFound` (`"Resource not found: ..."`). Always use the full paths shown below.',
      '',
      '| Template           | Test URI                                                        | Expected Result                                                                                                                     |',
      '| ------------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |',
      '| Project timeline   | `memory://projects/5/timeline`                                  | `{ projectNumber: 5, entries, count, _meta }` timeline data                                                                         |',
      '| Issue entries      | `memory://issues/55/entries`                                    | `{ issueNumber: 55, entries, count, hint?, _meta }` (`entries: []`, `count: 0` + `hint` when unlinked in primary DB)                |',
      '| PR entries         | `memory://prs/67/entries`                                       | `{ prNumber: 67, entries, count, hint?, _meta }` (`entries: []`, `count: 0` + `hint` when unlinked in primary DB)                   |',
      '| PR timeline        | `memory://prs/67/timeline`                                      | PR lifecycle with fenced `prMetadata` (live merged state for `#67`), `entries`, and `timelineNote`                                  |',
      '| Kanban JSON        | `memory://kanban/5`                                             | Board JSON (`projectId`, `projectNumber: 5`, `statusOptions`, `columns`, `totalItems`)                                              |',
      '| Kanban by repo     | `memory://kanban/memory-journal-mcp/5`                          | Kanban board JSON scoped explicitly to `memory-journal-mcp`                                                                         |',
      '| Milestone detail   | `memory://milestones/2`                                         | After pinning (or matching default repo): Milestone `#2` with `completionPercentage`, `openIssues` + `closedIssues`, and `hint`; when unpinned on `default` in multi-workspace mode, returns `GitHub integration not available` |',
      '| Milestone by repo  | `memory://milestones/memory-journal-mcp/2`                      | Milestone `#2` detail scoped explicitly to `memory-journal-mcp`                                                                     |',
      '| Briefing by repo   | `memory://briefing/memory-journal-mcp?pin_session=false`        | Repo-scoped Markdown context table (`Workspace: **memory-journal-mcp**`) + directive footer                                         |',
      '| Agent Context      | `memory://agent-context/memory-journal-mcp?pin_session=false`   | `text/yaml` context (`Project: memory-journal-mcp`, `Project Number: 5`, `Workspace ID: memory-journal-mcp`, `Instructions`)        |',
      '| Agent ID by repo   | `memory://agent-id/memory-journal-mcp?pin_session=false`        | Repo-scoped agent context alias (`text/yaml`, matching `agent-context/{+repo}`)                                                     |',
      '| Actions by repo    | `memory://actions/recent/memory-journal-mcp`                    | Recent workflow runs scoped to `memory-journal-mcp` (`source: "github_api"`, `entries`, `count`)                                    |',
      '| Milestones by repo | `memory://github/milestones/memory-journal-mcp`                 | Open milestones scoped to `memory-journal-mcp` with `completionPercentage`                                                          |',
      '| Status by repo     | `memory://github/status/memory-journal-mcp`                     | Compact GitHub status JSON (`repository`, `branch`, `commit`, `ci`, `issues`, `pullRequests`, `kanbanSummary`, `milestones`)        |',
      '| Commits            | `memory://commits/5`                                            | `{ projectNumber: 5, commits, metadata, enrichedCommits, count, _meta }` (unique canonical `enrichedCommits` hashes)                |',
      '| Commits by Issue   | `memory://commits/5/by-issue`                                   | `{ projectNumber: 5, issues, _meta }` grouped by referenced GitHub issue                                                            |',
      '| Commits by PR      | `memory://commits/5/by-pr`                                      | `{ projectNumber: 5, pullRequests, _meta }` grouped by referenced GitHub PR                                                         |',
      '| Staleness project  | `memory://staleness/5`                                          | `{ project_number: 5, status, last_5_entries, tag_breakdown, type_breakdown, weekly_trend, _meta }`                                 |',
      '| Graph by repo      | `memory://graph/memory-journal-mcp`                             | Repo-scoped 14-day Markdown relationship neighborhood, degrees (`↔N`), and unlinked IDs                                             |',
      '| Repo map by repo   | `memory://repo-map/memory-journal-mcp`                          | Repo-scoped Markdown directory tree, live file counts, cached git recency, code-map summary, and SQLite entry anchors               |',
      '| Help group detail  | `memory://help/<group>`                                         | Test all 11 API groups (`core`..`codemode`, JSON), `export` alias (`io`), and static topics (`gotchas`, `templates`, `text/markdown`) |',
      '',
      '### 1.3 Template Resources — Error & Boundary Paths',
      '',
      '| Check                          | Test URI(s)                                                                                                  | Expected Result                                                                                                                  |',
      '| ------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |',
      '| Unresolved project number      | `memory://projects/99999/timeline`, `memory://kanban/99999`, `memory://commits/99999`, `memory://staleness/99999` | `{ status: "unresolved", error, hint }` (and empty `entries`/`commits` where applicable; no crash)                              |',
      '| Nonexistent issue/PR entries   | `memory://issues/999999/entries`, `memory://prs/999999/entries`, `memory://prs/999999/timeline`              | Empty `entries: []`, `count: 0`, `prMetadata: null` with graceful `timelineNote`/`hint` (no crash)                               |',
      '| Nonexistent milestone          | `memory://milestones/999999`, `memory://milestones/memory-journal-mcp/999999`                                | Scoped `memory://milestones/<repo>/999999` (or `999999` once pinned) throws `-32002 ResourceNotFound` (`"Milestone #999999 not found"`); unpinned `default` multi-workspace returns structured `error` |',
      '| Bare issue/PR URIs (unmatched) | `memory://issues/55`, `memory://prs/67`                                                                      | Throws `-32002 ResourceNotFound` (`"Resource not found: ..."`)                                                                   |',
      '| Invalid numeric IDs            | `abc`, `0`, `-1` on `projects/{n}/timeline`, `issues/{n}/entries`, `prs/{n}/*`, `kanban/*/{n}`, `milestones/*/{n}`, `commits/{n}*`, `staleness/{n}` | Throws `-32602 InvalidParams` (`"Invalid ... number"` / `"Project number must be a valid integer"`)                              |',
      '| Unknown help group             | `memory://help/nonexistentgroup`                                                                             | Throws `-32602 InvalidParams` (`Group "nonexistentgroup" not found...`)                                                          |',
      '| Unregistered repo (graceful)   | `briefing/nonexistent-repo`, `graph/nonexistent-repo`, `repo-map/nonexistent-repo-xyz`, `agent-context/nonexistent-repo`, `agent-id/nonexistent-repo` | Graceful `unresolved` Markdown/YAML guidance (no crash; no host filesystem probing)                                              |',
      '| Unregistered repo (GitHub)     | `github/status/nonexistent-repo`, `github/milestones/nonexistent-repo`, `milestones/nonexistent-repo/2`; `actions/recent/nonexistent-repo` | `status`/`milestones` return `{ error: "Repository not found in registry: ..." }`; `actions/recent/...` throws `-32602 InvalidParams` |',
      '| Owner mismatch & bad slugs     | `github/{status,milestones}/bad/repo/extra`, `github/status/%2E%2E%2F%2E%2E`, `github/status/..%2F..`, `{github/status,github/milestones,milestones,kanban}/wrongowner/memory-journal-mcp*`, `kanban/memory-journal-mcp/999` | Throws `-32602 InvalidParams` (`Invalid repository name format`, `Repository owner mismatch`, or project scope mismatch); unencoded `github/status/..` and `github/status/%2E` collapse under WHATWG `new URL()` dot-segment normalization before template matching (`-32002 ResourceNotFound` over MCP wire; `-32602` in direct `readResource()`) |',
      '| Wildcards, traversal & queries | `briefing/*`, `graph/*`, `repo-map/*`, `agent-context/*`, `agent-id/*`, `repo-map/memory-journal-mcp?path=../../etc`, `repo-map/memory-journal-mcp?depth=abc` | Throws `-32602 InvalidParams` (URL-encoded `repo-map/bad%2F..%2F..%2Fetc` resolves safely as unresolved without filesystem access) |',
      '| Oversized URI (> 8192 B)       | `memory://briefing/memory-journal-mcp?q=<8193+ UTF-8 bytes>`                                                 | Throws `-32602 InvalidParams` (`Resource URI exceeds maximum allowed length (8192 bytes)`) — verified via Vitest (`registration.test.ts`, `audit-pass50-security-regression.test.ts`) |',
      '| Error telemetry verification   | Read `memory://metrics/resources` & `memory://metrics/summary` after testing                                 | Records both matched and unmatched template read errors cleanly (`read_count`, `error_count`) without double-counting or crashes |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 21 template MCP resources return expected `mimeType`, valid schemas, and expected data for project `5`, `memory-journal-mcp`, and milestone `#2`.',
      '- `memory://help/{group}` covers all 11 API groups (`core`, `search`, `analytics`, `relationships`, `io`, `admin`, `github`, `git`, `backup`, `team`, `codemode`), the `export` alias, and static topics (`gotchas`, `templates`, `text/markdown`).',
      '- All template error and boundary paths (unresolved projects/repos, `-32002` on missing milestones, bare `issues/{n}`/`prs/{n}`, and WHATWG-normalized `..`/`%2E` segments, `-32602` on `abc`/`0`/`-1` IDs, unknown help group, owner mismatches, malformed & slash-encoded dot-segment slugs `%2E%2E%2F%2E%2E`/`..%2F..`, wildcard `*`, path traversal/invalid query params, and `> 8192`-byte URI cap via Vitest) fail cleanly without crashes.',
      '- `memory://metrics/resources` and `memory://metrics/summary` accurately record both matched and unmatched template errors without double-counting or unescaped URI output.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 10: (?:All Resources|Template Resources[^\n]*)[\s\S]*$/, resourcesTemplateBody);
  }
  if (file === 'test-core-infra.md') {
    const coreInfraBody = [
      '## Phase 1: Core Infrastructure',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on all live Direct MCP tool calls (`test_simple`, `test_error_handling`, `trigger_progress`, `get_statistics`, `create_entry`, `delete_entry`) so test writes stay isolated in `testDb`. `read_resource` (`memory://health`, `memory://metrics/latency`, `memory://briefing`, `memory://github/status`, `memory://metrics/summary`) reads primary DBs read-only.',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on `get_statistics` for seeded workspace telemetry.',
      '> - Host `PreToolUse` requires explicit `workspace_id` and `project_number: 5` on `create_entry` for `"memory-journal-mcp"`. Verify `repo`-only (`repo: "memory-journal-mcp"` without `workspace_id`/`project_number`) auto-resolution via Vitest (`tests/handlers/strict-project-blocking.test.ts`), and immediately permanently delete any live disposable entry created in `testDb` (`delete_entry(..., permanent: true, use_test_db: true)`).',
      '',
      '### 1.1 Server Health & Connectivity',
      '',
      '| Test               | Command/Action         | Expected Result                                                                                 |',
      '| ------------------ | ---------------------- | ----------------------------------------------------------------------------------------------- |',
      '| Basic connectivity | `test_simple`          | Returns echo message; rejects unknown `.strict()` keys and `message` > 50,000 chars (`VALIDATION_ERROR`) |',
      '| Error handling     | `test_error_handling(error_type: "zod", message: "Test")` | Returns structured error for `zod`/`type`/`database`/`generic`/`memory_journal`; rejects `{}` / invalid `error_type` / unknown `.strict()` keys / `message` > 50,000 chars (`VALIDATION_ERROR`) |',
      '| Trigger progress   | `trigger_progress`     | Emits progress notifications and returns complete; rejects unknown `.strict()` keys (`VALIDATION_ERROR`) |',
      '| Health resource    | Read `memory://health` | Shows DB stats, tool filter status, vector index health                                         |',
      '| Health team block  | Read `memory://health` | Includes `teamDatabase` block with `configured`, `database`, `backups` (requires `TEAM_DB_PATH`) |',
      '| Statistics         | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `structuredContent` with entry counts, types, periods           |',
      '| Enhanced analytics | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics` |',
      '| Database Indexes   | Verify via `tests/database/native-connection.test.ts` or SQLite `PRAGMA index_list(\'memory_journal\')` | Active composite/partial indexes (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, `idx_memory_journal_ws_recent`, `idx_memory_journal_ws_proj_recent`, `idx_memory_journal_project_recent`) exist; legacy `idx_memory_journal_active_timestamp` and `idx_memory_journal_active_recent` remain pruned |',
      '| Repo Auto-Resolve  | `create_entry(content: "auto-resolve", repo: "memory-journal-mcp")` | `healAgentHallucinations` + `resolveProjectContext` resolve `"memory-journal-mcp"` to `workspaceId: "memory-journal-mcp"`, `projectNumber: 5` from `projectRegistry` (verify `repo`-only via Vitest when `PreToolUse` requires explicit scope; permanently delete any live disposable entry afterward) |',
      '| Latency resource   | Read `memory://metrics/latency` | Returns YAML per-tool percentile data (`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`, `count`) after prior tool calls, or graceful empty note if no tool calls have been recorded |',
      '',
      '### 1.2 Briefing Resource',
      '',
      '| Test                             | Command/Action                   | Expected Result                                                                                        |',
      '| -------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |',
      '| Read briefing                    | Read `memory://briefing`         | Returns `text/markdown` table + directive footer with context, journal stats, GitHub stats, etc.       |',
      '| Verify `lastModified` annotation | Check resource metadata          | ISO 8601 timestamp (client-dependent — host clients may not expose MCP annotations directly)             |',
      '| Confirm output structure         | Inspect briefing Markdown        | Formatted Markdown table with `**GitHub**`, `**Journal**`, `**Graph**`, `**Git History**`, and optional `**Tracking**`/`**Config**`/`**Insights**` rows |',
      '| Team DB count & previews         | Inspect `**Journal**` row        | Includes inline `Team: <N>` count and `Team:` preview line when `TEAM_DB_PATH` is set and `BRIEFING_INCLUDE_TEAM=true` (omitted when `false`, the default) |',
      '| Workflow summary & runs          | Inspect `**GitHub**` row CI segment | Shows workflow counts (`N passing · M failing`) when `BRIEFING_WORKFLOW_STATUS=true` and named run icons (`✅`/`❌`) when `BRIEFING_WORKFLOW_COUNT > 0`; CI is suppressed by default when both are unset/`0` |',
      '| Rules & Skills resources         | Read `memory://rules` and `memory://skills` | `RULES_FILE_PATH` (`memory://rules`, Markdown) and `SKILLS_DIR_PATH` + shipped skills (`memory://skills`, JSON `{ configured, skills, count }`) are served via dedicated resources rather than fields on `memory://briefing` |',
      '',
      '### 1.3 Protocol Validation — Automated Vitest & Playwright Suites',
      '',
      '> [!IMPORTANT]',
      '> These checks verify server-startup, transport, and CLI behavior via Vitest and Playwright rather than direct agent MCP calls. Run Vitest and Playwright strictly sequentially (never concurrently), rebuild (`pnpm run build`) only if `dist/` is missing/stale or `src/` changed, and clean up orphaned test processes afterward.',
      '',
      '```powershell',
      '# Rebuild dist/ only if missing/stale or src/ changed',
      'pnpm run build',
      '',
      '# Vitest — Instruction filters, annotations, schemas, metrics persistence, indexes, and diagnostic/scope boundaries',
      'pnpm exec vitest run --maxWorkers=2 tests/handlers/tool-annotations.test.ts tests/handlers/tool-output-schemas.test.ts tests/server/filter-instructions.test.ts tests/unit/observability-and-resources.test.ts tests/database/native-connection.test.ts tests/handlers/strict-project-blocking.test.ts tests/handlers/targeted-gap-closure.test.ts',
      '',
      '# Playwright — Instructions, tools/schemas, prompts, progress, team fallback, subscriptions, Prometheus, CLI/config, HTTP/stdio boundaries',
      'pnpm run pretest:e2e',
      '$env:PLAYWRIGHT_WORKERS=\'1\'; pnpm exec playwright test --workers=1 --retries=0 tests/e2e/resources-instructions-levels.spec.ts tests/e2e/tools.spec.ts tests/e2e/prompts.spec.ts tests/e2e/prompts-expanded.spec.ts tests/e2e/progress-notifications.spec.ts tests/e2e/payloads-team.spec.ts tests/e2e/subscriptions.spec.ts tests/e2e/prometheus.spec.ts tests/e2e/cli-commands.spec.ts tests/e2e/config-parsing.spec.ts tests/e2e/boundary.spec.ts tests/e2e/stdio-transport.spec.ts tests/e2e/security.spec.ts',
      '```',
      '',
      '| Check               | Expected                                                             |',
      '| ------------------- | -------------------------------------------------------------------- |',
      '| Instruction levels  | `essential` (~1.4K) < `detailed` (~3.7K) < `full` (~7.0K tokens) via `--instruction-level` |',
      '| Tool annotations    | 110 tools, all with `annotations`                                    |',
      '| Filter instructions | Output confirms correct filtering of config sections                 |',
      '| Prompts API         | Successfully fetches and parses all 32 prompts                       |',
      '| Progress            | Both native and code-mode progress APIs successfully complete        |',
      '| Team DB Fallback    | Graceful rejection when TEAM_DB_PATH is missing                      |',
      '| Subscriptions       | Subscriptions are authorized via scope checks and emit notifications upon mutation |',
      '| Prometheus Metrics  | HTTP endpoint returns prometheus exposition format with tool metrics |',
      '| Metrics Persistence | Server loads/saves JSON metrics across restarts automatically        |',
      '| Config Validation   | Error aggregation catches multiple validation failures cleanly       |',
      '',
      '### 1.4 GitHub Status Resource',
      '',
      '| Test              | Command/Action                                                                                                   | Expected Result                                                  |',
      '| ----------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |',
      '| Read status       | Read `memory://github/status` (use `memory://github/status/{repo}` or `{owner}/{repo}` for multi-project setups) | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary  |',
      '| CI status mapping | Verify CI status value                                                                                           | Shows `passing`, `failing`, `pending`, `cancelled`, or `unknown` |',
      '| Milestone data    | Inspect status data                                                                                              | Includes milestones summary (open count, completion percentages) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `test_simple` returns echo message and rejects unknown `.strict()` keys and oversized `message` (`VALIDATION_ERROR`).',
      '- `test_error_handling` returns structured errors based on `error_type` and rejects `{}` / invalid `error_type` / unknown `.strict()` keys / oversized `message` (`VALIDATION_ERROR`).',
      '- `memory://health` shows DB stats, vector index health, and `teamDatabase` block.',
      '- `memory://briefing` returns complete `text/markdown` table with expected context (respecting `BRIEFING_*` flags), while `memory://rules` and `memory://skills` serve rules/skills metadata.',
      '- Server instructions length respects `--instruction-level`: `essential` (~1.4K tokens) < `detailed` (~3.7K) < `full` (~7.0K).',
      '- 110 tools total registered and annotated correctly.',
      '- `get_statistics` returns all 4 enhanced analytics metrics (`decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`).',
      '- `memory://github/status` returns compact JSON with CI, issues, PRs, Kanban summary, and milestones.',
      '- Verified that active composite and partial performance indexes exist (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, etc.) and legacy shadowed indexes remain pruned.',
      '- `healAgentHallucinations` + `resolveProjectContext` correctly auto-resolve a `repo` string (e.g., `"memory-journal-mcp"`) into `workspace_id: "memory-journal-mcp"` and `project_number: 5` based on `projectRegistry` (verified via Vitest when host `PreToolUse` requires explicit scope).',
      '- Prometheus `/metrics` endpoint exports tool tracking data correctly when `--metrics-export` is enabled.',
      '- Metrics persistence loads and saves telemetry across server restarts when `--persist-metrics` is enabled.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 1: Core Infrastructure[\s\S]*$/, coreInfraBody);
  }
  if (file === 'test-core-relationships.md') {
    const relBody = [
      '## Phase 5: Relationships & Visualization',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`link_entries`, `visualize_relationships`) alongside `workspace_id: "test-ws"`, `project_number: 999` so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` seed entries stay intact (e.g., `<A>`=S1, `<B>`=S2, `<C>`=S3, `<D>`=S4, `<E>`=S5, `<F>`=S6, `<G>`=S7).',
      '> - **Client / `PreToolUse` Pre-Validation & Graph Resource**: Where Antigravity `PreToolUse` or client schema validation blocks omitted/blank/`"*"` `workspace_id` or type mismatches before transport, verify via `tests/handlers/relationship-validation.test.ts`, `tests/handlers/tool-handler-coverage.test.ts`, `tests/unit/graph-briefing-pivots.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, and `tests/e2e/boundary.spec.ts`. Note `read_resource("memory://graph")` reads the active production workspace (`memory://graph/<repo>`), while `tests/unit/graph-briefing-pivots.test.ts` covers `memory://graph/test-ws` with causal edges.',
      '',
      '### 4.1 Basic Relationships',
      '',
      '| Test                    | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Link entries            | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")`                                | Relationship created (`success: true`, `relationship`)                                                                                      |',
      '| Duplicate link          | Call `link_entries` again with same params                                                                                                                         | Returns `success: true`, `duplicate: true`, `message: "Relationship already exists"`, existing `relationship`                               |',
      '| Link nonexistent source | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: 999999, to_entry_id: <B>, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Link nonexistent target | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: 999999, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize               | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                                             | JSON object with `mermaid` string field containing diagram, `entry_count`, `relationship_count`, `nodes`, `edges`                           |',
      '| Link with description   | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <C>, relationship_type: "implements", description: "Implements the plan")` | Relationship created with `description: "Implements the plan"`                                                                              |',
      '| Reverse duplicate       | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <B>, to_entry_id: <A>, relationship_type: "references")`                                | Succeeds — only same-direction duplicates are checked                                                                                       |',
      '| Visualize nonexistent   | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                                                          | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize by tags       | `visualize_relationships(workspace_id: "test-ws", project_number: 999, tags: ["release"])` (with `<C> -> <D>` linked; both carry `"release"` in `test-seed.md`)   | Diagram scoped to entries with `"release"` tag (`edges` includes `<C> -> <D>`)                                                              |',
      '| Visualize depth 3       | Link `<C> -> <D> -> <E>` (3 hops from `<A>`), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3)`                | Deeper traversal than default `depth: 2` (reaches `<E>` at hop 3)                                                                           |',
      '| Visualize custom limit  | Link `<D> -> <F>`, `<D> -> <G>` (> 5 connected nodes), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3, limit: 5)` | Diagram limited to `5` entries (`entry_count: 5`)                                                                                           |',
      '| Graph resource          | Read `memory://graph`                                                                                                                                              | Compact Markdown (`text/markdown` MIME) neighborhood edge list, degrees (`↔N`), and unlinked entry IDs                                      |',
      '',
      '### 4.2 Causal Relationship Types',
      '',
      '| Test               | Command/Action                                                                                                                        | Expected Result                                                                                  |',
      '| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |',
      '| blocked_by type    | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "blocked_by")`   | Relationship created with `blocked_by` type                                                      |',
      '| resolved type      | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "resolved")`     | Relationship created with `resolved` type                                                        |',
      '| caused type        | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "caused")`       | Relationship created with `caused` type                                                          |',
      '| Causal viz arrows  | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                | Mermaid shows `--x` (`blocked_by`), `==>` (`resolved`), `-.->` (`caused`) arrows                 |',
      '| Graph neighborhood | Read `memory://graph` (plus `memory://graph/test-ws` in `tests/unit/graph-briefing-pivots.test.ts`)                                  | Markdown (`text/markdown`): `- #from -<type>-> #to` edges including causal types                 |',
      '',
      '### 4.3 Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Empty / type mismatch / loop    | `link_entries({})`, `from_entry_id: "abc"`, `entry_id: "abc"`, self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`/`format`/`source`          | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                                          |',
      '| Bounds, clamp & alias conflicts | `depth: 0` / `4`, `limit: 0`, `limit: 600` (auto-clamps to `500`), > 2000-char `description`, > 100-char tag, conflicting `from_entry_id`/`from` or `tags`/`q`     | `limit: 600` clamps to `500`; invalid bounds, lengths, and conflicting aliases fail closed with `VALIDATION_ERROR`                          |',
      '| Strict keys, workspace & tags   | `unknown_key_xyz: 123`, `workspace_id: ""` / `"   "`, `link_entries(..., workspace_id: "*")`, `visualize_relationships(tags: [] / ["   "] / q: "   ")`              | Fails closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`) instead of silent fallback             |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Causal relationship types (`blocked_by`, `resolved`, `caused`) create correctly',
      '- `link_entries` and `visualize_relationships` return `success: false` (`RESOURCE_NOT_FOUND`) for nonexistent entry IDs',
      '- `visualize_relationships` shows distinct arrows for causal types and supports `tags`, `depth`, and `limit` filters',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, numeric bounds (`limit: 600` auto-clamp to `500`), and alias conflict guards reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage',
      '- `memory://graph` returns the compact Markdown neighborhood edge list (`text/markdown`) covering recent edges and causal relationship types',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 5: Relationships & Visualization[\s\S]*$/, relBody);
  }
  if (file === 'test-seed.md') {
    fixedContent = fixedContent.replace(
      /(\| S(?:[1-9]|1[01])\s*\| `create_entry`\s*\|[^|\n]*`workspace_id: "test-ws"`, )(?![^|\n]*`project_number:)/g,
      '$1`project_number: 999`, '
    );
    fixedContent = fixedContent.replace(
      /\| S12 \| `team_create_entry\(workspace_id: "test-ws"\)` \| /g,
      '| S12 | `team_create_entry` | `workspace_id: "test-ws"`, `project_number: 999`, '
    );
    fixedContent = fixedContent.replace(
      /\| S(1[5-7]) \| `team_create_entry\(workspace_id: "test-ws"\)` \| /g,
      '| S$1 | `team_create_entry` | '
    );
    fixedContent = fixedContent.replace(
      /S7 already has `workspace_id: "test-ws"` — add S13–S14/g,
      'S7 already has `workspace_id: "test-ws"`, `project_number: 999` — add S13–S14'
    );
    fixedContent = fixedContent.replace(/`project_number: 5`/g, '`project_number: 999`');
    fixedContent = fixedContent.replace(/for project 5\b/g, 'for project 999');
    fixedContent = fixedContent.replace(
      /\| Cross-DB merged\s*\| `search_entries\([^\n`]+\)`\s*\| [^\n]+\|/,
      '| Cross-DB merged             | `search_entries(workspace_id: "test-ws", project_number: 999, query: "auth*", limit: 50)` | ≥ 2 results spanning `source: \'personal\'` (S1, S8) and `source: \'team\'` (S12, S16) (use `limit: 50` so accumulated personal runs do not crowd out team hits under `preserve` FTS rank order); `query: "architecture", limit: 50` collapses mirrored S11 onto personal with `alsoInTeam` |'
    );
    fixedContent = fixedContent.replace(
      /\| Rebuild vector index\s*\| `rebuild_vector_index`\s*\| `entriesIndexed` > 0\s*\|/,
      '| Rebuild vector index        | `rebuild_vector_index(workspace_id: "test-ws", project_number: 999)` | `success: true`, `entriesIndexed >= 0` (`0` when entries were auto-indexed at creation; `get_vector_index_stats({})` confirms `itemCount > 0`) |'
    );
    fixedContent = fixedContent.replace(
      /\| Semantic search\s*\| `semantic_search\(query: "improving performance"\)`/g,
      '| Semantic search             | `semantic_search(workspace_id: "test-ws", query: "improving performance")`'
    );
    fixedContent = fixedContent.replace(
      /\| Cross-project insights\s*\| `get_cross_project_insights\(\{\}\)`\s*\| `project_count ≥ 1`, project 5 appears with `entryCount ≥ 3`\s*\|/,
      '| Cross-project insights      | `get_cross_project_insights({})`                                             | `project_count ≥ 1`, project `999` appears with `entry_count ≥ 3` |'
    );
    fixedContent = fixedContent.replace(
      /\| Team cross-project insights\s*\| `team_get_cross_project_insights\(\{\}\)`\s*\| `project_count ≥ 1`, project 5 appears with `entryCount ≥ 3`\s*\|/,
      '| Team cross-project insights | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999)` | `project_count ≥ 1`, project `999` appears with `entry_count ≥ 3` |'
    );
    fixedContent = fixedContent.replace(
      /^- Cross-DB search[^\n]*includes `source: 'team'` entries$/m,
      '- Cross-DB search (`project_number: 999`, `query: "auth*"`, `limit: 50`) includes `source: \'team\'` entries'
    );
    fixedContent = fixedContent.replace(
      /^- Vector index rebuilt with `entriesIndexed > 0`$/m,
      '- Vector index rebuilt (`success: true`, `entriesIndexed >= 0`) and `get_vector_index_stats` shows `itemCount > 0`'
    );
    fixedContent = fixedContent.replace(
      /^- Semantic search returns results for `"improving performance"`$/m,
      '- Semantic search (`workspace_id: "test-ws"`) returns results for `"improving performance"`'
    );
    fixedContent = fixedContent.replace(
      /^- `get_cross_project_insights` returns `project_count ≥ 1` \(project 5 with ≥ 3 entries\)$/m,
      '- `get_cross_project_insights` returns `project_count ≥ 1` (project `999` with `entry_count ≥ 3`)'
    );
    fixedContent = fixedContent.replace(
      /^- `team_get_cross_project_insights` returns `project_count ≥ 1` \(project 5 with ≥ 3 entries\)$/m,
      '- `team_get_cross_project_insights` (`workspace_id: "test-ws", project_number: 999`) returns `project_count ≥ 1` (project `999` with `entry_count ≥ 3`)'
    );
  }

  if (file === 'test-config-reload.md') {
    const body = [
      '## Verification Requirements',
      '- Seeded test database (`mcp_test_db.db` via `use_test_db: true` with `workspace_id: "test-ws"`, `project_number: 999`; note `update_configuration` updates the running server\'s live `ConfigManager` globally regardless of `use_test_db`).',
      '- Disk persistence and file-watcher hot-reload apply only when the server is launched with `--config <path>` (or `MEMORY_JOURNAL_CONFIG`); otherwise `ConfigManager` applies updates in-memory only (`./mcp-config.json` does not exist by default; see `mcp-config-example.json` / `memory-journal-config-example.json` templates).',
      '- **NEVER modify host `mcp_config.json` or `memory-journal.config.json`.** Verify disk persistence and file-watcher hot-reload via an isolated temporary `--config` file or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`.',
      '',
      '## Step 1: Initial State Inspection',
      '',
      '1. Read `memory://briefing` to observe the initial briefing entries (`Latest:`) and graph pivots.',
      '2. Read `memory://health` (and inspect `tools/list` where supported) to confirm the baseline `toolFilter` (`filterString`, `enabledCount`, `totalCount`).',
      '',
      '## Step 2: Dynamic Configuration Update & Validation',
      '',
      '1. Call `update_configuration` directly with `{ use_test_db: true, briefing_graph: false, tool_filter: "full,-admin", briefing_entries: 5 }`.',
      '',
      '**Expected Result**:',
      '- `success: true`',
      '- `updated` contains `tool_filter`, `briefing_entries`, and `briefing_graph`.',
      '- The server emits `notifications/resources/updated` for `memory://briefing` and `notifications/tools/list_changed` / `notifications/resources/list_changed`.',
      '',
      '2. Validate strict Zod & boundary rejections on `update_configuration`:',
      '   - Unknown key (e.g. `unknown_key_xyz: 123`) -> `VALIDATION_ERROR`',
      '   - Out-of-range `briefing_entries` (`-1` and `101`) -> `VALIDATION_ERROR`',
      '   - Read-only wildcard `workspace_id: "*"` -> `VALIDATION_ERROR`',
      '   - Non-positive `project_number: 0` -> `VALIDATION_ERROR`',
      '   - Empty update (`{ use_test_db: true }`) -> `success: true`, `updated: []` with warning',
      '',
      '## Step 3: Verify Runtime State & Filter Enforcement',
      '',
      '1. Read `memory://briefing` again:',
      '   - `Latest:` shows up to 5 entries (`briefing_entries: 5`), and graph pivots (`↔N` entry degrees, `Unlinked (14d)`, `Active threads`, `Stale anchors`) are omitted in favor of the legacy `Graph` row (`briefing_graph: false`).',
      '2. Read `memory://health` (and re-inspect `tools/list` where supported):',
      '   - Confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 93` out of `110`, since `update_configuration` stays always enabled).',
      '3. Call an excluded `-admin` tool directly (e.g. `list_projects({ use_test_db: true })`):',
      '   - Fails with `TOOL_DISABLED` (`Tool \'list_projects\' is disabled by the active --tool-filter configuration.`).',
      '',
      '## Step 4: Verify Disk Persistence & File Watcher',
      '',
      '1. When testing against an isolated temporary `--config <path>` file (never host `mcp_config.json` or `memory-journal.config.json`), confirm `toolFilter`, `briefingEntries`, and `briefingGraph` persisted to disk, edit `briefingEntries` to `10` externally, wait for hot-reload, verify `memory://briefing` reflects the update, and clean up the temporary config file.',
      '2. In live host sessions without a disposable `--config` file, verify disk persistence and rapid external file-watcher hot-reload via `tests/unit/config-and-project-tools.test.ts` and `tests/e2e/config-parsing.spec.ts`.',
      '',
      '## Step 5: Restore Baseline Configuration',
      '',
      '1. Restore the live server back to baseline by calling `update_configuration({ use_test_db: true, briefing_graph: true, tool_filter: "full", briefing_entries: 10 })`.',
      '2. Read `memory://health` (`toolFilter.filterString === "full"`, `enabledCount: 110`) and `memory://briefing` (10 entries, graph pivots active), and call `list_projects({ use_test_db: true })` to confirm `-admin` tools are re-enabled.',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `update_configuration` applies `tool_filter`, `briefing_entries`, and `briefing_graph` dynamically and rejects invalid/out-of-range inputs with `VALIDATION_ERROR`',
      '- `memory://briefing` reflects `briefing_entries: 5` and legacy `Graph` row when `briefing_graph: false`',
      '- `memory://health` confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 93`) and excluded admin tools fail with `TOOL_DISABLED`',
      '- Disk persistence and file-watcher hot-reload verified safely (via isolated temp `--config` or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`, without touching host config files)',
      '- Baseline configuration (`tool_filter: "full"`, `briefing_graph: true`, `briefing_entries: 10`) restored and verified via `memory://health` (`enabledCount: 110`)'
    ].join('\n');
    fixedContent = fixedContent.replace(/## Verification Requirements[\s\S]*$/, body);
  }
  if (file === 'test-core-crud-create.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Create, read, update, and delete entry operations \(24 core tools — CRUD subset\)\./,
      '**Scope:** Entry creation, optional metadata persistence, and strict input validation (`create_entry`, with `get_github_context` pre-check for `issueUrl` auto-population).'
    );
    const crudCreateBody = [
      '## Phase 2: Entry CRUD Operations',
      '',
      '### 2.1 Create Entry',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on valid writes (unregistered `"test-ws"` requires `project_number`; omitting `project_number` on `"test-ws"` exercises the `Create No Project` rejection).',
      '> - `PreToolUse` / client schema pre-validation denies omitted, blank, or `"*"` top-level `workspace_id` on `create_entry`; verify omitted `workspace_id` (`create_entry({})`), explicit blank/non-string `workspace_id` with registered `project_number` / `MCP_WORKSPACE_ID`, type mismatches (`content: true`, `content: ["array"]`), and `--no-agent-healing` strict enum rejections via `tests/handlers/strict-project-blocking.test.ts`, `tests/handlers/tool-handler-coverage.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, and `tests/e2e/numeric-coercion.spec.ts`.',
      '> - Permanently delete all disposable personal entries afterward (`batch_delete_entries(..., permanent: true)` / `delete_entry(..., permanent: true)`, including any `"memory-journal-mcp"` entry created for `issueUrl auto-pop`) AND permanently remove any `share_with_team: true` copy from Team DB (`team_batch_delete_entries(..., permanent: true)`), confirming `S1–S17` and baseline `18` tags in `"test-ws"` remain intact.',
      '',
      '| Test                          | Command/Action                                                                                                                                                             | Expected Result                                                                                                                                                  |',
      '| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Minimal create                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Test entry")`                                                                                        | Returns `{ success: true, id, entry }`                                                                                                                           |',
      '| Full create                   | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "planning", tags: ["test"], impact_score: 0.4, trust_score: 0.9, validation_status: "passed")` | Entry created with metadata and tags                                                                                                                             |',
      '| With GitHub linking           | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", issue_number: <N>)`                                                                            | Entry links `issueNumber: <N>` (`issueUrl` remains `null` on unregistered `"test-ws"`)                                                                           |',
      '| issueUrl auto-pop             | `get_github_context(repo: "memory-journal-mcp")` then `create_entry(workspace_id: "memory-journal-mcp", project_number: 5, content: "...", issue_number: <N>)` (omit `issue_url`) | `issueUrl` auto-populated from registered repo info (`https://github.com/neverinfamous/memory-journal-mcp/issues/<N>`); unregistered `"test-ws"` blocks CWD auto-pop |',
      '| Invalid entry_type            | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid")`                                                                       | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types under `--no-agent-healing`) |',
      '| Invalid significance          | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", significance_type: "invalid")`                                                                | `{ success: true, entry: { significanceType: null, tags: ["significance:invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types under `--no-agent-healing`) |',
      '| With PR fields                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "PR test", pr_number: 67, pr_status: "merged")`                                                       | Entry created with `prNumber: 67`, `prStatus: "merged"` persisted                                                                                                |',
      '| With workflow fields          | `create_entry(workspace_id: "test-ws", project_number: 999, content: "CI test", workflow_run_id: 123, workflow_name: "CI", workflow_status: "completed")`                  | Entry created with all workflow fields persisted                                                                                                                 |',
      '| With project_owner            | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", project_owner: "neverinfamous")`                                                               | Entry created with `projectOwner: "neverinfamous"` persisted                                                                                                     |',
      '| Explicit auto_context         | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Explicit context", auto_context: "{\\"commits\\":[\\"abc1234\\"]}")`                                  | Entry created with serialized `autoContext` JSON                                                                                                                 |',
      '| share_with_team               | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Shared entry", share_with_team: true)`                                                               | Entry in personal DB + team DB; response has `sharedWithTeam: true`, `author` (clean up both personal and team copies)                                           |',
      '| Default Type                  | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Type omitted")`                                                                                      | `entryType` defaults to `"personal_reflection"`                                                                                                                  |',
      '| Unrecognized Fields           | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", random_field: "ignore_me")`                                                                    | Structured `VALIDATION_ERROR` rejecting unrecognized key (`Unrecognized key: "random_field"`)                                                                    |',
      '| Blank / control-char & bounds | `create_entry(workspace_id: "test-ws", project_number: 999, ...)` with `content: ""`, `tags: ["   "]`, `tags: ["bad\\u0001tag"]`, `tags: ["bad\\ntag"]`, `pr_status: "invalid"`, `pr_number: "abc"`, `pr_number: 0`, `impact_score: 1.5` (plus blank `workspace_id` via Vitest/E2E) | Structured `VALIDATION_ERROR` rejecting each invalid input without `-32602` leakage                                                                              |',
      '| Create No Project             | `create_entry(workspace_id: "test-ws", content: "No project test")` (unregistered workspace without `project_number`)                                                      | Fails with `VALIDATION_ERROR` (`"Missing or unresolvable project_number..."`); omitted `workspace_id` / `{}` covered via `strict-project-blocking.test.ts` and `zod-sweep.spec.ts` (note: active `DEFAULT_WORKSPACE_ID` / `DEFAULT_PROJECT_NUMBER` or CWD `projectRegistry` resolves omitted scope) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `create_entry` persists all optional fields (`tags`, `pr_number`/`pr_status`, `workflow_*`, `projectOwner`, `autoContext`, default `entryType: "personal_reflection"`).',
      '- `create_entry` with `share_with_team: true` creates entries in both personal and team DBs (`sharedWithTeam: true`, `author`).',
      '- `create_entry` auto-heals invalid `entry_type`/`significance_type` under default `agentHealing` (`entryType: "other"` / `significanceType: null` + tag) and rejects them with `VALIDATION_ERROR` listing valid enum values when `--no-agent-healing` is set.',
      '- `create_entry` with `issue_number` auto-populates `issueUrl` for registered workspaces (`memory-journal-mcp`, `project_number: 5`) after `get_github_context` while leaving `issueUrl: null` on unregistered `"test-ws"`.',
      '- `create_entry` rejects `.strict()` unrecognized keys, empty `content`, blank/control-character `tags`, blank/non-string `workspace_id`, invalid field bounds/coercions, and unresolvable project scope (`VALIDATION_ERROR`) without `-32602` leakage.',
      '- All disposable personal and team test entries are permanently cleaned up, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 2: Entry CRUD Operations[\s\S]*$/, crudCreateBody);
  }
  if (file === 'test-core-crud-read.md') {
    if (!fixedContent.includes('Use disposable entries')) {
      fixedContent = fixedContent.replace(
        /### 2\.2 Read & Update\r?\n\r?\n\| Test/,
        [
          '### 2.2 Read & Update',
          '',
          '> [!NOTE]',
          '> Use disposable entries (`project_number: 999`, `workspace_id: "test-ws"`) for `<N>`, `<N_new>`, and `<test_id>` so `S1–S17` seed fixtures remain intact; link `<N>` to a seed entry (e.g., via `relationships`) to verify `include_relationships`, and clean up disposable entries afterward.',
          '',
          '| Test',
        ].join('\n')
      );
    }
    fixedContent = fixedContent.replace(
      /\| Update invalid type\s*\| `update_entry\(workspace_id: "test-ws", entry_id: <N>, entry_type: "invalid"\)`\s*\| Structured error listing valid enum values\s*\|/,
      '| Update invalid type       | `update_entry(workspace_id: "test-ws", entry_id: <N>, entry_type: "invalid")`           | `{ success: true, entry: { entryType: "other", ... } }` (auto-healed under default `agentHealing` without overwriting existing tags; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| History of new entry\s*\| `get_entry_history\(workspace_id: "test-ws", entry_id: <N>\)`\s*\| Returns empty list \(0 revisions\)\s*\|/,
      '| History of new entry      | `get_entry_history(workspace_id: "test-ws", entry_id: <N_new>)` (fresh unedited entry) | Returns empty list (0 revisions)                                         |'
    );
    fixedContent = fixedContent.replace(
      /\| History after update\s*\| `update_entry\(\.\.\., content: "Changed"\); get_entry_history\(\.\.\.\)`\s*\| Returns 1 revision with `revisionId: 1` and previous content snapshot\|/,
      '| History after update      | `update_entry(workspace_id: "test-ws", entry_id: <N_new>, content: "Changed"); get_entry_history(workspace_id: "test-ws", entry_id: <N_new>)` | Returns 1 revision with `revisionId: 1` and previous content snapshot |'
    );
    fixedContent = fixedContent.replace(
      /\| Restore nonexistent\s*\| `restore_entry\(workspace_id: "test-ws", entry_id: 999999\)`\s*\| Structured error: `\{ success: false, error: "Entry 999999 not found" \}`\s*\|/,
      '| Restore nonexistent       | `restore_entry(workspace_id: "test-ws", entry_id: 999999)`                                                                              | Structured error: `{ success: false, error: "Entry 999999 not found or not deleted" }`        |'
    );
  }
  if (file === 'test-core-search-filters-part1.md' || file === 'test-core-search-filters-part2.md') {
    if (!fixedContent.includes('Use a disposable archived entry')) {
      const archivedNote =
        file === 'test-core-search-filters-part2.md'
          ? [
              '## Importance, Pagination, Highlights & Hybrid Ranking',
              '',
              '> [!NOTE]',
              '> - Use a disposable archived entry (`workspace_id: "test-ws"`, `project_number: 999`, containing `"test"`, `is_archived: true`) to verify `include_archived: false` vs `true`, and a disposable `commit-narrative` entry (`workspace_id: "test-ws"`, `project_number: 999`, `tags: ["commit-narrative"]`, `auto_context: \'{"commits":["0000000"]}\'`) to verify `exclude_tags: ["commit-narrative"]` while keeping `S1–S17` intact, then permanently delete them afterward.',
              '> - When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` to enable cross-DB team merging (`source: \'team\'`, `alsoInTeam`).',
              '',
              '| Test',
            ].join('\n')
          : [
              '## Filters',
              '',
              '> [!NOTE]',
              '> - Use a disposable archived entry (`workspace_id: "test-ws"`, `project_number: 999`, containing `"test"`, `is_archived: true`) to verify `include_archived: false` vs `true` while keeping `S1–S17` intact, then permanently delete it afterward.',
              '> - When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` to enable cross-DB team merging (`source: \'team\'`, `alsoInTeam`).',
              '',
              '| Test',
            ].join('\n');
      fixedContent = fixedContent.replace(
        /## (?:Filters|Importance, Pagination, Highlights & Hybrid Ranking)\r?\n\r?\n\| Test/,
        archivedNote
      );
    }
    fixedContent = fixedContent.replace(
      /\| Date range \+ tags\s*\| `search_by_date_range\(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", tags: \["test"\]\)`\s*\| Only entries with "test" tag in date range\s*\|/,
      '| Date range + tags     | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", tags: ["testing"])`      | Only entries with "testing" tag in date range (S6, S9)                                                                                                                                        |'
    );
    fixedContent = fixedContent.replace(
      /\| Default no overhead\s*\| `search_entries\(workspace_id: "test-ws", query: "architecture"\)`\s*\| No `importanceScore` field present on entries \(default `sort_by: 'timestamp'`\)\s*\|/,
      '| Default no overhead   | `get_recent_entries(workspace_id: "test-ws", limit: 5)` / `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")` | No `importanceScore` field present on entries (default `sort_by: \'timestamp\'`; `search_entries` always attaches `importanceScore`)                                                        |'
    );
    fixedContent = fixedContent.replace(
      /^- `search_entries` with `mode: 'auto'` correctly identifies conversational prompts and bridges keyword \+ semantic via Reciprocal Rank Fusion$/m,
      "- `search_entries` with `mode: 'auto'` routes questions to `semantic (auto)` and 3+ word multi-term queries to `hybrid (auto)` via Reciprocal Rank Fusion"
    );
    fixedContent = fixedContent.replace(
      /^- Default `sort_by` \(timestamp\) produces zero overhead — no `importanceScore` field present$/m,
      '- Default `sort_by` (timestamp) produces zero overhead on `get_recent_entries` and `search_by_date_range` — no `importanceScore` field present (`search_entries` always attaches `importanceScore`)'
    );
    fixedContent = fixedContent.replace(
      /^- Hybrid mode properly supports `ftsWeight` and `semanticWeight` dynamic biasing multipliers$/m,
      '- Hybrid mode properly supports `fts_weight` / `semantic_weight` (`ftsWeight` / `semanticWeight`) dynamic biasing multipliers'
    );
  }
  if (file === 'test-core-search-fts.md') {
    const searchFtsBody = [
      '## Phase 3: Text Search',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`search_entries`, `search_by_date_range`, `get_recent_entries`, `list_tags`) so production/team DBs remain untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.',
      '> - **Cross-DB Team Merging**: When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` (and `limit: 50` on `"test"` / `"auth*"`) so accumulated personal runs do not crowd out `source: \'team\'` hits or `alsoInTeam` on mirrored S11.',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify omitted/blank/`"*"` `workspace_id` and non-matching JSON schema types blocked before transport via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/handlers/search-tool-handlers.test.ts`, and `tests/handlers/search-fts-validation.test.ts`.',
      '',
      '| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                                                                                                 |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| FTS5 search                     | `search_entries(workspace_id: "test-ws", query: "architecture")`                                                   | ≥ 1 result — S1 and S11 both indexed; BM25 may rank S11 first; use `query: "authentication architecture"` to target S1 specifically (`degraded: false`, `searchMode: "fts (auto)"`)            |',
      '| FTS5 phrase                     | `search_entries(workspace_id: "test-ws", query: "\\"error handling\\"")`                                           | ≥ 1 result (S2) — exact phrase match only; the query param value must contain literal quotes (`"error handling"`), not JSON escape sequences                                                    |',
      '| FTS5 prefix                     | `search_entries(workspace_id: "test-ws", query: "auth*")`                                                          | ≥ 2 results (S1, S8) — matches `"authentication"`, `"authorization"`, etc.                                                                                                                      |',
      '| FTS5 boolean NOT                | `search_entries(workspace_id: "test-ws", project_number: 999, query: "deploy NOT staging", mode: "fts", limit: 50)` | Returns S3, S13 (plus team S12, S16) and excludes S5 (S5 contains `"staging"`; S11 does not contain `"deploy"`)                                                                                 |',
      '| FTS5 boolean OR                 | `search_entries(workspace_id: "test-ws", query: "deploy OR release", mode: "fts")`                                 | ≥ 2 results (S3, S4, S5 expected)                                                                                                                                                               |',
      '| FTS5 special chars (`\'`)        | `search_entries(workspace_id: "test-ws", query: "test\'s", mode: "fts")`                                            | `sanitizeFtsQuery` strips `\'` (`"tests"`) without FTS5 syntax error — Porter stemmer returns S6 plus `"test"`/`"tests"` hits (S9, S13, S14) with `degraded: false`                              |',
      '| FTS5 special chars (`%`)        | `search_entries(workspace_id: "test-ws", query: "100%", mode: "fts")`                                              | `sanitizeFtsQuery` strips `%` (`"100"`) without FTS5 syntax error — returns S6 (`degraded: false`)                                                                                              |',
      '| LIKE fallback (0-hit / punct)   | `search_entries(workspace_id: "test-ws", query: "back", mode: "fts")` (or `query: ":::"`)                          | 0-hit FTS5 / empty sanitized query falls back to substring `LIKE` (`degraded: true`, returning S8 `"feedback"` / S5 `"rollback"`)                                                               |',
      '| 2.6 Exact Match True            | `search_entries(workspace_id: "test-ws", query: "architeqture", exact_match: true)`                                | 0 results (alias maps to `fuzzy_match: false`)                                                                                                                                                  |',
      '| 2.7 Exact Match False           | `search_entries(workspace_id: "test-ws", query: "architeqture", exact_match: false)`                               | ≥ 1 results (`correctedQuery: "architecture"`; bidirectional alias maps to `fuzzy_match: true` + `auto_correct: true`)                                                                          |',
      '| Question auto-mode              | `search_entries(workspace_id: "test-ws", query: "how did we fix performance")`                                     | Auto-mode question pattern routes to `semantic (auto)` and returns S7                                                                                                                           |',
      '| Hybrid auto-mode                | `search_entries(workspace_id: "test-ws", query: "performance architecture fix")`                                   | Auto-mode 3+ word non-question query triggers `hybrid (auto)` RRF bridging FTS+Vector, returning S14/S7                                                                                         |',
      '| Forced semantic mode            | `search_entries(workspace_id: "test-ws", query: "improving performance", mode: "semantic")`                        | Bypasses FTS5, running `searchMode: "semantic"` pure vector similarity, returning S7/S10                                                                                                        |',
      '| Date range                      | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-01-31")`                  | Returns `{ success: true, entries: [...] }` array (`count: 0` when seed fixtures are outside Jan 2026)                                                                                          |',
      '| Cross-DB search                 | `search_entries(workspace_id: "test-ws", project_number: 999, query: "test", limit: 50)`                           | Results merge `source: \'personal\'` + `source: \'team\'` entries (and `alsoInTeam` on mirrored S11 via `query: "architecture", limit: 50`)                                                      |',
      '| Cross-DB date                   | `search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31")` | Results merge `source: \'personal\'` + `source: \'team\'` entries (with `alsoInTeam` on mirrored S11)                                                                                            |',
      '| Invalid date fmt                | `search_by_date_range(workspace_id: "test-ws", start_date: "Jan 1", end_date: "Jan 31")`                           | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }` with `YYYY-MM-DD` hint                                                                                          |',
      '',
      '### Strict Schema & Boundary Validation',
      '',
      '| Test                              | Command/Action                                                                                                     | Expected Result                                                                                                                                                                                 |',
      '| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Blank / strict workspace & keys   | `search_entries` & `search_by_date_range` with `workspace_id: "   "` / `""`, `unknown_key_xyz: 123` (`SearchEntriesSchema` / `SearchByDateRangeSchema` via Vitest/E2E if blocked pre-transport) | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) instead of silent CWD/default fallback                                                                |',
      '| Empty / whitespace / semantic req | `search_entries({})`, `search_entries(query: "   ")`, `search_entries(query: "", mode: "semantic")`, `search_by_date_range({})` | Structured `VALIDATION_ERROR` (query/filter required, semantic requires query, `start_date`/`end_date` required healing hint)                                                                   |',
      '| Bounds & enums                    | `search_entries` with `query` > 250 chars, `limit: 0` / `501` / `"abc"`, `project_number: 0` / `"abc"`, `fts_weight: 101`, invalid `mode`/`sort_by`/`entry_type`/`pr_status`, `cursor: "bad-cursor"`; `search_by_date_range` with `limit: 501`/`"abc"`, `sort_by: "blended"`, `start_date: "2026-02-30"`, inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`; non-string JSON schema mismatches like `query: 123` verified in `tests/e2e/stdio-transport.spec.ts`)              |',
      '',
      '---',
      '## Success Criteria',
      '- `search_entries` with `mode: \'auto\'` routes questions to `semantic (auto)` and 3+ word non-question multi-term queries to `hybrid (auto)` via Reciprocal Rank Fusion.',
      '- `search_entries` `mode: \'fts\'` phrase, prefix, and boolean operators work correctly, and `sanitizeFtsQuery` handles special characters (`\'`, `%`) without FTS5 syntax errors.',
      '- `search_entries` gracefully falls back to `LIKE` (`degraded: true`) for 0-hit FTS5 queries (e.g., mid-word substrings) and punctuation-only queries.',
      '- `search_entries` gracefully falls back to fuzzy Levenshtein matching (`fuzzy_match: true` / `exact_match: false`) when FTS yields zero results.',
      '- Cross-DB merging with `project_number: 999` includes `source: \'personal\' | \'team\'` (and `alsoInTeam` on mirrored S11) across `search_entries` and `search_by_date_range`.',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, numeric bounds, enum checks, calendar date validation, and cursor validation reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`).',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 3: Text Search[\s\S]*$/, searchFtsBody);
  }
  if (file === 'test-core-semantic.md') {
    const semanticBody = [
      '## Phase 4: Semantic Search',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`semantic_search`, `get_vector_index_stats`, `rebuild_vector_index`, `add_to_vector_index`, `get_statistics`, `get_cross_project_insights`, `get_recent_entries`, `list_tags`) so production/team DBs remain untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.',
      '> - **Workspace & Seed Scope**: Pass `workspace_id: "test-ws"` (and `project_number: 999` where cross-DB or project-scoped seed hits are checked, and `limit: 50` on `entry_id` / cross-DB checks when prior seed runs exist) so `projectRegistry` does not redirect queries away from `"test-ws"`.',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify `undefined`/blank/`"*"` `workspace_id`, `.describe()` coverage, and non-matching JSON schema types blocked before transport via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/handlers/vector-tool-handlers.test.ts`, `tests/handlers/analytics-branches.test.ts`, and `tests/handlers/semantic-analytics-validation.test.ts`.',
      '',
      '| Test                     | Command/Action                                                                                                     | Expected Result                                                                                                           |',
      '| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Vector index stats       | `get_vector_index_stats({})`                                                                                       | Shows `available: true`, `itemCount > 0`, `modelName`, `dimensions`                                                       |',
      '| Rebuild index            | `rebuild_vector_index(workspace_id: "test-ws", project_number: 999)`                                               | `success: true`, `entriesIndexed >= 0` (`0` when already auto-indexed; `get_vector_index_stats` shows `itemCount > 0`)   |',
      '| Semantic query           | `semantic_search(workspace_id: "test-ws", query: "improving performance")`                                         | ≥ 1 result — S7 (and S14/S10 at lower thresholds) semantically similar                                                    |',
      '| Related by ID            | `semantic_search(workspace_id: "test-ws", entry_id: <S7_id>, limit: 50)`                                           | Bypasses query inference natively (`entryId: <S7_id>`, excluding S7 itself; `limit: 50` includes S10 alongside S6/S9/S14) |',
      '| Custom threshold         | `semantic_search(workspace_id: "test-ws", query: "performance", similarity_threshold: 0.5)`                        | Fewer results than default threshold (`0.25`)                                                                             |',
      '| Personal filter          | `semantic_search(workspace_id: "test-ws", query: "test", is_personal: true)`                                       | Only `isPersonal: true` entries in results (`is_personal: false` isolates non-personal S3/team hits)                      |',
      '| Tags & type filters      | `semantic_search(workspace_id: "test-ws", query: "test", tags: ["testing"])` / `entry_type: "code_review"`        | Only entries matching the specified `tags` / `exclude_tags` / `entry_type` metadata filter                                |',
      '| Dates filter             | `semantic_search(workspace_id: "test-ws", query: "test", start_date: "2026-01-01")`                                | Only entries within `[start_date, end_date]` (check an older `end_date` window to verify exclusion)                       |',
      '| Hint on empty (disabled) | `semantic_search(workspace_id: "test-ws", query: "xyznonexistent", hint_on_empty: false)`                          | Returns `count: 0` with empty-result `hint` suppressed (`undefined`)                                                      |',
      '| Hint on empty / quality  | `semantic_search(workspace_id: "test-ws", query: "xyznonexistent")` & `similarity_threshold: 0.05, hint_on_empty: false` | Empty search shows threshold hint when enabled; low-similarity hits (`< 0.5`) always emit the noise quality-gate `hint`  |',
      '',
      '## Phase 4.2: Analytics & Index Management',
      '',
      '| Test                     | Command/Action                                                                                                     | Expected Result                                                                                                           |',
      '| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Stats group by month     | `get_statistics(workspace_id: "test-ws", group_by: "month")`                                                       | Periods grouped by month (`YYYY-MM`), plus `entriesByType`, `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics` |',
      '| Stats group by day       | `get_statistics(workspace_id: "test-ws", group_by: "day")`                                                         | Periods grouped by day (`YYYY-MM-DD`)                                                                                     |',
      '| Stats with dates         | `get_statistics(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")`                        | Returns `dateRange` in response; verify narrow empty window (e.g., `2026-01-01`..`2026-03-01`) yields `totalEntries: 0`    |',
      '| Stats project breakdown  | `get_statistics(project_breakdown: true)`                                                                          | Returns `projectBreakdown` array with per-project stats across `workspace_id: "*"`                                        |',
      '| Cross-project insights   | `get_cross_project_insights({})`                                                                                   | `project_count ≥ 1`, `projects` array with project `999` (`test-ws`, `entry_count ≥ 3`, `top_tags` present)               |',
      '| Insights with dates      | `get_cross_project_insights(start_date: "2026-01-01", end_date: "2026-12-31")`                                     | Date-filtered project insights (project `999` visible within active window; empty window yields `projects: []`)            |',
      '| Insights min_entries     | `get_cross_project_insights(min_entries: 1)` / `get_cross_project_insights(min_entries: 9999)`                     | `min_entries: 1` returns `>=` default (`3`); `min_entries: 9999` returns all required schema fields with `projects: []`   |',
      '| Add to vector index      | `add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: <existing_id>)`                       | `success: true`, `entryId` in response                                                                                    |',
      '| Add nonexistent to index | `add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                              | Returns `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                                    |',
      '',
      '### Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                           |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Blank / strict workspace & keys | `semantic_search`, `rebuild_vector_index`, `add_to_vector_index`, `get_statistics`, `get_cross_project_insights` with `workspace_id: ""` / `"   "`, `unknown_key_xyz: 123`; `get_vector_index_stats(unknown_key_xyz: 123)` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) instead of silent CWD fallback |',
      '| Semantic bounds & dates         | `semantic_search` with `query` > 250 chars, `query: "   "`, `tags: ["a".repeat(101)]` / `> 100` items, `limit: 0`/`501`, `similarity_threshold: -0.1`/`1.5`, `entry_id: 0`, `project_number: 0`, `start_date: "2026-02-30"`, inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`)                                            |',
      '| Vector & analytics bounds       | `add_to_vector_index` with `{}` / `entry_id: 0` / `project_number: 0` / registry mismatch; `rebuild_vector_index(project_number: 0)`; `get_statistics` with `project_number: 0` / inverted dates / `"2026-02-30"`; `get_cross_project_insights` with `min_entries: 0` / `project_number: 0` / inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (`undefined` params default cleanly on optional-arg tools)         |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `semantic_search` accepts `entry_id` (Related by ID) in lieu of `query` string',
      '- `semantic_search` incorporates metadata filtering (`tags`, `exclude_tags`, `is_personal`, `entry_type`, dates) into similarity results',
      '- `semantic_search` with custom `similarity_threshold` affects result count and low-similarity matches emit the quality-gate `hint` while `hint_on_empty: false` suppresses empty-result hints',
      '- `get_statistics` returns all 4 enhanced analytics metrics (`decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`) with correct groupings',
      '- `get_cross_project_insights` returns `project_count ≥ 1` with seed entries S7, S13, S14 present in project `999` (`test-ws` meets `min_entries: 3`)',
      '- `get_cross_project_insights` response includes `top_tags`, `first_entry`, `last_entry`, `active_days` per project and top-level `time_distribution`',
      '- `get_cross_project_insights` returns all required schema fields (including `projects: []`) when empty (tested with `min_entries: 9999`)',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, tag length/count caps, calendar date checks, and numeric bounds reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 4: Semantic Search[\s\S]*$/, semanticBody);
  }
  if (file === 'test-core-io.md') {
    const coreIoBody = [
      '## Phase 6: IO Tools',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`export_entries`, `export_markdown`, `import_markdown`, `import_external`) so `mj-production.db` and `data/` stay untouched. Pass `workspace_id: "test-ws"` on `export_entries` and `export_markdown` so `projectRegistry` does not redirect away from `S1–S14` seed fixtures.',
      '> - **IO Sandbox (`ALLOWED_IO_ROOTS`) & Cleanup**: `export_markdown` refuses OS temp directories (`os.tmpdir()`). If `ALLOWED_IO_ROOTS` excludes `/workspace/memory-journal-mcp`, substitute a throwaway folder inside an active `ALLOWED_IO_ROOTS` root (or scratch dir when inside `ALLOWED_IO_ROOTS`) and delete ALL temporary exported/imported files afterward. Isolate `invalid.md` / `dry_run: false` writes into an empty throwaway folder or `"test-io-tmp"` so `test-ws` `S1–S17` and baseline `18` tags stay untouched.',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify raw `{}` calls, non-string schema type mismatches (`output_dir: 123`, `source_dir: 123`, `source_format: 123`), 5 MB `export_entries` payload truncation (`truncated: true`), and `ALLOWED_IO_ROOTS` failures via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/io-boundaries.spec.ts`, `tests/e2e/payloads-io.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/io-validation.test.ts`, `tests/handlers/io-tools.test.ts`, and `tests/unit/entity-lookups-revisions-and-io.test.ts`.',
      '',
      '### 1. Legacy Export (`export_entries`)',
      '',
      '| Test            | Command/Action                                                                            | Expected Result                                                                               |',
      '| --------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |',
      '| Export JSON     | `export_entries(workspace_id: "test-ws", format: "json", limit: 5)`                       | JSON export with `entries` array (`count <= 5`)                                               |',
      '| Export JSON Lrg | `export_entries(workspace_id: "test-ws", format: "json", limit: 5000)`                    | JSON export (`truncated: true` if >5 MB payload exceeded; verified in `io-validation.test.ts`) |',
      '| Export markdown | `export_entries(workspace_id: "test-ws", format: "markdown", limit: 5)`                   | Markdown export with `content` string                                                         |',
      '| Export with tag | `export_entries(workspace_id: "test-ws", format: "json", tags: ["architecture"], limit: 10)` | Only entries with `"architecture"` tag returned                                              |',
      '| Export future   | `export_entries(workspace_id: "test-ws", format: "json", start_date: "2099-01-01", limit: 100)` | Returns 0 entries (date filter enforced)                                                 |',
      '| Wildcard read   | `export_entries(workspace_id: "*", format: "json", limit: 5)`                             | Read-only wildcard export succeeds across all workspaces                                      |',
      '',
      '### 2. Markdown File Orchestration (`export_markdown` & `import_markdown`)',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                                                      |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Setup temp dir          | Ensure a throwaway folder exists inside `ALLOWED_IO_ROOTS` (e.g., `<allowed_root>/test_export`)                    | Temporary directory is ready                                                                                                                         |',
      '| Basic Export Map        | `export_markdown(workspace_id: "test-ws", output_dir: "<allowed_root>/test_export", limit: 5)`                     | Outputs `exported_count` matching limit (`5`)                                                                                                        |',
      '| View Exported Node      | Read one of the exported `.md` files in `test_export`                                                              | Validates JSON frontmatter (`mj_id`, `entry_type`, `tags`, `workspace_id`, `source`) generated inside `---` fences                                   |',
      '| Import Dry Run          | `import_markdown(source_dir: "<allowed_root>/test_export", dry_run: true)`                                         | Returns structured counts (`created: 0`, `updated: 5`, `dry_run: true`)                                                                              |',
      '| Create Invalid File     | Create `invalid.md` in an isolated throwaway folder (e.g., `test_export_agg`) with YAML `type: "invalid_type"` (and test JSON `{"entry_type": "invalid_type"}` separately) | Test fixture created without mutating `test-ws`                                                                     |',
      '| Import Aggregated Error | `import_markdown(source_dir: "<allowed_root>/test_export_agg", dry_run: false)`                                    | YAML frontmatter rejects with `code: "AGGREGATE_ERROR"` and `aggregated_errors` (`[{ message, file }]`); JSON invalid `entry_type` rejects with transactional `VALIDATION_ERROR` |',
      '| Path Traversal Defense  | `export_markdown(output_dir: "../../etc/passwd")`, `import_markdown(source_dir: "../../etc/passwd")`               | Structured `PATH_TRAVERSAL` error rejecting `..` and out-of-root paths                                                                               |',
      '',
      '### 3. External Tool Orchestration (`import_external`)',
      '',
      '| Test                     | Command/Action                                                                                     | Expected Result                   |',
      '| ------------------------ | -------------------------------------------------------------------------------------------------- | --------------------------------- |',
      '| Import External Notion   | `import_external(source_dir: "<allowed_root>/test_export", source_format: "notion", dry_run: true)` | Returns structured count of items |',
      '| Import External Obsidian | `import_external(source_dir: "<allowed_root>/test_export", source_format: "obsidian", dry_run: true)` | Returns structured count of items |',
      '| Import External Logseq   | `import_external(source_dir: "<allowed_root>/test_export", source_format: "logseq", dry_run: true)` | Returns structured count of items |',
      '',
      '### 4. Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                           |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Blank / wildcard workspace      | Pass `workspace_id: ""` / `"   "` across all 4 IO tools; pass `workspace_id: "*"` to `export_markdown`, `import_markdown`, `import_external` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / wildcard write rejection)                    |',
      '| Missing required / whitespace   | Call `{}` on `export_markdown`, `import_markdown`, `import_external`; pass `output_dir: "   "` / `source_dir: "   "` | Structured `VALIDATION_ERROR` (no raw `-32602` leakage)                                                                   |',
      '| Type mismatches, aliases & keys | Pass `limit: "abc"` / `0` / `5001` (`501` on file IO), `start_date: "2026-02-30"`, `start_date > end_date`, `source_format: "invalid"`, `output_dir` + conflicting `path`, and `unknown_key_xyz: 123` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` without silent alias swallowing                   |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `export_markdown` reliably targets `ALLOWED_IO_ROOTS` directories (refusing `os.tmpdir()` and `..` / out-of-root paths with structured security errors) and generates JSON-frontmattered `.md` files.',
      '- `import_markdown` gracefully executes dry-run detection parsing (`dry_run: true`) and returns structured `AGGREGATE_ERROR` with `aggregated_errors` (`[{ "message": "...", "file": "..." }]`) on file parse failures and `VALIDATION_ERROR` on invalid `entry_type`.',
      '- `import_external` gracefully handles Notion, Obsidian, and Logseq formats parsing and dry runs.',
      '- `StrictWorkspaceIdSchema`, non-whitespace directory paths, conflicting alias rejection, `.strict()` unknown keys, date/calendar checks, and numeric bounds reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`).',
      '- Large JSON exports return `truncated: true` to prevent memory exhaustion when the payload exceeds 5MB (`tests/handlers/io-validation.test.ts`), and all temporary export/import folders are removed.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 6: IO Tools[\s\S]*$/, coreIoBody);
  }
  if (file === 'test-integrity-part1.md') {
    const integrityPart1Body = [
      '## Phase 12.1: Data Integrity Verification (Part 1)',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`create_entry`, `get_entry_by_id`, `update_entry`, `get_entry_history`, `get_recent_entries`, `search_entries`, `search_by_date_range`, `list_tags`, `merge_tags`, `delete_entry`) so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.',
      '> - **Workspace & Project Scope**: Pass `workspace_id: "test-ws"` and `project_number: 999` on every `create_entry` in `"test-ws"` (unregistered `"test-ws"` requires `project_number`), and pass `workspace_id: "test-ws"` on `update_entry`, `get_entry_history`, `merge_tags`, `list_tags`, and `delete_entry` so active `projectRegistry` CWD defaults do not redirect operations away from `"test-ws"`.',
      '> - **Payload Size & HTTP Transport Verification**: When host output-token or repetition guards block emitting `50,000`–`100,001`-character inline strings in Direct MCP calls, verify `50,000`-char acceptance, `50,001`/`100,001`-char `VALIDATION_ERROR` rejections, and `> 1 MB` HTTP `413 Payload Too Large` handling via `tests/e2e/boundary.spec.ts` and `tests/e2e/security.spec.ts`.',
      '',
      '### 12.1.1 Round-Trip Fidelity',
      '',
      'Create disposable entries (`workspace_id: "test-ws"`, `project_number: 999`) with specific data, then read them back to verify nothing is lost or mutated.',
      '',
      '| Test                   | Create Action                                                                                                                                                                                                                     | Read-Back Verification                                                        |',
      '| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |',
      '| All fields persist     | `create_entry(workspace_id: "test-ws", project_number: 999, content: "RT1", entry_type: "technical_note", tags: ["rt-test"], pr_number: 42, pr_status: "open", workflow_run_id: 100, workflow_name: "CI", workflow_status: "completed", is_personal: false)` | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify every field matches exactly |',
      '| Unicode content        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "日本語テスト 🎉 Ñoño — em dash")`                                                                                                                            | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify content is byte-identical |',
      '| Long content           | `create_entry(workspace_id: "test-ws", project_number: 999, content: <10,000+ char string>)`                                                                                                                                      | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify content length matches |',
      '| 12.6 Bad Expected Version | `update_entry(workspace_id: "test-ws", entry_id: <history_id>, content: "bad version", expected_version: 9999)`                                                                                                                 | Fails with `VERSION_CONFLICT` (version mismatch)                              |',
      '| 12.7 Revision Eviction | Update `<history_id>` 12 times (`workspace_id: "test-ws"`) to produce 12 revisions, then `get_entry_history(workspace_id: "test-ws", entry_id: <history_id>)`                                                                    | Returns ≤10 revisions (oldest evicted). The first two snapshot contents are no longer present. |',
      '| Multiline content      | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Line 1\\nLine 2\\nLine 3")`                                                                                                                                  | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — verify newlines preserved |',
      '| HTML-like content      | `create_entry(workspace_id: "test-ws", project_number: 999, content: "<script>alert(\'xss\')</script>")`                                                                                                                           | `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` — content stored as-is (no sanitization of journal content) |',
      '| Update preserves unset | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Original", tags: ["a","b"])` then `update_entry(workspace_id: "test-ws", entry_id: N, content: "Updated")`                                                  | `get_entry_by_id(workspace_id: "test-ws", entry_id: N)` — tags still `["a","b"]`, only content changed |',
      '',
      '### 12.1.2 Boundary Values',
      '',
      '> [!NOTE]',
      '> **Payload Limit Details:** `MAX_CONTENT_LENGTH` is **50,000** characters (`> 50,000` returns structured `VALIDATION_ERROR`). The Express HTTP JSON body limit is **1 MB** (`> 1 MB` returns `413 Payload Too Large` over Streamable HTTP `/mcp` with `mcp-session-id`, verified in `tests/e2e/security.spec.ts`), and `50,000` / `50,001` / `100,001`-char content boundaries are automated in `tests/e2e/boundary.spec.ts`.',
      '',
      '| Test                   | Command/Action                                                                                   | Expected Result                                                        |',
      '| ---------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |',
      '| Max content length     | `create_entry(workspace_id: "test-ws", project_number: 999, content: <50,000 char string>)` (or `tests/e2e/boundary.spec.ts`) | Entry created successfully (50k chars)                                 |',
      '| Content above max      | `create_entry(workspace_id: "test-ws", project_number: 999, content: <50,001 / 100,001 char string>)` (or `tests/e2e/boundary.spec.ts`) | Structured validation error (`<= 50000 characters`)                    |',
      '| Empty tags array       | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: [])`          | Entry created with empty tags                                          |',
      '| Single-char tag        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["a"])`       | Entry created — verify tag stored and retrievable via `list_tags(workspace_id: "test-ws")` |',
      '| Max limit on recent    | `get_recent_entries(workspace_id: "test-ws", limit: 500)`                                        | Returns ≤ 500 entries                                                  |',
      '| Over max limit         | `get_recent_entries(workspace_id: "test-ws", limit: 501)`                                        | Structured validation error (`limit: Too big`)                         |',
      '| Negative limit         | `get_recent_entries(workspace_id: "test-ws", limit: -1)`                                         | Structured validation error (`limit: Too small`)                       |',
      '| Limit = 1              | `get_recent_entries(workspace_id: "test-ws", limit: 1)`                                          | Returns exactly 1 entry                                                |',
      '| Search with max limit  | `search_entries(workspace_id: "test-ws", query: "test", limit: 500)`                             | Returns ≤ 500 entries                                                  |',
      '| Date at epoch boundary | `search_by_date_range(workspace_id: "test-ws", start_date: "1970-01-01", end_date: "1970-01-02")` | Returns 0 entries (no crash)                                           |',
      '| Future date range      | `search_by_date_range(workspace_id: "test-ws", start_date: "2099-01-01", end_date: "2099-12-31")` | Returns 0 entries (no crash, no false results)                         |',
      '',
      '### 12.1.3 Tag Operations Integrity',
      '',
      '| Test                           | Command/Action                                                                                                                                                     | Expected Result                                                                    |',
      '| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |',
      '| Merge consolidation count      | Create disposable entries (`workspace_id: "test-ws", project_number: 999`) with `tag-a` / `tag-b`, call `merge_tags(workspace_id: "test-ws", source_tag: "tag-a", target_tag: "tag-b")`, verify `entriesUpdated` | `entriesUpdated` equals the number of entries that had `tag-a`                     |',
      '| Source tag deleted after merge | Create disposable entries (`workspace_id: "test-ws", project_number: 999`) with `old` / `new`, call `merge_tags(workspace_id: "test-ws", source_tag: "old", target_tag: "new")` then `list_tags(workspace_id: "test-ws")` | `"old"` no longer in tag list                                                      |',
      '| Target tag has combined count  | After merge, `list_tags(workspace_id: "test-ws")`                                                                                                                  | `"new"` count equals sum of old source + old target counts                         |',
      '| Case normalization             | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["CamelCase"])`, verify with `get_entry_by_id(workspace_id: "test-ws", entry_id: <id>)` | Tag is automatically normalized to lowercase `"camelcase"`                         |',
      '| Tag with spaces                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["tag with spaces"])`                                                           | Entry created and tag retrievable (spaces convert to hyphens: `"tag-with-spaces"`) |',
      '| Duplicate tags in array        | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", tags: ["dup", "dup"])`                                                                | Entry created — duplicates either deduplicated or stored as-is                     |',
      '',
      '---',
      '',
      '## Cleanup',
      '',
      'After testing, permanently delete all disposable entries created during Phase 12.1 (`delete_entry(workspace_id: "test-ws", entry_id: N, permanent: true, use_test_db: true)`) and verify `list_tags(workspace_id: "test-ws", use_test_db: true)` matches the `18` baseline tags with `S1–S17` intact.',
      '',
      '| Cleanup Step       | Command/Action                                                                                     |',
      '| ------------------ | -------------------------------------------------------------------------------------------------- |',
      '| Purge test entries | Call `delete_entry(workspace_id: "test-ws", entry_id: N, permanent: true, use_test_db: true)` for all test IDs |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All field round-trips preserve data exactly (content, tags, PR fields, workflow fields, project number, isPersonal)',
      '- Unicode, multiline, HTML-like, and long content stored and retrieved correctly',
      '- `update_entry` preserves unset fields (partial update semantics)',
      '- Content length boundaries enforced (`50,000` accepted; `> 50,000` rejected via Direct MCP or `tests/e2e/boundary.spec.ts`)',
      '- Limit boundaries enforced (`1`–`500` accepted, `501` rejected, `-1` rejected)',
      '- Tag merge operations correctly consolidate counts and delete source',
      '- Disposable test entries permanently deleted, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 12\.1: Data Integrity Verification \(Part 1\)[\s\S]*$/, integrityPart1Body);
  }
  if (file === 'test-integrity-part2.md') {
    const integrityPart2Body = [
      '## Phase 12.2: Data Integrity Verification (Part 2)',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`create_entry`, `get_entry_by_id`, `link_entries`, `delete_entry`, `add_to_vector_index`, `search_entries`, `semantic_search`, `search_by_date_range`, `get_statistics`, `export_entries`, `get_recent_entries`, `list_tags`) so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.',
      '> - **Workspace & Project Scope**: Create disposable entries with `workspace_id: "test-ws"`, `project_number: 999`, and `tags: []` (unregistered `"test-ws"` requires `project_number`, and `tags: []` preserves baseline tag counts). Pass `workspace_id: "test-ws"` on `link_entries`, `get_entry_by_id`, `delete_entry`, `add_to_vector_index`, `search_entries`, `semantic_search`, `search_by_date_range`, `get_statistics`, `export_entries`, `get_recent_entries`, and `list_tags` so active `projectRegistry` CWD defaults do not redirect operations away from `"test-ws"` (which otherwise causes `RESOURCE_NOT_FOUND` on `link_entries` or false `0`-entry passes on empty CWD workspaces in `testDb`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify omitted/blank/`"*"` `workspace_id`, `{}` empty payloads, non-string JSON schema mismatches (`from_entry_id: "abc"`, `start_date: 123`, `limit: "abc"`), and `-32602`-free wire boundaries via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-relationships.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/e2e/io-boundaries.spec.ts`, and `tests/handlers/relationship-validation.test.ts`.',
      '',
      '### 12.2.1 Relationship Integrity',
      '',
      'Create two disposable entries `A` and `B` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`), then verify:',
      '',
      '| Test                        | Command/Action                                                                                                     | Expected Result                                                        |',
      '| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |',
      '| Link persists after re-read | `link_entries(workspace_id: "test-ws", from_entry_id: A, to_entry_id: B, relationship_type: "references")` then `get_entry_by_id(workspace_id: "test-ws", entry_id: A)` | `relationships` array includes the link                                |',
      '| Duplicate link detection    | Link `A→B` twice with `workspace_id: "test-ws"` and same `relationship_type: "references"`                         | Second call returns `duplicate: true` (`message: "Relationship already exists"`) |',
      '| Reverse link allowed        | `link_entries(workspace_id: "test-ws", from_entry_id: B, to_entry_id: A, relationship_type: "references")` after `A→B` exists | Succeeds — reverse direction is a separate relationship                |',
      '| All relationship types      | Link `A→B` (`workspace_id: "test-ws"`) with each type: `references`, `implements`, `blocked_by`, `resolved`, `caused` | All 5 succeed and persist on `get_entry_by_id(workspace_id: "test-ws", entry_id: A)` |',
      '| Link to soft-deleted entry  | Soft-delete `B` (`delete_entry(workspace_id: "test-ws", entry_id: B, expected_version: 1, permanent: false)`), then `link_entries(workspace_id: "test-ws", from_entry_id: A, to_entry_id: B)` (and non-duplicate `relationship_type: "evolves_from"`) | Structured error (`RESOURCE_NOT_FOUND`, `Entry not found: B`)          |',
      '',
      '### 12.2.2 Search Isolation After Delete',
      '',
      '| Test                       | Command/Action                                                                                                     | Expected Result                                                        |',
      '| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |',
      '| FTS5 isolation             | Create disposable entry `C` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`) with unique term, confirm `search_entries(workspace_id: "test-ws", query: "<term>", mode: "fts")` finds it, soft-delete `C`, then search with `mode: "fts"` and `mode: "hybrid"` | Deleted entry does NOT appear in results                               |',
      '| Semantic isolation         | Call `add_to_vector_index(workspace_id: "test-ws", entry_id: C)` and confirm `semantic_search(workspace_id: "test-ws", query: "<content>", similarity_threshold: 0.1)` finds `C`, soft-delete `C`, then re-run `semantic_search` | Deleted entry does NOT appear in semantic results                      |',
      '| Date range isolation       | Confirm `search_by_date_range(workspace_id: "test-ws", start_date: "<YYYY-MM-DD>", end_date: "<YYYY-MM-DD>")` finds `C`, soft-delete `C`, then re-run `search_by_date_range` over date | Deleted entry does NOT appear in date range results                    |',
      '| Permanent delete isolation | Create disposable entry `D` (`workspace_id: "test-ws"`, `project_number: 999`, `tags: []`), call `add_to_vector_index(workspace_id: "test-ws", entry_id: D)`, permanently delete (`delete_entry(workspace_id: "test-ws", entry_id: D, expected_version: 1, permanent: true)`), then search (`search_entries` `fts` & `hybrid`, `semantic_search`, `search_by_date_range`, `get_entry_by_id`) | Entry completely absent from all search methods (`RESOURCE_NOT_FOUND` on `get_entry_by_id`) |',
      '',
      '### 12.2.3 Filter Enforcement (Implementation Bug Detection)',
      '',
      '> [!CAUTION]',
      '> These tests detect **silent filter ignored** bugs — where a handler accepts filter params but ignores them.',
      '',
      '| Test                                 | Command/Action                                                                                                     | Expected Result                                                        |',
      '| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |',
      '| `get_statistics` date filter         | Confirm unfiltered `get_statistics(workspace_id: "test-ws")` has `totalEntries > 0`, then call `get_statistics(workspace_id: "test-ws", start_date: "2099-01-01", end_date: "2099-12-31")` | ⚠️ Returns `totalEntries: 0` with `dateRange`. If returns all, handler ignores date filter |',
      '| `export_entries` tag filter          | Confirm unfiltered `export_entries(workspace_id: "test-ws", format: "json", limit: 5)` returns entries, then call `export_entries(workspace_id: "test-ws", format: "json", tags: ["nonexistent-tag-xyz"], limit: 100)` | Returns `count: 0`, `entries: []`. If returns all, filter is ignored   |',
      '| `export_entries` date filter         | `export_entries(workspace_id: "test-ws", format: "json", start_date: "2099-01-01", limit: 100)`                    | Returns `count: 0`, `entries: []`. If returns all, date filter is ignored |',
      '| `search_by_date_range` with filters  | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "nonexistent_type")` | Structured `VALIDATION_ERROR` rejecting the invalid enum value         |',
      '| `get_recent_entries` personal filter | `get_recent_entries(workspace_id: "test-ws", limit: 100, is_personal: true)` vs `is_personal: false`               | Results are mutually exclusive (`isPersonal: true` vs `isPersonal: false`) |',
      '',
      '### 12.2.4 Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                     | Expected Result                                                        |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |',
      '| Strict keys & workspace scope   | Pass `unknown_key_xyz: 123` to `link_entries`, `export_entries`, `get_recent_entries`, `get_statistics`, `search_by_date_range`, plus `workspace_id: "   "` / `"*"` on `link_entries` | Fails closed with structured `VALIDATION_ERROR` (never raw `-32602`)   |',
      '| Domain, date & length bounds    | Self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`, `> 2000`-char `description` on `link_entries`; `entry_types: ["nonexistent_type"]` & `limit: 5001` on `export_entries`; `limit: 501` on `get_recent_entries`; inverted dates (`2026-12-31`..`2026-01-01`) across `search_by_date_range`, `get_statistics`, `export_entries` (plus `{}` & non-string types via `stdio-transport.spec.ts` / `zod-sweep.spec.ts`) | Every invalid call returns structured `VALIDATION_ERROR` without `-32602` leakage |',
      '',
      '---',
      '',
      '## Cleanup',
      '',
      'After testing, permanently delete all disposable entries created during Phase 12.2 (`delete_entry(workspace_id: "test-ws", entry_id: N, expected_version: 1, permanent: true, use_test_db: true)`) and verify `list_tags(workspace_id: "test-ws", use_test_db: true)` and `get_recent_entries(workspace_id: "test-ws", limit: 15, use_test_db: true)` confirm `S1–S17` and the `18` baseline tags in `"test-ws"` stay intact.',
      '',
      '| Cleanup Step       | Command/Action                                                                                             |',
      '| ------------------ | ---------------------------------------------------------------------------------------------------------- |',
      '| Purge test entries | Call `delete_entry(workspace_id: "test-ws", entry_id: N, expected_version: 1, permanent: true, use_test_db: true)` for all test IDs |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Soft-deleted entries excluded from FTS5 (`fts` & `hybrid`), semantic, and date range search results',
      '- Permanently deleted entries completely absent from all search methods and `get_entry_by_id`',
      '- Filter enforcement validated (`get_statistics`, `export_entries`, `search_by_date_range`, `get_recent_entries`) — no silent filter ignored bugs',
      '- All relationship types (`references`, `implements`, `blocked_by`, `resolved`, `caused`) persist and are queryable, duplicate/reverse/soft-deleted rules hold, and `.strict()` / numeric / date / length bounds reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage',
      '- Disposable test entries permanently deleted, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 12\.2: Data Integrity Verification \(Part 2\)[\s\S]*$/, integrityPart2Body);
  }
  if (file === 'test-tool-group-search-part2.md') {
    const searchPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`cross_team_search`, `get_vector_index_stats`, `list_deleted_entries`, `create_entry`, `search_entries`, `semantic_search`, `delete_entry`, `list_tags`). Pass `workspace_id: "test-ws"` and `project_number: 999` on `cross_team_search` (required when `projectRegistry` is active) and disposable `create_entry`/`delete_entry` calls, then permanently delete any disposable entry (`delete_entry(..., permanent: true)`) so `S1–S17` seed fixtures, baseline `18` tags, and pre-existing soft-deleted entries stay intact.',
      '> - **Unavailable Vector & Client/`PreToolUse` Pre-Validation**: When live `memory://health` / `get_vector_index_stats` reports `available: true`, verify the unavailable-vector fallback (`available: false`, `CONFIGURATION_ERROR`) via `tests/handlers/vector-tool-handlers.test.ts`, `tests/handlers/handler-error-branches.test.ts`, and `tests/handlers/search-part2-validation.test.ts`. Verify any client/`PreToolUse`-blocked payloads and raw MCP wire behavior (`-32602`-free) via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/e2e/payloads-team-happy.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/cross-team-search.test.ts`, `tests/handlers/search-tool-handlers.test.ts`, and `tests/unit/audit-pass89-hardening.test.ts`.',
      '',
      '| Tool                     | Happy Path                                                                               | Domain Error Test                                                                                                                                      | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                      |',
      '| ------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |',
      '| `cross_team_search`      | Query configured team DBs (`query: "auth"`, `workspace_id: "test-ws", project_number: 999` -> `searched_dbs` + `team_db` labels; `sort_by: "importance"` returns descending `importanceScore` via live + unit tests) | `limit: 0` / `501`, `query: "   "`, `workspace_id: ""` / `"   "`, `team_dbs: ["nonexistent"]`, `sort_by: "invalid_sort"`, `start_date: "Jan 1"`, `end_date: "2026-02-30"`, inverted dates, missing/mismatched `project_number` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`query` required; `zod-sweep` / `stdio-transport`) | `limit: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                   |',
      '| `get_vector_index_stats` | Inspect live vector index (`available: true`, `itemCount > 0`, `modelName`, `dimensions`) | Unavailable vector backend -> `{ success: false, available: false, code: "CONFIGURATION_ERROR" }` (verified via Vitest when live vector index is active) | Should succeed (`available: true`, `itemCount > 0`)                      | `workspace_id: 123` / `"alpha"` / `"*"` & `unknown_key_xyz: 123` (`VALIDATION_ERROR` + healing hint)   |',
      '| `list_deleted_entries`   | List soft-deleted (`workspace_id: "test-ws", project_number: 999` after soft-deleting disposable probe; `"*"` / `" * "` searches all workspaces) | `limit: 0` / `501`, `offset: -1`, `project_number: 0`, blank `workspace_id` / `workspaceId: "   "`, conflicting `workspace_id`/`workspaceId` or `project_number`/`projectNumber` (`VALIDATION_ERROR`) | Should succeed (defaults: `limit: 50`, `offset: 0`)                      | `limit: "abc"`, `offset: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`)  |',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                       | Action                                                                                                                               | Verification                                                                                                                          |',
      '| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Soft Delete Isolation      | Verify `list_deleted_entries` lists a soft-deleted disposable entry (`workspace_id: "test-ws"`, `project_number: 999`, `delete_entry(permanent: false)`), check `search_entries` & `semantic_search`, then run `delete_entry(..., permanent: true)` | Soft-deleted entry appears in `list_deleted_entries`, is hidden from `search_entries` and `semantic_search`, and permanent cleanup leaves `S1–S17`, baseline `18` tags, and baseline `list_deleted_entries` intact. |',
      '| Blank Scope & Strict Check | Call `cross_team_search` and `list_deleted_entries` with `workspace_id: ""` / `"   "` and `unknown_key_xyz: 123`, `query: "   "` on `cross_team_search`, plus `workspace_id: 123` / `unknown_key_xyz: 123` on `get_vector_index_stats` | Every invalid call fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) without silent CWD fallback or raw `-32602` leakage. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Zod boundary limits prevent crashes across `cross_team_search`, `get_vector_index_stats`, and `list_deleted_entries` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, non-whitespace `query`, `.strict()` unknown keys, and numeric bounds).',
      '- Invalid and inverted dates (`"Jan 1"`, `"2026-02-30"`, `start_date > end_date`) return structured `VALIDATION_ERROR` responses.',
      '- No raw `-32602` responses across live MCP or Vitest/Playwright transport checks.',
      '- Invalid `sort_by` value returns structured Zod `VALIDATION_ERROR`.',
      '- Valid `sort_by: \'importance\'` returns entries with `importanceScore` field sorted descending.',
      '- Disposable soft-delete probe entry is permanently deleted (`permanent: true`), leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, searchPart2Body);
  }
  if (file === 'test-tool-group-analytics-part1.md') {
    const analyticsPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP `get_statistics` call (`workspace_id: "test-ws"`, `project_number: 999` for seeded `S1–S14` telemetry; `project_breakdown: true` auto-expands to `workspace_id: "*"` when `workspace_id`/`project_number` are omitted) so production/team DBs stay untouched.',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block non-string JSON schema mismatches (`start_date: 123`, `end_date: 123`, `workspace_id: 123`) and restricted `workspace_id` values before transport. Verify raw MCP wire handling (`-32602`-free) via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/handlers/semantic-analytics-validation.test.ts`, `tests/handlers/analytics-branches.test.ts`, and `tests/unit/cms04-rem-healing-2026-11-28.test.ts`.',
      '',
      'For every tool, you must explicitly confirm that Domain Errors return a structured `{success: false}` json object, and **NEVER** surface as raw MCP `-32602` error frames.',
      '',
      '| Tool             | Happy Path                                                                               | Domain Error Test                                                                                                                                      | Zod Empty Param (`{}`)                               | Zod Type Mismatch                                                                                        |',
      '| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |',
      '| `get_statistics` | Fetch stats (`workspace_id: "test-ws", project_number: 999`, `group_by`: `"day"` / `"week"` / `"month"`, `project_breakdown: true`) | Inverted dates (`start_date > end_date`), `"2026-02-30"`, `"invalid-date"`, `group_by: "invalid"`, `project_number: 0` / `"abc"`, blank `workspace_id: ""` / `"   "`, conflicting `group_by: "day"` + `period: "month"`, `timeframe: "invalid"` (`VALIDATION_ERROR`) | Should succeed (defaults: `group_by: "week"`)        | `start_date: 123` (`stdio-transport` / `semantic-analytics-validation`), `timeframe: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Date Ignorance Bug**: Ensure `get_statistics` with invalid dates (`"invalid-date"`, `"2026-02-30"`) returns `VALIDATION_ERROR`, and narrow/future date limits (`start_date: "2099-01-01", end_date: "2099-12-31"`) return `totalEntries: 0` with `dateRange` rather than silently ignoring date limits.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                             | Action                                                                                                                               | Verification                                                                                                                               |',
      '| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |',
      '| Date Filter Enforcement          | Call `get_statistics` with `workspace_id: "test-ws"` and `start_date: "2099-01-01", end_date: "2099-12-31"` vs a matching historical window | Future window returns `totalEntries: 0` with `dateRange`; historical window subsets `totalEntries` accurately (`<=` unfiltered total).      |',
      '| Group By & Synonym Healing       | Call `get_statistics` with `group_by`: `"day"` / `"week"` / `"month"`, `group_by: "daily"`, `group_by: "type"`, `timeframe: "daily"`, and `project_breakdown: true` | `daily` / `timeframe: "daily"` resolve to `groupBy: "day"`; `type` resolves to `groupBy: "week"` (with `entriesByType`); `project_breakdown` returns `projectBreakdown`. |',
      '| Strict Scope, Conflicts & Bounds | Call `get_statistics` with `workspace_id: "   "`, `project_number: 0` / `-1` / `"abc"`, `unknown_key_xyz: 123`, `timeframe: 123`, `timeframe: "invalid"`, `group_by: "day"` + `period: "month"`, plus `start_date: 123` via Vitest/E2E | Every invalid, conflicting, or unknown-key call returns structured `{ success: false, code: "VALIDATION_ERROR" }` (never raw `-32602`).     |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_statistics` returns structured stats (`totalEntries`, `entriesByType`, `entriesByPeriod`, `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`, `relationshipBreakdown`, and optional `projectBreakdown` / `dateRange`).',
      '- All invalid, conflicting, and out-of-bounds inputs return structured handler errors (`VALIDATION_ERROR`) without raw MCP `-32602` exceptions.',
      '- Date boundary and `group_by` / synonym healing conditions behave as specified.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, analyticsPart1Body);
  }
  if (file === 'test-tool-group-analytics-part2.md') {
    const analyticsPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP `get_cross_project_insights` call (omitting both `workspace_id` and `project_number` auto-expands to `workspace_id: "*"`; pass `workspace_id: "test-ws"`, `project_number: 999` for seeded `S7`/`S13`/`S14` telemetry) so production/team DBs stay untouched.',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block non-string JSON schema mismatches (`start_date: 123`, `end_date: 123`, `workspace_id: 123`) and restricted `workspace_id` values (`""`, `"   "`, `"*"`) before transport. Verify raw MCP wire handling (`-32602`-free) via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/handlers/semantic-analytics-validation.test.ts`, `tests/handlers/analytics-branches.test.ts`, `tests/unit/audit-pass27.test.ts`, `tests/unit/audit-pass83-codemode-and-cli.test.ts`, and `tests/unit/audit-pass86-hardening.test.ts`.',
      '',
      'For every tool, you must explicitly confirm that Domain Errors return a structured `{success: false}` json object, and **NEVER** surface as raw MCP `-32602` error frames.',
      '',
      '| Tool                         | Happy Path                                                                               | Domain Error Test                                                                                                                                      | Zod Empty Param (`{}`)                                          | Zod Type Mismatch                                                                                        |',
      '| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |',
      '| `get_cross_project_insights` | Fetch cross-project insights (`{}`, `workspace_id: "test-ws", project_number: 999`, `start_date`/`end_date`, `min_entries: 1` / `"1"` / `9999`) | Inverted dates (`start_date > end_date`), `"2026-02-30"`, `"invalid-date"`, `""`, `min_entries: 0` / `-1` / `1.5` / `"abc"`, `project_number: 0` / `-1` / `"01"` / `"abc"` / `""` / registry mismatch (`workspace_id: "memory-journal-mcp", project_number: 999`), blank `workspace_id: ""` / `"   "`, `query` / `limit` (`VALIDATION_ERROR`) | Should succeed (defaults: `min_entries: 3`, `workspace_id: "*"`) | `start_date: 123` (`stdio-transport` / `semantic-analytics-validation`), `min_entries: "abc"` / `true`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Date Ignorance Bug**: Ensure `get_cross_project_insights` with invalid dates (`""`, `"invalid-date"`, `"2026-02-30"`, `start_date > end_date`) returns `VALIDATION_ERROR`, and narrow/future date limits (`start_date: "2099-01-01", end_date: "2099-12-31"`) return `project_count: 0`, `projects: []` rather than silently ignoring date limits.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                | Action                                                                                                                               | Verification                                                                                                                               |',
      '| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |',
      '| Date Filter Enforcement             | Call `get_cross_project_insights` with `workspace_id: "test-ws"` and `start_date: "2099-01-01", end_date: "2099-12-31"` vs historical/single-day windows | Future window returns `project_count: 0`, `projects: []`; historical/single-day windows subset `entry_count` and `top_tags` accurately.     |',
      '| Threshold, Empty Schema & Scope Pair| Call `get_cross_project_insights` with `min_entries: 1` / `"1"` / `9999`, `workspace_id: "nonexistent-ws"`, `project_number: "999"` / `"memory-journal-mcp"` | Empty results include all schema fields (`project_count: 0`, `total_entries: 0`, `projects: []`, `inactive_projects: []`, `time_distribution: []`, `message`); string positive ints coerce cleanly. |',
      '| Strict Scope, Anti-Hallucination & Bounds | Call `get_cross_project_insights` with `min_entries: 0`/`-1`/`1.5`/`"abc"`, `project_number: 0`/`-1`/`"01"`/`"abc"`/`""`, `workspace_id: "memory-journal-mcp", project_number: 999`, `query`/`limit`, `unknown_key_xyz: 123`, plus `workspace_id: "   "` & `start_date: 123` via Vitest/E2E | Every invalid, conflicting, or unknown-key call returns structured `{ success: false, code: "VALIDATION_ERROR" }` (never raw `-32602`).     |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_cross_project_insights` returns `project_count >= 1` (`test-ws` / project `999` with `entry_count >= 3`, `top_tags`, `first_entry`, `last_entry`, `active_days`, `inactive_projects`, `inactiveThresholdDays: 7`, `time_distribution`) and returns full schema fields with `projects: []` when empty.',
      '- All invalid, conflicting, anti-hallucination (`query`/`limit`), and out-of-bounds inputs return structured handler errors (`VALIDATION_ERROR`) without raw MCP `-32602` exceptions.',
      '- Date boundary enforcement (`start_date`/`end_date` filtering and invalid/inverted date rejection) and `min_entries` / `project_number` coercions behave as specified.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, analyticsPart2Body);
  }
  if (file === 'test-tool-group-backup-part2.md') {
    const backupPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Seed & Backup Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`backup_journal`, `list_backups`, `restore_backup`, `cleanup_backups`, `export_entries`) so production DBs and `data/backups` stay untouched. Before running `restore_backup` with `confirm: true` on `testDb`, take fresh `testDb` backups first so `test-ws` `S1–S17` seed entries stay intact, then remove temporary test backup files in `data/test/backups-test-test` afterward (`list_backups({ use_test_db: true }).total === 0`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify raw MCP `{}` calls, JSON schema type mismatches, lock/rollback recovery, and restore sidecar cleanup via `tests/e2e/payloads-backup.spec.ts`, `tests/e2e/payloads-backup-restore.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/handlers/backup-branches.test.ts`, `tests/database/sqlite-adapter-backup.test.ts`, and `tests/unit/param-normalizers.test.ts`.',
      '',
      '| Tool              | Happy Path                                                                                             | Domain Error Test                                                                                                                                             | Zod Empty Param (`{}`)                               | Zod Type Mismatch                                                                                         |',
      '| ----------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |',
      '| `cleanup_backups` | Prune older `testDb` snapshots (`keep_count: 1` / `"3"` -> `deletedCount`, `keptCount`)                | `keep_count: 0` / `-1` / `1001` (`VALIDATION_ERROR`), conflicting aliases (`keep: 2, limit: 10`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                 | Should succeed (default `keep_count: 5`)             | `keep_count: "abc"` / `""` / `1.5` / `true` (`VALIDATION_ERROR`)                                          |',
      '| `restore_backup`  | Restore `testDb` from fresh snapshot with `confirm: true` (`revertedChanges`, `previousEntryCount`)    | `filename: "../escape.db"` / `"%2e%2e%2fescape.db"` / `"C:escape.db"` / `"bad\\nname.db"` / `"   "` (immediate `VALIDATION_ERROR` even without `confirm`), `confirm: false` on valid name (`VALIDATION_ERROR` requiring `confirm: true`), `nonexistent.db` + `confirm: true` (`RESOURCE_NOT_FOUND` with no orphan `pre_restore_*`), `"backup.txt"` / `"CON.db"` (`VALIDATION_ERROR`), conflicting aliases (`path: "a.db", file: "b.db"`) | `VALIDATION_ERROR` (`filename` required; `zod-sweep`) | `filename: 123` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                         |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Cleanup Count Limitation**: `cleanup_backups(keep_count: 0)` and `keep_count: -1` / `1001` / `1.5` / `"abc"` reject with structured `VALIDATION_ERROR`, while `keep_count: "3"` coerces to `3` and `{}` defaults to `keep_count: 5`.',
      '- **Restore Path Safety & Confirmation Order**: Unsafe filenames (`../escape.db`, encoded `%2e%2e%2f`, `:`, control characters, whitespace-only `"   "`) reject immediately with `VALIDATION_ERROR` even when `confirm` is omitted or `false`, while valid-format filenames with `confirm: false` reject with `VALIDATION_ERROR` requiring `confirm: true`, and missing `.db` backups with `confirm: true` return `RESOURCE_NOT_FOUND` without creating orphan `pre_restore_*` snapshots.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                  | Action                                                                                                                               | Verification                                                                                                                          |',
      '| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Restore Round-Trip & Retention Prune  | Call `restore_backup` (`confirm: true`) on one of 2 fresh `testDb` snapshots (`backup_journal`), verify `pre_restore_*` creation, then call `cleanup_backups` (`keep_count: 1`) | `restore_backup` returns `revertedChanges`; `cleanup_backups` deletes the 2 oldest backups (`deletedCount: 2, keptCount: 1`); `S1–S17` intact. |',
      '| Strict Aliases & Error Bounds         | Call `restore_backup` (`path` + `file`) and `cleanup_backups` (`keep` + `limit`) with conflicting aliases and `.strict()` unknown keys | Conflicting aliases are never silently swallowed; every invalid call returns structured `{ success: false, code: "VALIDATION_ERROR" }`. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `cleanup_backups` enforces integer bounds (`1..1000`), defaults `{}` to `keep_count: 5`, coerces valid integer strings (`"3"`), and rejects `0`, negatives, floats, `"abc"`, conflicting aliases, and unknown `.strict()` keys with structured `VALIDATION_ERROR`.',
      '- `restore_backup` rejects malicious, traversal, control-character, whitespace-only, non-`.db`, Windows-reserved, empty `{}`, type-mismatched (`filename: 123`), conflicting-alias, and `.strict()` unknown-key inputs with structured `VALIDATION_ERROR`, enforces `confirm: true`, and returns `RESOURCE_NOT_FOUND` for missing files without creating orphan `pre_restore_*` snapshots.',
      '- `test-ws` `S1–S17` seed entries remain intact and `data/test/backups-test-test` is cleaned up (`list_backups({ use_test_db: true }).total === 0`).',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, backupPart2Body);
  }
  if (file === 'test-errors-prompts.md') {
    if (!fixedContent.includes('clean up any disposable entries')) {
      fixedContent = fixedContent.replace(
        /Every tool must return `\{success: false, error, code, category, suggestion, recoverable\}` for errors — \*\*never raw MCP exceptions\*\*\. Verify the pattern across representative tools from each group\./,
        [
          'Every tool must return `{success: false, error, code, category, suggestion, recoverable}` for errors — **never raw MCP exceptions**. Verify the pattern across representative tools from each group.',
          '',
          '> [!NOTE]',
          '> Under default `agentHealing`, invalid `entry_type` values auto-heal to `entryType: "other"` + tag `["invalid"]`; test `content: ""` (or pass `--no-agent-healing`) for `VALIDATION_ERROR`, and clean up any disposable entries created by auto-healing (`delete_entry(..., permanent: true)` / `team_batch_delete_entries(..., permanent: true)`) so `S1–S17` remain intact.',
        ].join('\n')
      );
    }
    fixedContent = fixedContent.replace(
      /\| \*\*core\*\*   \| `create_entry`\s*\| `entry_type: "invalid"`\s*\| `success:false`, `code:"VALIDATION_ERROR"`, `category:"validation"`, enum in error \|/,
      [
        '| **core**   | `create_entry`                               | `workspace_id: "test-ws", project_number: 999, content: ""`                 | `success:false`, `code:"VALIDATION_ERROR"`, `category:"validation"` |',
        '| **core**   | `create_entry`                               | `workspace_id: "test-ws", project_number: 999, content: "x", entry_type: "invalid"` | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |',
      ].join('\n')
    );
    fixedContent = fixedContent.replace(
      /\| \*\*admin\*\*  \| `update_entry`\s*\| `entry_id: 999999, content: "x"`\s*\| `success:false`, `code:"RESOURCE_NOT_FOUND"`, `recoverable:true`\s*\|/,
      '| **admin**  | `update_entry`                         | `workspace_id: "test-ws", entry_id: 999999, content: "x"` | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `recoverable:true`                   |'
    );
    fixedContent = fixedContent.replace(
      /\| \*\*admin\*\*  \| `batch_update_entries`\s*\| `updates: \[\{ entry_id: 999999, content: "x" \}\]`\s*\| `success:false`, `code:"AGGREGATE_ERROR"`, `aggregatedErrors` array returned\s*\|/,
      '| **admin**  | `batch_update_entries`                       | `workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: 999999, content: "x" }]` | `success:false`, `code:"AGGREGATE_ERROR"`, `aggregated_errors` array returned |'
    );
    fixedContent = fixedContent.replace(
      /\| \*\*backup\*\* \| `restore_backup`\s*\| `filename: "nonexistent\.db"`\s*\| `success:false`, `code:"RESOURCE_NOT_FOUND"`, `details\.resourceType`\s*\|/,
      '| **backup** | `restore_backup`                             | `filename: "nonexistent.db", confirm: true`                                 | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `details.resourceType` |'
    );
    fixedContent = fixedContent.replace(
      /\| \*\*github\*\* \| `get_github_issue`\s*\| `issue_number: 999999`\s*\| `success:false`, `code:"RESOURCE_NOT_FOUND"`, `category:"resource"`\s*\|/,
      '| **github** | `get_github_issue`                           | `repo: "memory-journal-mcp", issue_number: 999999`                          | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `category:"resource"` |'
    );
    fixedContent = fixedContent.replace(
      /\| \*\*team\*\*   \| `team_create_entry\(workspace_id: "test-ws"\)` \| `entry_type: "invalid"`\s*\| `success:false`, `code:"VALIDATION_ERROR"`, enum listed in error\s*\|/,
      [
        '| **team**   | `team_create_entry(workspace_id: "test-ws")` | `project_number: 999, content: ""`                                          | `success:false`, `code:"VALIDATION_ERROR"`, `category:"validation"` |',
        '| **team**   | `team_create_entry(workspace_id: "test-ws")` | `project_number: 999, content: "x", entry_type: "invalid"`                  | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |',
      ].join('\n')
    );
  }

  // Fix legacy hallucinated note in admin tests (add to standardDir loop)
  fixedContent = fixedContent.replace(/> \*\*Note:\*\* `?registerProject`? is an Admin method but is intentionally exposed exclusively via Code Mode API[^\n]*\n(?:> [^\n]*\n)*/g, '');

  fixedContent = fixFormatting(fixedContent);
  
  // Fix double workspace_id in test-workspace-isolation.md
  fixedContent = fixedContent.replace(/team_create_entry\(workspace_id: "alpha", content: "Team alpha plan", workspace_id: "test-ws"\)/g, 'team_create_entry(workspace_id: "alpha", content: "Team alpha plan")');
  if (file === 'test-workspace-isolation.md') {
    if (!fixedContent.includes('unregistered workspaces, pass `project_number: 999`')) {
      fixedContent = fixedContent.replace(
        /## Phase 17: Workspace Isolation\r?\n\r?\n### 17\.1 Workspace Initialization/,
        [
          '## Phase 17: Workspace Isolation',
          '',
          '> [!NOTE]',
          '> - Because `"alpha"` and `"beta"` are unregistered workspaces, pass `project_number: 999` on `create_entry`, `team_create_entry`, and `team_search` (and verify `create_entry` / `team_create_entry` / `team_search` reject unregistered workspaces without `project_number` with `VALIDATION_ERROR`). Sharing `project_number: 999` across `"alpha"`, `"beta"`, and `"test-ws"` verifies strict `workspace_id` tenant isolation even within the same `project_number`.',
          '> - Permanently delete disposable `"alpha"` and `"beta"` entries afterward (`delete_entry(..., permanent: true)` and `team_batch_delete_entries(..., permanent: true)`) so `S1–S17` seed fixtures remain intact.',
          '',
          '### 17.1 Workspace Initialization',
        ].join('\n')
      );
    }
    fixedContent = fixedContent.replace(
      /\| Create in Alpha \| `create_entry\(workspace_id: "alpha", content: "Initial research on neural networks for NLP\."\)` \| `success: true`, entry created with `workspaceId: "alpha"` \|/,
      '| Create in Alpha | `create_entry(workspace_id: "alpha", project_number: 999, content: "Initial research on neural networks for NLP.")` | `success: true`, entry created with `workspaceId: "alpha"`, `projectNumber: 999` |'
    );
    fixedContent = fixedContent.replace(
      /\| Create in Beta \| `create_entry\(workspace_id: "beta", content: "Quarterly financial projections for Q3\."\)` \| `success: true`, entry created with `workspaceId: "beta"` \|/,
      '| Create in Beta | `create_entry(workspace_id: "beta", project_number: 999, content: "Quarterly financial projections for Q3.")` | `success: true`, entry created with `workspaceId: "beta"`, `projectNumber: 999` |'
    );
    fixedContent = fixedContent.replace(
      /\| Team create \| `team_create_entry\(workspace_id: "alpha", content: "Team alpha plan"\)` \| Entry created in alpha team DB \|/,
      '| Team create | `team_create_entry(workspace_id: "alpha", project_number: 999, content: "Team alpha plan")` | Entry created in alpha team DB (`workspaceId: "alpha"`, `projectNumber: 999`) |'
    );
    fixedContent = fixedContent.replace(
      /\| Team search \| `team_search\(workspace_id: "beta", query: "alpha"\)` \| Returns 0 entries \|/,
      '| Team search | `team_search(workspace_id: "beta", project_number: 999, query: "alpha")` | Returns 0 entries |'
    );
  }
  if (file === 'test-core-admin-backup.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Backup and restore operations (`backup_journal`, `list_backups`, `cleanup_backups`, `restore_backup`).'
    );
    const backupBody = [
      '### 5.2 Backup & Restore',
      '',
      '> [!NOTE]',
      '> To verify `revertedChanges.entries` alongside `revertedChanges.tagMerges`, create a disposable entry after `test-backup` before running `restore_backup(filename: "test-backup.db", confirm: true)` (the restore reverts the disposable entry so `S1–S17` stay intact), and clean up temporary test backup files afterward.',
      '',
      '| Test                  | Command/Action                                              | Expected Result                                                                                    |',
      '| --------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |',
      '| Create backup         | `backup_journal(name: "test-backup")`                       | Backup file created with `success`, `filename`, `path`, `sizeBytes`                                |',
      '| Auto-named backup     | `backup_journal`                                            | Backup created with auto-generated timestamped name                                                |',
      '| List backups          | `list_backups`                                              | Shows backup files with metadata including `path` field                                            |',
      '| Cleanup backups       | `cleanup_backups(keep_count: 5)`                            | Deletes old backups beyond the 5 most recent (or reports `deletedCount: 0` when ≤ 5 exist)         |',
      '| Backup path traversal | `backup_journal(name: "../../etc/passwd")`                  | Structured error: `{ success: false, error: "..." }` with `code: "PATH_TRAVERSAL"`                 |',
      '| Restore backup        | `restore_backup(filename: "test-backup.db", confirm: true)` | Restores + `revertedChanges` field (`tagMerges`, and `entries` when entry count changed)           |',
      '| Restore nonexistent   | `restore_backup(filename: "nonexistent.db", confirm: true)` | Structured error: `{ success: false, error: "Backup not found: ...", code: "RESOURCE_NOT_FOUND" }` |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `backup_journal` creates named and auto-named backups with `success`, `filename`, `path`, and `sizeBytes`',
      '- `list_backups` returns backup metadata including `path` and `backupsDirectory`',
      '- `cleanup_backups(keep_count: 5)` enforces retention count cleanly',
      '- `backup_journal` rejects names containing path traversal characters (`../`) with structured `PATH_TRAVERSAL` errors',
      '- `restore_backup` restores from `"test-backup.db"` with `confirm: true`, returning `revertedChanges`',
      '- `restore_backup` with nonexistent filename returns structured `RESOURCE_NOT_FOUND` error (`"Backup not found: ..."`) without creating orphan `pre_restore_*` snapshots',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 5\.2 Backup & Restore[\s\S]*$/, backupBody);
  }
  if (file === 'test-core-admin-batch.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Batch operations and database lifecycle maintenance (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `run_auto_prune`, `optimize_database`).'
    );
    const batchBody = [
      '### 5.3 Batch Operations',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on batch calls (unregistered `"test-ws"` requires `project_number`; `PreToolUse` also requires concrete top-level `workspace_id` on `batch_*` calls).',
      '> - Keep `S1–S17` seed fixtures intact: run `run_auto_prune` with `dry_run: true` and `optimize_database` with `dry_run: true`, and permanently delete disposable batch entries afterward (`batch_delete_entries(..., permanent: true)`).',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Batch Create            | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "B1" }, { content: "B2" }])` | `{ success: true, count: 2, entries: [...] }` with two created entries and `indexStatuses`                               |',
      '| Batch Create Limit      | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items])`                          | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "entries: Too big: expected array to have <=50 items" }` |',
      '| Batch Create No Project | `batch_create_entries(workspace_id: "test-ws", entries: [{ content: "No project" }])`                              | `{ success: false, code: "VALIDATION_ERROR" }` with `"project_number is required..."` (or item `workspace_id: ""` / `"*"` rejection) |',
      '| Batch Update            | `batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1" }, { entry_id: <id2>, content: "U2" }])` | `{ success: true, count: 2, updated: [...], notFound: [], indexStatuses: [...] }`                                        |',
      '| Batch Delete Atomic Abort | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, 999999])`                 | `{ success: false, code: "RESOURCE_NOT_FOUND", notFound: [999999] }` — aborts atomically before deleting `<id1>`         |',
      '| Batch Delete            | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>])`                    | `{ success: true, count: 2, deleted: [<id1>, <id2>], notFound: [], permanent: false }` (clean up with `permanent: true` afterward) |',
      '| Run Auto Prune          | `run_auto_prune(workspace_id: "test-ws", project_number: 999, dry_run: true)`                                      | `{ success: true, archivedCount, prunedCount, hardDeletedCount, dryRun: true }`                                          |',
      '| Optimize Database       | `optimize_database(target: "personal", vacuum: "auto", freelist_threshold: 0.1, dry_run: true)`                    | `{ success: true, dryRun: true }`, `integrityOk`, `foreignKeysOk`, and page/freelist metrics                             |',
      '| Optimize Invalid Thresh | `optimize_database(freelist_threshold: 1.5)`                                                                       | Structured `VALIDATION_ERROR` (`freelist_threshold: Too big: expected number to be <=1`)                                |',
      '| Strict Unknown Keys     | `batch_create_entries` / `batch_update_entries` / `batch_delete_entries` / `run_auto_prune` / `optimize_database` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `batch_create_entries` creates multiple entries cleanly, enforces the max 50 limit (`VALIDATION_ERROR`), and rejects missing/unregistered project scope or blank `workspace_id` (`VALIDATION_ERROR`)',
      '- `batch_update_entries` updates multiple entries and returns `{ success: true, count, updated, notFound }`',
      '- `batch_delete_entries` aborts atomically on missing IDs (`RESOURCE_NOT_FOUND`) and soft-deletes multiple entries when all IDs exist (followed by `permanent: true` cleanup)',
      '- `run_auto_prune` executes cleanly (`dry_run: true` preserving `S1–S17` seed fixtures) returning `archivedCount`, `prunedCount`, and `hardDeletedCount`',
      '- `optimize_database` executes `dry_run: true` returning integrity/FK/WAL/freelist stats and rejects invalid `freelist_threshold` values (`VALIDATION_ERROR`)',
      '- `.strict()` unknown-key validation rejects unrecognized fields across batch and lifecycle tools (`VALIDATION_ERROR`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 5\.3 Batch Operations[\s\S]*$/, batchBody);
  }
  if (file === 'test-core-admin-system.md') {
    fixedContent = fixedContent.replace(
      /# Re-Test memory-journal-mcp — Admin System \(Tags, Config, Audit\)/,
      '# Re-Test memory-journal-mcp — Admin System (Tags & Audit)'
    );
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Tag management, entry export, and backup\/restore operations\./,
      '**Scope:** Tag management and audit log search (`list_tags`, `merge_tags`, `search_audit_log`).'
    );
    const systemBody = [
      '## Phase 5: Admin System (Tags & Audit)',
      '',
      '### 5.1 Tags',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on tag/entry calls (unregistered `"test-ws"` requires `project_number` on `create_entry`, and omitting `workspace_id` resolves to the server CWD workspace instead of `"test-ws"`).',
      '> - Preserve `S1–S17` seed fixtures and baseline tags: permanently delete the disposable `"Test tag merge"` entry afterward (`delete_entry(..., permanent: true)`) and verify cleanup via `get_entry_by_id` and `list_tags`.',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| List tags               | `list_tags(workspace_id: "test-ws", project_number: 999)`                                                          | Returns all `"test-ws"` tags with usage counts                                                                           |',
      '| Create source tag       | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Test tag merge", tags: ["test-old"])`        | Creates `"test-old"` tag on disposable entry (pre-req)                                                                   |',
      '| Merge tags              | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-old", target_tag: "test-new")`         | `{ success: true, sourceTag: "test-old", targetTag: "test-new", entriesUpdated: 1, sourceDeleted: true }`               |',
      '| Verify merge            | `list_tags(workspace_id: "test-ws", project_number: 999)` + `search_entries(workspace_id: "test-ws", project_number: 999, query: "Test tag merge")` | `"test-old"` gone, `"test-new"` exists, disposable entry now has `"test-new"` tag                                        |',
      '| Merge same tag          | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-new", target_tag: "test-new")` (and `"TEST-NEW"`) | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "Source and target tags must be different" }` |',
      '| Merge nonexistent       | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "nonexistent-xyz", target_tag: "x")`         | Structured `RESOURCE_NOT_FOUND`: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "Tag not found: nonexistent-xyz" }` |',
      '| Blank / control tags    | `merge_tags` with `source_tag: "   "`, `target_tag: "   "`, `source_tag: "bad\\u0001tag"`, `target_tag: "bad\\ntag"`, or `workspace_id: "   "` | Structured `VALIDATION_ERROR` (`Tag name cannot be empty or whitespace.`, `Tag names must not contain control characters`, or `workspace_id cannot be empty or whitespace.`) |',
      '| Strict unknown keys     | `merge_tags` / `list_tags` with `unknown_key_xyz: 123`                                                             | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '| Cleanup disposable      | `delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, permanent: true)` + `get_entry_by_id` + `list_tags` | Entry deleted (`get_entry_by_id` returns `RESOURCE_NOT_FOUND`), `"test-new"` gone, `S1–S17` baseline tags intact         |',
      '',
      '### 5.2 Audit Log',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Filter by tool & limit  | `search_audit_log(tool_name: "merge_tags", limit: 5)`                                                              | `{ success: true, count, results }` with sanitized/fenced audit records for recent `merge_tags` calls                    |',
      '| Filter category/status  | `search_audit_log(category: "admin", status: false, limit: 5)`                                                     | Returns failed admin audit records matching filters                                                                      |',
      '| Filter workspace & date | `search_audit_log(workspace_id: "test-ws", project_number: 999, date_range: { start: "2026-01-01", end: "2026-12-31" }, limit: 5)` | Scoped audit results with scope `warning`                                                                                |',
      '| Audit boundaries        | `search_audit_log` with `date_range: { start: "2026-12-02", end: "2026-12-01" }`, `workspace_id: "   "`, `limit: 1001`, or `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` for each invalid input                                                                     |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `merge_tags` consolidates duplicate tags correctly — verified via `list_tags` and entry re-check (followed by permanent cleanup of the disposable entry so `S1–S17` and baseline tags remain intact)',
      '- `merge_tags` rejects same-tag (including case-insensitive), blank/control-character tags, blank `workspace_id`, unknown `.strict()` keys (`VALIDATION_ERROR`), and nonexistent source tags (`RESOURCE_NOT_FOUND`: `"Tag not found: ..."`)',
      '- `search_audit_log` returns filtered audit logs (`tool_name`, `category`, `status`, `workspace_id`/`project_number`, `date_range`) and rejects inverted date ranges, blank `workspace_id`, out-of-range `limit`, and unknown `.strict()` keys (`VALIDATION_ERROR`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 7: Admin & Backup Tools[\s\S]*$/, systemBody);
  }
  if (file === 'test-core-project-admin.md') {
    const projectAdminBody = [
      '## Phase 8: Project Admin Tools',
      '',
      '### 8.1 Project Management',
      '',
      '> [!NOTE]',
      '> - `register_project`, `update_project`, and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Call `list_projects` first to record the baseline registry, use only throwaway names (`"test-proj"`, `"updated-proj"`, `"test-proj-2"`), and run `delete_project` cleanup + re-verify `list_projects` matches baseline afterward.',
      '> - When `ALLOWED_IO_ROOTS` excludes `/tmp` (e.g., Windows hosts with explicit `ALLOWED_IO_ROOTS`), `"/tmp/test-proj"` returns `VALIDATION_ERROR` (`Invalid or unsafe project path: \'/tmp/test-proj\'`); verify that rejection and substitute a throwaway path inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/test-proj`) so the CRUD lifecycle executes cleanly.',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Baseline snapshot       | `list_projects`                                                                                                    | Returns baseline `projects`, `items`, and `data` arrays so post-test restoration can be verified                         |',
      '| Register new project    | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991)`            | `{ success: true, project: { name: "test-proj", path: "...", project_number: 99991, projectName: "test-proj" } }` (no `workspace_id` field) |',
      '| List projects           | `list_projects`                                                                                                    | Returns all projects including `"test-proj"` in `projects`, `items`, and `data`                                          |',
      '| Get project             | `get_project(name: "test-proj")` and `get_project(project_number: 99991)`                                          | Returns `"test-proj"` details; mismatched `get_project(name: "test-proj", project_number: 99992)` returns `VALIDATION_ERROR` |',
      '| Update project          | `update_project(name: "test-proj", new_name: "updated-proj", absolute_path: "<allowed_root>/updated-proj", project_number: 99992)` | Project is renamed to `"updated-proj"` with updated `path` and `project_number: 99992`                   |',
      '| Delete project          | `delete_project(name: "updated-proj")`                                                                             | `{ success: true, message: "Project \'updated-proj\' deleted." }`                                                        |',
      '| Get deleted project     | `get_project(name: "updated-proj")`                                                                                | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: \'updated-proj\'" }`   |',
      '| Register duplicate      | `register_project(name: "test-proj", absolute_path: "<allowed_root>/test-proj", project_number: 99991)` twice, then `"TEST-PROJ"` and `project_number: 99991` on `"test-proj-2"` | Exact-case second call succeeds idempotently (`idempotentHint: true`); `"TEST-PROJ"` and duplicate `project_number` return `CONFLICT` (`code: "CONFLICT"`). Clean up `"test-proj"` with `delete_project`. |',
      '| Invalid project update  | `update_project(name: "ghost")`                                                                                    | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "🛠️ AUTONOMOUS HEALING: Project not found: \'ghost\'" }`          |',
      '| Boundary & path checks  | `register_project` / `update_project` with `"/tmp/test-proj"` (outside `ALLOWED_IO_ROOTS`), `"relative/path"`, `".."`, `"C:\\\\Windows\\\\System32"`, `project_number: 0` / `"abc"`, or blank/`"*"`/control-char/`>255`-char `name` | Structured `VALIDATION_ERROR` across `register_project`, `update_project`, `get_project`, and `delete_project`           |',
      '| Strict unknown keys     | `register_project` / `list_projects` / `get_project` / `update_project` / `delete_project` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `register_project` registers `"test-proj"` inside `ALLOWED_IO_ROOTS` and returns `{ success: true, project: { name, path, ... } }` (without hallucinated `workspace_id`).',
      '- `list_projects` includes `"test-proj"` while registered and matches the exact baseline after `delete_project` cleanup.',
      '- `get_project` retrieves `"test-proj"` by `name` or `project_number`, rejects mismatched `name` + `project_number` (`VALIDATION_ERROR`), and returns `RESOURCE_NOT_FOUND` after deletion.',
      '- `update_project` renames/updates registered projects cleanly and returns `RESOURCE_NOT_FOUND` for missing targets (`"ghost"`).',
      '- Exact-case duplicate `register_project` succeeds idempotently while case-insensitive name collisions and duplicate `project_number` values reject with `CONFLICT`.',
      '- Path traversal, system directories, out-of-root paths (such as `/tmp/test-proj` when excluded by `ALLOWED_IO_ROOTS`), blank/control-char/over-length names, invalid `project_number`, and `.strict()` unknown keys reject with structured `VALIDATION_ERROR`.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 8: Project Admin Tools[\s\S]*$/, projectAdminBody);
  }
  if (file === 'test-tool-group-admin-part1.md') {
    const adminPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Disposable Entries (`delete_entry`)**: Create a disposable entry (`workspace_id: "test-ws"`, `project_number: 999`) for soft-delete and Soft Delete Integrity testing so `S1–S17` seed fixtures remain intact, and permanently delete it afterward (`delete_entry(..., permanent: true)`).',
      '> - **Disk Registry & `ALLOWED_IO_ROOTS` (`delete_project`)**: `register_project` and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Record baseline `list_projects` first, register only a throwaway project using an `ALLOWED_IO_ROOTS`-valid path (`<allowed_root>/test-proj`), run `delete_project`, and confirm `list_projects` matches the exact baseline afterward.',
      '> - **IDE / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks `delete_project({ name: 123 })` (`DeleteProjectSchemaMcp.name` is `string`) and `PreToolUse` blocks `delete_entry({})` lacking `workspace_id`; test `delete_entry({ workspace_id: "test-ws" })` directly and verify raw MCP `{}` and non-string type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/unit/config-and-project-tools.test.ts`.',
      '',
      '| Tool             | Happy Path                                              | Domain Error Test                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                            |',
      '| ---------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |',
      '| `delete_entry`   | Soft delete disposable entry (`workspace_id: "test-ws"`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), mismatched `project_number` (`RESOURCE_NOT_FOUND`), blank `workspace_id` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `delete_entry({ workspace_id: "test-ws" })`) | `entry_id: "abc"` (`VALIDATION_ERROR`)                                       |',
      '| `delete_project` | Delete throwaway proj (after baseline snapshot)         | `name: "nonexistent-proj-999"` (`RESOURCE_NOT_FOUND`), `"   "` / `"*"` / control chars (`VALIDATION_ERROR`)         | `VALIDATION_ERROR` (`delete_project({})`)                                | `name: 123` (client-blocked; `VALIDATION_ERROR` over raw MCP / `stdio-transport`) |',
      '| `list_projects`  | List registered projects                                | N/A                                                                                                                 | Should succeed (defaults)                                                | `unknown_key: "abc"` (`VALIDATION_ERROR`)                                    |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Soft Delete Permanence & Concurrency (`delete_entry`)**: Verify mismatched `expected_version` returns `CONCURRENCY_ERROR`, soft-deleted entries reject a repeat `permanent: false` call with `RESOURCE_NOT_FOUND`, and `permanent: true` removes soft-deleted entries permanently.',
      '- **Forbidden Project Keys & Baseline Restoration (`delete_project`, `list_projects`)**: Verify `delete_project` rejects `"   "`, `"*"`, control characters, and `.strict()` unknown keys with `VALIDATION_ERROR`, and confirm `list_projects` matches the exact pre-test baseline (`projects`, `items`, `data`) after throwaway cleanup.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                  | Action                                                                                          | Verification                                                                                                                                                 |',
      '| --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |',
      '| Soft Delete Integrity | Soft-delete disposable entry via `delete_entry`, check standard/deleted views, then `permanent: true` | Hidden from `get_entry_by_id` (`RESOURCE_NOT_FOUND`), `get_recent_entries`, `search_entries`, and `semantic_search`; visible in `list_deleted_entries`; removed on `permanent: true`. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Administrative mutations (`delete_entry`, `delete_project`) return structured `RESOURCE_NOT_FOUND` for non-existent targets and `VALIDATION_ERROR` for empty, forbidden, or type-mismatched inputs without raw `-32602` leakage.',
      '- Soft-deleted entries are hidden from standard read/search/vector views (`get_entry_by_id`, `get_recent_entries`, `search_entries`, `semantic_search`) and disposable test entries are cleaned up via `permanent: true`.',
      '- `list_projects` succeeds with defaults, rejects `.strict()` unknown keys (`VALIDATION_ERROR`), and matches the exact pre-test baseline after throwaway `delete_project` cleanup.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, adminPart1Body);
  }
  if (file === 'test-team-analytics.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team analytics, cross-project insights, collaboration metrics, and team/insights resources (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`, `memory://team/*`, `memory://insights/*`), plus strict schema and scope boundary validation.'
    );
    const teamAnalyticsBody = [
      '### 14.8 Team Analytics',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S15–S17` (`alice`, `bob`) rather than redirecting to `"memory-journal-mcp"` / project `5` when `projectRegistry` is active.',
      '> - **Resource Read Isolation**: `read_resource` (`memory://team/recent`, `memory://team/statistics`, `memory://insights/digest`, `memory://insights/team-collaboration`) ignores `use_test_db` and reads primary DBs; treat live resource reads as read-only URI/shape/telemetry checks and verify seeded `"alice"`/`"bob"` resource enrichment and cross-author link collaboration metrics via `tests/handlers/team-analytics.test.ts`, `tests/handlers/insights-resources.test.ts`, and `tests/handlers/resource-prompt-branches.test.ts`.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `start_date: 123`, `min_entries: true`, `limit: true`, `period: 123`, `group_by: 123`) blocked before transport are verified via `tests/handlers/team-analytics.test.ts` and `tests/e2e/stdio-transport.spec.ts`.',
      '',
      '| Test             | Command/Action                                                                                     | Expected Result                                                                    |',
      '| ---------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |',
      '| Default stats    | `team_get_statistics(workspace_id: "test-ws", project_number: 999, use_test_db: true)`             | `totalEntries`, `entriesByType`, `entriesByPeriod`, `authors` array                |',
      '| Group by month   | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "month", use_test_db: true)` | `entriesByPeriod` periods grouped by month (`YYYY-MM`)                             |',
      '| Group by day     | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "day", use_test_db: true)` | `entriesByPeriod` periods grouped by day (`YYYY-MM-DD`)                            |',
      '| Author breakdown | Inspect `authors` field                                                                            | Array of `{ author, count }` including `"alice"` and `"bob"` from S15–S17          |',
      '',
      '### 14.10 Team Cross-Project Insights',
      '',
      '| Test                 | Command/Action                                                                                                                               | Expected Result                                                                                  |',
      '| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |',
      '| Default insights     | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                           | `project_count ≥ 1`, project `999` with `entry_count ≥ 3`, `top_tags` and `time_distribution`    |',
      '| Insights with dates  | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` (plus empty window `2026-01-01`..`2026-03-01` or `2099-01-01`..`2099-12-31`) | Date-filtered — project `999` visible within active window; empty window yields `project_count: 0`, `projects: []` |',
      '| Insights min_entries | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 1, use_test_db: true)` (and `"1"` string coercion) | Same or more projects than default (`min_entries: 3`)                                            |',
      '| Empty result         | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)`                        | `project_count: 0`, `total_entries: 0`, `projects: []`, `inactive_projects: []`, `time_distribution: []`, `message` present |',
      '',
      '### 14.14 Team Resources',
      '',
      '| Test             | URI                        | Expected Result                                                                                                          |',
      '| ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Recent entries   | `memory://team/recent`     | JSON with `entries` (author-enriched), `count`, `source: "team"` (live primary DB shape check + isolated DB test)        |',
      '| Statistics       | `memory://team/statistics` | `configured: true`, `totalEntries`, `authors` array, `source: "team"` (live primary DB shape check + isolated DB test)   |',
      '| Author breakdown | `memory://team/statistics` | `authors` contains `{ author: "<name>", count: N }` for each contributor (verified on seeded DB in `team-analytics.test.ts`) |',
      '',
      '### 14.15 Insights & Team Collaboration Metrics',
      '',
      '| Test                 | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Matrix structure     | `team_get_collaboration_matrix(workspace_id: "test-ws", project_number: 999, use_test_db: true)` (plus `period: "week"` / `"quarter"`) | `totalAuthors`, `totalEntries`, `authorActivity`, `crossAuthorLinks`, and `impactFactor` arrays present                  |',
      '| Matrix author        | Inspect `team_get_collaboration_matrix` result                                                                     | Authors `"alice"` and `"bob"` (from S15–S17) exist in `authorActivity` (`crossAuthorLinks`/`impactFactor` verified in `team-analytics.test.ts`) |',
      '| Digest resource      | Read `memory://insights/digest`                                                                                    | Either `{ success: true, snapshot, source }` JSON or graceful `"No digest available for the current workspace."` error   |',
      '| Team collab resource | Read `memory://insights/team-collaboration`                                                                        | `{ success: true, matrix: { totalAuthors, totalEntries, authorActivity, crossAuthorLinks, impactFactor } }`              |',
      '',
      '### 14.16 Strict Schema & Boundary Validation',
      '',
      '| Test                                  | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Blank, wildcard & registry scope      | Pass `workspace_id: ""` / `"   "`, `workspace_id: "*"` / `"default"` / `"test-ws"` without `project_number`, `workspace_id: "memory-journal-mcp", project_number: 999`, `workspace_id: "test-ws", project_number: 5`, and `project_number: 0` / `-1` / `1.5` / `"01"` / `"abc"` / `""` across all 3 tools | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |',
      '| Strict keys, bounds, dates & aliases  | Pass `unknown_key_xyz: 123` and `query: "x"` on all 3 tools; `group_by: "invalid"`, `group_by: "day", period: "month"`, `timeframe: ""` on `team_get_statistics`; `min_entries: 0`/`-1`/`1.5`/`"abc"`, `limit: 0`/`501`, `start_date: ""`/`"2026-02-30"`, inverted dates on `team_get_cross_project_insights`; `period: "invalid"`, `limit: 0`/`101`/`1.5`/`"abc"` on `team_get_collaboration_matrix` | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`); valid `session_id`, string coercions (`"999"`, `"1"`, `"10"`), and `team_get_statistics` `daily`/`timeframe` heal cleanly |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_get_statistics` returns `totalEntries`, `entriesByType`, `entriesByPeriod` (`day`/`week`/`month`), and `authors` breakdown including `"alice"` and `"bob"` in `"test-ws"` / project `999` (`use_test_db: true`).',
      '- `team_get_cross_project_insights` returns `project_count ≥ 1` with `entry_count ≥ 3`, `top_tags`, and `time_distribution`, enforces `start_date`/`end_date` & `min_entries >= 1`, and returns complete empty schema fields (`projects: []`, `message`) when empty.',
      '- `team_get_collaboration_matrix` returns `authorActivity`, `crossAuthorLinks`, and `impactFactor` for `"alice"` and `"bob"`, supports `week`/`month`/`quarter` & `session_id`, and `memory://team/*` + `memory://insights/*` resources return compliant payloads.',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, numeric bounds, calendar date validation, and per-project tenant isolation reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.8 Team Analytics[\s\S]*$/, teamAnalyticsBody);
  }
  if (file === 'test-team-crud.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team entry creation, read, search, cross-team search, and batch operations (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`), plus strict schema and scope boundary validation.'
    );
    const teamCrudBody = [
      '## Phase 14A: Team CRUD & Search',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`) so `mj-production.db` and `memory-journal-team.db` stay untouched, `S11`/`S12`/`S15–S17` seed fixtures remain isolated in `"test-ws"` / `999`, and all disposable entries created during 14.1–14.3 are permanently deleted afterward via `team_batch_delete_entries(..., permanent: true)` (leaving `S11`, `S12`, `S15–S17` and baseline `8` team tags in `"test-ws"` intact).',
      '> - **Registered Repo `issueUrl` Resolution**: Because unregistered `"test-ws"` (`project_number: 999`) deliberately blocks CWD GitHub URL auto-population (`issueUrl: null`), run the `With issue linking` check against registered repo `workspace_id: "memory-journal-mcp", project_number: 5, issue_number: 1, use_test_db: true` and permanently delete that disposable entry afterward (`team_batch_delete_entries(workspace_id: "memory-journal-mcp", project_number: 5, entry_ids: [<id>], permanent: true, use_test_db: true)`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `content: 123`, `query: 123`, `workspace_id: 123`, `entries: "abc"`, `updates: "abc"`, `entry_ids: "abc"`, `start_date: 123`) blocked before transport are verified via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/handlers/team-core.test.ts`, `tests/handlers/team-search.test.ts`, `tests/handlers/team-admin-batch.test.ts`, and `tests/handlers/cross-team-search.test.ts`.',
      '',
      '### 14.1 Team Entry Creation',
      '',
      '| Test               | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Basic create       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "Team test entry", use_test_db: true)`   | `success: true`, `entry` with `author` field auto-populated                                                              |',
      '| Explicit author    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", author: "TestBot", use_test_db: true)` | `author: "TestBot"` in response                                                                                          |',
      '| With tags          | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", tags: ["team-test"], use_test_db: true)` | Entry created with tags (`["team-test"]`)                                                                                |',
      '| With issue linking | `team_create_entry(workspace_id: "memory-journal-mcp", project_number: 5, content: "...", issue_number: 1, use_test_db: true)` | `issueUrl` auto-populated from registered repo info (unregistered `"test-ws"`/`999` keeps `issueUrl: null`; clean up afterward) |',
      '| With entry type    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "project_decision", use_test_db: true)` | `entryType: "project_decision"` set correctly                                                                            |',
      '| Invalid type       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "invalid", use_test_db: true)` | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |',
      '',
      '### 14.2 Team Batch Operations',
      '',
      '| Test              | Command/Action                                                                                                                            | Expected Result                                                                              |',
      '| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |',
      '| Team Batch Create | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "T1" }, { content: "T2" }], use_test_db: true)` | `success: true`, `count: 2`, returns `entries` array with new entry `id` and `author` fields |',
      '| Team Batch Limit  | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items], use_test_db: true)`                         | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }`               |',
      '| Team Batch Update | `team_batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1" }], use_test_db: true)` | `success: true`, `count: 1`, and `updated` array of updated entry objects                    |',
      '| Team Batch Delete | `team_batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>], use_test_db: true)`                   | `success: true`, `count: 2`, `deleted: [<id1>, <id2>]`, `permanent: false` (clean up all disposable entries at wrap-up with `permanent: true`) |',
      '',
      '### 14.3 Team Read Tools',
      '',
      '| Test                  | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| --------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Get recent            | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 5, use_test_db: true)`                       | `entries` array (each with `author`, `source: "team"`), `count`                                                          |',
      '| Default limit         | `team_get_recent(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                 | Returns up to 10 entries (default)                                                                                       |',
      '| Get recent pag. pg 1  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, use_test_db: true)`                       | Returns 2 entries and a non-empty `next_cursor`                                                                          |',
      '| Get recent pag. pg 2  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, cursor: "<next_cursor>", use_test_db: true)` | Returns next page of entries sequentially without overlap                                                                |',
      '| Search by text        | `team_search(workspace_id: "test-ws", project_number: 999, query: "team test", use_test_db: true)`                 | Matching entries with `author` field                                                                                     |',
      '| Search (archived off) | Archive one disposable entry via `team_batch_update_entries(..., is_archived: true)`, then `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: false, limit: 50, use_test_db: true)` | Excludes archived team entries from results                                                                              |',
      '| Search (archived on)  | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: true, limit: 50, use_test_db: true)` | Includes archived team entries in results                                                                                |',
      '| Search by tags        | `team_search(workspace_id: "test-ws", project_number: 999, tags: ["team-test"], use_test_db: true)`                | Tag-filtered results                                                                                                     |',
      '| Combined search       | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", tags: ["team-test"], use_test_db: true)` | Text + tag filtered results                                                                                              |',
      '| Fuzzy / auto-correct  | `team_search(workspace_id: "test-ws", project_number: 999, query: "architeqture", fuzzy_match: true, auto_correct: true, use_test_db: true)` | Returns `correctedQuery: "architecture"` with S11 hits (`team_search` is FTS5/LIKE-only; semantic vector search uses `team_semantic_search`) |',
      '| Sort by importance    | `team_search(workspace_id: "test-ws", project_number: 999, query: "standup", sort_by: "importance", limit: 5, use_test_db: true)` | Matching entries sorted by `importanceScore` descending                                                                  |',
      '| No query/tags         | `team_search(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                     | Returns recent entries (fallback to `getRecent`)                                                                         |',
      '| Missing project no.   | `team_search(query: "test", use_test_db: true)`                                                                    | `{ success: false, code: "VALIDATION_ERROR" }`                                                                           |',
      '| Cross-team search     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", use_test_db: true)`                | Searches all configured team DBs (`searched_dbs`), returns entries tagged with `team_db`                                 |',
      '| Cross-team labels     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", team_dbs: ["primary"], use_test_db: true)` | Restricts cross-team search to `searched_dbs: ["primary"]`                                                               |',
      '',
      '### 14.4 Team Entry Detail',
      '',
      '| Test             | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Get by ID        | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | `success: true`, `entry` with `author`, optional `relationships`                                                         |',
      '| With importance  | Inspect response                                                                                                   | `importance` object with `score` (0.0-1.0) and `breakdown`                                                               |',
      '| No relationships | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <id>, include_relationships: false, use_test_db: true)` | Response omits `relationships` array                                                                                     |',
      '| Nonexistent ID   | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`          | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                         |',
      '',
      '### 14.5 Team Tags',
      '',
      '| Test       | Command/Action                                                                         | Expected Result                                                                                                          |',
      '| ---------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| List tags  | `team_list_tags(workspace_id: "test-ws", project_number: 999, use_test_db: true)`      | `tags` array with `{ name, count }` per tag (omitting `project_number` when `projectRegistry` is active returns `VALIDATION_ERROR`) |',
      '| Tag counts | Inspect response                                                                       | Counts match active entries created with those tags (baseline 8 tags from S11, S12, S15–S17 plus disposable tags pre-cleanup) |',
      '',
      '### 14.6 Team Date Range Search',
      '',
      '| Test             | Command/Action                                                                                                     | Expected Result                                      |',
      '| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |',
      '| Basic date range | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` | Returns `entries` array with `author` field, `count` |',
      '| With type        | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "standup", use_test_db: true)` | Only `standup` entries returned                      |',
      '| With tags filter | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", tags: ["standup"], use_test_db: true)` | Only entries with `standup` tag                      |',
      '| Invalid date     | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "Jan 1", end_date: "Jan 31", use_test_db: true)` | Structured error with YYYY-MM-DD hint                |',
      '',
      '### 14.7 Strict Schema & Boundary Validation',
      '',
      '| Test                      | Command/Action                                                                                                     | Expected Result                                                                                                          |',
      '| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Empty, blank & strict keys | Pass `content: ""` (`team_create_entry`), `entries: []` (`team_batch_create_entries`), `updates: []` (`team_batch_update_entries`), `entry_ids: []` (`team_batch_delete_entries`), `query: "   "` / omitted `project_number` (`cross_team_search`), omitted `project_number` (`team_list_tags`), and `unknown_key_xyz: 123` across tools | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                       |',
      '| Bounds, dates & coercion  | Pass `limit: 0`/`501`/`"abc"`, conflicting `cursor` + `offset` (`team_get_recent`), `entry_id: 0`/`"abc"` (`team_get_entry_by_id`), `impact_score: 1.5` & mismatched `project_number: 5` on `"test-ws"` (`team_create_entry`), `team_dbs: ["nonexistent"]` (`cross_team_search`), `start_date: "2026-02-30"` & inverted `start_date > end_date` (`team_search_by_date_range`), and missing batch ID `999999` (`AGGREGATE_ERROR`) | Structured `VALIDATION_ERROR` / `AGGREGATE_ERROR`; string numeric coercion works cleanly and `agentHealing` heals invalid `entry_type` unless `--no-agent-healing` is set |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_create_entry` populates `author` (auto and explicit), tags, `entryType`, `issueUrl` (on registered `memory-journal-mcp` / project `5`), and heals `entry_type: "invalid"` to `"other"` + `["invalid"]` under default `agentHealing`.',
      '- `team_batch_create_entries`, `team_batch_update_entries`, and `team_batch_delete_entries` enforce `MAX_BATCH_SIZE` (`<= 50`), update/soft-delete atomically, report partial missing targets with `AGGREGATE_ERROR`, and permanently clean up all disposable test entries (`permanent: true`).',
      '- `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, and `team_search_by_date_range` enforce `project_number: 999` isolation in `"test-ws"` (`use_test_db: true`), support cursor pagination, `include_archived`, `fuzzy_match`/`auto_correct`, `sort_by`, and `team_db` labels, and preserve `S11`/`S12`/`S15–S17` and baseline `8` tags.',
      '- Strict mode (`.strict()`), numeric bounds, calendar date validation, and scope checks return structured `VALIDATION_ERROR` / `RESOURCE_NOT_FOUND` without raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 14A: Team CRUD & Search[\s\S]*$/, teamCrudBody);
  }
  if (file === 'test-team-backup.md') {
    const teamBackupBody = [
      '### 14.13 Team Backup',
      '',
      '> [!NOTE]',
      '> - **Test DB & Cleanup Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_backup`, `team_list_backups`, including scoped `{ workspace_id: "test-ws", project_number: 999 }` checks) so primary `memory-journal-team.db` stays untouched, and delete temporary `.db` backup files created in the test backups directory (`backups-team-test-*`) afterward.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `name: 123`, `workspace_id: 123`, `project_number: true`) blocked before transport are verified via `tests/handlers/team-data.test.ts` and `tests/e2e/stdio-transport.spec.ts`.',
      '',
      '| Test                       | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Named backup               | `team_backup(name: "team-test-backup", use_test_db: true)`                                                                                   | `success: true`, `filename`, `path`, `sizeBytes`                                                                 |',
      '| Auto-named backup          | `team_backup(use_test_db: true)`                                                                                                             | Backup created with auto-generated timestamped name                                                              |',
      '| List backups               | `team_list_backups(use_test_db: true)`                                                                                                       | `backups` array with metadata, `total`, `backupsDirectory`                                                       |',
      '| Scoped database-wide hints | `team_backup(workspace_id: "test-ws", project_number: 999, name: "team-test-scoped", use_test_db: true)` & `team_list_backups(...)`          | Succeeds and returns `scopeNote` (`"Database-wide team backup"` / `"Database-wide team backups"`)                |',
      '| Strict & boundary limits   | Pass `workspace_id: ""` / `"   "`, `project_number: 0` / `"01"` / `"abc"`, `unknown_key_xyz: 123`, `name: "foo\\nbar"` / `>255` chars / `"../escape"` / `"CON"` / `"%2e%2e"`, and `team_list_backups` `limit: 5` / `q: "x"` | Returns structured `VALIDATION_ERROR` or `PATH_TRAVERSAL` (`category: "validation"`; never `BACKUP_FAILED` or raw `-32602`), and `team_list_backups` names `team_list_backups` in interception errors |',
      '',
      '---',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.13 Team Backup[\s\S]*$/, teamBackupBody);
  }
  if (file === 'test-team-io.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team export and markdown interoperability (`team_export_entries`, `team_export_markdown`, `team_import_markdown`, `team_import_external`), plus strict schema, `ALLOWED_IO_ROOTS`, and scope boundary validation.'
    );
    const teamIoBody = [
      '### 14.12 Team IO & Export',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Seed Isolation**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_export_entries`, `team_export_markdown`, `team_import_markdown`, `team_import_external`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`.',
      '> - **IO Sandbox (`ALLOWED_IO_ROOTS`) & Cleanup**: Relative `"tmp_team_md"` / `"tmp_ext_md"` escapes `ALLOWED_IO_ROOTS` when server CWD is outside allowed roots, and `team_export_markdown` refuses `os.tmpdir()`. Substitute throwaway folders inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/tmp_team_md`, `<allowed_root>/tmp_ext_md`, `<allowed_root>/tmp_team_agg`), isolate `dry_run: false` writes into a disposable workspace (`"ws-team-io-probe"`, cleaning up created entries with `team_batch_delete_entries(..., permanent: true)`), and delete ALL temporary exported/imported folders afterward.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `output_dir: 123`, `source_dir: 123`, `source_format: 123`, `start_date: 123`, `workspace_id: 123`) and `5 MB` `team_export_entries` payload caps (`truncated: true`) are verified via `tests/handlers/team-io-validation.test.ts`, `tests/handlers/team-data.test.ts`, `tests/handlers/team-io-tools.test.ts`, `tests/e2e/payloads-team-happy.spec.ts`, `tests/e2e/payloads-team.spec.ts`, and `tests/e2e/stdio-transport.spec.ts`.',
      '',
      '| Test                    | Command/Action                                                                                                                               | Expected Result                                                                                                          |',
      '| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Export JSON             | `team_export_entries(workspace_id: "test-ws", project_number: 999, format: "json", limit: 5, use_test_db: true)`                             | `success: true`, `format: "json"`, `data` JSON array string (`author` enriched), `count <= 5`, `truncated: false`        |',
      '| Export markdown         | `team_export_entries(workspace_id: "test-ws", project_number: 999, format: "markdown", limit: 5, use_test_db: true)`                         | `success: true`, `format: "markdown"`, `data` string with `# Team Journal Export` and entry metadata                     |',
      '| Export filters & wild   | `team_export_entries(workspace_id: "test-ws", project_number: 999, entry_type: "project_decision", tags: ["architecture"], ...)` & `workspace_id: "*"` & `start_date: "2099-01-01"` | Filters entries cleanly; wildcard read succeeds scoped by `project_number: 999`; future window returns `count: 0`        |',
      '| IO Export markdown      | `team_export_markdown(workspace_id: "test-ws", project_number: 999, output_dir: "<allowed_root>/tmp_team_md", limit: 5, use_test_db: true)` | Generates `.md` files with JSON frontmatter (`mj_id`, `entry_type`, `author`, `tags`, `workspace_id`, `project_number`)  |',
      '| IO Import external      | Create Notion/Obsidian/Logseq fixtures in `<allowed_root>/tmp_ext_md`, run `team_import_external(workspace_id: "test-ws", project_number: 999, source_dir: "<allowed_root>/tmp_ext_md", source_format: "obsidian" | "notion" | "logseq", dry_run: true, use_test_db: true)` | Parses external knowledge base formats cleanly (`dry_run: true`, `created >= 1`)                                        |',
      '| IO Import dry run       | `team_import_markdown(workspace_id: "test-ws", project_number: 999, source_dir: "<allowed_root>/tmp_team_md", dry_run: true, use_test_db: true)` | Returns mock counts (`created: 0`, `updated: 5`, `dry_run: true`) and resolves caller `author`                           |',
      '| Import invalid & live   | Test YAML `type: "invalid_type"` (`AGGREGATE_ERROR`), JSON `entry_type: "invalid_type"` (`VALIDATION_ERROR`), plus live `dry_run: false` round-trip in disposable `"ws-team-io-probe"` followed by `team_batch_delete_entries(..., permanent: true)` | Structured error reporting without mutating `"test-ws"` `S11`/`S12`/`S15–S17`; disposable probe entry verified & deleted |',
      '| Path traversal defense  | `team_export_markdown(output_dir: "../escape", ...)`, `team_import_markdown(source_dir: "../escape", ...)`, `team_import_external(source_dir: "../escape", ...)` | Structured `PATH_TRAVERSAL` rejecting `..` and out-of-root paths                                                         |',
      '',
      '### 14.12b Strict Schema & Boundary Validation',
      '',
      '| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` across all 4 tools; `workspace_id: "*"` on markdown export/import tools; missing `project_number` for `"test-ws"`, `workspace_id: "test-ws", project_number: 5`, `workspace_id: "memory-journal-mcp", project_number: 999`, and `project_number: 0` / `"01"` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |',
      '| Empty, whitespace, bounds & keys | Call `{}` on all 4 tools; pass `output_dir: "   "` / `source_dir: "   "`, `limit: 0` / `501` (`5001` on `team_export_entries`) / `"abc"`, `start_date: "2026-02-30"`, `start_date > end_date`, `format: "yaml"`, `source_format: "invalid"`, `default_entry_type: "invalid"`, conflicting aliases (`path` / `type` / `source`), and `unknown_key_xyz: 123` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` (never raw `-32602`); string coercions (`"999"`, `"5"`) succeed cleanly |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_export_entries` exports JSON and Markdown for `"test-ws"` (`project_number: 999`, `use_test_db: true`), respects `entry_type`/`tags`/`start_date`/`end_date`/`limit` filters and wildcard read (`project_number`-scoped), and truncates >5 MB payloads (`truncated: true`).',
      '- `team_export_markdown`, `team_import_markdown`, and `team_import_external` operate cleanly inside `ALLOWED_IO_ROOTS` (refusing `..`, out-of-root paths, and `os.tmpdir()`), preserve `author` frontmatter, parse Notion/Obsidian/Logseq formats, surface `AGGREGATE_ERROR`/`VALIDATION_ERROR` on malformed files, and clean up all temporary dirs and disposable entries.',
      '- `StrictWorkspaceIdSchema`, non-whitespace directory validation, `StrictProjectNumberSchema`, `.strict()` unknown keys, conflicting alias rejection, calendar/date validation, numeric bounds, and tenant ownership checks reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.12 Team IO & Export[\s\S]*$/, teamIoBody);
  }
  if (file === 'test-team-mutations.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team entry update, soft-delete, deleted-entry listing, restore, tag merge, and permanent batch purge (`team_update_entry`, `team_delete_entry`, `team_list_deleted_entries`, `team_restore_entry`, `team_merge_tags`, `team_batch_delete_entries`), plus strict schema and scope boundary validation.'
    );
    const teamMutationsBody = [
      '### 14.7 Team Admin & Recovery',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Setup**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_create_entry`, `team_update_entry`, `team_delete_entry`, `team_list_deleted_entries`, `team_restore_entry`, `team_merge_tags`, `team_batch_delete_entries`, `team_get_entry_by_id`, `team_list_tags`). Create two disposable entries in `"test-ws"` (`project_number: 999`, `use_test_db: true`) — `<id>` for update/delete/restore/purge and `<merge_id>` tagged `["team-old"]` for `team_merge_tags` — so `S11`/`S12`/`S15–S17` seed entries stay untouched, then permanently delete both disposable entries in `14.16 Cleanup` (leaving baseline `8` team tags and seed counts intact).',
      '> - **`project_number` Omission vs. `PreToolUse`**: `Update omit project_no` omits `project_number` while passing `workspace_id: "test-ws"` (`team_update_entry` resolves `existing.projectNumber = 999`). Omitting `workspace_id` completely (`"default"` workspace lookup fallback) is blocked by host `PreToolUse` and verified via `tests/handlers/team-admin.test.ts`.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `entry_id: "abc"`, `content: 123`, `is_archived: "true"`, `expected_version: "abc"`, `limit: "abc"`, `offset: "abc"`, `source_tag: 123`, `entry_ids: "abc"`, `permanent: "true"`, `workspace_id: ""` / `"   "` / `"*"`) blocked before transport are verified via `tests/handlers/team-admin.test.ts`, `tests/handlers/team-admin-batch.test.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, and `tests/e2e/zod-sweep.spec.ts`.',
      '',
      '| Test                     | Command/Action                                                                                                     | Expected Result                                                                                              |',
      '| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |',
      '| Update content           | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, content: "Updated team content", use_test_db: true)` | `success: true`, `entry` with updated content and incremented `version`                                      |',
      '| Update omit project_no   | `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "Updated without project number parameter", use_test_db: true)` | `success: true` (falls back to existing `projectNumber: 999`; `"default"` omit-both covered in Vitest)        |',
      '| Update tags              | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, tags: ["updated-team"], use_test_db: true)` | Tags changed to `["updated-team"]` on team entry                                                             |',
      '| Update type              | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, entry_type: "technical_note", use_test_db: true)` | `entryType: "technical_note"` updated                                                                        |',
      '| Update isArchived        | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, is_archived: true, use_test_db: true)` | `isArchived: true` updated                                                                                   |',
      '| Update with version      | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <v>, content: "V2", use_test_db: true)` | `success: true`, `version` increments (`<v> + 1`)                                                            |',
      '| Update conflict          | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <stale_v>, content: "V3", use_test_db: true)` | Structured error with `code: "VERSION_CONFLICT"` and `details`                                               |',
      '| Update nonexistent       | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, content: "x", use_test_db: true)` | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |',
      '| Soft delete              | `team_delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <v>, use_test_db: true)` | `success: true`, `message` confirming soft-deletion (also verifies omitting `expected_version` succeeds)      |',
      '| List deleted entries     | `team_list_deleted_entries(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                       | Returns soft-deleted `<id>` (`deletedAt !== null`); omitting `project_number` fails with `VALIDATION_ERROR`  |',
      '| Restore entry            | `team_restore_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, use_test_db: true)`              | `{ success: true, entryId: <id>, indexStatus: "success" }`; `team_get_entry_by_id` confirms `deletedAt: null`|',
      '| Restore nonexistent      | `team_restore_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`            | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |',
      '| Delete nonexistent       | `team_delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`             | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |',
      '| Merge tags               | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "team-old", target_tag: "team-new", use_test_db: true)` | `success: true`, `entriesUpdated >= 1`, `sourceDeleted: true` (`team_get_entry_by_id(<merge_id>)` confirms `["team-new"]`) |',
      '| Merge same tag           | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "team-new", target_tag: "team-new", use_test_db: true)` | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }` (also case-insensitive `"TEAM-NEW"` -> `"team-new"`) |',
      '| Merge nonexistent source | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "nonexistent-xyz", target_tag: "x", use_test_db: true)` | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |',
      '',
      '### 14.8 Strict Schema & Boundary Validation',
      '',
      '| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` / `"*"` across mutation & list-deleted tools; `workspace_id: "test-ws", project_number: 5`; `project_number: 0`; and missing `project_number` on `team_list_deleted_entries` / `team_merge_tags` / `team_batch_delete_entries` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |',
      '| Content, tag & version guards  | `team_update_entry` with `content: ""` / `"   "`, partial session-summary overwrite (`## Context for Next Session`), `tags: [""]` / `["   "]` / `["bad\\u0001tag"]` / >100-char tag, empty update `{ entry_id, workspace_id, project_number }`, `impact_score: 1.5`, `validation_status: "invalid"`; `team_delete_entry` stale `expected_version` (`CONCURRENCY_ERROR`) & `expected_version: 0`; `team_restore_entry` on active `<id>` (`RESOURCE_NOT_FOUND`) | Rejects invalid inputs with `VALIDATION_ERROR` / `CONCURRENCY_ERROR` / `RESOURCE_NOT_FOUND` without silent tag/content wiping |',
      '| Bounds, strict keys & batch    | `team_list_deleted_entries` (`limit: 0`/`501`, `offset: -1`), `team_merge_tags` (`source_tag`/`target_tag` `"   "` / control chars / >100 chars), `team_batch_delete_entries` (`entry_ids: []` / `[0]` / 51 items, `[999999]` -> `AGGREGATE_ERROR`), `{}` (`zod-sweep.spec.ts`), and `unknown_key_xyz: 123` across all 6 tools | Every invalid call returns structured `VALIDATION_ERROR` / `AGGREGATE_ERROR` with zero raw `-32602` leakage (`stdio-transport.spec.ts`) |',
      '',
      '### 14.16 Cleanup',
      '',
      '| Test        | Command/Action                                                                                                           | Expected Result                                                                                   |',
      '| ----------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |',
      '| Purge entry | `team_batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id>, <merge_id>], permanent: true, use_test_db: true)` | Disposable test entries permanently removed; `team_list_tags` returns to baseline `8` team tags   |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_update_entry` updates content, tags, `entry_type`, `is_archived`, falls back to existing `projectNumber` when `project_number` is omitted, enforces `expected_version` (`VERSION_CONFLICT`), and rejects whitespace `content`, blank/control-char `tags`, and partial session-summary overwrites.',
      '- `team_delete_entry`, `team_list_deleted_entries`, and `team_restore_entry` soft-delete, list, and restore disposable `"test-ws"`/`999` entries, enforce `CONCURRENCY_ERROR` on stale `expected_version`, and return `RESOURCE_NOT_FOUND` for missing or non-deleted IDs.',
      '- `team_merge_tags` re-tags `"team-old"` -> `"team-new"` across active entries, rejects case-insensitive same-tag merges (`VALIDATION_ERROR`), returns `RESOURCE_NOT_FOUND` for absent source tags, and cleans up via `team_batch_delete_entries(..., permanent: true)` leaving baseline `8` team tags and `S11`/`S12`/`S15–S17` intact.',
      '- `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `StrictProjectNumberSchema`, `.strict()` unknown keys, numeric/batch bounds, and type-mismatch boundaries return structured `VALIDATION_ERROR` / `AGGREGATE_ERROR` without raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.7 Team Admin & Recovery[\s\S]*$/, teamMutationsBody);
  }
  if (file === 'test-team-vector.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Team semantic/vector search and vector index management (`team_semantic_search`, `team_get_vector_index_stats`, `team_rebuild_vector_index`, `team_add_to_vector_index`), plus strict schema and scope boundary validation.'
    );
    const teamVectorBody = [
      '### 14.9 Team Vector Search',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_rebuild_vector_index`, `team_get_vector_index_stats`, `team_semantic_search`, `team_add_to_vector_index`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`.',
      '> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `query: 123`, `entry_id: "abc"`, `workspace_id: 123`, `project_number: true`, `tags: 123`, `limit: true`, `similarity_threshold: "abc"`) blocked before transport are verified via `tests/handlers/team-vector.test.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, and `tests/e2e/payloads-team.spec.ts`.',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                               |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |',
      '| Rebuild team index      | `team_rebuild_vector_index(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                       | `success: true`, `entriesIndexed >= 0` (`0` when already auto-indexed; `team_get_vector_index_stats` confirms `itemCount > 0`) |',
      '| Team vector stats       | `team_get_vector_index_stats(use_test_db: true)` (plus scoped `workspace_id: "test-ws", project_number: 999`)      | `available: true`, `itemCount > 0`, `modelName`, `dimensions` (and `scopeNote` when scoped)                                   |',
      '| Team semantic query     | `team_semantic_search(workspace_id: "test-ws", project_number: 999, query: "team standup", use_test_db: true)`     | ≥ 1 result with `similarity` score and `source: "team"`                                                                       |',
      '| Team related by ID      | `team_semantic_search(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | Semantically similar team entries bypassing query inference (`entryId` in response, excluding `<team_entry_id>` itself)        |',
      '| Team semantic threshold | `team_semantic_search(workspace_id: "test-ws", project_number: 999, query: "team standup", similarity_threshold: 0.5, use_test_db: true)` (plus `hint_on_empty: false` & low-similarity `0.05`) | Fewer results than default threshold (`0.25`); `hint_on_empty: false` suppresses empty-result hint while `< 0.5` hits emit quality-gate `hint` |',
      '| Team add to index       | `team_add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | `success: true`, `entryId` in response                                                                                        |',
      '| Team add nonexistent    | `team_add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`      | `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                                                |',
      '',
      '### 14.9b Strict Schema & Boundary Validation',
      '',
      '| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |',
      '| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |',
      '| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` across all 4 tools; `workspace_id: "*"` without `project_number` (`team_semantic_search`) or with/without `project_number` (`team_add_to_vector_index`); missing `project_number` for `"test-ws"` (`team_semantic_search`) or for `"default"` / nonexistent entry (`team_add_to_vector_index`); and mismatched `workspace_id: "test-ws", project_number: 5` or `workspace_id: "memory-journal-mcp", project_number: 999` (scoped tools) | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation); `team_rebuild_vector_index` and `team_semantic_search` allow `workspace_id: "*"` when properly scoped, `team_add_to_vector_index` falls back to `entry.projectNumber` on concrete `"test-ws"` hits, and `team_get_vector_index_stats` ignores valid scope alignment |',
      '| Bounds, dates, types & strict  | Pass `unknown_key_xyz: 123` across all 4 tools; `project_number: 0` / `"01"` / `"abc"`; `team_semantic_search` `{}` / `query: "   "` / `> 500` chars / conflicting `q`, `tags: ["a".repeat(101)]`, `limit: 0` / `501`, `similarity_threshold: -0.1` / `1.5`, `entry_id: 0`, `start_date: "2026-02-30"`, inverted dates; `team_add_to_vector_index` `{}` / `entry_id: 0` / `entry_id: "abc"` / `id` alias | Every invalid call returns structured `VALIDATION_ERROR` with zero raw `-32602` leakage (`stdio-transport.spec.ts`, `zod-sweep.spec.ts`); valid string coercions (`"999"`, `"170"`, `"2"`, `"0.5"`) succeed cleanly |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `team_rebuild_vector_index` returns `success: true` and `entriesIndexed >= 0` (`0` when entries are already auto-indexed; `team_get_vector_index_stats` confirms `available: true`, `itemCount > 0`, `modelName`, and `dimensions`).',
      '- `team_semantic_search` finds semantically similar team entries in `"test-ws"` (`project_number: 999`, `use_test_db: true`) by `query` and `entry_id`, reduces results when `similarity_threshold` increases from `0.25` to `0.5`, suppresses empty-result hints with `hint_on_empty: false`, and emits the quality-gate noise `hint` when best similarity is `< 0.5`.',
      '- `team_add_to_vector_index` indexes valid team entries (`success: true`, `entryId`) and returns `RESOURCE_NOT_FOUND` for missing entry IDs (`999999`).',
      '- `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, `.strict()` unknown keys, tag/query/numeric/date bounds, and per-project tenant isolation reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/### 14\.9 Team Vector Search[\s\S]*$/, teamVectorBody);
  }
  if (file === 'test-tool-group-admin-part2.md') {
    const adminPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Entries (`add_to_vector_index`, `merge_tags`, `update_entry`)**: Keep `S1–S17` seed fixtures and baseline tags intact! Pass `workspace_id: "test-ws"` and `project_number: 999` for `S1` (`entry_id: 1`, since omitting `workspace_id` resolves to CWD workspace instead of `"test-ws"`). Create disposable entries (`workspace_id: "test-ws"`, `project_number: 999`) for `merge_tags` and `update_entry`, and permanently delete them afterward (`delete_entry(..., permanent: true)`).',
      '> - **`update_configuration` Live State Restoration**: `update_configuration` updates the running server\'s live `ConfigManager` globally regardless of `use_test_db` (`tool_filter: ""` clears `toolFilterConfig` to `null` / `active: false`, while `briefing_entries: -1`/`101`, `workspace_id: "*"`, `project_number: 0`, and `>2048`-char `tool_filter` return `VALIDATION_ERROR`). Immediately restore `{ tool_filter: "full", briefing_entries: 10, briefing_graph: true }` and verify via `memory://health` (`toolFilter.filterString === "full"`, `enabledCount: 110`, `totalCount: 110`).',
      '> - **Disk Registry & `ALLOWED_IO_ROOTS` (`update_project`)**: `register_project`, `update_project`, and `delete_project` mutate the disk project registry regardless of `use_test_db`. Record baseline `list_projects` first, register a throwaway project using an `ALLOWED_IO_ROOTS`-valid path (`<allowed_root>/test-proj`), run `update_project` on that throwaway project only, clean up via `delete_project`, and confirm `list_projects` matches the exact baseline afterward.',
      '> - **IDE / `PreToolUse` Pre-Validation & Unavailable Vector**: `PreToolUse` requires explicit concrete top-level `workspace_id` on `update_entry` (blocking literal `update_entry({})`, `update_entry({ entry_id: "abc", content: "x" })`, and blank `workspace_id`); test `update_entry({ workspace_id: "test-ws" })` and `update_entry({ workspace_id: "test-ws", entry_id: "abc", content: "x" })` directly, and verify raw `{}` / type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/unit/config-and-project-tools.test.ts`. When `memory://health` shows `vectorIndex.available === true`, verify unavailable-vector `add_to_vector_index` fallback (`{ success: false, code: "CONFIGURATION_ERROR" }`) via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`.',
      '',
      '| Tool                   | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                                   |',
      '| ---------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |',
      '| `add_to_vector_index`  | Index `S1` (`entry_id: 1`, `workspace_id: "test-ws"`, `project_number: 999`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), blank `workspace_id: "   "` (`VALIDATION_ERROR`), unavailable vector (`CONFIGURATION_ERROR` via Vitest) | `VALIDATION_ERROR` (`add_to_vector_index({})`)                           | `entry_id: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                                 |',
      '| `merge_tags`           | Merge disposable tag `"admin-p2-a"` → `"admin-p2-b"` (`workspace_id: "test-ws"`), then permanent delete | `source_tag: "x", target_tag: "x"` & case-insensitive same-tag (`VALIDATION_ERROR`), nonexistent source (`RESOURCE_NOT_FOUND`), blank/control tags (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`merge_tags({})`)                                    | `source_tag: 123` coerces to `"123"` (`RESOURCE_NOT_FOUND` when absent); `source_tag: true` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `update_configuration` | Set `briefing_entries: 5` (restore baseline immediately after)     | `briefing_entries: -1`, `workspace_id: "*"`, `project_number: 0`, `tool_filter` > 2048 chars (`VALIDATION_ERROR`); `tool_filter: ""` clears filter (`active: false`) | Should succeed (no-op: `{ success: true, updated: [], warning: "..." }`) | `briefing_entries: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                         |',
      '| `update_entry`         | Update disposable entry content/metadata (`workspace_id: "test-ws"`), then permanent delete | `entry_id: 999999, content: "x"` (`RESOURCE_NOT_FOUND`), mismatched `expected_version` (`VERSION_CONFLICT`), no mutable fields (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `update_entry({ workspace_id: "test-ws" })`) | `entry_id: "abc"` (`numeric-coercion` / `update_entry({ workspace_id: "test-ws", entry_id: "abc", content: "x" })` -> `VALIDATION_ERROR`) |',
      '| `update_project`       | Update throwaway project inside `ALLOWED_IO_ROOTS` (rename/path/number) | `name: "nonexistent-proj", new_name: "y"` (`RESOURCE_NOT_FOUND`), forbidden `name`/`new_name` or invalid `absolute_path` (`VALIDATION_ERROR`)       | `VALIDATION_ERROR` (`update_project({})` / `zod-sweep`)                  | `name: 123` (`VALIDATION_ERROR` via `call-interceptor` / `stdio-transport`), `project_number: "abc"` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Same-Tag & Blank-Scope Validation (`merge_tags`, `add_to_vector_index`)**: Ensure `merge_tags` rejects exact and case-insensitive same-tag inputs (`VALIDATION_ERROR`) and nonexistent source tags (`RESOURCE_NOT_FOUND`), and `add_to_vector_index` rejects blank/whitespace `workspace_id` (`VALIDATION_ERROR`).',
      '- **Unavailable Vector (`add_to_vector_index`)**: Triggering `add_to_vector_index` without an initialized vector db gracefully rejects with `{ success: false, code: "CONFIGURATION_ERROR" }` (verified live when uninitialized or via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                         | Action                                                                                                   | Verification                                                                                                                          |',
      '| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Configuration Restoration    | Restore `update_configuration` baseline (`tool_filter: "full"`, `briefing_entries: 10`, `briefing_graph: true`) | `memory://health` confirms `toolFilter.filterString === "full"`, `enabledCount: 110`, and `totalCount: 110`.                           |',
      '| Disposable Cleanup           | Permanently delete disposable entries created for `merge_tags` and `update_entry` tests                  | `list_tags(workspace_id: "test-ws", project_number: 999)` and `S1–S17` seed entries match exact pre-test baseline.                     |',
      '| Project Registry Restoration | Run `update_project` on a throwaway `ALLOWED_IO_ROOTS` project then delete it                            | `list_projects` (`projects`, `items`, `data`) matches exact pre-test baseline count and entries.                                       |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Administrative mutations (`add_to_vector_index`, `merge_tags`, `update_entry`, `update_project`) block nonexistent targets with `RESOURCE_NOT_FOUND` and reject empty, forbidden, blank-workspace, or type-mismatched inputs with structured `VALIDATION_ERROR` without raw `-32602` leakage.',
      '- `update_configuration` applies `briefing_entries` / `tool_filter` updates cleanly, handles `{}` as a no-op, rejects invalid bounds/types (`VALIDATION_ERROR`), and is restored to baseline (`tool_filter: "full"`, `briefing_entries: 10`, `briefing_graph: true`) verified via `memory://health`.',
      '- Vector integrations (`add_to_vector_index`) handle both active indexing and unavailable-vector fallback (`{ success: false, code: "CONFIGURATION_ERROR" }`) safely without MCP crashes.',
      '- Disposable test entries/tags are permanently deleted (`S1–S17` intact) and `list_projects` matches the exact pre-test baseline after throwaway `update_project` cleanup.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, adminPart2Body);
  }
  if (file === 'test-tool-group-admin-part3.md') {
    const adminPart3Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Entries (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `restore_entry`)**: Pass `workspace_id: "test-ws"` and `project_number: 999` for unregistered `"test-ws"` so `S1–S17` seed fixtures and baseline tags stay intact, and permanently delete all disposable batch entries afterward (`batch_delete_entries(..., permanent: true)`). For `run_auto_prune`, pass `dry_run: true` on `"test-ws"` or use an empty throwaway workspace (`workspace_id: "ws-admin-p3-empty", project_number: 999`) for default `{ dry_run: false }` verification so `S1–S17` and backups are unaffected.',
      '> - **Disk Registry & `ALLOWED_IO_ROOTS` (`register_project`)**: `register_project` and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Record baseline `list_projects` first, verify out-of-root `"/tmp/test-proj"` rejects with `VALIDATION_ERROR`, register only a throwaway project inside an active `ALLOWED_IO_ROOTS` root (`<allowed_root>/test-proj`), clean up via `delete_project`, and confirm `list_projects` matches the exact pre-test baseline afterward.',
      '> - **IDE / `PreToolUse` Pre-Validation & Unavailable Vector**: `PreToolUse` / client schema validation may block omitted `workspace_id` (`batch_*({})`, `restore_entry({})`) or non-matching JSON schema types (`entries: "abc"`, `updates: "abc"`, `entry_ids: "abc"`, `name: 123`, `workspace_id: 123`, `dry_run: "abc"`), and live `memory://health` shows `vectorIndex.available === true`; verify raw MCP `{}` and type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/admin-batch.test.ts`, `tests/handlers/admin-project-isolation.test.ts`, and `tests/unit/config-and-project-tools.test.ts`, and verify unavailable-vector `rebuild_vector_index` fallback (`CONFIGURATION_ERROR`) via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`.',
      '',
      '| Tool                   | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                     |',
      '| ---------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |',
      '| `batch_create_entries` | Create 2 disposable entries (`workspace_id: "test-ws", project_number: 999`) | `entries: []` (`VALIDATION_ERROR`), >50 items (`VALIDATION_ERROR`), missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`), blank item/root `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `batch_create_entries({ workspace_id: "test-ws" })`) | `entries: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                    |',
      '| `batch_delete_entries` | Soft delete 2 disposable entries (`permanent: false`), later clean up `permanent: true` | `entry_ids: []` (`VALIDATION_ERROR`), atomic abort `[<id>, 999999]` (`RESOURCE_NOT_FOUND`), blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `batch_delete_entries({ workspace_id: "test-ws" })`) | `entry_ids: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                  |',
      '| `batch_update_entries` | Update 2 disposable entries (`workspace_id: "test-ws", project_number: 999`) | `updates: []` (`VALIDATION_ERROR`), missing target `[{ entry_id: 999999, content: "x" }]` (`AGGREGATE_ERROR`), blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `batch_update_entries({ workspace_id: "test-ws" })`) | `updates: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                    |',
      '| `rebuild_vector_index` | Rebuild index (`workspace_id: "test-ws", project_number: 999` -> `entriesIndexed >= 0`) | Blank `workspace_id: "   "` (`VALIDATION_ERROR`), unavailable vector backend (`CONFIGURATION_ERROR` via Vitest when `vectorIndex.available === true`) | Should succeed (`{ success: true, entriesIndexed >= 0 }`)                | `workspace_id: 123` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                 |',
      '| `register_project`     | Register throwaway path inside `ALLOWED_IO_ROOTS` (`project_number: 99993`), then `delete_project` | `absolute_path: "relative/path"` & `"/tmp/test-proj"` (`VALIDATION_ERROR`), case-insensitive name & duplicate `project_number` (`CONFLICT`) | `VALIDATION_ERROR` (`register_project({})` / `zod-sweep`)                | `name: 123` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                         |',
      '| `restore_entry`        | Restore soft-deleted disposable entry, verify via `get_entry_by_id`, then `permanent: true` cleanup | `entry_id: 999999` & active non-deleted entry (`RESOURCE_NOT_FOUND`), blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `restore_entry({ workspace_id: "test-ws" })`) | `entry_id: "abc"` (`numeric-coercion` / `VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `run_auto_prune`       | Dry run prune (`workspace_id: "test-ws", project_number: 999, dry_run: true`) | `prune_older_than_days: -1` (`VALIDATION_ERROR`), blank `workspace_id: "   "` (`VALIDATION_ERROR`)                                                  | Should succeed with defaults (use `ws-admin-p3-empty` live + Vitest `{}`) | `dry_run: "abc"` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                    |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Atomic Batch Abort & Blank-Workspace Isolation (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `restore_entry`)**: Ensure `batch_delete_entries` aborts atomically before deleting any row when any ID is missing (`RESOURCE_NOT_FOUND`), `batch_create_entries` enforces the max 50 limit and rejects missing `project_number` / blank item `workspace_id`, and `restore_entry` rejects non-deleted active entries (`RESOURCE_NOT_FOUND`) and blank/whitespace `workspace_id` (`VALIDATION_ERROR`).',
      '- **Project Registry Path & Conflict Guards (`register_project`)**: Ensure relative paths, out-of-root paths (`"/tmp/test-proj"`), and `name: 123` reject with `VALIDATION_ERROR`, exact-case duplicate `register_project` succeeds idempotently while case-insensitive name and duplicate `project_number` collisions return `CONFLICT`, and `delete_project` restores the exact baseline.',
      '- **Unavailable Vector & Safe Auto-Prune (`rebuild_vector_index`, `run_auto_prune`)**: Ensure `rebuild_vector_index` rejects blank/whitespace `workspace_id` (`VALIDATION_ERROR`), handles active rebuilds cleanly, and falls back to `{ success: false, code: "CONFIGURATION_ERROR" }` without MCP crashes when vector search is uninitialized (`tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`), while `run_auto_prune` executes safely without mutating `S1–S17`.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                         | Action                                                                                                   | Verification                                                                                                                          |',
      '| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Batch & Restore Lifecycle    | `batch_create_entries` (2 entries) -> `batch_update_entries` -> `batch_delete_entries` (atomic abort + soft delete) -> `restore_entry` + `get_entry_by_id` -> `batch_delete_entries(..., permanent: true)` | Restored entry returns via `get_entry_by_id`; permanent cleanup leaves `S1–S17` seed entries and `list_tags` / `list_deleted_entries` matching pre-test baseline. |',
      '| Project Registry Restoration | Run `register_project` inside `ALLOWED_IO_ROOTS` (+ idempotency/`CONFLICT` checks) and clean up via `delete_project` (recording `list_projects` baseline before/after) | `list_projects` (`projects`, `items`, `data`) matches exact pre-test baseline count and entries.                                       |',
      '| Safe Prune & Vector Fallback | Run `run_auto_prune` (`dry_run: true` + `ws-admin-p3-empty` defaults) and `rebuild_vector_index` (live + unavailable-vector Vitest) | `S1–S17` remain intact with no unintended backups; unavailable-vector fallback returns structured `CONFIGURATION_ERROR`.                 |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Administrative batch, restore, and project mutations (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `restore_entry`, `register_project`) block nonexistent/active targets (`RESOURCE_NOT_FOUND`), enforce atomic batch abort and `CONFLICT` rules, and reject empty, out-of-root, blank-workspace, or type-mismatched inputs with structured `VALIDATION_ERROR` without raw `-32602` leakage.',
      '- `run_auto_prune` executes cleanly (`dry_run: true` and empty-workspace defaults preserving `S1–S17`) and rejects negative day bounds, blank `workspace_id`, invalid types, and `.strict()` unknown keys (`VALIDATION_ERROR`).',
      '- Vector integration (`rebuild_vector_index`) handles live rebuilds, blank-workspace rejections (`VALIDATION_ERROR`), and unavailable-vector fallback (`{ success: false, code: "CONFIGURATION_ERROR" }`) safely without MCP crashes.',
      '- Disposable test entries are permanently deleted (`S1–S17` and baseline tags intact) and `list_projects` matches the exact pre-test baseline after throwaway `delete_project` cleanup.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, adminPart3Body);
  }
  if (file === 'test-tool-group-admin-part4.md') {
    const adminPart4Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Read-Only Registry (`get_project`)**: Query an existing registered project (`name: "memory-journal-mcp"` or `project_number: 5`) without mutating the disk project registry; confirm `list_projects` matches its baseline afterward.',
      '> - **Test DB Isolation, Live Team DB & Unavailable Vector (`optimize_database`, `add_to_vector_index`)**: When `memory://health` reports `teamDatabase.configured === true` and `vectorIndex.available === true`, verify `optimize_database({ target: "team" })` without Team DB (`CONFIGURATION_ERROR`) via `tests/database/maintenance-operations.test.ts` and unavailable-vector `add_to_vector_index` (`CONFIGURATION_ERROR`) via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`. With `use_test_db: true` in live test passes, `optimize_database({})` executes safely against `testDb` (`mcp_test_db.db`) without touching `mj-production.db`, leaving `S1–S17` seed fixtures and baseline tags intact.',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation may block non-matching types (`name: 123`, `vacuum: "invalid"`) or empty `{}` depending on client strictness; verify raw MCP `{}` and type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/admin-batch.test.ts`, and `tests/unit/config-and-project-tools.test.ts`.',
      '',
      '| Tool                | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                     |',
      '| ------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |',
      '| `get_project`       | Fetch registered (`name: "memory-journal-mcp"` / `project_number: 5`) | `name: "nonexistent-proj-999"` (`RESOURCE_NOT_FOUND`), `"   "` / `"*"` / control chars (`VALIDATION_ERROR`), mismatched `project_number` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`get_project({})` / `zod-sweep`)                     | `name: 123` (`VALIDATION_ERROR` via `call-interceptor` / `stdio-transport`), `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `search_audit_log`  | Query recent log (`limit: 5`, `tool_name`, `category`/`status`, scoped `workspace_id`/`project_number`) | `limit: 1001` / `0` (`VALIDATION_ERROR`), blank `workspace_id: "   "` (`VALIDATION_ERROR`), reversed/invalid `date_range` (`VALIDATION_ERROR`), mismatched `project_number` (`VALIDATION_ERROR`) | Should succeed (defaults: `limit: 100`)                                  | `limit: "abc"` / `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                |',
      '| `optimize_database` | `target: "personal", vacuum: "auto", freelist_threshold: 0.1, dry_run: true` | `freelist_threshold: 1.5` / `-0.1` (`VALIDATION_ERROR`), `target: "team"` without Team DB (`CONFIGURATION_ERROR` via Vitest when `teamDatabase.configured === true`) | Should succeed (`target: "personal"`, `vacuum: "auto"`, `dry_run: false`) | `vacuum: "invalid"` / `freelist_threshold: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)       |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Same-Tag Merging (`merge_tags`)**: Ensure `merge_tags` rejects both exact (`x` -> `x`) and case-insensitive (`x` -> `X`) same-tag inputs with `{ success: false, code: "VALIDATION_ERROR" }`.',
      '- **Unavailable Vector (`add_to_vector_index`)**: Triggering `add_to_vector_index` without an initialized vector db gracefully rejects with `{ success: false, code: "CONFIGURATION_ERROR" }` (verified live when uninitialized or via `tests/handlers/vector-tool-handlers.test.ts` and `tests/handlers/targeted-gap-closure-2.test.ts`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                 | Action                                                                                                           | Verification                                                                                                                          |',
      '| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Project Registry Read Integrity      | Call `get_project` by `name` and `project_number`, plus forbidden keys (`"   "`, `"*"`, control chars) and `.strict()` unknown keys | Valid lookups return the registered project without mutating disk config; invalid inputs return structured `VALIDATION_ERROR` or `RESOURCE_NOT_FOUND`. |',
      '| Audit Scope & Date Boundary Parity   | Call `search_audit_log` with `workspace_id`/`project_number`, valid/invalid `date_range`, `limit` bounds (`0`, `1001`, `"abc"`), and defaults (`{}`) | Valid scoped queries return sanitized `<untrusted_remote_content>` records with scope `warning`; invalid bounds/dates/workspaces return `VALIDATION_ERROR`. |',
      '| Physical DB Integrity & Seed Safety  | Call `optimize_database` (`dry_run: true`, `dry_run: false` via `{}` with `use_test_db: true`, and `target: "both"`) | `integrityOk: true` and `foreignKeysOk: true` on `testDb`/`testTeamDb`; `S1–S17` seed entries and baseline `18` tags in `test-ws` remain intact. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_project` returns registered projects cleanly by `name` or `project_number`, returns `RESOURCE_NOT_FOUND` for non-existent projects, and rejects empty `{}`, forbidden/control-char names, mismatched/invalid `project_number`, non-string `name`, and `.strict()` unknown keys with `VALIDATION_ERROR` without `-32602` leakage.',
      '- `search_audit_log` succeeds with defaults (`{}`) and filtered queries, and rejects out-of-range/non-numeric `limit`, invalid/reversed `date_range`, blank `workspace_id`, mismatched `project_number`, and `.strict()` unknown keys with `VALIDATION_ERROR`.',
      '- `optimize_database` executes `dry_run: true` and default `{}` cleanly against the isolated test DB (`integrityOk: true`, `foreignKeysOk: true`, `S1–S17` and baseline tags intact), rejects invalid `freelist_threshold`/`vacuum`/unknown keys (`VALIDATION_ERROR`), and returns `CONFIGURATION_ERROR` for `target: "team"` when Team DB is unconfigured (`tests/database/maintenance-operations.test.ts`).',
      '- `merge_tags` rejects same-tag (exact and case-insensitive) merges (`VALIDATION_ERROR`), and `add_to_vector_index` falls back safely (`CONFIGURATION_ERROR`) without MCP crashes when vector search is uninitialized.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, adminPart4Body);
  }
  if (file === 'test-tool-group-core-part1.md') {
    const corePart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call, and pass `workspace_id: "test-ws"`, `project_number: 999` for unregistered `"test-ws"`. Keep `S1–S17` seed fixtures and baseline `18` tags intact: create disposable entries for `create_entry`, soft-delete/history checks, and `entry_type`/`significance_type` healing tests, then permanently delete every disposable entry afterward (`batch_delete_entries(..., permanent: true)` / `delete_entry(..., permanent: true)`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block `create_entry({})`, `workspace_id: "*"` / `workspace_id: "   "` on `create_entry`, and non-matching JSON schema types (`content: 123`, `workspace_id: 123`). Verify raw MCP `{}` and non-string type mismatches via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/handlers/strict-project-blocking.test.ts`, and `tests/handlers/tool-handler-coverage.test.ts`.',
      '',
      '| Tool                 | Happy Path                                                         | Domain Error Test                                                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                     |',
      '| -------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |',
      '| `create_entry`       | Create disposable entry (`workspace_id: "test-ws", project_number: 999`) | `content: ""`, missing `project_number` for `"test-ws"`, `tags: ["   "]` / `["bad\\u0001tag"]`, `impact_score: 1.5` (`VALIDATION_ERROR`); `entry_type: "invalid"` & `significance_type: "invalid"` auto-heal under default `agentHealing` (`VALIDATION_ERROR` under `--no-agent-healing`) | `VALIDATION_ERROR` (`zod-sweep` / `tool-handler-coverage`)               | `content: 123` (`stdio-transport`), `pr_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_entry_by_id`    | Fetch existing (`entry_id: 1`, `workspace_id: "test-ws", project_number: 999`) | `entry_id: 999999` / soft-deleted entry / mismatched `project_number` (`RESOURCE_NOT_FOUND`); `source: "invalid"` / blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `get_entry_by_id({ use_test_db: true })`) | `entry_id: "abc"` (`VALIDATION_ERROR`), `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_recent_entries` | Fetch recent (`workspace_id: "test-ws", project_number: 999, limit: 3`) | `limit: 0` / `limit: 501` / `sort_by: "invalid"` / `cursor: "bad-cursor"` / blank `workspace_id: "   "` (`VALIDATION_ERROR`)                         | Should succeed (defaults: `limit: 10`, `sort_by: "timestamp"`)           | `limit: "abc"` / `offset: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                        |',
      '| `get_entry_history`  | Fetch history (`entry_id: 1`, `workspace_id: "test-ws", project_number: 999`) | `entry_id: 999999` / soft-deleted entry (`RESOURCE_NOT_FOUND`); blank `workspace_id: "   "` (`VALIDATION_ERROR`)                                     | `VALIDATION_ERROR` (`zod-sweep` / `get_entry_history({ use_test_db: true })`) | `entry_id: "abc"` (`VALIDATION_ERROR`), `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `list_tags`          | Fetch tags (`workspace_id: "test-ws", project_number: 999` -> 18 tags) | Blank `workspace_id: "   "` (`VALIDATION_ERROR`); valid string `workspace_id: "abc"` succeeds with `count: 0`                                       | Should succeed (defaults)                                                | `project_number: "abc"` / `workspace_id: 123` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`)         |',
      '',
      '### Specific Domain Checks',
      '',
      '- **`create_entry` Healing & Strict Mode**: Under default `agentHealing`, `entry_type: "invalid"` heals to `entryType: "other"` (`tags: ["invalid"]`) and `significance_type: "invalid"` heals to `significanceType: null` (`tags: ["significance:invalid"]`); under `--no-agent-healing`, both reject with structured `VALIDATION_ERROR` listing valid enum values (permanently delete any healed entries created in live tests).',
      '- **`get_entry_by_id` & `get_entry_history` Soft-Delete & Scope**: Soft-deleted entries return `RESOURCE_NOT_FOUND` on both `get_entry_by_id` and `get_entry_history`; `include_relationships: false` omits `relationships`, and fresh entries report `history: []` before update and 1 revision (`revisionId: 1`) after `update_entry`.',
      '- **Numeric Coercion (`get_recent_entries`, `get_entry_by_id`, `get_entry_history`, `list_tags`)**: Passing `"abc"` for `limit`, `entry_id`, or `project_number` returns structured `VALIDATION_ERROR` (NEVER raw `-32602`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                 | Action                                                                                                           | Verification                                                                                                                          |',
      '| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Blank Workspace & Strict Boundaries  | Pass `workspace_id: "   "` / `""` and `unknown_key_xyz: 123` across all 5 core tools (`create_entry` via unit/E2E when blocked by `PreToolUse`), plus unregistered `"test-ws"` without `project_number` on `create_entry` | Every call fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) rather than silently falling back to CWD/`default`. |',
      '| Soft-Delete & Revision Lifecycle     | Run `create_entry` for a disposable entry (`use_test_db: true`), verify `get_entry_history` has 0 revisions, `update_entry`, verify 1 revision (`revisionId: 1`), soft-delete via `delete_entry(permanent: false)`, check `get_entry_by_id` + `get_entry_history`, then `permanent: true` cleanup | Soft-deleted entry returns `RESOURCE_NOT_FOUND` on both tools; permanent cleanup leaves `S1–S17` and baseline `18` tags in `"test-ws"` intact. |',
      '| Pagination, Filters & Tag Parity     | Test `get_recent_entries` (`sort_by: "importance"`, `exclude_tags`, invalid `limit: 0`/`501`/`"abc"`, invalid `cursor`) and `list_tags(workspace_id: "test-ws", project_number: 999)` post-cleanup | Valid calls return expected pages/`importanceScore`; invalid bounds/cursors return `VALIDATION_ERROR`; `list_tags` matches baseline `18` tags. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 5 core tools (`create_entry`, `get_entry_by_id`, `get_recent_entries`, `get_entry_history`, `list_tags`) return structured `{ success: false }` handler errors without raw `-32602` leakage.',
      '- Blank/whitespace `workspace_id`, `.strict()` unknown keys, invalid numeric coercions (`"abc"`), and out-of-range bounds reject with structured `VALIDATION_ERROR` across all 5 tools.',
      '- `create_entry` auto-healing (`entry_type: "invalid"`, `significance_type: "invalid"`) vs `--no-agent-healing` strict rejections, plus `get_entry_by_id`/`get_entry_history` soft-delete (`RESOURCE_NOT_FOUND`) and revision history (`0` -> `1`) behave as specified.',
      '- All disposable entries created in `testDb` (`use_test_db: true`) are permanently deleted, leaving `S1–S17` seed entries and baseline `18` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, corePart1Body);
  }
  if (file === 'test-tool-group-core-part2.md') {
    const corePart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`mark_anchors_stale`, `test_error_handling`, `test_simple`, `trigger_progress`, `create_entry`, `check_entry_staleness`, `delete_entry`, `list_tags`). Keep `S1–S17` seed fixtures and baseline `18` tags in `"test-ws"` intact: create a disposable anchored entry in `"memory-journal-mcp"` (`project_number: 5`, where `check_entry_staleness` resolves `anchorId` from `projectRegistry`), run `mark_anchors_stale` lifecycle + soft-delete checks, and permanently delete it afterward (`delete_entry(..., permanent: true)`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks non-matching JSON schema types (`updates: "abc"`, `error_type: 123`, `message: 123`, `workspace_id: 123`). Verify raw MCP `{}` and non-string type mismatches via Vitest and Playwright (`tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/progress-notifications.spec.ts`, `tests/handlers/core-part2-validation.test.ts`, `tests/handlers/targeted-gap-closure.test.ts`, `tests/unit/audit-pass75-storage-server-and-cli.test.ts`, `tests/unit/cms-04-rem-healing.test.ts`) sequentially with `pnpm exec vitest run` / `pnpm exec playwright test` (never `npm run test:e2e`).',
      '',
      '| Tool                  | Happy Path                                                                                                                                                           | Domain Error Test                                                                                                                                                                                        | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                                                                    |',
      '| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| `mark_anchors_stale`  | Update disposable anchor (`updates: [{ id, status: "stale" }]`), mixed `[id, 999999]` (`not_found_ids`), and alias `anchors: [{ anchorId, status: "active" }]` | `updates: []` / `updates: [{ id: 0, status: "stale" }]` / `status: "invalid_status"` / `workspace_id: "*"` / blank `workspace_id: "   "` / mismatched `project_number` (`VALIDATION_ERROR`); `id: 999999` / cross-workspace / soft-deleted entry anchor (`RESOURCE_NOT_FOUND`) | `VALIDATION_ERROR` (`zod-sweep` / `mark_anchors_stale({ use_test_db: true })`) | `updates: "abc"` (`stdio-transport`), `updates: [{ id: "abc", status: "stale" }]` / `updates: [{ id: 1, status: "stale", unknown_item_key: 1 }]` / `updates: [{ id: 1, entry_id: 2, status: "stale" }]` / `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `test_error_handling` | Return structured simulated errors for `"zod"`, `"type"`, `"database"`, `"generic"`, and `"memory_journal"`                                                           | `error_type: "invalid"` / `message` > 50,000 chars (`VALIDATION_ERROR`)                                                                                                                                 | `VALIDATION_ERROR` (`zod-sweep` / `test_error_handling({ use_test_db: true })`; `error_type` required) | `error_type: 123` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                                                                   |',
      '| `test_simple`         | Echo custom message (`message: "Hello"`)                                                                                                                             | `message` > 50,000 chars (`VALIDATION_ERROR`)                                                                                                                                                            | Should succeed (defaults: `message: "Echo: Hello"`)                      | `message: 123` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                                                                      |',
      '| `trigger_progress`    | Emit progress notifications (`0/3`..`3/3`) and return `{ success: true }`                                                                                            | N/A (zero parameters)                                                                                                                                                                                    | Should succeed                                                           | `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                                                                                                          |',
      '',
      '### Specific Domain Checks',
      '',
      '- **`mark_anchors_stale` Scope, Healing & Inner-Item Strictness**: Blank/whitespace `workspace_id`, `workspace_id: "*"`, mismatched `project_number`, `updates: []`, >500 items, unknown item keys (`unknown_item_key`), and journal-ID keys (`entry_id`, conflicting `anchor_id`) reject with `VALIDATION_ERROR`; nonexistent IDs, cross-workspace targets, and soft-deleted entry anchors return `RESOURCE_NOT_FOUND` (`not_found_ids`); under default `agentHealing`, `anchors`, `anchorId`/`anchor_id`, and status aliases (`"active"` -> `"valid"`, `"outdated"` -> `"stale"`, `"invalid"` -> `"invalidated"`) heal cleanly (`VALIDATION_ERROR` when `agentHealing: false`).',
      '- **`test_error_handling` & `test_simple` Boundaries**: All 5 `error_type` variants (`zod`, `type`, `database`, `generic`, `memory_journal`) return structured `{ success: false }` responses, while `{}` / invalid `error_type` / oversized `message` (>50,000 chars) / unknown `.strict()` keys return `VALIDATION_ERROR` (never raw `-32602`).',
      '- **`trigger_progress` Transport & Strictness**: Succeeds on `{}`, emits progress steps `0/3`..`3/3` when a progress token is supplied (`tests/e2e/progress-notifications.spec.ts`), and rejects unknown `.strict()` keys with `VALIDATION_ERROR`.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                    | Action                                                                                                                                                                                                             | Verification                                                                                                                          |',
      '| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Anchor Lifecycle & Soft-Delete Isolation | Call `mark_anchors_stale` on a disposable anchored entry (`workspace_id: "memory-journal-mcp", project_number: 5, use_test_db: true`, resolving `anchorId` via `check_entry_staleness`), verify mixed `[anchorId, 999999]`, cross-workspace `"test-ws"`, alias healing, soft-delete (`delete_entry(..., permanent: false)`), then `permanent: true` cleanup | Only active matching-workspace anchors update (`not_found_ids` accurate); soft-deleted entry anchors return `RESOURCE_NOT_FOUND`; `list_tags(workspace_id: "test-ws", project_number: 999)` matches baseline `18` tags. |',
      '| Blank Scope & Nested Strictness       | Call `mark_anchors_stale` with `workspace_id: "   "` / `""`, `unknown_key_xyz: 123`, `updates: [{ id: 1, status: "stale", unknown_item_key: 1 }]`, and `updates: [{ id: 1, entry_id: 2, status: "stale" }]`, plus `unknown_key_xyz: 123` on `test_error_handling`, `test_simple`, and `trigger_progress` | Every call fails closed with structured `VALIDATION_ERROR` without silent CWD fallback or schema key stripping.                       |',
      '| Diagnostic Transport & E2E Type Parity  | Verify `test_error_handling`, `test_simple`, `trigger_progress`, and `mark_anchors_stale` non-string types (`updates: "abc"`, `error_type: 123`, `message: 123`), `50,001`-char bounds, `{}` sweep, and progress events via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/e2e/progress-notifications.spec.ts` | Zero raw `-32602` leaks across stdio/MCP transports and all progress notifications fire cleanly.                                       |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 4 core-part2 tools (`mark_anchors_stale`, `test_error_handling`, `test_simple`, `trigger_progress`) return structured `{ success: false }` handler errors without raw `-32602` leakage.',
      '- `mark_anchors_stale` rejects blank/whitespace `workspace_id`, `"*"`, mismatched `project_number`, empty/oversized `updates`, invalid status/IDs, nested unknown/disallowed item keys (`unknown_item_key`, `entry_id`), and top-level `.strict()` keys with `VALIDATION_ERROR`, and returns `RESOURCE_NOT_FOUND` for missing, cross-workspace, or soft-deleted entry anchors.',
      '- `test_error_handling`, `test_simple`, and `trigger_progress` enforce `.strict()` unknown-key validation, 50,000-char `message` bounds, required `error_type` on `test_error_handling` (`{}` -> `VALIDATION_ERROR`), and default echo/progress behavior on `test_simple` and `trigger_progress`.',
      '- Disposable test entries created in `testDb` (`use_test_db: true`) are permanently deleted, leaving `S1–S17` seed entries and baseline `18` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, corePart2Body);
  }
  if (file === 'test-tool-group-git-part1.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* 6 git history mining tools[^\n]*/,
      '**Scope:** Deterministic verification of Git History & Search (`get_commit_history`, `get_release_info`, `search_commits`) against strict error handling constraints.'
    );
    const gitPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB & Repository Scope**: Pass `use_test_db: true` on EVERY live Direct MCP call (`get_commit_history`, `get_release_info`, `search_commits`), and pass explicit `repo: "memory-journal-mcp"` (or `workspace_id: "memory-journal-mcp", project_number: 5`) when the server CWD is outside a registered git repository (`"test-ws"` has no registered repository path, and `workspace_id: "*"` without `repo`/`project_number` rejects with `VALIDATION_ERROR`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block non-string JSON schema mismatches (`query: 123`, `ref: 123`, `uncommitted: "true"`, `workspace_id: 123`) before transport. Verify raw MCP `{}` (`search_commits`) and non-string type mismatches via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/git-part1-validation.test.ts`, `tests/unit/git-tools.test.ts`, and `tests/unit/git-workdir-target-resolution.test.ts`.',
      '',
      '| Tool                 | Happy Path                                                                                                                               | Domain Error Test                                                                                                                                                                                                    | Zod Empty Param (`{}`)                                                                                 | Zod Type Mismatch                                                                                     |',
      '| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |',
      '| `get_commit_history` | Fetch commits (`repo: "memory-journal-mcp", maxCount: 5`), `summary: true`, `sortBy: "impact"`, `uncommitted: true`, `workspace_id: "memory-journal-mcp", project_number: 5` | `maxCount: 0` / `10001`, conflicting `maxCount: 2, limit: 5`, `sortBy: "invalid"`, `ref: "-invalid"` / `"--exec=id"` / `"   "`, `path: "../../etc/passwd"` / `"   "`, `cwd: "../../etc"`, blank `workspace_id: "   "` / `repo: ""`, `workspace_id: "*"` alone, mismatched `project_number: 999` (`VALIDATION_ERROR` / `PATH_TRAVERSAL`) | Succeeds in repo CWD (`maxCount: 50`); rejects with `VALIDATION_ERROR` outside a git repo (`No git repository found at server cwd`) | `maxCount: "abc"`, `project_number: "abc"`, `unknown_key: "abc"` (`VALIDATION_ERROR`); `ref: 123`, `uncommitted: "true"` (`stdio-transport`) |',
      '| `get_release_info`   | Fetch latest 10 commits at `ref` (`repo: "memory-journal-mcp"`, default `HEAD` or `ref: "HEAD~1"`) -> `{ success: true, commits }`       | `ref: "-invalid"` / `"nonexistent-ref"` / `""` / `"   "`, blank `workspace_id: "   "` / `repo: ""`, `cwd: "../../etc"`, `workspace_id: "*"` alone, mismatched `project_number: 999` (`VALIDATION_ERROR` / `PATH_TRAVERSAL`) | Succeeds in repo CWD (`ref: "HEAD"`, `maxCount: 10`); rejects with `VALIDATION_ERROR` outside a git repo | `unknown_key: "abc"`, `project_number: "abc"` (`VALIDATION_ERROR`); `ref: 123`, `workspace_id: 123` (`stdio-transport`) |',
      '| `search_commits`     | Search commit messages (`repo: "memory-journal-mcp", query: "feat", maxCount: 5`, plus `summary: true`, `sortBy: "impact"`)              | `query: ""` / `"   "`, invalid regex `query: "["`, `maxCount: 0` / `10001`, conflicting `sortBy: "date", sort_by: "impact"`, blank `workspace_id: "   "` / `repo: ""`, mismatched `project_number: 999` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`query` required; `zod-sweep` / `stdio-transport`)                                 | `maxCount: "abc"`, `project_number: "abc"`, `unknown_key: "abc"` (`VALIDATION_ERROR`); `query: 123` (`stdio-transport`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **`get_release_info` Output Contract**: Returns `{ success: true, commits: [...] }` (up to 10 commits at `ref`, default `HEAD`), not release-tag metadata objects (`get_unreleased_commits` in part 2 tracks tag-relative unreleased commits).',
      '- **Blank & Traversal Safety**: Blank/whitespace `workspace_id`, `workspaceId`, `repo`, `repo_name`, `query`, `ref`, `path`, `since`, `scope`, and `cwd` fail closed with `VALIDATION_ERROR` instead of silently falling back to CWD/`default` or returning empty filter results; leading-hyphen `ref` (`-invalid`, `--exec=id`), `path` traversal (`../../etc/passwd`), and `cwd` traversal (`../../etc`) reject cleanly without `-32602` leakage.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                 | Action                                                                                                                               | Verification                                                                                                                          |',
      '| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Repository Scope & Working Tree      | Call `get_commit_history` with `repo: "memory-journal-mcp"`, `workspace_id: "memory-journal-mcp", project_number: 5`, `project_number: 5` alone, `uncommitted: true`, and `sortBy: "impact"` (`use_test_db: true`) | Registered repo/project resolves cleanly (`commits` / `uncommitted` returned); `workspace_id: "*"` alone and unregistered `"test-ws"` reject with `VALIDATION_ERROR`. |',
      '| Blank Strings, Conflicts & Regex     | Call `search_commits` with `query: ""`, `query: "   "`, `query: "["`, and `sortBy`/`sort_by` conflicts; call `get_commit_history` & `get_release_info` with `workspace_id: "   "`, `repo: ""`, `ref: "   "`, `path: "   "`, `since: "   "`, `scope: "   "`, `maxCount: 0`/`10001`/`"abc"`, `maxCount: 2, limit: 5`, and `unknown_key: "abc"` | Every invalid/conflicting/unknown-key call returns structured `{ success: false }` (`VALIDATION_ERROR`) without raw `-32602` leakage. |',
      '| Traversal & Wire Transport Parity    | Verify `get_commit_history` / `get_release_info` `path: "../../etc/passwd"` (regular and `uncommitted: true`), `cwd: "../../etc"`, `ref: "--exec=id"`, `search_commits({})`, and non-string type mismatches (`query: 123`, `ref: 123`, `uncommitted: "true"`) via live calls + `stdio-transport.spec.ts` / `zod-sweep.spec.ts` / `numeric-coercion.spec.ts` | Traversal/flag guards fail closed (`VALIDATION_ERROR` / `PATH_TRAVERSAL`), and zero raw `-32602` frames leak across stdio transport. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 3 git-part1 tools (`get_commit_history`, `get_release_info`, `search_commits`) function correctly via direct MCP and return structured `{ success: false }` handler errors without raw `-32602` leakage.',
      '- Blank/whitespace targets (`workspace_id`, `repo`), blank `query`/`ref`/`path`/`since`/`scope`/`cwd`, invalid regexes, numeric bounds (`0`, `10001`, `"abc"`), alias conflicts, and `.strict()` unknown keys reject with `VALIDATION_ERROR`.',
      '- Path/CWD traversal (`../../etc/passwd`, `../../etc`) and leading-hyphen `ref` (`--exec=id`, `-invalid`) fail closed without executing unsafe git options or leaking unmapped error details.',
    ].join('\n');
    fixedContent = fixedContent.replace(
      /(?:## Phase 14: Git Integration \(6 tools\)|## 1\. Zod Boundary & Type Mismatch Matrix)[\s\S]*$/,
      gitPart1Body
    );
  }
  if (file === 'test-tool-group-git-part2.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* 6 git history mining tools[^\n]*/,
      '**Scope:** Deterministic verification of Git Analytics, Unreleased Tracking & Anchor Staleness (`analyze_commit_patterns`, `check_entry_staleness`, `get_unreleased_commits`) against strict error handling constraints.'
    );
    const gitPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB & Repository Scope**: Pass `use_test_db: true` on EVERY live Direct MCP call (`analyze_commit_patterns`, `check_entry_staleness`, `get_unreleased_commits`), and pass explicit `repo: "memory-journal-mcp"` (or `workspace_id: "memory-journal-mcp", project_number: 5`) for `analyze_commit_patterns` / `get_unreleased_commits` and `workspace_id: "memory-journal-mcp"` (`project_number: 5`) or `"*"` for `check_entry_staleness` when the server CWD is outside a registered git repository (`"test-ws"` has no registered repository path in `projectRegistry`, so `check_entry_staleness({ workspace_id: "test-ws" })` and `analyze_commit_patterns({ repo: "test-ws" })` reject with `VALIDATION_ERROR`).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block non-string JSON schema mismatches (`summary: "true"`, `include_invalidated: "true"`, `workspace_id: 123`, `session_id: 123`) before transport. Verify non-string type mismatches and boundary matrix via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/git-part2-validation.test.ts`, `tests/unit/git-tools.test.ts`, and `tests/unit/git-workdir-target-resolution.test.ts`.',
      '',
      '| Tool                      | Happy Path                                                                                                                                      | Domain Error Test                                                                                                                                                                                                             | Zod Empty Param (`{}`)                                                                                          | Zod Type Mismatch                                                                                                                     |',
      '| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |',
      '| `analyze_commit_patterns` | Analyze recent commits (`repo: "memory-journal-mcp", maxCount: 10`), `workspace_id: "memory-journal-mcp", project_number: 5, max_count: 5` -> `{ success: true, analysis }` | `maxCount: 0` / `10001`, conflicting `maxCount: 2, limit: 5` / `maxCount: 2, max_count: 5`, conflicting `repo: "memory-journal-mcp", workspace_id: "db-mcp"`, blank `workspace_id: "   "` / `repo: ""`, unregistered `repo: "test-ws"`, `workspace_id: "*"`, mismatched `project_number: 999`, `cwd: "../../etc"` (`VALIDATION_ERROR` / `PATH_TRAVERSAL`) | Succeeds in repo CWD (`maxCount: 50`); rejects with `VALIDATION_ERROR` outside a git repo (`No git repository found at server cwd`) | `maxCount: "abc"`, `project_number: "abc"`, `unknown_key: "abc"` (`VALIDATION_ERROR`); `workspace_id: 123` (`stdio-transport`)         |',
      '| `check_entry_staleness`   | Check anchored/recent entries (`workspace_id: "memory-journal-mcp", project_number: 5, limit: 3`), valid `entry_id`, `workspace_id: "*"` -> `{ success: true, results }` | Unregistered `workspace_id: "test-ws"`, nonexistent `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `limit: 0` / `51`, `project_number: 0` / `999`, conflicting `entry_id: 1, entryId: 2` / `include_invalidated: true, includeInvalidated: false` / `workspace_id` vs `workspaceId` / `project_number` vs `projectNumber`, blank `workspace_id: "   "` / `workspaceId: "   "` / `session_id: "   "`, conflicting `repo: "db-mcp"` or `cwd` (`VALIDATION_ERROR`) | Succeeds when default workspace has registered `projectRegistry` path; rejects with `VALIDATION_ERROR` when unregistered | `entry_id: "abc"`, `limit: "abc"`, `project_number: "abc"`, `unknown_key: "abc"` (`VALIDATION_ERROR`); `include_invalidated: "true"` (`stdio-transport`) |',
      '| `get_unreleased_commits`  | List commits since latest tag (`repo: "memory-journal-mcp", summary: true`), `workspace_id: "memory-journal-mcp", project_number: 5, maxCount: 5` -> `{ success: true, changelog }` | `maxCount: 0` / `5001`, conflicting `maxCount: 2, limit: 5` / `maxCount: 2, max_count: 5`, blank `workspace_id: "   "` / `repo: ""` / `cwd: "   "`, unregistered `repo: "test-ws"`, `workspace_id: "*"`, mismatched `project_number: 999`, `cwd: "../../etc"`, unsupported `ref: "--exec=id"` (`VALIDATION_ERROR` / `PATH_TRAVERSAL`) | Succeeds in repo CWD (`maxCount: 100`); rejects with `VALIDATION_ERROR` outside a git repo (`No git repository found at server cwd`) | `maxCount: "abc"`, `project_number: "abc"`, `unknown_key: "abc"` (`VALIDATION_ERROR`); `summary: "true"` (`stdio-transport`)            |',
      '',
      '### Specific Domain Checks',
      '',
      '- **`analyze_commit_patterns` Output & Limits**: Returns `{ success: true, analysis: { totalCommits, byType, byAuthor, breakingCount, totalInsertions, totalDeletions, totalImpact, byCategory } }` (`default: 50`, `max: 10000`) — does not report per-file churn.',
      '- **`check_entry_staleness` Scope, Aliases & Healing**: Requires a registered `projectRegistry` path (`"test-ws"` rejects with `VALIDATION_ERROR`, `"*"` skips unregistered workspaces with `skippedWorkspaces`), bounds `limit` `1–50` (capped at `20` single-workspace / `8` multi-workspace), preserves and rejects conflicting camelCase/snake_case aliases (`entry_id`/`entryId`, `include_invalidated`/`includeInvalidated`, `workspace_id`/`workspaceId`, `project_number`/`projectNumber`), and rejects blank/whitespace `workspace_id`/`workspaceId`/`session_id` with `VALIDATION_ERROR`.',
      '- **`get_unreleased_commits` Tag & Flag Safety**: Returns `{ success: true, changelog: { latestTag, commits, truncated } }` (`default: 100`, `max: 5000`, `summary: true` skips diffstats); does not accept `ref` (`.strict()` rejects `ref` with `VALIDATION_ERROR`) and maps non-git `cwd` errors cleanly to `VALIDATION_ERROR`.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test                                 | Action                                                                                                                                                                                             | Verification                                                                                                                                      |',
      '| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Registered Scope & Happy Paths       | Call `analyze_commit_patterns` (`repo: "memory-journal-mcp", maxCount: 10`), `get_unreleased_commits` (`repo: "memory-journal-mcp", summary: true`), and `check_entry_staleness` (`workspace_id: "memory-journal-mcp", project_number: 5, limit: 3`) with `use_test_db: true`, plus `use_test_db: true` alone | Registered repo/workspace calls return expected payloads; outside a repo CWD, bare `analyze_commit_patterns` / `get_unreleased_commits` return `VALIDATION_ERROR`. |',
      '| Blank Targets, Bounds & Conflicts    | Call `check_entry_staleness`, `analyze_commit_patterns`, and `get_unreleased_commits` with `maxCount` (`0`, `5001`/`10001`, `"abc"`), `limit` (`0`, `51`, `"abc"`), `entry_id` (`"abc"`, `999999`), blank `workspace_id: "   "` / `workspaceId: "   "` / `session_id: "   "` / `repo: ""`, conflicting `maxCount`/`max_count`/`limit`, `entry_id`/`entryId`, `include_invalidated`/`includeInvalidated`, `workspace_id`/`workspaceId`, `project_number`/`projectNumber`, and `unknown_key: "abc"` | Missing entry returns `RESOURCE_NOT_FOUND`; all invalid/blank/conflicting/unknown-key calls return structured `{ success: false }` (`VALIDATION_ERROR`) without raw `-32602` leakage. |',
      '| Traversal & Wire Transport Parity    | Verify `get_unreleased_commits`, `analyze_commit_patterns`, and `check_entry_staleness` with `cwd: "../../etc"`, `cwd: "   "`, `repo: "test-ws"`, `workspace_id: "*"`, unsupported `ref` on `get_unreleased_commits`, and non-string type mismatches (`summary: "true"`, `include_invalidated: "true"`, `workspace_id: 123`) via live calls + `stdio-transport.spec.ts` / `numeric-coercion.spec.ts` | Traversal/sandbox guards fail closed (`PATH_TRAVERSAL` / `VALIDATION_ERROR`), and zero raw `-32602` frames leak across stdio transport.            |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- All 3 git-part2 tools (`analyze_commit_patterns`, `check_entry_staleness`, `get_unreleased_commits`) function correctly via direct MCP and return structured `{ success: false }` handler errors without raw `-32602` leakage.',
      '- Blank/whitespace `workspace_id`/`workspaceId`/`session_id`/`repo`/`cwd`, unregistered targets (`"test-ws"`), numeric bounds (`0`, `51`, `5001`, `10001`, `"abc"`), conflicting camelCase/snake_case aliases, and `.strict()` unknown keys reject with `VALIDATION_ERROR`.',
      '- Path/CWD traversal (`../../etc`) fails closed without executing unsafe git options or leaking unmapped error details.',
    ].join('\n');
    fixedContent = fixedContent.replace(
      /(?:## Phase 14: Git Integration \(6 tools\)|## 1\. Zod Boundary & Type Mismatch Matrix)[\s\S]*$/,
      gitPart2Body
    );
  }
  if (file === 'test-tool-group-github-part1.md') {
    const githubPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`, `get_github_context`, `get_kanban_board`, `move_kanban_item`, `add_kanban_item`, `delete_kanban_item`, `create_github_issue_with_entry`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "memory-journal-mcp"` and `project_number: 5` for happy paths when running outside repo CWD under multi-workspace `projectRegistry`. For mutation checks, create a disposable `[TEST]` issue (`create_github_issue_with_entry`), exercise `move_kanban_item` / `delete_kanban_item` / `add_kanban_item`, then remove any temporary Project #5 item (`delete_kanban_item`) and delete the disposable issue (`gh issue delete <N> --yes`) so Project #5 returns to baseline (`totalItems: 10`, zero open issues).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks non-matching JSON schema types (`include_comments: "true"`, `summary_only: "true"`, `item_id: 123`, `target_status: 123`, `title: 123`, `workspace_id: 123`) before transport. Verify raw MCP `{}` and non-string type mismatches via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/payloads-github.spec.ts`, `tests/e2e/payloads-github-degradation.spec.ts`, `tests/handlers/github-tool-handlers.test.ts`, and `tests/handlers/tool-output-schemas.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `get_github_issues` | `workspace_id: "memory-journal-mcp", state: "open" / "closed", limit: 5` (also `repo: "neverinfamous/memory-journal-mcp"` / `project_number: 5`) | Nonexistent repo (`RESOURCE_NOT_FOUND`), `limit: 0` / `501`, `state: "invalid"`, `q: "bug"`, blank `workspace_id` / `owner` / `repo`, `workspace_id: "*"` alone / `"default"`, `repo: "../../etc"` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`limit: 20`, `state: "open"`); returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) under multi-workspace `projectRegistry` outside repo CWD | `limit: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`); `workspace_id: 123` (`stdio-transport`) |',
      '| `get_github_prs` | `workspace_id: "memory-journal-mcp", state: "all" / "closed", limit: 5` (also `repo: "neverinfamous/memory-journal-mcp"`) | Nonexistent repo (`RESOURCE_NOT_FOUND`), `limit: 0` / `501`, `state: "invalid"`, `q: "fix"`, blank `owner` / `repo` / `workspace_id`, `workspace_id: "*"` alone / `"default"` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`limit: 20`, `state: "open"`); returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) under multi-workspace `projectRegistry` outside repo CWD | `limit: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`); `workspace_id: 123` (`stdio-transport`) |',
      '| `get_github_issue` | `issue_number: 622, include_comments: true, truncate_body: 50, workspace_id: "memory-journal-mcp"` (plus `issue_id` alias and string `"622"`) | `issue_number: 999999` (`RESOURCE_NOT_FOUND`), `issue_number: 0` / `-1`, `truncate_body: -1` / `100001`, conflicting `issue_number` + `issue_id`, blank `workspace_id` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`issue_number` required; `zod-sweep` / `get_github_issue({ use_test_db: true })`) | `issue_number: "abc"` / `1.5`, `truncate_body: "abc"`, `include_comments: "true"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_github_pr` | `pr_number: 663, truncate_body: 50, workspace_id: "memory-journal-mcp"` (plus `pr_id` alias) | `pr_number: 999999` (`RESOURCE_NOT_FOUND`), `pr_number: 0` / `-1`, `truncate_body: -1` / `100001`, conflicting `pr_number` + `pr_id`, blank `workspace_id` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`pr_number` required; `zod-sweep` / `get_github_pr({ use_test_db: true })`) | `pr_number: "abc"` / `1.5`, `truncate_body: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_github_context` | `workspace_id: "memory-journal-mcp", project_number: 5` (also `repo: "neverinfamous/memory-journal-mcp"`) | `owner` only (`CONFIGURATION_ERROR`), `path: "src"`, blank `repo` / `workspace_id`, `workspace_id: "*"` alone, unregistered `workspace_id` (`VALIDATION_ERROR`); nonexistent repo degrades (`degraded`, `warning`) | Should succeed (returns repo context in git CWD; degrades gracefully to `{ repoName: null, issueCount: 0, ... }` outside git repo) | `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`); `workspace_id: 123` (`stdio-transport`) |',
      '| `get_kanban_board` | `project_number: 5, workspace_id: "memory-journal-mcp"` (`summary_only: true`, `item_limit: 0` / `2`, and `project_number: 5, workspace_id: "*"` read) | `project_number: 99999` without `owner` (`VALIDATION_ERROR`); `project_number: 99999, owner: "neverinfamous"` (`RESOURCE_NOT_FOUND`); mismatched `workspace_id`/`project_number`, `item_limit: -1` / `101`, `workspace_id: "*"` alone (`VALIDATION_ERROR`) | Returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) under multi-workspace `projectRegistry` outside repo CWD | `project_number: "abc"`, `item_limit: "abc"` / `1.5`, `summary_only: "true"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `move_kanban_item` | `project_number: 5, item_id: <temp_id>, target_status: "In Progress", workspace_id: "memory-journal-mcp"` | `target_status: "Nonexistent"` (`VALIDATION_ERROR` with `availableStatuses`), `item_id: "nonexistent-item-999"` (`GITHUB_API_ERROR`), blank `item_id` / `target_status`, `workspace_id: "*"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`item_id` and `target_status` required; `zod-sweep`) | `project_number: "abc"`, `item_id: 123`, `target_status: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `add_kanban_item` | `issue_number: <temp>, project_number: 5, workspace_id: "memory-journal-mcp"` (idempotent on re-call) | `issue_number: 999999` (`RESOURCE_NOT_FOUND`), `issue_number: 0` / `-1`, conflicting `issue_number` + `issue_id`, `workspace_id: "*"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`issue_number` required; `zod-sweep`) | `issue_number: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `delete_kanban_item` | `project_number: 5, item_id: <temp_id>, workspace_id: "memory-journal-mcp"` (untethers item; underlying issue stays `OPEN`) | `item_id: "nonexistent-item-999"` (`GITHUB_API_ERROR`, `category: "github"`), blank `item_id`, `workspace_id: "*"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`item_id` required; `zod-sweep`) | `project_number: "abc"`, `item_id: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `create_github_issue_with_entry` | `title: "[TEST] ...", project_number: 5, initial_status: "Ready", workspace_id: "memory-journal-mcp"` (also `journal_content` alias) | Blank `title` / `initial_status`, `labels: [""]`, `assignees: ["   "]`, `tags: ["   "]`, `milestone_number: 0`, conflicting `entry_content` + `journal_content`, `workspace_id: "*"`, mismatched scope (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`title` required; `zod-sweep`) | `title: 123`, `milestone_number: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **OutputSchema Compliance (`move_kanban_item`)**: For `move_kanban_item(target_status: "Nonexistent")`, the error response returns `availableStatuses` (`VALIDATION_ERROR`) without triggering a `-32602` OutputSchema validation error (`MoveKanbanItemOutputSchema` and `tests/handlers/tool-output-schemas.test.ts`).',
      '- **`get_kanban_board(99999)` & `delete_kanban_item` Error Contracts**: Under active `projectRegistry`, `get_kanban_board({ project_number: 99999 })` without `owner` fails closed with `VALIDATION_ERROR` (`project_number 99999 is not registered in projectRegistry...`), while explicit `owner: "neverinfamous"` returns `RESOURCE_NOT_FOUND`; `delete_kanban_item` with an invalid GraphQL node ID returns `GITHUB_API_ERROR` (`category: "github"`).',
      '- **Alias & Scope Interceptions**: `issue_id` (`get_github_issue`, `add_kanban_item`), `pr_id` (`get_github_pr`), and `journal_content` (`create_github_issue_with_entry`) promote cleanly when canonical keys are absent, reject conflicts with `VALIDATION_ERROR`, and `get_github_issues`/`get_github_prs` reject `q`/`query`/`search` while `get_github_context` rejects `path`.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Issue & Kanban Lifecycle | Call `create_github_issue_with_entry` (`title: "[TEST] ..."`, `project_number: 5`, `initial_status: "Ready"`, `use_test_db: true`), `get_kanban_board`, `move_kanban_item` (`"Nonexistent"` then `"In Progress"`), `delete_kanban_item`, `get_github_issue` (`OPEN`), `add_kanban_item` (twice for idempotency), then clean up (`delete_kanban_item` + `gh issue delete <N> --yes`) | Lifecycle succeeds end-to-end, `availableStatuses` passes OutputSchema validation, underlying issue survives `delete_kanban_item`, and cleanup restores Project #5 baseline (`totalItems: 10`, zero open issues). |',
      '| Scope, Wildcards & Blanks | Call `get_github_issues`, `get_github_prs`, `get_github_context`, `get_kanban_board`, and write tools with omitted repo (`CONFIGURATION_ERROR` / graceful degradation on `get_github_context`), blank `owner`/`repo`/`workspace_id`, `"default"`, `repo: "../../etc"`, unregistered/mismatched scope, and `workspace_id: "*"` (alone on reads, any on writes) | Every invalid or unauthorized scope fails closed (`VALIDATION_ERROR` / `CONFIGURATION_ERROR`) without silently mutating production or fallback targets. |',
      '| Bounds, Conflicts & Strict Keys | Call `get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`, `get_github_context`, `get_kanban_board`, `move_kanban_item`, `add_kanban_item`, `delete_kanban_item`, and `create_github_issue_with_entry` with out-of-range numbers, invalid enums/strings, alias conflicts (`issue_number`+`issue_id`, `pr_number`+`pr_id`, `entry_content`+`journal_content`, `use_test_db`+`useTestDb`), and `unknown_key_xyz: 123` | Every invalid call returns structured `{ success: false }` (`VALIDATION_ERROR`) with zero raw `-32602` leakage. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- GitHub proxying safely catches 404s and 401s from the Octokit API.',
      '- OutputSchemas are not broken by enriched error states (`availableStatuses` on `move_kanban_item`).',
      '- All 10 GitHub part1 tools pass happy-path, alias, scope/wildcard, numeric/string bound, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable `[TEST]` issues and Kanban items are cleaned up afterward, restoring Project #5 baseline (`totalItems: 10`, zero open issues).',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, githubPart1Body);
  }
  if (file === 'test-schemas.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Verify all 108 outputSchema tools return `structuredContent` \(not raw text\)\. `mj_execute_code` is intentionally excluded \(109 total tools\)/,
      '**Scope:** Verify all 109 outputSchema tools return `structuredContent` (not raw text). `mj_execute_code` is intentionally excluded (110 total tools)'
    );
  }
  if (file === 'test-tool-group-github-part2.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Deterministic verification of the GitHub suite (`close_github_issue_with_entry`, `create_github_milestone`, `create_github_project`, `delete_github_milestone`, `get_copilot_reviews`, `get_github_milestone`, `get_github_milestones`, `get_repo_insights`, `update_github_milestone`) against strict error handling constraints.'
    );
    const githubPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`close_github_issue_with_entry`, `create_github_milestone`, `create_github_project`, `delete_github_milestone`, `get_copilot_reviews`, `get_github_milestone`, `get_github_milestones`, `get_repo_insights`, `update_github_milestone`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "memory-journal-mcp"` and `project_number: 5` (or `repo: "neverinfamous/memory-journal-mcp"`) for happy paths when running outside repo CWD under multi-workspace `projectRegistry`. For mutation checks, create a disposable `[TEST]` issue (`create_github_issue_with_entry`), disposable `[TEST]` milestone (`create_github_milestone`), and optional disposable `[TEST]` project (`create_github_project`), exercise `close_github_issue_with_entry` / `update_github_milestone` / `delete_github_milestone`, remove any temporary Project #5 Kanban item (`delete_kanban_item`) **before** deleting the disposable issue (`gh issue delete <N> --yes`, so GitHub does not orphan a `REDACTED` Project v2 item), delete any disposable project (`gh project delete <N> --owner neverinfamous`), and confirm `gh issue list --state open -> []` plus baseline milestones (`#2`, `#87`, `#130` open; `#115` closed).',
      '> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks non-matching JSON schema types (`title: 123`, `sections: 123`, `confirm: "true"`, `move_to_done: "true"`, `workspace_id: 123`) before transport. Verify raw MCP `{}` and non-string type mismatches via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/payloads-github.spec.ts`, `tests/e2e/payloads-github-degradation.spec.ts`, `tests/handlers/github-tool-handlers.test.ts`, `tests/handlers/create-github-project.test.ts`, and `tests/handlers/tool-output-schemas.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `close_github_issue_with_entry` | Close disposable `[TEST]` issue (`issue_number: <temp>, resolution_notes: "Verified", comment: "Closing", move_to_done: true, project_number: 5, workspace_id: "memory-journal-mcp"`), also `issue_id` alias | `issue_number: 999999` (`RESOURCE_NOT_FOUND`), already-closed issue (`VALIDATION_ERROR`), `issue_number: 0` / `-1`, `tags: ["   "]`, conflicting `issue_number` + `issue_id`, `workspace_id: "*"` / `"   "`, omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`issue_number` required; `zod-sweep` / `close_github_issue_with_entry({ use_test_db: true })`) | `issue_number: "abc"` / `1.5`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `create_github_milestone` | `title: "[TEST] ...", description: "...", due_on: "2027-01-15", workspace_id: "memory-journal-mcp"` | `title: ""` / `"   "`, `due_on: "2026-02-30"`, `workspace_id: "*"` / `"   "`, omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`title` required; `zod-sweep` / `create_github_milestone({ use_test_db: true })`) | `title: 123`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `create_github_project` | `title: "[TEST] Disposable Board", template_project_number: 5, workspace_id: "memory-journal-mcp"` (or `link_repo: false`), then `gh project delete <N> --owner neverinfamous` | `title: ""` / `"   "`, `template_project_number: 0` / `-1` / `99999` (`RESOURCE_NOT_FOUND`), `workspace_id: "*"` / `"   "`, omitted owner (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`title` required; `zod-sweep` / `create_github_project({ use_test_db: true })`) | `title: 123`, `template_project_number: "abc"` / `1.5`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `delete_github_milestone` | `milestone_number: <temp>, confirm: true, workspace_id: "memory-journal-mcp"` | `milestone_number: 999999, confirm: true` (`GITHUB_API_ERROR`), `confirm: false` / omitted `confirm`, `milestone_number: 0` / `-1`, conflicting `milestone_number` + `milestone_id`, `workspace_id: "*"` (`VALIDATION_ERROR`), omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`milestone_number` and `confirm: true` required; `zod-sweep`) | `milestone_number: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_copilot_reviews` | `pr_number: 541` (`commented`, 6 comments) & `pr_number: 653` (`none`, 0 comments), `workspace_id: "memory-journal-mcp"` (also `pr_id` alias) | `pr_number: 999999` (`RESOURCE_NOT_FOUND`), `pr_number: 0` / `-1`, conflicting `pr_number` + `pr_id`, `workspace_id: "*"` alone / `"   "` (`VALIDATION_ERROR`), omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`pr_number` required; `zod-sweep` / `get_copilot_reviews({ use_test_db: true })`) | `pr_number: "abc"` / `1.5`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_github_milestone` | `milestone_number: 2, workspace_id: "memory-journal-mcp"` (also `milestone_id` alias and string `"130"`) | `milestone_number: 999999` (`RESOURCE_NOT_FOUND`), `milestone_number: 0` / `-1`, conflicting `milestone_number` + `milestone_id`, `workspace_id: "*"` alone / `"   "` (`VALIDATION_ERROR`), omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`milestone_number` required; `zod-sweep` / `get_github_milestone({ use_test_db: true })`) | `milestone_number: "abc"` / `1.5`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_github_milestones` | `workspace_id: "memory-journal-mcp", state: "open" / "closed" / "all", limit: 5` (also `repo: "neverinfamous/memory-journal-mcp"`, `project_number: 5`, and `workspace_id: "*"` + `repo`) | `state: "invalid"`, `limit: 0` / `101`, `q: "bug"`, `workspace_id: "*"` alone / `"   "`, `project_number: 0` (`VALIDATION_ERROR`); nonexistent repo (`RESOURCE_NOT_FOUND`) | Succeeds in repo CWD (`state: "open"`, `limit: 20`); returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) under multi-workspace `projectRegistry` outside repo CWD | `limit: "abc"` / `1.5`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `get_repo_insights` | `workspace_id: "memory-journal-mcp"` with default `stars`, `"traffic"`, `"referrers"`, `"paths"`, `["stars", "traffic"]`, `"all"` (also `workspace_id: "*"` + `repo`) | `sections: "invalid"` / `["stars", "invalid"]`, `workspace_id: "*"` alone / `"   "`, `owner: ""`, `repo: "../../etc"`, `project_number: 0` (`VALIDATION_ERROR`); inaccessible `traffic` / nonexistent repo (`GITHUB_API_ERROR`) | Succeeds in repo CWD (`sections: "stars"`); returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) under multi-workspace `projectRegistry` outside repo CWD | `sections: 123`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `update_github_milestone` | `milestone_number: <temp>, title: "[TEST] ...", description: "...", due_on: "2027-02-20T12:00:00Z"`, then `due_on: null, state: "closed"` (`workspace_id: "memory-journal-mcp"`, also `milestone_id` alias) | `milestone_number: 999999, state: "closed"` (`GITHUB_API_ERROR`), `state: "invalid"`, `title: ""`, `due_on: "2026-02-30"`, `milestone_number: 0` / `-1`, conflicting `milestone_number` + `milestone_id`, `workspace_id: "*"` (`VALIDATION_ERROR`), omitted repo (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`milestone_number` required; `zod-sweep` / `update_github_milestone({ use_test_db: true })`) | `milestone_number: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **OutputSchema Compliance (`get_repo_insights` & `create_github_project`)**: Verify `get_repo_insights(sections: "traffic")` and `get_repo_insights(sections: ["stars", "traffic"])` against a repo without push access (e.g., `owner: "octocat", repo: "Hello-World"`) return structured `GITHUB_API_ERROR` without leaking partial fields or triggering `-32602` OutputSchema validation errors (`RepoInsightsOutputSchema`, `CreateGitHubProjectOutputSchema`, `tests/handlers/tool-output-schemas.test.ts`).',
      '- **Alias & Conflict Interceptions**: `issue_id` (`close_github_issue_with_entry`), `milestone_id` (`get_github_milestone`, `update_github_milestone`, `delete_github_milestone`), `pr_id` (`get_copilot_reviews`), and `short_description`/`template_project` (`create_github_project`) promote cleanly when canonical keys are absent and reject conflicts with `VALIDATION_ERROR`; `use_test_db` + `useTestDb` conflicts reject fail-closed; `get_github_milestones` rejects `q`/`query`/`search`.',
      '- **Copilot & Milestone Contracts**: `get_copilot_reviews` returns fenced inline Copilot comments on `#541`, `state: "none"` on `#653`, and `RESOURCE_NOT_FOUND` on `#999999`; milestones accept `YYYY-MM-DD`, ISO-8601, and `null` for `due_on` and require `confirm: true` on deletion.',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Issue Close & Milestone Lifecycle | Run `create_github_milestone` -> `update_github_milestone` (ISO-8601, `due_on: null`, `state: "closed"`) -> `get_github_milestone` -> `delete_github_milestone(confirm: true)`, and create a disposable `[TEST]` issue (`create_github_issue_with_entry`) -> `close_github_issue_with_entry(move_to_done: true)` -> repeat `close_github_issue_with_entry` (`already closed`), then clean up (`delete_kanban_item` before `gh issue delete <N> --yes`) | Lifecycle succeeds end-to-end, already-closed issue returns `VALIDATION_ERROR`, and cleanup restores baseline (`gh issue list --state open -> []`, milestones `#2`, `#87`, `#130` open and `#115` closed). |',
      '| Insights, Copilot & Scope Guards | Call `get_repo_insights` (`stars`, `traffic`, `referrers`, `paths`, `["stars", "traffic"]`, `all`, inaccessible `octocat/Hello-World` `traffic`), `get_copilot_reviews` (`541`, `653`, `999999`), and `get_github_milestones` with omitted target (`CONFIGURATION_ERROR`), `workspace_id: "*"` (allowed with `repo` on reads, rejected on writes), blank fields, and `repo: "../../etc"` | Partial/403 insight failures and missing PRs/repos pass OutputSchema cleanly; invalid or unauthorized scopes fail closed without raw `-32602` leakage. |',
      '| Bounds, Conflicts & Strict Keys | Call `close_github_issue_with_entry`, `create_github_milestone`, `create_github_project`, `update_github_milestone`, `delete_github_milestone`, `get_github_milestone`, `get_github_milestones`, `get_copilot_reviews`, and `get_repo_insights` with `{}` / invalid numbers (`"abc"`, `0`, `-1`, `1.5`), invalid enums/dates/sections/tags, conflicting aliases (`issue_id`, `milestone_id`, `pr_id`, `useTestDb`), and `unknown_key_xyz: 123` | Every invalid call returns structured `{ success: false }` (`VALIDATION_ERROR` / `CONFIGURATION_ERROR`) with zero raw `-32602` leakage. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- GitHub proxying safely catches 404s, 403s, and 401s from the Octokit API.',
      '- OutputSchemas are not broken by partial/error states (`get_repo_insights(sections: "traffic")` / `["stars", "traffic"]`, `RESOURCE_NOT_FOUND`, `GITHUB_API_ERROR`).',
      '- All 9 GitHub part2 tools pass happy-path, alias, scope/wildcard, numeric/string/date bound, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable `[TEST]` issues, milestones, and any disposable projects are cleaned up afterward (`delete_kanban_item` before `gh issue delete`; `gh project delete`), restoring baseline open issues (`[]`) and milestones (`#2`, `#87`, `#130` open; `#115` closed).',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, githubPart2Body);
  }
  if (file === 'test-tool-group-team-part1.md') {
    const teamPart1Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_add_author_alias`, `team_batch_create_entries`, `team_create_entry`, `team_get_collaboration_matrix`, `team_get_recent`, `team_import_markdown`, `team_list_deleted_entries`, `team_rebuild_vector_index`, `team_restore_entry`, `team_update_entry`, `team_semantic_search`, `team_get_cross_project_insights`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "test-ws"` and `project_number: 999` so queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`. Clean up every disposable entry (`team_batch_delete_entries(..., permanent: true)`) and temporary alias (`team_remove_author_alias`) afterward.',
      '> - **Client / `PreToolUse` Pre-Validation, Missing Team DB & Unavailable Vector**: Host `PreToolUse` denies `team_update_entry` without explicit top-level `workspace_id`, blocks `workspace_id: ""` / `"*"` pre-transport on team mutation tools, and client JSON Schema pre-validation blocks wrong primitive types (`content: 123`, `alias: 123`, `entries: "abc"`, `source_dir: 123`, `workspace_id: 123`) before transport. Verify raw MCP `{}`, type mismatches, unconfigured Team DB (`{ success: false, code: "CONFIGURATION_ERROR" }`), and unavailable vector fallbacks (`CONFIGURATION_ERROR` when `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-team.spec.ts`, and `tests/handlers/team-*.test.ts` / `tests/handlers/alias-tools.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `team_add_author_alias` | Add disposable alias (`workspace_id: "test-ws", project_number: 999, alias: "tmp_alias", canonical_author: "tmp_canon"`), then `team_remove_author_alias` | `alias: ""` / `"   "` (`VALIDATION_ERROR`), existing member `alias: "chris"` (`VALIDATION_ERROR`), duplicate alias (`QUERY_FAILED`), blank `workspace_id: "   "`, `workspace_id: "*"`, mismatched `project_number: 5` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`alias` and `canonical_author` required; `zod-sweep`) | `alias: 123` (`stdio-transport`), `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_batch_create_entries` | Create 2 disposable entries (`workspace_id: "test-ws", project_number: 999`), then `team_batch_delete_entries(..., permanent: true)` | `entries: []` / >50 items / blank item `content: "   "` / `tags: ["   "]` / `tags: ["bad\\u0001tag"]`, blank root or item `workspace_id: "   "`, `workspace_id: "*"`, missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`entries` required; `zod-sweep`) | `entries: "abc"` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_create_entry` | Create disposable entry (`workspace_id: "test-ws", project_number: 999`), then `team_batch_delete_entries(..., permanent: true)` | `content: ""` / `"   "`, `tags: ["   "]` / `tags: ["bad\\u0001tag"]`, blank `workspace_id: "   "`, `workspace_id: "*"`, missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`); `entry_type: "invalid"` auto-heals (`other`, `tags: ["invalid"]`) under default `agentHealing` (`VALIDATION_ERROR` when `agentHealing: false`) | `VALIDATION_ERROR` (`content` required; `zod-sweep`) | `content: 123` (`stdio-transport` / `boundary`), `pr_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_collaboration_matrix` | Fetch matrix (`workspace_id: "test-ws", project_number: 999` -> `alice`, `bob`, `chris`) | `limit: 0` / `101` / `501`, `period: "invalid"`, blank `workspace_id: "   "`, `workspace_id: "*"` alone, missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` under multi-workspace `projectRegistry` outside CWD | `limit: "abc"` / `1.5`, `period: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_recent` | Fetch recent (`workspace_id: "test-ws", project_number: 999, limit: 10`) | `limit: 0` / `501`, `sort_by: "invalid"`, `cursor` + `offset` conflict, blank `workspace_id: "   "`, `workspace_id: "*"` alone, missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` under multi-workspace `projectRegistry` outside CWD | `limit: "abc"`, `offset: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_import_markdown` | Dry-run import inside `ALLOWED_IO_ROOTS` (`workspace_id: "test-ws", project_number: 999, source_dir: "<allowed_root>/tmp_team_md", dry_run: true`) | `source_dir: "../escape"` (`PATH_TRAVERSAL`), `source_dir: "   "`, blank `workspace_id: "   "`, `workspace_id: "*"`, `limit: 0` / `501`, missing `project_number` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`source_dir` required; `zod-sweep`) | `source_dir: 123` (`stdio-transport`), `limit: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_list_deleted_entries` | List deleted (`workspace_id: "test-ws", project_number: 999`) | `limit: 0` / `501`, `offset: -1`, blank `workspace_id: "   "`, `workspace_id: "*"`, missing `project_number` for `"test-ws"` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` under multi-workspace `projectRegistry` outside CWD | `limit: "abc"`, `offset: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_rebuild_vector_index` | Rebuild (`workspace_id: "test-ws", project_number: 999` -> `success: true`, `entriesIndexed >= 0`) | Blank `workspace_id: "   "`, `project_number: 0` (`VALIDATION_ERROR`); unavailable vector backend (`CONFIGURATION_ERROR` via `tests/handlers/team-vector.test.ts` when `vectorIndex.available === true`) | Should succeed (`{ success: true, entriesIndexed >= 0 }`) | `project_number: "abc"`, `workspace_id: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_restore_entry` | Soft-delete disposable entry (`team_delete_entry`) then restore (`team_restore_entry`), then `permanent: true` cleanup | `entry_id: 999999` & active non-deleted entry (`RESOURCE_NOT_FOUND`), blank `workspace_id: "   "`, `workspace_id: "*"`, `entry_id: 0`, `project_number: 0` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`entry_id` required; `zod-sweep`) | `entry_id: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_update_entry` | Update disposable entry (`workspace_id: "test-ws"`, with and without `project_number`), then `permanent: true` cleanup | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `content: ""` / `"   "`, `tags: ["   "]` / `["bad\\u0001tag"]`, stale `expected_version` (`VERSION_CONFLICT`), no mutable fields, blank `workspace_id: "   "`, `workspace_id: "*"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`entry_id` required; `zod-sweep`) | `entry_id: "abc"`, `content: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Unavailable Team Vector (`team_semantic_search` & `team_rebuild_vector_index`)**: Calling `team_semantic_search(workspace_id: "test-ws")` without `project_number` fails closed with `VALIDATION_ERROR` (`Missing project_number...`); when `memory://health` reports `vectorIndex.available === true`, unavailable-vector `CONFIGURATION_ERROR` fallback (`"Team vector search not available"`) is verified via `tests/handlers/team-vector.test.ts`.',
      '- **Team Insights Zero-Row Shape (`team_get_cross_project_insights`)**: Calling `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)` returns `{ success: true, project_count: 0, total_entries: 0, projects: [], inactive_projects: [], inactiveThresholdDays: 7, time_distribution: [], message: "..." }`.',
      '- **Update Project Omission (`team_update_entry`)**: Calling `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "...")` with `project_number` omitted updates the entry cleanly by falling back to `existing.projectNumber` (`999`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Team DB Missing & Vector Fallback | Verify `team_create_entry`–`team_update_entry` with unconfigured TEAM_DB_PATH and `team_rebuild_vector_index`/`team_semantic_search` with uninitialized vector backend via `tests/e2e/payloads-team.spec.ts` and `tests/handlers/team-*.test.ts` (when live `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) | Every team tool returns structured `{ success: false, code: "CONFIGURATION_ERROR" }` without crashing the MCP worker or leaking `-32602`. |',
      '| Blank Workspace, Tags & Strict Scope | Call `team_create_entry`, `team_batch_create_entries`, `team_get_recent`, `team_list_deleted_entries`, `team_update_entry`, `team_restore_entry`, `team_add_author_alias`, `team_get_collaboration_matrix`, `team_import_markdown`, and `team_rebuild_vector_index` with `workspace_id: "   "` / `""`, `tags: ["   "]`, `content: "   "`, invalid bounds, and `unknown_key_xyz: 123` (via unit/E2E when blocked by `PreToolUse`) | Every invalid call fails closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`) instead of silently falling back to CWD/`default` or storing blank content/tags. |',
      '| Disposable Lifecycle & Seed Safety | Create disposable entries (`team_create_entry`, `team_batch_create_entries`) and alias (`team_add_author_alias`), exercise `team_update_entry` (with/without `project_number`), `team_delete_entry` -> `team_list_deleted_entries` -> `team_restore_entry`, then permanently delete all disposable entries (`team_batch_delete_entries(..., permanent: true)`) and remove the test alias (`team_remove_author_alias`) | `S11`/`S12`/`S15–S17` seed entries, baseline `8` tags in `"test-ws"`, and aliases remain completely intact after cleanup. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Team Database missing context natively halts and warns user (`{ success: false, code: "CONFIGURATION_ERROR" }`) without crashing the MCP worker.',
      '- Missing models/uninitialized vector managers do not crash vector fallback pipelines (`CONFIGURATION_ERROR` via `team-vector.test.ts`).',
      '- All 10 Team part1 tools pass happy-path, blank/whitespace `workspace_id`/`content`/`tags`, numeric/string/batch bounds, path-traversal, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable entries and author aliases created in `testDb` (`use_test_db: true`) are permanently cleaned up afterward, leaving `S11`/`S12`/`S15–S17` and baseline `8` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, teamPart1Body);
  }
  if (file === 'test-tool-group-team-part2.md') {
    const teamPart2Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_add_member`, `team_batch_delete_entries`, `team_delete_entry`, `team_get_cross_project_insights`, `team_get_statistics`, `team_link_entries`, `team_list_members`, `team_remove_author_alias`, `team_search`, `team_update_member_role`, `team_semantic_search`, `team_update_entry`, plus setup `team_create_entry`, `team_add_author_alias`, `team_remove_member`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "test-ws"` and `project_number: 999` so queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`. Permanently clean up every disposable entry (`team_batch_delete_entries(..., permanent: true)`), alias (`team_remove_author_alias`), and member (`team_remove_member`) afterward.',
      '> - **Client / `PreToolUse` Pre-Validation, Missing Team DB & Unavailable Vector**: Host `PreToolUse` denies `team_update_entry` / `team_link_entries` without explicit concrete top-level `workspace_id`, blocks `workspace_id: ""` / `"*"` pre-transport on team mutation tools, and client JSON Schema pre-validation blocks wrong primitive types (`entry_ids: "abc"`, `from_entry_id: "abc"`, `author: 123`, `entry_id: "abc"`, `limit: "abc"`, `alias: 123`) before transport. Verify raw MCP `{}`, type mismatches, unconfigured Team DB (`{ success: false, code: "CONFIGURATION_ERROR" }`), and unavailable vector fallbacks (`CONFIGURATION_ERROR` when `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-team.spec.ts`, and `tests/handlers/team-*.test.ts` / `tests/handlers/alias-tools.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `team_add_member` | Add disposable member (`author: "tmp_member_s10", role: "viewer", display_name: "Temp Member"`), then `team_remove_member` | `author: ""` / `"   "` / `"bad\\nauthor"`, `display_name: ""` / `"   "` / `"bad\\ndisplay"`, `role: "invalid"`, duplicate `author: "chris"` (`QUERY_FAILED`), `workspace_id: "test-ws"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`author` and `role` required; `zod-sweep`) | `author: 123` (`client/stdio`), `role: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_batch_delete_entries` | Permanently delete disposable entries (`workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>], permanent: true`) | `entry_ids: []` / `[0]` / >50 items (`VALIDATION_ERROR`), missing `entry_ids: [999999]` (`AGGREGATE_ERROR`), blank `workspace_id: "   "` / `"*"` (`PreToolUse` / `stdio-transport`), `project_number: 0` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`entry_ids` required; `zod-sweep`) | `entry_ids: "abc"` / `permanent: "true"` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_delete_entry` | Soft-delete disposable entry (`workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <ver>`), then `team_batch_delete_entries(..., permanent: true)` | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `entry_id: 0` (`VALIDATION_ERROR`), stale `expected_version: 99` (`CONCURRENCY_ERROR`), blank `workspace_id: "   "` / `"*"` (`PreToolUse` / `zod-sweep`) | `VALIDATION_ERROR` (`entry_id` required; `zod-sweep`) | `entry_id: "abc"` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_cross_project_insights` | Fetch insights (`workspace_id: "test-ws", project_number: 999`) + zero-row check (`min_entries: 9999` / future `start_date`/`end_date`) | `limit: 0` / `501`, `min_entries: 0`, inverted `start_date`/`end_date`, `query: "x"`, blank `workspace_id: "   "`, `workspace_id: "*"` alone (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` when `project_number` / `DEFAULT_PROJECT_NUMBER` is missing | `limit: "abc"`, `min_entries: true`, `start_date: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_statistics` | Fetch stats (`workspace_id: "test-ws", project_number: 999, group_by: "day"` / `"month"` and alias `period: "monthly"`) | `group_by: "year"`, `group_by: "day"` + conflicting `period: "month"`, `project_number: 0`, blank `workspace_id: "   "`, `workspace_id: "*"` alone (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`Missing project_number...` when default scope absent), or succeeds in single-project/default scope | `group_by: 123`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_link_entries` | Link 2 disposable entries (`workspace_id: "test-ws", project_number: 999, from_entry_id: <id1>, to_entry_id: <id2>, relationship_type: "references"`), test alias (`from`/`to`/`type`) & idempotent duplicate (`duplicate: true`) | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-link `from_entry_id === to_entry_id` (`VALIDATION_ERROR`), `relationship_type: "invalid"`, `description` >2000 chars, blank `workspace_id: "   "` / `"*"` (`PreToolUse` / `stdio-transport`) | `VALIDATION_ERROR` (`from_entry_id` and `to_entry_id` required; `zod-sweep`) | `from_entry_id: "abc"` / `true` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_list_members` | List team members (`use_test_db: true` -> `chris`) | Missing `TEAM_DB_PATH` returns `{ success: false, code: "CONFIGURATION_ERROR" }` (`payloads-team.spec.ts` / `team-member-tools.test.ts`) | Valid (all parameters optional — returns member list cleanly) | `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_remove_author_alias` | Add via `team_add_author_alias`, then remove (`workspace_id: "test-ws", project_number: 999, alias: "tmp_s10_alias"`) | `alias: ""` / `"   "` (`VALIDATION_ERROR`), `alias: "nonexistent_s10"` (`RESOURCE_NOT_FOUND`), blank `workspace_id: "   "`, mismatched `project_number: 5` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`alias` required; `zod-sweep`) | `alias: 123` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_search` | Search (`workspace_id: "test-ws", project_number: 999, query: "standup"`, `tags: ["architecture"]`, `sort_by: "importance"` / `"blended"`) | `limit: 0` / `501`, `tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, `exclude_tags: ["   "]` / `["bad\\u0001tag"]`, missing `project_number` for non-flag `"test-ws"`, blank `workspace_id: "   "` (`VALIDATION_ERROR`); `query: "   "` returns `degraded: true` | `VALIDATION_ERROR` (non-flag cross-project team searches require `project_number`) | `query: 123` (`boundary`), `limit: "abc"` (`numeric-coercion`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_update_member_role` | Add disposable member (`viewer`), promote to `"member"`, then `team_remove_member` | `role: "invalid"` (`VALIDATION_ERROR`), `author: "ghost"` (`RESOURCE_NOT_FOUND`), demote sole admin `author: "chris", role: "viewer"` (`VALIDATION_ERROR`), `author: ""` / `"bad\\nauthor"` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`author` and `role` required; `zod-sweep`) | `author: 123` (`client/stdio`), `role: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Unavailable Team Vector (`team_semantic_search`)**: Calling `team_semantic_search(workspace_id: "test-ws")` without `project_number` fails closed with `VALIDATION_ERROR` (`Missing project_number...`); when `memory://health` reports `vectorIndex.available === true`, unavailable-vector `CONFIGURATION_ERROR` fallback (`"Team vector search not available"`) is verified via `tests/handlers/team-vector.test.ts`.',
      '- **Team Insights Zero-Row Shape (`team_get_cross_project_insights`)**: Calling `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)` (or future `start_date`/`end_date`) returns `{ success: true, project_count: 0, total_entries: 0, projects: [], inactive_projects: [], inactiveThresholdDays: 7, time_distribution: [], message: "..." }`.',
      '- **Update Project Omission (`team_update_entry`)**: Calling `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "...")` with `project_number` omitted updates the entry cleanly by falling back to `existing.projectNumber` (`999`), whereas omitting `workspace_id` is denied pre-transport by host `PreToolUse` (and validated in `tests/handlers/team-admin.test.ts`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Team DB Missing & Vector Fallback | Verify all Team part2 tools with unconfigured `TEAM_DB_PATH` and `team_semantic_search` with uninitialized vector backend via `tests/e2e/payloads-team.spec.ts` and `tests/handlers/team-*.test.ts` (when live `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) | Every team tool returns structured `{ success: false, code: "CONFIGURATION_ERROR" }` without crashing the MCP worker or leaking `-32602`. |',
      '| Blank Tags, Control Chars & Strict Scope | Call `team_add_member`, `team_update_member_role`, `team_remove_author_alias`, `team_search`, `team_get_statistics`, `team_get_cross_project_insights`, `team_link_entries`, `team_delete_entry`, `team_batch_delete_entries`, and `team_list_members` with blank/control-char `author`/`display_name`/`tags`, invalid bounds, missing `project_number`, and `unknown_key_xyz: 123` | Every invalid call fails closed with `VALIDATION_ERROR`, `RESOURCE_NOT_FOUND`, `CONCURRENCY_ERROR`, or `AGGREGATE_ERROR` instead of persisting invalid strings or silently dropping tag filters. |',
      '| Disposable Lifecycle & Seed Safety | Create 2 disposable entries (`team_create_entry`), temporary member (`team_add_member`), and temporary alias (`team_add_author_alias`), exercise `team_update_entry` (with/without `project_number`), `team_link_entries`, `team_update_member_role`, `team_remove_author_alias`, `team_delete_entry`, and permanently clean up (`team_batch_delete_entries(..., permanent: true)`, `team_remove_member`) | `S11`/`S12`/`S15–S17` seed entries, baseline `8` tags in `"test-ws"`, baseline members (`chris`), and `0` aliases remain intact after cleanup. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Team Database missing context natively halts and warns user (`{ success: false, code: "CONFIGURATION_ERROR" }`) without crashing the MCP worker.',
      '- Missing models/uninitialized vector managers do not crash vector fallback pipelines (`CONFIGURATION_ERROR` via `team-vector.test.ts`).',
      '- All 10 Team part2 tools plus Domain Checks pass happy-path, blank/control-char `author`/`display_name`/`tags`, numeric/batch/self-link bounds, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable entries, links, temporary members, and temporary author aliases created in `testDb` (`use_test_db: true`) are permanently cleaned up afterward, leaving `S11`/`S12`/`S15–S17`, baseline `8` tags in `"test-ws"`, and baseline members intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, teamPart2Body);
  }
  if (file === 'test-tool-group-team-part3.md') {
    const teamPart3Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_add_to_vector_index`, `team_batch_update_entries`, `team_export_entries`, `team_get_entry_by_id`, `team_get_vector_index_stats`, `team_list_author_aliases`, `team_list_tags`, `team_remove_member`, `team_search_by_date_range`, `team_visualize_relationships`, `team_semantic_search`, `team_get_cross_project_insights`, `team_update_entry`, plus setup/teardown `team_create_entry`, `team_add_author_alias`, `team_remove_author_alias`, `team_add_member`, `team_batch_delete_entries`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "test-ws"` and `project_number: 999` so queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`. Permanently clean up every disposable entry (`team_batch_delete_entries(..., permanent: true)`), alias (`team_remove_author_alias`), and member (`team_remove_member`) afterward.',
      '> - **Client / `PreToolUse` Pre-Validation, Missing Team DB & Unavailable Vector**: Host `PreToolUse` denies `team_update_entry` without explicit concrete top-level `workspace_id`, blocks `workspace_id: ""` / `"*"` pre-transport on team mutation tools, and client JSON Schema pre-validation blocks wrong primitive types (`author: 123`, `canonical_author: 123`, `updates: "abc"`, `workspace_id: 123`, `project_number: true`, `entry_id: true`, `depth: true`, `start_date: 123`, `tag: 123`) before transport (while `relaxedNumber()` strings like `entry_id: "abc"` / `limit: "abc"` reach the server and fail with `VALIDATION_ERROR`). Verify raw MCP `{}`, type mismatches, `session_id: null` parity, unconfigured Team DB (`{ success: false, code: "CONFIGURATION_ERROR" }`), and unavailable vector fallbacks (`CONFIGURATION_ERROR` when `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-team.spec.ts`, and `tests/handlers/{team-*,alias-tools}.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `team_add_to_vector_index` | Create disposable entry (`workspace_id: "test-ws", project_number: 999`), index via `team_add_to_vector_index(entry_id: <id>, workspace_id: "test-ws", project_number: 999)` (also succeeds without `project_number` via `entry.projectNumber`), then `permanent: true` cleanup | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `entry_id: 0`, blank `workspace_id: "   "` / `"*"`, mismatched `project_number: 5` (`VALIDATION_ERROR`), unavailable vector (`CONFIGURATION_ERROR` via `team-vector.test.ts`) | `VALIDATION_ERROR` (`entry_id` required; `zod-sweep`) | `entry_id: true` (`client/stdio`), `entry_id: "abc"` / `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_batch_update_entries` | Create 2 disposable entries, update both (`workspace_id: "test-ws", project_number: 999`), test `session_id: null` (`team-part3-boundaries.test.ts`), then `team_batch_delete_entries(..., permanent: true)` | `updates: []` / >50 items / blank `content: "   "` / `tags: ["   "]` / `tags: ["bad\\u0001tag"]`, blank `workspace_id: "   "` / `"*"` (`VALIDATION_ERROR`), stale `expected_version: 99` / missing ID (`AGGREGATE_ERROR`) | `VALIDATION_ERROR` (`updates` required; `zod-sweep` / `stdio-transport`) | `updates: "abc"` (`client/stdio`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_export_entries` | Export (`workspace_id: "test-ws", project_number: 999, format: "json", limit: 5` and `format: "markdown", tags: ["architecture"]`) | `start_date: "2026-02-30"`, inverted `start_date`/`end_date`, `limit: 0` / `5001`, `tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, `format: "xml"`, blank `workspace_id: "   "`, mismatched `project_number: 5` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` when default scope absent (`team-io-validation.test.ts`) | `limit: "abc"`, `start_date: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_entry_by_id` | Fetch seeded entry (`workspace_id: "test-ws", project_number: 999, entry_id: 5, include_relationships: true`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `entry_id: 0`, missing `project_number` for `"test-ws"`, blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`entry_id` required; `zod-sweep` / `stdio-transport`) | `entry_id: true` (`client/stdio`), `entry_id: "abc"` / `project_number: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_vector_index_stats` | Fetch stats (`use_test_db: true` -> `available: true`, `itemCount: 29`, `dimensions: 384`) | `workspace_id: ""` / `"   "`, `project_number: 0` (`VALIDATION_ERROR`), unavailable vector (`CONFIGURATION_ERROR` via `team-vector.test.ts`) | Valid (all parameters optional — returns database-wide vector stats cleanly) | `workspace_id: 123`, `project_number: true`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_list_author_aliases` | Add temporary alias (`team_add_author_alias`), list with `canonical_author: "chris"` (`workspace_id: "test-ws", project_number: 999`), then `team_remove_author_alias` | `canonical_author: ""` / `"   "`, blank `workspace_id: "   "`, `project_number: 0` (`VALIDATION_ERROR`) | Valid (all parameters optional — returns `aliases: []` at baseline cleanly) | `canonical_author: 123` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_list_tags` | List tags (`workspace_id: "test-ws", project_number: 999` -> `8` baseline tags) | `workspace_id: ""` / `"   "`, `workspace_id: "*"` alone, `project_number: 0` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode; `VALIDATION_ERROR` when default scope absent | `project_number: "abc"` (`stdio-transport`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_remove_member` | Add disposable member (`team_add_member(author: "tmp_member_s11", role: "viewer")`), then `team_remove_member(author: "tmp_member_s11")` | `author: "ghost_s11"` (`RESOURCE_NOT_FOUND`), self-removal `author: "chris"`, `author: ""` / `"   "` / `"bad\\nauthor"` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`author` required; `zod-sweep` / `stdio-transport`) | `author: 123` (`client/stdio`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_search_by_date_range` | Search (`workspace_id: "test-ws", project_number: 999, start_date: "2020-01-01", end_date: "2030-12-31", limit: 5` -> `count: 5`, `next_cursor`) | `start_date: "2026-02-30"`, inverted `start_date`/`end_date`, `limit: 0` / `501`, `tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, `exclude_tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, oversized `cursor` (>500), missing `project_number`, blank `workspace_id: "   "` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`start_date` and `end_date` required; `zod-sweep` / `stdio-transport`) | `limit: "abc"`, `start_date: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_visualize_relationships` | Visualize (`entry_id: 5`, `tag: "architecture"`, or recent in `workspace_id: "test-ws", project_number: 999`; `limit: 501` clamps to `500`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), `entry_id: 0`, `depth: 0` / `6`, `limit: 0`, `tag: ""` / `"   "` / `"bad\\u0001tag"`, blank `workspace_id: "   "` (`VALIDATION_ERROR`) | Succeeds in repo CWD (`memory-journal-mcp` / `5`) or single-workspace mode (`TeamVisualizeRelationshipsSchemaMcp` omits premature `depth` default) | `entry_id: "abc"` / `true`, `depth: true`, `tag: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Unavailable Team Vector (`team_semantic_search`)**: Calling `team_semantic_search(workspace_id: "test-ws")` without `project_number` fails closed with `VALIDATION_ERROR` (`Missing project_number...`), and `tags`/`exclude_tags` enforce `StrictTagNameSchema`; when `memory://health` reports `vectorIndex.available === true`, unavailable-vector `CONFIGURATION_ERROR` fallback (`"Team vector search not available"`) is verified via `tests/handlers/team-vector.test.ts`.',
      '- **Team Insights Zero-Row Shape (`team_get_cross_project_insights`)**: Calling `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)` returns `{ success: true, project_count: 0, total_entries: 0, projects: [], inactive_projects: [], inactiveThresholdDays: 7, time_distribution: [], message: "..." }`.',
      '- **Update Project Omission (`team_update_entry`)**: Calling `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "...")` with `project_number` omitted updates the entry cleanly by falling back to `existing.projectNumber` (`999`), whereas omitting `workspace_id` is denied pre-transport by host `PreToolUse` (and validated in `tests/handlers/team-admin.test.ts`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Team DB Missing & Vector Fallback | Verify all Team part3 tools with unconfigured `TEAM_DB_PATH` and `team_semantic_search`/`team_add_to_vector_index`/`team_get_vector_index_stats` with uninitialized vector backend via `tests/e2e/payloads-team.spec.ts` and `tests/handlers/{team-vector,team-member-tools,team-part3-boundaries}.test.ts` (when live `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) | Every team tool returns structured `{ success: false, code: "CONFIGURATION_ERROR" }` without crashing the MCP worker or leaking `-32602`. |',
      '| Blank Tags, Cursors & Strict Scope | Call `team_export_entries`, `team_search_by_date_range`, `team_semantic_search`, `team_visualize_relationships`, `team_batch_update_entries`, `team_list_author_aliases`, `team_list_tags`, `team_get_entry_by_id`, `team_remove_member`, and `team_add_to_vector_index` with blank/control-char tags/authors, oversized cursors (>500), inverted dates, invalid bounds, missing `project_number`, `session_id: null`, and `unknown_key_xyz: 123` | Invalid inputs fail closed with `VALIDATION_ERROR` (`StrictTagNameSchema`, `StrictWorkspaceIdSchema`, `.strict()`), `RESOURCE_NOT_FOUND`, or `AGGREGATE_ERROR` instead of silently dropping filters. |',
      '| Disposable Lifecycle & Seed Safety | Create 2 disposable entries (`team_create_entry`), temporary member (`team_add_member`), and temporary alias (`team_add_author_alias`), exercise `team_add_to_vector_index`, `team_update_entry` (without `project_number`), `team_batch_update_entries`, `team_list_author_aliases`, `team_remove_author_alias`, `team_remove_member`, and `team_batch_delete_entries(..., permanent: true)` | `S11`/`S12`/`S15–S17` seed entries (`25` active), `8` baseline tags in `"test-ws"`, `1` member (`chris`), `0` aliases, and `29` vector index items remain intact after cleanup. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Team Database missing context natively halts and warns user (`{ success: false, code: "CONFIGURATION_ERROR" }`) without crashing the MCP worker.',
      '- Missing models/uninitialized vector managers do not crash vector fallback pipelines (`CONFIGURATION_ERROR` via `team-vector.test.ts`).',
      '- All 10 Team part3 tools plus Domain Checks pass happy-path, blank/control-char `tags`/`exclude_tags`/`author`/`workspace_id`, oversized `cursor`, `session_id: null`, date/numeric/batch bounds, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable entries, temporary members, and temporary author aliases created in `testDb` (`use_test_db: true`) are permanently cleaned up afterward, leaving `S11`/`S12`/`S15–S17` (`25` active), `8` baseline tags in `"test-ws"`, `1` member (`chris`), `0` aliases, and `29` vector index items intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, teamPart3Body);
  }
  if (file === 'test-tool-group-team-part4.md') {
    const teamPart4Body = [
      '## 1. Zod Boundary & Type Mismatch Matrix',
      '',
      '> [!NOTE]',
      '> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_backup`, `team_consolidate_authors`, `team_export_markdown`, `team_get_member`, `team_import_external`, `team_list_backups`, `team_merge_tags`, `team_resolve_author`, `team_semantic_search`, `team_get_cross_project_insights`, `team_update_entry`, plus setup/teardown `team_create_entry`, `team_add_author_alias`, `team_remove_author_alias`, `team_add_member`, `team_remove_member`, `team_batch_delete_entries`) so `mj-production.db` and `memory-journal-team.db` remain untouched. Pass `workspace_id: "test-ws"` and `project_number: 999` so queries target `S11`/`S12`/`S15–S17` rather than failing `missingTeamProjectNumberError` or redirecting via `projectRegistry`. Check baseline `team_list_backups({ use_test_db: true })` BEFORE calling `team_backup` and remove any newly created test backup `.db` files afterward alongside every temporary entry (`permanent: true`), temporary alias, temporary member, and temporary `ALLOWED_IO_ROOTS` directory.',
      '> - **Client / `PreToolUse` Pre-Validation, Missing Team DB & Unavailable Vector**: Host `PreToolUse` denies `team_update_entry` without explicit concrete top-level `workspace_id`, blocks `workspace_id: ""` / `"*"` pre-transport on team mutation tools, and client JSON Schema pre-validation blocks wrong primitive types (`canonical_author: 123`, `output_dir: 123`, `author: 123`, `source_dir: 123`, `query: 123`) before transport. When `ALLOWED_IO_ROOTS` does not whitelist repo CWD, verify valid `team_export_markdown` / `team_import_external` round-trips via `tests/handlers/{team-io-tools,team-io-validation}.test.ts`. Verify raw MCP `{}`, type mismatches, unconfigured Team DB (`{ success: false, code: "CONFIGURATION_ERROR" }`), and unavailable vector fallbacks (`CONFIGURATION_ERROR` when `memory://health` shows `teamDatabase.configured === true` and `vectorIndex.available === true`) via `tests/e2e/{zod-sweep,stdio-transport,boundary,payloads-team}.spec.ts` and `tests/handlers/{team-io-validation,team-io-tools,alias-tools,team-data,team-member-tools,team-vector,team-admin}.test.ts`.',
      '',
      '| Tool | Happy Path | Domain Error Test | Zod Empty Param (`{}`) | Zod Type Mismatch |',
      '| ---- | ---------- | ----------------- | ---------------------- | ----------------- |',
      '| `team_backup` | Create test backup (`name: "tmp_s12_backup", use_test_db: true` -> `tmp_s12_backup.db` and `{ use_test_db: true }` / `name: ""` / `"   "` -> `backup_<ts>.db`), then remove created test `.db` files | `name: "../escape"` / `"CON"` (`PATH_TRAVERSAL`), `name: "foo\\nbar"` / `>255` chars / `"%2e%2e"`, `workspace_id: "   "`, `project_number: 0` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | Valid (all parameters optional — creates auto-named backup cleanly) | `name: 123` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_consolidate_authors` | Create disposable entry (`author: "tmp_alias_s12"`) + alias (`tmp_alias_s12 -> chris`), consolidate (`workspace_id: "test-ws", project_number: 999` -> `updated_count: 1`, also valid with omitted `project_number`), then clean up entry & alias | `canonical_author: ""` / `"   "` / `"bad\\nauthor"` / `>100` chars, blank `workspace_id: "   "`, `workspace_id: "*"`, mismatched `project_number: 5` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`canonical_author` required; `zod-sweep` / `stdio-transport`) | `canonical_author: 123` (`client/stdio`), `project_number: "abc"`, `aliases: ["tmp_alias_s12"]` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_export_markdown` | Export inside `ALLOWED_IO_ROOTS` (`output_dir: "<allowed_root>/tmp_s12_md", workspace_id: "test-ws", project_number: 999, tags: ["architecture"], limit: 5`), or via `tests/handlers/team-io-tools.test.ts`, then remove temp dir | `output_dir: "../escape"` / disallowed root (`PATH_TRAVERSAL`), `output_dir: ""` / `"   "` / `"bad\\ndir"`, `tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, `start_date: "2026-02-30"`, inverted dates, `limit: 0` / `501`, blank `workspace_id: "   "`, missing `project_number` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`output_dir` required; `zod-sweep` / `stdio-transport`) | `output_dir: 123` (`client/stdio`), `limit: "abc"`, `start_date: 123`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_get_member` | Fetch baseline member (`author: "chris", use_test_db: true` -> `role: "admin"`) and add/get/remove disposable member (`tmp_member_s12`) | `author: "ghost_s12"` (`RESOURCE_NOT_FOUND`), `author: ""` / `"   "` / `"bad\\nauthor"`, unexpected `workspace_id: "test-ws"` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`author` required; `zod-sweep` / `stdio-transport`) | `author: 123` (`client/stdio`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_import_external` | Dry-run import inside `ALLOWED_IO_ROOTS` (`source_dir: "<allowed_root>/tmp_s12_ext", source_format: "obsidian", dry_run: true, workspace_id: "test-ws", project_number: 999`), or via `tests/handlers/{team-io-tools,team-io-validation}.test.ts` | `source_dir: "../escape"` / disallowed root (`PATH_TRAVERSAL`), `source_dir: ""` / `"   "` / `"bad\\ndir"`, `source_format: "invalid"`, `default_entry_type: "invalid"`, `limit: 0` / `501`, blank `workspace_id: "   "`, missing `project_number` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`source_dir` & `source_format` required; `zod-sweep` / `stdio-transport`) | `source_dir: 123` (`client/stdio`), `source_format: 123`, `limit: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_list_backups` | List backups (`use_test_db: true` -> returns `backups` list, `total`, `backupsDirectory`) | `{ workspace_id: "nonexistent", use_test_db: true }` returns all backups with `scopeNote: "Database-wide team backups"` (database-wide operation); blank `workspace_id: "   "`, `project_number: 0` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | Valid (all parameters optional — returns all backups cleanly) | `workspace_id: 123`, `limit: 5`, `unknown_key: "abc"` / `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_merge_tags` | Create disposable entry with `tmp-merge-src-s12` in `"test-ws"` / `999`, merge `tmp-merge-src-s12 -> architecture` (`entriesUpdated: 1, sourceDeleted: true`), then clean up entry (`permanent: true`) | `source_tag: "nonexistent_tag_s12"` (`RESOURCE_NOT_FOUND`), self-merge `x -> x` / `X -> x`, blank `""` / `"   "`, control char `"bad\\u0001tag"`, blank `workspace_id: "   "`, missing `project_number` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`source_tag` & `target_tag` required; `zod-sweep`) | `source_tag: 123` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_resolve_author` | Add temporary alias `tmp_alias_s12 -> chris`, resolve `tmp_alias_s12` (`is_aliased: true`) and `alice` (`is_aliased: false`), then `team_remove_author_alias` | `author: ""` / `"   "` / `"bad\\nauthor"`, blank `workspace_id: "   "`, `workspace_id: "*"`, mismatched `project_number: 5` (`VALIDATION_ERROR`), missing `TEAM_DB_PATH` (`CONFIGURATION_ERROR`) | `VALIDATION_ERROR` (`author` required; `zod-sweep` / `stdio-transport`) | `author: 123` (`client/stdio`), `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `team_semantic_search` | Query `"architecture"` (`workspace_id: "test-ws", project_number: 999, limit: 5` -> `count: 5`, `similarity`), plus `entry_id: 5` and `tags: ["architecture"]` | `workspace_id: "test-ws"` without `project_number`, `query: ""` / `"   "`, `tags: [""]` / `["   "]` / `["bad\\u0001tag"]`, `limit: 0` / `501`, `entry_id: 999999` (`RESOURCE_NOT_FOUND`), unavailable vector (`CONFIGURATION_ERROR` via `team-vector.test.ts`) | `VALIDATION_ERROR` (`Either query or entry_id must be provided`; `zod-sweep`) | `query: 123` (`client/stdio`), `entry_id: "abc"`, `similarity_threshold: "high"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |',
      '| `All Team Tools` | Any valid call (`use_test_db: true`) | Unconfigured `TEAM_DB_PATH` returns structured `{ success: false, code: "CONFIGURATION_ERROR", category: "configuration", recoverable: true }` (`tests/e2e/payloads-team.spec.ts` & handler suites) | — | — |',
      '',
      '### Specific Domain Checks',
      '',
      '- **Unavailable Team Vector (`team_semantic_search`)**: Calling `team_semantic_search(workspace_id: "test-ws")` without `project_number` fails closed with `VALIDATION_ERROR` (`Missing project_number...`), and `tags`/`exclude_tags` enforce `StrictTagNameSchema`; when `memory://health` reports `vectorIndex.available === true`, unavailable-vector `CONFIGURATION_ERROR` fallback (`"Team vector search not available"`) is verified via `tests/handlers/team-vector.test.ts`.',
      '- **Team Insights Zero-Row Shape (`team_get_cross_project_insights`)**: Calling `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)` returns `{ success: true, project_count: 0, total_entries: 0, projects: [], inactive_projects: [], inactiveThresholdDays: 7, time_distribution: [], message: "..." }`.',
      '- **Update Project Omission (`team_update_entry`)**: Calling `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "...")` with `project_number` omitted updates the entry cleanly by falling back to `existing.projectNumber` (`999`), whereas omitting `workspace_id` is denied pre-transport by host `PreToolUse` (and validated in `tests/handlers/team-admin.test.ts`).',
      '',
      '## 2. Integrity & Boundary Testing',
      '',
      '| Test | Action | Verification |',
      '| ---- | ------ | ------------ |',
      '| Team DB Missing & Vector Fallback | Verify all 9 Team part4 tools with unconfigured `TEAM_DB_PATH` (`TEAM_IO_NOT_CONFIGURED` / `TEAM_NOT_CONFIGURED`) and `team_semantic_search` with uninitialized vector backend via `tests/e2e/payloads-team.spec.ts` and `tests/handlers/{team-io-validation,team-data,team-member-tools,alias-tools,team-vector,team-admin}.test.ts` | Every team tool returns structured `{ success: false, code: "CONFIGURATION_ERROR" }` without crashing the MCP worker or leaking `-32602`. |',
      '| Blank Paths, Tags & Strict Scope | Exercise `team_backup`, `team_list_backups`, `team_get_member`, `team_resolve_author`, `team_consolidate_authors`, `team_merge_tags`, `team_export_markdown`, `team_import_external`, and `team_semantic_search` with traversal/reserved names, blank/control-char `output_dir`/`source_dir`/`author`/`canonical_author`/`tags`, database-wide `team_list_backups`, premature-default-free `*Mcp` schemas, and `unknown_key_xyz: 123` | Invalid paths return `PATH_TRAVERSAL` and invalid strings, tags, scopes, or unknown keys fail closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`), zero `-32602` leakage. |',
      '| Disposable Lifecycle & Backup Cleanup | Exercise `team_backup`, `team_add_member`/`team_get_member`/`team_remove_member`, `team_add_author_alias`/`team_resolve_author`/`team_consolidate_authors`/`team_remove_author_alias`, `team_merge_tags`, and `team_update_entry` (omitted `project_number`) with `use_test_db: true`, then remove temp `.db` backups and permanently delete disposable entries | `S11`/`S12`/`S15–S17` seed entries (`25` active, `49` deleted), `8` baseline tags in `"test-ws"`, `1` member (`chris`), `0` aliases, `29` vector index items, and `9` baseline backups remain intact after cleanup. |',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Team Database missing context natively halts and warns user (`{ success: false, code: "CONFIGURATION_ERROR" }`) across all Team part4 tools (including `team_export_markdown` / `team_import_external`) without crashing the MCP worker.',
      '- Missing models/uninitialized vector managers do not crash vector fallback pipelines (`CONFIGURATION_ERROR` via `team-vector.test.ts`).',
      '- All 9 Team part4 tools plus Domain Checks pass happy-path, path-traversal, blank/control-char string and tag checks, database-wide `team_list_backups`, and `.strict()` unknown-key checks with `use_test_db: true` and zero raw `-32602` leakage.',
      '- Disposable entries, temporary backups, temporary members, temporary aliases, and temporary IO directories created in `testDb` (`use_test_db: true`) are cleaned up afterward, leaving baseline counts (`25` active, `49` deleted, `8` tags in `"test-ws"`, `1` member, `0` aliases, `29` vector items, `9` backups) intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 1\. Zod Boundary & Type Mismatch Matrix[\s\S]*$/, teamPart4Body);
  }
  if (file === 'test-payload-optimization-kanban.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Kanban board payload optimization (`summary_only`, `item_limit`, `summaryOnly`, `itemCount`, `truncated`, `itemDirectory`) and strict schema/scope boundaries for `get_kanban_board` (using `use_test_db: true`).'
    );
    const kanbanOptimizationBody = [
      '## 16.1 Kanban Throttling (`get_kanban_board`)',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_kanban_board`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` alongside `project_number: 5` when running outside repo CWD under multi-workspace `projectRegistry` (omitting both `project_number` and `workspace_id` resolves to `defaultWorkspaceId` in `memory-journal.config.json`, e.g., `db-mcp` `#15`).',
      '> - `get_kanban_board` accepts `summary_only` (boolean, default `false`) and `item_limit` (integer `0–100`, canonical numeric strings `"0"`–`"100"` trimmed/coerced, default `25`).',
      '> - When `summary_only: true` or `item_limit: 0`, `summaryOnly: true` is returned, every column has `items: []` and `itemCount >= 0` (per-column `truncated` omitted), and top-level `itemDirectory` (`[{ id, title, status }]` with fenced titles) is emitted. `summary_only: true` takes precedence over positive `item_limit`.',
      '> - When `summary_only: false` and `item_limit > 0`, `summaryOnly` is absent, columns with `itemCount > item_limit` slice `items` to `item_limit` and set `truncated: true`, and columns with `itemCount <= item_limit` omit `truncated`.',
      '> - Client / `PreToolUse` pre-validation may reject non-boolean `summary_only: "true"` or raw `{}` before transport; verify raw MCP `{}` and type-mismatch, `REDACTED` ProjectV2Item, alias conflict (`summary_only`+`summaryOnly`, `item_limit`+`itemLimit`), `mode` healing/rejection, and HTTP/stdio E2E contracts via `tests/handlers/kanban-payload-optimization.test.ts`, `tests/handlers/github-tool-handlers.test.ts`, `tests/handlers/tool-output-schemas.test.ts`, `tests/unit/param-normalizers.test.ts`, `tests/e2e/payloads-kanban-optimization.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/e2e/zod-sweep.spec.ts`.',
      '',
      '| #   | Test                 | Command                                                                                                                     | Expected Result                                                                                                                |',
      '| --- | -------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |',
      '| 1   | Summary mode         | `get_kanban_board(project_number: 5, summary_only: true, workspace_id: "memory-journal-mcp", use_test_db: true)`            | `summaryOnly: true`, all columns have `items: []`, `itemCount >= 0` (per-column `truncated` omitted), and `itemDirectory` is emitted |',
      '| 2   | Item limit           | `get_kanban_board(project_number: 5, item_limit: 2, workspace_id: "memory-journal-mcp", use_test_db: true)` (also `item_limit: 1`) | Columns with `> item_limit` items show `truncated: true`, `items.length === item_limit`, and full `itemCount`; columns `<= item_limit` omit `truncated` |',
      '| 3   | Zero limit = summary | `get_kanban_board(project_number: 5, item_limit: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`               | Same behavior as `summary_only: true` — `summaryOnly: true`, `items: []`, `itemCount >= 0`, `itemDirectory` present            |',
      '| 4   | Default throttling   | `get_kanban_board(project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)`                                | Default `item_limit: 25` applied; `itemCount` present on all columns (`summaryOnly` absent; columns `<= 25` omit `truncated`)  |',
      '| 5   | Over-limit rejected  | `get_kanban_board(project_number: 5, item_limit: 101, workspace_id: "memory-journal-mcp", use_test_db: true)`             | Structured `VALIDATION_ERROR` (`<=100`), zero raw `-32602` leakage                                                             |',
      '| 6   | Combined params      | `get_kanban_board(project_number: 5, summary_only: false, item_limit: 5, workspace_id: "memory-journal-mcp", use_test_db: true)` | `summaryOnly` is absent; columns `<= 5` (`In progress`: 4) are untruncated while columns `> 5` (`Done`: 6) cap at 5 with `truncated: true` |',
      '',
      '### 16.1.1 Strict Schema & Boundary Validation',
      '',
      '| Test                      | Command/Action                                                                                                                                                              | Expected Result                                                                                                           |',
      '| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |',
      '| Bounds & integer coercion | `item_limit: 100`, `"0"`, `"2"`, `"100"` accepted; `item_limit: -1`, `101`, `"101"`, `1.5`, `"1.5"`, `"05"`, `"abc"`, `""` rejected                                           | Max `100` and canonical numeric strings `"0"`–`"100"` succeed; invalid, out-of-range, non-integer, leading-zero, and blank values return structured `VALIDATION_ERROR` without `-32602` leakage |',
      '| Precedence, types & strict | `summary_only: true, item_limit: 5`; `summary_only: false, item_limit: 0`; `mode: "summary"` / `"full"` (healed) vs `mode: "invalid"` / `summary_only: true, mode: "full"` (rejected); `summary_only: "true"`; `summary_only: false, summaryOnly: true`; `item_limit: 2, itemLimit: 5`; `unknown_key_xyz: 123`; `use_test_db: true, useTestDb: false` | `summary_only: true` / `item_limit: 0` / `mode: "summary"` activate summary mode (`summaryOnly: true`); `mode: "full"` disables summary mode; non-boolean `summary_only`, `mode: "invalid"`, `summary_only`/`summaryOnly`, `item_limit`/`itemLimit`, and `use_test_db` conflicts, plus unknown `.strict()` keys return structured `VALIDATION_ERROR` without `-32602` leakage |',
      '| Scope & project boundaries | `project_number: 0`/`-1`/`"abc"`, `99999` (without vs with `owner: "neverinfamous"`), blank `owner`/`repo`/`workspace_id`, `"default"`, mismatched `workspace_id: "db-mcp"`, `workspace_id: "*"` (w/ `project_number: 5` vs alone) | `99999` + `owner` returns `RESOURCE_NOT_FOUND`; `workspace_id: "*"` with `project_number: 5` succeeds; invalid, blank, mismatched, and wildcard-only scopes fail closed with `VALIDATION_ERROR` |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `summaryOnly` flag is `true` and `itemDirectory` is emitted with `items: []` on every column for tests #1 (`summary_only: true`), #3 (`item_limit: 0`), and `summary_only: true, item_limit: 5`',
      '- `itemCount` is a number on every column in all responses, and `summaryOnly` is absent when `summary_only: false` and `item_limit > 0`',
      '- `truncated: true` appears only on columns where total items exceed `item_limit` (omitted on columns within `item_limit` and in `summaryOnly` mode)',
      '- `item_limit: 101` (plus `-1`, `1.5`, `"05"`, `"abc"`, `""`), `summary_only: "true"`, `mode: "invalid"`, invalid scopes/blanks, alias conflicts (`summary_only`+`summaryOnly`, `item_limit`+`itemLimit`, `use_test_db`+`useTestDb`), and `.strict()` unknown keys produce structured `VALIDATION_ERROR` with zero raw `-32602` leakage',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 16\.1 Kanban Throttling[\s\S]*$/, kanbanOptimizationBody);
  }
  if (file === 'test-payload-optimization-body.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Body and comment truncation (`truncate_body`, `include_comments`), truncation metadata (`bodyTruncated`, `bodyFullLength`, `comments`, `commentCount`), and strict validation/scope boundaries for `get_github_issue` and `get_github_pr` (using `use_test_db: true`).'
    );
    const bodyTruncationBody = [
      '## 16.2 Body Truncation (`get_github_issue`, `get_github_pr`)',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `repo: "neverinfamous/memory-journal-mcp"` / `project_number: 5`) when running outside repo CWD under multi-workspace `projectRegistry`.',
      '> - `get_github_issue` accepts `truncate_body` (integer `0–100000`, numeric integer strings coerced, default `800`, `0` = full body) and `include_comments` (boolean, default `false`). `get_github_pr` accepts `truncate_body` (`0–100000`, default `800`).',
      '> - When `truncate_body > 0` and the raw body exceeds `truncate_body` chars, the handler slices the raw body to `truncate_body` chars, appends `\\n\\n[Truncated... remaining <N> chars]`, and wraps it in `<untrusted_remote_content>` tags (so the returned `body` string length includes the truncation suffix and fence tags, while the preserved content excerpt is `<= truncate_body` chars). `issue.bodyTruncated` / `pullRequest.bodyTruncated` is `true` and `issue.bodyFullLength` / `pullRequest.bodyFullLength` reports the pre-truncation character length.',
      '> - When `truncate_body: 0` or the raw body is `<= truncate_body` chars (or `null`/empty), `bodyTruncated` is `false` and `bodyFullLength` is omitted (`undefined`).',
      '> - When `include_comments: true`, `get_github_issue` returns top-level `comments` (`[{ author, body, createdAt }]`, with each comment `body` also bounded by `truncate_body` and fenced) and top-level `commentCount` (`comments.length`), while `issue.commentsCount` reflects GitHub\'s comment count regardless of `include_comments`. When `include_comments` is `false`/omitted, top-level `comments` and `commentCount` are absent (`undefined`).',
      '> - Client / `PreToolUse` pre-validation may reject non-boolean `include_comments: "true"` or raw `{}` before transport; verify raw MCP `{}` and type-mismatch boundaries via `tests/handlers/github-body-truncation.test.ts`, `tests/handlers/github-tool-handlers.test.ts`, `tests/handlers/tool-output-schemas.test.ts`, `tests/e2e/payloads-body-truncation.spec.ts`, `tests/e2e/payloads-github.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, and `tests/e2e/stdio-transport.spec.ts`.',
      '',
      '| #   | Test                          | Command                                                                                                                        | Expected Result                                                                                                                                      |',
      '| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| 7   | Default truncation            | `get_github_issue(issue_number: <long_issue>, workspace_id: "memory-journal-mcp", use_test_db: true)`                          | Raw excerpt `<= 800` chars + truncation suffix inside `<untrusted_remote_content>`, `issue.bodyTruncated: true`, `issue.bodyFullLength` matches original length (`false` with `bodyFullLength` omitted on short bodies `<= 800`) |',
      '| 8   | Full body                     | `get_github_issue(issue_number: <long_issue>, truncate_body: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`        | Full body returned inside `<untrusted_remote_content>`, `issue.bodyTruncated: false`, `issue.bodyFullLength` omitted (`undefined`)                   |',
      '| 9   | Custom truncation             | `get_github_issue(issue_number: <long_issue>, truncate_body: 100, workspace_id: "memory-journal-mcp", use_test_db: true)`      | Raw excerpt `<= 100` chars + `[Truncated... remaining <N> chars]` inside `<untrusted_remote_content>`, `issue.bodyTruncated: true`, `issue.bodyFullLength` shows original length |',
      '| 10  | Include comments              | `get_github_issue(issue_number: <issue_with_comments>, include_comments: true, workspace_id: "memory-journal-mcp", use_test_db: true)` | Top-level `comments` array present (each comment `body` fenced and bounded by `truncate_body`), `commentCount` matches `comments.length`             |',
      '| 11  | Default no comments           | `get_github_issue(issue_number: <issue_with_comments>, workspace_id: "memory-journal-mcp", use_test_db: true)`                 | Top-level `comments` and `commentCount` absent (`undefined`), while `issue.commentsCount` reflects GitHub comment count                              |',
      '| 12  | PR default & custom truncation | `get_github_pr(pr_number: <long_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` (also `truncate_body: 100` & short PR) | `pullRequest.bodyTruncated: true` and `pullRequest.bodyFullLength` present when original exceeds `truncate_body` (`false` with `bodyFullLength` omitted on short PRs) |',
      '| 13  | PR full body                  | `get_github_pr(pr_number: <long_pr>, truncate_body: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`                 | Full PR body returned inside `<untrusted_remote_content>`, `pullRequest.bodyTruncated: false`, `pullRequest.bodyFullLength` omitted (`undefined`)     |',
      '',
      '### 16.2.1 Strict Schema & Boundary Validation',
      '',
      '| Test                      | Command/Action                                                                                                                                    | Expected Result                                                                                                          |',
      '| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |',
      '| Bounds & integer coercion | `truncate_body: 100000` and `"100"` accepted; `truncate_body: -1`, `100001`, `1.5`, `"abc"` on `get_github_issue` & `get_github_pr`                | Max `100000` and `"100"` succeed; out-of-range, non-integer, and non-numeric values return structured `VALIDATION_ERROR` without raw `-32602` leakage |',
      '| Types, aliases & strict   | `include_comments: "true"`, `{}` empty params, solo `issue_id`/`pr_id` vs conflicting `issue_number`+`issue_id` / `pr_number`+`pr_id`, `unknown_key_xyz: 123` | Solo aliases promote cleanly; invalid types, missing required IDs, conflicting aliases, and unknown `.strict()` keys return structured `VALIDATION_ERROR` without `-32602` leakage |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Default `truncate_body: 800` slices raw bodies (and comments when `include_comments: true`) > 800 chars, sets `bodyTruncated: true` and `bodyFullLength` on `issue` / `pullRequest`, and returns `bodyTruncated: false` without `bodyFullLength` when original body `<= truncate_body`.',
      '- `truncate_body: 0` disables truncation (full body returned inside `<untrusted_remote_content>`, `bodyTruncated: false`, `bodyFullLength` omitted), and custom `truncate_body` (e.g., `100`, coerced `"100"`, and max `100000`) bounds both bodies and fetched comments cleanly.',
      '- `include_comments: true` returns top-level `comments` and `commentCount` (`comments.length`), while omitting `include_comments` or setting `false` omits top-level `comments` and `commentCount` while preserving `issue.commentsCount`.',
      '- Bounds (`-1`, `100001`, `1.5`, `"abc"`), type mismatches (`include_comments: "true"`), missing required IDs (`{}`), conflicting aliases (`issue_number`+`issue_id`, `pr_number`+`pr_id`), and `.strict()` unknown keys return structured `VALIDATION_ERROR` with zero raw `-32602` leakage.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 16\.2 Body Truncation[\s\S]*$/, bodyTruncationBody);
  }
  if (file === 'test-payload-optimization-limits.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** `MAX_QUERY_LIMIT` (`500`) enforcement, O(1) keyset cursor pagination (`cursor` / canonical `next_cursor`), and strict schema/boundary validation across `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range` (using `use_test_db: true`).'
    );
    const limitsBody = [
      '## 16.3 MAX_QUERY_LIMIT & Cursor Pagination',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `project_number: 5`) for GitHub tools under multi-workspace `projectRegistry`.',
      '> - `MAX_QUERY_LIMIT` is `500` — enforced on `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range`.',
      '> - Core and Search tools support O(1) keyset pagination via `cursor` and canonical snake_case `next_cursor` (camelCase `nextCursor` is never emitted).',
      '',
      '| #   | Test                | Command                                                                                                 | Expected Result                                                                |',
      '| --- | ------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |',
      '| 14  | Under limit         | `get_recent_entries(workspace_id: "test-ws", limit: 100, use_test_db: true)`                            | Accepted, returns `<= 100` entries                                             |',
      '| 15  | At limit            | `get_recent_entries(workspace_id: "test-ws", limit: 500, use_test_db: true)` (also GitHub & search tools) | Accepted, returns `<= 500` entries across all 5 paginated tools                |',
      '| 16  | Over limit (core)   | `get_recent_entries(workspace_id: "test-ws", limit: 501, use_test_db: true)`                            | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |',
      '| 17  | Over limit (issues) | `get_github_issues(workspace_id: "memory-journal-mcp", limit: 501, use_test_db: true)`                  | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |',
      '| 18  | Over limit (PRs)    | `get_github_prs(workspace_id: "memory-journal-mcp", limit: 501, use_test_db: true)`                     | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |',
      '| 19  | Over limit (search) | `search_entries(workspace_id: "test-ws", query: "test", limit: 501, use_test_db: true)` (also `search_by_date_range`) | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |',
      '| 20  | Cursor keyset (1)   | `get_recent_entries(workspace_id: "test-ws", limit: 1, use_test_db: true)`                              | Returns 1 entry, canonical `next_cursor` (no `nextCursor`), and `hasMore: true` |',
      '| 21  | Cursor keyset (2)   | `get_recent_entries(workspace_id: "test-ws", limit: 1, cursor: "<next_cursor_from_test_20>", use_test_db: true)` | Returns distinct next entry and a new canonical `next_cursor`                  |',
      '',
      '### 16.3.1 Strict Schema & Boundary Validation',
      '',
      '| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                  |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |',
      '| Invalid limits          | `limit: 0`, `-1`, `1.5`, `"abc"`, `501` across `get_recent_entries`, `search_entries`, `search_by_date_range`, `get_github_issues`, `get_github_prs` | Structured `VALIDATION_ERROR` referencing min (`>=1`), int, or max (`<=500`) with zero raw `-32602` leakage      |',
      '| Cursors & strict keys   | Malformed `cursor` (`"not-valid-base64!"`), conflicting `cursor` + `offset`, and `unknown_key_xyz: 123`             | Structured `VALIDATION_ERROR` (`Invalid cursor format`, conflicting cursor/offset, unrecognized key), no `-32602` |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `limit: 500` is accepted across `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range`',
      '- `limit: 501` (plus `0`, `-1`, `1.5`, `"abc"`), malformed cursors, conflicting `cursor`+`offset`, and `.strict()` unknown keys return structured `VALIDATION_ERROR` with zero raw `-32602` leakage',
      '- Keyset cursor pagination traverses distinct entries cleanly with canonical `next_cursor` (no `nextCursor`)',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 16\.3 MAX_QUERY_LIMIT[\s\S]*$/, limitsBody);
  }
  if (file === 'test-payload-optimization-codemode.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Direct MCP verification of Section 16.4 payload optimization contracts — compact `_meta.tokenEstimate` presence, `get_github_issue` body truncation, `MAX_QUERY_LIMIT` (`500`) enforcement, O(1) keyset cursor pagination (`next_cursor`), and strict schema/boundary validation (using `use_test_db: true`).'
    );
    const section164Body = [
      '## 16.4 Result Size Cap & Truncation (Direct MCP)',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_recent_entries`, `search_entries`, `search_by_date_range`, `get_github_issue`, `get_github_prs`, `get_kanban_board`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `project_number: 5`) for GitHub tools under multi-workspace `projectRegistry`.',
      '> - Dedicated Direct MCP tracks cover Kanban throttling (`test-payload-optimization-kanban.md` §16.1), full body/comment truncation (`test-payload-optimization-body.md` §16.2), and full `MAX_QUERY_LIMIT` (`test-payload-optimization-limits.md` §16.3); Code Mode\'s 100KB `mj_execute_code` cap is tested in `test-cm-payload-optimization-part-1.md` / `part-2.md`.',
      '> - Issue `#55` has a 1,260-char raw body, so `truncate_body: 200` sets `issue.bodyTruncated: true` and `issue.bodyFullLength: 1260` (wrapping the sliced excerpt + truncation suffix in `<untrusted_remote_content>`).',
      '> - Verify `_meta.tokenEstimate` presence on responses as a payload contract check without collecting or summing per-round token counts (Datadog and Grafana track token telemetry externally).',
      '',
      '| #   | Test              | Command                                                                                                                               | Expected Result                                                                                     |',
      '| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |',
      '| 20  | Small result      | `get_recent_entries(workspace_id: "test-ws", limit: 2, use_test_db: true)`                                                            | Returns 2 entries, `next_cursor`, `hasMore: true`, and numeric `_meta.tokenEstimate`                |',
      '| 21  | Body truncation   | `get_github_issue(issue_number: 55, truncate_body: 200, workspace_id: "memory-journal-mcp", use_test_db: true)`                       | Body truncated cleanly (`bodyTruncated: true`, `bodyFullLength: 1260`) inside `<untrusted_remote_content>` |',
      '| 22  | Query limit cap   | `search_entries(workspace_id: "test-ws", limit: 501, use_test_db: true)` (also `get_recent_entries`, `search_by_date_range`, `get_github_prs` with `limit: 501`, and `get_kanban_board` with `item_limit: 101`) | Structured `VALIDATION_ERROR` enforcing `MAX_QUERY_LIMIT` (500) / Kanban `item_limit` (100) without `-32602` |',
      '| 23  | Cursor pagination | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", limit: 2, use_test_db: true)` -> pass returned `next_cursor` as `cursor` on page 2 (also `get_recent_entries` & `search_entries`) | Page 1 returns 2 entries + `next_cursor`; page 2 advances deterministically with distinct entries and no overlap (`search_entries` omits duplicate `nextCursor`) |',
      '',
      '### 16.4.1 Strict Schema & Boundary Validation',
      '',
      '| Test                       | Command/Action                                                                                                                                      | Expected Result                                                                              |',
      '| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |',
      '| Cursor & range boundaries  | Malformed `cursor: "not-valid-cursor-xyz"`, over-length `cursor` (`501` chars), keyset `cursor` with `sort_by: "importance"`, conflicting numeric `cursor` + `offset`, and reversed `start_date: "2026-12-31", end_date: "2026-01-01"` | Every invalid call returns structured `VALIDATION_ERROR` with zero raw `-32602` leakage |',
      '| Strict unknown keys & tags | `unknown_key_xyz: 123` and over-length `tags` / `exclude_tags` (`101` chars) on `get_recent_entries`, `search_entries`, and `search_by_date_range` | Rejected inside the handler with structured `VALIDATION_ERROR` and zero `-32602` leakage |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `get_recent_entries(workspace_id: "test-ws", limit: 2, use_test_db: true)` returns a compact payload with `_meta.tokenEstimate` present',
      '- `get_github_issue(issue_number: 55, truncate_body: 200, workspace_id: "memory-journal-mcp", use_test_db: true)` truncates cleanly with `bodyTruncated: true` and `bodyFullLength: 1260`',
      '- `MAX_QUERY_LIMIT` (`500`) is enforced with structured `VALIDATION_ERROR` on `search_entries`, `get_recent_entries`, `search_by_date_range`, and `get_github_prs` (plus `item_limit: 101` on `get_kanban_board`)',
      '- O(1) keyset cursor pagination returns `next_cursor` (without duplicate `nextCursor`) and traverses page 1 -> page 2 distinctly with zero overlap',
      '- Invalid/over-length cursors, `sort_by: "importance"` keyset cursor mismatches, conflicting cursor/offset values, reversed date ranges, and unknown `.strict()` keys return `VALIDATION_ERROR` without `-32602` leakage',
    ].join('\n');
    fixedContent = fixedContent.replace(/## 16\.4 Result Size Cap[\s\S]*$/, section164Body);
  }

  // Inject boilerplate from prompt-template.md
  fixedContent = injectPromptBoilerplate(
    fixedContent,
    filePath,
    '**Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.'
  );

  if (assignedTools.length > 0 && file.startsWith('test-tool-group-')) {
    const toolsString = assignedTools.map(t => `\`${t}\``).join(', ');
    
    const regex = /\*\*Scope:\*\* Deterministic verification of (.*?) \((.*?)\) against (?:the )?strict error handling (?:matrix|constraints)\./;
    if (regex.test(fixedContent)) {
      fixedContent = fixedContent.replace(regex, `**Scope:** Deterministic verification of $1 (${toolsString}) against strict error handling constraints.`);
    }
    
    const lines = fixedContent.split('\n');
    const resultLines = [];
    const foundTools = new Set();
    let inToolMatrix = true;
    for (const line of lines) {
      if (
        line.startsWith('### Specific Domain Checks') ||
        line.startsWith('## 2.') ||
        line.startsWith('## Success Criteria')
      ) {
        inToolMatrix = false;
      }
      if (inToolMatrix) {
        const match = /^\|\s*`([^`]+)`\s*\|/.exec(line.trim());
        if (match) {
          if (!assignedTools.includes(match[1])) {
            continue;
          }
          foundTools.add(match[1]);
        }
      }
      resultLines.push(line);
    }
    const missingTools = assignedTools.filter(t => !foundTools.has(t));
    if (missingTools.length > 0) {
      let insertIndex = resultLines.findIndex(l => l.startsWith('### Specific Domain Checks'));
      if (insertIndex === -1) insertIndex = resultLines.findIndex(l => l.startsWith('## Success Criteria'));
      if (insertIndex === -1) insertIndex = resultLines.length;
      while (insertIndex > 0 && resultLines[insertIndex - 1].trim() === '') insertIndex--;
      const addedLines = missingTools.map(t => `| \`${t}\` | Happy path | Domain check | ⚠️ Should return validation error | \`param: "abc"\` |`);
      resultLines.splice(insertIndex, 0, ...addedLines);
    }
    fixedContent = resultLines.join('\n');
  }

  if (writeIfChanged(filePath, content, fixedContent)) {
    updated++;
  }
}

const codemodeDir = path.join(__dirname, '..', 'codemode');
const codemodeFiles = fs.readdirSync(codemodeDir).filter(f => f.endsWith('.md') && f !== 'README.md' && !f.startsWith('coordinator-workflow'));


const codemodeHallucinationFixes = {
  'mj.admin.bulkCreate': 'mj.admin.batchCreateEntries',
  'mj.admin.bulkUpdate': 'mj.admin.batchUpdateEntries',
  'mj.admin.batchUpdate': 'mj.admin.batchUpdateEntries',
  'mj.admin.bulkDelete': 'mj.admin.batchDeleteEntries',
  'mj.admin.config': 'mj.admin.updateConfiguration',
  'mj.admin.listDeletedEntries': 'mj.search.listDeletedEntries',
  'mj.analytics.stats': 'mj.analytics.getStatistics',
  'mj.core.deleteEntry': 'mj.admin.deleteEntry',
  'mj.core.history': 'mj.core.getEntryHistory',
  'mj.core.recent': 'mj.core.getRecentEntries',
  'mj.core.get': 'mj.core.getEntryById',
  'mj.core.searchAuditLog': 'mj.admin.searchAuditLog',
  'mj.core.searchEntries': 'mj.search.searchEntries',
  'mj.core.semanticSearch': 'mj.search.semanticSearch',
  'mj.core.updateEntry': 'mj.admin.updateEntry',
  'mj.core.vectorStats': 'mj.search.getVectorIndexStats',
  'mj.core.listDeletedEntries': 'mj.search.listDeletedEntries',
  'mj.search.readQuery': 'mj.search.searchEntries',
  'mj.search.read_query': 'mj.search.searchEntries',
  'mj.semantic.semanticSearch': 'mj.search.semanticSearch',
  'mj.semantic.vectorStats': 'mj.search.getVectorIndexStats',
  'mj.team.bulkCreate': 'mj.team.teamBatchCreateEntries',
  'mj.team.bulkUpdate': 'mj.team.teamBatchUpdateEntries',
  'mj.team.bulkDelete': 'mj.team.teamBatchDeleteEntries',
  'mj.team.aliases': 'mj.team.teamListAuthorAliases',
  'mj.team.setRole': 'mj.team.teamUpdateMemberRole',
  'mj.team.createEntry': 'mj.team.teamCreateEntry',
  'mj.team.deleteEntry': 'mj.team.teamDeleteEntry',
  'mj.team.updateEntry': 'mj.team.teamUpdateEntry',
};

const HALLUCINATION_TEST_ALLOWLIST = new Set([
  'test-cm-admin-batch.md',
  'test-cm-api-discovery.md',
  'test-cm-hallucination-smoothing-part-1.md',
  'test-cm-hallucination-smoothing-part-2.md',
]);

for (const file of codemodeFiles) {
  const filePath = path.join(codemodeDir, file);
  let content = fs.readFileSync(filePath, 'utf8');
  let fixedContent = content;

  if (!HALLUCINATION_TEST_ALLOWLIST.has(file)) {
    for (const [bad, good] of Object.entries(codemodeHallucinationFixes)) {
      fixedContent = fixedContent.replace(new RegExp('\\b' + bad.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + '\\b', 'g'), good);
    }
  }

  // Fix PowerShell here-string corruption and unescaped characters in markdown files
  fixedContent = fixedContent.replace(/"@\r?\n\r?\n\s*=\s*@"\r?\n/g, '');

  fixedContent = fixedContent.replace(/ext_cursor\) works reliably across FTS, semantic, and date range searches via Code Mode scripts(?: \/ - See part 2 for remaining success criteria)?\./g, 'next_cursor) works reliably across FTS, semantic, and date range searches via Code Mode scripts.');

  // Clean up overzealous regex damage from previous passes
  fixedContent = fixedContent.replace(/vectorAa*vailable/g, 'vectorAvailable');
  fixedContent = fixedContent.replace(/contextAa*vailable/g, 'contextAvailable');
  fixedContent = fixedContent.replace(/unaa*vailable/g, 'unavailable');
  fixedContent = fixedContent.replace(/aa*vailableStatuses/g, 'availableStatuses');
  fixedContent = fixedContent.replace(/team_r*ebuild_vector_index/g, 'team_rebuild_vector_index');
  fixedContent = fixedContent.replace(/team_a*dd_to_vector_index/g, 'team_add_to_vector_index');

  // Fix hallucinated project admin parameters
  fixedContent = fixedContent.replace(/repo_name: 'test-codemode-project',/g, "name: 'test-codemode-project',");
  fixedContent = fixedContent.replace(/metadata: \{ framework: 'react' \}/g, "absolute_path: '/tmp/test-codemode-project'");
  fixedContent = fixedContent.replace(/metadata: \{ framework: 'nextjs' \}/g, "new_name: 'test-codemode-project-updated'");
  fixedContent = fixedContent.replace(/project_number: <new_project_number>/g, 'name: "test-proj"');
  fixedContent = fixedContent.replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj"');
  fixedContent = fixedContent.replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"');
  fixedContent = fixedContent.replace(/project_name: "test-proj"/g, 'name: "test-proj"');
  fixedContent = fixedContent.replace(/project_name: "ghost"/g, 'name: "ghost"');
  fixedContent = fixedContent.replace(/All (?:16|18) GitHub tools callable/g, 'All 19 GitHub tools callable');
  
  
  // Fix logic flaw: remove parameter drift hallucination (use_test_db)
  fixedContent = fixedContent.replace(/\n>\s*\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
  fixedContent = fixedContent.replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '');
  fixedContent = fixedContent.replace(/\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
  
  // Fix project_number: pNum in getProject/updateProject/deleteProject
  fixedContent = fixedContent.replace(/project_number: pNum/g, 'name: pNum');

  if (file === 'test-cm-github-part-2b.md' && !fixedContent.includes('createGithubProject')) {
    fixedContent = fixedContent.replace(
      /### 25\.5 Repo Insights & Copilot Reviews/,
      [
        '### 25.4b Project v2 Creation Validation & Optional Live Check',
        '',
        '```javascript',
        '// Validate strict boundaries & alias healing without creating a stray board:',
        'const blankErr = await mj.github.createGithubProject({ title: "   " })',
        'const badTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 0 })',
        'const missingTplErr = await mj.github.createGithubProject({ title: "X", template_project_number: 99999 })',
        'return {',
        '  blankErrCode: blankErr.code,',
        '  badTplCode: badTplErr.code,',
        '  missingTplCode: missingTplErr.code,',
        '}',
        '```',
        '',
        '> [!CAUTION]',
        '> If exercising live `mj.github.createGithubProject({ title: "[TEST] CM4 Board", template_project_number: 5 })`, immediately delete the disposable project afterward with `gh project delete <N> --owner neverinfamous`.',
        '',
        '### 25.5 Repo Insights & Copilot Reviews',
      ].join('\n')
    );
  }
  if (file === 'test-cm-kanban-lifecycle.md' && !fixedContent.includes('createGithubProject')) {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* [^\n]+/,
      '**Scope:** Phase 25.1 — Automates the testing of `mj.github` Kanban integrations (`addProjectItem`, `moveProjectItem`, `deleteProjectItem`, `getProjectKanban`, plus `createGithubProject` schema/boundary checks) natively via sandbox.'
    );
    fixedContent = fixedContent.replace(
      /## Success Criteria/,
      [
        '### 25.1.2 `createGithubProject` Boundary Check',
        '',
        '```javascript',
        'const emptyRes = await mj.github.createGithubProject({})',
        'const badTpl = await mj.github.createGithubProject({ title: "CM6 Board", template_project_number: -1 })',
        'return { emptyCode: emptyRes.code, badTplCode: badTpl.code }',
        '```',
        '',
        '> [!CAUTION]',
        '> If testing live `mj.github.createGithubProject({ title: "[TEST] CM6 Board", template_project_number: 5 })`, delete the created project afterward via `gh project delete <N> --owner neverinfamous`.',
        '',
        '## Success Criteria',
      ].join('\n')
    );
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
      /  issueMilestoneField: typeof issues\.issues\?\.\[0\]\?\.milestone,/,
      '  issueMilestoneField: typeof (issues.issues?.[0] ?? closedIssues.issues?.[0])?.milestone,'
    );
    fixedContent = fixedContent.replace(
      /\| Nonexistent Kanban[ \t]*\| `return await mj\.github\.getKanbanBoard\(\{ project_number: 99999 \}\);`[ \t]*\| Structured error with project not found[ \t]*\|/,
      '| Nonexistent Kanban    | `return await mj.github.getKanbanBoard({ project_number: 99999 });`        | Structured `VALIDATION_ERROR` (`uses project_number 5, not 99999`) under pinned `memory-journal-mcp` scope, or `RESOURCE_NOT_FOUND` (`Project #99999 not found...`) under `workspace_id: "*", readonly: true` with `owner: "neverinfamous"` |'
    );
  }

  if (file === 'test-cm-error-matrix-part-3.md') {
    fixedContent = fixedContent.replace(
      /mj\.github\.getKanbanBoard\(\{\s*workspace_id:\s*99999\s*\}\)/g,
      'mj.github.getKanbanBoard({ project_number: 99999 })'
    );
  }
  if (file === 'test-cm-hallucination-smoothing-part-2.md') {
    fixedContent = fixedContent.replace(
      /await mj\.admin\.deleteEntry\(\{\s*id:\s*createResult\.id,\s*permanent:\s*true\s*\}\)/g,
      'await mj.admin.deleteEntry({ entry_id: createResult.id, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      /  \/\/ 4\. readResource URI handler\r?\n  let uriError = false\r?\n  try \{\r?\n    await readResource\('memory:\/\/recent'\)\r?\n  \} catch \(e\) \{\r?\n    uriError = e\.message\.includes\('mj\.core\.getRecentEntries'\)\r?\n  \}/,
      "  // 4. readResource URI handler (known top-level URI delegates; mj.core.readResource & unmapped URIs return structured guidance errors)\n  const delegatedResource = await readResource('memory://recent')\n  const coreResource = await mj.core.readResource('memory://recent')\n  const unmappedResource = await readResource('memory://significant')\n  const uriError =\n    delegatedResource.success === true &&\n    Array.isArray(delegatedResource.entries) &&\n    coreResource.success === false &&\n    coreResource.error.includes('mj.core.getRecentEntries') &&\n    unmappedResource.success === false &&\n    unmappedResource.error.includes('mj.search.searchEntries')"
    );
    fixedContent = fixedContent.replace(
      /    arrayProxiesHardened = typeof len === 'number' && Array\.isArray\(mapRes\) && Array\.isArray\(filRes\)/,
      '    arrayProxiesHardened = typeof len === \'number\' && len > 0 && item != null && idx === 0 && inc === true && Array.isArray(mapRes) && Array.isArray(filRes)'
    );
    fixedContent = fixedContent.replace(
      /\| `uriErrorHandled`[ \t]*\| `true` \(intercepted URI read\)[ \t]*\|/,
      '| `uriErrorHandled`      | `true` (delegated known URI & structured guidance error on `mj.core.readResource` / unmapped URI) |'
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
  }
  if (file === 'test-cm-security.md') {
    fixedContent = fixedContent.replace(
      /\| Empty code[ \t]*\| `code: ""`[ \t]*\| `\{ success: false, error: "\.\.\." \}` — pre-execution validation \|/,
      '| Empty code      | `code: ""`                          | `{ success: true, result: { status: "active", ... }, _healing_note: "..." }` (auto-healed status; `VALIDATION_ERROR` when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| Whitespace only \| `code: "   "` \(if treated as empty\) \| Structured error or executes with `undefined` result[ \t]*\|/,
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
      /const entry = await mj\.core\.createEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  content: 'CM3 full-params test entry',/,
      'const entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'CM3 full-params test entry\','
    );
    fixedContent = fixedContent.replace(
      /\| `projectNumber`\s*\|\s*`5`\s*\|/,
      '| `projectNumber`  | `999`              |'
    );
    fixedContent = fixedContent.replace(
      /const entry = await mj\.core\.createEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  content: 'CM3 shared entry for team verification',/,
      'const entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'CM3 shared entry for team verification\','
    );
    fixedContent = fixedContent.replace(
      /const entryA = await mj\.core\.createEntry\(\{\r?\n  content: 'CM3 workspace-a entry',\r?\n  workspace_id: 'ws-a'\r?\n\}\)/,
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
  if (file === 'test-cm-crud-advanced-part-2.md') {
    fixedContent = fixedContent.replace(
      /\/\/ NOTE: To test this properly, you must provide `workspace_id: "test-ws"` as a parameter\r?\n\/\/ to the OUTER `mj_execute_code` schema, NOT inside this javascript payload\./,
      '// NOTE: To test this properly, you must provide `workspace_id: "test-ws"` and `project_number: 999` as parameters\n// to the OUTER `mj_execute_code` schema, NOT inside this javascript payload.'
    );
    fixedContent = fixedContent.replace(
      /\/\/ Deliberately omitting workspace_id here to test auto-injection from the wrapper/,
      '// Deliberately omitting workspace_id and project_number here to test auto-injection from the wrapper'
    );
    fixedContent = fixedContent.replace(
      /injectedProjectNumber: injected\.projectNumber === 5/,
      'injectedProjectNumber: injected.projectNumber === 999'
    );
    fixedContent = fixedContent.replace(
      /const b = await mj\.admin\.batchCreateEntries\(\{\r?\n  entries: \[\r?\n    \{ workspace_id: "test-ws", content: 'Pagination 1' \},\r?\n    \{ workspace_id: "test-ws", content: 'Pagination 2' \}\r?\n  \]\r?\n\}\)\r?\n\r?\n\/\/ Page 1 \(limit 1\)\r?\nconst page1 = await mj\.core\.getRecentEntries\(\{ workspace_id: "test-ws", limit: 1 \}\)\r?\n\/\/ Page 2 \(limit 10\)\r?\nconst page2 = await mj\.core\.getRecentEntries\(\{ workspace_id: "test-ws", cursor: page1\.next_cursor, limit: 10 \}\)\r?\n\r?\n\/\/ Cleanup\r?\nawait mj\.admin\.batchDeleteEntries\(\{ entry_ids: b\.entryIds \}\)/,
      'const b = await mj.admin.batchCreateEntries({\n  entries: [\n    { workspace_id: "ws-pagination", project_number: 999, content: \'Pagination 1\' },\n    { workspace_id: "ws-pagination", project_number: 999, content: \'Pagination 2\' }\n  ]\n})\n\n// Page 1 (limit 1)\nconst page1 = await mj.core.getRecentEntries({ workspace_id: "ws-pagination", limit: 1 })\n// Page 2 (limit 10)\nconst page2 = await mj.core.getRecentEntries({ workspace_id: "ws-pagination", cursor: page1.next_cursor, limit: 10 })\n\n// Cleanup\nawait mj.admin.batchDeleteEntries({ entry_ids: b.entryIds, workspace_id: "ws-pagination", project_number: 999, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      /\/\/ NOTE: To test this properly, you must provide `auto_version: true` as a parameter\r?\n\/\/ to the OUTER `mj_execute_code` schema\.\r?\n\r?\nconst entry = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'Auto version test' \}\)/,
      '// NOTE: To test this properly, you must provide `workspace_id: "test-ws"`, `project_number: 999`, and `auto_version: true` as parameters\n// to the OUTER `mj_execute_code` schema.\n\nconst entry = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: \'Auto version test\' })'
    );
    fixedContent = fixedContent.replace(
      /\/\/ Provide workspace_id as a string instead of a number\r?\nconst entry = await mj\.core\.createEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  content: 'String resolve test'\r?\n\}\)\r?\n\r?\n\/\/ Cleanup\r?\nawait mj\.admin\.deleteEntry\(\{ entry_id: entry\.id, permanent: true \}\)\r?\n\r?\nreturn \{\r?\n  stringResolveSuccess: entry\.success,\r?\n  resolvedProjectNumber: entry\.projectNumber === 5\r?\n\}\r?\n```\r?\n\r?\n\| Check                   \| Expected \|\r?\n\| ----------------------- \| -------- \|\r?\n\| `stringResolveSuccess`  \| `true`   \|\r?\n\| `resolvedProjectNumber` \| `true`   \|/,
      '// Provide workspace_id as a string with explicit project_number, and also verify numeric workspace_id string coercion\nconst entry = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  content: \'String resolve test\'\n})\nconst numericEntry = await mj.core.createEntry({\n  workspace_id: 5,\n  project_number: 999,\n  content: \'Numeric workspace_id resolve test\'\n})\n\n// Cleanup\nawait mj.admin.deleteEntry({ entry_id: entry.id, workspace_id: "test-ws", project_number: 999, permanent: true })\nawait mj.admin.deleteEntry({ entry_id: numericEntry.id, workspace_id: 5, project_number: 999, permanent: true })\n\nreturn {\n  stringResolveSuccess: entry.success,\n  resolvedProjectNumber: entry.projectNumber === 999,\n  numericResolveSuccess: numericEntry.success,\n  numericWorkspaceCoerced: numericEntry.workspaceId === "5"\n}\n```\n\n| Check                     | Expected |\n| ------------------------- | -------- |\n| `stringResolveSuccess`    | `true`   |\n| `resolvedProjectNumber`   | `true`   |\n| `numericResolveSuccess`   | `true`   |\n| `numericWorkspaceCoerced` | `true`   |'
    );
  }
  if (file === 'test-cm-search-part-2.md') {
    fixedContent = fixedContent.replace(
      /await mj\.core\.createEntry\(\{\r?\n>   workspace_id: "test-ws",\r?\n>   content: "This is a test's string with 100% coverage",/,
      'await mj.core.createEntry({\n>   workspace_id: "test-ws",\n>   project_number: 999,\n>   content: "This is a test\'s string with 100% coverage",'
    );
    fixedContent = fixedContent.replace(
      /### 21\.3 Cross-DB Search\r?\n\r?\n```javascript\r?\n\/\/ Test code:\r?\nconst results = await mj\.search\.searchEntries\(\{\r?\n  workspace_id: "test-ws",\r?\n  query: 'architecture',\r?\n  limit: 20,\r?\n\}\)\r?\nconst sources = results\.entries\.map\(\(e\) => e\.source\)\r?\nreturn \{\r?\n  totalResults: results\.entries\.length,\r?\n  hasPersonal: sources\.includes\('personal'\),\r?\n  hasTeam: sources\.includes\('team'\),\r?\n\}\r?\n```\r?\n\r?\n\| Check          \| Expected     \|\r?\n\| -------------- \| ------------ \|\r?\n\| `totalResults` \| ≥ 2          \|\r?\n\| `hasPersonal`  \| `true` \(S1\)  \|\r?\n\| `hasTeam`      \| `true` \(S11\) \|/,
      '### 21.3 Cross-DB Search\n\n```javascript\n// Test code (pass project_number: 999 so active projectRegistry unlocks team DB merging):\nconst results = await mj.search.searchEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  query: \'auth*\',\n  limit: 20,\n})\nconst mirrored = await mj.search.searchEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  query: \'architecture\',\n  limit: 20,\n})\nconst sources = results.entries.map((e) => e.source)\nreturn {\n  totalResults: results.entries.length,\n  hasPersonal: sources.includes(\'personal\'),\n  hasTeam: sources.includes(\'team\'),\n  mirroredResults: mirrored.entries.length,\n  hasAlsoInTeam: mirrored.entries.some((e) => typeof e.alsoInTeam === \'number\'),\n}\n```\n\n| Check             | Expected                                                                              |\n| ----------------- | ------------------------------------------------------------------------------------- |\n| `totalResults`    | ≥ 2                                                                                   |\n| `hasPersonal`     | `true` (S1, S8)                                                                       |\n| `hasTeam`         | `true` (S12, S16 — non-mirrored team hits)                                            |\n| `mirroredResults` | ≥ 2 (S1, S11)                                                                         |\n| `hasAlsoInTeam`   | `true` (S11 `share_with_team: true` mirror collapses onto personal with `alsoInTeam`) |'
    );
    fixedContent = fixedContent.replace(
      /const withProject = await mj\.search\.searchByDateRange\(\{\r?\n  workspace_id: "test-ws",\r?\n  start_date: '2026-01-01',\r?\n  end_date: '2026-12-31',\r?\n\}\)/,
      'const withProject = await mj.search.searchByDateRange({\n  workspace_id: "test-ws",\n  project_number: 999,\n  start_date: \'2026-01-01\',\n  end_date: \'2026-12-31\',\n})'
    );
    fixedContent = fixedContent.replace(
      /\| `projectCount`[ \t]*\| ≥ 0 \(entries linked to workspace test-ws\)[ \t]*\|/,
      '| `projectCount`    | ≥ 1 (entries linked to workspace test-ws / project 999, including team) |'
    );
  }
  if (file === 'test-cm-search-advanced-part-2a.md') {
    fixedContent = fixedContent.replace(
      /const tsRecent = await mj\.core\.getRecentEntries\(\{\s*workspace_id:\s*"test-ws",(?:\s*project_number:\s*999,)?\s*limit:\s*5\s*\}\)/,
      'const tsRecent = await mj.core.getRecentEntries({ workspace_id: "test-ws", project_number: 999, limit: 5 })'
    );
    fixedContent = fixedContent.replace(
      /(\n  \{\s*workspace_id:\s*"test-ws",|\{\r?\n  workspace_id:\s*"test-ws",)(?!\s*project_number:)/g,
      '$1\n  project_number: 999,'
    );
    fixedContent = fixedContent.replace(
      /await mj\.admin\.deleteEntry\(\{\s*entry_id:\s*(e[123]\.entry\.id),\s*permanent:\s*true\s*\}\)/g,
      'await mj.admin.deleteEntry({ entry_id: $1, workspace_id: "test-ws", project_number: 999, permanent: true })'
    );
    fixedContent = fixedContent.replace(
      /searchTimestamp:\s*\{\s*noScores:\s*tsSearch\.entries\?\.every\(\(e\)\s*=>\s*e\.importanceScore\s*===\s*undefined\),?\s*\},/,
      'searchTimestamp: {\n    hasScores: tsSearch.entries?.every((e) => typeof e.importanceScore === \'number\'),\n  },'
    );
    fixedContent = fixedContent.replace(
      /\| `searchTimestamp\.noScores`\s*\|\s*`true` — no `importanceScore` \(zero overhead\)\s*\|/,
      '| `searchTimestamp.hasScores`        | `true` — `search_entries` always includes `importanceScore` |'
    );
  }
  if (file === 'test-cm-orchestration.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code \(Execute with mj_execute_code repo parameter: 'memory-journal-mcp'\):/g,
      '// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):'
    );
    fixedContent = fixedContent.replace(
      /const issues = await mj\.github\.getGithubIssues\(\{ limit: 3 \}\)/,
      "const issues = await mj.github.getGithubIssues({ repo: 'memory-journal-mcp', limit: 3 })"
    );
  }
  if (file === 'test-cm-relationships.md') {
    fixedContent = fixedContent.replace(
      /hasLegend:\s*!!viz\.legend,/,
      'hasNodes: Array.isArray(viz.nodes) && viz.nodes.length > 0,\n  hasEdges: Array.isArray(viz.edges),'
    );
    fixedContent = fixedContent.replace(
      /\| `hasLegend`[ \t]*\| `true`[ \t]*\|/,
      '| `hasNodes`    | `true`   |\n| `hasEdges`    | `true`   |'
    );
    fixedContent = fixedContent.replace(
      /- `visualize_relationships` returns Mermaid with legend, supports tags\/depth\/limit filters/,
      '- `visualize_relationships` returns Mermaid with `nodes`/`edges`, supports tags/depth/limit filters'
    );
    fixedContent = fixedContent.replace(
      /const cmEntries = await mj\.search\.searchEntries\(\{\s*workspace_id:\s*"test-ws",\s*query:\s*'CodeMode',\s*limit:\s*50\s*\}\)/,
      'const cmEntries = await mj.search.searchEntries({ workspace_id: "test-ws", project_number: 999, query: \'Code Mode\', limit: 50 })'
    );
    fixedContent = fixedContent.replace(
      /const del = await mj\.admin\.deleteEntry\(\{\s*entry_id:\s*e\.id,\s*permanent:\s*true\s*\}\)/,
      'const del = await mj.admin.deleteEntry({ entry_id: e.id, workspace_id: "test-ws", project_number: 999, permanent: true })'
    );
  }

  // Fix Codemode admin projects hallucinated properties and returns
  fixedContent = fixedContent.replace(/repo_name:\s*'test-codemode-project',\s*metadata:\s*\{\s*framework:\s*'react'\s*\}/g, "name: 'test-codemode-project',\n  absolute_path: '/tmp/test-codemode-project'");
  fixedContent = fixedContent.replace(/metadata:\s*\{\s*framework:\s*'nextjs'\s*\}/g, "absolute_path: '/tmp/test-codemode-project-v2'");
  fixedContent = fixedContent.replace(/const pNum = register\.projectNumber/g, "const pNum = register.project?.name");

  if (file === 'test-cm-io.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_test_export'\r?\n\r?\n\/\/ Export 5 entries to temporary directory\r?\nconst exportResult = await mj\.io\.exportMarkdown\(\{\r?\n  output_dir: MOCK_DIR,\r?\n  limit: 5,\r?\n\}\)\r?\n\r?\n\/\/ Run dry-run import on the sandbox folder\r?\nconst importResult = await mj\.io\.importMarkdown\(\{\r?\n  source_dir: MOCK_DIR,\r?\n  dry_run: true,\r?\n\}\)\r?\n\r?\n\/\/ Path Traversal Security\r?\nconst traversal = await mj\.io\.exportMarkdown\(\{\r?\n  output_dir: '\.\.\/\.\.\/\.\.\/etc\/shadow',\r?\n  limit: 1,\r?\n\}\)/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'\n\n// Export 5 entries to temporary directory\nconst exportResult = await mj.io.exportMarkdown({\n  output_dir: MOCK_DIR,\n  limit: 5,\n})\nif (!exportResult.success) return { success: false, error: exportResult.error }\n\n// Run dry-run import on the sandbox folder\nconst importResult = await mj.io.importMarkdown({\n  source_dir: MOCK_DIR,\n  dry_run: true,\n})\nif (!importResult.success) return { success: false, error: importResult.error }\n\n// Path Traversal Security\nconst traversal = await mj.io.exportMarkdown({\n  output_dir: '../../../etc/shadow',\n  limit: 1,\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_test_export'\r?\n\r?\n\/\/ Note: Test depends on some files existing in the mock dir\r?\nconst externalResult = await mj\.io\.importExternal\(\{\r?\n  source_dir: MOCK_DIR,\r?\n  source_format: 'notion',\r?\n  dry_run: true,\r?\n\}\)/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute the same throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder after Phase 26.3):\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_test_export'\n\n// Note: Test depends on some files existing in the mock dir\nconst externalResult = await mj.io.importExternal({\n  source_dir: MOCK_DIR,\n  source_format: 'notion',\n  dry_run: true,\n})\nif (!externalResult.success) return { success: false, error: externalResult.error }"
    );
    fixedContent = fixedContent.replace(
      /- `exportMarkdown` cleanly halts and throws structured errors attempting dir traversal or lacking `ALLOWED_IO_ROOTS` permission\./,
      "- `exportMarkdown` cleanly halts and returns structured errors (`success: false`, `code: 'PATH_TRAVERSAL'`) when attempting dir traversal or lacking `ALLOWED_IO_ROOTS` permission."
    );
  }
  if (file === 'test-cm-admin-projects.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\n\/\/ 1\. Register project\r?\nconst register = await mj\.admin\.registerProject\(\{\r?\n  name: 'test-codemode-project',\r?\n  absolute_path: '\/tmp\/test-codemode-project'\r?\n\}\)\r?\nconst pNum = register\.project\?\.name/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /tmp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root):\n// 1. Register project\nconst register = await mj.admin.registerProject({\n  name: 'test-codemode-project',\n  absolute_path: '/tmp/test-codemode-project',\n  project_number: 99991\n})\nconst pNum = register.project?.name"
    );
    fixedContent = fixedContent.replace(
      /  hasProjectNumber: !!pNum,/,
      "  hasProjectNumber: register.project?.project_number === 99991,"
    );
  }
  if (file === 'test-cm-team-admin-core.md') {
    fixedContent = fixedContent.replace(
      /const r = await mj\.team\.teamGetRecent\(\{ workspace_id: "test-ws", limit: 1 \}\)\r?\nif \(!r\.success\) return \{ success: false, error: r\.error \}\r?\nconst id = r\.entries\[0\]\.id\r?\n\r?\nconst updated = await mj\.team\.teamUpdateEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  entry_id: id,\r?\n  content: 'CM4 updated team content',\r?\n  tags: \['cm4-updated-team'\],\r?\n\}\)/,
      "const created = await mj.team.teamCreateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 initial team content',\n})\nif (!created.success) return { success: false, error: created.error }\nconst id = created.entry.id\n\nconst updated = await mj.team.teamUpdateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: id,\n  content: 'CM4 updated team content',\n  tags: ['cm4-updated-team'],\n  entry_type: 'technical_note',\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Merge tags\r?\nawait mj\.team\.teamCreateEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  content: 'CM4 merge source',\r?\n  tags: \['cm4-team-old'\],\r?\n\}\)/,
      "// Merge tags\nconst mergeSource = await mj.team.teamCreateEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 merge source',\n  tags: ['cm4-team-old'],\n})"
    );
    fixedContent = fixedContent.replace(
      /\/\/ Clean up\r?\nawait mj\.team\.teamDeleteEntry\(\{\r?\n  workspace_id: "test-ws",\r?\n  entry_id: toDelete\.entry\.id,\r?\n\}\)/,
      "// Clean up temporary test entries (preserving S1-S17 seed fixtures)\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: id,\n})\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: mergeSource.entry.id,\n})\nawait mj.team.teamDeleteEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  entry_id: toDelete.entry.id,\n})"
    );
    fixedContent = fixedContent.replace(
      /  contentUpdated: verify\.entry\?\.content === 'CM4 updated team content',\r?\n  mergeSuccess: merged\.success,/,
      "  contentUpdated: verify.entry?.content === 'CM4 updated team content',\n  typeUpdated: verify.entry?.entryType === 'technical_note',\n  mergeSuccess: merged.success,"
    );
    fixedContent = fixedContent.replace(
      /\| `contentUpdated`[ \t]*\| `true`[ \t]*\|\r?\n\| `mergeSuccess`[ \t]*\| `true`[ \t]*\|/,
      "| `contentUpdated`    | `true`   |\n| `typeUpdated`       | `true`   |\n| `mergeSuccess`      | `true`   |"
    );
  }
  if (file === 'test-cm-team-admin-part-2.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code:\r?\nconst jsonExport = await mj\.team\.teamExportEntries\(\{ workspace_id: "test-ws", format: 'json', limit: 5 \}\)\r?\nconst mdExport = await mj\.team\.teamExportEntries\(\{\r?\n  workspace_id: "test-ws",\r?\n  format: 'markdown',\r?\n  limit: 5,\r?\n\}\)\r?\n\r?\nconst MOCK_DIR = '\/workspace\/memory-journal-mcp\/test-server\/codemode\/cm_team_export'\r?\n\r?\nconst ioExport = await mj\.team\.teamExportMarkdown\(\{\r?\n  output_dir: MOCK_DIR,\r?\n  limit: 5,\r?\n  workspace_id: "test-ws",\r?\n\}\)\r?\n\r?\nconst ioImport = await mj\.team\.teamImportMarkdown\(\{\r?\n  source_dir: MOCK_DIR,\r?\n  dry_run: true,\r?\n  workspace_id: "test-ws",\r?\n\}\)\r?\n\r?\nconst ioExtImport = await mj\.team\.teamImportExternal\(\{\r?\n  source_dir: MOCK_DIR,\r?\n  source_format: 'obsidian',\r?\n  dry_run: true,\r?\n  workspace_id: "test-ws",\r?\n\}\)\r?\nif \(!jsonExport\.success\) return \{ success: false, error: jsonExport\.error \}\r?\nif \(!mdExport\.success\) return \{ success: false, error: mdExport\.error \}\r?\n\r?\nreturn \{\r?\n  jsonHasData: typeof jsonExport\.data === 'string',\r?\n  mdHasData: typeof mdExport\.data === 'string',\r?\n  ioExportSuccess: ioExport\.success,\r?\n  ioExportedCount: ioExport\.exported_count \?\? 0,\r?\n  ioImportSuccess: ioImport\.success,\r?\n  ioImportDryRun: ioImport\.dry_run,\r?\n  ioExtImportSuccess: ioExtImport\.success,\r?\n\}/,
      "// Test code (if ALLOWED_IO_ROOTS excludes /workspace/memory-journal-mcp, substitute a throwaway path inside an active ALLOWED_IO_ROOTS root and delete the exported folder afterward):\nconst jsonExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'json',\n  limit: 5,\n})\nconst mdExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'markdown',\n  limit: 5,\n})\nconst tagExport = await mj.team.teamExportEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  format: 'json',\n  tags: ['project'],\n  limit: 5,\n})\n\n// Isolate markdown export/import round-trip to a caller-owned workspace so team_import_markdown\n// does not attempt to overwrite foreign-authored S15-S17 seed fixtures when RBAC is inactive.\nconst IO_WS = 'ws-cm4-team-io'\nconst ioEntry = await mj.team.teamCreateEntry({\n  workspace_id: IO_WS,\n  project_number: 999,\n  content: 'CM4 team IO export/import caller-owned entry',\n  tags: ['cm4-team-io'],\n})\nif (!ioEntry.success) return { success: false, error: ioEntry.error }\n\nconst MOCK_DIR = '/workspace/memory-journal-mcp/test-server/codemode/cm_team_export'\n\nconst ioExport = await mj.team.teamExportMarkdown({\n  output_dir: MOCK_DIR,\n  limit: 5,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nconst ioImport = await mj.team.teamImportMarkdown({\n  source_dir: MOCK_DIR,\n  dry_run: true,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nconst ioExtImport = await mj.team.teamImportExternal({\n  source_dir: MOCK_DIR,\n  source_format: 'obsidian',\n  dry_run: true,\n  workspace_id: IO_WS,\n  project_number: 999,\n})\n\nawait mj.team.teamDeleteEntry({\n  workspace_id: IO_WS,\n  project_number: 999,\n  entry_id: ioEntry.entry.id,\n})\n\nif (!jsonExport.success) return { success: false, error: jsonExport.error }\nif (!mdExport.success) return { success: false, error: mdExport.error }\nif (!tagExport.success) return { success: false, error: tagExport.error }\n\nreturn {\n  jsonHasData: typeof jsonExport.data === 'string',\n  mdHasData: typeof mdExport.data === 'string',\n  tagFilterSuccess: tagExport.success,\n  ioExportSuccess: ioExport.success,\n  ioExportedCount: ioExport.exported_count ?? 0,\n  ioImportSuccess: ioImport.success,\n  ioImportDryRun: ioImport.dry_run,\n  ioExtImportSuccess: ioExtImport.success,\n}"
    );
    fixedContent = fixedContent.replace(
      /\| `mdHasData`[ \t]*\| `true`[ \t]*\|\r?\n\| `ioExportSuccess`/,
      "| `mdHasData`       | `true`   |\n| `tagFilterSuccess` | `true`  |\n| `ioExportSuccess`"
    );
    fixedContent = fixedContent.replace(
      /const matrix = await mj\.team\.teamGetCollaborationMatrix\(\{\}\)/,
      'const matrix = await mj.team.teamGetCollaborationMatrix({\n  workspace_id: "test-ws",\n  project_number: 999,\n})'
    );
    fixedContent = fixedContent.replace(
      /- `team_export_entries\(workspace_id: "test-ws"\)` exports JSON and markdown with filters\r?\n- `team_backup` creates named and auto-named backups/,
      "- `team_export_entries(workspace_id: \"test-ws\")` exports JSON and markdown with filters\n- `team_export_markdown`, `team_import_markdown`, and `team_import_external` complete markdown round-trips within `ALLOWED_IO_ROOTS` for caller-owned workspaces\n- `team_backup` creates named and auto-named backups"
    );
  }
  if (file === 'test-cm-team-aliases.md') {
    fixedContent = fixedContent.replace(
      /let duplicateCaught = false;\r?\ntry \{\r?\n  const dup = await mj\.team\.teamAddAuthorAlias\(\{\r?\n    alias: 'cm_alias',\r?\n    canonical_author: 'cm_canon'\r?\n  \}\)\r?\n  const __ = dup\.alias\r?\n\} catch \(error\) \{\r?\n  duplicateCaught = true;\r?\n\}/,
      "let duplicateCaught = false;\nconst dup = await mj.team.teamAddAuthorAlias({\n  alias: 'cm_alias',\n  canonical_author: 'cm_canon'\n})\nif (dup.success === false && dup.error) {\n  duplicateCaught = true;\n}"
    );
    fixedContent = fixedContent.replace(
      /let notFoundCaught = false;\r?\ntry \{\r?\n  const nf = await mj\.team\.teamRemoveAuthorAlias\(\{\r?\n    alias: 'cm_alias'\r?\n  \}\)\r?\n  const __ = nf\.alias\r?\n\} catch \(error\) \{\r?\n  notFoundCaught = true;\r?\n\}/,
      "let notFoundCaught = false;\nconst nf = await mj.team.teamRemoveAuthorAlias({\n  alias: 'cm_alias'\n})\nif (nf.success === false && nf.error) {\n  notFoundCaught = true;\n}"
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamAddAuthorAlias` rejects duplicate aliases by throwing an error\./,
      '- `mj.team.teamAddAuthorAlias` rejects duplicate aliases with a structured error (`success: false`).'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamRemoveAuthorAlias` rejects nonexistent aliases by throwing an error\./,
      '- `mj.team.teamRemoveAuthorAlias` rejects nonexistent aliases with a structured error (`success: false`).'
    );
  }
  if (file === 'test-cm-team-rbac.md') {
    fixedContent = fixedContent.replace(
      /## Phase 28: Team RBAC via Code Mode\r?\n\r?\n### 28\.16 Team Member Management/,
      '## Phase 28: Team RBAC via Code Mode\n\n> [!NOTE]\n> If `mj.team.teamListMembers({})` returns `count: 0`, first-admin RBAC bootstrap is active: `teamAddMember` rejects non-`admin` first members with `QUERY_FAILED`. Verify that guard or bootstrap your active `TEAM_AUTHOR` / OAuth caller identity with `role: \'admin\'` first before adding `cm_test_viewer` (`role: \'viewer\'`). Clean up temporary non-admin test members afterward (`teamRemoveMember` intentionally blocks removing your own caller identity with `VALIDATION_ERROR`).\n\n### 28.16 Team Member Management'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamAddMember` rejects duplicate usernames by throwing an error\./,
      '- `mj.team.teamAddMember` rejects duplicate usernames with a structured error (`success: false`).'
    );
    fixedContent = fixedContent.replace(
      /- `mj\.team\.teamGetMember` rejects nonexistent usernames by throwing an error\./,
      '- `mj.team.teamGetMember` rejects nonexistent usernames with a structured error (`success: false`).'
    );
  }
  if (file === 'test-cm-team-vector-errors-part-2.md') {
    fixedContent = fixedContent.replace(
      /\/\/ Test code — batch error path testing \(Execute with mj_execute_code repo parameter: 'memory-journal-mcp'\):/,
      '// Test code — batch error path testing (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):'
    );
    fixedContent = fixedContent.replace(
      /\/\/ GitHub errors\r?\nerrors\.issueNotFound = await mj\.github\.getGithubIssue\(\{ issue_number: 999999 \}\)\r?\nerrors\.prNotFound = await mj\.github\.getGithubPr\(\{ pr_number: 999999 \}\)\r?\nerrors\.msNotFound = await mj\.github\.getGithubMilestone\(\{ milestone_number: 999999 \}\)/,
      "// GitHub errors\nerrors.issueNotFound = await mj.github.getGithubIssue({ repo: 'memory-journal-mcp', issue_number: 999999 })\nerrors.prNotFound = await mj.github.getGithubPr({ repo: 'memory-journal-mcp', pr_number: 999999 })\nerrors.msNotFound = await mj.github.getGithubMilestone({ repo: 'memory-journal-mcp', milestone_number: 999999 })"
    );
    fixedContent = fixedContent.replace(
      /const entries = await mj\.search\.searchEntries\(\{ workspace_id: "test-ws", query: 'CM4', limit: 50 \}\)\r?\nconst cm4Entries = entries\.entries\.filter\(\r?\n  \(e\) => e\.content\?\.includes\('CM4'\) \|\| e\.tags\?\.some\(\(t\) => t\.startsWith\('codemode4'\)\)\r?\n\)\r?\nconst results = \[\]\r?\nfor \(const e of cm4Entries\) \{\r?\n  const getVersion = await mj\.core\.getEntryById\(\{ entry_id: e\.id \}\)\r?\n  const del = await mj\.admin\.deleteEntry\(\{ entry_id: e\.id, permanent: true, expected_version: getVersion\.entry\?\.version \?\? 1 \}\)\r?\n  results\.push\(\{ id: e\.id, deleted: del\.success \}\)\r?\n\}\r?\n\r?\n\/\/ Clean up team entries created during Phase 28\r?\nconst teamEntries = await mj\.team\.teamSearch\(\{\r?\n  workspace_id: "test-ws",\r?\n  query: 'CM4',\r?\n  limit: 50,\r?\n\}\)\r?\nif \(teamEntries\.success\) \{\r?\n  for \(const e of teamEntries\.entries \?\? \[\]\) \{\r?\n    if \(e\.content\?\.includes\('CM4'\)\) \{\r?\n      const getVersion = await mj\.team\.teamGetEntryById\(\{ workspace_id: "test-ws", entry_id: e\.id \}\)\r?\n      const del = await mj\.team\.teamDeleteEntry\(\{\r?\n        workspace_id: "test-ws",\r?\n        entry_id: e\.id,\r?\n        expected_version: getVersion\.entry\?\.version \?\? 1,\r?\n      \}\)\r?\n      results\.push\(\{ id: e\.id, source: 'team', deleted: del\.success \}\)\r?\n    \}\r?\n  \}\r?\n\}/,
      "const entries = await mj.search.searchEntries({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  query: 'CM4',\n  include_team: false,\n  limit: 50,\n})\nconst cm4Entries = (entries.entries ?? []).filter(\n  (e) => e.source !== 'team' && (e.content?.includes('CM4') || e.tags?.some((t) => t.startsWith('codemode4')))\n)\nconst results = []\nfor (const e of cm4Entries) {\n  const getVersion = await mj.core.getEntryById({ workspace_id: \"test-ws\", project_number: 999, entry_id: e.id })\n  const del = await mj.admin.deleteEntry({\n    workspace_id: \"test-ws\",\n    project_number: 999,\n    entry_id: e.id,\n    permanent: true,\n    expected_version: getVersion.entry?.version ?? 1,\n  })\n  results.push({ id: e.id, deleted: del.success })\n}\n\n// Clean up team entries created during Phase 28\nconst teamEntries = await mj.team.teamSearch({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  query: 'CM4',\n  limit: 50,\n})\nif (teamEntries.success) {\n  for (const e of teamEntries.entries ?? []) {\n    if (e.content?.includes('CM4')) {\n      const getVersion = await mj.team.teamGetEntryById({ workspace_id: \"test-ws\", project_number: 999, entry_id: e.id })\n      const del = await mj.team.teamDeleteEntry({\n        workspace_id: \"test-ws\",\n        project_number: 999,\n        entry_id: e.id,\n        expected_version: getVersion.entry?.version ?? 1,\n      })\n      results.push({ id: e.id, source: 'team', deleted: del.success })\n    }\n  }\n}"
    );
  }


  // Inject boilerplate from prompt-template.md for codemode files
  fixedContent = injectPromptBoilerplate(
    fixedContent,
    filePath,
    '**Use codemode directly for all tests, NOT the terminal or scripts!**\n- Code Mode is included in all tool filtering presets by default.'
  );

  fixedContent = fixFormatting(fixedContent);
  
  if (writeIfChanged(filePath, content, fixedContent)) {
    updated++;
  }
}

if (isCheckMode) {
  if (driftedFiles.length > 0) {
    console.error('Standardize check failed — drifted files:');
    for (const df of driftedFiles) {
      console.error(`  - ${df}`);
    }
    process.exit(1);
  }
  console.log('All test prompt files match standardize-prompts.mjs.');
} else {
  if (missingHeaderFiles.length > 0) {
    console.error('Standardize failed — files missing **Prerequisites:** ... --- header:');
    for (const mf of missingHeaderFiles) {
      console.error(`  - ${mf}`);
    }
    process.exit(1);
  }
  console.log(`Standardized ${updated} test prompt files based on tool-map.json.`);
}
