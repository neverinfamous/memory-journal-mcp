import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGroupApi } from '../../src/codemode/api/group-factory.js'
import { CodeModeSecurityManager } from '../../src/codemode/security.js'
import { planProjectRegistration } from '../../src/cli/commands/project-config-helper.js'
import { findFuzzyMatches } from '../../src/database/sqlite-adapter/entries/fuzzy-matcher.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import { searchDirectoryAsync } from '../../src/handlers/tools/core/dummy-healing/directory-search.js'
import {
    syncBriefingConfigIfNeeded,
    type SyncBriefingCache,
} from '../../src/server/mcp-server/tool-registration/register-tools-sync.js'
import { ConfigurationError, ValidationError } from '../../src/types/errors.js'
import { formatHandlerError } from '../../src/utils/error-helpers.js'
import type { ToolDefinition, ToolHandlerConfig } from '../../src/types/index.js'
import type { ServerContext, ServerOptions } from '../../src/server/mcp-server/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('fresh code-quality audit regressions', () => {
    it('fails closed on non-record or multi-arg Code Mode calls when healing is disabled', async () => {
        const handler = vi.fn((params: unknown) => ({ success: true, params }))
        const tool: ToolDefinition = {
            name: 'cleanup_backups',
            description: 'Cleanup backups',
            inputSchema: {},
            handler,
        }
        const api = createGroupApi('backup', [tool], undefined, false)
        const fn = api['cleanupBackups'] as (...args: unknown[]) => Promise<Record<string, unknown>>

        for (const badArgs of [[3], ['secret'], [null], [['a']], [{ keep: 2 }, { extra: 1 }]]) {
            const res = await fn(...badArgs)
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('VALIDATION_ERROR')
        }
        expect(handler).not.toHaveBeenCalled()

        const emptyRes = await fn()
        expect(emptyRes['success']).toBe(true)
        const objRes = await fn({ keep_count: 3 })
        expect(objRes['success']).toBe(true)
        expect(handler).toHaveBeenCalledTimes(2)
    })

    it('rejects slug-equivalent projectRegistry key collisions in planProjectRegistration', () => {
        const dir = makeTempDir('mj-slug-collision')
        const configPath = path.join(dir, 'memory-journal.config.json')
        const repoA = path.join(dir, 'my_app')
        const repoB = path.join(dir, 'my-app')
        fs.mkdirSync(repoA, { recursive: true })
        fs.mkdirSync(repoB, { recursive: true })
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                projectRegistry: {
                    my_app: { path: repoA, project_number: 1 },
                },
            }),
            'utf8'
        )

        expect(() =>
            planProjectRegistration({
                projectName: 'my-app',
                projectPath: repoB,
                projectNumber: 2,
                configOption: configPath,
                homeDir: dir,
                env: {},
            })
        ).toThrow(ConfigurationError)
    })

    it('refreshes syncBriefingConfigIfNeeded on network TTL expiry, backwards clock skew, unfrozen registry, and roots change', () => {
        vi.useFakeTimers()
        const baseTime = Date.parse('2026-12-30T10:00:00.000Z')
        vi.setSystemTime(baseTime)

        const frozenRegistry = Object.freeze({
            repo: Object.freeze({ path: os.tmpdir(), project_number: 1 }),
        })
        const configObj = {
            briefingConfig: {
                projectRegistry: frozenRegistry,
            },
        }
        const roots = [os.tmpdir()]
        const context = {
            configManager: { getConfig: () => configObj },
            allowedIoRoots: roots,
            runtime: { networkTransport: true },
        } as unknown as ServerContext
        const options = { transport: 'http' } as unknown as ServerOptions
        const handlerCfg = {} as ToolHandlerConfig
        const cache: SyncBriefingCache = {}

        const first = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        expect(syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)).toBe(first)

        // Advance past 1s network TTL
        vi.setSystemTime(baseTime + 1500)
        const afterTtl = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        expect(afterTtl).not.toBe(first)

        // Step clock backward past window
        vi.setSystemTime(baseTime - 5000)
        const afterBackwards = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        expect(afterBackwards).not.toBe(afterTtl)

        // Mutate allowedIoRoots contents
        roots.push(path.join(os.tmpdir(), 'sub'))
        const afterRoots = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        expect(afterRoots).not.toBe(afterBackwards)

        // Unfrozen registry always bypasses cache
        configObj.briefingConfig = {
            projectRegistry: { repo: { path: os.tmpdir(), project_number: 1 } },
        }
        const unfrozen1 = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        const unfrozen2 = syncBriefingConfigIfNeeded(context, options, handlerCfg, cache)
        expect(unfrozen2).not.toBe(unfrozen1)
    })

    it('rewrites namespace imports of mj and extra whitespace without TDZ self-binding', () => {
        const selfMj = rewriteModuleImportsAndExports(
            "import * as mj from 'memory-journal-mcp';\nreturn await mj.core.getRecentEntries();"
        )
        expect(selfMj).not.toContain('const mj = mj')
        expect(selfMj).toContain('auto-healed')

        const spaced = rewriteModuleImportsAndExports(
            "import *  as foo from 'memory-journal-mcp';\nreturn await foo.core.getRecentEntries();"
        )
        expect(spaced).toContain('const foo = mj;')
    })

    it('resets CodeModeSecurityManager rate-limit window on backwards clock skew', () => {
        vi.useFakeTimers()
        const baseTime = Date.parse('2026-12-30T10:00:00.000Z')
        vi.setSystemTime(baseTime)

        const mgr = new CodeModeSecurityManager({ maxExecutionsPerMinute: 1 })
        try {
            expect(mgr.checkRateLimit('client-a')).toBe(true)
            expect(mgr.checkRateLimit('client-a')).toBe(false)

            // Backwards clock jump > 60s window must reset the bucket instead of locking out
            vi.setSystemTime(baseTime - 120_000)
            expect(mgr.checkRateLimit('client-a')).toBe(true)
            mgr.cleanupRateLimits()
        } finally {
            mgr.dispose()
        }
    })

    it('breaks equal edit-distance ties deterministically in findFuzzyMatches', () => {
        const matches = findFuzzyMatches('autx', ['auto', 'auth'])
        expect(matches).toEqual([
            { match: 'auth', distance: 1 },
            { match: 'auto', distance: 1 },
        ])
    })

    it('sanitizes explicit suggestion strings on MemoryJournalMcpError responses', () => {
        const fakeToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234'
        const err = new ValidationError('bad input', {
            suggestion: `Retry with token ${fakeToken} from C:\\Users\\alice\\secret.txt`,
        })
        const res = formatHandlerError(err)
        expect(res.success).toBe(false)
        expect(res.suggestion).toBeDefined()
        expect(res.suggestion).not.toContain(fakeToken)
        expect(res.suggestion).toContain('[REDACTED]')
        expect(res.suggestion).not.toContain('alice')
        expect(res.suggestion).toContain('<sanitized_path>')
    })

    it('searches legitimate subdirectories whose names begin with .. (e.g. ..meta)', async () => {
        const root = makeTempDir('mj-dir-search')
        const dotDotMeta = path.join(root, '..meta')
        fs.mkdirSync(dotDotMeta, { recursive: true })
        fs.writeFileSync(path.join(dotDotMeta, 'note.txt'), 'needle_token_42\n', 'utf8')

        const matches = await searchDirectoryAsync(root, 'needle_token_42', {
            maxResults: 10,
        })
        expect(matches).toHaveLength(1)
        expect(matches[0]?.text).toContain('needle_token_42')
    })
})
