/**
 * [INTENT] Regression tests for slug-equivalent project registry conflict checks
 * (`register_project`, `update_project`, `filterValidDiskRegistry`) and fail-closed
 * `MEMORY_JOURNAL_CONFIG` ENOENT handling in `scripts/backfill-audit-runs.ts`.
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { ToolContext } from '../../src/types/index.js'
import { checkRegisterProjectConflicts } from '../../src/handlers/tools/admin/project-mutation-helpers.js'
import {
    applyDefaultsChange,
    filterValidDiskRegistry,
    omitRegistryEntries,
    validateUpdateProjectInputs,
} from '../../src/handlers/tools/admin/project-registry-merge.js'
import { findProjectNumberConflict } from '../../src/utils/project-registry-guards.js'
import type { RegistryMap } from '../../src/handlers/tools/admin/project-read-tools.js'

const execFileAsync = promisify(execFile)

function makeMockContext(): ToolContext {
    return {} as unknown as ToolContext
}

describe('audit-trust registry slug conflict & backfill env config regressions', () => {
    describe('checkRegisterProjectConflicts', () => {
        it('rejects slug-equivalent names (my_repo vs my-repo) with CONFLICT', () => {
            const visibleMerged: RegistryMap = {
                'my-repo': { path: '/tmp/my-repo', project_number: 1 },
            }

            const result = checkRegisterProjectConflicts(
                'my_repo',
                2,
                {},
                {},
                visibleMerged,
                false,
                makeMockContext()
            )

            expect(result).toBeDefined()
            expect(result?.['success']).toBe(false)
            expect(result?.['code']).toBe('CONFLICT')
            expect(String(result?.['error'] ?? '')).toContain('my-repo')
        })

        it('allows exact-key re-registration for idempotency', () => {
            const visibleMerged: RegistryMap = {
                'my-repo': { path: '/tmp/my-repo', project_number: 1 },
            }

            const result = checkRegisterProjectConflicts(
                'my-repo',
                1,
                {},
                {},
                visibleMerged,
                false,
                makeMockContext()
            )

            expect(result).toBeUndefined()
        })
    })

    describe('validateUpdateProjectInputs', () => {
        it('rejects renaming other-repo to slug-equivalent my_repo when my-repo exists', () => {
            const mergedRegistry: RegistryMap = {
                'my-repo': { path: '/tmp/my-repo', project_number: 1 },
                'other-repo': { path: '/tmp/other-repo', project_number: 2 },
            }

            const result = validateUpdateProjectInputs(
                { name: 'other-repo', new_name: 'my_repo' },
                mergedRegistry,
                undefined,
                mergedRegistry
            )

            expect(result.error).toBeDefined()
            expect(result.error?.['success']).toBe(false)
            expect(result.error?.['code']).toBe('CONFLICT')
            expect(String(result.error?.['error'] ?? '')).toContain('my-repo')
        })

        it('allows in-place self-rename between slug-equivalent forms (my-repo -> my_repo)', () => {
            const mergedRegistry: RegistryMap = {
                'my-repo': { path: '/tmp/my-repo', project_number: 1 },
            }

            const result = validateUpdateProjectInputs(
                { name: 'my-repo', new_name: 'my_repo' },
                mergedRegistry,
                undefined,
                mergedRegistry
            )

            expect(result.error).toBeUndefined()
            expect(result.resolvedName).toBe('my-repo')
            expect(result.targetName).toBe('my_repo')
        })
    })

    describe('filterValidDiskRegistry', () => {
        it('deduplicates slug-equivalent keys deterministically (keeps first entry)', () => {
            const raw: RegistryMap = {
                'my-repo': { path: '', project_number: 1 },
                my_repo: { path: '', project_number: 2 },
                'distinct-repo': { path: '', project_number: 3 },
            }

            const filtered = filterValidDiskRegistry(raw, undefined, true)
            expect(filtered).toBeDefined()
            expect(Object.keys(filtered ?? {})).toEqual(['my-repo', 'distinct-repo'])
        })
    })

    describe('omitRegistryEntries, applyDefaultsChange & findProjectNumberConflict', () => {
        it('omits slug-equivalent sibling keys in omitRegistryEntries', () => {
            const registry: RegistryMap = {
                'my-repo': { path: '/tmp/a', project_number: 1 },
                my_repo: { path: '/tmp/b', project_number: 2 },
                'keep-me': { path: '/tmp/c', project_number: 3 },
            }

            const result = omitRegistryEntries(registry, ['my-repo'])
            expect(Object.keys(result)).toEqual(['keep-me'])

            const exactResult = omitRegistryEntries(registry, ['my-repo'], [], true)
            expect(Object.keys(exactResult)).toEqual(['my_repo', 'keep-me'])
        })

        it('trims change.from when matching defaults in applyDefaultsChange', () => {
            const target: {
                defaultWorkspaceId?: string | undefined
                defaultProjectNumber?: number | undefined
            } = { defaultWorkspaceId: 'my-repo', defaultProjectNumber: 1 }

            const changed = applyDefaultsChange(target, {
                from: '  my-repo  ',
                to: 'renamed-repo',
                projectNumber: 1,
            })
            expect(changed).toBe(true)
            expect(target.defaultWorkspaceId).toBe('renamed-repo')
        })

        it('detects legacy id conflicts in findProjectNumberConflict', () => {
            const registry = {
                'legacy-repo': { path: '/tmp/legacy', id: 7 },
            }

            expect(findProjectNumberConflict(registry, 7, ['other-repo'])).toBe('legacy-repo')
            expect(findProjectNumberConflict(registry, 7, ['legacy-repo'])).toBeUndefined()
        })
    })

    describe('scripts/backfill-audit-runs.ts', () => {
        it('fails closed when MEMORY_JOURNAL_CONFIG points to a missing file and --config is omitted', async () => {
            const tmpDir = fs.mkdtempSync(
                path.join(os.tmpdir(), `mj-backfill-env-${crypto.randomUUID()}-`)
            )
            const missingConfig = path.join(tmpDir, 'nonexistent-config.json')
            const tsxCli = path.resolve(
                process.cwd(),
                'node_modules',
                'tsx',
                'dist',
                'cli.mjs'
            )
            const scriptPath = path.resolve(process.cwd(), 'scripts', 'backfill-audit-runs.ts')

            try {
                let failed = false
                let combinedOutput = ''
                try {
                    const { stdout, stderr } = await execFileAsync(
                        process.execPath,
                        [tsxCli, scriptPath],
                        {
                            cwd: process.cwd(),
                            timeout: 45_000,
                            windowsHide: true,
                            env: {
                                ...process.env,
                                MEMORY_JOURNAL_CONFIG: missingConfig,
                                DB_ENCRYPTION_KEY: '',
                                MJ_DB_ENCRYPTION_KEY: '',
                            },
                        }
                    )
                    combinedOutput = `${stdout}\n${stderr}`
                } catch (err: unknown) {
                    failed = true
                    const execErr = err as {
                        stdout?: string
                        stderr?: string
                        message?: string
                    }
                    combinedOutput = `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}\n${execErr.message ?? ''}`
                }

                expect(failed).toBe(true)
                expect(combinedOutput).toContain('Config file not found')
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true })
            }
        }, 60_000)
    })
})
