export function applyCodemodeFixes4(file, fixedContent) {
  if (file === 'test-cm-team-crud-part-2.md') {
    fixedContent = fixedContent.replace(
      /^- `team_search\(workspace_id: "test-ws"\)` filters by text, tags, and combined(?: \(including `max_content_bytes`\))?$/m,
      '- `team_search(workspace_id: "test-ws")` filters by text, tags, and combined (including `max_content_bytes`)'
    );
    fixedContent = fixedContent.replace(
      /^- `cross_team_search` successfully aggregates entries across databases(?: \(supporting `max_content_bytes`\))?$/m,
      '- `cross_team_search` successfully aggregates entries across databases (supporting `max_content_bytes`)'
    );
    fixedContent = fixedContent.replace(
      /const ok = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 120 \}\); const low = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 10 \}\); const high = await mj\.team\.teamSearch\(\{ workspace_id: "test-ws", max_content_bytes: 150001 \}\);/,
      'const ok = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 120 }); const low = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 10 }); const high = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 150001 });'
    );
    fixedContent = fixedContent.replace(
      /await mj\.team\.teamSearchByDateRange\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
      'await mj.team.teamSearchByDateRange({\n  workspace_id: "test-ws",\n  project_number: 999,'
    );
    fixedContent = fixedContent.replace(
      'mj.team.teamMergeTags({ source_tag: "x", target_tag: "x", workspace_id: "test-ws" })',
      'mj.team.teamMergeTags({ source_tag: "x", target_tag: "x", workspace_id: "test-ws", project_number: 999 })'
    );
    fixedContent = fixedContent.replace(
      'mj.team.teamGetEntryById({ workspace_id: "test-ws", entry_id: 999999 })',
      'mj.team.teamGetEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: 999999 })'
    );
    fixedContent = fixedContent.replace(
      'mj.team.teamUpdateEntry({ workspace_id: "test-ws", entry_id: 999999, content: "x" })',
      'mj.team.teamUpdateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: 999999, content: "x" })'
    );
    fixedContent = fixedContent.replace(
      'mj.team.teamDeleteEntry({ workspace_id: "test-ws", entry_id: 999999 })',
      'mj.team.teamDeleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: 999999 })'
    );
    fixedContent = fixedContent.replace(
      'mj.team.teamSearchByDateRange({ workspace_id: "test-ws", start_date: "Jan 1", end_date: "Jan 31" })',
      'mj.team.teamSearchByDateRange({ workspace_id: "test-ws", project_number: 999, start_date: "Jan 1", end_date: "Jan 31" })'
    );
  }
  if (file === 'test-cm-team-crud-part-1.md') {
    fixedContent = fixedContent
      .replace(
        /await mj\.team\.teamCreateEntry\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamCreateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /await mj\.team\.teamSearch\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamSearch({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /await mj\.team\.teamSearch\(\{ workspace_id: "test-ws" \}\)/,
        'await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999 })'
      )
      .replace(
        'const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", limit: 5 })',
        'const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 5 })'
      )
      .replace(
        'const tags = await mj.team.teamListTags({ workspace_id: "test-ws" })',
        'const tags = await mj.team.teamListTags({ workspace_id: "test-ws", project_number: 999 })'
      )
      .replace(
        "const crossTeam = await mj.search.crossTeamSearch({ query: 'CM4 team' })",
        "const crossTeam = await mj.search.crossTeamSearch({ workspace_id: \"test-ws\", project_number: 999, query: 'CM4 team', max_content_bytes: 200 })\nconst crossTeamLow = await mj.search.crossTeamSearch({ workspace_id: \"test-ws\", project_number: 999, query: 'CM4 team', max_content_bytes: 10 })\nconst crossTeamHigh = await mj.search.crossTeamSearch({ workspace_id: \"test-ws\", project_number: 999, query: 'CM4 team', max_content_bytes: 150001 })"
      )
      .replace(
        /await mj\.search\.crossTeamSearch\(\{ (?!workspace_id:)/g,
        'await mj.search.crossTeamSearch({ workspace_id: "test-ws", project_number: 999, '
      )
      .replace(
        /await mj\.team\.teamGetEntryById\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamGetEntryById({\n  workspace_id: "test-ws",\n  project_number: 999,'
      );
    if (!fixedContent.includes('crossTeamLowRejected')) {
      fixedContent = fixedContent
        .replace(
          '  crossTeamCount: crossTeam.entries?.length ?? 0,',
          "  crossTeamCount: crossTeam.entries?.length ?? 0,\n  crossTeamLowRejected: crossTeamLow.code === 'VALIDATION_ERROR',\n  crossTeamHighRejected: crossTeamHigh.code === 'VALIDATION_ERROR',"
        )
        .replace(
          '| `crossTeamCount`         | ≥ 1                               |',
          '| `crossTeamCount`         | ≥ 1                               |\n| `crossTeamLowRejected`   | `true`                            |\n| `crossTeamHighRejected`  | `true`                            |'
        );
    }
  }
  if (file === 'test-cm-team-batch.md') {
    fixedContent = fixedContent
      .replace(
        /const bCreated = await mj\.team\.teamBatchCreateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bCreated = await mj.team.teamBatchCreateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bUpdated = await mj\.team\.teamBatchUpdateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bUpdated = await mj.team.teamBatchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bBadAutoIndex = await mj\.team\.teamBatchUpdateEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bBadAutoIndex = await mj.team.teamBatchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bDeleted = await mj\.team\.teamBatchDeleteEntries\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bDeleted = await mj.team.teamBatchDeleteEntries({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasCreated = await mj\.team\.batchCreate\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasCreated = await mj.team.batchCreate({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasUpdated = await mj\.team\.batchUpdate\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasUpdated = await mj.team.batchUpdate({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const bAliasDeleted = await mj\.team\.batchDelete\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const bAliasDeleted = await mj.team.batchDelete({\n  workspace_id: "test-ws",\n  project_number: 999,'
      );
  }
  if (file === 'test-cm-admin-batch.md') {
    fixedContent = fixedContent
      .replace(
        / {4}\{ workspace_id: "test-ws", content: 'CM4 batch entry 1' \},\r?\n {4}\{ workspace_id: "test-ws", content: 'CM4 batch entry 2' \}/,
        "    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 batch entry 1' },\n    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 batch entry 2' }"
      )
      .replace(
        / {4}\{ workspace_id: "test-ws", content: 'CM4 alias entry 1' \}/,
        "    { workspace_id: \"test-ws\", project_number: 999, content: 'CM4 alias entry 1' }"
      );
  }
  if (file === 'test-cm-session-summary-healing.md') {
    fixedContent = fixedContent
      .replace(
        /Test that when an agent uses the `mj\.team\.(?:teamCreateEntry|createEntry)` alias \(instead of `teamCreateEntry`\), it works\./,
        'Test that when an agent uses the `mj.team.createEntry` alias (instead of `teamCreateEntry`), it works.'
      )
      .replace(
        /\/\/ Test 2: mj\.team\.(?:teamCreateEntry|createEntry) with NO headers\r?\nconst entry2 = await mj\.team\.(?:teamCreateEntry|createEntry)\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        '// Test 2: mj.team.createEntry with NO headers\nconst entry2 = await mj.team.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /const entry1 = await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/,
        'const entry1 = await mj.core.createEntry({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /- The `mj\.team\.(?:teamCreateEntry|createEntry)` alias resolves correctly to `teamCreateEntry`\./,
        '- The `mj.team.createEntry` alias resolves correctly to `teamCreateEntry`.'
      )
      .replace(
        /const updateRes = await mj\.team\.teamUpdateEntry\(\{\n {2}entry_id: entry2\.id \?\? entry2\.entry\?\.id,\n {2}workspace_id: "test-ws",(?!\n {2}project_number:)/,
        'const updateRes = await mj.team.teamUpdateEntry({\n  entry_id: entry2.id ?? entry2.entry?.id,\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        'await mj.admin.deleteEntry({ entry_id: entry1.id ?? entry1.entry?.id, permanent: true });',
        'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry1.id ?? entry1.entry?.id, permanent: true });'
      )
      .replace(
        'await mj.team.teamDeleteEntry({ workspace_id: "test-ws", entry_id: entry2.id ?? entry2.entry?.id, expected_version: updateRes.entry?.version ?? 2 });',
        'await mj.team.teamDeleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry2.id ?? entry2.entry?.id, expected_version: updateRes.entry?.version ?? 2 });'
      );
  }
  if (file === 'test-cm-search-advanced-part-1.md') {
    fixedContent = fixedContent
      .replace(
        /await mj\.admin\.batchCreateEntries\(\{ entries: \[\{ content: "test", workspace_id: "test-ws"(?:, project_number: 999)? \}\], auto_index: false \}\); return await mj\.admin\.rebuildVectorIndex\(\{\}\);/,
        'const c = await mj.admin.batchCreateEntries({ entries: [{ content: "test", workspace_id: "test-ws", project_number: 999 }], auto_index: false }); const res = await mj.admin.rebuildVectorIndex({ workspace_id: "test-ws", project_number: 999 }); if (c.entries?.[0]?.id) await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: c.entries[0].id, permanent: true }); return res;'
      )
      .replace(
        'return await mj.admin.addToVectorIndex({ entry_id: r.entries[0].id });',
        'return await mj.admin.addToVectorIndex({ workspace_id: "test-ws", project_number: 999, entry_id: r.entries[0].id });'
      )
      .replace(
        /## Success Criteria\r?\n\r?\n> \*\*Important:\*\* Copy these success criteria into your internal task artifact and track your progress there\. Do not check off items in this file\.\r?\n*$/,
        [
          '## Success Criteria',
          '',
          '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
          '',
          '- `mj.search.semanticSearch` returns ranked semantic hits with `similarity_threshold` and `limit` support.',
          '- `mj.analytics.getStatistics` and `mj.analytics.getCrossProjectInsights` compute accurate aggregates without errors.',
          '- `mj.admin.rebuildVectorIndex` and `mj.admin.addToVectorIndex` index entries cleanly and return structured `{ success: false }` errors for missing IDs.',
          '',
        ].join('\n')
      )
      .replace(
        /- `mj\.search\.semanticSearch` returns ranked semantic hits with `similarity_threshold`, `limit`, and `max_content_bytes` support\./,
        '- `mj.search.semanticSearch` returns ranked semantic hits with `similarity_threshold` and `limit` support.'
      )
      .replace(
        /- `mj\.analytics\.getStatistics`, `mj\.analytics\.getCrossProjectInsights`, and `mj\.analytics\.analyzeEntryDensity` compute accurate aggregates without errors\./,
        '- `mj.analytics.getStatistics` and `mj.analytics.getCrossProjectInsights` compute accurate aggregates without errors.'
      );
  }
  if (file === 'test-cm-search-advanced-part-2b.md') {
    fixedContent = fixedContent
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: 'CM3 search archiving pagination test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 search archiving pagination test' })"
      )
      .replace(
        'await mj.admin.updateEntry({ entry_id: id, is_archived: true })',
        'await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_archived: true })'
      )
      .replace(
        'await mj.admin.deleteEntry({ entry_id: id, permanent: true })',
        'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, permanent: true })'
      );
  }
  if (file === 'test-cm-team-admin-core.md') {
    fixedContent = fixedContent
      .replace(
        /await mj\.team\.teamGetEntryById\(\{\r?\n {2}workspace_id: "test-ws",(?!\r?\n {2}project_number:)/g,
        'await mj.team.teamGetEntryById({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        /await mj\.team\.(teamUpdateEntry|teamDeleteEntry|teamRestoreEntry)\(\{\n {2}workspace_id: "test-ws",(?!\n {2}project_number:)/g,
        'await mj.team.$1({\n  workspace_id: "test-ws",\n  project_number: 999,'
      )
      .replace(
        "update2.error?.includes('VERSION_CONFLICT')",
        "(update2.code === 'VERSION_CONFLICT' || update2.error?.includes('Version conflict'))"
      );
  }
  if (file === 'test-cm-crud-part-1b.md') {
    fixedContent = fixedContent
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 update test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 update test' })"
      )
      .replace(
        '- `create_entry` rejects invalid `type` and `significance_type` with structured errors',
        '- `create_entry` auto-heals invalid `entry_type` and `significance_type` under default `agentHealing` (and rejects with `VALIDATION_ERROR` under `--no-agent-healing`)'
      );
  }
  if (file === 'test-cm-crud-part-2a.md') {
    fixedContent = fixedContent.replace(
      /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 delete test' \}\)/,
      "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 delete test' })"
    );
  }
  if (file === 'test-cm-crud-part-2b.md') {
    fixedContent = fixedContent
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "CM3 owner test", project_owner: "neverinfamous" \}\)/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 owner test", project_owner: "neverinfamous" })'
      )
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "CM3 explicit context",/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 explicit context",'
      )
      .replace(
        '- `create_entry` rejects invalid `type` and `significance_type` with structured errors',
        '- `create_entry` auto-heals invalid `entry_type` and `significance_type` under default `agentHealing` (and rejects with `VALIDATION_ERROR` under `--no-agent-healing`)'
      );
  }
  if (file === 'test-cm-crud-advanced-part-1b.md') {
    fixedContent = fixedContent
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 recovery test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 recovery test' })"
      )
      .replace(
        /const created = await mj\.core\.createEntry\(\{ workspace_id: "test-ws", {1,2}content: 'CM3 locking test' \}\)/,
        "const created = await mj.core.createEntry({ workspace_id: \"test-ws\", project_number: 999, content: 'CM3 locking test' })"
      )
      .replace(
        "update2.error?.includes('VERSION_CONFLICT')",
        "(update2.code === 'VERSION_CONFLICT' || update2.error?.includes('Version conflict'))"
      )
      .replace(
        '- `create_entry` rejects invalid `type` and `significance_type` with structured errors',
        '- `create_entry` auto-heals invalid `entry_type` and `significance_type` under default `agentHealing` (and rejects with `VALIDATION_ERROR` under `--no-agent-healing`)'
      );
  }
  if (file === 'test-cm-crud-advanced-part-2.md') {
    fixedContent = fixedContent.replace(
      '- `create_entry` rejects invalid `type` and `significance_type` with structured errors',
      '- `create_entry` auto-heals invalid `entry_type` and `significance_type` under default `agentHealing` (and rejects with `VALIDATION_ERROR` under `--no-agent-healing`)'
    );
  }
  if (file === 'test-cm-workflows.md') {
    fixedContent = fixedContent
      .replace(
        /mj\.core\.createEntry\(\{ workspace_id: "test-ws", content: "Code Mode round-trip test"\}\)/,
        'mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "Code Mode round-trip test"})'
      )
      .replace(
        'const fetched = await mj.core.getEntryById({entry_id: created.entry.id});',
        'const fetched = await mj.core.getEntryById({workspace_id: "test-ws", project_number: 999, entry_id: created.entry.id});'
      )
      .replace(
        /mj\.core\.createEntry\(\{workspace_id: "test-ws", content: "CodeMode search marker XYZ789"/,
        'mj.core.createEntry({workspace_id: "test-ws", project_number: 999, content: "CodeMode search marker XYZ789"'
      );
  }
  if (file === 'test-cm-config-reload.md') {
    fixedContent = fixedContent
      .replace(
        /graph pivots \(`↔N` entry degrees, `→#id` commit refs, `Unlinked`, `Active threads`,(?: `Decision conflicts`,)? `Stale anchors`\)/,
        'graph pivots (`↔N` entry degrees, `→#id` commit refs, `Unlinked`, `Active threads`, `Decision conflicts`, `Stale anchors`)'
      )
      .replace(
        /toolFilter\.filterString === "core,search"` \(`enabledCount: (?:17|18)`\)/,
        'toolFilter.filterString === "core,search"` (`enabledCount: 18`)'
      );
  }
  if (file === 'test-cm-admin-core.md') {
    fixedContent = fixedContent
      .replace(
        /^- `markAnchorsStale` successfully marks anchors as stale[^\n]*$/m,
        '- `markAnchorsStale` successfully marks anchors as stale/invalidated (returning 1-hop `impacted_entries` on `invalidated` transitions) or safely ignores missing entries'
      )
      .replace(
        /const markStale = await mj\.core\.markAnchorsStale\(\{\r?\n {2}updates: \[\{ id: 1, status: "stale" \}\]\r?\n\}\)/,
        'const markStale = await mj.core.markAnchorsStale({\n  updates: [\n    { id: 1, status: "stale" },\n    { id: 2, status: "invalidated" }\n  ]\n})\n// Assert markStale.impacted_entries array on invalidated transitions'
      )
      .replace(
        /await mj\.core\.createEntry\(\{\r?\n {2}workspace_id: "test-ws",\r?\n {2}content: 'CM4 merge test entry',/,
        "await mj.core.createEntry({\n  workspace_id: \"test-ws\",\n  project_number: 999,\n  content: 'CM4 merge test entry',"
      )
      .replace(
        'const tags = await mj.core.listTags({})',
        'const tags = await mj.core.listTags({ workspace_id: "test-ws", project_number: 999 })'
      )
      .replace(
        'const afterMerge = await mj.core.listTags({})',
        'const afterMerge = await mj.core.listTags({ workspace_id: "test-ws", project_number: 999 })'
      )
      .replace(
        /mj\.admin\.mergeTags\(\{\r?\n( {2})(?!workspace_id:)(?=source_tag:)/g,
        'mj.admin.mergeTags({\n$1workspace_id: "test-ws",\n$1project_number: 999,\n$1'
      );
  }
  if (file === 'test-cm-search-part-1.md') {
    fixedContent = fixedContent.replace(
      /> await mj\.core\.createEntry\(\{\r?\n> {3}workspace_id: "test-ws",(?!\r?\n> {3}project_number:)/,
      '> await mj.core.createEntry({\n>   workspace_id: "test-ws",\n>   project_number: 999,'
    );
  }
  if (file === 'test-cm-team-analytics-relationships.md') {
    fixedContent = fixedContent.replace(
      'const r = await mj.team.teamGetRecent({ workspace_id: "test-ws", limit: 2 })',
      'const r = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 2 })'
    );
    if (!fixedContent.includes('const vizWild =')) {
      fixedContent = fixedContent
        .replace(
          [
            'const vizTag = await mj.team.teamVisualizeRelationships({',
            '  workspace_id: "test-ws",',
            '  project_number: 999,',
            "  tag: 'codemode4-team-test',",
            '})',
          ].join('\n'),
          [
            'const vizTag = await mj.team.teamVisualizeRelationships({',
            '  workspace_id: "test-ws",',
            '  project_number: 999,',
            "  tag: 'codemode4-team-test',",
            '})',
            'const vizWild = await mj.team.teamVisualizeRelationships({',
            '  workspace_id: "*",',
            '  project_number: 999,',
            '  entry_id: a,',
            '})',
            'const vizWildMissingProj = await mj.team.teamVisualizeRelationships({',
            '  workspace_id: "*",',
            '})',
          ].join('\n')
        )
        .replace(
          '  tagVizHasMermaid: typeof vizTag.mermaid === \'string\',',
          [
            "  tagVizHasMermaid: typeof vizTag.mermaid === 'string',",
            '  wildSuccess: vizWild.success,',
            '  wildMissingProjErr: vizWildMissingProj.code,',
          ].join('\n')
        );
    }
  }
  if (file === 'test-cm-team-vector-errors-part-1.md') {
    fixedContent = fixedContent
      .replace(
        'const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", limit: 1 })',
        'const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 1 })'
      )
      .replace(
        /mj\.team\.teamSemanticSearch\(\{\r?\n( +)workspace_id: "test-ws",(?!\r?\n +project_number:)/g,
        'mj.team.teamSemanticSearch({\n$1workspace_id: "test-ws",\n$1project_number: 999,'
      )
      .replace(
        /mj\.team\.teamAddToVectorIndex\(\{\n( +)workspace_id: "test-ws",(?!\n +project_number:)/g,
        'mj.team.teamAddToVectorIndex({\n$1workspace_id: "test-ws",\n$1project_number: 999,'
      )
      .replace(
        /## Success Criteria\r?\n\r?\n- Cross-team search works\r?\n- Team analytics works/,
        '## Success Criteria\n\n- Team vector index rebuild, stats, add, and semantic search work (`team_rebuild_vector_index`, `team_get_vector_index_stats`, `team_add_to_vector_index`, `team_semantic_search`)\n- Cross-project insights work (`team_get_cross_project_insights`)'
      );
  }
  if (file === 'test-cm-io.md') {
    fixedContent = fixedContent.replace(
      'inside Code Mode namespace `mj.io.*`), Phase 26',
      'inside Code Mode namespace `mj.io.*` via `mj_execute_code`), Phase 26'
    );
  }
  return fixedContent;
}
