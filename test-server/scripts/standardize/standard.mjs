import fs from 'fs';
import path from 'path';
import {
  testServerDir,
  applySharedProjectParamFixes,
  fixFormatting,
  fixHallucinations,
  injectPromptBoilerplate,
  stripLegacyUseTestDbCallouts,
  writeIfChanged,
} from './helpers.mjs';
import { applyStandardFixes1 } from './standard-fixes-1.mjs';
import { applyStandardFixes2 } from './standard-fixes-2.mjs';
import { applyStandardFixes3 } from './standard-fixes-3.mjs';
import { applyStandardFixes4 } from './standard-fixes-4.mjs';
import { applyStandardFixes5 } from './standard-fixes-5.mjs';
import { applyStandardFixes6 } from './standard-fixes-6.mjs';
import { applyStandardFixes7 } from './standard-fixes-7.mjs';
import { applyStandardFixesRelationships } from './standard-fixes-relationships.mjs';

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

const TOOL_ROW_RE = /^\|\s*`([^`]+)`\s*\|/;
const SCOPE_RE = /\*\*Scope:\*\* Deterministic verification of (.*?) \((.*?)\) against (?:the )?strict error handling (?:matrix|constraints)\./;

function syncToolGroupMatrix(content, assignedTools, eol) {
  const toolsString = assignedTools.map(t => `\`${t}\``).join(', ');
  const fixedContent = SCOPE_RE.test(content)
    ? content.replace(SCOPE_RE, `**Scope:** Deterministic verification of $1 (${toolsString}) against strict error handling constraints.`)
    : content;

  const lines = fixedContent.split(/\r?\n/);
  const resultLines = [];
  const foundTools = new Set();
  let inToolMatrix = false;

  for (const line of lines) {
    if (line.startsWith('## 1.') || /^\|\s*Tool\s*\|/i.test(line.trim())) {
      inToolMatrix = true;
    }
    if (
      line.startsWith('### Specific Domain Checks') ||
      line.startsWith('## 2.') ||
      line.startsWith('## Success Criteria')
    ) {
      inToolMatrix = false;
    }
    if (inToolMatrix) {
      const match = TOOL_ROW_RE.exec(line.trim());
      if (match) {
        if (!assignedTools.includes(match[1])) continue;
        foundTools.add(match[1]);
      }
    }
    resultLines.push(line);
  }

  const missingTools = assignedTools.filter(t => !foundTools.has(t));
  if (missingTools.length > 0) {
    let insertIndex = resultLines.findIndex(l => l.startsWith('### Specific Domain Checks'));
    if (insertIndex === -1) insertIndex = resultLines.findIndex(l => l.startsWith('## 2.'));
    if (insertIndex === -1) insertIndex = resultLines.findIndex(l => l.startsWith('## Success Criteria'));
    if (insertIndex === -1) insertIndex = resultLines.length;
    while (insertIndex > 0 && resultLines[insertIndex - 1].trim() === '') insertIndex--;
    const addedLines = missingTools.map(t => `| \`${t}\` | Happy path | Domain check | ⚠️ Should return validation error | \`param: "abc"\` |`);
    resultLines.splice(insertIndex, 0, ...addedLines);
  }

  return resultLines.join(eol);
}

export function standardizeStandardPrompts(ctx) {
  const standardDir = path.join(testServerDir, 'standard');
  const standardFiles = fs
    .readdirSync(standardDir)
    .filter(f => f.endsWith('.md') && f !== 'README.md' && f !== 'coordinator-workflow.md' && f !== 'tool-group-requirements.md');

  for (const file of standardFiles) {
    const filePath = path.join(standardDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const assignedTools = (Object.hasOwn(ctx.reverseMap, file) ? ctx.reverseMap[file] : undefined) ?? [];

    let fixedContent = fixHallucinations(content);
    if (file === 'test-tool-group-io-part1.md') {
      fixedContent = fixedContent.replace(
        'Ensure `export_markdown`, `import_markdown`, and `import_external` correctly reject',
        'Ensure `export_markdown` correctly rejects'
      );
    } else if (file === 'test-tool-group-io-part2.md') {
      fixedContent = fixedContent.replace(/\| `export_entries` \| [^\n]+\n/g, '');
      fixedContent = fixedContent.replace(/^- \*\*(?:Silent Filter Bug check|Date Ignorance Bug)\*\*: [^\r\n]*\r?\n/gm, '');
      fixedContent = fixedContent.replace(
        'Ensure `export_markdown`, `import_markdown`, and `import_external`',
        'Ensure `import_markdown` and `import_external`'
      );
      fixedContent = fixedContent.replace(
        '- Export filters correctly applied.',
        '- Import dry-run counts and `AGGREGATE_ERROR` / `VALIDATION_ERROR` handling on malformed files verified.'
      );
    } else if (file === 'test-tool-group-analytics-part2.md') {
      fixedContent = fixedContent.replace(/get_statistics/g, 'get_cross_project_insights');
    } else if (file === 'test-tool-group-relationships-part1.md') {
      fixedContent = fixedContent.replace(/^- \*\*Visualize Tags\*\*: [^\r\n]*\r?\n/gm, '');
    } else if (file === 'test-tool-group-relationships-part2.md') {
      fixedContent = fixedContent.replace(/\| `link_entries` \| [^\n]+\n/g, '');
      fixedContent = fixedContent.replace(/^- \*\*Duplicate Links\*\*: [^\r\n]*\r?\n/gm, '');
      fixedContent = fixedContent.replace(/^- Duplicate detection triggers reliably\.\r?\n/gm, '');
    } else if (file === 'test-tool-group-backup-part1.md') {
      fixedContent = fixedContent.replace(
        '| `backup_journal`  | `name: "../../etc/passwd"` (Path traversal) | Success (Timestamp default)  | N/A                 |',
        '| `backup_journal`  | `name: "../../etc/passwd"` (Path traversal) | Success (Timestamp default)  | `name: 123`, `unknown_key: true` |'
      );
      fixedContent = fixedContent.replace(
        '| `list_backups`    | N/A                                         | N/A                          | N/A                 |',
        '| `list_backups`    | `unknown_key_xyz: 123` (`VALIDATION_ERROR`) | Success (all backups listed) | `unknown_key: true` |'
      );
      fixedContent = fixedContent.replace(/^- \*\*Cleanup Count Limitation\*\*: [^\r\n]*\r?\n/gm, '');
      fixedContent = fixedContent.replace(
        /### Specific Domain Checks\r?\n(?:\r?\n)+(?=## Success Criteria)/,
        [
          '### Specific Domain Checks',
          '',
          '- **Path Traversal Defense**: Verify `backup_journal` rejects `name: "../../etc/passwd"` with `PATH_TRAVERSAL` / `VALIDATION_ERROR`.',
          '- **Strict Schema Validation**: Verify `list_backups` rejects unknown keys (`unknown_key_xyz: 123`) with structured `VALIDATION_ERROR`.',
          '- **Test DB Cleanup**: Pass `use_test_db: true` on all calls and clean up any disposable test backup files created during verification.',
          '',
          '',
        ].join(eol)
      );
      fixedContent = fixedContent.replace(
        '- Filter boundaries strictly enforced without silent omissions.',
        '- Strict schema validation rejects unknown keys on `list_backups` and cleans up disposable test backups.'
      );
    }

    fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev", github_repo: "user\/test-proj"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
    fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
    fixedContent = applySharedProjectParamFixes(fixedContent);
    fixedContent = stripLegacyUseTestDbCallouts(fixedContent);

    if (!PROJECT_5_KEEP_STANDARD.has(file)) {
      fixedContent = fixedContent.replace(/project #5/gi, 'workspace test-ws');
    }

    // [INVARIANT] Normalize CRLF to LF strictly around applyStandardFixes1..7 and applyStandardFixesRelationships so LF regexes match, then restore original EOL.
    const hadCrlf = content.includes('\r\n');
    if (hadCrlf) {
      fixedContent = fixedContent.replace(/\r\n/g, '\n');
    }
    fixedContent = applyStandardFixes1(file, fixedContent);
    fixedContent = applyStandardFixes2(file, fixedContent);
    fixedContent = applyStandardFixes3(file, fixedContent);
    fixedContent = applyStandardFixes4(file, fixedContent);
    fixedContent = applyStandardFixes5(file, fixedContent);
    fixedContent = applyStandardFixes6(file, fixedContent);
    fixedContent = applyStandardFixes7(file, fixedContent);
    fixedContent = applyStandardFixesRelationships(file, fixedContent);
    if (hadCrlf) {
      fixedContent = fixedContent.replace(/\n/g, '\r\n');
    }

    fixedContent = injectPromptBoilerplate(
      ctx,
      fixedContent,
      filePath,
      '**Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.'
    );

    // [INVARIANT] Must run after applyStandardFixes* and injectPromptBoilerplate so matrix rows reflect final headings and are not overwritten.
    if (assignedTools.length > 0 && file.startsWith('test-tool-group-')) {
      fixedContent = syncToolGroupMatrix(fixedContent, assignedTools, eol);
    }

    fixedContent = fixFormatting(fixedContent);

    if (writeIfChanged(ctx, filePath, content, fixedContent)) {
      ctx.updated++;
    }
  }
}
