import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import {
    parseCommitRemapRequest,
    resolveRemapDbAndWorkspace,
} from '../../src/cli/commands/commit-remap-helpers.js'
import { resolveExplicitProjectAndWorkspace } from '../../src/cli/commands/entry-payload-helpers.js'
import { executeInitOnboarding } from '../../src/cli/commands/init.js'
import {
    assertAdditionalTeamDbIsNotSymlink,
    validateProjectRegistryObject,
} from '../../src/cli/server-options-parsers.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${randomUUID()}-`))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('CLI Audit Fresh Sweep 5 Regressions', () => {
    it('M1: resolveRemapDbAndWorkspace fails closed when MEMORY_JOURNAL_CONFIG is missing', () => {
        const dir = makeTempDir('cli-remap-missing-cfg')
        const missingConfig = path.join(dir, 'nonexistent-memory-journal.config.json')
        const fallbackDb = path.join(dir, 'fallback.db')
        fs.writeFileSync(fallbackDb, '', 'utf-8')
        const request = parseCommitRemapRequest({
            cwd: dir,
            workspaceId: 'test-ws',
            mappings: [
                {
                    oldSha: '1111111111111111111111111111111111111111',
                    newSha: '2222222222222222222222222222222222222222',
                },
            ],
        })
        expect(() =>
            resolveRemapDbAndWorkspace(request, {
                MEMORY_JOURNAL_CONFIG: missingConfig,
                DB_PATH: fallbackDb,
            })
        ).toThrow(/Config file not found/i)
    })

    it('M1: resolveRemapDbAndWorkspace sanitizes control/ANSI characters in config read errors', () => {
        const dir = makeTempDir('cli-remap-bad-cfg')
        const badConfig = path.join(dir, 'bad.config.json')
        fs.writeFileSync(badConfig, '{invalid\u001b[31mjson', 'utf-8')
        const request = parseCommitRemapRequest({
            cwd: dir,
            configPath: badConfig,
            workspaceId: 'test-ws',
            mappings: [
                {
                    oldSha: '1111111111111111111111111111111111111111',
                    newSha: '2222222222222222222222222222222222222222',
                },
            ],
        })
        try {
            resolveRemapDbAndWorkspace(request, {})
            expect.fail('Expected resolveRemapDbAndWorkspace to throw on invalid JSON config')
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            expect(msg).toMatch(/Failed to read config file/i)
            expect(msg).not.toContain('\u001b')
        }
    })

    it('L1: assertAdditionalTeamDbIsNotSymlink accepts custom label and validateProjectRegistryObject reports project registry label', () => {
        const target = path.join(os.tmpdir(), 'fake-symlink-target')
        expect(() =>
            assertAdditionalTeamDbIsNotSymlink(
                target,
                () => ({ isSymbolicLink: () => true }),
                'Project registry path'
            )
        ).toThrow(/Project registry path cannot be a symlink/)

        const root = makeTempDir('cli-reg-symlink')
        const realDir = path.join(root, 'real')
        const linkDir = path.join(root, 'link')
        fs.mkdirSync(realDir)
        let createdLink = false
        try {
            fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
            createdLink = true
        } catch {
            // Skip symlink creation assertion if OS lacks symlink/junction privileges.
        }
        if (createdLink) {
            const nested = path.join(linkDir, 'child-repo')
            expect(() =>
                validateProjectRegistryObject({
                    'demo-repo': { path: nested, project_number: 1 },
                })
            ).toThrow(/Invalid or unsafe project registry path|Project registry path cannot be a symlink/)
        }
    })

    it('L2: executeInitOnboarding rejects trailing whitespace and >4096-char raw path flags before trimming', () => {
        const dir = makeTempDir('cli-init-raw-paths')
        const homeDir = makeTempDir('cli-init-home')
        expect(() =>
            executeInitOnboarding(
                'generic',
                {
                    agent: 'generic',
                    dbPath: `${path.join(dir, 'db.sqlite')} `,
                },
                { cwd: dir, homeDir, env: {} }
            )
        ).toThrow(/Unsafe --db-path/i)

        expect(() =>
            executeInitOnboarding(
                'generic',
                {
                    agent: 'generic',
                    configPath: `${path.join(dir, 'mcp.json')} `,
                },
                { cwd: dir, homeDir, env: {} }
            )
        ).toThrow(/Unsafe --config-path/i)

        expect(() =>
            executeInitOnboarding(
                'generic',
                {
                    agent: 'generic',
                    registerProject: true,
                    config: `${' '.repeat(4090)}${path.join(dir, 'cfg.json')}`,
                },
                { cwd: dir, homeDir, env: {} }
            )
        ).toThrow(/Unsafe --config/i)
    })

    it('L3: resolveExplicitProjectAndWorkspace rejects wildcard "*" even when paired with a concrete sibling alias', () => {
        expect(() =>
            resolveExplicitProjectAndWorkspace(
                { workspace: '*', workspaceId: 'my-repo' },
                {}
            )
        ).toThrow(/Workspace '\*' cannot be used for entry writes/)

        expect(() =>
            resolveExplicitProjectAndWorkspace(
                {},
                { workspace_id: 'my-repo', workspace: '*' }
            )
        ).toThrow(/Workspace '\*' cannot be used for entry writes/)
    })

    it('L5: resolveStagedAuditTrustInProcess trims leading/trailing whitespace on request.cwd before resolving', async () => {
        const dir = makeTempDir('cli-audit-trust-cwd')
        const res = await resolveStagedAuditTrustInProcess(
            {
                cwd: `  ${dir}  `,
                stagedFiles: ['src/index.ts'],
            },
            { PROJECT_REGISTRY: '{}' }
        )
        expect(res.mode).toBe('fallback')
    })
})
