import { describe, it, expect, vi } from 'vitest'
import { getAuditResourceDef } from '../../src/audit/audit-resource.js'
import type { AuditLogger } from '../../src/audit/audit-logger.js'
import { ValidationError } from '../../src/types/errors.js'

describe('Audit Resource', () => {
    it('returns setup hint when logger is not configured', async () => {
        const def = getAuditResourceDef(() => null)
        const result = (await def.handler('memory://audit', {} as any)) as any

        expect(result.data).toContain('audit: not configured')
        expect(result.data).toContain('hint: Set AUDIT_LOG_PATH env var')
        expect(result.annotations?.lastModified).toBeDefined()
    })

    it('returns 0 entries message when logger has no recent entries', async () => {
        const mockLogger = {
            config: { logPath: '/tmp/audit.jsonl' },
            recent: vi.fn().mockResolvedValue([]),
        } as unknown as AuditLogger

        const def = getAuditResourceDef(() => mockLogger)
        const result = (await def.handler('memory://audit', {} as any)) as any

        expect(result.data).toContain('audit_log: /tmp/audit.jsonl')
        expect(result.data).toContain('entries: 0')
        expect(result.data).toContain('No write/admin operations have been audited yet')
    })

    it('returns formatted entries with session summary', async () => {
        const mockLogger = {
            config: { logPath: '/tmp/audit.jsonl', redact: false },
            recent: vi.fn().mockResolvedValue([
                {
                    timestamp: '2026-04-07T08:00:00.000Z',
                    tool: 'create_entry',
                    scope: 'personal',
                    category: 'write',
                    durationMs: 100,
                    success: true,
                    tokenEstimate: 50,
                    args: { test: 'arg' },
                },
                {
                    timestamp: '2026-04-07T08:01:00.000Z',
                    tool: 'admin_command',
                    scope: 'team',
                    category: 'admin',
                    durationMs: 200,
                    success: false,
                    error: 'Permission denied',
                    tokenEstimate: 30,
                },
            ]),
        } as unknown as AuditLogger

        const def = getAuditResourceDef(() => mockLogger)
        const result = (await def.handler('memory://audit', {} as any)) as any

        // Session Summary
        expect(result.data).toContain('entries_shown: 2')
        expect(result.data).toContain('total_tokens: 80')
        expect(result.data).toContain('total_duration_ms: 300')
        expect(result.data).toContain('error_count: 1')

        // First Entry
        expect(result.data).toContain('tool: "create_entry"')
        expect(result.data).toContain('token_estimate: 50')
        expect(result.data).toContain(
            'args: {"test":"<untrusted_remote_content>arg</untrusted_remote_content>"}'
        )

        // Second Entry
        expect(result.data).toContain('tool: "admin_command"')
        expect(result.data).toContain(
            'error: "<untrusted_remote_content>Permission denied</untrusted_remote_content>"'
        )
        expect(result.data).toContain('success: false')
    })

    it('filters entries by ?workspace_id= and ?project_number= via auditLogger.search()', async () => {
        const newer = {
            timestamp: '2026-04-07T08:02:00.000Z',
            tool: 'update_entry',
            scope: 'personal',
            category: 'write',
            durationMs: 25,
            success: true,
            workspaceId: 'repo-a',
            projectNumber: 7,
            tokenEstimate: 15,
        }
        const older = {
            timestamp: '2026-04-07T08:01:00.000Z',
            tool: 'create_entry',
            scope: 'personal',
            category: 'write',
            durationMs: 20,
            success: true,
            workspaceId: 'repo-a',
            projectNumber: 7,
            tokenEstimate: 10,
        }
        const search = vi.fn().mockResolvedValue([newer, older])
        const mockLogger = {
            config: { logPath: '/tmp/audit.jsonl', redact: true },
            recent: vi.fn(),
            search,
        } as unknown as AuditLogger

        const def = getAuditResourceDef(() => mockLogger)
        const result = (await def.handler(
            'memory://audit?workspace_id=repo-a&project_number=7',
            {} as any
        )) as any

        expect(search).toHaveBeenCalledWith({
            workspace_id: 'repo-a',
            project_number: 7,
            limit: 50,
        })
        const firstIdx = (result.data as string).indexOf('create_entry')
        const secondIdx = (result.data as string).indexOf('update_entry')
        expect(firstIdx).toBeGreaterThan(-1)
        expect(secondIdx).toBeGreaterThan(firstIdx)
        expect(result.data).toContain('workspace_id: "repo-a"')
        expect(result.data).toContain('project_number: 7')
    })

    it('rejects blank workspace_id and invalid project_number query parameters with ValidationError', async () => {
        const mockLogger = {
            config: { logPath: '/tmp/audit.jsonl', redact: true },
            recent: vi.fn().mockResolvedValue([]),
        } as unknown as AuditLogger
        const def = getAuditResourceDef(() => mockLogger)

        await expect(def.handler('memory://audit?workspace_id=%20%20', {} as any)).rejects.toThrow(
            ValidationError
        )
        await expect(def.handler('memory://audit?project_number=abc', {} as any)).rejects.toThrow(
            ValidationError
        )
        await expect(def.handler('memory://audit?project_number=-1', {} as any)).rejects.toThrow(
            ValidationError
        )
    })

    it('returns write-only guidance when AUDIT_LOG_PATH=stderr', async () => {
        const mockLogger = {
            config: { logPath: 'stderr', redact: true },
            recent: vi.fn().mockResolvedValue([]),
            isStderrOnly: () => true,
        } as unknown as AuditLogger

        const def = getAuditResourceDef(() => mockLogger)
        const result = (await def.handler('memory://audit', {} as any)) as any

        expect(result.data).toContain('audit_log: stderr')
        expect(result.data).toContain('entries: 0')
        expect(result.data).toContain('AUDIT_LOG_PATH=stderr is write-only')
    })
})
