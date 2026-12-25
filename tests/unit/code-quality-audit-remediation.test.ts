/**
 * [INTENT] Shift-Left invariant (DP1) and targeted regression tests (DP2) for the
 * full fresh adversarial code-quality audit remediation.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { getTools } from '../../src/handlers/tools/index.js'
import { relaxInputSchemaForMcp } from '../../src/server/mcp-server/tool-registration/schema-relaxation.js'
import { GetRecentEntriesSchemaMcp } from '../../src/handlers/tools/core/read-schemas.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { getTeamVectorTools } from '../../src/handlers/tools/team/vector-tools.js'
import { parseCommitReferences } from '../../src/github/commit-references/parser.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { applyGenericInterceptions } from '../../src/codemode/normalizers/generic-interceptions.js'
import { synthesizeEntryMutationFields } from '../../src/codemode/normalizers/entry-mutation-synthesis.js'
import { buildSandboxUserContext } from '../../src/handlers/tools/codemode/sandbox-user-context.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { logger } from '../../src/utils/logger.js'
import type { ToolContext } from '../../src/types/index.js'

function unwrapTopLevelZodObject(schema: unknown): z.ZodObject | undefined {
    let current: unknown = schema
    for (let i = 0; i < 6; i++) {
        if (current instanceof z.ZodObject) return current
        if (current instanceof z.ZodPipe) {
            current = current.def.out
            continue
        }
        return undefined
    }
    return undefined
}

describe('DP1: ToolDefinition.inputSchema catchall invariant', () => {
    it('no registered MCP tool uses default strip-mode outer z.object(...)', () => {
        const db = {}
        const ctx: ToolContext = {
            db,
            config: { codemodeEnabled: true, teamEnabled: true },
        } as unknown as ToolContext
        const tools = getTools(ctx)
        expect(tools.length).toBeGreaterThan(0)

        const offenders: string[] = []
        for (const tool of tools) {
            const relaxed = relaxInputSchemaForMcp(tool.inputSchema)
            const obj = unwrapTopLevelZodObject(relaxed)
            if (obj === undefined) continue
            // Zod v4: strip mode has catchall === undefined; .strict() uses ZodNever; .loose() uses ZodUnknown/ZodAny
            if (obj.def.catchall === undefined) {
                offenders.push(tool.name)
            }
        }
        expect(offenders).toEqual([])

        // M8 defense-in-depth: direct *SchemaMcp.parse() preserves conflicting alias keys.
        const parsed = GetRecentEntriesSchemaMcp.parse({
            include_archived: false,
            is_archived: true,
        }) as Record<string, unknown>
        expect(parsed['is_archived']).toBe(true)
    })
})

describe('DP2: Code-quality audit regression tests', () => {
    const tempDirs: string[] = []

    afterEach(() => {
        vi.restoreAllMocks()
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('H1: buildSandboxUserContext separates unredacted rawProjectRegistry from egress-sanitized projectRegistry', () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-h1-${randomUUID()}`)
        fs.mkdirSync(tmpRoot, { recursive: true })
        tempDirs.push(tmpRoot)
        const repoPath = path.join(tmpRoot, 'app')
        fs.mkdirSync(repoPath, { recursive: true })

        const sessionContext = {
            db: {},
            config: {
                runtime: { networkTransport: true },
                allowedIoRoots: [tmpRoot],
                projectRegistry: {
                    app: { path: repoPath, project_number: 5 },
                },
            },
        } as unknown as ToolContext

        const built = buildSandboxUserContext(
            { code: 'return 1' },
            sessionContext,
            undefined,
            undefined,
            undefined
        )
        expect(built.rawProjectRegistry?.['app']?.path).toBe(repoPath)
        expect(built.projectRegistry?.['app']?.path).toBe('<registered>')
    })

    it('M1: ConfigManager.flushPendingReload clears pendingRename and re-arms watcher', () => {
        const dir = path.join(os.tmpdir(), `mj-m1-${randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        tempDirs.push(dir)
        const cfgFile = path.join(dir, 'config.json')
        fs.writeFileSync(cfgFile, JSON.stringify({ defaultWorkspaceId: 'alpha' }), 'utf8')

        const mgr = new ConfigManager(
            { defaultWorkspaceId: 'alpha', briefingConfig: { ...DEFAULT_BRIEFING_CONFIG } },
            cfgFile
        )
        try {
            // Simulate a rename event followed by flushPendingReload before debounce expires.
            const rewatchSpy = vi.spyOn(
                mgr as unknown as { rewatchAfterRename: () => void },
                'rewatchAfterRename'
            )
            ;(mgr as unknown as { pendingRename: boolean }).pendingRename = true
            ;(mgr as unknown as { debounceTimer: ReturnType<typeof setTimeout> }).debounceTimer =
                setTimeout(() => undefined, 60_000)
            mgr.flushPendingReload()
            expect(rewatchSpy).toHaveBeenCalledTimes(1)
            expect((mgr as unknown as { pendingRename: boolean }).pendingRename).toBe(false)
        } finally {
            mgr.close()
        }
    })

    it('M2: logger redacts sensitive keys even when obfuscated with ANSI escape sequences', () => {
        const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        logger.error('ansi-key-test', {
            module: 'Test',
            ['api\u001b[0m_key']: 'super-secret-value-123',
        })
        expect(stderrSpy).toHaveBeenCalled()
        const output = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
        expect(output).not.toContain('super-secret-value-123')
        expect(output).toContain('[REDACTED]')
    })

    it('M4: convertKeysToSnakeCase preserves conflicting camelCase alias after alias key', () => {
        const converted = convertKeysToSnakeCase({ version: 2, expectedVersion: 1 }, 'update_entry')
        expect(converted['expected_version']).toBe(2)
        expect(converted['expectedVersion']).toBe(1)
    })

    it('M5: synthesizeEntryMutationFields preserves conflicting heading/subject on update_entry', () => {
        const obj: Record<string, unknown> = {
            content: 'body',
            title: 'Real Title',
            heading: 'Conflicting Heading',
        }
        synthesizeEntryMutationFields(obj, true)
        expect(obj['title']).toBe('Real Title')
        expect(obj['heading']).toBe('Conflicting Heading')
    })

    it('M6: applyGenericInterceptions normalizes items alias and raw-array batch_create_entries', () => {
        const fromItems = applyGenericInterceptions('batch_create_entries', [
            { items: [{ content: 'hello', workspace: 'repo-a' }] },
        ])
        expect('args' in fromItems).toBe(true)
        if ('args' in fromItems) {
            const first = fromItems.args[0] as { entries?: Record<string, unknown>[] }
            expect(first.entries?.[0]?.['workspace_id']).toBe('repo-a')
        }

        const fromArray = applyGenericInterceptions('batch_create_entries', [
            [{ content: 'hello', workspace: 'repo-b' }],
        ])
        expect('args' in fromArray).toBe(true)
        if ('args' in fromArray) {
            const first = fromArray.args[0] as { entries?: Record<string, unknown>[] }
            expect(first.entries?.[0]?.['workspace_id']).toBe('repo-b')
        }
    })

    it('M10: team_semantic_search filters out entries whose session_id does not match', async () => {
        const searchMock = vi.fn().mockResolvedValue([
            {
                entryId: 1,
                score: 0.9,
                entry: {
                    id: 1,
                    content: 'matching entry',
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    sessionId: 'sess-xyz',
                    tags: [],
                    timestamp: '2026-12-25T00:00:00Z',
                    entryType: 'technical_note',
                    isArchived: false,
                },
            },
            {
                entryId: 2,
                score: 0.85,
                entry: {
                    id: 2,
                    content: 'other session entry',
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    sessionId: 'sess-other',
                    tags: [],
                    timestamp: '2026-12-25T00:00:00Z',
                    entryType: 'technical_note',
                    isArchived: false,
                },
            },
        ])
        const teamVectorManager = {
            search: searchMock,
            isInitialized: () => true,
            getStats: () => ({ itemCount: 2 }),
        }
        const teamDb = {
            getEntriesByIds: vi.fn().mockReturnValue(new Map()),
            getTagsForEntries: vi.fn().mockReturnValue(new Map()),
            getAnchorsForEntries: vi.fn().mockReturnValue(new Map()),
            getAuthorsForEntries: vi.fn().mockReturnValue(new Map()),
            getDatabase: () => ({
                prepare: () => ({ all: () => [] }),
            }),
        }
        const tools = getTeamVectorTools({
            db: teamDb,
            teamDb,
            teamVectorManager,
            config: { teamEnabled: true },
        } as unknown as ToolContext)
        const semanticTool = tools.find((t) => t.name === 'team_semantic_search')
        expect(semanticTool).toBeDefined()
        const result = (await semanticTool?.handler({
            query: 'hello',
            limit: 5,
            workspace_id: 'ws-a',
            project_number: 1,
            session_id: 'sess-xyz',
        })) as { success?: boolean; entries?: { id: number }[]; error?: string }
        expect(result.error).toBeUndefined()
        expect(result.entries?.map((h) => h.id)).toEqual([1])
    })

    it('M11: parseCommitReferences scales linearly and enforces word/URL boundaries', () => {
        const hostile = 'a'.repeat(30_000) + ' #1'
        const t0 = performance.now()
        const refs = parseCommitReferences(hostile)
        const elapsedMs = performance.now() - t0
        expect(elapsedMs).toBeLessThan(100)
        expect(refs).toEqual([
            { raw: '#1', number: 1, owner: undefined, repo: undefined, action: 'none' },
        ])

        expect(parseCommitReferences('refixes #1')).toEqual([
            { raw: '#1', number: 1, owner: undefined, repo: undefined, action: 'none' },
        ])
        expect(parseCommitReferences('see #123abc and https://example.com/a/b#456')).toEqual([])
        expect(parseCommitReferences('Fixes owner/repo#42 and GH-7')).toEqual([
            { raw: 'Fixes owner/repo#42', number: 42, owner: 'owner', repo: 'repo', action: 'fixes' },
            { raw: 'GH-7', number: 7, owner: undefined, repo: undefined, action: 'none' },
        ])
    })
})
