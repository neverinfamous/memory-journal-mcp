/**
 * Regression tests for Pass 202 adversarial code-quality audit findings:
 * - M1: Win32 trailing-dot/space & NT object prefix guards in `assertSyntacticallySafeCliPath`
 * - L1: `acquireSyncVendorLock` stale-lock clearing and idempotent release
 * - L6: `TeamGetEntryByIdSchema.session_id` bounded to `.max(255)`
 * - FR1: `queryAuditRuns` / `query_audit_runs` alias resolving to `mj.git.listAuditRuns`
 * - CMS-07 #21577: bijective JSON.stringify batch cache keys & pre-trim CLI path bounds
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
    assertSyntacticallySafeCliPath,
    MAX_CLI_PATH_LENGTH,
    readBoundedCliInputFile,
} from '../../src/cli/commands/cli-input-reader.js'
import { assertSafeCliDir, assertSafeCliOutputFile } from '../../src/cli/commands/db-helper.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'
import { mapBatchUpdateInputItem } from '../../src/handlers/tools/admin/batch-update-helpers.js'
import {
    createScopedAuthorCanonicalizer,
    createScopedTeamRoleLookup,
} from '../../src/handlers/tools/team/admin-tools/batch-prefetch-helpers.js'
import { TeamGetEntryByIdSchema } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import type { ToolContext } from '../../src/types/index.js'
import { ValidationError } from '../../src/types/errors.js'
import { acquireSyncVendorLock } from '../../scripts/sync-vendor-guards.js'

describe('Pass 202 code-quality audit regressions', () => {
    describe('M1: assertSyntacticallySafeCliPath Win32 guards', () => {
        it('rejects Win32 NT object prefixes', () => {
            expect(() =>
                assertSyntacticallySafeCliPath('\\??\\UNC\\server\\share\\file.txt', '--file')
            ).toThrow(ValidationError)
            expect(() => assertSyntacticallySafeCliPath('/??/C:/Windows/win.ini', '--file')).toThrow(
                ValidationError
            )
        })

        it('rejects Win32 trailing-dot and trailing-space segments', () => {
            expect(() => assertSyntacticallySafeCliPath('notes.txt.', '--file')).toThrow(
                ValidationError
            )
            expect(() => assertSyntacticallySafeCliPath('dir /notes.txt', '--file')).toThrow(
                ValidationError
            )
        })

        it('allows normal relative and absolute file paths', () => {
            expect(() => assertSyntacticallySafeCliPath('docs/notes.md', '--file')).not.toThrow()
        })
    })

    describe('L1: acquireSyncVendorLock stale-lock clearing and idempotent release', () => {
        it('clears a stale dead-PID lock, acquires cleanly, and releases idempotently', () => {
            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p202-${randomUUID()}-`))
            try {
                const lockPath = path.join(tempDir, '.test-output', 'sync-vendor.lock')
                fs.mkdirSync(path.dirname(lockPath), { recursive: true })
                fs.writeFileSync(
                    lockPath,
                    JSON.stringify({
                        pid: 999999,
                        libs: ['commit'],
                        createdAt: new Date(0).toISOString(),
                    }),
                    'utf8'
                )
                const release = acquireSyncVendorLock(tempDir, ['commit'], {
                    isPidAlive: () => false,
                })
                expect(fs.existsSync(lockPath)).toBe(true)
                release()
                expect(fs.existsSync(lockPath)).toBe(false)
                // Second release must remain a safe no-op.
                expect(() => release()).not.toThrow()
                expect(fs.existsSync(lockPath)).toBe(false)
            } finally {
                fs.rmSync(tempDir, { recursive: true, force: true })
            }
        })
    })

    describe('L6: TeamGetEntryByIdSchema session_id length bound', () => {
        it('rejects session_id longer than 255 characters', () => {
            const parsed = TeamGetEntryByIdSchema.safeParse({
                entry_id: 1,
                session_id: 'a'.repeat(256),
            })
            expect(parsed.success).toBe(false)
        })

        it('accepts session_id up to 255 characters', () => {
            const parsed = TeamGetEntryByIdSchema.safeParse({
                entry_id: 1,
                session_id: 'a'.repeat(255),
            })
            expect(parsed.success).toBe(true)
        })
    })

    describe('FR1: mj.git.queryAuditRuns alias mapping', () => {
        it('maps queryAuditRuns and query_audit_runs to listAuditRuns', () => {
            expect(METHOD_ALIASES['git']?.['queryAuditRuns']).toBe('listAuditRuns')
            expect(METHOD_ALIASES['git']?.['query_audit_runs']).toBe('listAuditRuns')
        })
    })

    describe('CMS-07 #21577: bijective batch cache keys & pre-trim CLI path bounds', () => {
        it('distinguishes undefined vs empty workspace_id in mapBatchUpdateInputItem scopeCache', () => {
            const scopeCache = new Map()
            const context = {
                db: { getEntryById: vi.fn(() => undefined) },
                config: {
                    defaultWorkspaceId: 'default-ws',
                    defaultProjectNumber: 1,
                },
            } as unknown as ToolContext

            const resUndefined = mapBatchUpdateInputItem(
                { entry_id: 1, content: 'a' },
                { updates: [{ entry_id: 1, content: 'a' }], auto_index: false },
                context,
                undefined,
                scopeCache
            )
            const resEmpty = mapBatchUpdateInputItem(
                { entry_id: 2, workspace_id: '', content: 'b' },
                { updates: [{ entry_id: 2, workspace_id: '', content: 'b' }], auto_index: false },
                context,
                undefined,
                scopeCache
            )
            expect(scopeCache.size).toBe(2)
            expect(resUndefined.workspaceId).toBe('default-ws')
            expect(resEmpty.workspaceId).toBe('default-ws')
        })

        it('does not collide author cache keys containing NUL bytes', () => {
            const resolveAuthors = vi.fn(
                (authors: string[], ws: string) =>
                    new Map(authors.map((a) => [a, `${ws}:${a}`]))
            )
            const canonicalize = createScopedAuthorCanonicalizer(
                { resolveAuthors } as unknown as Parameters<typeof createScopedAuthorCanonicalizer>[0],
                [
                    { workspaceId: 'ws', author: 'a\0b' },
                    { workspaceId: 'ws\0a', author: 'b' },
                ]
            )
            expect(canonicalize('a\0b', 'ws')).toBe('ws:a\0b')
            expect(canonicalize('b', 'ws\0a')).toBe('ws\0a:b')
        })

        it('does not collide undefined vs "__default__" in createScopedTeamRoleLookup cache', () => {
            const teamDb = {
                resolveAuthor: vi.fn((author: string, ws?: string) =>
                    ws === '__default__' ? `${author}-default-alias` : author
                ),
                resolveTeamRole: vi.fn((author: string, def: string) =>
                    author === 'alice-default-alias' ? 'admin' : def
                ),
            } as unknown as Parameters<typeof createScopedTeamRoleLookup>[0]
            const lookup = createScopedTeamRoleLookup(teamDb, 'alice', 'viewer', true)
            expect(lookup(undefined)).toBe('viewer')
            expect(lookup('__default__')).toBe('admin')
        })

        it('rejects oversized (>4096) and pre-trim control-character CLI paths across reader and db-helper', async () => {
            const tooLong = 'a'.repeat(MAX_CLI_PATH_LENGTH + 1)
            const ctrlPaths = [' notes.md\n', 'notes\r.md', 'notes\x1b.md', 'notes\u2028.md']

            expect(() => readBoundedCliInputFile(tooLong, '--file')).toThrow(/exceeds maximum length/)
            await expect(assertSafeCliDir(tooLong, 'export')).rejects.toThrow(/exceeds maximum length/)
            await expect(assertSafeCliOutputFile(tooLong, '--output')).rejects.toThrow(
                /exceeds maximum length/
            )

            for (const bad of ctrlPaths) {
                expect(() => readBoundedCliInputFile(bad, '--file')).toThrow(
                    /control characters are not allowed/
                )
                await expect(assertSafeCliDir(bad, 'export')).rejects.toThrow(
                    /control characters are not allowed/
                )
                await expect(assertSafeCliOutputFile(bad, '--output')).rejects.toThrow(
                    /control characters are not allowed/
                )
            }

            expect(() => readBoundedCliInputFile('bad\0.md', '--file')).toThrow(
                'Invalid --file path: null bytes are not allowed.'
            )
            await expect(assertSafeCliDir('bad\0dir', 'export')).rejects.toThrow(
                'Invalid directory path: null bytes are not allowed'
            )
            await expect(assertSafeCliOutputFile('bad\0.json', '--output')).rejects.toThrow(
                'Invalid destination path: null bytes are not allowed'
            )
        })
    })
})
