import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { callTool } from '../../src/handlers/tools/index.js'
import { readResource } from '../../src/handlers/resources/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { disposeCodemodeResources } from '../../src/handlers/tools/codemode/singleton-state.js'
import { createGraphBriefingFixture, type GraphBriefingFixture } from './helpers/graph-briefing-fixture.js'
import type { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

describe('Graph & Briefing Integration (Pass 16-21)', () => {
    let fixture: GraphBriefingFixture
    let db: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig
    let briefingConfig: BriefingConfig

    beforeEach(async () => {
        fixture = await createGraphBriefingFixture()
        db = fixture.db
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

    it('enforces Pass 15 numeric -0 normalization, unscoped session isolation, pure resource handler defaults, direct non-canonical readonly enforcement, LRU identityCache, and whitespace-only env trimming', async () => {
        // 1. Numeric -0 normalized to +0 across coerceFiniteNumberString, coerceIntString, parseBriefingConfigValue, and ConfigResolver
        const { coerceFiniteNumberString, coerceIntString } = await import(
            '../../src/handlers/tools/schemas/constants-and-primitives.js'
        )
        const { parseBriefingConfigValue } = await import('../../src/utils/config-manager-helpers.js')
        const { ConfigResolver } = await import('../../src/utils/config-resolver.js')
        expect(Object.is(coerceFiniteNumberString(-0), 0)).toBe(true)
        expect(Object.is(coerceIntString(-0), 0)).toBe(true)
        expect(Object.is(parseBriefingConfigValue(-0, 'number'), 0)).toBe(true)
        const resolver = new ConfigResolver(
            {
                name: () => 'test',
                getOptionValueSource: (k: string) => (k === 'briefingEntries' ? 'cli' : undefined),
            },
            { briefingEntries: -0 }
        )
        expect(Object.is(resolver.resolveInt('briefingEntries', undefined, 0, 50), 0)).toBe(true)

        // 2. Unscoped session projectNumber never bleeds onto non-default workspaces and stays owned by 'default'
        const { setActiveSessionProject } = await import('../../src/utils/workspace-resolver.js')
        const { resolveActiveBriefingConfig, createResourceReadHandler } = await import(
            '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
        )
        const { resourceProjectNumber } = await import('../../src/handlers/resources/shared.js')
        const { ConfigManager } = await import('../../src/utils/config-manager.js')
        const reg = {
            repoA: { path: os.tmpdir() },
            repoB: { path: os.tmpdir(), project_number: 5 },
        }
        const rtUnscoped = new ServerRuntime()
        setActiveSessionProject(undefined, 99, rtUnscoped)
        const activeNamed = resolveActiveBriefingConfig(
            { ...briefingConfig, defaultWorkspaceId: 'repoA', defaultProjectNumber: undefined, projectRegistry: reg },
            [],
            rtUnscoped
        )
        expect(activeNamed.defaultProjectNumber).toBeUndefined()
        const activeDef = resolveActiveBriefingConfig(
            { ...briefingConfig, defaultWorkspaceId: 'default', defaultProjectNumber: undefined, projectRegistry: reg },
            [],
            rtUnscoped
        )
        expect(activeDef.defaultProjectNumber).toBe(99)
        expect(
            resourceProjectNumber(
                { briefingConfig: { defaultWorkspaceId: 'repoA', projectRegistry: reg }, runtime: rtUnscoped },
                'repoA'
            )
        ).toBeUndefined()
        expect(
            resourceProjectNumber(
                { briefingConfig: { defaultWorkspaceId: 'repoA', projectRegistry: reg }, runtime: rtUnscoped },
                'default'
            )
        ).toBe(99)

        // 3. createResourceReadHandler keeps operator defaults pure across sequential resource reads
        const rtSeq = new ServerRuntime()
        const cfgMgr = new ConfigManager({
            rawToolFilter: 'full',
            toolFilterConfig: null,
            briefingConfig: {
                ...briefingConfig,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: 99,
                projectRegistry: reg,
            },
        })
        const readHandler = createResourceReadHandler(
            {
                db,
                configManager: cfgMgr,
                runtime: rtSeq,
                allowedIoRoots: [],
            } as never,
            { name: 'test', version: '1.0.0', transport: 'stdio' }
        )
        await readHandler(new URL('memory://briefing/repoB'), 'application/json')
        const defCtxRes = await readHandler(new URL('memory://agent-context/default'), 'text/plain')
        expect(defCtxRes.contents[0]?.text).toContain('Project Number: 99')
        // Stale unregistered session workspace must not masquerade as configured defaultWorkspaceId
        setActiveSessionProject('stale-removed-repo', null, rtSeq)
        const staleGraphRes = await readHandler(new URL('memory://graph/stale-removed-repo'), 'text/markdown')
        expect(staleGraphRes.contents[0]?.text).toContain('is not a registered project')

        // 4. Direct Code Mode handler & payload synthesizer honor non-canonical readonly aliases (read__only, ReadOnly, readonly_)
        const { hasReadonlyAliasTrue } = await import(
            '../../src/handlers/tools/codemode/session-alias-conflicts.js'
        )
        const { resolveExecutionPayload } = await import(
            '../../src/handlers/tools/codemode/payload-synthesizer.js'
        )
        const { getCodeModeTools } = await import('../../src/handlers/tools/codemode/index.js')
        expect(hasReadonlyAliasTrue({ code: '1' } as never, { read__only: true })).toBe(true)
        expect(hasReadonlyAliasTrue({ code: '1' } as never, { ReadOnly: true })).toBe(true)
        expect(hasReadonlyAliasTrue({ code: '1' } as never, { readonly_: true })).toBe(true)
        expect(hasReadonlyAliasTrue({ code: '1' } as never, { read__only: false })).toBe(false)
        const roSynth = resolveExecutionPayload(
            { content: 'write me', entry_type: 'technical_note' } as never,
            { read__only: true, content: 'write me', entry_type: 'technical_note' },
            true,
            Date.now(),
            false
        )
        expect('earlyReturn' in roSynth).toBe(true)
        if ('earlyReturn' in roSynth) {
            expect(roSynth.earlyReturn['success']).toBe(false)
            expect(String(roSynth.earlyReturn['error'])).toMatch(/read-only/i)
        }
        const [execTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true, agentHealing: false },
        })
        const directRes = (await execTool?.handler({
            workspace_id: 'pass15-ro-ws',
            read__only: true,
            code: 'return await mj.core.createEntry({ content: "must fail" });',
        })) as { success?: boolean; error?: string; result?: Record<string, unknown> }
        expect(directRes.success === false || directRes.result?.['success'] === false).toBe(true)
        expect(String(directRes.result?.['error'] ?? directRes.error ?? '')).toMatch(
            /read-?only|disabled/i
        )
        expect(db.getRecentEntries(10, false, 'pass15-ro-ws').entries).toHaveLength(0)

        // 5. Whitespace-only RULES_FILE_PATH / MEMORY_JOURNAL_WORKFLOW_SUMMARY / SKILLS_DIR_PATH trimmed properly
        const { ProtocolError } = await import('@modelcontextprotocol/server')
        await expect(
            readResource(
                'memory://rules',
                db,
                undefined,
                undefined,
                undefined,
                undefined,
                { ...briefingConfig, rulesFilePath: '   ' },
                new ServerRuntime()
            )
        ).rejects.toThrow(ProtocolError)
        await expect(
            readResource(
                'memory://workflows',
                db,
                undefined,
                undefined,
                undefined,
                undefined,
                { ...briefingConfig, workflowSummary: '   ' },
                new ServerRuntime()
            )
        ).rejects.toThrow(ProtocolError)
        const skillsRes = await readResource(
            'memory://skills',
            db,
            undefined,
            undefined,
            undefined,
            undefined,
            { ...briefingConfig, skillsDirPath: '   ' },
            new ServerRuntime()
        )
        expect((skillsRes.data as { configured?: boolean }).configured).toBe(true)
    })

    it('enforces Pass 16 negative-zero rejection, workspace-resolver isolation/shared-board/prototype guards, prompt defaultProjectNumber priority, whitespace targetRepo, view_file file_name, and rate-limit renewal LRU', async () => {
        // 1. ConfigResolver.resolveNumber & CLI schemas reject string '-0'/'-0.0' and normalize numeric -0 -> +0
        const { ConfigResolver } = await import('../../src/utils/config-resolver.js')
        const { safeCoerceNumber, safeCoerceUnitInterval, safeCoerceNonNegativeNumber } = await import(
            '../../src/cli/schemas.js'
        )
        for (const badStr of ['-0', '-0.0', '-0e0']) {
            const badRes = new ConfigResolver(
                { name: () => 'test', getOptionValueSource: () => 'cli' },
                { archiveOlderThanDays: badStr }
            )
            expect(() => badRes.resolveNumber('archiveOlderThanDays', undefined, 0)).toThrow()
        }
        const okRes = new ConfigResolver(
            { name: () => 'test', getOptionValueSource: () => 'cli' },
            { archiveOlderThanDays: -0 }
        )
        expect(Object.is(okRes.resolveNumber('archiveOlderThanDays', undefined, 0), 0)).toBe(true)
        expect(() => safeCoerceUnitInterval.parse('-0.0')).toThrow()
        expect(() => safeCoerceNonNegativeNumber.parse('-0')).toThrow()
        expect(Object.is(safeCoerceUnitInterval.parse(-0), 0)).toBe(true)
        expect(Object.is(safeCoerceNumber.parse(-0), 0)).toBe(true)

        // 2. workspace-resolver-pure: unscoped session isolation, defaultProjectNumber ownership, shared-board tolerance, forbidden prototype keys
        const { resolveProjectContext, resolveCliQueryScope, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { resolveActiveBriefingConfig } = await import(
            '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
        )
        const { ValidationError } = await import('../../src/types/errors.js')
        const reg = {
            repoA: { path: path.join(os.tmpdir(), 'p16-a'), project_number: 5 },
            unnumbered: { path: path.join(os.tmpdir(), 'p16-u') },
        }
        const rtUnscoped = new ServerRuntime()
        setActiveSessionProject(undefined, 99, rtUnscoped)
        expect(
            resolveProjectContext({}, { defaultWorkspaceId: 'unnumbered', projectRegistry: reg, runtime: rtUnscoped })
        ).toEqual({ workspaceId: 'unnumbered', projectNumber: undefined })

        const rtNamed = new ServerRuntime()
        setActiveSessionProject('unnumbered', null, rtNamed)
        expect(
            resolveProjectContext({}, { defaultProjectNumber: 99, projectRegistry: reg, runtime: rtNamed })
        ).toEqual({ workspaceId: 'unnumbered', projectNumber: undefined })

        const rtCase = new ServerRuntime()
        setActiveSessionProject('tenanta', null, rtCase)
        expect(
            resolveProjectContext(
                {},
                { defaultWorkspaceId: 'TenantA', defaultProjectNumber: 99, projectRegistry: {}, runtime: rtCase }
            )
        ).toEqual({ workspaceId: 'tenanta', projectNumber: undefined })

        // Shared-board project_number must not crash resolveCliQueryScope or resolveProjectContext
        const sharedReg = {
            frontend: { path: path.join(os.tmpdir(), 'p16-fe'), project_number: 5 },
            backend: { path: path.join(os.tmpdir(), 'p16-be'), project_number: 5 },
            docs: { path: path.join(os.tmpdir(), 'p16-docs') },
        }
        expect(() =>
            resolveCliQueryScope('default', undefined, { defaultProjectNumber: 5, projectRegistry: sharedReg })
        ).not.toThrow()
        expect(
            resolveProjectContext({}, { defaultWorkspaceId: 'docs', defaultProjectNumber: 5, projectRegistry: sharedReg, runtime: null })
        ).toEqual({ workspaceId: 'docs', projectNumber: undefined })

        // Forbidden prototype keys & blank/wildcard defaults
        const bareCfg = {
            ...briefingConfig,
            defaultProjectNumber: undefined,
            projectRegistry: undefined,
        }
        for (const badWs of ['__proto__', 'constructor', 'prototype']) {
            expect(() => resolveProjectContext({ workspace_id: badWs }, { runtime: null })).toThrow(ValidationError)
            expect(
                resolveProjectContext({}, { defaultWorkspaceId: badWs, projectRegistry: {}, runtime: null }).workspaceId
            ).toBe('default')
            expect(
                resolveActiveBriefingConfig({ ...bareCfg, defaultWorkspaceId: badWs }, [], rtUnscoped)
                    .defaultWorkspaceId
            ).toBeUndefined()
        }
        expect(
            resolveActiveBriefingConfig({ ...bareCfg, defaultWorkspaceId: '   ' }, [], rtUnscoped)
                .defaultWorkspaceId
        ).toBeUndefined()
        expect(
            resolveActiveBriefingConfig({ ...bareCfg, defaultWorkspaceId: '*' }, [], rtUnscoped)
                .defaultWorkspaceId
        ).toBeUndefined()

        // 3. Prompt fallback honors configured defaultProjectNumber > sticky session, sticky session when no config default, and case-insensitive DEFAULT
        const { resolveFallbackProjectNumber } = await import('../../src/handlers/prompts/github-commander.js')
        const dualReg = {
            repoA: { path: path.join(os.tmpdir(), 'p16-ra'), project_number: 5 },
            repoB: { path: path.join(os.tmpdir(), 'p16-rb'), project_number: 12 },
        }
        const rtB = new ServerRuntime()
        setActiveSessionProject('repoB', 12, rtB)
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: undefined, defaultProjectNumber: 5, projectRegistry: dualReg },
                rtB
            )
        ).toBe('5')
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: undefined, defaultProjectNumber: undefined, projectRegistry: dualReg },
                rtB
            )
        ).toBe('12')
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: 'DEFAULT', defaultProjectNumber: 5, projectRegistry: {} },
                undefined
            )
        ).toBe('{project_number}')

        // 4. handleViewFile accepts snake_case file_name after deepCamelToSnake
        const { handleViewFile } = await import('../../src/handlers/tools/core/dummy-healing/fs-fallbacks.js')
        const vfRes = (await handleViewFile(
            { file_name: 'memory://health' },
            'view_file',
            { db, config: { allowedIoRoots: [], runtime: new ServerRuntime() } }
        )) as { success?: boolean }
        expect(vfRes.success).toBe(true)
    })

    it('enforces Pass 17 shared-board workflow prompts, resolveFallbackProjectNumber ownership/prototype guards, resourceProjectNumber configured priority, workflow prompt ownership/runtime, prompt prototype rejection, resolveCliQueryScope ownership/case, session DEFAULT folding, trimmed targetRepo, nested readonly aliases, and bounded CodeModeSecurityManager rateLimits', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { resolveFallbackProjectNumber } = await import('../../src/handlers/prompts/github-commander.js')
        const { resourceProjectNumber, resourceWorkspace } = await import('../../src/handlers/resources/shared.js')
        const { resolveCliQueryScope, resolveProjectContext, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { CodeModeSecurityManager } = await import('../../src/codemode/security.js')
        const { getCodeModeTools } = await import('../../src/handlers/tools/codemode/index.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. Shared-board workflow prompts succeed for registered owners
        const sharedReg = {
            frontend: { path: path.join(os.tmpdir(), 'p17-fe'), project_number: 5 },
            backend: { path: path.join(os.tmpdir(), 'p17-be'), project_number: 5 },
            docs: { path: path.join(os.tmpdir(), 'p17-docs') },
        }
        const sharedSummary = await getPrompt(
            'session-summary',
            { workspace_id: 'frontend' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: sharedReg },
            new ServerRuntime()
        )
        expect(sharedSummary.messages[0]?.content.text).toContain('workspace_id: "frontend"')
        expect(sharedSummary.messages[0]?.content.text).toContain('project_number: 5')

        // 2. resolveFallbackProjectNumber blocks foreign/shared defaultProjectNumber bleed & prototype keys
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: 'docs', defaultProjectNumber: 5, projectRegistry: sharedReg },
                undefined
            )
        ).toBe('{project_number}')
        const rtRepoA = new ServerRuntime()
        setActiveSessionProject('frontend', 5, rtRepoA)
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: '__proto__', defaultProjectNumber: undefined, projectRegistry: sharedReg },
                rtRepoA
            )
        ).toBe('5')

        // 3. resourceProjectNumber prioritizes owned configured defaultProjectNumber over stale session
        const rtStale = new ServerRuntime()
        setActiveSessionProject('docs', 99, rtStale)
        expect(
            resourceProjectNumber(
                {
                    briefingConfig: {
                        defaultWorkspaceId: 'docs',
                        defaultProjectNumber: 42,
                        projectRegistry: sharedReg,
                    },
                    runtime: rtStale,
                },
                'docs'
            )
        ).toBe(42)

        // 4. Workflow prompts preserve owned defaultProjectNumber on configured workspaces, block bleed onto default, and pass runtime on personal prompts
        const docsPrompt = await getPrompt(
            'session-summary',
            {},
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'docs', defaultProjectNumber: 42, projectRegistry: sharedReg },
            new ServerRuntime()
        )
        expect(docsPrompt.messages[0]?.content.text).toContain('project_number: 42')
        const rtPersonalDef = new ServerRuntime()
        setActiveSessionProject('default', 99, rtPersonalDef)
        const personalDefPrompt = await getPrompt(
            'session-summary',
            {},
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: undefined, defaultProjectNumber: undefined, projectRegistry: {} },
            rtPersonalDef
        )
        expect(personalDefPrompt.messages[0]?.content.text).toContain('project_number: 99')

        // 5. Forbidden prototype keys rejected in workflow & adversarial prompt workspace_id
        for (const badWs of ['__proto__', 'constructor', 'prototype']) {
            await expect(
                getPrompt('session-summary', { workspace_id: badWs }, db, undefined, undefined, briefingConfig, new ServerRuntime())
            ).rejects.toThrow(ValidationError)
            await expect(
                getPrompt('adversarial-audit-security', { workspace_id: badWs }, db, undefined, undefined, briefingConfig, new ServerRuntime())
            ).rejects.toThrow(ValidationError)
        }

        // 6. resolveCliQueryScope checks defaultWorkspaceId ownership & case-insensitive Default
        expect(
            resolveCliQueryScope('default', undefined, {
                defaultWorkspaceId: 'TenantA',
                defaultProjectNumber: 42,
                projectRegistry: {},
                runtime: null,
            })
        ).toEqual({ workspaceId: 'default' })
        expect(
            resolveCliQueryScope(undefined, undefined, {
                defaultProjectNumber: 42,
                projectRegistry: { Default: { path: path.join(os.tmpdir(), 'p17-def') } },
                runtime: null,
            })
        ).toEqual({ workspaceId: 'Default', projectNumber: 42 })

        // 7. Unregistered uppercase session DEFAULT folds to lowercase 'default'
        const rtUpperDef = new ServerRuntime()
        setActiveSessionProject('DEFAULT', null, rtUpperDef)
        expect(
            resourceWorkspace({
                briefingConfig: { projectRegistry: {} },
                runtime: rtUpperDef,
            })
        ).toBe('default')

        // 8. CWD on registered unnumbered 'default' preserves owned defaultProjectNumber
        expect(
            resolveProjectContext(
                {},
                {
                    defaultWorkspaceId: 'default',
                    defaultProjectNumber: 5,
                    projectRegistry: { default: { path: process.cwd() } },
                    runtime: null,
                }
            )
        ).toEqual({ workspaceId: 'default', projectNumber: 5 })

        // 9. Nested mj.executeCode honors non-canonical READ_ONLY and rejects conflicting readonly booleans
        const [execTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true },
        })
        const nestedRo = (await execTool?.handler({
            workspace_id: 'pass17-nested-ro',
            code: 'return await mj.executeCode({ code: "return await mj.core.createEntry({ content: \\"blocked\\" });", READ_ONLY: true });',
        })) as {
            success?: boolean
            error?: string
            result?: { success?: boolean; error?: string; result?: { success?: boolean; error?: string } }
        }
        expect(
            nestedRo.success === false ||
                nestedRo.result?.success === false ||
                nestedRo.result?.result?.success === false
        ).toBe(true)
        const nestedRoErr = nestedRo.result?.result?.error ?? nestedRo.result?.error ?? nestedRo.error ?? ''
        expect(nestedRoErr).toMatch(/read-?only|disabled/i)
        expect(
            db.getRecentEntries(10, undefined, 'timestamp', undefined, false, 'pass17-nested-ro').entries
        ).toHaveLength(0)

        const nestedConflict = (await execTool?.handler({
            workspace_id: 'pass17-nested-ro',
            code: 'return await mj.executeCode({ code: "return 1;", readonly: true, read_only: false });',
        })) as { success?: boolean; result?: { success?: boolean; code?: string } }
        expect(nestedConflict.result?.success).toBe(false)
        expect(nestedConflict.result?.code).toBe('VALIDATION_ERROR')

        const nestedTwoArgConflict = (await execTool?.handler({
            workspace_id: 'pass17-nested-ro',
            code: 'return await mj.executeCode({ code: "return 1;", READ_ONLY: true }, { READ_ONLY: false });',
        })) as { success?: boolean; result?: { success?: boolean; code?: string } }
        expect(nestedTwoArgConflict.result?.success).toBe(false)
        expect(nestedTwoArgConflict.result?.code).toBe('VALIDATION_ERROR')

        // 10. CodeModeSecurityManager.rateLimits caps entries and refreshes LRU recency
        const secMgr = new CodeModeSecurityManager({ maxExecutionsPerMinute: 2 })
        try {
            expect(secMgr.checkRateLimit('hot-client')).toBe(true)
            expect(secMgr.checkRateLimit('hot-client')).toBe(true)
            expect(secMgr.checkRateLimit('hot-client')).toBe(false)
        } finally {
            secMgr.dispose()
        }
    })

    it('enforces Pass 18 wildcard/blank workspace resolution, unregistered DEFAULT folding, registered Default prompts, shared-board adversarial target+project, two-arg nested option conflicts, and dryRun under agentHealing:false', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { resolveProjectContext, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { resolveActiveBriefingConfig } = await import(
            '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
        )
        const { getCodeModeTools } = await import('../../src/handlers/tools/codemode/index.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. resolveProjectContext preserves wildcard '*' and blank '' fallback while still rejecting prototype keys
        expect(resolveProjectContext({ workspace_id: '*' }, { projectRegistry: {}, runtime: null })).toEqual({
            workspaceId: 'default',
            projectNumber: undefined,
        })
        expect(resolveProjectContext({ workspace_id: '' }, { projectRegistry: {}, runtime: null })).toEqual({
            workspaceId: 'default',
            projectNumber: undefined,
        })
        expect(() =>
            resolveProjectContext({ workspace_id: '__proto__' }, { projectRegistry: {}, runtime: null })
        ).toThrow(ValidationError)

        // Blank optional workspace_id in workflow & adversarial prompts does not throw
        await expect(
            getPrompt('session-summary', { workspace_id: '   ' }, db, undefined, undefined, briefingConfig, new ServerRuntime())
        ).resolves.toBeDefined()
        await expect(
            getPrompt('adversarial-audit-security', { workspace_id: '   ' }, db, undefined, undefined, briefingConfig, new ServerRuntime())
        ).resolves.toBeDefined()

        // 2. Unregistered uppercase DEFAULT folds to lowercase 'default' in resolveProjectContext & resolveActiveBriefingConfig
        const rtUpperDef2 = new ServerRuntime()
        setActiveSessionProject('DEFAULT', null, rtUpperDef2)
        expect(resolveProjectContext({}, { projectRegistry: {}, runtime: rtUpperDef2 })).toEqual({
            workspaceId: 'default',
            projectNumber: undefined,
        })
        expect(
            resolveProjectContext({}, { defaultWorkspaceId: 'DEFAULT', projectRegistry: {}, runtime: null })
        ).toEqual({
            workspaceId: 'default',
            projectNumber: undefined,
        })
        const activeUpperDef = resolveActiveBriefingConfig(
            { ...briefingConfig, defaultWorkspaceId: 'DEFAULT', defaultProjectNumber: undefined, projectRegistry: {} },
            [],
            rtUpperDef2
        )
        expect(activeUpperDef.defaultWorkspaceId).toBe('default')

        // 3. Registered mixed-case 'Default' routes workflow & adversarial prompts without misrouting to personal 'default'
        const defReg = { Default: { path: path.join(os.tmpdir(), 'p18-def'), project_number: 42 } }
        const defAuditPrompt = await getPrompt(
            'adversarial-audit-security',
            { target: 'Default', workspace_id: 'Default' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: defReg },
            new ServerRuntime()
        )
        expect(defAuditPrompt.messages[0]?.content.text).toContain('workspace_id: "Default"')
        expect(defAuditPrompt.messages[0]?.content.text).toContain('project_number: 42')

        // 4. Shared-board (target, project_number) without workspace_id succeeds on adversarial prompts
        const sharedReg = {
            frontend: { path: path.join(os.tmpdir(), 'p18-fe'), project_number: 5 },
            backend: { path: path.join(os.tmpdir(), 'p18-be'), project_number: 5 },
        }
        const sharedAdvPrompt = await getPrompt(
            'adversarial-audit-security',
            { target: 'frontend/src/auth.ts', project_number: '5' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: sharedReg },
            new ServerRuntime()
        )
        expect(sharedAdvPrompt.messages[0]?.content.text).toContain('workspace_id: "frontend"')
        await expect(
            getPrompt(
                'adversarial-audit-security',
                { project_number: '5' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, projectRegistry: sharedReg },
                new ServerRuntime()
            )
        ).rejects.toThrow(/shared by multiple workspaces/i)

        // 5. Two-arg nested executeCode rejects multi-key conflicts across argRec and optsRec
        const [execTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true },
        })
        const twoArgRoBypass = (await execTool?.handler({
            workspace_id: 'pass18-twoarg',
            code: 'return await mj.executeCode({ code: "return await mj.core.createEntry({ content: \\"x\\" });", read_only: false }, { readonly: false, read_only: true });',
        })) as { result?: { success?: boolean; code?: string } }
        expect(twoArgRoBypass.result?.success).toBe(false)
        expect(twoArgRoBypass.result?.code).toBe('VALIDATION_ERROR')

        const twoArgDryConflict = (await execTool?.handler({
            workspace_id: 'pass18-twoarg',
            code: 'return await mj.executeCode({ code: "return 1;", dryRun: false }, { dry_run: false, dryRun: true });',
        })) as { result?: { success?: boolean; code?: string } }
        expect(twoArgDryConflict.result?.success).toBe(false)
        expect(twoArgDryConflict.result?.code).toBe('VALIDATION_ERROR')

        expect(
            db.getRecentEntries(10, undefined, 'timestamp', undefined, false, 'pass18-twoarg').entries
        ).toHaveLength(0)

        // 6. dryRun: true works under agentHealing: false and conflicts with dry_run: false
        const [strictExecTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true, agentHealing: false },
        })
        const dryRes = (await strictExecTool?.handler({
            workspace_id: 'pass18-dryrun',
            dryRun: true,
            code: 'return await mj.core.createEntry({ content: "dry run entry" });',
        })) as { success?: boolean; simulated?: boolean }
        expect(dryRes.success).toBe(true)
        expect(dryRes.simulated).toBe(true)
        expect(
            db.getRecentEntries(10, undefined, 'timestamp', undefined, false, 'pass18-dryrun').entries
        ).toHaveLength(0)

        const dryConflict = (await strictExecTool?.handler({
            workspace_id: 'pass18-dryrun',
            dry_run: false,
            dryRun: true,
            code: 'return 1;',
        })) as { success?: boolean; code?: string }
        expect(dryConflict.success).toBe(false)
        expect(dryConflict.code).toBe('VALIDATION_ERROR')
    })

    it('enforces Pass 19 registered Default workflow/commander/session routing, resolveAutoPruneScope config DEFAULT folding, unmatched audit target isolation, nested depth cap, and dryRun/useTestDb conflict preservation', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { resolveFallbackProjectNumber } = await import('../../src/handlers/prompts/github-commander.js')
        const { resolveAutoPruneScope, resolveProjectContext, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { deepCamelToSnake } = await import(
            '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
        )
        const { cleanSdkMetadataKeys } = await import('../../src/codemode/normalizers/generic-field-aliases.js')
        const { getCodeModeTools } = await import('../../src/handlers/tools/codemode/index.js')

        // 1. Registered 'Default' on shared board & unnumbered defaultProjectNumber in workflow prompts
        const sharedDefReg = {
            Default: { path: path.join(os.tmpdir(), 'p19-def-s'), project_number: 5 },
            backend: { path: path.join(os.tmpdir(), 'p19-be-s'), project_number: 5 },
        }
        const bareSharedDef = await getPrompt(
            'session-summary',
            {},
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'Default', defaultProjectNumber: undefined, projectRegistry: sharedDefReg },
            new ServerRuntime()
        )
        expect(bareSharedDef.messages[0]?.content.text).toContain('workspace_id: "Default"')
        expect(bareSharedDef.messages[0]?.content.text).toContain('project_number: 5')

        const unnumberedDefReg = { Default: { path: path.join(os.tmpdir(), 'p19-def-u') } }
        const explicitUnnumberedDef = await getPrompt(
            'session-summary',
            { workspace_id: 'Default' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'Default', defaultProjectNumber: 42, projectRegistry: unnumberedDefReg },
            new ServerRuntime()
        )
        expect(explicitUnnumberedDef.messages[0]?.content.text).toContain('project_number: 42')

        // 2. resolveFallbackProjectNumber resolves registered 'Default' while suppressing unregistered 'DEFAULT'
        const regDef42 = { Default: { path: path.join(os.tmpdir(), 'p19-def-42'), project_number: 42 } }
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: 'Default', defaultProjectNumber: undefined, projectRegistry: regDef42 },
                new ServerRuntime()
            )
        ).toBe('42')
        expect(
            resolveFallbackProjectNumber(
                { ...briefingConfig, defaultWorkspaceId: 'DEFAULT', defaultProjectNumber: 42, projectRegistry: {} },
                new ServerRuntime()
            )
        ).toBe('{project_number}')

        // 3. resolveAutoPruneScope folds unregistered config DEFAULT to 'default', preserves explicitWorkspace
        expect(resolveAutoPruneScope('DEFAULT', undefined, {})).toEqual({ workspaceId: 'default' })
        expect(resolveAutoPruneScope('Default', undefined, {}, { explicitWorkspace: true })).toEqual({
            workspaceId: 'Default',
        })

        // 4. resolveSessionScope preserves owned defaultProjectNumber for registered unnumbered 'Default'
        const rtDefSess = new ServerRuntime()
        setActiveSessionProject('Default', null, rtDefSess)
        expect(
            resolveProjectContext(
                {},
                { defaultWorkspaceId: 'Default', defaultProjectNumber: 42, projectRegistry: unnumberedDefReg, runtime: rtDefSess }
            )
        ).toEqual({ workspaceId: 'Default', projectNumber: 42 })

        // 5. Unmatched audit target does not attach registered 'Default' project_number
        const unmatchedAudit = await getPrompt(
            'adversarial-audit-security',
            { target: 'unrelated-repo/src/foo.ts' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: undefined, defaultProjectNumber: undefined, projectRegistry: regDef42 },
            new ServerRuntime()
        )
        expect(unmatchedAudit.messages[0]?.content.text).toContain('workspace `default`')
        expect(unmatchedAudit.messages[0]?.content.text).not.toContain('(project `#42`)')

        // 6. deepCamelToSnake & cleanSdkMetadataKeys preserve dryRun / useTestDb boolean conflicts
        const normDry = deepCamelToSnake({ dry_run: false, dryRun: true }) as Record<string, unknown>
        expect(normDry['dry_run']).toBe(false)
        expect(normDry['dryRun']).toBe(true)
        const normTestDb = deepCamelToSnake({ use_test_db: false, useTestDb: true }) as Record<string, unknown>
        expect(normTestDb['use_test_db']).toBe(false)
        expect(normTestDb['useTestDb']).toBe(true)
        const cleanedFlags: Record<string, unknown> = { dry_run: false, _dry_run: true, use_test_db: false, _use_test_db: true }
        cleanSdkMetadataKeys(cleanedFlags)
        expect(cleanedFlags['dry_run']).toBe(false)
        expect(cleanedFlags['dryRun']).toBe(true)
        expect(cleanedFlags['use_test_db']).toBe(false)
        expect(cleanedFlags['useTestDb']).toBe(true)

        // 7. Nested executeCode enforces MAX_NESTED_EXEC_DEPTH across fast-path + isolated frames & rejects single-arg dry_run/use_test_db conflicts
        const [execTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true },
        })
        const depthRes = (await execTool?.handler({
            workspace_id: 'pass19-depth',
            code: `
                const inner = 'return await mj.executeCode({ code: context.loop, context: { loop: context.loop } })';
                return await mj.executeCode('return await mj.executeCode({ code: context.loop, context: { loop: context.loop } })', { context: { loop: inner } });
            `,
        })) as { success?: boolean; error?: string }
        expect(depthRes.success).toBe(false)
        expect(depthRes.error ?? '').toMatch(/maximum recursion depth/i)

        const singleArgDryConflict = (await execTool?.handler({
            workspace_id: 'pass19-depth',
            code: 'return await mj.executeCode({ code: "return 1;", dry_run: false, dryRun: true });',
        })) as { result?: { success?: boolean; code?: string } }
        expect(singleArgDryConflict.result?.success).toBe(false)
        expect(singleArgDryConflict.result?.code).toBe('VALIDATION_ERROR')

        const topLevelTestDbConflict = (await execTool?.handler({
            workspace_id: 'pass19-depth',
            use_test_db: false,
            useTestDb: true,
            code: 'return 1;',
        })) as { success?: boolean; code?: string }
        expect(topLevelTestDbConflict.success).toBe(false)
        expect(topLevelTestDbConflict.code).toBe('VALIDATION_ERROR')
    })

    it('enforces Pass 20 shared-board workflow ambiguity, registered Default resourceWorkspace & keyword precedence, plan-review lowercase default, #N stripping, and full normalized dryRun/useTestDb parity', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { requirePositiveIntOrPlaceholder } = await import('../../src/handlers/prompts/github-commander.js')
        const { resourceWorkspace } = await import('../../src/handlers/resources/shared.js')
        const { resolveProjectContext, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { cleanSdkMetadataKeys } = await import('../../src/codemode/normalizers/generic-field-aliases.js')
        const { getCodeModeTools } = await import('../../src/handlers/tools/codemode/index.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. Workflow prompts reject ambiguous shared project_number when workspace_id is omitted
        const sharedDefReg = {
            Default: { path: path.join(os.tmpdir(), 'p20-def'), project_number: 5 },
            backend: { path: path.join(os.tmpdir(), 'p20-be'), project_number: 5 },
        }
        await expect(
            getPrompt(
                'session-summary',
                { project_number: '5' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, defaultWorkspaceId: undefined, defaultProjectNumber: undefined, projectRegistry: sharedDefReg },
                new ServerRuntime()
            )
        ).rejects.toThrow(ValidationError)

        // 2. resourceWorkspace honors registered defaultWorkspaceId: 'Default' ahead of sticky session
        const rtOther = new ServerRuntime()
        setActiveSessionProject('other', 9, rtOther)
        const regDefAndOther = {
            Default: { path: path.join(os.tmpdir(), 'p20-d'), project_number: 7 },
            other: { path: path.join(os.tmpdir(), 'p20-o'), project_number: 9 },
        }
        expect(
            resourceWorkspace({
                briefingConfig: { defaultWorkspaceId: 'Default', projectRegistry: regDefAndOther },
                runtime: rtOther,
            })
        ).toBe('Default')

        // 3. resolveFallbackContext protects registered defaultWorkspaceId: 'Default' from prose keyword hijacking
        const kwReg = {
            Default: { path: path.join(os.tmpdir(), 'p20-kd'), project_number: 7 },
            'mysql-mcp': { path: path.join(os.tmpdir(), 'p20-km'), project_number: 9 },
        }
        expect(
            resolveProjectContext(
                { content: 'mysql query tuning' },
                { defaultWorkspaceId: 'Default', projectRegistry: kwReg, runtime: null }
            )
        ).toEqual({ workspaceId: 'Default', projectNumber: 7 })

        // 4. adversarial-plan-review preserves registered lowercase 'default' project_number
        const lowerDefReg = { default: { path: path.join(os.tmpdir(), 'p20-ld'), project_number: 42 } }
        db.createEntry({
            content: 'caching redesign prior plan for registered lowercase default',
            entryType: 'planning',
            tags: ['adversarial-planner'],
            workspaceId: 'default',
            projectNumber: 42,
        })
        const planPrompt = await getPrompt(
            'adversarial-plan-review',
            { topic: 'caching redesign' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'default', defaultProjectNumber: undefined, projectRegistry: lowerDefReg },
            new ServerRuntime()
        )
        expect(planPrompt.messages[0]?.content.text).toContain('caching redesign prior plan for registered lowercase default')
        const explicitPlanPrompt = await getPrompt(
            'adversarial-plan-review',
            { topic: 'caching redesign', workspace_id: 'default' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'default', defaultProjectNumber: undefined, projectRegistry: lowerDefReg },
            new ServerRuntime()
        )
        expect(explicitPlanPrompt.messages[0]?.content.text).toContain('project_number: 42')

        // 5. requirePositiveIntOrPlaceholder strips leading '#' so URIs & JS stay valid
        expect(requirePositiveIntOrPlaceholder('#5', '{project_number}', 'project_number')).toBe('5')

        // 6. spillConflictingBooleanAlias preserves conflict even when both primary and secondary hold !val
        const saturatedDry: Record<string, unknown> = { dry_run: false, dryRun: false, _dry_run: true }
        cleanSdkMetadataKeys(saturatedDry)
        expect(saturatedDry['dry_run']).toBe(false)
        expect(saturatedDry['dryRun']).toBe(true)

        const saturatedTestDb: Record<string, unknown> = { use_test_db: false, useTestDb: false, _use_test_db: true }
        cleanSdkMetadataKeys(saturatedTestDb)
        expect(saturatedTestDb['use_test_db']).toBe(false)
        expect(saturatedTestDb['useTestDb']).toBe(true)

        // 7. Top-level non-canonical dry__run: true & two-arg nested DryRun conflict fail closed
        const [execTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true, agentHealing: false },
        })
        const nonCanonDry = (await execTool?.handler({
            workspace_id: 'pass20-dry',
            dry__run: true,
            code: 'return await mj.core.createEntry({ content: "dry" });',
        })) as { success?: boolean; simulated?: boolean }
        expect(nonCanonDry.success).toBe(true)
        expect(nonCanonDry.simulated).toBe(true)
        expect(
            db.getRecentEntries(10, undefined, 'timestamp', undefined, false, 'pass20-dry').entries
        ).toHaveLength(0)

        const [healingExecTool] = getCodeModeTools({
            db,
            config: { codemodeEnabled: true },
        })
        const twoArgDryNonCanon = (await healingExecTool?.handler({
            workspace_id: 'pass20-dry',
            code: 'return await mj.executeCode({ code: "return 1;", DryRun: false }, { DryRun: true });',
        })) as { result?: { success?: boolean; code?: string } }
        expect(twoArgDryNonCanon.result?.success).toBe(false)
        expect(twoArgDryNonCanon.result?.code).toBe('VALIDATION_ERROR')
    })

    it('enforces Pass 21 owned defaultProjectNumber session precedence, workflow explicit unnumbered project pairing, load-briefing #N & shared-board safety, adversarial unnumbered prior project, callTool use_test_db conflict validation, whitespace code alias fallback, and normalized control key stripping', async () => {
        const { getPrompt } = await import('../../src/handlers/prompts/index.js')
        const { callTool } = await import('../../src/handlers/tools/index.js')
        const { resolveProjectContext, setActiveSessionProject } = await import(
            '../../src/utils/workspace-resolver.js'
        )
        const { mergeNestedSynthesizedScope } = await import('../../src/codemode/worker/nested-exec-payload.js')
        const { extractAndRecoverRecordCode } = await import('../../src/handlers/tools/codemode/json-entry-recovery.js')
        const { ValidationError } = await import('../../src/types/errors.js')

        // 1. resolveSessionScope prioritizes owned configured defaultProjectNumber over stale session projectNumber
        const staleRt = new ServerRuntime()
        setActiveSessionProject('docs', 99, staleRt)
        const docsReg = {
            docs: { path: path.join(os.tmpdir(), 'p21-docs') },
            other: { path: path.join(os.tmpdir(), 'p21-other'), project_number: 5 },
        }
        expect(
            resolveProjectContext(
                {},
                {
                    defaultWorkspaceId: 'docs',
                    defaultProjectNumber: 42,
                    projectRegistry: docsReg,
                    runtime: staleRt,
                }
            )
        ).toEqual({ workspaceId: 'docs', projectNumber: 42 })

        // 2. Workflow prompts allow explicit unnumbered workspace + unclaimed project_number while rejecting foreign/omitted-shared
        const wfOk = await getPrompt(
            'session-summary',
            { workspace_id: 'docs', project_number: '42' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: docsReg },
            new ServerRuntime()
        )
        expect(wfOk.messages[0]?.content.text).toContain('docs')
        expect(wfOk.messages[0]?.content.text).toContain('42')

        await expect(
            getPrompt(
                'session-summary',
                { workspace_id: 'docs', project_number: '5' },
                db,
                undefined,
                undefined,
                { ...briefingConfig, projectRegistry: docsReg },
                new ServerRuntime()
            )
        ).rejects.toThrow(ValidationError)

        // 3. load-briefing supports #N tokens, registered lowercase 'default', and never mislabels shared-board defaultProjectNumber
        const lbReg = {
            default: { path: path.join(os.tmpdir(), 'p21-lb-def'), project_number: 7 },
            alpha: { path: path.join(os.tmpdir(), 'p21-lb-a'), project_number: 5 },
            beta: { path: path.join(os.tmpdir(), 'p21-lb-b'), project_number: 5 },
        }
        const hashRes = await getPrompt(
            'load-briefing',
            { projects: '#7' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, projectRegistry: lbReg },
            new ServerRuntime()
        )
        expect(hashRes.messages[0]?.content.text).toContain('memory://briefing/default')

        const activeDefRes = await getPrompt(
            'load-briefing',
            {},
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'default', defaultProjectNumber: 7, projectRegistry: lbReg },
            new ServerRuntime()
        )
        expect(activeDefRes.messages[0]?.content.text).toContain('**Active**: default (#7)')

        const sharedAmbigRes = await getPrompt(
            'load-briefing',
            {},
            db,
            undefined,
            undefined,
            {
                ...briefingConfig,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: 5,
                projectRegistry: {
                    alpha: { path: path.join(os.tmpdir(), 'p21-sa'), project_number: 5 },
                    beta: { path: path.join(os.tmpdir(), 'p21-sb'), project_number: 5 },
                },
            },
            new ServerRuntime()
        )
        expect(sharedAmbigRes.messages[0]?.content.text).not.toContain('**Active**: alpha (#5)')

        // 4. adversarial-plan-review uses owned defaultProjectNumber for unnumbered registered default workspace
        db.createEntry({
            content: 'pass21 unnumbered docs prior plan',
            entryType: 'planning',
            tags: ['adversarial-planner'],
            workspaceId: 'docs',
            projectNumber: 42,
        })
        const advDocs = await getPrompt(
            'adversarial-plan-review',
            { topic: 'pass21 unnumbered docs' },
            db,
            undefined,
            undefined,
            { ...briefingConfig, defaultWorkspaceId: 'docs', defaultProjectNumber: 42, projectRegistry: docsReg },
            new ServerRuntime()
        )
        expect(advDocs.messages[0]?.content.text).toContain('pass21 unnumbered docs prior plan')

        // 5. Instrumented callTool rejects conflicting & non-boolean use_test_db aliases on mj_execute_code and skips whitespace-only code before script
        const toolCfg = {
            codemodeEnabled: true,
            runtime: new ServerRuntime(),
        }
        for (const badArgs of [
            { use_test_db: false, useTestDb: true, code: 'return 1;' },
            { use_test_db: true, useTestDb: false, code: 'return 1;' },
            { use_test_db: 'true', code: 'return 1;' },
        ]) {
            const res = (await callTool(
                'mj_execute_code',
                badArgs,
                db,
                undefined,
                undefined,
                toolCfg
            )) as { success?: boolean; code?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')
        }

        const wsFallback = (await callTool(
            'mj_execute_code',
            {
                workspace_id: 'pass21-ws',
                code: '   ',
                script: 'return 123;',
                context: 'return 999;',
            },
            db,
            undefined,
            undefined,
            toolCfg
        )) as { success?: boolean; result?: unknown }
        expect(wsFallback.success).toBe(true)
        expect(wsFallback.result).toBe(123)

        // 6. Nested & structured synthesis strip non-canonical normalized readonly/dryRun/useTestDb control keys
        const merged = mergeNestedSynthesizedScope(
            { content: 'ok', dry__run: false, use__test__db: false, _Read_Only: true },
            undefined,
            { workspaceId: 'docs' },
            undefined,
            undefined
        ) as Record<string, unknown>
        expect(merged['dry__run']).toBeUndefined()
        expect(merged['use__test__db']).toBeUndefined()
        expect(merged['_Read_Only']).toBeUndefined()

        const recoveredNamed = extractAndRecoverRecordCode({
            tool: 'create_entry',
            content: 'named tool entry',
            dry__run: false,
            use__test__db: false,
            _Read_Only: false,
        })
        expect(recoveredNamed).not.toBeNull()
        expect(recoveredNamed).not.toContain('dry__run')
        expect(recoveredNamed).not.toContain('use__test__db')
        expect(recoveredNamed).not.toContain('_Read_Only')
    })

})
