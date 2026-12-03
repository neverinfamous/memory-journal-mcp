export const IO_HELP = `# IO Operations
- **Exporting**: Supports exporting entries to JSON or Markdown (\`export_entries\`, read-only, accepts \`workspace_id: "*"\`) or writing individual \`.md\` files on disk (\`export_markdown\`, rejects \`workspace_id: "*"\` and OS temp directories \`os.tmpdir()\`). Native \`.md\` exports wrap **JSON frontmatter** (\`mj_id\`, \`entry_type\`, \`tags\`, \`relationships\`, \`workspace_id\`, etc.) inside \`---\` delimiters for lossless round-tripping.
- **Importing**: \`import_markdown\` re-imports native JSON-frontmattered \`.md\` files (rejecting YAML frontmatter and conflicting scope/alias keys) and upserts existing entries by \`mj_id\`. \`import_external\` imports external Markdown vaults (\`source_format: "notion" | "obsidian" | "logseq"\`) with standard YAML frontmatter. Both support \`dry_run: true\` and reject \`workspace_id: "*"\` or blank \`workspace_id\`.
- **Filesystem Sandbox (\`ALLOWED_IO_ROOTS\`)**: File-based tools (\`export_markdown\`, \`import_markdown\`, \`import_external\`) require paths inside directories permitted by \`--allowed-io-roots\` (\`ALLOWED_IO_ROOTS\`).

## Available Tools

- **Export**: \`export_entries\`, \`export_markdown\`
- **Import**: \`import_markdown\`, \`import_external\`
`;
