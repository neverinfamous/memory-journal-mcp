/**
 * Payload Contract Tests: IO
 *
 * Validates response shapes for IO tools:
 * export_entries, export_markdown, import_markdown
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { createClient, callToolAndParse, expectSuccess } from './helpers.js'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

test.describe.configure({ mode: 'serial' })

test.describe('Payload Contracts: IO', () => {
    let client: Client
    const testExportDir = resolve('.test-output/e2e/test-exports')
    const testAggDir = resolve('.test-output/e2e/test-exports-agg')

    test.beforeAll(async () => {
        client = await createClient()
        // Ensure a predictable state before we begin testing IO directories
        try {
            await rm(testExportDir, { recursive: true, force: true })
            await rm(testAggDir, { recursive: true, force: true })
        } catch {}
    })

    test.afterAll(async () => {
        await client.close()
        try {
            await rm(testExportDir, { recursive: true, force: true })
            await rm(testAggDir, { recursive: true, force: true })
        } catch {}
    })

    test('export_entries (json) returns { format, entries, count }', async () => {
        const payload = await callToolAndParse(client, 'export_entries', {
            project_number: 1,
            format: 'json',
            limit: 5,
        })
        expectSuccess(payload)
        expect(payload.format).toBe('json')
        expect(Array.isArray(payload.entries)).toBe(true)
        expect(typeof payload.count).toBe('number')
        expect(payload.count).toBe((payload.entries as unknown[]).length)
    })

    test('export_entries (markdown) returns { format, content }', async () => {
        const payload = await callToolAndParse(client, 'export_entries', {
            project_number: 1,
            format: 'markdown',
            limit: 5,
        })
        expectSuccess(payload)
        expect(payload.format).toBe('markdown')
        expect(typeof payload.content).toBe('string')
    })

    test('export_markdown returns success payload and outputs files', async () => {
        // First ensure we have an entry to export
        const createPayload = await callToolAndParse(client, 'create_entry', { workspace_id: 'default', 
            project_number: 1,
            content: 'Test IO Export',
        })
        expectSuccess(createPayload)

        const payload = await callToolAndParse(client, 'export_markdown', {
            project_number: 1,
            output_dir: testExportDir,
            limit: 3,
        })
        expectSuccess(payload)
        expect(payload.output_dir).toBe(resolve(testExportDir))
        expect(typeof payload.exported_count).toBe('number')
        expect(payload.exported_count).toBeGreaterThan(0)
        expect(Array.isArray(payload.files)).toBe(true)
    })

    test('import_markdown reads directory and validates payload', async () => {
        // Run import on the directory we just exported to (round-trip)
        const payload = await callToolAndParse(client, 'import_markdown', {
            source_dir: testExportDir,
            dry_run: true, // Test the read without breaking database counts
        })

        expectSuccess(payload)
        expect(payload.dry_run).toBe(true)
        expect(typeof payload.created).toBe('number')
        expect(typeof payload.updated).toBe('number')
        expect(payload.updated).toBeGreaterThan(0) // since we just exported DB items
        expect(Array.isArray(payload.errors)).toBe(true)
    })

    test('import_external dry-runs notion, obsidian, and logseq formats', async () => {
        for (const sourceFormat of ['notion', 'obsidian', 'logseq'] as const) {
            const payload = await callToolAndParse(client, 'import_external', {
                source_dir: testExportDir,
                source_format: sourceFormat,
                dry_run: true,
            })
            expectSuccess(payload)
            expect(payload.dry_run).toBe(true)
            expect(typeof payload.created).toBe('number')
            expect(payload.created).toBeGreaterThan(0)
        }
    })

    test('import_markdown aggregates parse failures into AGGREGATE_ERROR with aggregated_errors', async () => {
        await mkdir(testAggDir, { recursive: true })
        try {
            await writeFile(
                `${testAggDir}/invalid.md`,
                '---\ntype: "invalid_type"\n---\nInvalid frontmatter payload\n',
                'utf-8'
            )
            const payload = await callToolAndParse(client, 'import_markdown', {
                source_dir: testAggDir,
                dry_run: false,
            })
            expect(payload.success).toBe(false)
            expect(payload.code).toBe('AGGREGATE_ERROR')
            expect(Array.isArray(payload.aggregated_errors)).toBe(true)
            expect((payload.aggregated_errors as unknown[]).length).toBe(1)
        } finally {
            await rm(testAggDir, { recursive: true, force: true })
        }
    })

    test('IO tools reject blank workspace_id, conflicting aliases, and unknown keys with VALIDATION_ERROR', async () => {
        const cases: Array<[string, Record<string, unknown>]> = [
            ['export_entries', { workspace_id: '   ' }],
            ['export_entries', { unknown_key_xyz: 123 }],
            ['export_markdown', { output_dir: './.test-output/e2e/test-exports' }],
            ['export_markdown', { output_dir: testExportDir, workspace_id: '   ' }],
            ['export_markdown', { output_dir: testExportDir, path: './.test-output/e2e/other' }],
            ['export_markdown', { output_dir: testExportDir, unknown_key_xyz: 123 }],
            ['import_markdown', { source_dir: testExportDir, workspace_id: '   ' }],
            ['import_markdown', { source_dir: testExportDir, unknown_key_xyz: 123 }],
            ['import_external', { source_dir: testExportDir, source_format: 'notion', workspace_id: '   ' }],
            ['import_external', { source_dir: testExportDir, source_format: 'invalid' }],
            ['import_external', { source_dir: testExportDir, source_format: 'notion', unknown_key_xyz: 123 }],
        ]
        for (const [toolName, args] of cases) {
            const payload = await callToolAndParse(client, toolName, args)
            expect(payload.success, `${toolName} ${JSON.stringify(args)}`).toBe(false)
            expect(payload.code, `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }
    })
})
