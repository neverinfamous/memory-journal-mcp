import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { applyArgInterceptions, callTool, getTools } from '../../src/handlers/tools/index.js'
import {
    ExportEntriesSchemaMcp,
    ExportMarkdownSchemaMcp,
    ImportExternalSchemaMcp,
    ImportMarkdownSchemaMcp,
} from '../../src/handlers/tools/io/schemas.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

function readPayload(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {}
}

function parseMcpToolPayload(res: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    if ('structuredContent' in res && isRecord(res.structuredContent)) {
        return res.structuredContent
    }
    if (Array.isArray(res.content) && res.content.length > 0) {
        const first: unknown = res.content[0]
        if (isRecord(first) && typeof first['text'] === 'string') {
            const parsed: unknown = JSON.parse(first['text'])
            return isRecord(parsed) ? parsed : {}
        }
    }
    return {}
}

function assertAllFieldsDescribed(schema: unknown): void {
    const target =
        isRecord(schema) && 'out' in schema && isRecord(schema['out']) ? schema['out'] : schema
    if (!isRecord(target) || !isRecord(target['shape'])) {
        throw new Error('Expected ZodObject or ZodPipe wrapping ZodObject with shape')
    }
    for (const [key, field] of Object.entries(target['shape'])) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on field '${key}'`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
    }
}

describe('IO tools strict validation, truncation, and wire contract coverage', () => {
    let workDir: string
    let exportDir: string
    let db: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        workDir = path.join(process.cwd(), '.test-output', 'unit-io-val', crypto.randomUUID())
        exportDir = path.join(workDir, 'exports')
        fs.mkdirSync(exportDir, { recursive: true })
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        runtime = new ServerRuntime()
        config = {
            defaultWorkspaceId: 'default',
            projectRegistry: {
                'memory-journal-mcp': { path: workDir, project_number: 5 },
            },
            runtime,
            allowedIoRoots: [workDir],
            io: { allowedRoots: [workDir] },
        }
    })

    afterEach(() => {
        db.close()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('enforces .describe() on all IO *SchemaMcp schemas and preserves conflicting directory aliases', () => {
        assertAllFieldsDescribed(ExportEntriesSchemaMcp)
        assertAllFieldsDescribed(ExportMarkdownSchemaMcp)
        assertAllFieldsDescribed(ImportMarkdownSchemaMcp)
        assertAllFieldsDescribed(ImportExternalSchemaMcp)

        const healedExport = applyArgInterceptions('export_markdown', [{ path: exportDir, keep: 3 }])
        expect('args' in healedExport).toBe(true)
        if ('args' in healedExport) {
            expect(healedExport.args[0]).toEqual({ output_dir: exportDir, limit: 3 })
        }

        const conflictingExport = applyArgInterceptions('export_markdown', [
            { output_dir: exportDir, path: path.join(workDir, 'other') },
        ])
        expect('args' in conflictingExport).toBe(true)
        if ('args' in conflictingExport) {
            expect(isRecord(conflictingExport.args[0]) ? conflictingExport.args[0]['path'] : undefined).toBe(
                path.join(workDir, 'other')
            )
        }

        const conflictingImport = applyArgInterceptions('import_markdown', [
            { source_dir: exportDir, dir: path.join(workDir, 'other') },
        ])
        expect('args' in conflictingImport).toBe(true)
        if ('args' in conflictingImport) {
            expect(isRecord(conflictingImport.args[0]) ? conflictingImport.args[0]['dir'] : undefined).toBe(
                path.join(workDir, 'other')
            )
        }
    })

    it('rejects blank workspace_id, whitespace paths, bounds, conflicts, and os.tmpdir() fail-closed', async () => {
        db.createEntry({
            content: 'Seed IO validation entry',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            tags: ['architecture'],
        })

        const exportUndef = readPayload(await callTool('export_entries', undefined, db, undefined, undefined, config))
        expect(exportUndef['format']).toBe('json')

        const invalidCases: Array<[string, Record<string, unknown> | undefined]> = [
            ['export_entries', { workspace_id: '' }],
            ['export_entries', { workspace_id: '   ' }],
            ['export_entries', { project_number: 0 }],
            ['export_entries', { project_number: '01' }],
            ['export_entries', { limit: 0 }],
            ['export_entries', { limit: 5001 }],
            ['export_entries', { limit: 'abc' }],
            ['export_entries', { start_date: '2026-02-30' }],
            ['export_entries', { start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['export_entries', { format: 'xml' }],
            ['export_entries', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
            ['export_entries', { unknown_key_xyz: 123 }],
            ['export_markdown', undefined],
            ['export_markdown', {}],
            ['export_markdown', { output_dir: '   ', workspace_id: 'memory-journal-mcp' }],
            ['export_markdown', { output_dir: exportDir, workspace_id: '' }],
            ['export_markdown', { output_dir: exportDir, workspace_id: '   ' }],
            ['export_markdown', { output_dir: exportDir, workspace_id: '*' }],
            ['export_markdown', { output_dir: exportDir, limit: 501 }],
            ['export_markdown', { output_dir: exportDir, limit: 'abc' }],
            ['export_markdown', { output_dir: exportDir, start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['export_markdown', { output_dir: exportDir, unknown_key_xyz: 123 }],
            ['export_markdown', { output_dir: exportDir, path: path.join(workDir, 'other') }],
            ['import_markdown', undefined],
            ['import_markdown', {}],
            ['import_markdown', { source_dir: '   ' }],
            ['import_markdown', { source_dir: exportDir, workspace_id: '' }],
            ['import_markdown', { source_dir: exportDir, workspace_id: '   ' }],
            ['import_markdown', { source_dir: exportDir, workspace_id: '*' }],
            ['import_markdown', { source_dir: exportDir, limit: 501 }],
            ['import_markdown', { source_dir: exportDir, limit: 'abc' }],
            ['import_markdown', { source_dir: exportDir, unknown_key_xyz: 123 }],
            ['import_markdown', { source_dir: exportDir, path: path.join(workDir, 'other') }],
            ['import_external', undefined],
            ['import_external', {}],
            ['import_external', { source_dir: '   ', source_format: 'notion' }],
            ['import_external', { source_dir: exportDir, source_format: 'invalid' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', default_entry_type: 'bogus' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', workspace_id: '' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', workspace_id: '   ' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', workspace_id: '*' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', limit: 'abc' }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', unknown_key_xyz: 123 }],
            ['import_external', { source_dir: exportDir, source_format: 'notion', path: path.join(workDir, 'other') }],
        ]

        for (const [toolName, args] of invalidCases) {
            const res = readPayload(await callTool(toolName, args, db, undefined, undefined, config))
            expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const tmpExportDir = path.join(os.tmpdir(), `mj-io-refuse-${crypto.randomUUID()}`)
        const tmpConfig: ToolHandlerConfig = {
            ...config,
            allowedIoRoots: [workDir, os.tmpdir()],
            io: { allowedRoots: [workDir, os.tmpdir()] },
        }
        const tmpRefused = readPayload(
            await callTool(
                'export_markdown',
                { output_dir: tmpExportDir, workspace_id: 'memory-journal-mcp' },
                db,
                undefined,
                undefined,
                tmpConfig
            )
        )
        expect(tmpRefused['success']).toBe(false)
        expect(String(tmpRefused['error'])).toMatch(/temporary directory/i)
    })

    it('truncates export_entries payloads exceeding 5MB and surfaces aggregated_errors on import_markdown failures', async () => {
        const chunk = 'X'.repeat(49_500)
        db.executeInTransaction(() => {
            for (let i = 0; i < 110; i++) {
                db.createEntry({
                    content: `${String(i)}:${chunk}`,
                    workspaceId: 'memory-journal-mcp',
                    projectNumber: 5,
                })
            }
        })

        const largeExport = readPayload(
            await callTool(
                'export_entries',
                { workspace_id: 'memory-journal-mcp', format: 'json', limit: 200 },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(largeExport['truncated']).toBe(true)
        expect(typeof largeExport['count']).toBe('number')
        expect(Number(largeExport['count'])).toBeGreaterThan(0)
        expect(Number(largeExport['count'])).toBeLessThan(110)

        const yamlAggDir = path.join(workDir, 'yaml-agg')
        fs.mkdirSync(yamlAggDir, { recursive: true })
        fs.writeFileSync(path.join(yamlAggDir, 'invalid.md'), '---\ntype: "invalid_type"\n---\nBad YAML\n', 'utf-8')
        const aggRes = readPayload(
            await callTool('import_markdown', { source_dir: yamlAggDir, dry_run: false }, db, undefined, undefined, config)
        )
        expect(aggRes['success']).toBe(false)
        expect(aggRes['code']).toBe('AGGREGATE_ERROR')
        const aggErrors = Array.isArray(aggRes['aggregated_errors']) ? aggRes['aggregated_errors'] : []
        expect(aggErrors).toHaveLength(1)
        expect(readPayload(aggErrors[0])['file']).toBe('invalid.md')

        const jsonTypeDir = path.join(workDir, 'json-type-err')
        fs.mkdirSync(jsonTypeDir, { recursive: true })
        fs.writeFileSync(
            path.join(jsonTypeDir, 'invalid-type.md'),
            '---\n{\n  "entry_type": "invalid_type",\n  "workspace_id": "memory-journal-mcp"\n}\n---\nBad type\n',
            'utf-8'
        )
        const jsonTypeRes = readPayload(
            await callTool('import_markdown', { source_dir: jsonTypeDir, dry_run: false }, db, undefined, undefined, config)
        )
        expect(jsonTypeRes['success']).toBe(false)
        expect(jsonTypeRes['code']).toBe('VALIDATION_ERROR')
    })

    it('returns structured VALIDATION_ERROR without -32602 over InMemoryTransport MCP wire', async () => {
        const testBriefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            ...(config.projectRegistry !== undefined
                ? { projectRegistry: config.projectRegistry }
                : {}),
        }
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: testBriefingConfig,
        })
        const tools = getTools(db, null, undefined, undefined, config)
        const server = createServerInstance(
            {
                db,
                vectorManager: new VectorSearchManager(db),
                github: new GitHubIntegration(workDir),
                configManager,
                runtime,
                allowedIoRoots: [workDir],
            },
            { transport: 'stdio', dbPath: path.join(workDir, 'test.db') },
            [],
            [],
            tools,
            new Set(tools.map((t) => t.name)),
            { briefingConfig: testBriefingConfig, runtime }
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'io-validation-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['export_entries', { workspace_id: '   ' }],
                ['export_entries', { limit: 'abc' }],
                ['export_entries', { start_date: 123 }],
                ['export_entries', { unknown_key_xyz: 123 }],
                ['export_markdown', {}],
                ['export_markdown', { output_dir: 123 }],
                ['export_markdown', { output_dir: '   ' }],
                ['export_markdown', { output_dir: exportDir, workspace_id: '   ' }],
                ['export_markdown', { output_dir: exportDir, path: path.join(workDir, 'other') }],
                ['export_markdown', { output_dir: exportDir, unknown_key_xyz: 123 }],
                ['import_markdown', {}],
                ['import_markdown', { source_dir: 123 }],
                ['import_markdown', { source_dir: '   ' }],
                ['import_markdown', { source_dir: exportDir, workspace_id: '   ' }],
                ['import_markdown', { source_dir: exportDir, unknown_key_xyz: 123 }],
                ['import_external', {}],
                ['import_external', { source_dir: 123, source_format: 'notion' }],
                ['import_external', { source_dir: exportDir, source_format: 123 }],
                ['import_external', { source_dir: exportDir, source_format: 'invalid' }],
                ['import_external', { source_dir: exportDir, source_format: 'notion', workspace_id: '   ' }],
                ['import_external', { source_dir: exportDir, source_format: 'notion', unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of wireCases) {
                const payload = parseMcpToolPayload(
                    await client.callTool({ name: toolName, arguments: args })
                )
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })
})
