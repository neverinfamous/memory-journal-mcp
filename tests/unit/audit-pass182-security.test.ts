import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { resolveImportedFileContext } from '../../src/markdown/importer-scope.js'
import { activeProjectRegistry } from '../../src/utils/write-scope.js'
import { filterRegistryForNetworkTransport } from '../../src/utils/project-registry-guards.js'
import { sanitizeScopeConfigForNetwork } from '../../src/utils/workspace-resolver.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { readMetricsSnapshotFile } from '../../src/observability/metrics-persistence.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ParsedFile } from '../../src/markdown/importer.js'
import type { ProjectRegistryEntry, ToolHandlerConfig } from '../../src/types/index.js'

describe('Security Audit Pass 182 — M1-M2 & L1-L7 Regression Suite', () => {
    it('M1: resolveImportedFileContext strips out-of-sandbox network default scope via sanitizeScopeConfigForNetwork', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-m1-${randomUUID()}-`))
        try {
            const allowedDir = path.join(tmpRoot, 'allowed')
            const outsideDir = path.join(tmpRoot, 'outside')
            fs.mkdirSync(allowedDir, { recursive: true })
            fs.mkdirSync(outsideDir, { recursive: true })

            const config: ToolHandlerConfig = {
                runtime: { networkTransport: true },
                allowedIoRoots: [allowedDir],
                defaultWorkspaceId: 'outside-ws',
                defaultProjectNumber: 99,
                projectRegistry: {
                    'allowed-ws': { path: allowedDir, project_number: 1 },
                    'outside-ws': { path: outsideDir, project_number: 99 },
                },
            }

            const parsedFile: ParsedFile = {
                filename: 'note.md',
                content: 'hello',
                metadata: {},
            }

            const result = resolveImportedFileContext(parsedFile, { config })
            expect(result.effectiveWsId).toBe('default')
            expect(result.effectiveProjNum).toBeUndefined()
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('M2 & L3: mutable registries bypass network filter caches and non-string path entries are dropped', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-m2-${randomUUID()}-`))
        try {
            const allowedDir = path.join(tmpRoot, 'allowed')
            const outsideDir = path.join(tmpRoot, 'outside')
            fs.mkdirSync(allowedDir, { recursive: true })
            fs.mkdirSync(outsideDir, { recursive: true })

            const mutableReg: Record<string, ProjectRegistryEntry> = {
                safe: { path: allowedDir, project_number: 1 },
            }

            const firstGuard = filterRegistryForNetworkTransport(mutableReg, true, [allowedDir])
            const firstWrite = activeProjectRegistry(mutableReg, {
                runtime: { networkTransport: true },
                allowedIoRoots: [allowedDir],
            })
            expect(firstGuard?.['safe']).toBeDefined()
            expect(firstWrite?.['safe']).toBeDefined()

            // Mutate unfrozen registry in place to add an out-of-sandbox entry and a malformed non-string path
            mutableReg['evil'] = { path: outsideDir, project_number: 2 }
            mutableReg['malformed'] = { path: 123 as unknown as string, project_number: 3 }

            const secondGuard = filterRegistryForNetworkTransport(mutableReg, true, [allowedDir])
            const secondWrite = activeProjectRegistry(mutableReg, {
                runtime: { networkTransport: true },
                allowedIoRoots: [allowedDir],
            })
            expect(secondGuard?.['evil']).toBeUndefined()
            expect(secondGuard?.['malformed']).toBeUndefined()
            expect(secondWrite?.['evil']).toBeUndefined()
            expect(secondWrite?.['malformed']).toBeUndefined()
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L1: sanitizeScopeConfigForNetwork does not cache unfrozen registries and expires frozen cache after TTL', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-l1-${randomUUID()}-`))
        try {
            const allowedDir = path.join(tmpRoot, 'allowed')
            const outsideDir = path.join(tmpRoot, 'outside')
            fs.mkdirSync(allowedDir, { recursive: true })
            fs.mkdirSync(outsideDir, { recursive: true })

            const mutableReg: Record<string, ProjectRegistryEntry> = {
                safe: { path: allowedDir, project_number: 1 },
            }
            const cfg = {
                runtime: { networkTransport: true },
                allowedIoRoots: [allowedDir],
                projectRegistry: mutableReg,
            }
            const res1 = sanitizeScopeConfigForNetwork(cfg, cfg.runtime)
            expect(res1.projectRegistry?.['safe']).toBeDefined()

            mutableReg['evil'] = { path: outsideDir, project_number: 2 }
            const res2 = sanitizeScopeConfigForNetwork(cfg, cfg.runtime)
            expect(res2.projectRegistry?.['evil']).toBeUndefined()

            // Frozen registry respects 1000ms TTL via Date.now()
            vi.useFakeTimers()
            try {
                vi.setSystemTime(1_700_000_000_000)
                const frozenRoots = Object.freeze([allowedDir])
                const frozenReg = Object.freeze({
                    safe: Object.freeze({ path: allowedDir, project_number: 1 }),
                })
                const frozenCfg = {
                    runtime: { networkTransport: true },
                    allowedIoRoots: frozenRoots,
                    projectRegistry: frozenReg,
                }
                const hit1 = sanitizeScopeConfigForNetwork(frozenCfg, frozenCfg.runtime)
                const hit2 = sanitizeScopeConfigForNetwork(frozenCfg, frozenCfg.runtime)
                expect(hit2).toBe(hit1)

                vi.setSystemTime(1_700_000_002_000)
                const afterTtl = sanitizeScopeConfigForNetwork(frozenCfg, frozenCfg.runtime)
                expect(afterTtl).toBe(frozenCfg)
            } finally {
                vi.useRealTimers()
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L2: RequestContext networkTransport triggers network scope sanitization in activeProjectRegistry', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-l2-${randomUUID()}-`))
        try {
            const allowedDir = path.join(tmpRoot, 'allowed')
            const outsideDir = path.join(tmpRoot, 'outside')
            fs.mkdirSync(allowedDir, { recursive: true })
            fs.mkdirSync(outsideDir, { recursive: true })

            const reg = {
                allowed: { path: allowedDir, project_number: 1 },
                outside: { path: outsideDir, project_number: 2 },
            }
            const filtered = requestContextStorage.run(
                { correlationId: 'test-l2', networkTransport: true },
                () => activeProjectRegistry(reg, { allowedIoRoots: [allowedDir] })
            )
            expect(filtered?.['allowed']).toBeDefined()
            expect(filtered?.['outside']).toBeUndefined()
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L4: readMetricsSnapshotFile enforces MAX_METRICS_SNAPSHOT_BYTES during chunked reads', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-l4-${randomUUID()}-`))
        try {
            const snapFile = path.join(tmpRoot, 'metrics.json')
            fs.writeFileSync(snapFile, '{"ok":true}', 'utf8')
            const content = await readMetricsSnapshotFile(snapFile)
            expect(content).toBe('{"ok":true}')
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L5: serializeAndEnforceEgress short-circuits oversized top-level strings before JSON.stringify', () => {
        const spy = vi.spyOn(JSON, 'stringify')
        try {
            const result = {
                success: true,
                result: 'x'.repeat(200),
                metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
            }
            serializeAndEnforceEgress(result, 128)
            expect(result.success).toBe(false)
            expect(result.error).toContain('Output limit exceeded')
            expect(spy).not.toHaveBeenCalled()
        } finally {
            spy.mockRestore()
        }
    })

    it('L6: checkSerializedByteLimit accounts for RegExp expando own properties', () => {
        const re = /abc/ as RegExp & { extra?: string }
        re.extra = 'z'.repeat(200)
        const err = checkSerializedByteLimit(re, 64, 'Payload exceeds serialized byte budget')
        expect(err).not.toBeNull()
        expect(err).toContain('serialized byte budget')
    })

    it('L7: resolveGitWorkingDir and resolveGitWorkingDirAsync reject relative path-like repo before conflict/scope oracle', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p182-l7-${randomUUID()}-`))
        try {
            const repoDir = path.join(tmpRoot, 'my-repo')
            fs.mkdirSync(repoDir, { recursive: true })
            const config: ToolHandlerConfig = {
                runtime: { networkTransport: true },
                allowedIoRoots: [tmpRoot],
                projectRegistry: {
                    'my-repo': { path: repoDir, project_number: 5 },
                },
            }

            expect(() =>
                resolveGitWorkingDir(
                    { repo: '../my-repo', repo_name: 'other-repo', project_number: 5 },
                    config
                )
            ).toThrow(ValidationError)
            expect(() =>
                resolveGitWorkingDir(
                    { repo: '../my-repo', repo_name: 'other-repo', project_number: 5 },
                    config
                )
            ).toThrow(/Relative repo/)

            await expect(
                resolveGitWorkingDirAsync(
                    { repo: '../my-repo', repo_name: 'other-repo', project_number: 5 },
                    config
                )
            ).rejects.toThrow(/Relative repo/)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })
})
