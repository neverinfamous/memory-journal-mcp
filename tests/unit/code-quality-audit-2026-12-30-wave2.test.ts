/**
 * Regression tests for fresh full-repo code-quality audit (2026-12-30 wave 2).
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { BackupManager } from '../../src/database/sqlite-adapter/backup.js'
import { ValidationError } from '../../src/types/errors.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import {
    getRpcExecutionOverrides,
    runWithRpcExecutionOverrides,
} from '../../src/codemode/rpc-context.js'
import { getWorkerScriptPath } from '../../src/codemode/worker-sandbox-helpers.js'
import { loadProjectRegistryFromConfig } from '../../src/utils/workspace-resolver-registry.js'
import { assertNoConflictingCliAliases } from '../../src/cli/commands/entry-option-aliases.js'
import {
    TeamGetRecentSchema,
    TeamGetRecentSchemaMcp,
} from '../../src/handlers/tools/team/schemas/core-search-schemas.js'

const BASE_LIFECYCLE_OPTIONS = {
    archiveOlderThanDays: 30,
    pruneOlderThanDays: 90,
    hardDeleteOlderThanDays: 180,
    importanceThreshold: 0.25,
    excludeTags: [],
}

describe('code-quality audit 2026-12-30 wave 2', () => {
    const tempDirs: string[] = []

    afterEach(() => {
        vi.restoreAllMocks()
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
        tempDirs.push(dir)
        return dir
    }

    it('rejects non-finite and negative lifecycle thresholds in buildCandidateQueries', () => {
        const badValues = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, -1]
        const fields = [
            'archiveOlderThanDays',
            'pruneOlderThanDays',
            'hardDeleteOlderThanDays',
            'importanceThreshold',
        ] as const

        for (const field of fields) {
            for (const bad of badValues) {
                expect(() =>
                    buildCandidateQueries({
                        ...BASE_LIFECYCLE_OPTIONS,
                        [field]: bad,
                    })
                ).toThrow(ValidationError)
            }
        }

        const valid = buildCandidateQueries(BASE_LIFECYCLE_OPTIONS)
        expect(valid.hardDelete.sql.length).toBeGreaterThan(0)
    })

    it('writes a metrics path queued during an in-flight drain without losing it', async () => {
        const dir = makeTempDir('mj-metrics-race-')
        const firstPath = path.join(dir, 'first.json')
        const secondPath = path.join(dir, 'second.json')
        const metrics = new MetricsAccumulator()
        metrics.record({
            toolName: 'test_tool',
            durationMs: 1,
            inputTokens: 0,
            outputTokens: 0,
            isError: false,
        })

        const firstPromise = metrics.saveToFile(firstPath)
        const secondPromise = metrics.saveToFile(secondPath)
        await Promise.all([firstPromise, secondPromise])

        expect(fs.existsSync(firstPath)).toBe(true)
        expect(fs.existsSync(secondPath)).toBe(true)
    })

    it('re-validates frozen registry entries after SANITIZED_REGISTRY_CACHE TTL expires', () => {
        const dir = makeTempDir('mj-registry-ttl-')
        const projectDir = path.join(dir, 'proj')
        const configPath = path.join(dir, 'config.json')
        fs.mkdirSync(projectDir)
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                projectRegistry: {
                    'sample-ws': {
                        path: projectDir,
                        project_number: 42,
                    },
                },
            }),
            'utf8'
        )

        const origEnv = process.env['MEMORY_JOURNAL_CONFIG']
        const origNodeEnv = process.env['NODE_ENV']
        const origVitest = process.env['VITEST']
        let now = 10_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = configPath
            process.env['NODE_ENV'] = 'production'
            delete process.env['VITEST']
            const initial = loadProjectRegistryFromConfig()
            expect(initial?.['sample-ws']?.project_number).toBe(42)

            // Replace the registered directory with a regular file; inside TTL it stays cached.
            fs.rmSync(projectDir, { recursive: true, force: true })
            fs.writeFileSync(projectDir, 'not-a-dir', 'utf8')
            now += 500
            const cached = loadProjectRegistryFromConfig()
            expect(cached?.['sample-ws']?.project_number).toBe(42)

            // Once TTL (1,000 ms) elapses, re-validation drops the invalid entry.
            now += 1_000
            const revalidated = loadProjectRegistryFromConfig()
            expect(revalidated?.['sample-ws']).toBeUndefined()
        } finally {
            if (origEnv === undefined) {
                delete process.env['MEMORY_JOURNAL_CONFIG']
            } else {
                process.env['MEMORY_JOURNAL_CONFIG'] = origEnv
            }
            if (origNodeEnv === undefined) {
                delete process.env['NODE_ENV']
            } else {
                process.env['NODE_ENV'] = origNodeEnv
            }
            if (origVitest === undefined) {
                delete process.env['VITEST']
            } else {
                process.env['VITEST'] = origVitest
            }
        }
    })

    it('caches and returns backups in BackupManager.listBackups after dead-branch cleanup', () => {
        const backupsDir = makeTempDir('mj-backup-list-')
        const dbFile = path.join(backupsDir, 'snap-1.db')
        fs.writeFileSync(dbFile, 'sqlite-bytes', 'utf8')

        const now = Date.now()
        const manager = new BackupManager({
            getDbPath: () => path.join(backupsDir, 'main.db'),
            getBackupsDir: () => backupsDir,
        } as never)

        vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
        const readDiskSpy = vi.spyOn(
            manager as unknown as { readBackupEntriesFromDisk: (...args: unknown[]) => unknown[] },
            'readBackupEntriesFromDisk'
        )
        const first = manager.listBackups()
        expect(first.map((b) => b.filename)).toEqual(['snap-1.db'])
        expect(readDiskSpy).toHaveBeenCalledTimes(1)

        const second = manager.listBackups()
        expect(second.map((b) => b.filename)).toEqual(['snap-1.db'])
        expect(readDiskSpy).toHaveBeenCalledTimes(1)
    })

    it('preserves non-wildcard workspace monotonicity and ignores wildcard in runWithRpcExecutionOverrides', async () => {
        await runWithRpcExecutionOverrides({ workspaceId: '*' }, async () => {
            expect(getRpcExecutionOverrides()?.workspaceId).toBeUndefined()
            await runWithRpcExecutionOverrides({ workspaceId: 'repo-a', projectNumber: 7 }, async () => {
                expect(getRpcExecutionOverrides()).toEqual({ workspaceId: 'repo-a', projectNumber: 7 })
                await runWithRpcExecutionOverrides({ workspaceId: '*' }, async () => {
                    expect(getRpcExecutionOverrides()).toEqual({ workspaceId: 'repo-a', projectNumber: 7 })
                })
            })
        })
    })

    it('resolves getWorkerScriptPath relative to src/codemode regardless of process.cwd()', () => {
        const repoRoot = path.join(os.tmpdir(), 'fake-repo-root')
        const fakeModulePath = path.join(repoRoot, 'src', 'codemode', 'worker-sandbox.ts')
        const expected = path.resolve(repoRoot, 'dist', 'worker-script.js')

        expect(getWorkerScriptPath(pathToFileURL(fakeModulePath).href)).toBe(expected)
    })

    it('re-validates frozen registry entries on backwards clock skew', () => {
        const dir = makeTempDir('mj-registry-skew-')
        const projectDir = path.join(dir, 'proj')
        const configPath = path.join(dir, 'config.json')
        fs.mkdirSync(projectDir)
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                projectRegistry: {
                    'skew-ws': {
                        path: projectDir,
                        project_number: 43,
                    },
                },
            }),
            'utf8'
        )

        const origEnv = process.env['MEMORY_JOURNAL_CONFIG']
        const origNodeEnv = process.env['NODE_ENV']
        const origVitest = process.env['VITEST']
        let now = 50_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = configPath
            process.env['NODE_ENV'] = 'production'
            delete process.env['VITEST']
            expect(loadProjectRegistryFromConfig()?.['skew-ws']?.project_number).toBe(43)

            fs.rmSync(projectDir, { recursive: true, force: true })
            fs.writeFileSync(projectDir, 'not-a-dir', 'utf8')
            // Move clock backwards before cachedAt -> must re-validate and drop entry.
            now = 49_999
            expect(loadProjectRegistryFromConfig()?.['skew-ws']).toBeUndefined()
        } finally {
            if (origEnv === undefined) {
                delete process.env['MEMORY_JOURNAL_CONFIG']
            } else {
                process.env['MEMORY_JOURNAL_CONFIG'] = origEnv
            }
            if (origNodeEnv === undefined) {
                delete process.env['NODE_ENV']
            } else {
                process.env['NODE_ENV'] = origNodeEnv
            }
            if (origVitest === undefined) {
                delete process.env['VITEST']
            } else {
                process.env['VITEST'] = origVitest
            }
        }
    })

    it('normalizes numeric CLI aliases identically after flattening normalizeAliasValue', () => {
        expect(() => assertNoConflictingCliAliases({ impact: -0, impactScore: 0 })).not.toThrow()
        expect(() => assertNoConflictingCliAliases({ impact: '0.50', impactScore: 0.5 })).not.toThrow()
        expect(() =>
            assertNoConflictingCliAliases({ impact: 'not-a-number', impactScore: 'not-a-number' })
        ).not.toThrow()
        expect(() =>
            assertNoConflictingCliAliases({ impact: '1'.repeat(400), impactScore: '1'.repeat(400) })
        ).not.toThrow()
        expect(() => assertNoConflictingCliAliases({ impact: 0.4, impactScore: 0.8 })).toThrow(
            ValidationError
        )
    })

    it('aligns TeamGetRecentSchema.exclude_tags with StrictTagNameSchema and keeps MCP schema relaxed', () => {
        const parsed = TeamGetRecentSchema.parse({
            project_number: 5,
            exclude_tags: ['  alpha  ', 'beta'],
        })
        expect(parsed.exclude_tags).toEqual(['alpha', 'beta'])

        const hundredTags = Array.from({ length: 100 }, (_, i) => `tag-${String(i)}`)
        expect(() => TeamGetRecentSchema.parse({ project_number: 5, exclude_tags: hundredTags })).not.toThrow()
        expect(() =>
            TeamGetRecentSchema.parse({ project_number: 5, exclude_tags: [...hundredTags, 'overflow'] })
        ).toThrow()

        expect(() => TeamGetRecentSchema.parse({ project_number: 5, exclude_tags: [''] })).toThrow()
        expect(() => TeamGetRecentSchema.parse({ project_number: 5, exclude_tags: ['   '] })).toThrow()
        expect(() =>
            TeamGetRecentSchema.parse({ project_number: 5, exclude_tags: ['bad\x00tag'] })
        ).toThrow()

        // Relaxed SDK schema lets invalid tags pass through to strict handler validation.
        const mcpParsed = TeamGetRecentSchemaMcp.safeParse({
            project_number: 5,
            exclude_tags: ['   ', 'bad\x00tag'],
        })
        expect(mcpParsed.success).toBe(true)
    })
})
