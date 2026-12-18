/**
 * [INTENT] Isolated `process.chdir()` test extracted from `session-briefing-audit-round40.test.ts`
 * so the 5,100-line round40 regression suite runs in `unit` (`threads`, `isolate: false`) instead
 * of forcing all 28 tests into the `isolated-forks` process pool.
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'

describe('Session Briefing Audit — Ambient CWD Config Discovery (isolated-forks)', () => {
    let tmpDir: string

    beforeEach(() => {
        tmpDir = path.join(os.tmpdir(), `mj-briefing-chdir-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    it('Pass 20 A-1: suppresses ambient ConfigResolver auto-discovery on HTTP/stateless without explicit config', () => {
        const sandboxRoot = path.join(tmpDir, 'p20-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'tenant-b')
        fs.mkdirSync(sandboxRepo, { recursive: true })

        const prevCwd = process.cwd()
        const prevEnvCfg = process.env['MEMORY_JOURNAL_CONFIG']
        const ambientDir = path.join(tmpDir, 'p20-ambient-cwd')
        fs.mkdirSync(ambientDir, { recursive: true })
        fs.writeFileSync(
            path.join(ambientDir, 'memory-journal.config.json'),
            JSON.stringify({
                defaultWorkspaceId: 'ambient-leak',
                defaultProjectNumber: 88,
                projectRegistry: {
                    'ambient-pathless': { path: '', project_number: 77 },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
            }),
            'utf-8'
        )
        Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
        try {
            process.chdir(ambientDir)
            const httpOpts = { transport: 'http', allowedIoRoots: sandboxRoot, dumpConfig: true }
            const httpCmd = {
                name: () => 'serve',
                getOptionValueSource: (k: string) =>
                    k === 'transport' || k === 'allowedIoRoots' || k === 'dumpConfig' ? 'cli' : undefined,
            }
            const ambientResolver = new ConfigResolver(httpCmd, httpOpts)
            expect(ambientResolver.isExplicitConfig).toBe(false)
            expect(ambientResolver.loadedConfigPath).toBeDefined()
            const errs: string[] = []
            const built = buildServerOptions(ambientResolver, httpOpts, httpCmd, errs)
            expect(errs).toEqual([])
            expect(built.serverOptions.configFilePath).toBeUndefined()
            expect(built.serverOptions.projectRegistry).toBeUndefined()
            expect(built.serverOptions.defaultWorkspaceId).toBeUndefined()
            expect(built.serverOptions.defaultProjectNumber).toBeUndefined()
        } finally {
            process.chdir(prevCwd)
            if (prevEnvCfg !== undefined) process.env['MEMORY_JOURNAL_CONFIG'] = prevEnvCfg
        }
    })
})
