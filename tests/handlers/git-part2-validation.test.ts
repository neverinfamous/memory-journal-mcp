import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { insertAnchors } from '../../src/database/sqlite-adapter/entries/anchors.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import {
    assertNoStalenessAliasConflicts,
    CheckEntryStalenessInputSchemaMcp,
    CheckEntryStalenessParseSchema,
    GitAnalyzePatternsOptionsSchema,
    GitUnreleasedOptionsSchema,
} from '../../src/handlers/tools/git-schemas.js'
import { getGitTools } from '../../src/handlers/tools/git.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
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

const FAST_GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
}

function initTempGitRepo(rootDir: string): string {
    const repoDir = path.join(rootDir, 'test-repo')
    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf-8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['commit', '-m', 'feat(core): initial commit'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['tag', 'v1.0.0'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello world\n', 'utf-8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['commit', '-m', 'fix(core): update readme'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    return repoDir
}

describe('git-part2 strict schema, staleness, and wire validation coverage', () => {
    let tmpDir: string
    let repoDir: string
    let nonGitDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeAll(() => {
        tmpDir = path.join(os.tmpdir(), `mj-git-p2-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        repoDir = initTempGitRepo(tmpDir)
        nonGitDir = path.join(tmpDir, 'plain-dir')
        fs.mkdirSync(nonGitDir, { recursive: true })
    })

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        teamDb = new DatabaseAdapter(':memory:')
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        runtime = new ServerRuntime()
        config = {
            defaultWorkspaceId: 'test-repo',
            defaultProjectNumber: 5,
            projectRegistry: {
                'test-repo': { path: repoDir, project_number: 5 },
            },
            runtime,
            allowedIoRoots: [tmpDir],
        }
    })

    afterEach(() => {
        vi.restoreAllMocks()
        teamDb.close()
        db.close()
    })

    it('enforces omitted optional keys, non-blank workspace/session bounds, and strictness in git-part2 schemas', () => {
        const unreleasedParsed = GitUnreleasedOptionsSchema.parse({ repo: 'test-repo' })
        expect(Object.hasOwn(unreleasedParsed, 'maxCount')).toBe(false)
        expect(Object.hasOwn(unreleasedParsed, 'project_number')).toBe(false)

        const patternsParsed = GitAnalyzePatternsOptionsSchema.parse({ repo: 'test-repo' })
        expect(patternsParsed.maxCount).toBe(50)
        expect(Object.hasOwn(patternsParsed, 'project_number')).toBe(false)

        expect(GitUnreleasedOptionsSchema.safeParse({ maxCount: 2, limit: 5 }).success).toBe(false)
        expect(GitAnalyzePatternsOptionsSchema.safeParse({ maxCount: 2, max_count: 5 }).success).toBe(false)
        expect(GitUnreleasedOptionsSchema.safeParse({ ref: 'HEAD' }).success).toBe(false)
        expect(GitAnalyzePatternsOptionsSchema.safeParse({ unknown_key: 1 }).success).toBe(false)

        for (const badWs of ['', '   ']) {
            expect(CheckEntryStalenessParseSchema.safeParse({ workspace_id: badWs }).success).toBe(false)
            expect(CheckEntryStalenessParseSchema.safeParse({ workspaceId: badWs }).success).toBe(false)
            expect(CheckEntryStalenessParseSchema.safeParse({ session_id: badWs }).success).toBe(false)
        }
        expect(CheckEntryStalenessParseSchema.safeParse({ workspace_id: '*' }).success).toBe(true)
        expect(CheckEntryStalenessParseSchema.safeParse({ include_downstream_impact: true }).success).toBe(true)
        expect(CheckEntryStalenessParseSchema.safeParse({ includeDownstreamImpact: true }).success).toBe(true)
        expect(() =>
            assertNoStalenessAliasConflicts(
                CheckEntryStalenessParseSchema.parse({
                    include_downstream_impact: true,
                    includeDownstreamImpact: false,
                })
            )
        ).toThrow(/Conflicting values provided for 'include_downstream_impact'/)
        expect(
            CheckEntryStalenessParseSchema.safeParse({ include_downstream_impact: 'true' }).success
        ).toBe(false)
        expect(CheckEntryStalenessParseSchema.safeParse({ limit: 0 }).success).toBe(false)
        expect(CheckEntryStalenessParseSchema.safeParse({ limit: 51 }).success).toBe(false)
        expect(CheckEntryStalenessParseSchema.safeParse({ entry_id: 0 }).success).toBe(false)
        expect(CheckEntryStalenessParseSchema.safeParse({ unknown_key: 1 }).success).toBe(false)
        expect(CheckEntryStalenessInputSchemaMcp.safeParse({ unknown_key: 1 }).success).toBe(false)
    })

    it('normalizes undefined params cleanly and maps non-git cwd errors in get_unreleased_commits', async () => {
        const entry = db.createEntry({
            content: 'Anchored note for staleness default handler check',
            workspaceId: 'test-repo',
            projectNumber: 5,
        })
        const nativeDb = (
            db as unknown as { connection: { getNativeDb: () => never } }
        ).connection.getNativeDb()
        insertAnchors({ db: nativeDb } as never, entry.id, [
            { anchorPath: 'README.md', anchorType: 'file' },
        ])

        const tools = getGitTools({ db, config })
        const unreleasedTool = tools.find((t) => t.name === 'get_unreleased_commits')
        const patternsTool = tools.find((t) => t.name === 'analyze_commit_patterns')
        const stalenessTool = tools.find((t) => t.name === 'check_entry_staleness')
        expect(unreleasedTool).toBeDefined()
        expect(patternsTool).toBeDefined()
        expect(stalenessTool).toBeDefined()
        if (!unreleasedTool || !patternsTool || !stalenessTool) return

        const unreleasedDefault = readPayload(await unreleasedTool.handler(undefined))
        expect(unreleasedDefault['success']).toBe(true)
        expect(readPayload(unreleasedDefault['changelog'])['latestTag']).toBe('v1.0.0')

        const patternsDefault = readPayload(await patternsTool.handler(undefined))
        expect(patternsDefault['success']).toBe(true)
        expect(readPayload(patternsDefault['analysis'])['totalCommits']).toBe(2)

        const stalenessDefault = readPayload(await stalenessTool.handler(undefined))
        expect(stalenessDefault['success']).toBe(true)
        expect(Array.isArray(stalenessDefault['results'])).toBe(true)
        expect((stalenessDefault['results'] as unknown[]).length).toBe(1)

        const nonGitUnreleased = readPayload(
            await callTool('get_unreleased_commits', { cwd: nonGitDir }, db, undefined, undefined, config)
        )
        expect(nonGitUnreleased['success']).toBe(false)
        expect(nonGitUnreleased['code']).toBe('VALIDATION_ERROR')
        expect(String(nonGitUnreleased['error'])).toContain('is not a valid git repository')
    })

    it('enforces strict bounds, blank checks, and conflicting camel/snake aliases over InMemoryTransport MCP wire', async () => {
        const entry = db.createEntry({
            content: 'Wire staleness anchor check',
            workspaceId: 'test-repo',
            projectNumber: 5,
        })
        const nativeDb = (
            db as unknown as { connection: { getNativeDb: () => never } }
        ).connection.getNativeDb()
        insertAnchors({ db: nativeDb } as never, entry.id, [
            { anchorPath: 'README.md', anchorType: 'file' },
        ])

        const testBriefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            ...(config.projectRegistry !== undefined ? { projectRegistry: config.projectRegistry } : {}),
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
                github: new GitHubIntegration(tmpDir),
                configManager,
                runtime,
                allowedIoRoots: [tmpDir],
            },
            { transport: 'stdio', dbPath: path.join(tmpDir, 'personal.db') },
            [],
            [],
            tools,
            new Set(tools.map((t) => t.name)),
            { briefingConfig: testBriefingConfig, runtime }
        )

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'git-part2-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const happyPatterns = parseMcpToolPayload(
                await client.callTool({ name: 'analyze_commit_patterns', arguments: { repo: 'test-repo', maxCount: 2 } })
            )
            expect(happyPatterns['success']).toBe(true)

            const happyUnreleased = parseMcpToolPayload(
                await client.callTool({ name: 'get_unreleased_commits', arguments: { repo: 'test-repo', summary: true } })
            )
            expect(happyUnreleased['success']).toBe(true)

            const happyStaleness = parseMcpToolPayload(
                await client.callTool({
                    name: 'check_entry_staleness',
                    arguments: {
                        workspace_id: 'test-repo',
                        project_number: 5,
                        entry_id: entry.id,
                        entryId: String(entry.id),
                        include_invalidated: false,
                        includeInvalidated: false,
                        include_downstream_impact: true,
                        includeDownstreamImpact: true,
                    },
                })
            )
            expect(happyStaleness['success']).toBe(true)

            const missingEntry = parseMcpToolPayload(
                await client.callTool({
                    name: 'check_entry_staleness',
                    arguments: { workspace_id: 'test-repo', project_number: 5, entry_id: 999999 },
                })
            )
            expect(missingEntry['success']).toBe(false)
            expect(missingEntry['code']).toBe('RESOURCE_NOT_FOUND')

            const wireErrorCases: Array<[string, Record<string, unknown>, string]> = [
                ['analyze_commit_patterns', { repo: 'test-repo', maxCount: 0 }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', maxCount: 10001 }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', maxCount: 'abc' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', maxCount: 2, max_count: 5 }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', maxCount: 2, limit: 5 }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', workspace_id: 'other-ws' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { workspace_id: '   ' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: '' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-ws' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { workspace_id: '*' }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { repo: 'test-repo', project_number: 999 }, 'VALIDATION_ERROR'],
                ['analyze_commit_patterns', { cwd: '../../etc' }, 'PATH_TRAVERSAL'],
                ['analyze_commit_patterns', { repo: 'test-repo', unknown_key: 'abc' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', maxCount: 0 }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', maxCount: 5001 }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', maxCount: 'abc' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', maxCount: 2, max_count: 5 }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', maxCount: 2, limit: 5 }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { workspace_id: '   ' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: '' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-ws' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { workspace_id: '*' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', project_number: 999 }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', ref: '--exec=id' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { cwd: '../../etc' }, 'PATH_TRAVERSAL'],
                ['get_unreleased_commits', { cwd: '   ' }, 'VALIDATION_ERROR'],
                ['get_unreleased_commits', { repo: 'test-repo', unknown_key: 'abc' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-ws' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: '   ' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspaceId: '   ' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', workspaceId: '   ' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', workspaceId: 'other-ws' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', session_id: '   ' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', entry_id: 'abc' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', entry_id: 1, entryId: 2 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', include_invalidated: true, includeInvalidated: false }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', include_downstream_impact: true, includeDownstreamImpact: false }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', include_downstream_impact: 'true' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', project_number: 5, projectNumber: 9 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', limit: 0 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', limit: 51 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', limit: 'abc' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', project_number: 0 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', project_number: 999 }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', repo: 'other-ws' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { cwd: '../../etc' }, 'VALIDATION_ERROR'],
                ['check_entry_staleness', { workspace_id: 'test-repo', unknown_key: 'abc' }, 'VALIDATION_ERROR'],
            ]

            for (const [toolName, args, expectedCode] of wireErrorCases) {
                const payload = parseMcpToolPayload(
                    await client.callTool({ name: toolName, arguments: args })
                )
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe(expectedCode)
            }
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })
})
