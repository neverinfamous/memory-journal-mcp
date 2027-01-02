import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
} from '../../src/audit/audit-arg-scope-classes.js'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { createAuditInterceptor } from '../../src/audit/interceptor.js'
import type { AuditEntry } from '../../src/audit/types.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import {
    coerceNumericStringIds,
    normalizeGenericFieldAliases,
} from '../../src/codemode/normalizers/generic-field-aliases.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { validateRpcOverrideBounds } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { normalizeAndAliasToolCall } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

const origEncryptionKey = process.env['DB_ENCRYPTION_KEY']

afterEach(() => {
    if (origEncryptionKey === undefined) delete process.env['DB_ENCRYPTION_KEY']
    else process.env['DB_ENCRYPTION_KEY'] = origEncryptionKey
})

async function createMemoryAdapter(): Promise<DatabaseAdapter> {
    process.env['DB_ENCRYPTION_KEY'] = ''
    const db = new DatabaseAdapter(':memory:')
    await db.initialize()
    return db
}

function makeRegistryConfig(): ToolHandlerConfig {
    return {
        runtime: new ServerRuntime(),
        projectRegistry: {
            'repo-a': { path: '/repos/repo-a', project_number: 5 },
            'repo-b': { path: '/repos/repo-b', project_number: 16 },
        },
    }
}

const REGISTRY_CONFIG: ToolHandlerConfig = makeRegistryConfig()

describe('Opt-In Cross-Workspace link_entries/unlink_entries, 5-Layer Alias Guards & Audit Scope', () => {
    it('enforces opt-in target_workspace_id on Personal link_entries/unlink_entries and rejects team/wildcard/mismatched scopes', async () => {
        const db = await createMemoryAdapter()
        const teamDb = await createMemoryAdapter()
        try {
            const src = db.createEntry({
                content: 'Source fix in repo-a',
                workspaceId: 'repo-a',
                projectNumber: 5,
            })
            const dst = db.createEntry({
                content: 'Target friction in repo-b',
                workspaceId: 'repo-b',
                projectNumber: 16,
            })

            // 1. Omitted target_workspace_id fails closed on cross-workspace endpoints
            const omittedTargetLink = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    relationship_type: 'resolved',
                    workspace_id: 'repo-a',
                    project_number: 5,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(omittedTargetLink['success']).toBe(false)
            expect(String(omittedTargetLink['error'])).toContain('Entry not found')

            // 2. Rejects target_workspace_id: '*' and target_project_number without target_workspace_id
            const wildcardTarget = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                    target_workspace_id: '*',
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(wildcardTarget['success']).toBe(false)
            expect(wildcardTarget['code']).toBe('VALIDATION_ERROR')

            const orphanTargetProj = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                    target_project_number: 16,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(orphanTargetProj['success']).toBe(false)
            expect(orphanTargetProj['code']).toBe('VALIDATION_ERROR')

            // 3. Rejects mismatched (target_workspace_id, target_project_number) against projectRegistry
            const mismatchedTargetProj = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-b',
                    target_project_number: 5,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(mismatchedTargetProj['success']).toBe(false)
            expect(mismatchedTargetProj['code']).toBe('VALIDATION_ERROR')

            // 4. Succeeds atomically and idempotently when explicit target_workspace_id + target_project_number match
            const okLink = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    relationship_type: 'resolves', // legacy alias -> 'resolved'
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-b',
                    target_project_number: '16', // string coercion parity
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(okLink['success']).toBe(true)
            expect(okLink['duplicate']).toBeUndefined()
            expect(
                (okLink['relationship'] as Record<string, unknown>)['relationshipType']
            ).toBe('resolved')

            const dupLink = (await callTool(
                'link_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    relationship_type: 'resolved',
                    workspace_id: 'repo-a',
                    target_workspace_id: 'repo-b',
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(dupLink['success']).toBe(true)
            expect(dupLink['duplicate']).toBe(true)

            // 5. Unlink without target_workspace_id fails closed; with target_workspace_id succeeds idempotently
            const omittedTargetUnlink = (await callTool(
                'unlink_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(omittedTargetUnlink['success']).toBe(false)

            const okUnlink = (await callTool(
                'unlink_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-b',
                    target_project_number: 16,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(okUnlink).toMatchObject({
                success: true,
                deleted: true,
                deleted_count: 1,
            })

            const repeatUnlink = (await callTool(
                'unlink_entries',
                {
                    from_entry_id: src.id,
                    to_entry_id: dst.id,
                    workspace_id: 'repo-a',
                    target_workspace_id: 'repo-b',
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(repeatUnlink).toMatchObject({
                success: true,
                deleted: false,
                deleted_count: 0,
            })

            // 6. team_link_entries / team_unlink_entries remain strictly single-workspace (.strict() rejects target_workspace_id)
            const t1 = teamDb.createEntry({
                content: 'Team A',
                workspaceId: 'repo-a',
                projectNumber: 5,
                author: 'alice',
            })
            const t2 = teamDb.createEntry({
                content: 'Team B',
                workspaceId: 'repo-a',
                projectNumber: 5,
                author: 'alice',
            })
            const teamConfig: ToolHandlerConfig = {
                ...REGISTRY_CONFIG,
                teamDefaultRole: 'admin',
            }
            const teamLinkReject = (await callTool(
                'team_link_entries',
                {
                    from_entry_id: t1.id,
                    to_entry_id: t2.id,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-b',
                },
                db,
                undefined,
                undefined,
                teamConfig,
                undefined,
                teamDb
            )) as Record<string, unknown>
            expect(teamLinkReject['success']).toBe(false)
            expect(teamLinkReject['code']).toBe('VALIDATION_ERROR')
        } finally {
            teamDb.close()
            db.close()
        }
    })

    it('preserves conflicting camel/snake aliases fail-closed across all 5 ingress and Code Mode normalizer layers', async () => {
        const db = await createMemoryAdapter()
        try {
            // Layer 1: Pre-SDK call-arg-snake / normalizeAndAliasToolCall
            const linkCallParams = {
                name: 'link_entries',
                arguments: {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    workspace_id: 'repo-a',
                    target_workspace_id: 'repo-b',
                    targetWorkspaceId: 'repo-c',
                } as Record<string, unknown>,
            }
            normalizeAndAliasToolCall(linkCallParams, REGISTRY_CONFIG.projectRegistry, false)
            const healedLinkConflict = linkCallParams.arguments
            expect(healedLinkConflict['target_workspace_id']).toBe('repo-b')
            expect(healedLinkConflict['targetWorkspaceId']).toBe('repo-c')

            const directConflictRes = (await callTool(
                'link_entries',
                healedLinkConflict,
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(directConflictRes['success']).toBe(false)
            expect(directConflictRes['code']).toBe('VALIDATION_ERROR')

            const visCallParams = {
                name: 'visualize_relationships',
                arguments: {
                    workspace_id: '*',
                    cross_workspace_only: true,
                    crossWorkspaceOnly: false,
                } as Record<string, unknown>,
            }
            normalizeAndAliasToolCall(visCallParams, REGISTRY_CONFIG.projectRegistry, false)
            const healedVisConflict = visCallParams.arguments
            expect(healedVisConflict['cross_workspace_only']).toBe(true)
            expect(healedVisConflict['crossWorkspaceOnly']).toBe(false)

            // ReDoS regression guard: '#'.repeat(50000) + 'X' runs in < 200ms (O(N), no quadratic backtracking)
            const t0 = performance.now()
            convertKeysToSnakeCase({ content: `${'#'.repeat(50_000)}X` }, 'createEntry')
            expect(performance.now() - t0).toBeLessThan(200)

            // Layer 2: dispatch-key-normalizer deepCamelToSnake (root + depth=2 batch items + blank target alias)
            const dispatchNorm = deepCamelToSnake({
                target_project_number: 16,
                targetProjectNumber: 99,
                cross_workspace_only: false,
                crossWorkspaceOnly: true,
                updates: [
                    {
                        entry_id: 1,
                        workspace_id: '*',
                        targetWorkspaceId: 'ws-a',
                        TargetWorkspaceId: 'ws-b',
                    },
                ],
            }) as Record<string, unknown>
            expect(dispatchNorm['targetProjectNumber']).toBe(99)
            expect(dispatchNorm['crossWorkspaceOnly']).toBe(true)
            const batchItem = (dispatchNorm['updates'] as Record<string, unknown>[])[0]!
            expect(batchItem['target_workspace_id']).toBe('ws-a')
            expect(batchItem['TargetWorkspaceId']).toBe('ws-b')

            const blankTargetAlias = convertKeysToSnakeCase(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'repo-b',
                    targetWorkspaceId: '',
                },
                'linkEntries'
            )
            expect(blankTargetAlias['targetWorkspaceId']).toBe('')

            // Layer 3 & 4: key-normalizer convertKeysToSnakeCase & generic-field-aliases
            const apiNorm = convertKeysToSnakeCase(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'repo-b',
                    targetWorkspaceId: 'repo-c',
                    target_project_number: '16',
                    targetProjectNumber: 99,
                },
                'linkEntries'
            )
            expect(apiNorm['targetWorkspaceId']).toBe('repo-c')
            expect(apiNorm['targetProjectNumber']).toBe(99)
            expect(apiNorm['target_project_number']).toBe(16)

            const equalCamelNorm = convertKeysToSnakeCase(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'repo-b',
                    targetWorkspaceId: 'repo-b', // equal -> safely deduplicated
                    target_project_number: '16',
                    targetProjectNumber: 16, // equal after coercion -> safely deduplicated
                },
                'linkEntries'
            )
            expect(equalCamelNorm['targetWorkspaceId']).toBeUndefined()
            expect(equalCamelNorm['targetProjectNumber']).toBeUndefined()
            expect(equalCamelNorm['target_project_number']).toBe(16)

            const genericNorm: Record<string, unknown> = {
                target_project_number: '16',
                targetProjectNumber: '16',
            }
            normalizeGenericFieldAliases(genericNorm, 'linkEntries')
            expect(coerceNumericStringIds(genericNorm, 'linkEntries')).toBeUndefined()
            expect(genericNorm['target_project_number']).toBe(16)
            expect(genericNorm['targetProjectNumber']).toBe(16)
            expect(
                coerceNumericStringIds({ target_project_number: '0' }, 'linkEntries')
            ).toBeDefined()

            // Layer 5: normalizeDispatchParams preserves source project_number inheritance on link_entries (F2)
            const tools = getTools(db, null, undefined, undefined, REGISTRY_CONFIG)
            const linkTool = tools.find((t) => t.name === 'link_entries')!
            const dispatched = await normalizeDispatchParams(
                linkTool,
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'repo-b',
                    target_project_number: 'repo-b',
                },
                {
                    sessionContext: { db, config: REGISTRY_CONFIG } as never,
                    workspaceId: 'repo-a',
                    projectId: 5,
                    explicitWorkspace: true,
                }
            )
            expect('params' in dispatched).toBe(true)
            if ('params' in dispatched) {
                const p = dispatched.params as Record<string, unknown>
                expect(p['workspace_id']).toBe('repo-a')
                expect(p['project_number']).toBe(5)
                expect(p['target_workspace_id']).toBe('repo-b')
                expect(p['target_project_number']).toBe(16)
            }
        } finally {
            db.close()
        }
    })

    it('enforces monotonic nested executeCode RPC bounds on target_project_number and target_workspace_id (F3)', async () => {
        const db = await createMemoryAdapter()
        try {
            const tools = getTools(db, null, undefined, undefined, REGISTRY_CONFIG)
            const linkTool = tools.find((t) => t.name === 'link_entries')!

            const foreignTargetProjErr = validateRpcOverrideBounds(
                linkTool,
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-a',
                    targetProjectNumber: 16,
                },
                { workspaceId: 'repo-a', projectNumber: 5 },
                REGISTRY_CONFIG.projectRegistry ?? {}
            )
            expect(foreignTargetProjErr).toBeDefined()
            expect(foreignTargetProjErr?.['code']).toBe('VALIDATION_ERROR')

            const foreignTargetWsErr = validateRpcOverrideBounds(
                linkTool,
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    workspace_id: 'repo-a',
                    target_workspace_id: 'repo-b',
                },
                { workspaceId: 'repo-a', projectNumber: 5 },
                REGISTRY_CONFIG.projectRegistry ?? {}
            )
            expect(foreignTargetWsErr).toBeDefined()
            expect(foreignTargetWsErr?.['code']).toBe('VALIDATION_ERROR')

            const omittedTargetProjPinnedErr = validateRpcOverrideBounds(
                linkTool,
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-a',
                },
                { workspaceId: 'repo-a', projectNumber: 5 },
                REGISTRY_CONFIG.projectRegistry ?? {}
            )
            expect(omittedTargetProjPinnedErr?.['code']).toBe('VALIDATION_ERROR')

            const sameScopeOk = validateRpcOverrideBounds(
                linkTool,
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-a',
                    target_project_number: 5,
                },
                { workspaceId: 'repo-a', projectNumber: 5 },
                REGISTRY_CONFIG.projectRegistry ?? {}
            )
            expect(sameScopeOk).toBeUndefined()

            const visualizeTool = tools.find((t) => t.name === 'visualize_relationships')!
            expect(
                validateRpcOverrideBounds(
                    visualizeTool,
                    { crossWorkspaceOnly: true },
                    { workspaceId: 'repo-a' },
                    REGISTRY_CONFIG.projectRegistry ?? {}
                )?.['code']
            ).toBe('VALIDATION_ERROR')
            expect(
                validateRpcOverrideBounds(
                    linkTool,
                    {
                        from_entry_id: 1,
                        to_entry_id: 2,
                        targetWorkspaceId: '*',
                        target_project_number: 99,
                    },
                    { projectNumber: 99 },
                    REGISTRY_CONFIG.projectRegistry ?? {}
                )?.['code']
            ).toBe('VALIDATION_ERROR')
            expect(
                validateRpcOverrideBounds(
                    visualizeTool,
                    { workspaceId: '*' },
                    { projectNumber: 99 },
                    REGISTRY_CONFIG.projectRegistry ?? {}
                )?.['code']
            ).toBe('VALIDATION_ERROR')
        } finally {
            db.close()
        }
    })

    it('suppresses ambiguous single-tenant AuditEntry workspaceId and projectNumber on cross-workspace/cross-project links (F4)', async () => {
        expect(
            extractRawWorkspaceArgClass({
                workspace_id: 'repo-a',
                target_workspace_id: 'repo-b',
            })
        ).toEqual({ kind: 'invalid' })
        expect(
            extractRawProjectArgClass({
                project_number: 5,
                target_project_number: 16,
            })
        ).toEqual({ kind: 'invalid' })
        expect(
            extractRawProjectArgClass({
                workspace_id: 'repo-a',
                project_number: 5,
                target_workspace_id: 'repo-b',
            })
        ).toEqual({ kind: 'invalid' })
        expect(
            extractRawProjectArgClass({
                project_number: 5,
                targetProjectNumber: '5',
            })
        ).toEqual({ kind: 'valid', projectNumber: 5 })

        const dir = await mkdtemp(join(tmpdir(), 'mj-cross-ws-audit-'))
        const logger = new AuditLogger({
            enabled: true,
            logPath: join(dir, 'audit.jsonl'),
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        try {
            const interceptor = createAuditInterceptor(logger)
            await interceptor.around(
                'link_entries',
                {
                    from_entry_id: 10,
                    to_entry_id: 20,
                    workspace_id: 'repo-a',
                    project_number: 5,
                    target_workspace_id: 'repo-b',
                    target_project_number: 16,
                },
                () => Promise.resolve({ success: true })
            )
            await logger.flush()
            const raw = await readFile(join(dir, 'audit.jsonl'), 'utf-8')
            const entry = JSON.parse(raw.trim()) as AuditEntry
            expect(entry.tool).toBe('link_entries')
            expect(entry.workspaceId).toBeUndefined()
            expect(entry.projectNumber).toBeUndefined()
        } finally {
            await logger.close()
            await rm(dir, { recursive: true, force: true })
        }
    })
})
