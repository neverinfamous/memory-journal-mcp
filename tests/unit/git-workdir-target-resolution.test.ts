/**
 * Regression tests for `resolveGitWorkingDir` / `resolveExplicitGitTarget` target validation.
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { PathTraversalError } from '../../src/utils/path-safety.js'

const createdDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `${prefix}${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    createdDirs.push(dir)
    return dir
}

afterEach(() => {
    while (createdDirs.length > 0) {
        const dir = createdDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('resolveGitWorkingDir explicit target resolution', () => {
    it('throws ValidationError instead of PathTraversalError for unregistered workspace names when cwd is outside allowedRoots', () => {
        const regDir = makeTempDir('mj-git-workdir-reg-')
        const config: ToolHandlerConfig = {
            projectRegistry: {
                'registered-repo': { path: regDir, project_number: 5 },
            },
        }

        expect(() =>
            resolveGitWorkingDir({ workspace_id: 'test-ws', project_number: 999 }, config)
        ).toThrow(ValidationError)
        expect(() =>
            resolveGitWorkingDir({ workspace_id: 'test-ws', project_number: 999 }, config)
        ).toThrow(/Git repository 'test-ws' did not resolve to an existing path/)
        expect(() => resolveGitWorkingDir({ repo: 'my-app.v2' }, config)).toThrow(ValidationError)
    })

    it('continues rejecting traversal, encoded, device, and external path targets with PathTraversalError', () => {
        const rootDir = makeTempDir('mj-git-workdir-root-')
        const outsideDir = makeTempDir('mj-git-workdir-outside-')
        const config: ToolHandlerConfig = {
            allowedIoRoots: [rootDir],
            projectRegistry: {
                'registered-repo': { path: rootDir, project_number: 5 },
            },
        }

        const rejectedTargets = [
            '../outside',
            '..\\outside',
            outsideDir,
            '%2e%2e',
            'repo:ads',
            '.',
            '..',
            '~',
            'CON',
            'sub.',
        ]

        for (const target of rejectedTargets) {
            expect(() => resolveGitWorkingDir({ repo: target }, config), target).toThrow(
                PathTraversalError
            )
        }
    })

    it('allows existing subdirectory targets within allowedIoRoots', () => {
        const rootDir = makeTempDir('mj-git-workdir-allowed-')
        const subRepo = path.join(rootDir, 'sub-repo')
        fs.mkdirSync(subRepo, { recursive: true })
        const config: ToolHandlerConfig = {
            allowedIoRoots: [rootDir],
        }

        expect(resolveGitWorkingDir({ repo: subRepo }, config)).toBe(subRepo)
    })

    it('returns VALIDATION_ERROR (not PATH_TRAVERSAL) from get_commit_history for unregistered test-ws scope', async () => {
        const regDir = makeTempDir('mj-git-tool-reg-')
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const config: ToolHandlerConfig = {
                projectRegistry: {
                    'registered-repo': { path: regDir, project_number: 5 },
                },
                runtime: new ServerRuntime(),
            }
            const res = await callTool(
                'get_commit_history',
                { workspace_id: 'test-ws', project_number: 999, maxCount: 2 },
                db,
                undefined,
                undefined,
                config
            )
            expect(res).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
        } finally {
            db.close()
        }
    })

    it('rejects unregistered plain workspace names even when process.cwd() is inside a registered repo', () => {
        const regDir = makeTempDir('mj-git-workdir-cwd-reg-')
        const subDir = path.join(regDir, 'sub-pkg')
        const fakeWsDir = path.join(regDir, 'test-ws')
        fs.mkdirSync(subDir, { recursive: true })
        fs.mkdirSync(fakeWsDir, { recursive: true })

        const config: ToolHandlerConfig = {
            projectRegistry: {
                'registered-repo': { path: regDir, project_number: 15 },
            },
        }

        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(regDir)
        try {
            expect(() => resolveGitWorkingDir({ workspace_id: 'test-ws' }, config)).toThrow(
                /Git repository 'test-ws' did not resolve to an existing path/
            )
            expect(() =>
                resolveGitWorkingDir({ workspace_id: 'test-ws', project_number: 999 }, config)
            ).toThrow(/Git repository 'test-ws' did not resolve to an existing path/)
            expect(() => resolveGitWorkingDir({ repo: 'sub-pkg' }, config)).toThrow(
                /Git repository 'sub-pkg' did not resolve to an existing path/
            )
            expect(() => resolveGitWorkingDir({ repo: '..' }, config)).toThrow(PathTraversalError)
            expect(() =>
                resolveGitWorkingDir({ repo: '.', project_number: 999 }, config)
            ).toThrow(/does not match registered project 15/)
            expect(resolveGitWorkingDir({ repo: subDir }, config)).toBe(regDir)
        } finally {
            cwdSpy.mockRestore()
        }
    })
})
