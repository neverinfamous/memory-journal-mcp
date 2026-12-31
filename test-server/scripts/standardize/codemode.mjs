import fs from 'fs';
import path from 'path';
import {
  testServerDir,
  applySharedProjectParamFixes,
  fixFormatting,
  injectPromptBoilerplate,
  stripLegacyUseTestDbCallouts,
  writeIfChanged,
} from './helpers.mjs';
import { applyCodemodeFixes1 } from './codemode-fixes-1.mjs';
import { applyCodemodeFixes2 } from './codemode-fixes-2.mjs';
import { applyCodemodeFixes3 } from './codemode-fixes-3.mjs';
import { applyCodemodeFixes4 } from './codemode-fixes-4.mjs';
import { applyCodemodeFixes5 } from './codemode-fixes-5.mjs';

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
  'mj.memory.createEntry': 'mj.core.createEntry',
  'mj.memory.getEntryById': 'mj.core.getEntryById',
  'mj.memory.updateEntry': 'mj.admin.updateEntry',
  'mj.memory.deleteEntry': 'mj.admin.deleteEntry',
};

const CODEMODE_HALLUCINATION_RULES = Object.entries(codemodeHallucinationFixes).map(([bad, good]) => [
  new RegExp('\\b' + bad.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + '\\b', 'g'),
  good,
]);

// [INTENT] Suites that intentionally retain invalid method names to test hallucination smoothing/discovery.
const HALLUCINATION_TEST_ALLOWLIST = new Set([
  'test-cm-admin-batch.md',
  'test-cm-api-discovery.md',
  'test-cm-hallucination-smoothing-part-1.md',
  'test-cm-hallucination-smoothing-part-2.md',
  'test-cm-session-summary-healing.md',
]);

export function standardizeCodemodePrompts(ctx) {
  const codemodeDir = path.join(testServerDir, 'codemode');
  const codemodeFiles = fs
    .readdirSync(codemodeDir)
    .filter(f => f.endsWith('.md') && f !== 'README.md' && !f.startsWith('coordinator-workflow'));

  for (const file of codemodeFiles) {
    const filePath = path.join(codemodeDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    let fixedContent = content;

    if (!HALLUCINATION_TEST_ALLOWLIST.has(file)) {
      for (const [pattern, replacement] of CODEMODE_HALLUCINATION_RULES) {
        fixedContent = fixedContent.replace(pattern, replacement);
      }
    }

    fixedContent = fixedContent.replace(/"@\r?\n\r?\n\s*=\s*@"\r?\n/g, '');
    fixedContent = fixedContent.replace(/ext_cursor\) works reliably across FTS, semantic, and date range searches via Code Mode scripts(?: \/ - See part 2 for remaining success criteria)?\./g, 'next_cursor) works reliably across FTS, semantic, and date range searches via Code Mode scripts.');

    fixedContent = fixedContent.replace(/vectorAa*vailable/g, 'vectorAvailable');
    fixedContent = fixedContent.replace(/contextAa*vailable/g, 'contextAvailable');
    fixedContent = fixedContent.replace(/unaa*vailable/g, 'unavailable');
    fixedContent = fixedContent.replace(/aa*vailableStatuses/g, 'availableStatuses');
    fixedContent = fixedContent.replace(/team_r*ebuild_vector_index/g, 'team_rebuild_vector_index');
    fixedContent = fixedContent.replace(/team_a*dd_to_vector_index/g, 'team_add_to_vector_index');

    fixedContent = fixedContent.replace(/repo_name: 'test-codemode-project',/g, "name: 'test-codemode-project',");
    fixedContent = fixedContent.replace(/metadata: \{ framework: 'react' \}/g, "absolute_path: '/tmp/test-codemode-project'");
    fixedContent = fixedContent.replace(/metadata: \{ framework: 'nextjs' \}/g, "new_name: 'test-codemode-project-updated'");
    fixedContent = applySharedProjectParamFixes(fixedContent);
    fixedContent = fixedContent.replace(/All (?:16|18) GitHub tools callable/g, 'All 19 GitHub tools callable');
    if (file === 'test-cm-github-part-1.md') {
      fixedContent = fixedContent
        .replace(/Test all 18 GitHub tools/g, 'Test all 19 GitHub tools')
        .replace(/~18 test cases/g, '~19 test cases')
        .replace(/\(18 tools\)/g, '(19 tools)');
    }

    fixedContent = stripLegacyUseTestDbCallouts(fixedContent);
    if (file === 'test-cm-admin-projects.md') {
      fixedContent = fixedContent.replace(/project_number: pNum/g, 'name: pNum');
    }

    // [INVARIANT] Normalize CRLF to LF strictly around applyCodemodeFixes1..5 so LF regexes match, then restore original EOL.
    const hadCrlf = content.includes('\r\n');
    if (hadCrlf) {
      fixedContent = fixedContent.replace(/\r\n/g, '\n');
    }
    fixedContent = applyCodemodeFixes1(file, fixedContent);
    fixedContent = applyCodemodeFixes2(file, fixedContent);
    fixedContent = applyCodemodeFixes3(file, fixedContent);
    fixedContent = applyCodemodeFixes4(file, fixedContent);
    fixedContent = applyCodemodeFixes5(file, fixedContent);
    if (hadCrlf) {
      fixedContent = fixedContent.replace(/\n/g, '\r\n');
    }

    fixedContent = injectPromptBoilerplate(
      ctx,
      fixedContent,
      filePath,
      '**Use codemode directly for all tests, NOT the terminal or scripts!**\n- Code Mode is included in all tool filtering presets by default.'
    );
    fixedContent = fixFormatting(fixedContent);

    if (writeIfChanged(ctx, filePath, content, fixedContent)) {
      ctx.updated++;
    }
  }
}
