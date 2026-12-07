/**
 * Phase C.2 & C.3 (`P2`) Verification:
 * - `unlink_entries` & `team_unlink_entries` (specific type, omitted all-edge delete, idempotent 0-match,
 *   scope/project/self-loop/wildcard/strict errors, OAuth scopes, `readonly` / `-write` filtering,
 *   Team RBAC author ownership, and Code Mode bindings/positional args)
 * - `team_visualize_relationships` feature parity (`limit: 20` default on `entry_id`, pre-hop `relationship_type`,
 *   `include_content`, `format: 'mermaid' | 'edges' | 'both'`, typed `TEAM_MERMAID_REL_SYMBOLS` arrows,
 *   and delegation forwarding from personal `visualize_relationships` + Code Mode silent team auto-route)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { getRelationshipTools } from '../../src/handlers/tools/relationships.js'
import { getTeamRelationshipTools } from '../../src/handlers/tools/team/relationship-tools.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { SCOPES, TOOL_GROUP_SCOPES, TOOL_SCOPE_OVERRIDES } from '../../src/auth/scopes.js'
import {
    filterTools,
    isFilterEffectivelyReadOnly,
    isToolVisibleForFilter,
    parseToolFilter,
} from '../../src/filtering/tool-filter.js'
import { createJournalApi } from '../../src/codemode/api/journal-api.js'
import { buildSandboxBindingsMap } from '../../src/codemode/api/sandbox-bindings.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

const FULL_AUTH: AuthenticatedContext = {
    authenticated: true,
    claims: { sub: 'alice', scopes: ['read', 'write', 'team', 'admin'], exp: 0, iat: 0, iss: '', aud: '' },
    scopes: ['read', 'write', 'team', 'admin'],
}

const READ_ONLY_AUTH: AuthenticatedContext = {
    authenticated: true,
    claims: { sub: 'alice', scopes: ['read'], exp: 0, iat: 0, iss: '', aud: '' },
    scopes: ['read'],
}

describe('unlink_entries, team_unlink_entries & team_visualize_relationships Parity', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        runtime = new ServerRuntime()
    })

    afterEach(() => {
        db.close()
        teamDb.close()
    })

    it('registers unlink_entries and team_unlink_entries in OAuth scopes and readonly/-write filters', () => {
        expect(TOOL_SCOPE_OVERRIDES['unlink_entries']).toBe(SCOPES.WRITE)
        expect(TOOL_GROUP_SCOPES['team']).toBe(SCOPES.TEAM)

        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly'))).toBe(true)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly,+unlink_entries'))).toBe(false)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly,+team_unlink_entries'))).toBe(
            false
        )

        const allTools = getTools(db, null, undefined, undefined, { runtime }, teamDb)
        for (const filterStr of ['readonly', '-write']) {
            const parsed = parseToolFilter(filterStr)
            const filtered = filterTools(allTools, parsed).filter((t) =>
                isToolVisibleForFilter(t.name, t.annotations?.readOnlyHint, filterStr)
            )
            const names = new Set(filtered.map((t) => t.name))
            expect(names.has('unlink_entries')).toBe(false)
            expect(names.has('team_unlink_entries')).toBe(false)
            expect(names.has('visualize_relationships')).toBe(true)
        }
    })

    it('unlinks specific relationship_type, all directed edges when omitted, and returns idempotent 0-match', async () => {
        const a = db.createEntry({ content: 'Entry A', workspaceId: 'ws-u', projectNumber: 5 })
        const b = db.createEntry({ content: 'Entry B', workspaceId: 'ws-u', projectNumber: 5 })
        db.linkEntries(a.id, b.id, 'references', undefined, 'ws-u')
        db.linkEntries(a.id, b.id, 'implements', undefined, 'ws-u')
        db.linkEntries(b.id, a.id, 'references', undefined, 'ws-u')

        // Specific type via legacy alias ('relates_to' -> 'references')
        const single = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'unlink_entries',
                { from_entry_id: a.id, to_entry_id: b.id, relationship_type: 'relates_to', workspace_id: 'ws-u' },
                db,
                undefined,
                undefined,
                { runtime }
            )
        )) as { success: boolean; deleted: boolean; deleted_count: number }
        expect(single).toMatchObject({ success: true, deleted: true, deleted_count: 1 })
        expect(db.getRelationships(a.id, 'ws-u')).toHaveLength(2)

        // Omitted type removes remaining a -> b edges while preserving reverse b -> a
        const allDirected = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'unlink_entries',
                { from: a.id, to: b.id, workspace_id: 'ws-u', project_number: 5 },
                db,
                undefined,
                undefined,
                { runtime }
            )
        )) as { success: boolean; deleted: boolean; deleted_count: number }
        expect(allDirected).toMatchObject({ success: true, deleted: true, deleted_count: 1 })
        const remaining = db.getRelationships(a.id, 'ws-u')
        expect(remaining).toHaveLength(1)
        expect(remaining[0]).toMatchObject({ fromEntryId: b.id, toEntryId: a.id })

        // Repeat call is idempotent (deleted: false, deleted_count: 0)
        const zeroMatch = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'unlink_entries',
                { from_entry_id: a.id, to_entry_id: b.id, workspace_id: 'ws-u' },
                db,
                undefined,
                undefined,
                { runtime }
            )
        )) as { success: boolean; deleted: boolean; deleted_count: number }
        expect(zeroMatch).toMatchObject({ success: true, deleted: false, deleted_count: 0 })
    })

    it('enforces validation, scope, project membership, and OAuth write scope on unlink_entries', async () => {
        const a = db.createEntry({ content: 'Entry A', workspaceId: 'ws-u', projectNumber: 5 })
        const b = db.createEntry({ content: 'Entry B', workspaceId: 'ws-u', projectNumber: 5 })
        const otherWs = db.createEntry({ content: 'Foreign WS', workspaceId: 'ws-other', projectNumber: 5 })

        // Insufficient OAuth scope ('read' without 'write') throws PermissionError
        await expect(
            runWithAuthContext(READ_ONLY_AUTH, () =>
                callTool(
                    'unlink_entries',
                    { from_entry_id: a.id, to_entry_id: b.id, workspace_id: 'ws-u' },
                    db,
                    undefined,
                    undefined,
                    { runtime }
                )
            )
        ).rejects.toThrow(/insufficient scope/)

        for (const badArgs of [
            { from_entry_id: a.id, to_entry_id: a.id, workspace_id: 'ws-u' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: '*' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: '   ' },
            { from_entry_id: a.id, from: b.id, to_entry_id: b.id, workspace_id: 'ws-u' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: 'ws-u', unknown_extra: 1 },
        ]) {
            const res = (await runWithAuthContext(FULL_AUTH, () =>
                callTool('unlink_entries', badArgs, db, undefined, undefined, { runtime })
            )) as { success: boolean; code?: string }
            expect(res).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })
        }

        for (const notFoundArgs of [
            { from_entry_id: 99999, to_entry_id: b.id, workspace_id: 'ws-u' },
            { from_entry_id: a.id, to_entry_id: otherWs.id, workspace_id: 'ws-u' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: 'ws-u', project_number: 999 },
        ]) {
            const res = (await runWithAuthContext(FULL_AUTH, () =>
                callTool('unlink_entries', notFoundArgs, db, undefined, undefined, { runtime })
            )) as { success: boolean; code?: string }
            expect(res).toMatchObject({ success: false, code: 'RESOURCE_NOT_FOUND' })
        }
    })

    it('enforces directed-edge author RBAC on team_unlink_entries (member own-entry vs foreign-author vs admin vs viewer)', async () => {
        const aliceEntry = teamDb.createEntry({
            content: 'Alice source',
            workspaceId: 'ws-rbac',
            projectNumber: 5,
            author: 'alice',
        })
        const bobEntry = teamDb.createEntry({
            content: 'Bob source',
            workspaceId: 'ws-rbac',
            projectNumber: 5,
            author: 'bob',
        })
        teamDb.linkEntries(aliceEntry.id, bobEntry.id, 'references', undefined, 'ws-rbac')
        teamDb.linkEntries(bobEntry.id, aliceEntry.id, 'blocked_by', undefined, 'ws-rbac')

        const nativeTeam = (
            teamDb as unknown as {
                connection: { getNativeDb: () => { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }
            }
        ).connection.getNativeDb()
        nativeTeam
            .prepare('INSERT INTO team_members (author, role) VALUES (?, ?), (?, ?), (?, ?), (?, ?)')
            .run('admin_user', 'admin', 'alice', 'member', 'bob', 'member', 'eve', 'viewer')

        const execAs = (author: string, fromId: number, toId: number): Promise<Record<string, unknown>> =>
            runWithAuthContext(
                {
                    authenticated: true,
                    claims: { sub: author, scopes: ['read', 'write', 'team'], exp: 0, iat: 0, iss: '', aud: '' },
                    scopes: ['read', 'write', 'team'],
                },
                () =>
                    callTool(
                        'team_unlink_entries',
                        {
                            workspace_id: 'ws-rbac',
                            project_number: 5,
                            from_entry_id: fromId,
                            to_entry_id: toId,
                        },
                        db,
                        undefined,
                        undefined,
                        { runtime, teamAuthor: author },
                        undefined,
                        teamDb
                    )
            ) as Promise<Record<string, unknown>>

        // Viewer denied
        const viewerDenied = await execAs('eve', aliceEntry.id, bobEntry.id)
        expect(viewerDenied).toMatchObject({ success: false, code: 'AUTHORIZATION_FAILED' })

        // Member denied when unlinking edge originating from foreign-authored entry (bobEntry)
        const foreignDenied = await execAs('alice', bobEntry.id, aliceEntry.id)
        expect(foreignDenied).toMatchObject({ success: false, code: 'PERMISSION_DENIED' })

        // Member allowed when unlinking edge originating from own entry (aliceEntry)
        const ownAllowed = await execAs('alice', aliceEntry.id, bobEntry.id)
        expect(ownAllowed).toMatchObject({ success: true, deleted: true, deleted_count: 1 })

        // Admin allowed on any author's edge
        const adminAllowed = await execAs('admin_user', bobEntry.id, aliceEntry.id)
        expect(adminAllowed).toMatchObject({ success: true, deleted: true, deleted_count: 1 })
    })

    it('wires Code Mode bindings, positional args, and team_visualize_relationships feature parity', async () => {
        const t1 = teamDb.createEntry({
            content: 'Team root node',
            workspaceId: 'ws-viz',
            projectNumber: 5,
            author: 'alice',
        })
        const t2 = teamDb.createEntry({
            content: 'Team target node',
            workspaceId: 'ws-viz',
            projectNumber: 5,
            author: 'alice',
        })
        const t3 = teamDb.createEntry({
            content: 'Unrelated references hop',
            workspaceId: 'ws-viz',
            projectNumber: 5,
            author: 'alice',
        })
        teamDb.linkEntries(t1.id, t2.id, 'implements', undefined, 'ws-viz')
        teamDb.linkEntries(t2.id, t3.id, 'references', undefined, 'ws-viz')

        // Direct team_visualize_relationships with relationship_type pre-hop filter, include_content: false, format: 'both'
        const viz = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'team_visualize_relationships',
                {
                    workspace_id: 'ws-viz',
                    project_number: 5,
                    entry_id: t1.id,
                    depth: 2,
                    relationship_type: 'implements',
                    include_content: false,
                    format: 'both',
                },
                db,
                undefined,
                undefined,
                { runtime },
                undefined,
                teamDb
            )
        )) as {
            success: boolean
            mermaid: string
            nodeCount: number
            edgeCount: number
            nodes: { id: number; label: string }[]
        }
        expect(viz.success).toBe(true)
        expect(viz.nodeCount).toBe(2)
        expect(viz.edgeCount).toBe(1)
        expect(viz.mermaid).toContain('graph LR')
        expect(viz.mermaid).toContain(`e${String(t1.id)} ==>|implements| e${String(t2.id)}`)
        expect(viz.nodes.find((n) => n.id === t1.id)?.label).toBe(`#${String(t1.id)}`)

        // format: 'edges' omits mermaid; format: 'mermaid' omits nodes/edges
        const edgesOnly = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'team_visualize_relationships',
                { workspace_id: 'ws-viz', project_number: 5, entry_id: t1.id, format: 'edges' },
                db,
                undefined,
                undefined,
                { runtime },
                undefined,
                teamDb
            )
        )) as Record<string, unknown>
        expect(edgesOnly['mermaid']).toBeUndefined()
        expect(Array.isArray(edgesOnly['edges'])).toBe(true)

        // Personal visualize_relationships(source: 'team') forwards relationship_type, include_content, and format
        const delegated = (await runWithAuthContext(FULL_AUTH, () =>
            callTool(
                'visualize_relationships',
                {
                    workspace_id: 'ws-viz',
                    project_number: 5,
                    source: 'team',
                    entry_id: t1.id,
                    relationship_type: 'implements',
                    format: 'mermaid',
                },
                db,
                undefined,
                undefined,
                { runtime },
                undefined,
                teamDb
            )
        )) as Record<string, unknown>
        expect(delegated['success']).toBe(true)
        expect(String(delegated['mermaid'])).toContain('==>|implements|')
        expect(delegated['nodes']).toBeUndefined()

        // Code Mode API + top-level sandbox binding + positional arg invocation + SecureDispatcher scope injection
        const p1 = db.createEntry({ content: 'CM pos 1', workspaceId: 'ws-cm', projectNumber: 1 })
        const p2 = db.createEntry({ content: 'CM pos 2', workspaceId: 'ws-cm', projectNumber: 1 })
        db.linkEntries(p1.id, p2.id, 'resolved', undefined, 'ws-cm')
        const cmConfig = { runtime, projectRegistry: { 'ws-cm': { path: '.', project_number: 1 } } }
        const sessionContext = { db, teamDb, config: cmConfig }
        const tools = [...getRelationshipTools(sessionContext), ...getTeamRelationshipTools(sessionContext)]
        const dispatcher = createSecureDispatcher({
            tools,
            sessionContext,
            projectId: 1,
            workspaceId: 'ws-cm',
            explicitWorkspace: true,
            explicitProject: true,
            autoVersion: false,
            dryRun: false,
        })
        const api = createJournalApi(tools, dispatcher)
        const bindings = buildSandboxBindingsMap(api)
        expect(typeof api.relationships['unlinkEntries']).toBe('function')
        expect(typeof api.team['teamUnlinkEntries']).toBe('function')
        expect(typeof bindings['unlinkEntries']).toBe('function')
        expect(typeof bindings['unlink_entries']).toBe('function')
        const posUnlink = await runWithAuthContext(FULL_AUTH, () =>
            (bindings['unlinkEntries'] as (...a: unknown[]) => Promise<Record<string, unknown>>)(
                p1.id,
                p2.id,
                'resolves'
            )
        )
        expect(posUnlink).toEqual({
            success: true,
            deleted: true,
            deleted_count: 1,
            message: `Unlinked 1 relationship(s) ${String(p1.id)} → ${String(p2.id)} (resolved)`,
        })
    })
})
