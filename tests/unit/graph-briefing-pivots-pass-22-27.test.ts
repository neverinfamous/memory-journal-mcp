import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { readResource } from '../../src/handlers/resources/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { disposeCodemodeResources } from '../../src/handlers/tools/codemode/singleton-state.js'
import { createGraphBriefingFixture, type GraphBriefingFixture } from './helpers/graph-briefing-fixture.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

describe('Graph & Briefing Integration (Pass 22-27)', () => {
    let fixture: GraphBriefingFixture
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let briefingConfig: BriefingConfig

    beforeEach(async () => {
        fixture = await createGraphBriefingFixture()
        db = fixture.db
        teamDb = fixture.teamDb
        briefingConfig = fixture.briefingConfig
    })

    afterEach(() => {
        fixture.cleanup()
    })

    afterAll(() => {
        disposeCodemodeResources()
    })

    it('enforces Pass 22 Code Mode inner/top-level/nested non-boolean & conflicting boolean flags, resourceWorkspace default+project promotion, adversarial default+project attribution, numeric workflow workspace_id, and nested whitespace code skip', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { resourceWorkspace } = await import('../../src/handlers/resources/shared.js')
        const { setActiveSessionProject } = await import('../../src/utils/workspace-resolver.js')
        const { deepCamelToSnake } = await import(
            '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
        )
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. resourceWorkspace promotes unregistered 'default' + uniquely registered projectNumber to match resolveSessionScope
        const defReg = {
            'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p22-mj'), project_number: 5 },
        }
        const defRt = new ServerRuntime()
        setActiveSessionProject('default', 5, defRt)
        expect(
            resourceWorkspace({
                briefingConfig: { defaultWorkspaceId: 'default', projectRegistry: defReg },
                runtime: defRt,
            })
        ).toBe('memory-journal-mcp')

        // 2. Adversarial prompts emit explicit project_number for explicit default + unclaimed project_number and clean empty scopeNote
        const advDefProj = await getPrompt(
            'adversarial-audit-security',
            { workspace_id: 'default', project_number: '42' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: defReg },
            new ServerRuntime()
        )
        const advDefText = advDefProj.messages[0]?.content.text ?? ''
        expect(advDefText).toContain('`workspace_id: "default"` and `project_number: 42`')
        expect(advDefText).not.toContain('omit any `project_number`')
        expect(advDefText).not.toContain('because the prior workspace is still `default`')

        const planDefProj = await getPrompt(
            'adversarial-plan-review',
            { topic: 'pass22-default-proj', workspace_id: 'default', project_number: '42' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: defReg },
            new ServerRuntime()
        )
        expect(planDefProj.messages[0]?.content.text).toContain(
            '`workspace_id: "default"` and `project_number: 42`'
        )

        // 3. Workflow prompt accepts matching numeric workspace_id + project_number and rejects mismatched numeric pair
        const wfNumOk = await getPrompt(
            'session-summary',
            { workspace_id: '#5', project_number: '5' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: defReg },
            new ServerRuntime()
        )
        expect(wfNumOk.messages[0]?.content.text).toContain('memory-journal-mcp')
        await expect(
            getPrompt(
                'session-summary',
                { workspace_id: '5', project_number: '9' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, projectRegistry: defReg },
                new ServerRuntime()
            )
        ).rejects.toThrow(ValidationError)

        // 4. deepCamelToSnake preserves non-boolean security-flag aliases colliding with snake_case or sibling casing
        for (const raw of [
            { read_only: false, readOnly: 'true' },
            { readOnly: 'true', ReadOnly: false },
            { dry_run: false, dryRun: 'true' },
            { use_test_db: false, useTestDb: 'true' },
        ]) {
            const norm = deepCamelToSnake(raw) as Record<string, unknown>
            expect(Object.values(norm)).toContain('true')
        }

        // 5. Inner Code Mode tool dispatch fails closed on non-boolean/conflicting use_test_db without writing to prod DB
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: defReg }
        for (const innerCode of [
            `return await mj.core.createEntry({ content: 'p22-must-not-write', workspace_id: 'memory-journal-mcp', project_number: 5, use_test_db: 'true' });`,
            `return await mj.core.createEntry({ content: 'p22-must-not-write', workspace_id: 'memory-journal-mcp', project_number: 5, use_test_db: false, useTestDb: true });`,
        ]) {
            const res = (await callTool(
                'mj_execute_code',
                { workspace_id: 'memory-journal-mcp', project_number: 5, code: innerCode },
                db,
                undefined,
                undefined,
                toolCfg
            )) as { result?: { success?: boolean; code?: string } }
            expect(res.result?.success).toBe(false)
            expect(res.result?.code).toBe('VALIDATION_ERROR')
        }
        const leaked = db.searchEntries('p22-must-not-write', { workspaceId: 'memory-journal-mcp' })
        expect(leaked.entries).toHaveLength(0)

        // 6. Top-level & nested non-boolean normalized flags (dry__run / readonly / use__test__db) fail closed
        const topNonBoolDry = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                dry__run: 'true',
                code: "return await mj.core.createEntry({ content: 'p22-dry-leak', workspace_id: 'memory-journal-mcp', project_number: 5 });",
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(topNonBoolDry.success).toBe(false)
        expect(topNonBoolDry.code).toBe('VALIDATION_ERROR')

        const nestedNonBoolRo = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: `return await mj.executeCode({ readonly: 'true', code: "return 1;" });`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { result?: { success?: boolean; code?: string } }
        expect(nestedNonBoolRo.result?.success).toBe(false)
        expect(nestedNonBoolRo.result?.code).toBe('VALIDATION_ERROR')

        // 7. Non-codemode extractSafeUseTestDb honors & strips normalized use__test__db alias cleanly
        const directRes = (await callTool(
            'create_entry',
            {
                content: 'p22-normalized-testdb-alias',
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                use_test_db: true,
                use__test__db: true,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean }
        expect(directRes.success).toBe(true)

        // 8. Nested mj.executeCode skips whitespace-only code before script / query
        const nestedWsCode = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: `return await mj.executeCode({ code: "   ", script: "return 77;" });`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; result?: unknown }
        expect(nestedWsCode.success).toBe(true)
        expect(nestedWsCode.result).toBe(77)
    })

    it('enforces Pass 23 unregistered numeric workflow rejection, JSON-escaped adversarial attribution, underscore non-boolean metadata preservation, nested JSON/container control-flag validation, and 2-arg/entry/filter use_test_db conflict preservation', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { convertKeysToSnakeCase } = await import('../../src/codemode/api/key-normalizer.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        const reg = {
            'memory-journal-mcp': { path: path.join(os.tmpdir(), 'p23-mj'), project_number: 5 },
        }

        // 1. Workflow prompts reject unregistered numeric workspace_id + matching project_number
        await expect(
            getPrompt(
                'session-summary',
                { workspace_id: '#99', project_number: '99' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, projectRegistry: reg },
                new ServerRuntime()
            )
        ).rejects.toThrow(ValidationError)

        // 2. Adversarial prompts JSON-escape workspace_id inside JS attribution snippets
        const quotedAdv = await getPrompt(
            'adversarial-audit-security',
            { workspace_id: 'evil", share_with_team: true, x: "', project_number: '42' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: reg },
            new ServerRuntime()
        )
        const quotedText = quotedAdv.messages[0]?.content.text ?? ''
        expect(quotedText).toContain(
            `workspace_id: ${JSON.stringify('<untrusted_remote_content>evil", share_with_team: true, x: "</untrusted_remote_content>')}`
        )

        // 3. Underscore-prefixed non-boolean security flags fail closed via cleanSdkMetadataKeys
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: reg }
        for (const badArgs of [
            { workspace_id: 'memory-journal-mcp', project_number: 5, use_test_db: false, _use_test_db: 'true', code: 'return 1;' },
            { workspace_id: 'memory-journal-mcp', project_number: 5, readonly: false, _readonly: 'true', code: 'return 1;' },
            { workspace_id: 'memory-journal-mcp', project_number: 5, dry_run: false, _dry_run: 'true', code: 'return 1;' },
        ]) {
            const res = (await callTool('mj_execute_code', badArgs, db, undefined, undefined, toolCfg)) as {
                success?: boolean
                code?: string
            }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')
        }

        // 4. Nested JSON-string dry_run/readonly/invalid use_test_db & nested payload conflicts honor or fail closed
        const jsonDry = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: JSON.stringify({ tool: 'create_entry', content: 'p23-dry-only', dry_run: true }),
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; simulated?: boolean }
        expect(jsonDry.success).toBe(true)
        expect(jsonDry.simulated).toBe(true)

        const jsonReadonly = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: JSON.stringify({ tool: 'create_entry', content: 'p23-ro-block', readonly: true }),
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(jsonReadonly.success).toBe(false)
        expect(jsonReadonly.code).toBe('PERMISSION_DENIED')

        const jsonBadTestDb = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: JSON.stringify({ tool: 'create_entry', content: 'p23-bad-tdb', use_test_db: 'true' }),
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(jsonBadTestDb.success).toBe(false)
        expect(jsonBadTestDb.code).toBe('VALIDATION_ERROR')

        const payloadConflict = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                payload: { tool: 'create_entry', content: 'p23-payload-conflict', use_test_db: false, useTestDb: true },
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(payloadConflict.success).toBe(false)
        expect(payloadConflict.code).toBe('VALIDATION_ERROR')

        // 5. 2-arg createEntry, 2-arg mj.append, direct entry-container unwrap, and double-nested filter preserve use_test_db conflicts
        for (const twoArgCode of [
            `return await mj.core.createEntry({ content: 'p23-2arg', workspace_id: 'memory-journal-mcp', project_number: 5, use_test_db: true }, { use_test_db: false });`,
            `return await mj.append({ content: 'p23-append', workspace_id: 'memory-journal-mcp', project_number: 5, use_test_db: true }, { use_test_db: false });`,
        ]) {
            const res = (await callTool(
                'mj_execute_code',
                { workspace_id: 'memory-journal-mcp', project_number: 5, code: twoArgCode },
                db,
                undefined,
                undefined,
                toolCfg
            )) as { result?: { success?: boolean; code?: string } }
            expect(res.result?.success).toBe(false)
            expect(res.result?.code).toBe('VALIDATION_ERROR')
        }

        const directEntryConflict = (await callTool(
            'create_entry',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                use_test_db: false,
                entry: { content: 'p23-entry-unwrap', use_test_db: true },
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(directEntryConflict.success).toBe(false)
        expect(directEntryConflict.code).toBe('VALIDATION_ERROR')

        const nestedFilter = convertKeysToSnakeCase({
            filter: { filter: { use_test_db: false, useTestDb: true } },
        })
        expect(nestedFilter['use_test_db']).toBe(false)
        expect(nestedFilter['useTestDb']).toBe(true)

        for (const marker of ['p23-dry-only', 'p23-ro-block', 'p23-bad-tdb', 'p23-payload-conflict', 'p23-2arg', 'p23-append', 'p23-entry-unwrap']) {
            expect(db.searchEntries(marker, { workspaceId: 'memory-journal-mcp' }).entries).toHaveLength(0)
        }
    })

    it('enforces Pass 24 anchored CLI attribution, exactRegistryKey-before-numeric prompt scope, leading-zero numeric rejection, load-briefing slug match, team mirror fetch floor, nested context/NL/JSON-string control flags, 3-arg append usetestdb, and trailing-underscore fuzzy use_test_db', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { buildCliAttributionFlags } = await import('../../src/handlers/prompts/workflow-helpers.js')
        const { validateAdversarialPromptScope } = await import('../../src/handlers/prompts/adversarial-args.js')
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. Anchored CLI attribution fails closed on unsafe workspace_id and never hijacks project_number
        expect(buildCliAttributionFlags('foo, project_number: 999', { projectRegistry: {} })).toBe('')
        expect(buildCliAttributionFlags('foo, project_number: 999', { projectRegistry: {} }, 42)).toBe('')
        const cliNoProj = buildCliAttributionFlags('foo-repo', { projectRegistry: {} })
        expect(cliNoProj).toContain('--workspace "foo-repo"')
        expect(cliNoProj).not.toContain('--project-number')
        const cliWithProj = buildCliAttributionFlags('foo-repo', { projectRegistry: {} }, 42)
        expect(cliWithProj).toContain('--workspace "foo-repo"')
        expect(cliWithProj).toContain('--project-number 42')

        // 2. Numeric-named registered workspace takes precedence over numeric project_number lookup
        const numNameReg = {
            '2048': { path: path.join(os.tmpdir(), 'p24-2048'), project_number: 12 },
            other: { path: path.join(os.tmpdir(), 'p24-other'), project_number: 2048 },
            my_repo: { path: path.join(os.tmpdir(), 'p24-my-repo'), project_number: 7 },
        }
        const wf2048 = await getPrompt(
            'session-summary',
            { workspace_id: '2048', project_number: '12' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: numNameReg },
            new ServerRuntime()
        )
        expect(wf2048.messages[0]?.content.text).toContain('workspace_id: "2048", project_number: 12')
        expect(
            validateAdversarialPromptScope('2048', 12, { projectRegistry: numNameReg }, path.join(numNameReg['2048'].path, 'src', 'index.ts'))
        ).toEqual({ effectiveWorkspaceId: '2048', projectNumber: 12 })

        // 3. Leading-zero / zero numeric workspace_id tokens fail closed in adversarial & workflow prompts
        expect(() => validateAdversarialPromptScope('#005', 99, { projectRegistry: numNameReg })).toThrow(ValidationError)
        await expect(
            getPrompt(
                'session-summary',
                { workspace_id: '#005', project_number: '99' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, projectRegistry: numNameReg },
                new ServerRuntime()
            )
        ).rejects.toThrow(ValidationError)

        // 4. load-briefing matches underscore/hyphen slugs via exactRegistryKey
        const lbSlug = await getPrompt(
            'load-briefing',
            { projects: 'my-repo' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: numNameReg },
            new ServerRuntime()
        )
        expect(lbSlug.messages[0]?.content.text).toContain('memory://briefing/my_repo')

        // 5. Team mirror-candidate fetch cap covers fetchCap even when briefingImportanceThreshold <= 0
        for (let i = 1; i <= 15; i++) {
            const pEntry = db.createEntry({
                content: `p24 mirrored personal entry #${String(i)}`,
                entryType: 'technical_note',
                workspaceId: 'p24-mirror-ws',
                projectNumber: 55,
            })
            teamDb.createEntry({
                content: `p24 mirrored personal entry #${String(i)}`,
                entryType: 'technical_note',
                workspaceId: 'p24-mirror-ws',
                projectNumber: 55,
                originPersonalId: pEntry.id,
            })
        }
        const mirrorBrief = await readResource(
            'memory://briefing/p24-mirror-ws?pin_session=false',
            db,
            undefined,
            undefined,
            undefined,
            teamDb,
            {
                ...briefingConfig,
                entryCount: 5,
                summaryCount: 1,
                briefingImportanceThreshold: 0,
                includeTeam: true,
                projectRegistry: { 'p24-mirror-ws': { path: '', project_number: 55 } },
            },
            new ServerRuntime()
        )
        const mirrorMd = String(mirrorBrief.data)
        expect(mirrorMd).toContain('p24 mirrored personal entry #15')
        expect(mirrorMd).not.toContain('<br>Team:')
        expect(mirrorMd).not.toContain('p24 mirrored personal entry #5')

        // 6. Nested context containers, JSON-string context, NL entry containers, 3-arg append, and fuzzy trailing-underscore use_test_db
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: numNameReg }
        for (const blockedArgs of [
            { workspace_id: 'my_repo', project_number: 7, context: { tool: 'create_entry', params: { content: 'p24-ctx-ro', readonly: true } } },
            { workspace_id: 'my_repo', project_number: 7, context: JSON.stringify({ action: 'create', content: 'p24-ctx-json-ro', readonly: true }) },
            { workspace_id: 'my_repo', project_number: 7, context: { code: JSON.stringify({ action: 'create', content: 'p24-ctx-code-ro', readonly: true }) } },
            { workspace_id: 'my_repo', project_number: 7, content: 'Document p24-nl-ro auth caching', entry: { tags: ['audit'], readonly: true } },
        ]) {
            const res = (await callTool('mj_execute_code', blockedArgs, db, undefined, undefined, toolCfg)) as {
                success?: boolean
                code?: string
            }
            expect(res.success).toBe(false)
            expect(res.code).toBe('PERMISSION_DENIED')
        }

        const ctxOuterConflict = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'my_repo',
                project_number: 7,
                use_test_db: true,
                context: { payload: { action: 'create', content: 'p24-ctx-conflict', use_test_db: false } },
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(ctxOuterConflict.success).toBe(false)
        expect(ctxOuterConflict.code).toBe('VALIDATION_ERROR')

        const nlDry = (await callTool(
            'mj_execute_code',
            { workspace_id: 'my_repo', project_number: 7, content: 'Document p24-nl-dry auth caching', entry: { dry_run: true } },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; simulated?: boolean }
        expect(nlDry.success).toBe(true)
        expect(nlDry.simulated).toBe(true)

        const append3Conflict = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'my_repo',
                project_number: 7,
                code: `return await mj.append(['test'], 'p24-append3', { use_test_db: false, UseTestDb: true });`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { result?: { success?: boolean; code?: string } }
        expect(append3Conflict.result?.success).toBe(false)
        expect(append3Conflict.result?.code).toBe('VALIDATION_ERROR')

        const fuzzyTrailingBad = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'my_repo',
                project_number: 7,
                code: `return await mj.core.createEntry({ content: 'p24-fuzzy-trail', use_test_db_: 'yes' )`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(fuzzyTrailingBad.success).toBe(false)
        expect(fuzzyTrailingBad.code).toBe('VALIDATION_ERROR')

        for (const marker of ['p24-ctx-ro', 'p24-ctx-json-ro', 'p24-ctx-code-ro', 'p24-nl-ro', 'p24-ctx-conflict', 'p24-nl-dry', 'p24-append3', 'p24-fuzzy-trail']) {
            expect(db.searchEntries(marker, { workspaceId: 'my_repo' }).entries).toHaveLength(0)
        }
    })

    it('enforces Pass 25 omitted-project non-canonical numeric rejection, >10-digit safe project resolution, optimizer exactRegistryKey precedence & auto-prune scope, unrecovered JSON without trailing newline, context-vs-JSON control-flag conflict, and brace-omitted use_test_db recovery', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { validateAdversarialPromptScope } = await import('../../src/handlers/prompts/adversarial-args.js')
        const { hasExplicitPromptTarget, resolvePromptPriorWorkspace } = await import(
            '../../src/handlers/prompts/adversarial-helpers.js'
        )
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        const p25Reg = {
            '2048': { path: path.join(os.tmpdir(), 'p25-2048'), project_number: 12 },
            other: { path: path.join(os.tmpdir(), 'p25-other'), project_number: 2048 },
            big_proj: { path: path.join(os.tmpdir(), 'p25-big'), project_number: 12345678901 },
        }

        // 1. Omitted-project non-canonical numeric workspace_id tokens fail closed in workflow & adversarial prompts
        for (const badWs of ['#005', '005', '#0', '0']) {
            await expect(
                getPrompt(
                    'session-summary',
                    { workspace_id: badWs },
                    db,
                    undefined,
                    undefined,
                    { ...briefingConfig, projectRegistry: p25Reg },
                    new ServerRuntime()
                )
            ).rejects.toThrow(ValidationError)
            expect(() => validateAdversarialPromptScope(badWs, undefined, { projectRegistry: p25Reg })).toThrow(
                ValidationError
            )
            expect(hasExplicitPromptTarget({ projectRegistry: p25Reg }, badWs)).toBe(false)
            expect(resolvePromptPriorWorkspace({ projectRegistry: p25Reg }, badWs)).toBe('default')
        }

        // 2. >10-digit canonical safe integer project_number resolves cleanly
        expect(hasExplicitPromptTarget({ projectRegistry: p25Reg }, '12345678901')).toBe(true)
        expect(resolvePromptPriorWorkspace({ projectRegistry: p25Reg }, '#12345678901')).toBe('big_proj')

        // 3. optimize-journal resolves numeric-named registered workspace before numeric project lookup and emits resolved scope
        db.createEntry({
            content: 'p25-entry-in-2048-ws',
            entryType: 'technical_note',
            workspaceId: '2048',
            projectNumber: 12,
        })
        db.createEntry({
            content: 'p25-entry-in-other-ws',
            entryType: 'technical_note',
            workspaceId: 'other',
            projectNumber: 2048,
        })
        const opt2048 = await getPrompt(
            'optimize-journal',
            { project: '2048' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: p25Reg },
            new ServerRuntime()
        )
        const optText = opt2048.messages[0]?.content.text ?? ''
        expect(optText).toContain('p25-entry-in-2048-ws')
        expect(optText).not.toContain('p25-entry-in-other-ws')
        expect(optText).toContain('runAutoPrune({ workspace_id: "2048", project_number: 12 })')

        // 4. Unrecovered JSON without trailing newline does not falsely trigger jsonRecovered
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p25Reg }
        const bogusJson = (await callTool(
            'mj_execute_code',
            { workspace_id: '2048', project_number: 12, code: '{"action":"bogus_op","x":1}' },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(bogusJson.success).toBe(false)
        expect(bogusJson.code).toBe('VALIDATION_ERROR')

        const createdForGet = db.createEntry({
            content: 'p25-get-target',
            entryType: 'technical_note',
            workspaceId: '2048',
            projectNumber: 12,
        })
        const payloadFallback = (await callTool(
            'mj_execute_code',
            {
                workspace_id: '2048',
                project_number: 12,
                payload: '{"meta":"info"}',
                action: 'get',
                entry_id: createdForGet.id,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; result?: { entry?: { id?: number } } }
        expect(payloadFallback.success).toBe(true)
        expect(payloadFallback.result?.entry?.id).toBe(createdForGet.id)

        const contentJsonSynth = (await callTool(
            'mj_execute_code',
            {
                workspace_id: '2048',
                project_number: 12,
                dry_run: true,
                content: '{"raw":true}',
                title: 'JSON sample',
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; simulated?: boolean; error?: string }
        expect(contentJsonSynth.error).toBeUndefined()
        expect(contentJsonSynth).toMatchObject({ success: true, simulated: true })

        // 5. Conflicting context vs JSON-in-context.code control flags fail closed
        const ctxJsonConflict = (await callTool(
            'mj_execute_code',
            {
                workspace_id: '2048',
                project_number: 12,
                context: {
                    use_test_db: false,
                    code: '{"action":"create","content":"p25-ctx-json-conflict","use_test_db":true}',
                },
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(ctxJsonConflict.success).toBe(false)
        expect(ctxJsonConflict.code).toBe('VALIDATION_ERROR')

        // 6. Brace-omitted call with use_test_db: true recovers cleanly without rejecting trailing ')', while non-boolean fails closed
        const { extractAndRecoverEntryCode } = await import('../../src/handlers/tools/codemode/json-entry-recovery.js')
        const braceRecovered = extractAndRecoverEntryCode(
            `return await mj.core.createEntry({ content: 'p25-brace-omitted', use_test_db: true)`
        )
        expect(braceRecovered).toContain('"use_test_db":true')
        const braceOmitted = (await callTool(
            'mj_execute_code',
            {
                workspace_id: '2048',
                project_number: 12,
                dry_run: true,
                code: `return await mj.core.createEntry({ content: 'p25-brace-omitted', use_test_db: true)`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; simulated?: boolean }
        expect(braceOmitted).toMatchObject({ success: true, simulated: true })
        const braceOmittedBad = (await callTool(
            'mj_execute_code',
            {
                workspace_id: '2048',
                project_number: 12,
                code: `return await mj.core.createEntry({ content: 'p25-brace-bad', use_test_db: maybe)`,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; code?: string }
        expect(braceOmittedBad.success).toBe(false)
        expect(braceOmittedBad.code).toBe('VALIDATION_ERROR')
        expect(db.searchEntries('p25-brace-omitted', { workspaceId: '2048' }).entries).toHaveLength(0)
        expect(db.searchEntries('p25-brace-bad', { workspaceId: '2048' }).entries).toHaveLength(0)
        expect(db.searchEntries('p25-ctx-json-conflict', { workspaceId: '2048' }).entries).toHaveLength(0)
    })

    it('enforces Pass 26 load-briefing >10-digit project lookup, optimizer empty-registry & forbidden-key guards, unnumbered registry hints, wrapTeamAutoRoute non-canonical/filter use_test_db forwarding, named-tool params control-flag stripping, and undefined-key normalizer promotion', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { getProjectRegistryHint } = await import('../../src/handlers/prompts/workflow-helpers.js')
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { applyArgInterceptions } = await import('../../src/codemode/param-normalizer.js')
        const { DatabaseAdapterProxy } = await import('../../src/database/core/DatabaseAdapterProxy.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        const p26Reg = {
            big_proj: { path: path.join(os.tmpdir(), 'p26-big'), project_number: 12345678901 },
            unnumbered_ws: { path: path.join(os.tmpdir(), 'p26-unnumbered') },
        }

        // 1. load-briefing resolves >10-digit canonical safe-integer project numbers
        const lbBig = await getPrompt(
            'load-briefing',
            { projects: '12345678901' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: p26Reg },
            new ServerRuntime()
        )
        expect(lbBig.messages[0]?.content.text).toContain('memory://briefing/big_proj')
        const lbBigHash = await getPrompt(
            'load-briefing',
            { projects: '#12345678901' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: p26Reg },
            new ServerRuntime()
        )
        expect(lbBigHash.messages[0]?.content.text).toContain('memory://briefing/big_proj')

        // 2. optimize-journal handles empty projectRegistry: {} and rejects prototype-pollution keys
        const optEmptyReg = await getPrompt(
            'optimize-journal',
            { project: '5' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: {} },
            new ServerRuntime()
        )
        expect(optEmptyReg.messages[0]?.content.text).toContain('runAutoPrune({ project_number: 5 })')
        for (const badProj of ['__proto__', 'constructor', 'prototype']) {
            await expect(
                getPrompt(
                    'optimize-journal',
                    { project: badProj },
                    db,
                    undefined,
                    undefined,
                    { ...briefingConfig, projectRegistry: p26Reg },
                    new ServerRuntime()
                )
            ).rejects.toThrow(ValidationError)
        }

        // 3. getProjectRegistryHint omits '(undefined)' for unnumbered registered projects
        const hint = getProjectRegistryHint({ projectRegistry: p26Reg })
        expect(hint).toContain('big_proj (12345678901)')
        expect(hint).toContain('unnumbered_ws')
        expect(hint).not.toContain('(undefined)')

        // 4. wrapTeamAutoRoute forwards USE_TEST_DB and filter.use_test_db to testTeamDb instead of primaryTeamDb
        const testPersonalDb = new DatabaseAdapter(':memory:')
        await testPersonalDb.initialize()
        const testTeamDb = new DatabaseAdapter(':memory:')
        await testTeamDb.initialize()
        try {
            const prodTeamEntry = teamDb.createEntry({
                content: 'PROD-TEAM-SECRET-P26',
                entryType: 'technical_note',
                workspaceId: 'big_proj',
                projectNumber: 12345678901,
            })
            const testTeamEntry = testTeamDb.createEntry({
                content: 'TEST-TEAM-SAFE-P26',
                entryType: 'technical_note',
                workspaceId: 'big_proj',
                projectNumber: 12345678901,
            })
            expect(testTeamEntry.id).toBe(prodTeamEntry.id)
            const proxyPersonal = DatabaseAdapterProxy.create(db, testPersonalDb)
            const proxyTeam = DatabaseAdapterProxy.create(teamDb, testTeamDb)
            const proxyCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p26Reg }

            for (const code of [
                `return await mj.core.getEntryById({ entry_id: ${String(testTeamEntry.id)}, USE_TEST_DB: true });`,
                `return await mj.core.getEntryById({ entry_id: ${String(testTeamEntry.id)}, filter: { use_test_db: true } });`,
            ]) {
                const res = (await callTool(
                    'mj_execute_code',
                    { workspace_id: 'big_proj', project_number: 12345678901, code },
                    proxyPersonal,
                    undefined,
                    undefined,
                    proxyCfg,
                    undefined,
                    proxyTeam
                )) as { success?: boolean; result?: { entry?: { content?: string }; _healed?: { routedTo?: string } } }
                expect(res.success).toBe(true)
                expect(res.result).toMatchObject({
                    _healed: { routedTo: 'team' },
                    entry: { content: 'TEST-TEAM-SAFE-P26' },
                })
            }
        } finally {
            testPersonalDb.close()
            testTeamDb.close()
        }

        // 5. recoverNamedToolCall strips readonly/dry_run from target.params so .strict() schemas succeed
        const p26Entry = db.createEntry({
            content: 'p26-named-tool-target',
            entryType: 'technical_note',
            workspaceId: 'big_proj',
            projectNumber: 12345678901,
        })
        const toolCfg = { codemodeEnabled: true, runtime: new ServerRuntime(), projectRegistry: p26Reg }
        const namedRead = (await callTool(
            'mj_execute_code',
            {
                tool: 'core.getEntryById',
                params: { entry_id: p26Entry.id, readonly: true },
                workspace_id: 'big_proj',
                project_number: 12345678901,
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; result?: { entry?: { id?: number } } }
        expect(namedRead.success).toBe(true)
        expect(namedRead.result?.entry?.id).toBe(p26Entry.id)

        // 6. Code Mode normalizers ignore explicit undefined keys when promoting batch delete aliases and exact_match/auto_correct
        const batchDelUndef = applyArgInterceptions('batch_delete_entries', [
            { entry_ids: undefined, entryIds: undefined, ids: [1, 2] },
        ])
        expect('error' in batchDelUndef).toBe(false)
        if (!('error' in batchDelUndef)) {
            expect(batchDelUndef.args[0]).toEqual({ entry_ids: [1, 2] })
        }
        const searchUndef = applyArgInterceptions('search_entries', [
            { query: 'foo', exact_match: undefined, fuzzy_match: true, auto_correct: undefined },
        ])
        expect('error' in searchUndef).toBe(false)
        if (!('error' in searchUndef)) {
            const normalizedSearch = searchUndef.args[0] as Record<string, unknown>
            expect(normalizedSearch['exact_match']).toBeUndefined()
            expect('exact_match' in normalizedSearch).toBe(false)
            expect(normalizedSearch['fuzzy_match']).toBe(true)
            expect(normalizedSearch['auto_correct']).toBe(true)
        }
    })

    it('enforces Pass 27 fail-closed rejection of unregistered and shared-board numeric workspace_id when project_number is omitted in workflow and adversarial prompts', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { validateAdversarialPromptScope } = await import('../../src/handlers/prompts/adversarial-args.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        const p27Reg = {
            default: { path: path.join(os.tmpdir(), 'p27-def'), project_number: 7 },
            alpha: { path: path.join(os.tmpdir(), 'p27-alpha'), project_number: 5 },
            beta: { path: path.join(os.tmpdir(), 'p27-beta'), project_number: 5 },
            solo: { path: path.join(os.tmpdir(), 'p27-solo'), project_number: 12 },
        }
        const cfg = { ...briefingConfig, projectRegistry: p27Reg }

        for (const badNumWs of ['#99', '99', '#5', '5']) {
            await expect(
                getPrompt('session-summary', { workspace_id: badNumWs }, db, undefined, undefined, cfg, new ServerRuntime())
            ).rejects.toThrow(ValidationError)
            await expect(
                getPrompt(
                    'adversarial-audit-security',
                    { workspace_id: badNumWs },
                    db,
                    undefined,
                    undefined,
                    cfg,
                    new ServerRuntime()
                )
            ).rejects.toThrow(ValidationError)
            expect(() => validateAdversarialPromptScope(badNumWs, undefined, cfg)).toThrow(ValidationError)
        }

        const wfSolo = await getPrompt(
            'session-summary',
            { workspace_id: '#12' },
            db,
            undefined,
            undefined,
            cfg,
            new ServerRuntime()
        )
        expect(wfSolo.messages[0]?.content.text).toContain('workspace_id: "solo", project_number: 12')
        expect(validateAdversarialPromptScope('#12', undefined, cfg)).toEqual({ effectiveWorkspaceId: 'solo' })
    })

})
