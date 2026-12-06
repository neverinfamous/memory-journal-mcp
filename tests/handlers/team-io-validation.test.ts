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
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { TeamExportEntriesSchemaMcp } from '../../src/handlers/tools/team/schemas.js'
import {
    TeamExportMarkdownSchemaMcp,
    TeamImportExternalSchemaMcp,
    TeamImportMarkdownSchemaMcp,
} from '../../src/handlers/tools/team/io-tools.js'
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

describe('Team IO tools strict validation, truncation, and wire contract coverage', () => {
    let workDir: string
    let exportDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        workDir = path.join(process.cwd(), '.test-output', 'unit-team-io-val', crypto.randomUUID())
        exportDir = path.join(workDir, 'exports')
        fs.mkdirSync(exportDir, { recursive: true })
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        teamDb.applyTeamSchema()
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
        teamDb.close()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('enforces .describe() on all Team IO *SchemaMcp schemas', () => {
        assertAllFieldsDescribed(TeamExportEntriesSchemaMcp)
        assertAllFieldsDescribed(TeamExportMarkdownSchemaMcp)
        assertAllFieldsDescribed(TeamImportMarkdownSchemaMcp)
        assertAllFieldsDescribed(TeamImportExternalSchemaMcp)
    })

    it('rejects blank workspace_id, whitespace dirs, bounds, conflicts, and os.tmpdir() fail-closed', async () => {
        teamDb.createEntry({
            content: 'Seed Team IO validation entry',
            workspaceId: 'test-ws',
            projectNumber: 999,
            tags: ['architecture'],
        })

        const exportScoped = readPayload(
            await callTool(
                'team_export_entries',
                { workspace_id: 'test-ws', project_number: '999', limit: '5' },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(exportScoped['success']).toBe(true)
        expect(exportScoped['format']).toBe('json')
        expect(exportScoped['count']).toBe(1)

        const invalidCases: Array<[string, Record<string, unknown> | undefined]> = [
            ['team_export_entries', undefined],
            ['team_export_entries', {}],
            ['team_export_entries', { workspace_id: 'test-ws' }],
            ['team_export_entries', { workspace_id: '', project_number: 999 }],
            ['team_export_entries', { workspace_id: '   ', project_number: 999 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 0 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: '01' }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, limit: 0 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, limit: 5001 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, start_date: '2026-02-30' }],
            [
                'team_export_entries',
                { workspace_id: 'test-ws', project_number: 999, start_date: '2026-12-31', end_date: '2026-01-01' },
            ],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, format: 'xml' }],
            ['team_export_entries', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 5 }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, tags: [''] }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, tags: ['   '] }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, tags: ['bad\u0001tag'] }],
            ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_export_markdown', undefined],
            ['team_export_markdown', {}],
            ['team_export_markdown', { output_dir: '   ', workspace_id: 'test-ws', project_number: 999 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: '', project_number: 999 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: '   ', project_number: 999 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: '*', project_number: 999 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws' }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 5 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'memory-journal-mcp', project_number: 999 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 0 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 501 }],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
            [
                'team_export_markdown',
                { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, start_date: '2026-12-31', end_date: '2026-01-01' },
            ],
            ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_export_markdown', { output_dir: exportDir, path: path.join(workDir, 'other'), workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_markdown', undefined],
            ['team_import_markdown', {}],
            ['team_import_markdown', { source_dir: '   ', workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: '', project_number: 999 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: '   ', project_number: 999 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: '*', project_number: 999 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws' }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 5 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 0 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 501 }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
            ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_import_markdown', { source_dir: exportDir, path: path.join(workDir, 'other'), workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_external', undefined],
            ['team_import_external', {}],
            ['team_import_external', { source_dir: '   ', source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'invalid', workspace_id: 'test-ws', project_number: 999 }],
            [
                'team_import_external',
                { source_dir: exportDir, source_format: 'obsidian', default_entry_type: 'bogus', workspace_id: 'test-ws', project_number: 999 },
            ],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: '', project_number: 999 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: '   ', project_number: 999 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: '*', project_number: 999 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws' }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 5 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, limit: 0 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, limit: 501 }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
            ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ['team_import_external', { source_dir: exportDir, path: path.join(workDir, 'other'), source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
        ]

        for (const [toolName, args] of invalidCases) {
            const res = readPayload(
                await callTool(toolName, args, db, undefined, undefined, config, undefined, teamDb)
            )
            expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const traversalRes = readPayload(
            await callTool(
                'team_export_markdown',
                { output_dir: '../escape', workspace_id: 'test-ws', project_number: 999 },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(traversalRes['success']).toBe(false)
        expect(traversalRes['code']).toBe('PATH_TRAVERSAL')

        const tmpExportDir = path.join(os.tmpdir(), `mj-team-io-refuse-${crypto.randomUUID()}`)
        const tmpConfig: ToolHandlerConfig = {
            ...config,
            allowedIoRoots: [workDir, os.tmpdir()],
            io: { allowedRoots: [workDir, os.tmpdir()] },
        }
        const tmpRefused = readPayload(
            await callTool(
                'team_export_markdown',
                { output_dir: tmpExportDir, workspace_id: 'test-ws', project_number: 999 },
                db,
                undefined,
                undefined,
                tmpConfig,
                undefined,
                teamDb
            )
        )
        expect(tmpRefused['success']).toBe(false)
        expect(String(tmpRefused['error'])).toMatch(/temporary directory/i)
    })

    it('truncates team_export_entries >5MB, surfaces AGGREGATE_ERROR/VALIDATION_ERROR, and parses Notion/Obsidian/Logseq', async () => {
        const chunk = 'Y'.repeat(49_500)
        teamDb.executeInTransaction(() => {
            for (let i = 0; i < 110; i++) {
                teamDb.createEntry({
                    content: `${String(i)}:${chunk}`,
                    workspaceId: 'test-ws',
                    projectNumber: 999,
                })
            }
        })

        const largeExport = readPayload(
            await callTool(
                'team_export_entries',
                { workspace_id: 'test-ws', project_number: 999, format: 'json', limit: 200 },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(largeExport['success']).toBe(true)
        expect(largeExport['truncated']).toBe(true)
        expect(typeof largeExport['count']).toBe('number')
        expect(Number(largeExport['count'])).toBeGreaterThan(0)
        expect(Number(largeExport['count'])).toBeLessThan(110)

        const yamlAggDir = path.join(workDir, 'yaml-agg')
        fs.mkdirSync(yamlAggDir, { recursive: true })
        fs.writeFileSync(path.join(yamlAggDir, 'invalid.md'), '---\ntype: "invalid_type"\n---\nBad YAML\n', 'utf-8')
        const aggRes = readPayload(
            await callTool(
                'team_import_markdown',
                { source_dir: yamlAggDir, dry_run: false, workspace_id: 'ws-team-io-probe', project_number: 999 },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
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
            '---\n{\n  "entry_type": "invalid_type",\n  "workspace_id": "ws-team-io-probe"\n}\n---\nBad type\n',
            'utf-8'
        )
        const jsonTypeRes = readPayload(
            await callTool(
                'team_import_markdown',
                { source_dir: jsonTypeDir, dry_run: false, workspace_id: 'ws-team-io-probe', project_number: 999 },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(jsonTypeRes['success']).toBe(false)
        expect(jsonTypeRes['code']).toBe('VALIDATION_ERROR')

        const extDir = path.join(workDir, 'ext-kb')
        fs.mkdirSync(extDir, { recursive: true })
        fs.writeFileSync(path.join(extDir, 'note.md'), '# Note\n\nLinked [[Target]] item\n', 'utf-8')
        for (const sourceFormat of ['notion', 'obsidian', 'logseq'] as const) {
            const extRes = readPayload(
                await callTool(
                    'team_import_external',
                    {
                        source_dir: extDir,
                        source_format: sourceFormat,
                        dry_run: true,
                        workspace_id: 'test-ws',
                        project_number: 999,
                    },
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(extRes['success'], sourceFormat).toBe(true)
            expect(extRes['dry_run'], sourceFormat).toBe(true)
            expect(extRes['created'], sourceFormat).toBe(1)
        }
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
        const tools = getTools(db, null, undefined, undefined, config, teamDb)
        const server = createServerInstance(
            {
                db,
                teamDb,
                vectorManager: new VectorSearchManager(db),
                github: new GitHubIntegration(workDir),
                configManager,
                runtime,
                allowedIoRoots: [workDir],
            },
            { transport: 'stdio', dbPath: path.join(workDir, 'personal.db'), teamDbPath: path.join(workDir, 'team.db') },
            [],
            [],
            tools,
            new Set(tools.map((t) => t.name)),
            { briefingConfig: testBriefingConfig, runtime }
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'team-io-validation-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['team_export_entries', {}],
                ['team_export_entries', { workspace_id: '   ', project_number: 999 }],
                ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
                ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, start_date: 123 }],
                ['team_export_entries', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_export_markdown', {}],
                ['team_export_markdown', { output_dir: 123, workspace_id: 'test-ws', project_number: 999 }],
                ['team_export_markdown', { output_dir: '   ', workspace_id: 'test-ws', project_number: 999 }],
                ['team_export_markdown', { output_dir: exportDir, workspace_id: '   ', project_number: 999 }],
                ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_export_markdown', { output_dir: exportDir, tags: [''], workspace_id: 'test-ws', project_number: 999 }],
                ['team_export_markdown', { output_dir: exportDir, tags: ['   '], workspace_id: 'test-ws', project_number: 999 }],
                ['team_export_markdown', { output_dir: exportDir, tags: ['bad\u0001tag'], workspace_id: 'test-ws', project_number: 999 }],
                ['team_export_markdown', { output_dir: 'bad\ndir', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_markdown', {}],
                ['team_import_markdown', { source_dir: 123, workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_markdown', { source_dir: '   ', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_markdown', { source_dir: 'bad\ndir', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_markdown', { source_dir: exportDir, workspace_id: '   ', project_number: 999 }],
                ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_import_external', {}],
                ['team_import_external', { source_dir: 123, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_external', { source_dir: 'bad\ndir', source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_external', { source_dir: exportDir, source_format: 123, workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_external', { source_dir: exportDir, source_format: 'invalid', workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: '   ', project_number: 999 }],
                ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of wireCases) {
                const payload = parseMcpToolPayload(
                    await client.callTool({ name: toolName, arguments: args })
                )
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            // Missing TEAM_DB_PATH must return structured CONFIGURATION_ERROR
            const unconfiguredCalls: Array<[string, Record<string, unknown>]> = [
                ['team_export_markdown', { output_dir: exportDir, workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_markdown', { source_dir: exportDir, workspace_id: 'test-ws', project_number: 999 }],
                ['team_import_external', { source_dir: exportDir, source_format: 'obsidian', workspace_id: 'test-ws', project_number: 999 }],
            ]
            for (const [toolName, args] of unconfiguredCalls) {
                const unconfigured = readPayload(
                    await callTool(toolName, args, db, undefined, undefined, config, undefined, undefined)
                )
                expect(unconfigured['success'], `${toolName} unconfigured`).toBe(false)
                expect(unconfigured['code'], `${toolName} unconfigured`).toBe('CONFIGURATION_ERROR')
                expect(unconfigured['category'], `${toolName} unconfigured`).toBe('configuration')
                expect(unconfigured['recoverable'], `${toolName} unconfigured`).toBe(true)
                expect(typeof unconfigured['suggestion']).toBe('string')
            }
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })
})
