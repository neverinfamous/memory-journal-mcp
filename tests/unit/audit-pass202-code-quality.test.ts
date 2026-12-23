/**
 * Regression tests for Pass 202 adversarial code-quality audit findings:
 * - M1: Win32 trailing-dot/space & NT object prefix guards in `assertSyntacticallySafeCliPath`
 * - L1: `acquireSyncVendorLock` stale-lock clearing and idempotent release
 * - L6: `TeamGetEntryByIdSchema.session_id` bounded to `.max(255)`
 * - FR1: `queryAuditRuns` / `query_audit_runs` alias resolving to `mj.git.listAuditRuns`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertSyntacticallySafeCliPath } from '../../src/cli/commands/cli-input-reader.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'
import { TeamGetEntryByIdSchema } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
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
})
