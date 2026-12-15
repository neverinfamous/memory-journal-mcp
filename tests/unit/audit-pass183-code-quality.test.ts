/**
 * Pass 183 Code-Quality Audit Regression Tests (M2, M4, M7, M8, L6, L12).
 */

import { describe, expect, it, vi } from 'vitest'
import { resolveAuditLogEnvKey } from '../../src/cli/server-options-groups.js'
import {
    mergeNestedArgAndOptions,
    resolveSnapshottedNestedArgs,
} from '../../src/codemode/worker/nested-exec-snapshot-helpers.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { getBackupTools } from '../../src/handlers/tools/backup.js'
import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Pass 183 Code-Quality Audit Regressions', () => {
    it('M2: resolveAuditLogEnvKey selects MEMORY_JOURNAL_AUDIT_LOG when AUDIT_LOG_PATH is unset/blank', () => {
        expect(resolveAuditLogEnvKey({ MEMORY_JOURNAL_AUDIT_LOG: '/tmp/mj-audit.jsonl' })).toBe(
            'MEMORY_JOURNAL_AUDIT_LOG'
        )
        expect(
            resolveAuditLogEnvKey({
                AUDIT_LOG_PATH: '   ',
                MEMORY_JOURNAL_AUDIT_LOG: '/tmp/mj-audit.jsonl',
            })
        ).toBe('MEMORY_JOURNAL_AUDIT_LOG')
        expect(
            resolveAuditLogEnvKey({
                AUDIT_LOG_PATH: '/tmp/primary.jsonl',
                MEMORY_JOURNAL_AUDIT_LOG: '/tmp/fallback.jsonl',
            })
        ).toBe('AUDIT_LOG_PATH')
    })

    it('M4: mergeNestedArgAndOptions rejects conflicting auto_version between arg and options', () => {
        const conflict = mergeNestedArgAndOptions(
            { code: 'return 1', auto_version: true },
            { auto_version: false }
        )
        expect('error' in conflict).toBe(true)
        if ('error' in conflict) {
            expect(conflict.error).toContain('auto_version')
        }

        const camelConflict = mergeNestedArgAndOptions(
            { code: 'return 1', autoVersion: true },
            { auto_version: false }
        )
        expect('error' in camelConflict).toBe(true)
    })

    it('L6: resolveSnapshottedNestedArgs snapshots top-level array arguments into a bounded clone', () => {
        const liveArr = [1, { nested: 'ok' }]
        const res = resolveSnapshottedNestedArgs([liveArr])
        expect('error' in res).toBe(false)
        if (!('error' in res)) {
            expect(Array.isArray(res.arg)).toBe(true)
            expect(res.arg).not.toBe(liveArr)
            expect(res.arg).toEqual([1, { nested: 'ok' }])
        }
    })

    it('M7: resolveGitWorkingDirAsync rejects mismatched default workspace/project_number', async () => {
        const registry = {
            default: { path: '/repos/default', project_number: 5 },
            other: { path: '/repos/other', project_number: 9 },
        }
        await expect(
            resolveGitWorkingDirAsync(
                { workspace_id: 'default', project_number: 9 },
                { projectRegistry: registry }
            )
        ).rejects.toThrow("belongs to workspace 'other', not 'default'")
    })

    it('M8: cleanup_backups includes structured error fields when all deletions fail', async () => {
        const mockContext = {
            db: {
                deleteOldBackups: vi.fn().mockReturnValue({
                    deleted: [],
                    kept: 3,
                    failed: [{ name: 'b1.db', error: 'EACCES' }],
                }),
            },
        } as unknown as ToolContext
        const cleanupTool = getBackupTools(mockContext).find((t) => t.name === 'cleanup_backups')
        expect(cleanupTool).toBeDefined()
        const out = (await cleanupTool?.handler({ keep_count: 3 }, mockContext)) as Record<
            string,
            unknown
        >
        expect(out['success']).toBe(false)
        expect(typeof out['error']).toBe('string')
        expect(typeof out['code']).toBe('string')
        expect(typeof out['category']).toBe('string')
        expect(typeof out['recoverable']).toBe('boolean')
    })

    it('L12: resolveGitWorkingDir suppresses CWD fallback when RequestContext.networkTransport is true', () => {
        expect(() =>
            requestContextStorage.run({ networkTransport: true }, () =>
                resolveGitWorkingDir({}, { projectRegistry: {} })
            )
        ).toThrow('No git repository target was resolved on network transport')
    })
})
