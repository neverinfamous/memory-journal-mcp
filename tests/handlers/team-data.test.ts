/**
 * Team Backup and Export Tool Handler Tests
 *
 * Tests the team export/backup tool group: team_export_entries, team_backup, team_list_backups
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getTeamBackupTools } from '../../src/handlers/tools/team/backup-tools.js'
import {
    TeamBackupOutputSchema,
    TeamBackupSchemaMcp,
    TeamBackupsListOutputSchema,
    TeamListBackupsSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
import { isRecord } from '../../src/utils/type-guards.js'

const TEST_AUTH_CONTEXT: AuthenticatedContext = {
    authenticated: true,
    claims: { sub: 'test-user', scopes: ['team', 'write', 'admin'], exp: 0, iat: 0, iss: '', aud: '' },
    scopes: ['team', 'write', 'admin'],
}

const callTool = (
    name: any,
    params: any,
    db: any,
    vectorManager?: any,
    github?: any,
    config?: any,
    progress?: any,
    teamDb?: any,
    teamVector?: any
) =>
    runWithAuthContext(TEST_AUTH_CONTEXT, () =>
        _callTool(
            name,
            params,
            db,
            vectorManager,
            github,
            config ??
                ({
                    runtime: {
                        maintenanceManager: {
                            withActiveJob: (fn: any) => fn(),
                            acquireMaintenanceLock: async () => {},
                            releaseMaintenanceLock: () => {},
                        },
                    },
                    io: { allowedRoots: [process.cwd()] },
                } as any),
            progress,
            teamDb,
            teamVector
        )
    )

describe('Team Backup and Export Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-data-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-data-team.db'

    beforeAll(async () => {
        try {
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {}

        personalDb = new DatabaseAdapter(personalDbPath)
        await personalDb.initialize()

        teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        // Seed entries for export/backup
        const r1 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Export test 1',
                tags: ['export-1'],
                entry_type: 'technical_note',
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any
        const r2 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Export test 2',
                entry_type: 'project_decision',
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any

        expect(r1.success).toBe(true)
        expect(r2.success).toBe(true)
    })

    afterAll(() => {
        personalDb.close()
        teamDb.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)

            // Clean up team backups directory
            const backupsDir = teamDb.getBackupsDir()
            if (fs.existsSync(backupsDir)) {
                const files = fs.readdirSync(backupsDir)
                for (const f of files) {
                    fs.unlinkSync(`${backupsDir}/${f}`)
                }
            }
        } catch {
            // Ignore cleanup errors
        }
    })

    describe('team_export_entries', () => {
        it('should export team entries in JSON format', async () => {
            const result = (await callTool(
                'team_export_entries',
                {
                    project_number: 1,
                    format: 'json',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.format).toBe('json')
            expect(result.count).toBeGreaterThan(0)
            const parsed = JSON.parse(result.data)
            expect(parsed.length).toBeGreaterThan(0)
            expect(parsed[0].content).toBeDefined()
        })

        it('should export team entries in Markdown format', async () => {
            const result = (await callTool(
                'team_export_entries',
                {
                    project_number: 1,
                    format: 'markdown',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.format).toBe('markdown')
            expect(result.data).toContain('# Team Journal Export')
            expect(result.data).toContain('Export test 1')
        })

        it('should filter export by tags and entry_type', async () => {
            const result = (await callTool(
                'team_export_entries',
                {
                    project_number: 1,
                    format: 'json',
                    tags: ['export-1'],
                    entry_type: 'technical_note',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            console.error('DEBUG TEAM DATA EXPORT', JSON.stringify(result, null, 2))
            expect(result.success).toBe(true)
            expect(result.count).toBe(1)
            const parsed = JSON.parse(result.data)
            expect(parsed[0].tags).toContain('export-1')
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_export_entries',
                {
                    project_number: 1,
                    format: 'json',
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })
    })

    describe('team_backup and team_list_backups', () => {
        it('should return error if team DB is not configured for backup', async () => {
            const result = (await callTool(
                'team_backup',
                {
                    project_number: 1,
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should return error if team DB is not configured for list', async () => {
            const result = (await callTool(
                'team_list_backups',
                {
                    project_number: 1,
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should create and list team backups', async () => {
            const backupResult = (await callTool(
                'team_backup',
                {
                    project_number: 1,
                    name: 'test-team-backup',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(backupResult.success).toBe(true)
            expect(backupResult.filename).toContain('test-team-backup')
            expect(backupResult.sizeBytes).toBeGreaterThan(0)

            const listResult = (await callTool(
                'team_list_backups',
                {
                    project_number: 1,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(listResult.success).toBe(true)
            expect(listResult.total).toBeGreaterThanOrEqual(1)
            expect(listResult.backups.some((b: any) => b.filename === backupResult.filename)).toBe(
                true
            )
            expect(listResult.hint).toBeUndefined()
        })

        it('enforces .describe() coverage, strict boundaries, and error classification on team_backup and team_list_backups', async () => {
            const expectRec = (val: unknown): Record<string, unknown> => {
                if (!isRecord(val)) {
                    throw new Error(`Expected record object, received ${typeof val}`)
                }
                return val
            }
            const assertAllFieldsDescribed = (schema: unknown): void => {
                if (!isRecord(schema) || !isRecord(schema['shape'])) {
                    throw new Error('Expected ZodObject with shape')
                }
                for (const [key, field] of Object.entries(schema['shape'])) {
                    const desc =
                        isRecord(field) && typeof field['description'] === 'string'
                            ? field['description']
                            : undefined
                    expect(desc, `Missing .describe() on '${key}'`).toBeDefined()
                    expect((desc ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
                }
            }

            assertAllFieldsDescribed(TeamBackupSchemaMcp)
            assertAllFieldsDescribed(TeamListBackupsSchemaMcp)

            const validationCases: Array<[string, Record<string, unknown>]> = [
                ['team_backup', { workspace_id: '' }],
                ['team_backup', { workspace_id: '   ' }],
                ['team_backup', { workspace_id: 123 }],
                ['team_backup', { workspace_id: 'a'.repeat(256) }],
                ['team_backup', { project_number: 0 }],
                ['team_backup', { project_number: -1 }],
                ['team_backup', { project_number: 1.5 }],
                ['team_backup', { project_number: '01' }],
                ['team_backup', { project_number: 'abc' }],
                ['team_backup', { project_number: true }],
                ['team_backup', { name: 123 }],
                ['team_backup', { name: 'foo\nbar' }],
                ['team_backup', { name: 'bad\u0000name' }],
                ['team_backup', { name: 'a'.repeat(256) }],
                ['team_backup', { name: '%2e%2e' }],
                ['team_backup', { session_id: 'sess-1' }],
                ['team_backup', { unknown_key_xyz: 'abc' }],
                ['team_list_backups', { workspace_id: '' }],
                ['team_list_backups', { workspace_id: '   ' }],
                ['team_list_backups', { workspace_id: 123 }],
                ['team_list_backups', { workspace_id: 'a'.repeat(256) }],
                ['team_list_backups', { project_number: 0 }],
                ['team_list_backups', { project_number: -1 }],
                ['team_list_backups', { project_number: 1.5 }],
                ['team_list_backups', { project_number: '01' }],
                ['team_list_backups', { project_number: 'abc' }],
                ['team_list_backups', { project_number: true }],
                ['team_list_backups', { session_id: 'sess-1' }],
                ['team_list_backups', { unknown_key_xyz: 'abc' }],
                ['team_list_backups', { limit: 5 }],
                ['team_list_backups', { q: 'x' }],
            ]

            for (const [toolName, args] of validationCases) {
                const res = expectRec(
                    await callTool(toolName, args, personalDb, undefined, undefined, undefined, undefined, teamDb)
                )
                expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
                if (toolName === 'team_list_backups' && ('limit' in args || 'q' in args)) {
                    expect(String(res['error'])).toContain('team_list_backups')
                }
            }

            for (const badName of ['../escape', 'CON', 'foo:bar']) {
                const res = expectRec(
                    await callTool(
                        'team_backup',
                        { name: badName },
                        personalDb,
                        undefined,
                        undefined,
                        undefined,
                        undefined,
                        teamDb
                    )
                )
                expect(res['success'], `team_backup ${badName}`).toBe(false)
                expect(res['code'], `team_backup ${badName}`).toBe('PATH_TRAVERSAL')
                expect(res['category'], `team_backup ${badName}`).toBe('validation')
            }

            // Valid scoped calls with string project_number coercion and output schema checks
            const scopedBackup = expectRec(
                await callTool(
                    'team_backup',
                    { workspace_id: 'test-ws', project_number: '999', name: 'team-test-scoped' },
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
            )
            expect(scopedBackup['success']).toBe(true)
            expect(scopedBackup['scopeNote']).toBe('Database-wide team backup')
            expect(TeamBackupOutputSchema.safeParse(scopedBackup).success).toBe(true)

            const scopedList = expectRec(
                await callTool(
                    'team_list_backups',
                    { workspace_id: 'nonexistent', project_number: '999' },
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
            )
            expect(scopedList['success']).toBe(true)
            expect(scopedList['scopeNote']).toBe('Database-wide team backups')
            expect('hint' in scopedList).toBe(false)
            expect(TeamBackupsListOutputSchema.safeParse(scopedList).success).toBe(true)

            // Direct tool handler undefined-params defaulting and empty-dir hint emission
            const bareTools = getTeamBackupTools({ db: personalDb, teamDb })
            const directBackup = expectRec(
                await bareTools.find((t) => t.name === 'team_backup')?.handler(undefined)
            )
            expect(directBackup['success']).toBe(true)
            expect(TeamBackupOutputSchema.safeParse(directBackup).success).toBe(true)

            const emptyListTool = getTeamBackupTools({
                db: personalDb,
                teamDb: {
                    listBackups: () => [],
                    getBackupsDir: () => './.test-output/vitest/empty-team-backups',
                } as never,
            }).find((t) => t.name === 'team_list_backups')
            const emptyList = expectRec(await emptyListTool?.handler(undefined))
            expect(emptyList['success']).toBe(true)
            expect(emptyList['total']).toBe(0)
            expect(emptyList['hint']).toBe('No team backups found. Use team_backup to create one.')
            expect(TeamBackupsListOutputSchema.safeParse(emptyList).success).toBe(true)
        })
    })
})
