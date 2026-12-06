/**
 * Pass 147 Code-Quality Audit Regression Tests (`M1`–`M4`, `L1`, `L5`, `L7`, `L8`).
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Command } from 'commander'
import { postProcessNormalizedKeys } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { applyGithubAndBackupInterceptions } from '../../src/codemode/normalizers/github-and-backup-interceptions.js'
import { normalizeCliArgv } from '../../src/cli/program.js'
import { normalizeSearchAnchorPath } from '../../src/database/sqlite-adapter/entries/search/filter-clauses.js'
import { normalizeAnchorFilePath } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { healCodeModeScript } from '../../src/handlers/tools/codemode/code-healer.js'
import { exportEntriesToMarkdown } from '../../src/markdown/exporter.js'
import { getRequestContext, requestContextStorage } from '../../src/utils/request-context.js'
import { createPostHandler } from '../../src/transports/http/server/protocol-route-handlers.js'

describe('Pass 147 Code-Quality Audit Regressions', () => {
    it('M1: createPostHandler forwards agentHealing into stateless requestContextStorage.run', async () => {
        let observedAgentHealing: boolean | undefined
        const handler = createPostHandler(
            {
                config: {
                    stateless: false,
                    enableLegacySse: false,
                    serverName: 'test',
                    serverVersion: '1.0.0',
                    transport: 'http',
                    host: '127.0.0.1',
                    port: 0,
                    authEnabled: false,
                    corsAllowedOrigins: [],
                    enableHsts: false,
                } as never,
                transports: new Map(),
                sseTransports: new Map(),
                sessionLastActivity: new Map(),
            } as never,
            () => undefined,
            () => true,
            async () => {
                observedAgentHealing = getRequestContext()?.agentHealing
            }
        )

        const req = {
            headers: {},
            method: 'POST',
            path: '/mcp',
            body: { jsonrpc: '2.0', method: 'ping', id: 1 },
        } as never
        const res = {
            headersSent: false,
            status: () => res,
            json: () => res,
        } as never

        await requestContextStorage.run({ agentHealing: false }, async () => {
            handler(req, res, () => undefined)
            await new Promise<void>((r) => setTimeout(r, 10))
        })

        expect(observedAgentHealing).toBe(false)
    })

    it('M2: exportEntriesToMarkdown rejects case-variant os.tmpdir() paths', async () => {
        const caseVariantTmp =
            process.platform === 'win32'
                ? path.join(os.tmpdir().toUpperCase(), `mj-exp-${randomUUID()}`)
                : path.join(os.tmpdir(), `mj-exp-${randomUUID()}`)
        await expect(exportEntriesToMarkdown([], caseVariantTmp, [os.tmpdir()])).rejects.toThrow()
    })

    it('M3: healCodeModeScript preserves valid concatenated template call args when other syntax triggers healing', () => {
        const src = 'const x = "ok";\nconst r = await mj.core.createEntry(`a` + x + `b`);\nreturn { content: `unclosed ${x` }'
        const healed = healCodeModeScript(src)
        expect(healed).toContain('mj.core.createEntry(`a` + x + `b`)')
    })

    it('M4: scripts/check-orphans.mjs fails closed on blank CLI database path', () => {
        let failed = false
        try {
            execFileSync('node', ['scripts/check-orphans.mjs', '   '], {
                cwd: process.cwd(),
                encoding: 'utf8',
                stdio: 'pipe',
            })
        } catch {
            failed = true
        }
        expect(failed).toBe(true)
    })

    it('L1: anchor path normalizers reject superscript Win32 device digits and trailing dots/spaces', () => {
        for (const bad of ['COM\u00b9', 'LPT\u00b2.txt', 'CON .txt', 'src/foo.', 'src/bar /baz.ts']) {
            expect(() => normalizeSearchAnchorPath(bad)).toThrow()
            expect(normalizeAnchorFilePath(bad)).toBeNull()
        }
        expect(normalizeSearchAnchorPath('src/core.ts:42')).toBe('src/core.ts:42')
        expect(normalizeAnchorFilePath('src/core.ts:42')).toBe('src/core.ts')
    })

    it('L5: postProcessNormalizedKeys merges commits into plain-object auto_context without overwriting', () => {
        const record: Record<string, unknown> = {
            auto_context: { branch: 'main' },
            commits: ['abc1234'],
        }
        postProcessNormalizedKeys(record)
        expect(record['auto_context']).toEqual({ branch: 'main', commits: ['abc1234'] })
        expect('commits' in record).toBe(false)
    })

    it('L7: normalizeCliArgv treats trailing value-taking short flag in a combined cluster as expecting a value', () => {
        const prog = new Command()
        prog.option('-v, --verbose', 'verbose')
        prog.option('-q, --query <q>', 'query')
        const normalized = normalizeCliArgv(['node', 'cli.js', '-vq', '--my_val', '--log_level', 'info'], prog)
        expect(normalized).toEqual(['node', 'cli.js', '-vq', '--my_val', '--log-level', 'info'])
        vi.restoreAllMocks()
    })

    it('L8: scripts/encrypt-db.ts rejects whitespace-only --in or --out', () => {
        let stderr = ''
        let failed = false
        try {
            execFileSync(
                'node',
                ['node_modules/tsx/dist/cli.mjs', 'scripts/encrypt-db.ts', '--in', '   ', '--out', 'out.db'],
                {
                    cwd: process.cwd(),
                    env: { ...process.env, DB_ENCRYPTION_KEY: 'test-secret' },
                    encoding: 'utf8',
                    stdio: 'pipe',
                }
            )
        } catch (err: unknown) {
            failed = true
            if (typeof err === 'object' && err !== null && 'stderr' in err && typeof err.stderr === 'string') {
                stderr = err.stderr
            }
        }
        expect(failed).toBe(true)
        expect(stderr).toContain('Usage:')
    })

    it('Pass 2 L2: applyGithubAndBackupInterceptions promotes journal_content -> entry_content without text/message/description', () => {
        const res = applyGithubAndBackupInterceptions('create_github_issue_with_entry', [
            { title: 't', journal_content: 'body' },
        ])
        expect('args' in res).toBe(true)
        if ('args' in res) {
            expect(res.args[0]).toEqual({ title: 't', entry_content: 'body' })
        }
    })
})
