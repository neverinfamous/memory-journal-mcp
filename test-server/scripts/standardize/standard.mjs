import fs from 'fs';
import path from 'path';
import {
  testServerDir,
  fixHallucinations,
  injectPromptBoilerplate,
  writeIfChanged,
} from './helpers.mjs';
import { applyStandardFixes1 } from './standard-fixes-1.mjs';
import { applyStandardFixes2 } from './standard-fixes-2.mjs';
import { applyStandardFixes3 } from './standard-fixes-3.mjs';
import { applyStandardFixes4 } from './standard-fixes-4.mjs';
import { applyStandardFixes5 } from './standard-fixes-5.mjs';
import { applyStandardFixes6 } from './standard-fixes-6.mjs';
import { applyStandardFixes7 } from './standard-fixes-7.mjs';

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

export function standardizeStandardPrompts(ctx) {
  const standardDir = path.join(testServerDir, 'standard');
  const standardFiles = fs
    .readdirSync(standardDir)
    .filter(f => f.endsWith('.md') && f !== 'README.md' && f !== 'coordinator-workflow.md' && f !== 'tool-group-requirements.md');

  for (const file of standardFiles) {
    const filePath = path.join(standardDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const assignedTools = ctx.reverseMap[file] || [];

    let fixedContent = fixHallucinations(content);
    if (file === 'test-tool-group-io-part2.md') {
      fixedContent = fixedContent.replace(/\| `export_entries` \| [^\n]+\n/g, '');
    }
    if (file === 'test-tool-group-analytics-part2.md') {
      fixedContent = fixedContent.replace(/get_statistics/g, 'get_cross_project_insights');
    }
    if (file === 'test-tool-group-relationships-part2.md') {
      fixedContent = fixedContent.replace(/\| `link_entries` \| [^\n]+\n/g, '');
    }

    fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev", github_repo: "user\/test-proj"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
    fixedContent = fixedContent.replace(/name: "test-proj", default_owner: "dev"/g, 'name: "test-proj", absolute_path: "/tmp/test-proj"');
    fixedContent = fixedContent.replace(/project_number: <new_project_number>/g, 'name: "test-proj"');
    fixedContent = fixedContent.replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj", is_active: false');
    fixedContent = fixedContent.replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"');
    fixedContent = fixedContent.replace(/project_name: "test-proj"/g, 'name: "test-proj"');
    fixedContent = fixedContent.replace(/project_name: "ghost"/g, 'name: "ghost"');

    fixedContent = fixedContent.replace(/\n>\s*\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
    fixedContent = fixedContent.replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '');
    fixedContent = fixedContent.replace(/> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');

    if (!PROJECT_5_KEEP_STANDARD.has(file)) {
      fixedContent = fixedContent.replace(/project #5/gi, 'workspace test-ws');
    }

    fixedContent = applyStandardFixes1(file, fixedContent);
    fixedContent = applyStandardFixes2(file, fixedContent);
    fixedContent = applyStandardFixes3(file, fixedContent);
    fixedContent = applyStandardFixes4(file, fixedContent);
    fixedContent = applyStandardFixes5(file, fixedContent);
    fixedContent = applyStandardFixes6(file, fixedContent);
    fixedContent = applyStandardFixes7(file, fixedContent);

    fixedContent = injectPromptBoilerplate(
      ctx,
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

    if (writeIfChanged(ctx, filePath, content, fixedContent)) {
      ctx.updated++;
    }
  }
}
