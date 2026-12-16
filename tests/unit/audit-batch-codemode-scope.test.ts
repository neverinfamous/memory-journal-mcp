import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { z } from 'zod'
import { extractAuditScopeFromArgs } from '../../src/audit/audit-query-helpers.js'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { createAuditInterceptor } from '../../src/audit/interceptor.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getBatchTools } from '../../src/handlers/tools/admin/batch-tools.js'
import { getMiscTools } from '../../src/handlers/tools/admin/misc-tools.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { clearActiveSessionProject, setActiveSessionProject } from '../../src/utils/workspace-resolver.js'

describe('Batch & Code Mode Audit Scope Attribution', () => {
    const tempDirs: string[] = []
    const runtimes: ServerRuntime[] = []
    const loggers: AuditLogger[] = []
    const dbs: DatabaseAdapter[] = []

    afterEach(async () => {
        for (const rt of runtimes.splice(0)) {
            clearActiveSessionProject(rt)
        }
        for (const logger of loggers.splice(0)) {
            await logger.close().catch(() => undefined)
        }
        for (const db of dbs.splice(0)) {
            db.close()
        }
        for (const dir of tempDirs.splice(0)) {
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('extracts uniform workspaceId and projectNumber from batch entries/updates without leaking active session', () => {
        const runtime = new ServerRuntime()
        runtimes.push(runtime)
        setActiveSessionProject('stale-global-repo', 30, runtime)

        expect(
            extractAuditScopeFromArgs(
                {
                    entries: [
                        { workspace_id: 'test-ws', project_number: 999, content: 'A' },
                        { workspace_id: 'test-ws', project_number: 999, content: 'B' },
                    ],
                },
                undefined,
                runtime
            )
        ).toEqual({ workspaceId: 'test-ws', projectNumber: 999 })

        expect(
            extractAuditScopeFromArgs(
                {
                    updates: [{ entry_id: 1, workspaceId: 'alpha-ws', projectNumber: 12, content: 'U' }],
                },
                undefined,
                runtime
            )
        ).toEqual({ workspaceId: 'alpha-ws', projectNumber: 12 })

        // Mixed workspaces suppress both workspace and project fallback
        expect(
            extractAuditScopeFromArgs(
                {
                    entries: [
                        { workspace_id: 'ws-a', project_number: 5, content: '1' },
                        { workspace_id: 'ws-b', project_number: 7, content: '2' },
                    ],
                },
                undefined,
                runtime
            )
        ).toEqual({})

        // Wildcard or invalid project inside batch items suppresses fallback
        expect(
            extractAuditScopeFromArgs(
                { entries: [{ workspace_id: '*', content: '1' }] },
                undefined,
                runtime
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                { entries: [{ workspace_id: 'ws-a', project_number: 0, content: '1' }] },
                undefined,
                runtime
            )
        ).toEqual({ workspaceId: 'ws-a' })

        // Top-level scope preserved when items omit or agree with top-level scope,
        // while conflicting per-item scope suppresses decoy top-level attribution
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'top-ws',
                    project_number: 42,
                    entries: [{ content: '1' }, { workspace_id: 'top-ws', project_number: 42, content: '2' }],
                },
                undefined,
                runtime
            )
        ).toEqual({ workspaceId: 'top-ws', projectNumber: 42 })
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'top-ws',
                    project_number: 42,
                    entries: [{ workspace_id: 'item-ws', project_number: 9, content: '1' }],
                },
                undefined,
                runtime
            )
        ).toEqual({})

        // Numeric batch_delete_entries items alias does not break extraction
        expect(
            extractAuditScopeFromArgs({ items: [1, 2] }, undefined, runtime)
        ).toEqual({ workspaceId: 'stale-global-repo', projectNumber: 30 })
    })

    it('attributes Code Mode batch operations and scopeless tools to Code Mode session instead of stale global active project', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-audit-cm-scope-'))
        tempDirs.push(tmpDir)
        const logPath = path.join(tmpDir, 'audit.jsonl')
        const dbPath = path.join(tmpDir, 'journal.db')

        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        dbs.push(db)

        const runtime = new ServerRuntime()
        runtimes.push(runtime)
        const auditLogger = new AuditLogger({
            enabled: true,
            logPath,
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        loggers.push(auditLogger)
        runtime.auditLogger = auditLogger
        runtime.auditInterceptor = createAuditInterceptor(auditLogger, runtime)

        // Simulate another workspace previously selected via briefing resource on the shared server
        setActiveSessionProject('stale-global-repo', 30, runtime)

        const sessionContext: ToolContext = {
            db,
            config: {
                runtime,
                defaultWorkspaceId: 'default',
            },
        }

        const scopelessMutationTool: ToolDefinition = {
            name: 'optimize_database',
            title: 'Optimize Database',
            description: 'Mock scopeless admin tool',
            group: 'admin',
            inputSchema: z.object({}).strict(),
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: () => ({ success: true }),
        }

        const tools = [
            ...getBatchTools(sessionContext),
            ...getMiscTools(sessionContext),
            scopelessMutationTool,
        ]

        const scopedDispatch = createSecureDispatcher({
            tools,
            sessionContext,
            projectId: 999,
            workspaceId: 'test-ws',
            explicitWorkspace: true,
            explicitProject: true,
            autoVersion: false,
            dryRun: false,
        })

        const created = await scopedDispatch('batch_create_entries', {
            entries: [
                { workspace_id: 'test-ws', content: 'CM4 batch entry 1' },
                { workspace_id: 'test-ws', content: 'CM4 batch entry 2' },
            ],
        })
        expect(isRecord(created) && created['success']).toBe(true)
        const createdEntries = isRecord(created) && Array.isArray(created['entries']) ? created['entries'] : []
        const firstCreated = createdEntries[0]
        const secondCreated = createdEntries[1]
        const id1 = isRecord(firstCreated) && typeof firstCreated['id'] === 'number' ? firstCreated['id'] : undefined
        const id2 = isRecord(secondCreated) && typeof secondCreated['id'] === 'number' ? secondCreated['id'] : undefined
        expect(typeof id1).toBe('number')
        expect(typeof id2).toBe('number')

        const updated = await scopedDispatch('batch_update_entries', {
            updates: [{ entry_id: id1, content: 'CM4 batch entry 1 updated' }],
        })
        expect(isRecord(updated) && updated['success']).toBe(true)

        const deleted = await scopedDispatch('batch_delete_entries', {
            entry_ids: [id1, id2],
            permanent: true,
        })
        expect(isRecord(deleted) && deleted['success']).toBe(true)

        const optimized = await scopedDispatch('optimize_database', {})
        expect(isRecord(optimized) && optimized['success']).toBe(true)

        // Query search_audit_log inside the same test-ws / 999 Code Mode scope
        const auditRes = await scopedDispatch('search_audit_log', {
            tool_name: 'batch_create_entries',
            limit: 5,
        })
        expect(isRecord(auditRes) && auditRes['success']).toBe(true)
        expect(isRecord(auditRes) && auditRes['count']).toBe(1)
        const auditRows = isRecord(auditRes) && Array.isArray(auditRes['results']) ? auditRes['results'] : []
        const firstAuditRow = isRecord(auditRows[0]) ? auditRows[0] : undefined
        expect(firstAuditRow?.['tool']).toBe('batch_create_entries')
        expect(firstAuditRow?.['workspaceId']).toBe('test-ws')
        expect(firstAuditRow?.['projectNumber']).toBe(999)

        const allScoped = await scopedDispatch('search_audit_log', { limit: 20 })
        const allScopedRows = isRecord(allScoped) && Array.isArray(allScoped['results']) ? allScoped['results'] : []
        const toolsSeen = new Set(
            allScopedRows
                .filter((row): row is Record<string, unknown> => isRecord(row))
                .map((r) => r['tool'])
        )
        expect(toolsSeen.has('batch_create_entries')).toBe(true)
        expect(toolsSeen.has('batch_update_entries')).toBe(true)
        expect(toolsSeen.has('batch_delete_entries')).toBe(true)
        expect(toolsSeen.has('optimize_database')).toBe(true)

        // Wildcard Code Mode execution must not bleed stale global activeSessionProject into scopeless tools
        const wildcardDispatch = createSecureDispatcher({
            tools: [scopelessMutationTool],
            sessionContext,
            projectId: undefined,
            workspaceId: '*',
            explicitWorkspace: false,
            explicitProject: false,
            autoVersion: false,
            dryRun: false,
        })
        await wildcardDispatch('optimize_database', {})

        const allEntries = await auditLogger.search({ limit: 20 })
        const wildcardOptimize = allEntries[0]
        expect(wildcardOptimize?.tool).toBe('optimize_database')
        expect(wildcardOptimize?.workspaceId).toBeUndefined()
        expect(wildcardOptimize?.projectNumber).toBeUndefined()
    })
})
