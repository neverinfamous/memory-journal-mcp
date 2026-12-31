/**
 * Additional Code Mode test prompt standardization fixes split from
 * `codemode-fixes-4.mjs` to stay below the 500-line ceiling.
 * [INTENT] Enforce explicit `workspace_id: "test-ws", project_number: 999`
 * scoping across inner `mj.core.*` / `mj.admin.*` calls inside `test-ws` suites.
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
  return fixedContent;
}
