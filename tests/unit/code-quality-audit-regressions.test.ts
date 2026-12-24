import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { CodeModeSecurityManager } from '../../src/codemode/security.js'
import { normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { parseCommitReferences } from '../../src/github/commit-references/parser.js'
import { resolveEntryAnchors } from '../../src/handlers/tools/core/entry-anchors.js'
import { resolveIssueUrl } from '../../src/utils/github-helpers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { autoPopulateGithubUrls } from '../../src/handlers/tools/codemode/dispatch-github-urls.js'
import { resolveRemapDbAndWorkspace } from '../../src/cli/commands/commit-remap-helpers.js'
import type { ToolContext } from '../../src/types/index.js'

describe('code-quality audit regressions (Pass fresh 2026-12-24)', () => {
    const tempDirs: string[] = []

    const makeTempDir = (prefix: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
        tempDirs.push(dir)
        return dir
    }

    beforeEach(() => {
        vi.restoreAllMocks()
    })

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('H1: resolveEntryAnchors skips git show for a non-git directory or outside allowedIoRoots', async () => {
        const repoDir = makeTempDir('mj-cq-h1-')
        const outsideRoot = makeTempDir('mj-cq-h1-allowed-')
        const context = {
            config: {
                projectRegistry: {
                    'ws-outside': { path: repoDir, project_number: 5 },
                },
                allowedIoRoots: [outsideRoot],
            },
        } as unknown as ToolContext

        const anchors = await resolveEntryAnchors(
            undefined,
            JSON.stringify({ commits: ['deadbeef'] }),
            'ws-outside',
            context
        )
        expect(anchors).toBeUndefined()
    })

    it('H1: resolveEntryAnchors extracts commit files from a safe local git repo inside allowedIoRoots', async () => {
        const repoDir = makeTempDir('mj-cq-h1-git-')
        execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
        fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello\n', 'utf-8')
        execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir, stdio: 'ignore' })
        execFileSync('git', ['commit', '-m', 'feat: init'], { cwd: repoDir, stdio: 'ignore' })
        const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim()

        const context = {
            config: {
                projectRegistry: {
                    'ws-git': { path: repoDir, project_number: 5 },
                },
                allowedIoRoots: [repoDir],
            },
        } as unknown as ToolContext

        const anchors = await resolveEntryAnchors(
            undefined,
            JSON.stringify({ commits: [sha] }),
            'ws-git',
            context
        )
        expect(anchors).toEqual([{ anchorPath: 'hello.txt', anchorType: 'file' }])
    })

    it('H2 & M5: ALS RequestContext.networkTransport=true suppresses GitHub repo fallback in resolveIssueUrl and autoPopulateGithubUrls', async () => {
        const getRepoInfo = vi.fn().mockResolvedValue({ owner: 'org', repo: 'repo' })
        const getCachedRepoInfo = vi.fn().mockReturnValue({ owner: 'org', repo: 'repo' })
        const context = {
            github: { getRepoInfo, getCachedRepoInfo },
            config: {
                runtime: { networkTransport: false },
            },
        } as unknown as ToolContext

        const url = await requestContextStorage.run({ networkTransport: true }, () =>
            resolveIssueUrl(context, undefined, 42, undefined, undefined)
        )
        expect(url).toBeUndefined()
        expect(getRepoInfo).not.toHaveBeenCalled()
        expect(getCachedRepoInfo).not.toHaveBeenCalled()

        const paramsObj: Record<string, unknown> = { issue_number: 42 }
        await requestContextStorage.run({ networkTransport: true }, () =>
            autoPopulateGithubUrls(paramsObj, context, undefined, undefined)
        )
        expect(paramsObj['issue_url']).toBeUndefined()
        expect(getRepoInfo).not.toHaveBeenCalled()
    })

    it('M1: validateResultSize handles uncloneable function/bigint values without false depth overflow', () => {
        const mgr = new CodeModeSecurityManager({ maxResultSize: 4096 })
        const res = mgr.validateResultSize({ fn: () => undefined, id: 42n })
        expect(res.valid).toBe(true)
        expect(res.errors).toEqual([])
    })

    it('M1: validateResultSize reports depth overflow when object nesting exceeds MAX_ESTIMATE_DEPTH', () => {
        const mgr = new CodeModeSecurityManager({ maxResultSize: 1024 * 1024 })
        let deep: Record<string, unknown> = { leaf: 1, fn: () => undefined }
        for (let i = 0; i < 80; i++) {
            deep = { child: deep }
        }
        const res = mgr.validateResultSize(deep)
        expect(res.valid).toBe(false)
        expect(res.errors.some((e) => e.includes('maximum nesting depth'))).toBe(true)
    })

    it('M2: normalizeParams does not synthesize garbage content for auto_index / autoIndex', () => {
        const normalizedSnake = normalizeParams('createEntry', [{ auto_index: false }]) as Record<string, unknown>
        expect(normalizedSnake['content']).toBeUndefined()
        expect(normalizedSnake['auto_index']).toBe(false)

        const normalizedCamel = normalizeParams('createEntry', [{ autoIndex: false }]) as Record<string, unknown>
        expect(normalizedCamel['content']).toBeUndefined()
        expect(normalizedCamel['auto_index'] ?? normalizedCamel['autoIndex']).toBe(false)
    })

    it('L4: parseCommitReferences matches mixed-case Gh- references', () => {
        const refs = parseCommitReferences('Fixes Gh-123 and gH-456')
        expect(refs).toHaveLength(2)
        expect(refs[0]).toMatchObject({ number: 123, action: 'fixes' })
        expect(refs[1]).toMatchObject({ number: 456, action: 'none' })
    })

    it('L5: resolveRemapDbAndWorkspace ignores unsafe ambient DB_PATH when explicit --config provides db', () => {
        const tmpDir = makeTempDir('mj-cq-l5-')
        const dbPath = path.join(tmpDir, 'remap.db')
        const configPath = path.join(tmpDir, 'config.json')
        fs.writeFileSync(dbPath, '', 'utf-8')
        fs.writeFileSync(configPath, JSON.stringify({ db: dbPath }), 'utf-8')

        const resolved = resolveRemapDbAndWorkspace(
            { cwd: tmpDir, configPath, workspaceId: 'test-ws', mappings: [] },
            { DB_PATH: ':memory:' }
        )
        expect(resolved.dbPath).toBe(dbPath)
        expect(resolved.workspaceId).toBe('test-ws')
    })
})
