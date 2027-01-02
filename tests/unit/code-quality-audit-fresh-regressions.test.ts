/**
 * Regression tests for verified defects fixed during the fresh 20-partition
 * adversarial code-quality audit.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ConfigurationError } from '../../src/types/errors.js'
import {
    parseToolFilter,
    calculateTokenSavings,
    getFilterSummary,
} from '../../src/filtering/tool-filter.js'
import { AuthorizationServerDiscovery } from '../../src/auth/authorization-server-discovery.js'
import { TokenValidator } from '../../src/auth/token-validator.js'
import { startSessionSweeper } from '../../src/transports/http/server/protocol-route-handlers.js'
import type { McpRouteState } from '../../src/transports/http/server/protocol-route-handlers.js'
import { extractProjectRegistryNamedProject } from '../../src/audit/audit-project-registry-scope.js'
import { CodeModeSecurityManager } from '../../src/codemode/security.js'
import { normalizeExecuteCodeAliases } from '../../src/codemode/normalizers/execute-code-aliases.js'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import { compactOversizedResult } from '../../src/codemode/worker/result-compactor.js'
import { parseRepoSlug } from '../../src/handlers/tools/github/repo-scope-helpers.js'
import { RepositoryManager } from '../../src/github/github-integration/repository.js'
import { isSafeLastModifiedTimestamp } from '../../src/handlers/resources/team.js'
import { searchDirectory } from '../../src/handlers/tools/core/dummy-healing/directory-search.js'

describe('Fresh code-quality audit regressions', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it('strips prototype-pollution keys from ConfigurationError details even without cause', () => {
        const raw = JSON.parse('{"__proto__":{"polluted":1},"k":"v"}') as Record<string, unknown>
        const err = new ConfigurationError('bad config', raw)
        expect(err.details).toBeDefined()
        expect(Object.hasOwn(err.details as object, '__proto__')).toBe(false)
        expect(err.details?.['k']).toBe('v')
    })

    it('ignores unknown tool tokens in getFilterSummary and clamps calculateTokenSavings', () => {
        const cfg = parseToolFilter('full,unknown_fake_tool_1,unknown_fake_tool_2')
        const summary = getFilterSummary(cfg)
        expect(summary).toContain('(0% reduction)')
        expect(calculateTokenSavings(10, 15)).toEqual({ reduction: 0, savedTokens: 0 })
        expect(calculateTokenSavings(10, -2)).toEqual({ reduction: 100, savedTokens: 1500 })
    })

    it('validates AuthorizationServerDiscovery and TokenValidator numeric options', () => {
        expect(
            () =>
                new AuthorizationServerDiscovery({
                    authServerUrl: 'https://auth.example.com',
                    cacheTtl: Number.NaN,
                })
        ).toThrow(/cacheTtl/)
        expect(
            () =>
                new AuthorizationServerDiscovery({
                    authServerUrl: 'https://auth.example.com',
                    timeout: -1,
                })
        ).toThrow(/timeout/)
        expect(
            () =>
                new TokenValidator({
                    jwksUri: 'https://auth.example.com/.well-known/jwks.json',
                    issuer: 'https://auth.example.com',
                    audience: 'api',
                    jwksCacheTtl: Number.NaN,
                })
        ).toThrow(/jwksCacheTtl/)
        expect(
            () =>
                new TokenValidator({
                    jwksUri: 'https://auth.example.com/.well-known/jwks.json',
                    issuer: 'https://auth.example.com',
                    audience: 'api',
                    clockTolerance: -5,
                })
        ).toThrow(/clockTolerance/)
    })

    it('re-anchors idle session activity when clock steps backwards', () => {
        vi.useFakeTimers()
        const start = new Date('2026-12-30T12:00:00Z').getTime()
        vi.setSystemTime(start)
        const state = {
            sessionLastActivity: new Map<string, number>([['sid-1', start + 60_000]]),
            sseTransports: new Map(),
            httpTransports: new Map(),
            sessionOwners: new Map(),
            sessionEventStores: new Map(),
        } as unknown as McpRouteState

        const timer = startSessionSweeper(state)
        try {
            vi.advanceTimersByTime(60_000)
            // Backwards clock jump should re-anchor lastActive to now (start + 60_000)
            expect(state.sessionLastActivity.get('sid-1')).toBe(start + 60_000)
            vi.setSystemTime(start + 10_000)
            vi.advanceTimersByTime(60_000)
            expect(state.sessionLastActivity.has('sid-1')).toBe(true)
        } finally {
            clearInterval(timer)
        }
    })

    it('classifies #0, +5, and #-5 as numeric project values in audit scope extraction', () => {
        expect(extractProjectRegistryNamedProject({ project: '#0' })).toEqual({ kind: 'invalid' })
        expect(extractProjectRegistryNamedProject({ project: '+5' })).toEqual({ kind: 'invalid' })
        expect(extractProjectRegistryNamedProject({ project: '#-5' })).toEqual({ kind: 'invalid' })
    })

    it('reports distinct 25,000-element structural limit error before byte-size limit', () => {
        const mgr = new CodeModeSecurityManager({ maxResultSize: 100 * 1024 })
        const bigElements = {
            items: Array.from({ length: 26 }, () => Array.from({ length: 1000 }, () => 1)),
        }
        const res = mgr.validateResultSize(bigElements)
        expect(res.valid).toBe(false)
        expect(res.errors[0]).toContain('25,000 elements')
        expect(res.errors[0]).not.toContain('101 KB returned')
    })

    it('does not throw raw TypeError on BigInt or circular structured payloads in normalizeExecuteCodeAliases', () => {
        const circular: Record<string, unknown> = { action: 'run' }
        circular['self'] = circular
        expect(() => normalizeExecuteCodeAliases(circular)).not.toThrow()
        expect(circular['code']).toBeUndefined()

        const withBigInt: Record<string, unknown> = { action: 'run', n: 1n }
        expect(() => normalizeExecuteCodeAliases(withBigInt)).not.toThrow()
        expect(withBigInt['code']).toBeUndefined()
    })

    it('caps resolvedCache in buildWorkerApiProxyCore when healingEnabled is true', () => {
        const proxy = buildWorkerApiProxyCore(
            async () => ({ success: true }),
            { core: ['create_entry'] },
            undefined,
            false,
            undefined,
            false,
            true
        )
        const core = proxy['core'] as Record<string, unknown>
        for (let i = 0; i < 400; i++) {
            expect(typeof core[`unknown_method_${String(i)}`]).toBe('function')
        }
    })

    it('reserves 2 keys for name and message when compacting Error objects', () => {
        const err = new Error('boom')
        const extra = err as unknown as Record<string, unknown>
        for (let i = 0; i < 100; i++) {
            extra[`k${String(i)}`] = i
        }
        const compacted = compactOversizedResult(err, 1024) as Record<string, unknown>
        expect(compacted['name']).toBe('Error')
        expect(compacted['message']).toBe('boom')
        expect(compacted['_omitted_keys_count']).toBe(2)
    })

    it('rejects ssh:// URLs with embedded passwords in repo-scope-helpers', () => {
        const res = parseRepoSlug('ssh://git:secret@github.com/owner/repo.git')
        expect(res).toEqual({
            invalidPath: true,
            rawInput: 'ssh://git:secret@github.com/owner/repo.git',
        })
    })

    it('parses mixed-case git@GitHub.com SCP SSH remotes in RepositoryManager', () => {
        const repo = new RepositoryManager({} as never)
        const parsed = (
            repo as unknown as {
                parseRemoteUrl: (u: string) => { owner: string | null; repo: string | null }
            }
        ).parseRemoteUrl('git@GitHub.com:owner/repo.git')
        expect(parsed).toEqual({ owner: 'owner', repo: 'repo' })
    })

    it('rejects invalid calendar and timezone-offset timestamps in isSafeLastModifiedTimestamp', () => {
        expect(isSafeLastModifiedTimestamp('2026-12-30T12:00:00Z')).toBe(true)
        expect(isSafeLastModifiedTimestamp('2026-02-31T99:99:99+25:99')).toBe(false)
        expect(isSafeLastModifiedTimestamp('2026-02-30T10:00:00Z')).toBe(false)
    })

    it('skips files larger than MAX_GREP_FILE_BYTES during sync searchDirectory', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-grep-${crypto.randomUUID()}-`))
        try {
            const smallFile = path.join(tmpDir, 'small.txt')
            const largeFile = path.join(tmpDir, 'large.txt')
            fs.writeFileSync(smallFile, 'needle in small file\n', 'utf8')
            fs.writeFileSync(largeFile, 'needle ' + 'a'.repeat(2 * 1024 * 1024 + 64), 'utf8')
            const matches = searchDirectory(tmpDir, 'needle', {})
            expect(matches.length).toBe(1)
            expect(matches[0]?.file).toBe(smallFile)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
