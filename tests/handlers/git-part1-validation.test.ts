import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import {
    GitHistoryOptionsSchema,
    GitHistoryOptionsSchemaMcp,
    GitReleaseInfoOptionsSchema,
    GitReleaseInfoOptionsSchemaMcp,
    GitSearchOptionsSchema,
    GitSearchOptionsSchemaMcp,
} from '../../src/handlers/tools/git-schemas.js'
import { getGitTools } from '../../src/handlers/tools/git.js'
import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { ValidationError } from '../../src/types/errors.js'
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
    return repoDir
}

describe('git-part1 strict schema, workdir, and wire validation coverage', () => {
    let tmpDir: string
    let repoDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeAll(() => {
        tmpDir = path.join(os.tmpdir(), `mj-git-p1-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        repoDir = initTempGitRepo(tmpDir)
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
            io: { allowedRoots: [tmpDir] },
        }
    })

    afterEach(() => {
        vi.restoreAllMocks()
        teamDb.close()
        db.close()
    })

    it('rejects blank strings, out-of-range bounds, and conflicting aliases in git-part1 schemas', () => {
        const blankFields: Array<[string, string]> = [
            ['repo', ''],
            ['repo', '   '],
            ['repo_name', '   '],
            ['workspace_id', ''],
            ['workspace_id', '   '],
            ['workspaceId', '   '],
            ['ref', ''],
            ['ref', '   '],
            ['cwd', '   '],
        ]
        for (const [key, val] of blankFields) {
            expect(GitHistoryOptionsSchema.safeParse({ [key]: val }).success, `history ${key}`).toBe(false)
            expect(GitReleaseInfoOptionsSchema.safeParse({ [key]: val }).success, `release ${key}`).toBe(false)
        }
        for (const key of ['path', 'since', 'scope'] as const) {
            expect(GitHistoryOptionsSchema.safeParse({ [key]: '' }).success, `history ${key} empty`).toBe(false)
            expect(GitHistoryOptionsSchema.safeParse({ [key]: '   ' }).success, `history ${key} ws`).toBe(false)
        }
        expect(GitSearchOptionsSchema.safeParse({ query: '' }).success).toBe(false)
        expect(GitSearchOptionsSchema.safeParse({ query: '   ' }).success).toBe(false)
        expect(GitSearchOptionsSchema.safeParse({ query: 'feat', workspace_id: '   ' }).success).toBe(false)
        expect(GitSearchOptionsSchema.safeParse({ query: 'feat', scope: '   ' }).success).toBe(false)

        expect(GitHistoryOptionsSchema.safeParse({ maxCount: 0 }).success).toBe(false)
        expect(GitHistoryOptionsSchema.safeParse({ maxCount: 10001 }).success).toBe(false)
        expect(GitHistoryOptionsSchema.safeParse({ sortBy: 'invalid' }).success).toBe(false)
        expect(GitHistoryOptionsSchema.safeParse({ unknown_key: 1 }).success).toBe(false)
        expect(GitHistoryOptionsSchemaMcp.safeParse({ maxCount: 2, limit: 5 }).success).toBe(false)
        expect(GitSearchOptionsSchemaMcp.safeParse({ query: 'feat', sortBy: 'date', sort_by: 'impact' }).success).toBe(false)

        const releaseParsed = GitReleaseInfoOptionsSchemaMcp.parse({ repo: 'test-repo' })
        expect(Object.hasOwn(releaseParsed, 'project_number')).toBe(false)
    })

    it('fails closed on blank targets in resolveGitWorkingDir even inside a git repo CWD', () => {
        vi.spyOn(process, 'cwd').mockReturnValue(repoDir)
        for (const input of [
            { workspace_id: '' },
            { workspace_id: '   ' },
            { workspaceId: '   ' },
            { repo: '' },
            { repo: '   ' },
            { repo_name: '   ' },
            { repo: 'test-repo', workspace_id: '   ' },
        ]) {
            expect(() => resolveGitWorkingDir(input, config)).toThrow(ValidationError)
        }
        expect(resolveGitWorkingDir({}, config)).toBe(repoDir)
    })

    it('handles undefined params, traversal paths, bad regexes, and invalid refs cleanly', async () => {
        const tools = getGitTools({ db, config })
        const historyTool = tools.find((t) => t.name === 'get_commit_history')
        const releaseTool = tools.find((t) => t.name === 'get_release_info')
        const searchTool = tools.find((t) => t.name === 'search_commits')
        expect(historyTool).toBeDefined()
        expect(releaseTool).toBeDefined()
        expect(searchTool).toBeDefined()
        if (!historyTool || !releaseTool || !searchTool) return

        const histDefault = readPayload(await historyTool.handler(undefined))
        expect(histDefault['success']).toBe(true)
        expect(Array.isArray(histDefault['commits'])).toBe(true)

        const relDefault = readPayload(await releaseTool.handler(undefined))
        expect(relDefault['success']).toBe(true)
        expect(Array.isArray(relDefault['commits'])).toBe(true)

        const searchDefault = readPayload(await searchTool.handler(undefined))
        expect(searchDefault['success']).toBe(false)
        expect(searchDefault['code']).toBe('VALIDATION_ERROR')

        const traversalLog = readPayload(
            await callTool('get_commit_history', { repo: 'test-repo', path: '../../etc/passwd' }, db, undefined, undefined, config)
        )
        expect(traversalLog['success']).toBe(false)
        expect(traversalLog['code']).toBe('VALIDATION_ERROR')
        expect(traversalLog['details']).toBeUndefined()

        const traversalStatus = readPayload(
            await callTool(
                'get_commit_history',
                { repo: 'test-repo', uncommitted: true, path: '../../etc/passwd' },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(traversalStatus['success']).toBe(false)
        expect(traversalStatus['code']).toBe('VALIDATION_ERROR')
        expect(traversalStatus['details']).toBeUndefined()

        const badRegex = readPayload(
            await callTool('search_commits', { repo: 'test-repo', query: '[' }, db, undefined, undefined, config)
        )
        expect(badRegex['success']).toBe(false)
        expect(badRegex['code']).toBe('VALIDATION_ERROR')

        const flagRef = readPayload(
            await callTool('get_release_info', { repo: 'test-repo', ref: '--exec=id' }, db, undefined, undefined, config)
        )
        expect(flagRef['success']).toBe(false)
        expect(flagRef['code']).toBe('VALIDATION_ERROR')
    })

    it('returns structured VALIDATION_ERROR without -32602 over InMemoryTransport MCP wire', async () => {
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
        const client = new Client({ name: 'git-part1-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const happyHistory = parseMcpToolPayload(
                await client.callTool({ name: 'get_commit_history', arguments: { repo: 'test-repo', maxCount: 2 } })
            )
            expect(happyHistory['success']).toBe(true)

            const happyRelease = parseMcpToolPayload(
                await client.callTool({ name: 'get_release_info', arguments: { repo: 'test-repo' } })
            )
            expect(happyRelease['success']).toBe(true)

            const happySearch = parseMcpToolPayload(
                await client.callTool({ name: 'search_commits', arguments: { repo: 'test-repo', query: 'feat', maxCount: 2 } })
            )
            expect(happySearch['success']).toBe(true)

            const equivalentAliases = parseMcpToolPayload(
                await client.callTool({
                    name: 'get_commit_history',
                    arguments: {
                        repo: 'test-repo',
                        maxCount: 2,
                        max_count: '2',
                        sortBy: 'date',
                        sort_by: 'date',
                        techDebtAudit: false,
                        tech_debt_audit: false,
                    },
                })
            )
            expect(equivalentAliases['success']).toBe(true)

            const wireErrorCases: Array<[string, Record<string, unknown>]> = [
                ['get_commit_history', { workspace_id: '   ' }],
                ['get_commit_history', { repo: '' }],
                ['get_commit_history', { repo: 'test-repo', maxCount: 'abc' }],
                ['get_commit_history', { repo: 'test-repo', maxCount: 10001 }],
                ['get_commit_history', { repo: 'test-repo', maxCount: 2, max_count: 5 }],
                ['get_commit_history', { repo: 'test-repo', sortBy: 'date', sort_by: 'impact' }],
                ['get_commit_history', { repo: 'test-repo', techDebtAudit: true, tech_debt_audit: false }],
                ['get_commit_history', { repo: 'test-repo', ref: 123 }],
                ['get_commit_history', { repo: 'test-repo', uncommitted: 'true' }],
                ['get_commit_history', { repo: 'test-repo', path: '   ' }],
                ['get_commit_history', { repo: 'test-repo', path: '../../etc/passwd' }],
                ['get_commit_history', { repo: 'test-repo', unknown_key: 'abc' }],
                ['get_release_info', { workspace_id: '   ' }],
                ['get_release_info', { repo: 'test-repo', ref: '' }],
                ['get_release_info', { repo: 'test-repo', ref: 123 }],
                ['get_release_info', { repo: 'test-repo', ref: '--exec=id' }],
                ['get_release_info', { repo: 'test-repo', project_number: 'abc' }],
                ['get_release_info', { repo: 'test-repo', unknown_key: 'abc' }],
                ['search_commits', {}],
                ['search_commits', { repo: 'test-repo', query: '' }],
                ['search_commits', { repo: 'test-repo', query: '   ' }],
                ['search_commits', { repo: 'test-repo', query: 123 }],
                ['search_commits', { repo: 'test-repo', query: '[' }],
                ['search_commits', { workspace_id: '   ', query: 'feat' }],
                ['search_commits', { repo: 'test-repo', query: 'feat', maxCount: 'abc' }],
                ['search_commits', { repo: 'test-repo', query: 'feat', maxCount: 2, max_count: 5 }],
                ['search_commits', { repo: 'test-repo', query: 'feat', sortBy: 'date', sort_by: 'impact' }],
                ['search_commits', { repo: 'test-repo', query: 'feat', techDebtAudit: true, tech_debt_audit: false }],
                ['search_commits', { repo: 'test-repo', query: 'feat', unknown_key: 'abc' }],
            ]

            for (const [toolName, args] of wireErrorCases) {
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
