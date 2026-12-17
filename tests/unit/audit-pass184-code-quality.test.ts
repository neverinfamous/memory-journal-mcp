import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    parseStdinAuditTrustRequest,
    resolveStagedAuditTrustInProcess,
} from '../../src/cli/commands/audit-trust.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { isStillContainedDirectoryAsync } from '../../src/handlers/resources/repo-map/async-scanner.js'
import { getAdminTools } from '../../src/handlers/tools/admin/index.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Pass 184 Code-Quality Audit Regressions', () => {
    let tempDir: string
    const savedEnv: Record<string, string | undefined> = {}

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-pass184-${crypto.randomUUID()}-`))
        savedEnv['DB_ENCRYPTION_KEY'] = process.env['DB_ENCRYPTION_KEY']
        savedEnv['MJ_DB_ENCRYPTION_KEY'] = process.env['MJ_DB_ENCRYPTION_KEY']
        savedEnv['PROJECT_REGISTRY'] = process.env['PROJECT_REGISTRY']
        savedEnv['DB_PATH'] = process.env['DB_PATH']
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''
        process.env['PROJECT_REGISTRY'] = '{}'
        delete process.env['DB_PATH']
    })

    afterEach(() => {
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('M1: rejects own __proto__ key in audit_matchers on register_project and update_project', async () => {
        const repoDir = path.join(tempDir, 'demo-repo')
        fs.mkdirSync(repoDir, { recursive: true })
        const ctx: ToolContext = {
            db: {} as ToolContext['db'],
            config: {
                allowedIoRoots: [tempDir],
                projectRegistry: {
                    existing: { path: repoDir, project_number: 10 },
                },
            },
        }
        const tools = getAdminTools(ctx)
        const registerTool = tools.find((t) => t.name === 'register_project')
        const updateTool = tools.find((t) => t.name === 'update_project')
        expect(registerTool).toBeDefined()
        expect(updateTool).toBeDefined()

        const rawRegister = JSON.parse(
            JSON.stringify({
                name: 'demo',
                absolute_path: repoDir,
            }).replace(
                '{"name":',
                '{"audit_matchers":{"__proto__":["src/"],"doc-audit":["docs/"]},"name":'
            )
        ) as unknown
        const regRes = (await registerTool!.handler(rawRegister, ctx)) as Record<string, unknown>
        expect(regRes['success']).toBe(false)
        expect(regRes['code']).toBe('VALIDATION_ERROR')

        const rawUpdate = JSON.parse(
            `{"name":"existing","audit_matchers":{"__proto__":["src/"],"doc-audit":["docs/"]}}`
        ) as unknown
        const updRes = (await updateTool!.handler(rawUpdate, ctx)) as Record<string, unknown>
        expect(updRes['success']).toBe(false)
        expect(updRes['code']).toBe('VALIDATION_ERROR')
    })

    it('L1: recordAuditRun validates raw untrimmed workspaceId before trimming', async () => {
        const dbPath = path.join(tempDir, 'audit.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            expect(() =>
                db.recordAuditRun({
                    workspaceId: 'repo\n',
                    auditKind: 'code-quality',
                    tier: 'core',
                    scopePaths: ['src/'],
                    headSha: 'a'.repeat(40),
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
            ).toThrow(/concrete non-wildcard workspace_id/)

            expect(() =>
                db.recordAuditRun({
                    workspaceId: `${' '.repeat(260)}repo`,
                    auditKind: 'code-quality',
                    tier: 'core',
                    scopePaths: ['src/'],
                    headSha: 'a'.repeat(40),
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
            ).toThrow(/concrete non-wildcard workspace_id/)
        } finally {
            db.close()
        }
    })

    it('L2: parseStdinAuditTrustRequest rejects blank configPath fail-closed', () => {
        expect(
            parseStdinAuditTrustRequest({
                cwd: tempDir,
                configPath: '   ',
            })
        ).toBeNull()
    })

    it('L3: resolveStagedAuditTrustInProcess rejects projectNumber conflicting with another registered workspace', async () => {
        const dbPath = path.join(tempDir, 'trust.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            db.recordAuditRun({
                workspaceId: 'repo-b',
                projectNumber: 99,
                auditKind: 'code-quality',
                tier: 'core',
                scopePaths: ['src/'],
                headSha: 'b'.repeat(40),
                passCount: 2,
                outcome: 'converged',
                openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            })
        } finally {
            db.close()
        }

        const configPath = path.join(tempDir, 'memory-journal.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                db: dbPath,
                projectRegistry: {
                    'repo-a': { path: path.join(tempDir, 'a'), project_number: 5 },
                    'repo-b': { path: path.join(tempDir, 'b') },
                },
            }),
            'utf8'
        )

        const res = await resolveStagedAuditTrustInProcess({
            cwd: tempDir,
            workspaceId: 'repo-b',
            projectNumber: 5,
            configPath,
        })
        expect(res.mode).toBe('fallback')
    })

    it('L4: isStillContainedDirectoryAsync returns false when targetDir is swapped to a regular file', async () => {
        const canonicalRoot = fs.realpathSync.native(tempDir)
        const fileTarget = path.join(canonicalRoot, 'not-a-dir.txt')
        fs.writeFileSync(fileTarget, 'hello', 'utf8')
        await expect(isStillContainedDirectoryAsync(canonicalRoot, fileTarget)).resolves.toBe(false)
    })
})
