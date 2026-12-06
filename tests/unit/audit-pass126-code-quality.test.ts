import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'

const realpathHook = vi.hoisted(() => ({
    override: undefined as
        | ((p: fs.PathLike, orig: (target: fs.PathLike) => Promise<string>) => Promise<string>)
        | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return {
        ...actual,
        realpath: ((p: fs.PathLike, ...rest: unknown[]) =>
            realpathHook.override !== undefined
                ? realpathHook.override(p, (target) => actual.realpath(target, ...(rest as [])))
                : actual.realpath(p, ...(rest as []))) as typeof actual.realpath,
    }
})
import * as path from 'node:path'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { queryRepoMapAnchors } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { resolveCliRepoTarget } from '../../src/cli/commands/admin-repo-map.js'
import { createAppendInterceptor } from '../../src/codemode/worker/mj-shim-domains.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

describe('Pass 126 Code-Quality Audit Regressions', () => {
    let savedEncKey: string | undefined
    let savedDbEncKey: string | undefined
    const tempDirs: string[] = []

    function makeTempDir(prefix: string): string {
        const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        tempDirs.push(dir)
        return dir
    }

    beforeEach(() => {
        savedEncKey = process.env['MJ_DB_ENCRYPTION_KEY']
        savedDbEncKey = process.env['DB_ENCRYPTION_KEY']
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''
        process.env['DB_ENCRYPTION_KEY'] = ''
    })

    afterEach(() => {
        vi.restoreAllMocks()
        if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
        else delete process.env['MJ_DB_ENCRYPTION_KEY']
        if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
        else delete process.env['DB_ENCRYPTION_KEY']
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('M1: queryRepoMapAnchors fails closed on non-positive or non-integer projectNumber', async () => {
        const dbPath = path.join(makeTempDir('mj-p126-anchors'), 'anchors.db')
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            adapter.createEntry({
                content: 'Anchored entry',
                entryType: 'technical_note',
                workspaceId: 'repo-alpha',
                projectNumber: 7,
                anchors: [{ anchorPath: 'src/index.ts', anchorType: 'file' }],
            })
            const db = adapter.getNativeDb()
            expect(queryRepoMapAnchors(db, 'repo-alpha', 7).totalActive).toBe(1)

            for (const badProj of [0, -5, 1.5, Number.NaN]) {
                const summary = queryRepoMapAnchors(db, 'repo-alpha', badProj)
                expect(summary.totalActive).toBe(0)
                expect(summary.totalStale).toBe(0)
                expect(summary.distinctPaths).toBe(0)
                expect(summary.byPath.size).toBe(0)
            }
            expect(queryRepoMapAnchors(db, '*', -5).totalActive).toBe(0)
        } finally {
            adapter.close()
        }
    })

    it('M2 & L7: resolveCliRepoTarget rejects conflicting --repo/--workspace and gates foreign defaultProjectNumber', () => {
        const makeOpts = (
            overrides: Partial<Parameters<typeof resolveCliRepoTarget>[1]>
        ): Parameters<typeof resolveCliRepoTarget>[1] => ({
            projectRegistry: {
                'my-repo': { path: '/repos/my-repo', project_number: 5 },
            },
            ...overrides,
        })

        expect(() =>
            resolveCliRepoTarget({ repo: 'my-repo', workspace: 'other-repo' }, makeOpts({}))
        ).toThrow(/Conflicting --repo 'my-repo' and --workspace 'other-repo'/)

        // When defaultWorkspaceId is omitted and defaultProjectNumber uniquely matches a registered project, resolve it
        const resolved = resolveCliRepoTarget({}, makeOpts({ defaultProjectNumber: 5 }))
        expect(resolved.workspaceId).toBe('my-repo')
        expect(resolved.projectNumber).toBe(5)
        expect(resolved.repoPath).toBe('/repos/my-repo')

        // When defaultWorkspaceId is explicitly 'default' and defaultProjectNumber belongs to 'my-repo', omit foreign projectNumber
        const defaultTarget = resolveCliRepoTarget(
            {},
            makeOpts({ defaultWorkspaceId: 'default', defaultProjectNumber: 5 })
        )
        expect(defaultTarget.workspaceId).toBe('default')
        expect(defaultTarget.projectNumber).toBeUndefined()
    })

    it('M3: import_external aborts when pinned source_dir realpath changes during chunk scan', async () => {
        const baseDir = makeTempDir('mj-p126-import')
        const sourceDir = path.join(baseDir, 'notes')
        const swappedDir = path.join(baseDir, 'swapped-target')
        fs.mkdirSync(sourceDir, { recursive: true })
        fs.mkdirSync(swappedDir, { recursive: true })
        fs.writeFileSync(path.join(sourceDir, 'note.md'), '# Note\n\nBody text\n', 'utf8')
        const db = new DatabaseAdapter(path.join(baseDir, 'test.db'))
        await db.initialize()
        try {
            const realPinned = fs.realpathSync.native(sourceDir)
            const realSwapped = fs.realpathSync.native(swappedDir)
            let swapHits = 0
            realpathHook.override = async (p, orig) => {
                const resolved = await orig(p)
                if (resolved === realPinned) {
                    swapHits += 1
                    if (swapHits >= 4) return realSwapped
                }
                return resolved
            }
            let res: unknown
            try {
                res = await callTool(
                    'import_external',
                    { source_dir: sourceDir, source_format: 'obsidian', dry_run: true },
                    db,
                    undefined,
                    undefined,
                    { allowedIoRoots: [baseDir], runtime: new ServerRuntime() }
                )
            } finally {
                realpathHook.override = undefined
            }
            expect(res).toMatchObject({
                success: false,
            })
            expect(JSON.stringify(res)).toContain('Source directory realpath changed during import scan')
        } finally {
            db.close()
        }
    })

    it('L6: 3-arg mj.append preserves conflicting project and projectNumber aliases while skipping blanks', () => {
        const createEntry = vi.fn((payload: unknown) => payload)
        const appendFn = createAppendInterceptor({ core: { createEntry } })
        expect(appendFn).toBeDefined()
        if (!appendFn) return

        appendFn(['tag'], 'body', {
            project_number: 5,
            projectNumber: 9,
            project: 'other',
        })
        expect(createEntry).toHaveBeenCalledWith(
            expect.objectContaining({
                project_number: 5,
                projectNumber: 9,
                project: 'other',
            })
        )

        createEntry.mockClear()
        appendFn(['tag'], 'body', {
            project_number: 5,
            projectNumber: '   ',
            project: '',
        })
        const secondPayload = createEntry.mock.calls[0]?.[0]
        expect(secondPayload).not.toHaveProperty('projectNumber')
        expect(secondPayload).not.toHaveProperty('project')
    })
})
