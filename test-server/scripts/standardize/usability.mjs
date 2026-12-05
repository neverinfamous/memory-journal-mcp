import fs from 'fs';
import path from 'path';
import {
  scriptsDir,
  testServerDir,
  fixHallucinations,
  fixFormatting,
  writeIfChanged,
} from './helpers.mjs';

export function standardizeUsabilityPrompts(ctx) {
  const usabilityDir = path.join(testServerDir, 'usability');
  const files = fs.readdirSync(usabilityDir).filter(f => f.endsWith('.md') && f.startsWith('test-'));
  const templatePath = path.join(scriptsDir, 'prompt-template.md');

  for (const file of files) {
    const filePath = path.join(usabilityDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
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
      if (lines[idx].includes('`mj_execute_code`')) {
        lines[idx] = 'Use the following tools in this test pass:';
      }
      if (lines[idx].includes('workspace contextualization')) {
        lines[idx] = 'Use direct tool calls to interact with tools that accept workspace contextualization in this test pass:';
      }

      const assignedTools = ctx.reverseMap[file] || [];
      const toolsLine = assignedTools.map(t => `\`${t}\``).join(', ');

      while (idx + 1 < lines.length && (lines[idx + 1].trim() === '' || lines[idx + 1].startsWith('`') || lines[idx + 1].includes('`'))) {
        lines.splice(idx + 1, 1);
      }

      if (toolsLine) {
        lines.splice(idx + 1, 0, '', toolsLine, '');
      } else {
        lines.splice(idx + 1, 0, '');
      }
    }

    let updatedContent = lines.join('\n');

    if (file !== 'test-usability-codemode.md') {
      updatedContent = updatedContent.replace(/using Code Mode \(`mj_execute_code`\)/g, 'using direct tool calls');
    }

    updatedContent = updatedContent.replace(/edit this markdown file directly/g, 'edit the generator scripts directly');
    updatedContent = updatedContent.replace(/\(including `mj_execute_code`\)/g, '');
    updatedContent = updatedContent.replace(/ or `permanent: true`/g, '');
    updatedContent = updatedContent.replace(
      /(?:the\s+`\/heal-mcp-server`\s+skill|skills\/mj-mcp-heal\/SKILL\.md|\/mcp:memory-journal-mcp:mcp-heal prompt|`?\.agents\/workflows\/heal-mcp-server\.md`?\s*\(`?\/heal-mcp-server`?\))/g,
      'the `/mcp-audit` anti-hallucination guide (`references/anti-hallucination-healing.md`)'
    );

    updatedContent = updatedContent.replace(/\n>\s*\n> \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\./g, '');
    updatedContent = updatedContent.replace(/- \*\*CRITICAL:\*\* You MUST pass `use_test_db: true`[\s\S]*?instead of production\.\r?\n/g, '');
    updatedContent = updatedContent.replace(/project #5/gi, 'workspace test-ws');

    if (fs.existsSync(templatePath)) {
      let templateContent = fs.readFileSync(templatePath, 'utf8');
      templateContent = templateContent.replace('{{TOOL_EXECUTION_INSTRUCTION}}', '**Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests.');
      const localVerifMatch = templateContent.match(/3\. \*\*Local Verification\*\*[\s\S]*?(?=\n5\.|$)/);
      if (localVerifMatch) {
        let verifText = localVerifMatch[0];
        verifText = verifText.replace(/^3\./, '1.').replace(/\n4\./, '\n2.');
        verifText = verifText.replace(/--msg "[^"]+" --impact <0\.1-1\.0> --confidence <0\.1-1\.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path>/, '--msg "test(usability): optimize tool usage" --impact 0.5 --confidence 1.0 --validation passed --journal --journal-project 5 --session-id <id> --add <path>');

        const verifRegex = /1\. Run `pnpm run lint`[\s\S]*?(?=4\. Conclude the test and report your findings\.)/;
        updatedContent = updatedContent.replace(verifRegex, verifText + '\n');
      }
    }

    // Rewrite any remaining legacy .agents/scripts/commit.ts calls to scripts/commit.ts
    updatedContent = updatedContent.replace(/`bun \.\/\.agents\/scripts\/commit\.ts/g, '`pnpm exec tsx scripts/commit.ts');

    updatedContent = updatedContent.replace(/project_number: <new_project_number>/g, 'name: "test-proj"');
    updatedContent = updatedContent.replace(/project_name: "updated-proj", is_active: false/g, 'new_name: "updated-proj", is_active: false');
    updatedContent = updatedContent.replace(/project_number: 999999, project_name: "ghost"/g, 'name: "ghost"');
    updatedContent = updatedContent.replace(/project_name: "test-proj"/g, 'name: "test-proj"');
    updatedContent = updatedContent.replace(/project_name: "ghost"/g, 'name: "ghost"');

    updatedContent = fixHallucinations(updatedContent);
    updatedContent = fixFormatting(updatedContent);

    if (writeIfChanged(ctx, filePath, content, updatedContent)) {
      ctx.updated++;
    }
  }
}
