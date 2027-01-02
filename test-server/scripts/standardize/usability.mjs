import fs from 'fs';
import path from 'path';
import {
  testServerDir,
  applySharedProjectParamFixes,
  fixHallucinations,
  fixFormatting,
  stripLegacyUseTestDbCallouts,
  writeIfChanged,
} from './helpers.mjs';

const TOOL_LIST_LINE_RE = /^`[a-z0-9_-]+`(?:\s*,\s*`[a-z0-9_-]+`)*\s*$/;
const USABILITY_VERIF_RE = /1\. (?:Run `pnpm run lint`|\*\*Local Verification\*\*)[\s\S]*?(?=4\. Conclude the test and report your findings\.)/;
const TEMPLATE_LOCAL_VERIF_RE = /3\. \*\*Local Verification\*\*[\s\S]*?(?=\r?\n5\.|$)/;

function rewriteUsabilityToolList(content, file, reverseMap, eol) {
  const lines = content.split(/\r?\n/);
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

    const assignedTools = (Object.hasOwn(reverseMap, file) ? reverseMap[file] : undefined) ?? [];
    const toolsLine = assignedTools.map(t => `\`${t}\``).join(', ');

    while (idx + 1 < lines.length && (lines[idx + 1].trim() === '' || TOOL_LIST_LINE_RE.test(lines[idx + 1]))) {
      lines.splice(idx + 1, 1);
    }

    if (toolsLine) {
      lines.splice(idx + 1, 0, '', toolsLine, '');
    } else {
      lines.splice(idx + 1, 0, '');
    }
  }
  return lines.join(eol);
}

// [INVARIANT] Mirrors prompt-template.md section numbering (3./4./DO NOT -> 1./2./3. before 4. Conclude...); must run before applySharedProjectParamFixes, fixHallucinations, and fixFormatting.
function syncUsabilityVerificationBlock(ctx, updatedContent, file, eol) {
  const localVerifMatch = ctx.templateRaw.match(TEMPLATE_LOCAL_VERIF_RE);
  if (!localVerifMatch) {
    throw new Error('prompt-template.md is missing "3. **Local Verification**" block');
  }
  let verifText = localVerifMatch[0].replace(/\r?\n/g, eol);
  verifText = verifText
    .replace(/^3\./, '1.')
    .replace(/\r?\n\s+-\s+DO NOT perform live server verification[^\r\n]*/, `${eol}2. DO NOT perform live server verification. DO NOT pause or wait for a server restart.`)
    .replace(/\r?\n4\./, `${eol}3.`);
  verifText = verifText.replace(
    /--msg "[^"]+" --impact <0\.1-1\.0>(?: --confidence <0\.1-1\.0>)? --validation passed --journal --journal-project 5 --session-id <id> --add <path>/,
    '--msg "test(usability): optimize tool usage" --impact 0.5 --validation passed --journal --journal-project 5 --session-id <id> --add <path>'
  );

  if (!USABILITY_VERIF_RE.test(updatedContent)) {
    throw new Error(`usability/${file} is missing expected Local Verification block`);
  }
  return updatedContent.replace(USABILITY_VERIF_RE, () => verifText + eol);
}

export function standardizeUsabilityPrompts(ctx) {
  const usabilityDir = path.join(testServerDir, 'usability');
  const files = fs.readdirSync(usabilityDir).filter(f => f.endsWith('.md') && f.startsWith('test-'));

  for (const file of files) {
    const filePath = path.join(usabilityDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const eol = content.includes('\r\n') ? '\r\n' : '\n';

    let updatedContent = rewriteUsabilityToolList(content, file, ctx.reverseMap, eol);

    if (file !== 'test-usability-codemode.md') {
      updatedContent = updatedContent.replace(/using Code Mode \(`mj_execute_code`\)/g, 'using direct tool calls');
    }

    updatedContent = updatedContent.replace(/edit this markdown file directly/g, 'edit the generator scripts directly');
    updatedContent = updatedContent.replace(/\(including `mj_execute_code`\)/g, '');
    updatedContent = updatedContent.replace(/ or `permanent: true`/g, '');
    updatedContent = updatedContent.replace(
      /`src\/handlers\/tools\/\[group\]\/schemas\.ts`/g,
      '`src/handlers/tools/schemas/` or `src/handlers/tools/[group]/schemas/`'
    );
    updatedContent = updatedContent.replace(
      /(?:the\s+`\/heal-mcp-server`\s+skill|skills\/mj-mcp-heal\/SKILL\.md|\/mcp:memory-journal-mcp:mcp-heal prompt|`?\.agents\/workflows\/heal-mcp-server\.md`?\s*\(`?\/heal-mcp-server`?\))/g,
      'the `/mcp-audit` anti-hallucination guide (`references/anti-hallucination-healing.md`)'
    );

    updatedContent = stripLegacyUseTestDbCallouts(updatedContent);
    if (updatedContent.includes('**Instructions:**')) {
      const additions = [];
      if (!updatedContent.includes('Pass `use_test_db: true` on every live tool call')) {
        additions.push(
          '- Pass `use_test_db: true` on every live tool call so `mj-production.db` remains untouched.'
        );
      }
      if (!updatedContent.includes('Bind isolated test scope with `workspace_id: "test-ws"` and `project_number: 999`')) {
        additions.push(
          '- Bind isolated test scope with `workspace_id: "test-ws"` and `project_number: 999` on every tool call (never use `workspace_id: \'default\'` or production project numbers).'
        );
      }
      if (!updatedContent.includes('VALIDATION_ERROR')) {
        additions.push(
          '- Expect uncoercible/invalid inputs to return a structured `VALIDATION_ERROR` (`{ success: false, error, code, category, suggestion, recoverable }`) rather than unhandled exceptions.'
        );
      }
      if (additions.length > 0) {
        if (updatedContent.includes('- Pass `use_test_db: true` on every live tool call so `mj-production.db` remains untouched.')) {
          updatedContent = updatedContent.replace(
            '- Pass `use_test_db: true` on every live tool call so `mj-production.db` remains untouched.',
            `- Pass \`use_test_db: true\` on every live tool call so \`mj-production.db\` remains untouched.${eol}${additions.join(eol)}`
          );
        } else {
          updatedContent = updatedContent.replace(
            /\*\*Instructions:\*\*(\r?\n\r?\n)/,
            `**Instructions:**$1${additions.join(eol)}${eol}`
          );
        }
      }
    }
    if (!file.startsWith('test-usability-github-')) {
      updatedContent = updatedContent.replace(/project #5/gi, 'workspace test-ws');
    }
    if (
      file === 'test-usability-github-kanban-part2.md' &&
      !updatedContent.includes('GitHub UI Cleanup Reminder')
    ) {
      updatedContent = updatedContent.replace(
        /\*\*Instructions:\*\*/,
        `> [!IMPORTANT]${eol}> **GitHub UI Cleanup Reminder:** Whenever \`create_github_project\` creates a disposable GitHub test project during fuzzing, record its \`title\`, \`#projectNumber\`, and \`url\`, and explicitly remind the user in your final report to delete the test project(s) in the GitHub UI.${eol}${eol}**Instructions:**`
      );
    }
    updatedContent = updatedContent.replace(
      /- \*\*Workspace & Project Binding\*\*: When testing (?:entry-creation tools|`create_entry`), ensure you query `memory:\/\/agent-context\/\{\+repo\}` or pass `project_number` \/ `workspace_id` explicitly\. Creating entries under `workspace_id: 'default'` is strictly prohibited\./g,
      '- **Workspace & Project Binding**: Pass `workspace_id: "test-ws"` and `project_number: 999` explicitly on every tool call. Creating entries under `workspace_id: \'default\'` or production project numbers is strictly prohibited.'
    );
    if (
      (file === 'test-usability-team-mutations-part1.md' ||
        file === 'test-usability-admin-batch-part1.md' ||
        file === 'test-usability-team-batch-part1.md' ||
        file === 'test-usability-github-issue-cycle.md' ||
        file === 'test-usability-io-part2.md' ||
        file === 'test-usability-team-io-part2.md') &&
      !updatedContent.includes('**Workspace & Project Binding**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Workspace & Project Binding**: Pass \`workspace_id: "test-ws"\` and \`project_number: 999\` explicitly on every tool call. Creating entries under \`workspace_id: 'default'\` or production project numbers is strictly prohibited.${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      (file === 'test-usability-admin-projects-part1.md' ||
        file === 'test-usability-admin-projects-part2.md') &&
      !updatedContent.includes('`audit_profile` and `audit_matchers`')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Audit Profile & Matchers**: Fuzz \`audit_profile\` and \`audit_matchers\` (Big Four fail-closed rejection, own \`__proto__\`/\`constructor\`/\`prototype\` key rejection before Zod v4 \`z.record()\` stripping, \`null\` clearing on \`update_project\`, and \`1..32\` key/prefix bounds).${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      (file === 'test-usability-core-mutations.md' ||
        file === 'test-usability-admin-mutations-part2.md' ||
        file === 'test-usability-admin-batch-part1.md' ||
        file === 'test-usability-admin-batch-part2.md' ||
        file === 'test-usability-team-mutations-part1.md' ||
        file === 'test-usability-team-mutations-part2.md' ||
        file === 'test-usability-team-batch-part1.md' ||
        file === 'test-usability-team-batch-part2.md') &&
      !updatedContent.includes('**Vector Auto-Index (`auto_index`)**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Vector Auto-Index (\`auto_index\`)**: Fuzz optional \`auto_index\` boolean overrides (default \`true\`, non-boolean string/number rejection, and per-item batch \`auto_index\` overrides).${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (file === 'test-usability-git-audit-trust.md') {
      updatedContent = updatedContent.replace(
        'while short aliases (`kind`, `sha`, `commit`, `passes`, `scope`, `repo`, `repo_name`) and lowercase/underscore `audit_kind` normalization are Code Mode-only (`mj.git.*`) and expected to be rejected on direct MCP `.strict()` calls.',
        'plus `scope`, `repo`, `repo_name`, and lowercase/underscore `audit_kind` normalization (which are healed on default direct MCP calls too via `staleness-repo-interceptions.ts` / `audit-trust-schemas.ts`), while short aliases (`kind`, `sha`, `commit`, `passes`) — or all healed aliases when `--no-agent-healing` is active — are expected to be rejected on direct MCP `.strict()` calls.'
      );
    }

    if (
      (file === 'test-usability-search-core-part2.md' ||
        file === 'test-usability-team-search-part1.md') &&
      !updatedContent.includes('**Content Byte Budget (`max_content_bytes`)**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Content Byte Budget (\`max_content_bytes\`)**: Fuzz \`max_content_bytes\` bounds (\`50..150000\`, out-of-range/zero/non-integer rejection, and truncation metadata parity with \`compact: true\`).${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      file === 'test-usability-git-analysis-part1.md' &&
      !updatedContent.includes('**Downstream Impact (`include_downstream_impact` / `impacted_entries`)**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Downstream Impact (\`include_downstream_impact\` / \`impacted_entries\`)**: Fuzz \`include_downstream_impact\` (default \`false\`, non-boolean rejection, and workspace-isolated 1-hop \`impacted_entries\` cap when stale/invalidated anchors are found).${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      file === 'test-usability-git-audit-trust.md' &&
      !updatedContent.includes('**Model Provenance (`model` / `latest_model`)**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Model Provenance (\`model\` / \`latest_model\`)**: Fuzz optional \`model\` provenance on \`record_audit_run\` (length/control-char bounds, \`"<model>"\` and \`"<model> (<effort>)"\` formats) and verify \`by_audit_kind.*.latest_model\` surfaces on \`get_audit_trust\`.${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      file === 'test-usability-codemode.md' &&
      !updatedContent.includes('**No-Agent-Healing & Positional Args**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **No-Agent-Healing & Positional Args**: Fuzz \`--no-agent-healing\` mode (confirming unknown group methods return \`undefined\` and \`🛠️ AUTONOMOUS HEALING:\` banners/aliases are suppressed) and positional arguments (\`POSITIONAL_PARAM_MAP\` single-arg coercion and conflicting positional+options rejection).${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }
    if (
      file === 'test-usability-admin-mutations-part2.md' &&
      !updatedContent.includes('**Cross-Workspace Moves (`target_workspace_id`)**')
    ) {
      updatedContent = updatedContent.replace(
        '- Note any errors, exceptions, or unexpected behavior.',
        `- **Cross-Workspace Moves (\`target_workspace_id\`)**: Fuzz moving an entry across workspaces (passing source \`workspace_id\` + \`project_number\` vs. \`workspace_id: '*'\` + \`target_workspace_id\` omitting \`project_number\`) to verify actionable \`VERSION_CONFLICT\`/\`VALIDATION_ERROR\` guidance.${eol}- Note any errors, exceptions, or unexpected behavior.`
      );
    }

    // [INVARIANT] Must run before applySharedProjectParamFixes, fixHallucinations, and fixFormatting.
    updatedContent = syncUsabilityVerificationBlock(ctx, updatedContent, file, eol);
    updatedContent = applySharedProjectParamFixes(updatedContent);
    updatedContent = fixHallucinations(updatedContent);
    updatedContent = fixFormatting(updatedContent);

    if (writeIfChanged(ctx, filePath, content, updatedContent)) {
      ctx.updated++;
    }
  }
}
