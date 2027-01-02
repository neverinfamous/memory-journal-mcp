/**
 * Additional Code Mode test prompt standardization fixes (part 5).
 * [INTENT] Enforce explicit `workspace_id: "test-ws"` (and `project_number: 999`
 * where applicable) across inner `mj.core.*`, `mj.admin.*`, `mj.relationships.*`,
 * and `mj.search.semanticSearch` calls, outer `mj_execute_code` header hints
 * (`test-cm-relationships.md`), `test-cm-error-matrix-part-4a.md` `teamBackup`
 * isolated-dir note, and the `(e.isPersonal || e.isPersonal)` cleanup.
 */

export function applyCodemodeFixes5(file, fixedContent) {
  if (file === 'test-cm-crud-part-1b.md') {
    fixedContent = fixedContent
      .replace(
        'const full = await mj.core.getEntryById({ entry_id: id })',
        'const full = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      )
      .replace(
        'const noRels = await mj.core.getEntryById({ entry_id: id, include_relationships: false })',
        'const noRels = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id, include_relationships: false })'
      )
      .replace(
        'const verify = await mj.core.getEntryById({ entry_id: id })',
        'const verify = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      )
      .replace(
        'const updated = await mj.admin.updateEntry({\n  entry_id: id,',
        'const updated = await mj.admin.updateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_id: id,'
      )
      .replace(
        'const badAutoIndex = await mj.admin.updateEntry({\n  entry_id: id,',
        'const badAutoIndex = await mj.admin.updateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_id: id,'
      );
  }
  if (file === 'test-cm-crud-part-2a.md') {
    fixedContent = fixedContent
      .replace(
        'const soft = await mj.admin.deleteEntry({ entry_id: id, permanent: false })',
        'const soft = await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, permanent: false })'
      )
      .replace(
        'const perm = await mj.admin.deleteEntry({ entry_id: id, permanent: true })',
        'const perm = await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, permanent: true })'
      );
  }
  if (file === 'test-cm-crud-advanced-part-1a.md') {
    fixedContent = fixedContent
      .replace(
        'const toggled = await mj.admin.updateEntry({ entry_id: id, is_personal: false })',
        'const toggled = await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_personal: false })'
      )
      .replace(
        'const verify1 = await mj.core.getEntryById({ entry_id: id })',
        'const verify1 = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      )
      .replace(
        'const toggledBack = await mj.admin.updateEntry({ entry_id: id, is_personal: true })',
        'const toggledBack = await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_personal: true })'
      )
      .replace(
        'const verify2 = await mj.core.getEntryById({ entry_id: id })',
        'const verify2 = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      )
      .replace(
        "await mj.admin.updateEntry({ entry_id: id, content: 'CM3 history test v2' })",
        'await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, content: \'CM3 history test v2\' })'
      )
      .replace(
        "await mj.admin.updateEntry({ entry_id: id, content: 'CM3 history test v3' })",
        'await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, content: \'CM3 history test v3\' })'
      )
      .replace(
        'const history = await mj.core.getEntryHistory({ entry_id: id })',
        'const history = await mj.core.getEntryHistory({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      );
  }
  if (file === 'test-cm-crud-advanced-part-1b.md') {
    fixedContent = fixedContent
      .replace(
        'await mj.admin.deleteEntry({ entry_id: id, permanent: false })',
        'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, permanent: false })'
      )
      .replace(
        'const restored = await mj.admin.restoreEntry({ entry_id: id })',
        'const restored = await mj.admin.restoreEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id })'
      )
      .replace(
        'const archived = await mj.admin.updateEntry({ entry_id: id, is_archived: true })',
        'const archived = await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: id, is_archived: true })'
      )
      .replace(
        'const update1 = await mj.admin.updateEntry({\n  entry_id: id,',
        'const update1 = await mj.admin.updateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_id: id,'
      )
      .replace(
        'const update2 = await mj.admin.updateEntry({\n  entry_id: id,',
        'const update2 = await mj.admin.updateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_id: id,'
      );
  }
  if (file === 'test-cm-admin-batch.md') {
    fixedContent = fixedContent
      .replace(
        'const bUpdated = await mj.admin.batchUpdateEntries({\n  updates: [',
        'const bUpdated = await mj.admin.batchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  updates: ['
      )
      .replace(
        'const bBadAutoIndex = await mj.admin.batchUpdateEntries({\n  updates: [',
        'const bBadAutoIndex = await mj.admin.batchUpdateEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  updates: ['
      )
      .replace(
        'const bDeleted = await mj.admin.batchDeleteEntries({\n  entry_ids: [id1, id2]',
        'const bDeleted = await mj.admin.batchDeleteEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_ids: [id1, id2]'
      )
      .replace(
        'await mj.admin.batchDelete({\n  entryIds: bAliasCreated.entryIds,',
        'await mj.admin.batchDelete({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entryIds: bAliasCreated.entryIds,'
      )
      .replace(
        'await mj.admin.batchDeleteEntries({\n  entry_ids: [id1, id2],\n  permanent: true',
        'await mj.admin.batchDeleteEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  entry_ids: [id1, id2],\n  permanent: true'
      );
  }
  if (file === 'test-cm-relationships.md') {
    fixedContent = fixedContent
      .replace(
        '// Test code:\nconst r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 4 })',
        '// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):\nconst r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 4 })'
      )
      .replace(
        '// Test code (run after 24.1):',
        '// Test code (run after 24.1; Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):'
      )
      .replace(
        '// Test code:\nconst r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1 })',
        '// Test code (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):\nconst r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 1 })'
      );
  }
  if (file === 'test-cm-search-advanced-part-1.md') {
    fixedContent = fixedContent
      .replace(
        "const basic = await mj.search.semanticSearch({ query: 'improving performance' })",
        'const basic = await mj.search.semanticSearch({ workspace_id: "test-ws", query: \'improving performance\' })'
      )
      .replace(
        'const byId = await mj.search.semanticSearch({ entry_id: related.entries[0].id })',
        'const byId = await mj.search.semanticSearch({ workspace_id: "test-ws", entry_id: related.entries[0].id })'
      )
      .replace(
        "const strict = await mj.search.semanticSearch({\n  query: 'performance',",
        'const strict = await mj.search.semanticSearch({\n  workspace_id: "test-ws",\n  query: \'performance\','
      )
      .replace(
        "const filtered = await mj.search.semanticSearch({\n  query: 'test',",
        'const filtered = await mj.search.semanticSearch({\n  workspace_id: "test-ws",\n  query: \'test\','
      )
      .replace(
        "const noHint = await mj.search.semanticSearch({\n  query: 'xyznonexistent',",
        'const noHint = await mj.search.semanticSearch({\n  workspace_id: "test-ws",\n  query: \'xyznonexistent\','
      )
      .replace(
        '(e.isPersonal || e.isPersonal)',
        'e.isPersonal === true'
      );
  }
  if (file === 'test-cm-search-advanced-part-2a.md') {
    fixedContent = fixedContent
      .replace(
        'await mj.relationships.linkEntries({\n  from_entry_id: e2.entry.id,',
        'await mj.relationships.linkEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  from_entry_id: e2.entry.id,'
      )
      .replace(
        'await mj.relationships.linkEntries({\n  from_entry_id: e2.entry.id,\n  to_entry_id: e3.entry.id,',
        'await mj.relationships.linkEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  from_entry_id: e2.entry.id,\n  to_entry_id: e3.entry.id,'
      )
      .replace(
        'await mj.relationships.linkEntries({\n  from_entry_id: e3.entry.id,',
        'await mj.relationships.linkEntries({\n  workspace_id: "test-ws",\n  project_number: 999,\n  from_entry_id: e3.entry.id,'
      );
  }
  if (file === 'test-cm-hallucination-smoothing-part-1.md') {
    fixedContent = fixedContent
      .replace(
        'const updated = await mj.admin.updateEntry({\n  id: entry.id,',
        'const updated = await mj.admin.updateEntry({\n  workspace_id: "test-ws",\n  project_number: 999,\n  id: entry.id,'
      )
      .replace(
        'await mj.admin.deleteEntry({ entry_id: confEntry.id, permanent: true })',
        'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: confEntry.id, permanent: true })'
      )
      .replace(
        "await mj.admin.updateEntry({ entry_id: entry.id, content: 'History test updated' })",
        'await mj.admin.updateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id, content: \'History test updated\' })'
      )
      .replace(
        'const history = await mj.core.history({ entry_id: entry.id })',
        'const history = await mj.core.history({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id })'
      )
      .replaceAll(
        'await mj.admin.deleteEntry({ entry_id: entry.id, permanent: true })',
        'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: entry.id, permanent: true })'
      );
  }
  if (file === 'test-cm-hallucination-smoothing-part-2.md') {
    fixedContent = fixedContent.replace(
      'await mj.admin.deleteEntry({ entry_id: createResult.id, permanent: true })',
      'await mj.admin.deleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: createResult.id, permanent: true })'
    );
  }
  if (file === 'test-cm-error-matrix-part-4a.md') {
    fixedContent = fixedContent.replace(
      '// Note: `mj.team.teamBackup({})` creates an auto-named `.db` backup if Team DB is configured — delete created test backup files afterward.',
      '// Note: `mj.team.teamBackup({})` creates an auto-named `.db` backup in the isolated test backup directory under `use_test_db: true` — no manual shell deletion needed.'
    );
  }
  return fixedContent;
}
