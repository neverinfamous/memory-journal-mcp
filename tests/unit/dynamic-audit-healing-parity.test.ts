import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { deepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import {
    formatVmErrorResult,
    validateAndWrapNestedCode,
} from '../../src/codemode/worker/script-and-metadata-cache.js'
import {
    createContextProxy,
    createMaintenanceUnavailableFn,
} from '../../src/codemode/worker/namespace-shims.js'
import { ExecuteCodeSchema, ExecuteCodeSchemaMcp } from '../../src/handlers/tools/codemode/schemas.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'

const makeTool = (
    name: string,
    group: ToolDefinition['group'],
    readOnlyHint: boolean,
    handler: (params: unknown, context: ToolContext) => Promise<unknown>
): ToolDefinition => ({
    name,
    description: `${name} test tool`,
    group,
    inputSchema: z.object({
        content: z.string().optional(),
        workspace_id: z.string().optional(),
        project_number: z.number().optional(),
        entries: z.array(z.unknown()).optional(),
    }).loose(),
    annotations: { readOnlyHint },
    handler,
})

const makeContext = (agentHealing: boolean): ToolContext => ({
    db: {} as ToolContext['db'],
    config: {
        agentHealing,
        projectRegistry: {
            'memory-journal-mcp': { path: '/repo/memory-journal-mcp', project_number: 5 },
        },
    } as NonNullable<ToolContext['config']>,
})

describe('dynamic-audit healing and alias conflict parity', () => {
    it('rejects string and repo-name project_number on top-level and batch Code Mode calls when agentHealing is false', async () => {
        const ctx = makeContext(false)
        const getRecent = makeTool('get_recent_entries', 'core', true, async (p) => ({ success: true, p }))
        const createEntry = makeTool('create_entry', 'core', false, async (p) => ({ success: true, p }))
        const batchCreate = makeTool('batch_create_entries', 'admin', false, async (p) => ({ success: true, p }))

        const r1 = await normalizeDispatchParams(
            getRecent,
            { workspace_id: 'memory-journal-mcp', project_number: '5' },
            { sessionContext: ctx, projectId: undefined, workspaceId: undefined }
        )
        expect('errorResult' in r1 && r1.errorResult['code']).toBe('VALIDATION_ERROR')

        const r2 = await normalizeDispatchParams(
            createEntry,
            { content: 'hi', workspace_id: 'memory-journal-mcp', project_number: 'memory-journal-mcp' },
            { sessionContext: ctx, projectId: undefined, workspaceId: undefined }
        )
        expect('errorResult' in r2 && r2.errorResult['code']).toBe('VALIDATION_ERROR')

        const r3 = await normalizeDispatchParams(
            batchCreate,
            { entries: [{ content: 'hi', workspace_id: 'memory-journal-mcp', project_number: 'p-5' }] },
            { sessionContext: ctx, projectId: undefined, workspaceId: undefined }
        )
        expect('errorResult' in r3 && r3.errorResult['code']).toBe('VALIDATION_ERROR')

        const healingOn = makeContext(true)
        const rPos = await normalizeDispatchParams(
            getRecent,
            { workspace_id: 'memory-journal-mcp', project_number: '5' },
            { sessionContext: healingOn, projectId: undefined, workspaceId: undefined }
        )
        expect('params' in rPos).toBe(true)
        expect(('params' in rPos ? (rPos.params as Record<string, unknown>)['project_number'] : undefined)).toBe(5)
    })

    it('skips enrichEntryParamsAndBatch in secure-dispatcher when agentHealing is false while keeping team RBAC active', async () => {
        const ctx = makeContext(false)
        const received: unknown[] = []
        const createEntry = makeTool('create_entry', 'core', false, async (params) => {
            received.push(params)
            return { success: true, params }
        })
        const teamCreate = makeTool('team_create_entry', 'team', false, async (params) => ({
            success: true,
            params,
        }))

        const dispatch = createSecureDispatcher({
            tools: [createEntry, teamCreate],
            sessionContext: ctx,
            projectId: undefined,
            workspaceId: undefined,
            autoVersion: false,
            dryRun: false,
        })

        const coreRes = (await dispatch('create_entry', {
            content: 'raw test',
            repo_name: 'memory-journal-mcp',
        })) as Record<string, unknown>
        expect(coreRes['success']).toBe(true)
        const passed = received[0] as Record<string, unknown>
        expect(passed['repo_name']).toBe('memory-journal-mcp')
        expect(passed['workspace_id']).toBeUndefined()

        const healingReceived: unknown[] = []
        const healingCreate = makeTool('create_entry', 'core', false, async (params) => {
            healingReceived.push(params)
            return { success: true, params }
        })
        const healingDispatch = createSecureDispatcher({
            tools: [healingCreate],
            sessionContext: makeContext(true),
            projectId: undefined,
            workspaceId: undefined,
            autoVersion: false,
            dryRun: false,
        })
        const healingRes = (await healingDispatch('create_entry', {
            content: 'healed test',
            repo_name: 'memory-journal-mcp',
        })) as Record<string, unknown>
        expect(healingRes['success']).toBe(true)
        expect((healingReceived[0] as Record<string, unknown>)['workspace_id']).toBe('memory-journal-mcp')

        const rbacCtx: ToolContext = {
            db: {} as ToolContext['db'],
            teamDb: {
                isTeamRbacActive: vi.fn(() => true),
                resolveTeamRole: vi.fn(() => 'viewer'),
                getTeamMember: vi.fn(() => ({ author: 'viewer-user', role: 'viewer' })),
            } as unknown as ToolContext['teamDb'],
            config: {
                agentHealing: false,
                teamAuthor: 'viewer-user',
                projectRegistry: {},
            } as NonNullable<ToolContext['config']>,
        }
        const teamDispatch = createSecureDispatcher({
            tools: [teamCreate],
            sessionContext: rbacCtx,
            projectId: undefined,
            workspaceId: undefined,
            autoVersion: false,
            dryRun: false,
        })
        const teamRes = (await teamDispatch('team_create_entry', {
            content: 'blocked',
            workspace_id: 'ws',
            project_number: 1,
        })) as Record<string, unknown>
        expect(teamRes['success']).toBe(false)
        expect(teamRes['code']).toBe('AUTHORIZATION_FAILED')
    })

    it('preserves conflicting camel/snake aliases for auto_version, include_*, and relationship keys in direct MCP ingress', () => {
        const cases: Array<[Record<string, unknown>, string, string]> = [
            [{ auto_version: true, autoVersion: false }, 'auto_version', 'autoVersion'],
            [{ include_archived: true, includeArchived: false }, 'include_archived', 'includeArchived'],
            [{ include_relationships: true, includeRelationships: false }, 'include_relationships', 'includeRelationships'],
            [{ from_entry_id: 1, fromEntryId: 2 }, 'from_entry_id', 'fromEntryId'],
            [{ to_entry_id: 1, toEntryId: 2 }, 'to_entry_id', 'toEntryId'],
            [{ relationship_type: 'references', relationshipType: 'caused' }, 'relationship_type', 'relationshipType'],
        ]
        for (const [input, primary, secondary] of cases) {
            const out = deepCamelToSnake(input) as Record<string, unknown>
            expect(out[primary]).toBe(input[primary])
            expect(out[secondary]).toBe(input[secondary])
        }
        const collapsed = deepCamelToSnake({ autoVersion: true, fromEntryId: 7 }) as Record<string, unknown>
        expect(collapsed['auto_version']).toBe(true)
        expect(collapsed['autoVersion']).toBeUndefined()
        expect(collapsed['from_entry_id']).toBe(7)
        expect(collapsed['fromEntryId']).toBeUndefined()
    })

    it('excludes runtime secret config filenames in both .gitignore and .dockerignore', () => {
        const root = resolve(process.cwd())
        const gitignore = readFileSync(resolve(root, '.gitignore'), 'utf8').split(/\r?\n/)
        const dockerignore = readFileSync(resolve(root, '.dockerignore'), 'utf8').split(/\r?\n/)
        const required = [
            'memory-journal.config.json',
            'memory-journal.config.yaml',
            'memory-journal.config.yml',
            'mcp-docker-config.json',
            'mcp_config*.json',
        ]
        for (const entry of required) {
            expect(gitignore).toContain(entry)
            expect(dockerignore).toContain(entry)
        }
        expect(gitignore).toContain('!examples/configs/memory-journal.config.yaml')
    })

    it('gates syntax-error AUTONOMOUS HEALING in formatVmErrorResult behind healingEnabled !== false', () => {
        const err = new SyntaxError('Unexpected token ;')
        const startTime = performance.now()
        const startCpu = process.cpuUsage()

        const disabled = formatVmErrorResult(err, startTime, startCpu, undefined, false)
        expect(disabled.success).toBe(false)
        expect(disabled.error).not.toContain('AUTONOMOUS HEALING:')
        expect(disabled.error).toContain('Unexpected token ;')

        const enabled = formatVmErrorResult(err, startTime, startCpu, undefined, true)
        expect(enabled.success).toBe(false)
        expect(enabled.error).toContain('AUTONOMOUS HEALING:')
    })

    it('populates category and recoverable on validateAndWrapNestedCode error stubs', () => {
        const securityErr = validateAndWrapNestedCode('require("node:fs")', false)
        expect(securityErr.ok).toBe(false)
        if (!securityErr.ok) {
            expect(securityErr.errorResult['code']).toBe('SECURITY_VIOLATION')
            expect(securityErr.errorResult['category']).toBe('validation')
            expect(securityErr.errorResult['recoverable']).toBe(false)
        }

        const delimiterErr = validateAndWrapNestedCode('const x = 1)', false)
        expect(delimiterErr.ok).toBe(false)
        if (!delimiterErr.ok) {
            expect(delimiterErr.errorResult['code']).toBe('SECURITY_VIOLATION')
            expect(delimiterErr.errorResult['category']).toBe('validation')
            expect(delimiterErr.errorResult['recoverable']).toBe(false)
        }

        const queryErr = validateAndWrapNestedCode('SELECT * FROM entries', true)
        expect(queryErr.ok).toBe(false)
        if (!queryErr.ok) {
            expect(queryErr.errorResult['code']).toBe('VALIDATION_ERROR')
            expect(queryErr.errorResult['category']).toBe('validation')
            expect(queryErr.errorResult['recoverable']).toBe(true)
        }
    })

    it('sanitizes context.get missing keys and sets category/recoverable on namespace shim stubs', async () => {
        const getFn = createContextProxy({})['get'] as (key?: string) => Promise<unknown>
        const noisyKey = `bad\u0000\u001bkey_${'x'.repeat(120)}`
        const res = (await getFn(noisyKey)) as Record<string, unknown>
        expect(res['success']).toBe(false)
        expect(res['code']).toBe('RESOURCE_NOT_FOUND')
        expect(res['category']).toBe('resource')
        expect(res['recoverable']).toBe(false)
        expect(String(res['error'])).not.toContain('\u0000')
        expect(String(res['error'])).not.toContain('\u001b')
        expect(String(res['error']).length).toBeLessThan(120)

        const schemaRes = await createMaintenanceUnavailableFn('listTables')()
        expect(schemaRes.category).toBe('validation')
        expect(schemaRes.recoverable).toBe(false)

        const maintRes = await createMaintenanceUnavailableFn('vacuum')()
        expect(maintRes.category).toBe('validation')
        expect(maintRes.recoverable).toBe(false)
    })

    it('enforces max(255) on ExecuteCodeSchema session_id and sessionId and ExecuteCodeSchemaMcp session_id', () => {
        const ok = 's'.repeat(255)
        const tooLong = 's'.repeat(256)
        expect(ExecuteCodeSchema.safeParse({ code: 'return 1', session_id: ok, sessionId: ok }).success).toBe(true)
        expect(ExecuteCodeSchema.safeParse({ code: 'return 1', session_id: tooLong }).success).toBe(false)
        expect(ExecuteCodeSchema.safeParse({ code: 'return 1', sessionId: tooLong }).success).toBe(false)
        expect(ExecuteCodeSchemaMcp.safeParse({ code: 'return 1', session_id: ok }).success).toBe(true)
        expect(ExecuteCodeSchemaMcp.safeParse({ code: 'return 1', session_id: tooLong }).success).toBe(false)
    })
})
