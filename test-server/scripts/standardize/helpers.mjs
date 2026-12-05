import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const scriptsDir = path.resolve(__dirname, '..');
export const testServerDir = path.resolve(__dirname, '..', '..');

const toolMapPath = path.join(scriptsDir, 'tool-map.json');
const templatePath = path.join(scriptsDir, 'prompt-template.md');
const PREREQUISITES_BLOCK_RE = /\*\*Prerequisites:\*\*[\s\S]*?(?=\r?\n---)/;

export function buildReverseMap() {
  const toolMapData = JSON.parse(fs.readFileSync(toolMapPath, 'utf8'));
  const reverseMap = {};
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
  return reverseMap;
}

export function createStandardizeContext(isCheckMode) {
  return {
    isCheckMode,
    driftedFiles: [],
    missingHeaderFiles: [],
    updated: 0,
    reverseMap: buildReverseMap(),
  };
}

export function injectPromptBoilerplate(ctx, text, filePath, toolExecutionInstruction) {
  if (!fs.existsSync(templatePath)) return text;
  if (!PREREQUISITES_BLOCK_RE.test(text)) {
    const rel = path.relative(testServerDir, filePath);
    ctx.missingHeaderFiles.push(rel);
    ctx.driftedFiles.push(`${rel} (missing **Prerequisites:** ... --- header)`);
    return text;
  }
  const templateContent = fs
    .readFileSync(templatePath, 'utf8')
    .replace('{{TOOL_EXECUTION_INSTRUCTION}}', toolExecutionInstruction);
  return text
    .replace(PREREQUISITES_BLOCK_RE, templateContent.trim())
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

export function fixHallucinations(text) {
  let fixed = text;
  for (const [bad, good] of Object.entries(hallucinationFixes)) {
    // [INTENT] Tool names are word chars only, so \b prevents substring matches.
    fixed = fixed.replace(new RegExp('\\b' + bad + '\\b', 'g'), good);
  }
  return fixed;
}

export function normalizeLatencyPercentileKeys(text) {
  return text
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`, `minMs`, `maxMs`/g, '`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`')
    .replace(/`p50Ms`, `p95Ms`, `p99Ms`/g, '`p50_ms`, `p95_ms`, `p99_ms`');
}

export function fixFormatting(text) {
  let fixed = text;
  fixed = fixed.replace(/> workspace_id: "test-ws", >\s*content:/g, '>   workspace_id: "test-ws",\n>   content:');
  fixed = fixed.replace(/workspace_id:\s*"test-ws",([^}]+?),\s*workspace_id:\s*"test-ws"/g, 'workspace_id: "test-ws",$1');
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
