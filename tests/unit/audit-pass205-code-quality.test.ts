/**
 * Regression tests for the full fresh code-quality audit (Pass 205, 9 findings).
 * Covers M1-M4 and L1/L3/L4 behavioral fixes; L2/L5 were dead-export removals.
 */

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { postProcessNormalizedKeys } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { applyEntryAndSearchInterceptions } from '../../src/codemode/normalizers/entry-and-search-interceptions.js'
import { applyGithubAndBackupInterceptions } from '../../src/codemode/normalizers/github-and-backup-interceptions.js'
import { getActiveEntryIds } from '../../src/database/sqlite-adapter/entries/crud-read.js'
import type { EntriesSharedContext } from '../../src/database/sqlite-adapter/entries/shared.js'
import { resolveOwner } from '../../src/handlers/tools/github/helpers.js'
import {
    cleanupStaleMetricsTempFiles,
    readMetricsSnapshotFile,
    writeMetricsSnapshotFile,
} from '../../src/observability/metrics-persistence.js'
import { resolveSingleProjectFromRegistry } from '../../src/server/mcp-server/tool-registration/call-interceptor-helpers.js'
import type { ToolContext } from '../../src/types/index.js'

describe('audit pass 205 code-quality fixes', () => {
    const openDbs: Database.Database[] = []

    afterEach(() => {
        while (openDbs.length > 0) {
            openDbs.pop()?.close()
        }
    })

    describe('M1: resolveSingleProjectFromRegistry fail-closed parity', () => {
        const registry = {
            repoA: { path: '/tmp/repoA', project_number: 5 },
            noNum: { path: '/tmp/noNum' },
        }

        it('returns RESOURCE_NOT_FOUND for unregistered non-numeric name with valid project_number', () => {
            const res = resolveSingleProjectFromRegistry(
                registry,
                { name: 'nonexistent', project_number: 5 },
                'find_project'
            )
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('RESOURCE_NOT_FOUND')
        })

        it('returns VALIDATION_ERROR for conflicting numeric name and project_number', () => {
            const res = resolveSingleProjectFromRegistry(
                registry,
                { name: '7', project_number: 5 },
                'find_project'
            )
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('VALIDATION_ERROR')
        })

        it('returns VALIDATION_ERROR when registered project has unset project_number and explicit number is supplied', () => {
            const res = resolveSingleProjectFromRegistry(
                registry,
                { name: 'noNum', project_number: 5 },
                'find_project'
            )
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('VALIDATION_ERROR')
        })

        it('returns VALIDATION_ERROR for invalid raw project_number or id even when name matches', () => {
            expect(
                resolveSingleProjectFromRegistry(
                    registry,
                    { name: 'repoA', project_number: -1 },
                    'find_project'
                )['code']
            ).toBe('VALIDATION_ERROR')
            expect(
                resolveSingleProjectFromRegistry(
                    registry,
                    { name: 'repoA', id: 'abc' },
                    'find_project'
                )['code']
            ).toBe('VALIDATION_ERROR')
        })

        it('returns VALIDATION_ERROR for conflicting project_number and id', () => {
            const res = resolveSingleProjectFromRegistry(
                registry,
                { project_number: 5, id: 6 },
                'find_project'
            )
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('VALIDATION_ERROR')
        })

        it('resolves valid name, numeric name, and matching name+project_number lookups', () => {
            const byName = resolveSingleProjectFromRegistry(registry, { name: 'repoA' }, 'find_project')
            expect(byName['success']).toBe(true)
            expect((byName['project'] as Record<string, unknown>)['name']).toBe('repoA')

            const byNumName = resolveSingleProjectFromRegistry(registry, { name: '5' }, 'find_project')
            expect(byNumName['success']).toBe(true)
            expect((byNumName['project'] as Record<string, unknown>)['name']).toBe('repoA')

            const byBoth = resolveSingleProjectFromRegistry(
                registry,
                { name: 'repoA', project_number: 5, id: 5 },
                'find_project'
            )
            expect(byBoth['success']).toBe(true)
        })
    })

    describe('M2: applyEntryAndSearchInterceptions exact_match boolean guard', () => {
        it('preserves non-boolean exact_match for strict schema rejection', () => {
            const res = applyEntryAndSearchInterceptions('search_entries', [
                { query: 'hello', exact_match: 'false' },
            ])
            expect('error' in res).toBe(false)
            if ('error' in res) return
            const obj = res.args[0] as Record<string, unknown>
            expect(obj['exact_match']).toBe('false')
            expect(obj['fuzzy_match']).toBeUndefined()
            expect(obj['auto_correct']).toBeUndefined()
        })

        it('maps boolean exact_match false to fuzzy_match and auto_correct', () => {
            const res = applyEntryAndSearchInterceptions('search_entries', [
                { query: 'hello', exact_match: false },
            ])
            expect('error' in res).toBe(false)
            if ('error' in res) return
            const obj = res.args[0] as Record<string, unknown>
            expect(obj['exact_match']).toBeUndefined()
            expect(obj['fuzzy_match']).toBe(true)
            expect(obj['auto_correct']).toBe(true)
        })
    })

    describe('M3: postProcessNormalizedKeys commits merge with string auto_context', () => {
        it('merges commits into valid JSON-object string auto_context', () => {
            const payload: Record<string, unknown> = {
                auto_context: '{"branch":"main"}',
                commits: ['abc1234'],
            }
            postProcessNormalizedKeys(payload, 'create_entry')
            expect(Object.hasOwn(payload, 'commits')).toBe(false)
            expect(JSON.parse(payload['auto_context'] as string)).toEqual({
                branch: 'main',
                commits: ['abc1234'],
            })
        })

        it('preserves commits when auto_context is not a valid JSON object string', () => {
            const payload: Record<string, unknown> = {
                auto_context: 'not-json',
                commits: ['abc1234'],
            }
            postProcessNormalizedKeys(payload, 'create_entry')
            expect(payload['commits']).toEqual(['abc1234'])
            expect(payload['auto_context']).toBe('not-json')
        })
    })

    describe('M4: resolveOwner rejects conflicting explicit owner and repo slug owner', () => {
        it('fails closed on mismatched owner and owner/repo slug', async () => {
            const fakeContext = {
                github: {
                    getRepoInfo: async () => ({ owner: null, repo: null }),
                },
                config: {
                    runtime: { networkTransport: true },
                },
            } as unknown as ToolContext

            const res = await resolveOwner(fakeContext, 'alice', 'bob/my-repo', 'issues')
            expect('error' in res).toBe(true)
            if (!('error' in res)) return
            expect(res.response['code']).toBe('VALIDATION_ERROR')
            expect(String(res.response['error'])).toContain('conflicts with explicit owner')
        })
    })

    describe('L1: metrics-persistence rejects blank filePath', () => {
        it('returns 0 for cleanupStaleMetricsTempFiles with blank path', async () => {
            await expect(cleanupStaleMetricsTempFiles('')).resolves.toBe(0)
            await expect(cleanupStaleMetricsTempFiles('   ')).resolves.toBe(0)
        })

        it('rejects writeMetricsSnapshotFile and readMetricsSnapshotFile with blank path', async () => {
            await expect(writeMetricsSnapshotFile('', '{}')).rejects.toThrow(/non-empty path/i)
            await expect(readMetricsSnapshotFile('   ')).rejects.toThrow(/non-empty path/i)
        })
    })

    describe('L3: getActiveEntryIds filters invalid IDs and deduplicates', () => {
        it('returns only active positive safe-integer IDs', () => {
            const db = new Database(':memory:')
            openDbs.push(db)
            db.exec(`
                CREATE TABLE memory_journal (
                    id INTEGER PRIMARY KEY,
                    deleted_at TEXT
                );
                INSERT INTO memory_journal (id, deleted_at) VALUES (1, NULL), (2, '2026-01-01'), (3, NULL);
            `)
            const ctx = { db } as unknown as EntriesSharedContext
            const active = getActiveEntryIds(ctx, [0, -1, 1.5, Number.NaN, 1, 1, 2, 3, 999])
            expect([...active].sort((a, b) => a - b)).toEqual([1, 3])
            expect(getActiveEntryIds(ctx, [0, -5, Number.NaN]).size).toBe(0)
        })
    })

    describe('L4: applyGithubAndBackupInterceptions preserves unmapped keep values', () => {
        it('does not silently delete non-boolean/non-string keep on STATE_PARAM_LEAVES', () => {
            const res = applyGithubAndBackupInterceptions('get_github_issues', [{ keep: 10 }])
            expect('error' in res).toBe(false)
            if ('error' in res) return
            const obj = res.args[0] as Record<string, unknown>
            expect(obj['keep']).toBe(10)
            expect(obj['state']).toBeUndefined()
        })

        it('maps boolean and string keep values to state and deletes keep', () => {
            const openRes = applyGithubAndBackupInterceptions('get_github_issues', [{ keep: true }])
            expect('error' in openRes).toBe(false)
            if ('error' in openRes) return
            const openObj = openRes.args[0] as Record<string, unknown>
            expect(openObj['state']).toBe('open')
            expect(Object.hasOwn(openObj, 'keep')).toBe(false)

            const closedRes = applyGithubAndBackupInterceptions('get_github_issues', [{ keep: false }])
            expect('error' in closedRes).toBe(false)
            if ('error' in closedRes) return
            const closedObj = closedRes.args[0] as Record<string, unknown>
            expect(closedObj['state']).toBe('closed')
            expect(Object.hasOwn(closedObj, 'keep')).toBe(false)
        })
    })
})
