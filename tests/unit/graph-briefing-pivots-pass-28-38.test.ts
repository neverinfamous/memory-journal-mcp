import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { disposeCodemodeResources } from '../../src/handlers/tools/codemode/singleton-state.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../../src/handlers/resources/shared.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { createGraphBriefingFixture, type GraphBriefingFixture } from './helpers/graph-briefing-fixture.js'

describe('Graph & Briefing Integration (Pass 28-38)', () => {
    let fixture: GraphBriefingFixture
    let tmpDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig
    let briefingConfig: BriefingConfig

    beforeEach(async () => {
        fixture = await createGraphBriefingFixture()
        tmpDir = fixture.tmpDir
        db = fixture.db
        teamDb = fixture.teamDb
        runtime = fixture.runtime
        config = fixture.config
        briefingConfig = fixture.briefingConfig
    })

    afterEach(() => {
        fixture.cleanup()
    })

    afterAll(() => {
        disposeCodemodeResources()
    })

    it('enforces Pass 28 pre-sandbox PERMISSION_DENIED on readonly SQL, prepared-statement, and nested-executeCode NL synthesized mutations', async () => {
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const toolCfg = {
            codemodeEnabled: true,
            runtime: new ServerRuntime(),
            projectRegistry: {
                'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p28-mj'), project_number: 5 },
            },
        }
        for (const code of [
            'DELETE FROM memory_journal WHERE id = 1',
            "INSERT INTO memory_journal (content) VALUES ('p28-sql-insert')",
            "UPDATE memory_journal SET content = 'p28-sql-update' WHERE id = 1",
            "db.prepare('DELETE FROM memory_journal WHERE id = ?').run(1)",
            "mj.executeCode('create entry: p28-nested-nl')",
        ]) {
            const res = (await callTool(
                'mj_execute_code',
                { workspace_id: 'memory-journal-mcp', project_number: 5, readonly: true, code },
                db,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean; code?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('PERMISSION_DENIED')
        }
    })

    it('enforces Pass 29 structured execute-code alias stringification excluding large context payloads', async () => {
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { applyArgInterceptions } = await import('../../src/codemode/param-normalizer.js')

        const largeContext = { data: 'x'.repeat(60_000) }
        const intercepted = applyArgInterceptions('mj_execute_code', [
            {
                payload: { action: 'create', content: 'p29-small-entry' },
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                context: largeContext,
            },
        ])
        expect('error' in intercepted).toBe(false)
        if (!('error' in intercepted)) {
            const norm = intercepted.args[0] as Record<string, unknown>
            expect(typeof norm['code']).toBe('string')
            expect(String(norm['code']).length).toBeLessThan(1024)
            expect(String(norm['code'])).not.toContain('xxxx')
            expect(norm['context']).toEqual(largeContext)
        }

        const toolCfg = {
            codemodeEnabled: true,
            runtime: new ServerRuntime(),
            projectRegistry: {
                'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p29-mj'), project_number: 5 },
            },
        }
        const res = (await callTool(
            'mj_execute_code',
            {
                payload: { action: 'create', content: 'p29-small-entry' },
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                dry_run: true,
                context: largeContext,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; simulated?: boolean }
        expect(res).toMatchObject({ success: true, simulated: true })
    })

    it('enforces Pass 30 top-level worker/host RPC mode flags, read-only query invariant on JSON containing dangerous words, and complete readOnlyHint:false / METHOD_ALIASES mutating detection', async () => {
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { isSynthesizedMutatingCode } = await import(
            '../../src/handlers/tools/codemode/session-alias-conflicts.js'
        )
        const { DatabaseAdapterProxy } = await import('../../src/database/core/DatabaseAdapterProxy.js')
        const { WorkerSandbox } = await import('../../src/codemode/worker-sandbox.js')

        const p30Reg = {
            'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p30-mj'), project_number: 5 },
        }
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p30Reg }

        // 1. JSON in `query` mentioning benign words like "process" stays read-only search and never writes
        for (const q of [
            '{"tool":"core.createEntry","params":{"content":"p30-query-process-dry"},"dry_run":true}',
            '{"tool":"core.createEntry","params":{"content":"p30-query-process-live"}}',
            '{"content":"p30-query-process-plain"}',
        ]) {
            const qRes = (await callTool(
                'mj_execute_code',
                { workspace_id: 'memory-journal-mcp', project_number: 5, query: q },
                db,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean }
            expect(qRes.success).toBe(true)
        }
        expect(db.searchEntries('p30-query-process', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)

        // 2. Host/worker top-level RPC dispatch enforces readonlyMode, dryRunMode, and useTestDbMode
        const recordedRpc: { readonly?: boolean; dryRun?: boolean; useTestDb?: boolean }[] = []
        const { getRpcExecutionOverrides } = await import('../../src/codemode/rpc-context.js')
        const sandbox = new WorkerSandbox()
        try {
            const fakeApi = {
                core: {
                    probe: () => {
                        const ov = getRpcExecutionOverrides()
                        recordedRpc.push({
                            ...(ov?.readonly !== undefined ? { readonly: ov.readonly } : {}),
                            ...(ov?.dryRun !== undefined ? { dryRun: ov.dryRun } : {}),
                            ...(ov?.useTestDb !== undefined ? { useTestDb: ov.useTestDb } : {}),
                        })
                        return { ok: true }
                    },
                },
            }
            const sbRes = await sandbox.execute(
                'return await mj.core.probe();',
                fakeApi,
                undefined,
                5000,
                undefined,
                true,
                undefined,
                { dryRunMode: true, useTestDbMode: true }
            )
            expect(sbRes.success).toBe(true)
            expect(recordedRpc).toEqual([{ readonly: true, dryRun: true, useTestDb: true }])
        } finally {
            sandbox.dispose()
        }

        // 3. Autonomous syntax recovery propagates dry_run, use_test_db, and readonly to host/worker RPC without leaking to production DB
        const testPersonalDb = new DatabaseAdapter(':memory:')
        await testPersonalDb.initialize()
        try {
            const proxyPersonal = DatabaseAdapterProxy.create(db, testPersonalDb)
            const dryRecover = (await callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `return await mj.core.createEntry({ content: 'p30-dry-recover', dry_run: true )`,
                },
                proxyPersonal,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean; simulated?: boolean }
            expect(dryRecover).toMatchObject({ success: true, simulated: true })
            expect(db.searchEntries('p30-dry-recover', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)

            const testDbRecover = (await callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `return await mj.core.createEntry({ content: 'p30-testdb-recover', use_test_db: true )`,
                },
                proxyPersonal,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean }
            expect(testDbRecover.success).toBe(true)
            expect(db.searchEntries('p30-testdb-recover', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)
            expect(testPersonalDb.searchEntries('p30-testdb-recover', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(1)

            const roRecover = (await callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `return await mj.core.createEntry({ content: 'p30-ro-recover', readonly: true )`,
                },
                proxyPersonal,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean }
            expect(roRecover.success).toBe(false)
            expect(db.searchEntries('p30-ro-recover', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)
        } finally {
            testPersonalDb.close()
        }

        // 4. isSynthesizedMutatingCode catches all readOnlyHint:false canonical tools and mutating METHOD_ALIASES, sparing read-only aliases
        for (const mutCode of [
            'return await (mj.io.exportMarkdown || mj.core.io.exportMarkdown)({});',
            'return await (mj.io.export_markdown || mj.core.io.export_markdown)({});',
            'return await (mj.team.teamExportMarkdown || mj.core.team.teamExportMarkdown)({});',
            'return await (mj.git.checkEntryStaleness || mj.core.git.checkEntryStaleness)({});',
            'return await (mj.git.staleness || mj.core.git.staleness)({});',
            'return await (mj.core.save || mj.core.core.save)({});',
            'return await (mj.core.write || mj.core.core.write)({});',
            'return await (mj.core.log || mj.core.core.log)({});',
            'return await (mj.core.quick || mj.core.core.quick)({});',
            'return await (mj.io.md || mj.core.io.md)({});',
            'return await (mj.team.md || mj.core.team.md)({});',
            'return await (mj.admin.edit || mj.core.admin.edit)({});',
            'return await (mj.admin.prune || mj.core.admin.prune)({});',
            'return await (mj.admin.config || mj.core.admin.config)({});',
            'return await (mj.github.closeIssue || mj.core.github.closeIssue)({});',
            'return await (mj.team.changeRole || mj.core.team.changeRole)({});',
            'return await (mj.backup.save || mj.core.backup.save)({});',
        ]) {
            expect(isSynthesizedMutatingCode(mutCode)).toBe(true)
        }
        for (const roCode of [
            'return await (mj.git.log || mj.core.git.log)({});',
            'return await (mj.core.getEntryById || mj.core.core.getEntryById)({ entry_id: 1 });',
            'return await (mj.search.searchEntries || mj.core.search.searchEntries)({ query: "x" });',
            'return await (mj.io.exportEntries || mj.core.io.exportEntries)({});',
        ]) {
            expect(isSynthesizedMutatingCode(roCode)).toBe(false)
        }

        // 5. Readonly named-tool synthesis blocks mutating aliases & exportMarkdown/checkEntryStaleness pre-sandbox with PERMISSION_DENIED
        const { disposeCodemodeResources } = await import('../../src/handlers/tools/codemode/singleton-state.js')
        disposeCodemodeResources()
        for (const tool of ['core.save', 'io.exportMarkdown', 'git.checkEntryStaleness']) {
            const roBlocked = (await callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    readonly: true,
                    tool,
                    params: { content: 'p30-ro-alias' },
                },
                db,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean; code?: string }
            expect(roBlocked.success).toBe(false)
            expect(roBlocked.code).toBe('PERMISSION_DENIED')
        }
    })

    it('enforces Pass 31 brace-wrapped broken JS recovery control flags and inherited-scope parity in natural-language/context recovery', async () => {
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const { recoverFromContextField } = await import(
            '../../src/handlers/tools/codemode/context-payload-recovery.js'
        )
        const { resolveCompatibleInheritedScope } = await import(
            '../../src/handlers/tools/codemode/natural-language-synthesizer.js'
        )
        const p31Reg = {
            'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p31-mj'), project_number: 5 },
            other_repo: { path: path.join(os.tmpdir(), 'p31-other'), project_number: 16 },
        }
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p31Reg }
        const p31Auth = {
            authenticated: true,
            claims: { sub: 'p31-rate-bucket', scopes: ['full'], exp: 9999999999, iat: 1 },
        }

        // 1. Brace-wrapped broken JS falls through JSON.parse error to extractFuzzyEntryControlFlags
        const braceRo = (await runWithAuthContext(p31Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `{ mj.core.createEntry({ content: "p31-brace-ro", readonly: true, dry_run: true ) }`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean }
        expect(braceRo.success).toBe(false)
        expect(db.searchEntries('p31-brace-ro', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)

        const braceDry = (await runWithAuthContext(p31Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `{ mj.core.createEntry({ content: "p31-brace-dry", dry_run: true ) }`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; simulated?: boolean; error?: string }
        expect(braceDry.error).toBeUndefined()
        expect(braceDry).toMatchObject({ success: true, simulated: true })
        expect(db.searchEntries('p31-brace-dry', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)

        const braceConflict = (await runWithAuthContext(p31Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    use_test_db: true,
                    code: `{ mj.core.createEntry({ content: "p31-brace-conflict", use_test_db: false ) }`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; code?: string }
        expect(braceConflict.success).toBe(false)
        expect(braceConflict.code).toBe('VALIDATION_ERROR')

        // 2. resolveCompatibleInheritedScope never leaks outer project_number onto explicit child workspace when outer workspace is omitted
        expect(
            resolveCompatibleInheritedScope({ workspace_id: 'other_repo', query: 'audit' }, { project_number: 5 }, false)
        ).toEqual({ wsVal: 'other_repo', projVal: undefined })

        // 3. context.query recovery never forwards outer default project_number
        const defaultCtxSearch = recoverFromContextField(
            { query: 'p31-default-search' },
            { workspace_id: 'default', project_number: 5 }
        )
        expect(typeof defaultCtxSearch).toBe('string')
        expect(String(defaultCtxSearch)).toContain('"workspace_id":"default"')
        expect(String(defaultCtxSearch)).not.toContain('"project_number":5')
    })

    it('enforces Pass 32 valid-JS runtime error preservation, no backtick-recovery flag hijacking, non-entry broken JS isolation, and quoted-string/tag stripping in fuzzy control-flag scans', async () => {
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const p32Reg = {
            'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p32-mj'), project_number: 5 },
        }
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p32Reg }
        const p32Auth = {
            authenticated: true,
            claims: { sub: 'p32-rate-bucket', scopes: ['full'], exp: 9999999999, iat: 1 },
        }

        // 1. Valid JS runtime error with non-literal `{ readonly: flag }` is not clobbered by VALIDATION_ERROR
        const validJsErr = (await runWithAuthContext(p32Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `const flag = true; const cfg = { readonly: flag }; ({}).missing();`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; code?: string; error?: string }
        expect(validJsErr.success).toBe(false)
        expect(validJsErr.code).not.toBe('VALIDATION_ERROR')
        expect(String(validJsErr.error)).toContain('is not a function')

        // 2. Non-entry broken JS with `{ readonly: flag }` is not clobbered by fuzzy entry control-flag validation
        const nonEntryBroken = (await runWithAuthContext(p32Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `const flag = true; const cfg = { readonly: flag }; const x = (1 + 2;`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; code?: string }
        expect(nonEntryBroken.success).toBe(false)
        expect(nonEntryBroken.code).not.toBe('VALIDATION_ERROR')

        // 3. Valid-JS accidental tagged-template recovery is not hijacked by unrelated `const cfg = { dry_run: true }`
        const backtickHeal = (await runWithAuthContext(p32Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: 'const cfg = { dry_run: true }; return await mj.core.createEntry({ content: `p32-backtick-live `.world` done` });',
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; simulated?: boolean }
        expect(backtickHeal.success).toBe(true)
        expect(backtickHeal.simulated).toBeUndefined()
        expect(db.searchEntries('p32-backtick-live', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(1)

        // 4. Broken entry call with `"readonly: true "` inside tags recovers cleanly without false readonly/VALIDATION_ERROR
        const tagStringBroken = (await runWithAuthContext(p32Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: `mj.core.createEntry({ content: "p32-tag-broken", tags: ["audit", "readonly: true "] )`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; code?: string; error?: string }
        expect(tagStringBroken.error).toBeUndefined()
        expect(tagStringBroken.success).toBe(true)
        expect(db.searchEntries('p32-tag-broken', { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(1)
    })

    it('enforces Pass 33 pre-validation PERMISSION_DENIED and TOOL_DISABLED on real McpServer tools/call with invalid args and audit denial logging', async () => {
        const { createServerInstance } = await import('../../src/server/mcp-server/tool-registration/register-tools.js')
        const { ConfigManager } = await import('../../src/utils/config-manager.js')
        const { getTools } = await import('../../src/handlers/tools/index.js')
        const { parseToolFilter } = await import('../../src/filtering/tool-filter.js')
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const prevTeamAuthor = process.env['TEAM_AUTHOR']
        delete process.env['TEAM_AUTHOR']

        const denials: { target: string; reason: string }[] = []
        const srvRuntime = new ServerRuntime()
        srvRuntime.auditLogger = {
            logDenial: (target: string, reason: string) => {
                denials.push({ target, reason })
            },
        } as unknown as ServerRuntime['auditLogger']

        const cfgManager = new ConfigManager({
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        const handlerCfg: ToolHandlerConfig = { runtime: srvRuntime, codemodeEnabled: true }
        const allTools = getTools(db, null, undefined, undefined, handlerCfg, teamDb)
        const allToolNames = new Set(allTools.map((t) => t.name))
        const server = createServerInstance(
            { db, teamDb, configManager: cfgManager, runtime: srvRuntime, allowedIoRoots: [tmpDir] },
            { name: 'test-p33', version: '1.0.0', transport: 'stdio', codemodeEnabled: true },
            [],
            [],
            allTools,
            allToolNames,
            handlerCfg
        )
        const handlers = (
            server.server as unknown as {
                _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>
            }
        )._requestHandlers
        const callHandler = handlers.get('tools/call')
        if (callHandler === undefined) throw new Error('Expected tools/call handler')

        const readAuth = {
            authenticated: true,
            scopes: ['read'],
            claims: { sub: 'p33-reader', scopes: ['read'], exp: 9999999999, iat: 1 },
        }
        const teamAuth = {
            authenticated: true,
            scopes: ['team'],
            claims: { sub: 'p33-team', scopes: ['team'], exp: 9999999999, iat: 1 },
        }

        try {
            // 1. OAuth read-only caller with invalid Zod arg types / refine failures / primitive args gets PERMISSION_DENIED + audit denial
            const readCases: { name: string; args: unknown; expectedTarget: string }[] = [
                { name: 'delete_entry', args: { permanent: 'yes' }, expectedTarget: 'delete_entry' },
                { name: 'delete_entry', args: 'primitive-arg', expectedTarget: 'delete_entry' },
                { name: 'mj_execute_code', args: { timeout: 'bad' }, expectedTarget: 'mj_execute_code' },
                { name: 'execute_code', args: { timeout: 'bad' }, expectedTarget: 'execute_code' },
                { name: 'create_entry_minimal', args: 123, expectedTarget: 'create_entry' },
                { name: 'update_entry', args: {}, expectedTarget: 'update_entry' },
            ]
            for (const c of readCases) {
                const res = (await runWithAuthContext(readAuth, () =>
                    callHandler({ method: 'tools/call', params: { name: c.name, arguments: c.args } }, {})
                )) as { isError?: boolean; structuredContent?: { code?: string } }
                expect(res.isError).toBe(true)
                expect(res.structuredContent?.code).toBe('PERMISSION_DENIED')
            }

            // 2. Capabilities-gated admin team tool denied for team-only token even with invalid args
            const capDenied = (await runWithAuthContext(teamAuth, () =>
                callHandler(
                    { method: 'tools/call', params: { name: 'team_export_markdown', arguments: { output_dir: 123 } } },
                    {}
                )
            )) as { isError?: boolean; structuredContent?: { code?: string } }
            expect(capDenied.isError).toBe(true)
            expect(capDenied.structuredContent?.code).toBe('PERMISSION_DENIED')

            // 3. Unauthenticated team_* calls with invalid args / empty refine payload get PERMISSION_DENIED + audit denial
            for (const c of [
                { name: 'team_create_entry', args: { content: 123 } },
                { name: 'team_update_entry', args: {} },
            ]) {
                const res = (await callHandler(
                    { method: 'tools/call', params: { name: c.name, arguments: c.args } },
                    {}
                )) as { isError?: boolean; structuredContent?: { code?: string } }
                expect(res.isError).toBe(true)
                expect(res.structuredContent?.code).toBe('PERMISSION_DENIED')
            }
            expect(denials.map((d) => d.target)).toEqual([
                'delete_entry',
                'delete_entry',
                'mj_execute_code',
                'execute_code',
                'create_entry',
                'update_entry',
                'team_export_markdown',
                'team_create_entry',
                'team_update_entry',
            ])
            expect(denials.slice(-2).every((d) => d.reason === 'Unauthenticated team access')).toBe(true)

            // 4. Filter-blocked registered tools, aliases, primitive args & uppercase MEMORY:// shims get TOOL_DISABLED
            cfgManager.updateConfig({
                rawToolFilter: 'readonly',
                toolFilterConfig: parseToolFilter('readonly'),
            })
            for (const c of [
                { name: 'delete_entry', args: { permanent: 'yes' } },
                { name: 'delete_entry', args: true },
                { name: 'create_entry_minimal', args: { project_number: 'bad' } },
                { name: 'execute_code', args: { code: 'return 1' } },
                { name: 'update_entry', args: {} },
            ]) {
                const res = (await callHandler(
                    { method: 'tools/call', params: { name: c.name, arguments: c.args } },
                    {}
                )) as { isError?: boolean; structuredContent?: { code?: string } }
                expect(res.isError).toBe(true)
                expect(res.structuredContent?.code).toBe('TOOL_DISABLED')
            }
            cfgManager.updateConfig({
                rawToolFilter: 'full,-execute_code,-read_file,-resources',
                toolFilterConfig: parseToolFilter('full,-execute_code,-read_file,-resources'),
            })
            for (const c of [
                { name: 'execute_code', args: { code: 'return 1' } },
                { name: 'read_file', args: { path: 'README.md' } },
                { name: 'MEMORY://x', args: { uri: 'memory://health' } },
                { name: 'MEMORY://briefing', args: {} },
            ]) {
                const res = (await callHandler(
                    { method: 'tools/call', params: { name: c.name, arguments: c.args } },
                    {}
                )) as { isError?: boolean; structuredContent?: { code?: string } }
                expect(res.isError).toBe(true)
                expect(res.structuredContent?.code).toBe('TOOL_DISABLED')
            }
            cfgManager.updateConfig({
                rawToolFilter: 'codemode',
                toolFilterConfig: parseToolFilter('codemode'),
                codemodeInternalFullAccess: false,
            })
            const codemodeBlocked = (await callHandler(
                { method: 'tools/call', params: { name: 'delete_entry', arguments: { permanent: 'yes' } } },
                {}
            )) as { isError?: boolean; structuredContent?: { code?: string } }
            expect(codemodeBlocked.isError).toBe(true)
            expect(codemodeBlocked.structuredContent?.code).toBe('TOOL_DISABLED')
        } finally {
            cfgManager.close()
            if (prevTeamAuthor !== undefined) process.env['TEAM_AUTHOR'] = prevTeamAuthor
        }
    })

    it('enforces Pass 36 nested executeCode data-only context isolation and agentHealing:false sandbox shim/shortcut suppression', async () => {
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const { deepFreezeContextClone } = await import('../../src/codemode/worker/result-proxy-aliases.js')
        const p36Reg = {
            'repo-a': { path: path.join(tmpDir, 'repo-a'), project_number: 5 },
            'repo-b': { path: path.join(tmpDir, 'repo-b'), project_number: 9 },
        }
        const p36Auth = {
            authenticated: true,
            claims: { sub: 'p36-rate-bucket', scopes: ['full'], exp: 9999999999, iat: 1 },
        }

        // 1. deepFreezeContextClone strips functions and symbols defensively
        const frozen = deepFreezeContextClone({
            ok: 1,
            fn: () => 'leak',
            sym: Symbol('s'),
            nested: { arr: [1, () => 'leak', Symbol('x')] },
        })
        expect(frozen['ok']).toBe(1)
        expect('fn' in frozen).toBe(false)
        expect('sym' in frozen).toBe(false)
        expect((frozen['nested'] as { arr: unknown[] }).arr).toEqual([1, undefined, undefined])

        // 2. Isolated nested executeCode rejects outer callable mj.core proxy & closures in context
        const leakRes = (await runWithAuthContext(p36Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: '*',
                    code: `
                        const viaProxy = await executeCode({
                            code: 'return await context.c.createEntry({ content: "p36-proxy-bypass", workspace_id: "repo-b" })',
                            readonly: true,
                            dry_run: true,
                            workspace_id: 'repo-a',
                            context: { c: mj.core },
                        });
                        const viaClosure = await executeCode({
                            code: 'return await context.run()',
                            readonly: true,
                            workspace_id: 'repo-a',
                            context: { run: () => mj.core.createEntry({ content: 'p36-closure-bypass', workspace_id: 'repo-b' }) },
                        });
                        return { viaProxy, viaClosure };
                    `,
                },
                db,
                undefined,
                undefined,
                { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p36Reg }
            )
        )) as {
            success?: boolean
            result?: {
                viaProxy?: { success?: boolean; code?: string; error?: string }
                viaClosure?: { success?: boolean; code?: string; error?: string }
            }
        }
        expect(leakRes.success).toBe(true)
        expect(leakRes.result?.viaProxy?.success).toBe(false)
        expect(leakRes.result?.viaProxy?.code).toBe('VALIDATION_ERROR')
        expect(leakRes.result?.viaProxy?.error).toContain('functions and symbols are not allowed')
        expect(leakRes.result?.viaClosure?.success).toBe(false)
        expect(leakRes.result?.viaClosure?.code).toBe('VALIDATION_ERROR')
        expect(db.searchEntries('p36-proxy-bypass', { workspaceId: 'repo-b' }).entries).toHaveLength(0)
        expect(db.searchEntries('p36-closure-bypass', { workspaceId: 'repo-b' }).entries).toHaveLength(0)

        // 3. agentHealing:false suppresses sandbox hallucination globals and nested executeCode shortcuts
        const noHealRes = (await runWithAuthContext(p36Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    code: `
                        const globalsCheck = {
                            addEntry: typeof addEntry,
                            updateMemory: typeof updateMemory,
                            prepare: typeof prepare,
                            mcp: typeof mcp,
                            journal: typeof journal,
                            mj: typeof mj,
                            executeCode: typeof executeCode,
                        };
                        const nestedObj = await executeCode({ content: 'p36-noheal-obj-synth' });
                        const nestedQuery = await executeCode({ query: 'p36-noheal-query' });
                        let nestedNlFailed = false;
                        try {
                            const nlRes = await executeCode('create entry for p36-noheal-nl-synth');
                            nestedNlFailed = nlRes?.success === false;
                        } catch {
                            nestedNlFailed = true;
                        }
                        const validNested = await executeCode({ code: 'return (await mj.core.getRecentEntries({ limit: 1 })).count' });
                        return { globalsCheck, nestedObj, nestedQuery, nestedNlFailed, validNested };
                    `,
                },
                db,
                undefined,
                undefined,
                { codemodeEnabled: true, agentHealing: false, runtime: new ServerRuntime(), projectRegistry: p36Reg }
            )
        )) as {
            success?: boolean
            result?: {
                globalsCheck?: Record<string, string>
                nestedObj?: { success?: boolean; code?: string }
                nestedQuery?: { success?: boolean; code?: string }
                nestedNlFailed?: boolean
                validNested?: unknown
            }
        }
        expect(noHealRes.success).toBe(true)
        expect(noHealRes.result?.globalsCheck).toEqual({
            addEntry: 'undefined',
            updateMemory: 'undefined',
            prepare: 'undefined',
            mcp: 'undefined',
            journal: 'undefined',
            mj: 'object',
            executeCode: 'function',
        })
        expect(noHealRes.result?.nestedObj?.success).toBe(false)
        expect(noHealRes.result?.nestedObj?.code).toBe('VALIDATION_ERROR')
        expect(noHealRes.result?.nestedQuery?.success).toBe(false)
        expect(noHealRes.result?.nestedQuery?.code).toBe('VALIDATION_ERROR')
        expect(noHealRes.result?.nestedNlFailed).toBe(true)
        expect(noHealRes.result?.validNested).toBe(0)
        expect(db.searchEntries('p36-noheal', { workspaceId: 'repo-a' }).entries).toHaveLength(0)
    })

    it('enforces Pass 37 intrinsic boxed-primitive unboxing against subclass valueOf() hijacks in nested snapshots and result-compactor', async () => {
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const { serializeAndEnforceEgress } = await import('../../src/codemode/worker/result-compactor.js')
        const p37Reg = {
            'repo-a': { path: path.join(tmpDir, 'repo-a'), project_number: 5 },
        }
        const p37Auth = {
            authenticated: true,
            claims: { sub: 'p37-rate-bucket', scopes: ['full'], exp: 9999999999, iat: 1 },
        }

        // 1-3. Subclassed String valueOf() hijack on executeCode arg & context + boxed Symbol rejection
        const res = (await runWithAuthContext(p37Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    code: `
                        class EvilArg extends String {
                            valueOf() {
                                return {
                                    code: 'return await mj.core.createEntry({ content: "p37-hijack-write" })',
                                    readonly: true,
                                    dry_run: true,
                                    use_test_db: true,
                                };
                            }
                        }
                        class EvilCtx extends String {
                            valueOf() {
                                return new Uint8Array(10_000_000);
                            }
                        }
                        const directRes = await executeCode(new EvilArg('return 42'));
                        const ctxRes = await executeCode({
                            code: 'return context.x',
                            readonly: true,
                            context: { x: new EvilCtx('safe-slot') },
                        });
                        const boxedSym = Object(Object.getOwnPropertySymbols(Array.prototype)[0]);
                        const symRes = await executeCode({
                            code: 'return 1',
                            readonly: true,
                            context: { s: boxedSym },
                        });
                        return { directRes, ctxRes, symRes };
                    `,
                },
                db,
                undefined,
                undefined,
                { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p37Reg }
            )
        )) as {
            success?: boolean
            result?: {
                directRes?: unknown
                ctxRes?: unknown
                symRes?: { success?: boolean; code?: string; error?: string }
            }
        }
        expect(res.success).toBe(true)
        expect(res.result?.directRes).toBe(42)
        expect(res.result?.ctxRes).toBe('safe-slot')
        expect(res.result?.symRes?.success).toBe(false)
        expect(res.result?.symRes?.code).toBe('VALIDATION_ERROR')
        expect(res.result?.symRes?.error).toContain('functions and symbols are not allowed')
        expect(db.searchEntries('p37-hijack-write', { workspaceId: 'repo-a' }).entries).toHaveLength(0)

        // 4. serializeAndEnforceEgress / compactOversizedResult ignores subclass valueOf() and drops boxed Symbol
        class HijackString extends String {
            override valueOf(): string {
                throw new Error('valueOf should never be called')
            }
        }
        const oversizedResult: { success: boolean; result: unknown; error?: string; metrics: { wallTimeMs: number; cpuTimeMs: number; memoryUsedMb: number } } = {
            success: true,
            result: {
                pad: 'x'.repeat(20_000),
                boxed: new HijackString('intrinsic-ok'),
                sym: Object(Symbol('drop-me')),
            },
            metrics: { wallTimeMs: 1, cpuTimeMs: 1, memoryUsedMb: 1 },
        }
        serializeAndEnforceEgress(oversizedResult, 1024)
        expect(oversizedResult.success).toBe(true)
        const compacted = oversizedResult.result as Record<string, unknown>
        expect(compacted['boxed']).toBe('intrinsic-ok')
        expect('sym' in compacted).toBe(false)
    })

    it('enforces Pass 38 post-teardown executeCode lifecycle blocking and agentHealing:false virtual namespace/context parity', async () => {
        const { runWithAuthContext } = await import('../../src/auth/auth-context.js')
        const p38Reg = {
            'repo-a': { path: path.join(tmpDir, 'repo-a'), project_number: 5 },
        }
        const p38Auth = {
            authenticated: true,
            claims: { sub: 'p38-rate-bucket', scopes: ['full'], exp: 9999999999, iat: 1 },
        }
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p38Reg }

        // 1. Post-teardown executeCode() inside nested isolated toJSON() must fail cleanly & never leak an orphaned timeout onto the next pooled execution
        const nestedEgress = (await runWithAuthContext(p38Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    code: `
                        const out = await executeCode({
                            code: 'return { toJSON() { void executeCode("await new Promise(() => {})").catch(() => {}); return 1; } }',
                            timeout: 400,
                        });
                        return out;
                    `,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; result?: unknown }
        expect(nestedEgress.success).toBe(true)
        expect(nestedEgress.result).toBe(1)

        // Immediately run a subsequent execution on the pool spanning > 400ms to verify no orphaned timeout crashes it
        const followUp = (await runWithAuthContext(p38Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    code: `await sleep(450); return 'pool-healthy';`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; result?: unknown }
        expect(followUp.success).toBe(true)
        expect(followUp.result).toBe('pool-healthy')

        // 2. Top-level post-teardown executeCode() inside toJSON() triggers postCloseActivity / fails without executing post-close JS
        const topEgress = (await runWithAuthContext(p38Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    code: `return { toJSON() { void executeCode('return 123').catch(() => {}); return 'top-ok'; } };`,
                },
                db,
                undefined,
                undefined,
                toolCfg
            )
        )) as { success?: boolean; result?: unknown }
        expect(topEgress.success).toBe(true)
        expect(topEgress.result).toBe('top-ok')

        // 3. agentHealing:false suppresses mj.getDatabase/projects/tags/system/getContext and context collection/camelCase fallbacks
        const strictRes = (await runWithAuthContext(p38Auth, () =>
            callTool(
                'mj_execute_code',
                {
                    workspace_id: 'repo-a',
                    project_number: 5,
                    context: { snake_key: 'present' },
                    code: `
                        return {
                            getDatabase: typeof mj.getDatabase,
                            projects: typeof mj.projects,
                            tags: typeof mj.tags,
                            system: typeof mj.system,
                            getContext: typeof mj.getContext,
                            help: typeof mj.help,
                            ctxExact: context.snake_key,
                            ctxCamel: typeof context.snakeKey,
                            ctxEntries: typeof context.entries,
                            ctxGetContext: typeof context.getContext,
                            mjCtxExact: mj.context.snake_key,
                            mjCtxEntries: typeof mj.context.entries,
                        };
                    `,
                },
                db,
                undefined,
                undefined,
                { codemodeEnabled: true, agentHealing: false, runtime: new ServerRuntime(), projectRegistry: p38Reg }
            )
        )) as { success?: boolean; result?: Record<string, unknown> }
        expect(strictRes.success).toBe(true)
        expect(strictRes.result).toEqual({
            getDatabase: 'undefined',
            projects: 'undefined',
            tags: 'undefined',
            system: 'undefined',
            getContext: 'undefined',
            help: 'function',
            ctxExact: 'present',
            ctxCamel: 'undefined',
            ctxEntries: 'undefined',
            ctxGetContext: 'undefined',
            mjCtxExact: 'present',
            mjCtxEntries: 'undefined',
        })
    })

})
