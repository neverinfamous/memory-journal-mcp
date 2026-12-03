import { describe, it, expect } from 'vitest'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/param-normalizer.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import type { ToolContext } from '../../src/types/index.js'

describe('CMS-04 REM Healing (2026-11-28)', () => {
    describe('1. get_statistics group_by synonym and dimension healing', () => {
        it('heals group_by="type" and "entry_type" to "week" in Code Mode since entriesByType is always returned', () => {
            const typeRes = applyArgInterceptions('get_statistics', [
                { workspace_id: 'memory-journal-mcp', project_number: 5, group_by: 'type' },
            ])
            expect('args' in typeRes).toBe(true)
            if ('args' in typeRes) {
                expect(typeRes.args[0]).toMatchObject({
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    group_by: 'week',
                })
            }

            const entryTypeRes = applyArgInterceptions('getStatistics', [{ group_by: 'entry_type' }])
            expect('args' in entryTypeRes).toBe(true)
            if ('args' in entryTypeRes) {
                expect(entryTypeRes.args[0]).toMatchObject({ group_by: 'week' })
            }
        })

        it('heals daily/weekly/monthly synonyms while leaving arbitrary invalid values untouched', () => {
            const dailyRes = applyArgInterceptions('get_statistics', [{ group_by: 'daily' }])
            expect('args' in dailyRes && (dailyRes.args[0] as Record<string, unknown>)['group_by']).toBe('day')

            const monthlyRes = applyArgInterceptions('get_statistics', [{ group_by: 'MONTHLY' }])
            expect('args' in monthlyRes && (monthlyRes.args[0] as Record<string, unknown>)['group_by']).toBe('month')

            const invalidRes = applyArgInterceptions('get_statistics', [{ group_by: 'invalid' }])
            expect('args' in invalidRes && (invalidRes.args[0] as Record<string, unknown>)['group_by']).toBe('invalid')
        })

        it('resolves timeframe/period synonyms accurately while preserving conflicts and non-string hints for strict validation', () => {
            const tfDaily = applyArgInterceptions('get_statistics', [{ timeframe: 'daily' }])
            expect('args' in tfDaily && tfDaily.args[0]).toEqual({ group_by: 'day' })

            const periodAll = applyArgInterceptions('get_statistics', [{ period: 'all' }])
            expect('args' in periodAll && periodAll.args[0]).toEqual({ group_by: 'month' })

            const tfInvalid = applyArgInterceptions('get_statistics', [{ timeframe: 'invalid' }])
            expect('args' in tfInvalid && tfInvalid.args[0]).toEqual({ group_by: 'invalid' })

            const conflictGroupPeriod = applyArgInterceptions('get_statistics', [
                { group_by: 'day', period: 'month' },
            ])
            expect('args' in conflictGroupPeriod && conflictGroupPeriod.args[0]).toEqual({
                group_by: 'day',
                period: 'month',
            })

            const nonStringTf = applyArgInterceptions('get_statistics', [{ timeframe: 123 }])
            expect('args' in nonStringTf && nonStringTf.args[0]).toEqual({ timeframe: 123 })
        })
    })

    describe('2. check_entry_staleness repo healing and bounded limit support', () => {
        it('strips redundant matching repo key and promotes repo to workspace_id when unset', () => {
            const redundant = applyArgInterceptions('check_entry_staleness', [
                { workspace_id: 'my-repo', project_number: 1, repo: 'my-repo', limit: 10 },
            ])
            expect('args' in redundant).toBe(true)
            if ('args' in redundant) {
                expect(redundant.args[0]).toEqual({
                    workspace_id: 'my-repo',
                    project_number: 1,
                    limit: 10,
                })
            }

            const promoted = applyArgInterceptions('checkEntryStaleness', [{ repo: 'my-repo', limit: 5 }])
            expect('args' in promoted).toBe(true)
            if ('args' in promoted) {
                expect(promoted.args[0]).toEqual({
                    workspace_id: 'my-repo',
                    limit: 5,
                })
            }
        })

        it('preserves conflicting repo key so strict validation fails closed', () => {
            const conflicting = applyArgInterceptions('check_entry_staleness', [
                { workspace_id: 'my-repo', repo: 'other-repo' },
            ])
            expect('args' in conflicting).toBe(true)
            if ('args' in conflicting) {
                expect((conflicting.args[0] as Record<string, unknown>)['repo']).toBe('other-repo')
            }
        })

        it('accepts bounded limit (1-50) in runCheckEntryStaleness and rejects out-of-range values', async () => {
            const getRecentLimits: number[] = []
            const mockDb = {
                getRecentEntries: (limit: number) => {
                    getRecentLimits.push(limit)
                    return { entries: [] }
                },
                getAnchorsByEntryIds: () => new Map(),
                updateAnchorStatus: () => undefined,
            }
            const context = {
                db: mockDb,
                config: {
                    projectRegistry: {
                        'my-repo': { path: process.cwd(), project_number: 1 },
                    },
                },
            } as unknown as ToolContext

            const ok = (await runCheckEntryStaleness(
                { workspace_id: 'my-repo', project_number: 1, limit: 10 },
                context,
                () => Promise.resolve(0)
            )) as { success: boolean; results?: unknown[] }
            expect(ok.success).toBe(true)
            expect(getRecentLimits).toEqual([10])

            const tooLarge = (await runCheckEntryStaleness(
                { workspace_id: 'my-repo', project_number: 1, limit: 999 },
                context,
                () => Promise.resolve(0)
            )) as { success: boolean; code?: string }
            expect(tooLarge.success).toBe(false)
            expect(tooLarge.code).toBe('VALIDATION_ERROR')
        })
    })

    describe('3. optimize_database and run_auto_prune preserve canonical target parameter', () => {
        it('does not rewrite target to target_tag on optimize_database or run_auto_prune', () => {
            const opt = convertKeysToSnakeCase({ target: 'both', vacuum: 'auto' }, 'optimize_database')
            expect(opt).toEqual({ target: 'both', vacuum: 'auto' })

            const prune = convertKeysToSnakeCase(
                { workspace_id: '*', target: 'team', dry_run: true },
                'run_auto_prune'
            )
            expect(prune).toEqual({ workspace_id: '*', target: 'team', dry_run: true })
        })
    })
})
