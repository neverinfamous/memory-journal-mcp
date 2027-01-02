import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const scriptsDir = path.resolve(__dirname, '..');
export const testServerDir = path.resolve(__dirname, '..', '..');

/** Non-`test-cm-*` files that belong to the Code Mode deterministic suite. */
export const CODEMODE_NON_PREFIX_FILES = new Set(['test-git.md']);

/**
 * Split a Markdown table row on unescaped `|` delimiters (preserves `\|` inside cells).
 */
export function splitMarkdownTableRow(line) {
  const cells = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length && line[i + 1] === '|') {
      current += '\\|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells;
}

const toolMapPath = path.join(scriptsDir, 'tool-map.json');
const templatePath = path.join(scriptsDir, 'prompt-template.md');
const PREREQUISITES_BLOCK_RE = /\*\*Prerequisites:\*\*[\s\S]*?(?=\r?\n---)/;

export function buildReverseMap() {
  const toolMapData = JSON.parse(fs.readFileSync(toolMapPath, 'utf8'));
  const reverseMap = Object.create(null);
  for (const [tool, files] of Object.entries(toolMapData.toolMap)) {
    // [INTENT] Restrict mj_execute_code to test-usability-codemode.md so it is not injected into direct-tool usability lists.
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
  return reverseMap;
}

export function createStandardizeContext(isCheckMode) {
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Missing required prompt template: ${templatePath}`);
  }
  return {
    isCheckMode,
    driftedFiles: [],
    missingHeaderFiles: [],
    updated: 0,
    reverseMap: buildReverseMap(),
    templateRaw: fs.readFileSync(templatePath, 'utf8'),
  };
}

export function injectPromptBoilerplate(ctx, text, filePath, toolExecutionInstruction) {
  if (!PREREQUISITES_BLOCK_RE.test(text)) {
    const rel = path.relative(testServerDir, filePath);
    ctx.missingHeaderFiles.push(rel);
    ctx.driftedFiles.push(`${rel} (missing **Prerequisites:** ... --- header)`);
    return text;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const templateContent = ctx.templateRaw
    .replace('{{TOOL_EXECUTION_INSTRUCTION}}', () => toolExecutionInstruction)
    .trim()
    .replace(/\r?\n/g, eol);
  return text
    .replace(PREREQUISITES_BLOCK_RE, () => templateContent)
    .replace(/\r?\n- Agent reports (?:the )?Total Token Estimate[^\r\n]*/g, '');
}

export function writeIfChanged(ctx, filePath, oldContent, newContent) {
  if (oldContent === newContent) return false;
  if (ctx.isCheckMode) {
    ctx.driftedFiles.push(path.relative(testServerDir, filePath));
    return false;
  }
  fs.writeFileSync(filePath, newContent);
  return true;
}

const HALLUCINATION_FIX_RULES = Object.entries({
  'github_create_issue': 'create_github_issue_with_entry',
  'github_close_issue': 'close_github_issue_with_entry',
  'repo_insights': 'get_repo_insights',
  'copilot_reviews': 'get_copilot_reviews',
  'add_author_alias': 'team_add_author_alias',
  'remove_author_alias': 'team_remove_author_alias',
  'list_author_aliases': 'team_list_author_aliases',
  'resolve_author': 'team_resolve_author',
  'consolidate_authors': 'team_consolidate_authors'
}).map(([bad, good]) => [new RegExp('\\b' + bad + '\\b', 'g'), good]);

export function fixHallucinations(text) {
  let fixed = text;
  for (const [pattern, replacement] of HALLUCINATION_FIX_RULES) {
    // [INTENT] Tool names are word chars only, so \b prevents substring matches.
    fixed = fixed.replace(pattern, replacement);
  }
  return fixed;
}

export function applySharedProjectParamFixes(text) {
  return text
    .replace(/project_number: <new_project_number>/g, 'name: "test-proj"')
    .replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj", is_active: false')
    .replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"')
    .replace(/project_name: "test-proj"/g, 'name: "test-proj"')
    .replace(/project_name: "ghost"/g, 'name: "ghost"');
}

export function stripLegacyUseTestDbCallouts(text) {
  return text
    .replace(/\r?\n>\s*\r?\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '')
    .replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '')
    .replace(/\r?\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
}

export function normalizeLatencyPercentileKeys(text) {
  return text
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`, `minMs`, `maxMs`/g, '`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`')
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`/g, '`p50_ms`, `p95_ms`, `p99_ms`');
}

export function fixFormatting(text) {
  let fixed = text;
  fixed = fixed.replace(/> workspace_id: "test-ws", >\s*content:/g, '>   workspace_id: "test-ws",\n>   content:');
  fixed = fixed.replace(/workspace_id:\s*"test-ws",([^}\r\n)]+?),\s*workspace_id:\s*"test-ws"/g, 'workspace_id: "test-ws",$1');
  fixed = fixed.replace(/workspace_id:\s*"test-ws",\s*workspace_id:\s*"test-ws"/g, 'workspace_id: "test-ws"');

  // Fix backslash paths and rewrite legacy .agents/scripts/commit.ts calls to scripts/commit.ts
  fixed = fixed.replace(/`bun \.\\\\\.agents\\\\scripts\\\\commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');
  fixed = fixed.replace(/`bun \.\\.agents\\scripts\\commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');
  fixed = fixed.replace(/`bun \.\/\.agents\/scripts\/commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');

  // Strip control characters (excluding newline/carriage return/tab) that corrupted files
  // eslint-disable-next-line no-control-regex -- intentionally strips legacy control-character corruption from prompt files
  fixed = fixed.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]+/g, '');

  // Fix specific typos caused by previous corruption (idempotent)
  fixed = fixed.replace(/\bf*uzzy_match\b/g, 'fuzzy_match');
  fixed = fixed.replace(/\be*xact_match\b/g, 'exact_match');
  fixed = fixed.replace(/\be*ntry_type\b/g, 'entry_type');
  fixed = fixed.replace(/\be*nd_date\b/g, 'end_date');
  fixed = fixed.replace(/\(\s*e*ntry_id\)/g, '(entry_id)');
  fixed = fixed.replace(/\ba*utoContext\b/g, 'autoContext');

  // Use the repo typecheck script (pnpm-only policy) and explicit staging instead of `npx tsc` / `--add .`
  fixed = fixed.replace(/\bnpx tsc --noEmit\b/g, 'pnpm run typecheck');
  fixed = fixed.replace(/--journal --add \.` utility\./g, '--journal --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`).');

  // Strip legacy host-specific `/zod skill` footer superseded by path-neutral prompt-template.md
  fixed = fixed.replace(/\r?\n> \*\*Note\*\*: When updating schemas or validation logic, please refer to the `?\/zod`? skill[^\r\n]*/g, '');

  return fixed;
}
