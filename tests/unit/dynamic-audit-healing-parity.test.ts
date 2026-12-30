import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { resolveCodeModeSessionContext } from '../../src/handlers/tools/codemode/session-context.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { runWithRpcExecutionOverrides } from '../../src/codemode/rpc-context.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'
import { checkEmptyDomainChecksAndReqParity } from '../../test-server/scripts/validate-domain-checks.mjs'

describe('Dynamic audit healing parity regressions', () => {
    it('returns undefined for unknown group methods when healingEnabled is false', () => {
        const methods = {
            core: ['create_entry', 'get_entry_by_id'],
            team: ['team_create_entry'],
        }
        const rpc = vi.fn().mockResolvedValue({ success: true })

        const healedApi = buildWorkerApiProxyCore(rpc, methods, undefined, false, undefined, false, true)
        const healedCore = healedApi['core'] as Record<string, unknown>
        const healedTeam = healedApi['team'] as Record<string, unknown>
        expect(typeof healedCore['nonExistentMethod']).toBe('function')
        expect(typeof healedTeam['nonExistentTeamMethod']).toBe('function')

        const strictApi = buildWorkerApiProxyCore(rpc, methods, undefined, false, undefined, false, false)
        const strictCore = strictApi['core'] as Record<string, unknown>
        const strictTeam = strictApi['team'] as Record<string, unknown>
        expect(strictCore['nonExistentMethod']).toBeUndefined()
        expect(strictTeam['nonExistentTeamMethod']).toBeUndefined()
    })

    it('gates AUTONOMOUS HEALING banner on readonly block in secure-dispatcher', async () => {
        const mutatingTool = {
            name: 'delete_entry',
            description: 'Delete entry',
            group: 'admin',
            annotations: { readOnlyHint: false },
            handler: vi.fn().mockResolvedValue({ success: true }),
        } as unknown as ToolDefinition

        const dispatcher = createSecureDispatcher({
            tools: [mutatingTool],
            sessionContext: {
                config: {
                    runtime: {
                        maintenanceManager: {
                            assertNotInMaintenanceMode: vi.fn(),
                        },
                    },
                },
            } as unknown as ToolContext,
            projectId: undefined,
            workspaceId: 'test-ws',
            autoVersion: false,
            dryRun: false,
        })

        const defaultResult = (await requestContextStorage.run(
            { agentHealing: true },
            () => runWithRpcExecutionOverrides({ readonly: true }, () => dispatcher('delete_entry', { entry_id: 1 }))
        )) as Record<string, unknown>
        expect(defaultResult['code']).toBe('PERMISSION_DENIED')
        expect(String(defaultResult['error'])).toContain('🛠️ AUTONOMOUS HEALING:')

        const noHealResult = (await requestContextStorage.run(
            { agentHealing: false },
            () => runWithRpcExecutionOverrides({ readonly: true }, () => dispatcher('delete_entry', { entry_id: 1 }))
        )) as Record<string, unknown>
        expect(noHealResult['code']).toBe('PERMISSION_DENIED')
        expect(String(noHealResult['error'])).not.toContain('🛠️ AUTONOMOUS HEALING:')
        expect(String(noHealResult['error'])).toContain("Operation 'delete_entry' is blocked in readonly mode.")
    })

    it('adds cross-workspace move suggestion when mj_execute_code top-level workspace_id and project_number mismatch', async () => {
        const context = {
            config: {
                projectRegistry: {
                    'memory-journal-mcp': { project_number: 5, path: '/tmp/mj' },
                },
            },
        } as unknown as ToolContext

        let healedErr: unknown
        try {
            await requestContextStorage.run({ agentHealing: true }, () =>
                resolveCodeModeSessionContext(context, {
                    code: 'return 1',
                    workspace_id: 'default',
                    project_number: 5,
                })
            )
        } catch (err) {
            healedErr = err
        }
        expect(healedErr).toBeInstanceOf(ValidationError)
        const vHealed = healedErr as ValidationError
        expect(vHealed.message).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(vHealed.suggestion).toContain("workspace_id: '*'")
        expect(vHealed.suggestion).toContain('target_workspace_id')

        let strictErr: unknown
        try {
            await requestContextStorage.run({ agentHealing: false }, () =>
                resolveCodeModeSessionContext(context, {
                    code: 'return 1',
                    workspace_id: 'default',
                    project_number: 5,
                })
            )
        } catch (err) {
            strictErr = err
        }
        expect(strictErr).toBeInstanceOf(ValidationError)
        const vStrict = strictErr as ValidationError
        expect(vStrict.message).not.toContain('🛠️ AUTONOMOUS HEALING:')
        expect(vStrict.suggestion).toContain("workspace_id: '*'")
    })

    it('gates AUTONOMOUS HEALING banner on cross-workspace updateEntry conflict in crud-update', async () => {
        const adapter = new DatabaseAdapter(':memory:')
        await adapter.initialize()
        try {
            const created = adapter.createEntry({
                content: 'Cross-workspace move test',
                workspaceId: 'default',
            })

            expect(() =>
                requestContextStorage.run({ agentHealing: true }, () =>
                    adapter.updateEntry(
                        created.id,
                        { targetWorkspaceId: 'memory-journal-mcp', expectedVersion: created.version },
                        'default',
                        { 'memory-journal-mcp': { project_number: 5, path: '/tmp/mj' } }
                    )
                )
            ).toThrow(/🛠️ AUTONOMOUS HEALING: Cannot move entry/)

            let strictMsg = ''
            try {
                requestContextStorage.run({ agentHealing: false }, () =>
                    adapter.updateEntry(
                        created.id,
                        { targetWorkspaceId: 'memory-journal-mcp', expectedVersion: created.version },
                        'default',
                        { 'memory-journal-mcp': { project_number: 5, path: '/tmp/mj' } }
                    )
                )
            } catch (err) {
                strictMsg = err instanceof Error ? err.message : String(err)
            }
            expect(strictMsg).not.toContain('🛠️ AUTONOMOUS HEALING:')
            expect(strictMsg).toContain('Cannot move entry')
        } finally {
            adapter.close()
        }
    })

    it('fails validate-domain-checks when tool-group-requirements.md contains duplicate rows', () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-domain-checks-${randomUUID()}`)
        const stdDir = path.join(tmpRoot, 'test-server', 'standard')
        const cmDir = path.join(tmpRoot, 'test-server', 'codemode')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            fs.mkdirSync(stdDir, { recursive: true })
            fs.mkdirSync(cmDir, { recursive: true })
            fs.writeFileSync(
                path.join(stdDir, 'test-tool-group-demo.md'),
                '### Specific Domain Checks\n\n- **Check**: ok\n',
                'utf8'
            )
            fs.writeFileSync(
                path.join(stdDir, 'tool-group-requirements.md'),
                [
                    '| File | Required Tool Groups |',
                    '| --- | --- |',
                    '| `test-tool-group-demo.md` | `core` |',
                    '| `test-tool-group-demo.md` | `admin` |',
                ].join('\n'),
                'utf8'
            )
            fs.writeFileSync(
                path.join(cmDir, 'test-cm-demo.md'),
                '### Specific Domain Checks\n\n- **Check**: ok\n',
                'utf8'
            )
            fs.writeFileSync(
                path.join(cmDir, 'coordinator-workflow.md'),
                '- [Part 1: Demo (1-1)](coordinator-workflow-part-1.md)\n',
                'utf8'
            )
            fs.writeFileSync(
                path.join(cmDir, 'coordinator-workflow-part-1.md'),
                '1. `test-cm-demo.md`\n',
                'utf8'
            )

            const ok = checkEmptyDomainChecksAndReqParity(tmpRoot)
            expect(ok).toBe(false)
            expect(errSpy).toHaveBeenCalledWith(
                'Duplicate entries in tool-group-requirements.md:',
                ['test-tool-group-demo.md']
            )
        } finally {
            errSpy.mockRestore()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })
})
