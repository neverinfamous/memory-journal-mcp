import { describe, it, expect } from 'vitest'
import { resolveCodeModeSessionContext } from '../../src/handlers/tools/codemode/session-context.js'
import { recordAuditRunFromPayload } from '../../src/cli/commands/audit-trust-record.js'
import { omitPromotedAliasKeys, promoteAliasField } from '../../src/handlers/tools/audit-trust-paths.js'
import { isDomainRelevantTouch } from '../../src/handlers/tools/audit-trust-domain-matchers.js'
import { normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { resolveSingleProjectFromRegistry } from '../../src/server/mcp-server/tool-registration/call-interceptor-helpers.js'
import { resolveMcpCreateWorkspaceScope } from '../../src/server/mcp-server/tool-registration/create-scope-interceptor.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolContext } from '../../src/types/index.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

describe('Pass 180 Code-Quality Audit Regressions', () => {
    it('M2: resolveCodeModeSessionContext memoizes network-sanitized ToolContext and preserves getters', async () => {
        const runtime = new ServerRuntime()
        runtime.networkTransport = true
        let progressReads = 0
        const rawContext = {
            db: {} as IDatabaseAdapter,
            vectorManager: undefined,
            config: {
                runtime,
                projectRegistry: {
                    repoA: { path: '/tmp/repoA', project_number: 1 },
                },
            },
            get progress() {
                progressReads += 1
                return { token: `t-${String(progressReads)}` }
            },
        } as unknown as ToolContext

        const r1 = await resolveCodeModeSessionContext(rawContext, {
            code: 'return 1',
            workspace_id: 'repoA',
            project_number: 1,
        })
        const r2 = await resolveCodeModeSessionContext(rawContext, {
            code: 'return 2',
            workspace_id: 'repoA',
            project_number: 1,
        })
        expect('errorResponse' in r1).toBe(false)
        expect('errorResponse' in r2).toBe(false)
        if (!('errorResponse' in r1) && !('errorResponse' in r2)) {
            expect(r1.sessionContext).toBe(r2.sessionContext)
            expect(r1.sessionContext.progress).toEqual({ token: 't-1' })
            expect(r1.sessionContext.progress).toEqual({ token: 't-2' })
        }
    })

    it('M3/M4: recordAuditRunFromPayload rejects blank cwd/config_path, conflicting config paths, and __proto__ keys', async () => {
        await expect(recordAuditRunFromPayload({ cwd: '   ' })).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/non-empty string cwd/i),
        })
        await expect(recordAuditRunFromPayload({ config_path: '' })).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/non-empty string config_path/i),
        })
        await expect(
            recordAuditRunFromPayload({ config_path: '/a.json', configPath: '/b.json' })
        ).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/Conflicting values/i),
        })

        const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown
        await expect(recordAuditRunFromPayload(protoPayload)).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
        })
    })

    it('M5/M6: promoteAliasField + omitPromotedAliasKeys handle explicit-undefined aliases and preserve own __proto__', () => {
        const raw: Record<string, unknown> = { workspace_id: 'repoA', workspaceId: undefined }
        const out: Record<string, unknown> = { ...raw }
        const omitted = new Set<string>()
        promoteAliasField(raw, out, 'workspace_id', 'workspaceId', undefined, omitted)
        const cleaned = omitPromotedAliasKeys(out, omitted)
        expect(Object.hasOwn(cleaned, 'workspaceId')).toBe(false)
        expect(cleaned['workspace_id']).toBe('repoA')

        const protoRaw = JSON.parse('{"workspace_id":"repoA","workspaceId":"repoA","__proto__":{"x":1}}') as Record<
            string,
            unknown
        >
        const protoOut = { ...protoRaw }
        const protoOmitted = new Set<string>()
        promoteAliasField(protoRaw, protoOut, 'workspace_id', 'workspaceId', undefined, protoOmitted)
        const protoCleaned = omitPromotedAliasKeys(protoOut, protoOmitted)
        expect(Object.getPrototypeOf(protoCleaned)).toBeNull()
        expect(Object.hasOwn(protoCleaned, '__proto__')).toBe(true)
    })

    it('L1: resolveMcpCreateWorkspaceScope resolves batch_create_entries default scope cleanly', () => {
        const runtime = new ServerRuntime()
        const args: Record<string, unknown> = {
            entries: [{ content: 'hello' }],
        }
        resolveMcpCreateWorkspaceScope('batch_create_entries', args, {
            runtime,
            projectRegistry: {
                repoA: { path: process.cwd(), project_number: 5 },
            },
            defaultWorkspaceId: 'repoA',
            defaultProjectNumber: 5,
        })
        const entries = args['entries'] as Record<string, unknown>[]
        expect(entries[0]?.['workspace_id']).toBe('repoA')
        expect(entries[0]?.['project_number']).toBe(5)
    })

    it('L2: resolveSingleProjectFromRegistry rejects conflicting name + project_number', () => {
        const res = resolveSingleProjectFromRegistry(
            { repoA: { path: '/tmp/repoA', project_number: 5 } },
            { name: 'repoA', project_number: 99 },
            'get_project'
        )
        expect(res['success']).toBe(false)
        expect(res['code']).toBe('VALIDATION_ERROR')
    })

    it('L5: normalizeParams does not mutate caller input object when synthesizing content', () => {
        const callerArg: Record<string, unknown> = {
            workspace_id: 'repoA',
            project_number: 5,
            summary: 'hello',
        }
        const normalized = normalizeParams('createEntry', [callerArg]) as Record<string, unknown>
        expect(Object.hasOwn(callerArg, 'content')).toBe(false)
        expect(typeof normalized['content']).toBe('string')
        expect(normalized['content']).toContain('hello')
    })

    it('L8: isDomainRelevantTouch routes audit-trust-env.ts and audit-trust-record.ts to audit-trust-audit while keeping briefing/audit-section.ts in briefing-audit', () => {
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/cli/commands/audit-trust-env.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/cli/commands/audit-trust-record.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('briefing-audit', ['*'], 'src/cli/commands/audit-trust-env.ts', false)
        ).toBe(false)
        expect(
            isDomainRelevantTouch(
                'briefing-audit',
                ['*'],
                'src/handlers/resources/core/briefing/audit-section.ts',
                false
            )
        ).toBe(true)
    })
})
