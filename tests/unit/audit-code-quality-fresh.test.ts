/**
 * Targeted regression tests for fresh full-repo code-quality audit fixes.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { loadHealthStatus } from '../../scripts/run-checks.js'
import { rethrowScrubbedProtocolError } from '../../src/server/resource-query-registration.js'
import { isPlainRecord } from '../../src/codemode/worker/nested-exec-validation.js'
import { parseYamlFrontmatter } from '../../src/markdown/converters/yaml-parser.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'
import { processImportBatch } from '../../src/markdown/importer.js'
import { rewriteContextJsonParseCalls } from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import { readProjectRegistryPayload } from '../../src/codemode/worker/registry-state.js'
import { cleanSdkMetadataKeys } from '../../src/codemode/normalizers/generic-field-aliases.js'
import { assertJsonMaxDepth } from '../../src/cli/commands/audit-trust-env.js'
import { ALIASED_EXECUTE_CODE_TOOL_NAMES } from '../../src/handlers/tools/core/dummy-healing/alias-catalog.js'
import { isExecuteCodeAuditToolName } from '../../src/audit/audit-codemode-scope.js'
import { hasAnyKey, remapKeys } from '../../src/codemode/normalizers/shared-utils.js'
import { resolveDefaultOrgOption } from '../../src/cli/server-options-groups.js'
import { buildBaseToolConfig } from '../../src/server/mcp-server/core-helpers.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import type { ConfigResolver } from '../../src/utils/config-resolver.js'
import type { ServerOptions } from '../../src/server/mcp-server/types.js'
import type { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'
import { z } from 'zod'
import { ValidationError } from '../../src/types/errors.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
    VisualizeInputSchema,
    VisualizeInputSchemaMcp,
    normalizeLinkRelationship,
} from '../../src/handlers/tools/relationship-schemas.js'
import { getAnalyticsTools, omitNonStrictCrossProjectKeys } from '../../src/handlers/tools/analytics.js'
import { applyReloadedBriefingScope } from '../../src/utils/config-manager-helpers.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/utils/config-manager-layers.js'
import { registerMcpProtocolRoutes } from '../../src/transports/http/server/protocol-handlers.js'
import { logger } from '../../src/utils/logger.js'

describe('Fresh Code-Quality Audit Regressions', () => {
    it('loadHealthStatus returns all-false on malformed JSON and all-true on ENOENT', () => {
        const dir = mkdtempSync(join(tmpdir(), 'mj-cq-health-'))
        try {
            const missing = loadHealthStatus(join(dir, 'does-not-exist.json'))
            expect(missing).toEqual({
                lintOk: true,
                typecheckOk: true,
                codeMapOk: true,
                unassignedOk: true,
            })

            const badFile = join(dir, 'bad.json')
            writeFileSync(badFile, '{not json', 'utf-8')
            expect(loadHealthStatus(badFile)).toEqual({
                lintOk: false,
                typecheckOk: false,
                codeMapOk: false,
                unassignedOk: false,
            })

            const arrayFile = join(dir, 'arr.json')
            writeFileSync(arrayFile, '[]', 'utf-8')
            expect(loadHealthStatus(arrayFile)).toEqual({
                lintOk: false,
                typecheckOk: false,
                codeMapOk: false,
                unassignedOk: false,
            })
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('isPlainRecord accepts cross-realm VM objects and rejects Date, Map, RegExp, and arrays', () => {
        expect(isPlainRecord({})).toBe(true)
        expect(isPlainRecord(Object.create(null))).toBe(true)
        expect(isPlainRecord(runInNewContext('({ a: 1 })'))).toBe(true)
        expect(isPlainRecord([])).toBe(false)
        expect(isPlainRecord(new Date())).toBe(false)
        expect(isPlainRecord(new Map())).toBe(false)
        expect(isPlainRecord(/abc/)).toBe(false)
        expect(isPlainRecord(null)).toBe(false)
    })

    it('parseYamlFrontmatter preserves quoted commas in flow arrays', () => {
        const parsed = parseYamlFrontmatter('---\ntags: ["a, b", "c", \'d, e\']\n---\nbody')
        expect(parsed.metadata['tags']).toEqual(['a, b', 'c', 'd, e'])
    })

    it('resolveRegistryConfigPath rejects whitespace-only MEMORY_JOURNAL_CONFIG', () => {
        expect(() =>
            resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: '   ' })
        ).toThrow(ValidationError)
    })

    it('processImportBatch rejects negative and fractional limits fail-closed', async () => {
        const stubDb = {} as IDatabaseAdapter
        await expect(
            processImportBatch([], stubDb, { limit: -1 }, undefined)
        ).rejects.toThrow(ValidationError)
        await expect(
            processImportBatch([], stubDb, { limit: 1.5 }, undefined)
        ).rejects.toThrow(ValidationError)
    })

    it('rewriteContextJsonParseCalls preserves fallback literal for context || default', () => {
        const rewritten = rewriteContextJsonParseCalls('const obj = JSON.parse(context || "{}")')
        expect(rewritten).toContain('context || "{}"')
    })

    it('rethrowScrubbedProtocolError drops data on clean message and scrubs host paths', () => {
        const withData = new ProtocolError(ProtocolErrorCode.InvalidParams, 'clean error', {
            secret: 'should-be-dropped',
        })
        try {
            rethrowScrubbedProtocolError(withData)
            expect.fail('Expected rethrowScrubbedProtocolError to throw')
        } catch (err: unknown) {
            expect(err).toBeInstanceOf(ProtocolError)
            const pe = err as ProtocolError
            expect(pe.code).toBe(ProtocolErrorCode.InvalidParams)
            expect(pe.message).toBe('clean error')
            expect(pe.data).toBeUndefined()
        }

        const withPath = new ProtocolError(
            ProtocolErrorCode.InternalError,
            'Failed reading /Users/alice/secret.db'
        )
        try {
            rethrowScrubbedProtocolError(withPath)
            expect.fail('Expected rethrowScrubbedProtocolError to throw')
        } catch (err: unknown) {
            expect(err).toBeInstanceOf(ProtocolError)
            expect((err as ProtocolError).message).toContain('<sanitized_path>')
            expect((err as ProtocolError).message).not.toContain('/Users/alice')
        }
    })

    it('readProjectRegistryPayload does not cache shallow-frozen registries with mutable entries', () => {
        const entry = { path: '/repo/a', project_number: 1 }
        const reg = Object.freeze({ alpha: entry })
        expect(readProjectRegistryPayload(reg)?.['alpha']?.project_number).toBe(1)
        entry.project_number = 2
        expect(readProjectRegistryPayload(reg)?.['alpha']?.project_number).toBe(2)
    })

    it('cleanSdkMetadataKeys preserves own __proto__ keys instead of renaming to proto__', () => {
        const payload = JSON.parse('{"__proto__":{"polluted":true},"_meta":"drop"}') as Record<string, unknown>
        cleanSdkMetadataKeys(payload)
        expect(Object.hasOwn(payload, '__proto__')).toBe(true)
        expect(Object.hasOwn(payload, 'proto__')).toBe(false)
        expect(Object.hasOwn(payload, '_meta')).toBe(false)
    })

    it('rewriteModuleImportsAndExports preserves local tools bindings while rewriting unbound tools.', () => {
        const withLocal = 'const tools = await mj.core.getRecentEntries({ limit: 1 }); return tools.entries;'
        expect(rewriteModuleImportsAndExports(withLocal)).toContain('return tools.entries;')
        const withoutLocal = 'return await tools.create_entry({ content: "hi" });'
        expect(rewriteModuleImportsAndExports(withoutLocal)).toContain('return await mj.create_entry(')
    })

    it('assertJsonMaxDepth rejects deeply nested JSON payloads before JSON.parse', () => {
        const deep = `${'['.repeat(70)}0${']'.repeat(70)}`
        expect(() => assertJsonMaxDepth(deep)).toThrow(ValidationError)
    })

    it('shares ALIASED_EXECUTE_CODE_TOOL_NAMES with audit-codemode-scope and remapKeys/hasAnyKey', () => {
        for (const alias of ALIASED_EXECUTE_CODE_TOOL_NAMES) {
            expect(isExecuteCodeAuditToolName(alias)).toBe(true)
        }
        const obj: Record<string, unknown> = { fromId: 10 }
        expect(hasAnyKey(obj, ['fromId', 'from_id'])).toBe(true)
        remapKeys(obj, ['fromId'], 'from_id')
        expect(obj).toEqual({ from_id: 10 })
        expect(hasAnyKey(obj, ['fromId'])).toBe(false)
    })

    it('validates resolveDefaultOrgOption and forwards defaultOrg through buildBaseToolConfig', () => {
        const makeResolver = (
            val: unknown,
            isCli = false,
            hasCfg = false
        ): ConfigResolver =>
            ({
                resolve: () => val,
                isCliProvided: () => isCli,
                hasConfigFileKey: () => hasCfg,
            }) as unknown as ConfigResolver
        const errors: string[] = []
        const catchConfig = <T>(fn: () => T, fallback: T): T => {
            try {
                return fn()
            } catch (e) {
                errors.push(e instanceof Error ? e.message : String(e))
                return fallback
            }
        }
        expect(resolveDefaultOrgOption(makeResolver('my-org'), catchConfig)).toBe('my-org')
        expect(resolveDefaultOrgOption(makeResolver(''), catchConfig)).toBeUndefined()
        expect(errors).toEqual([])

        expect(resolveDefaultOrgOption(makeResolver('   ', true), catchConfig)).toBeUndefined()
        expect(resolveDefaultOrgOption(makeResolver('foo/bar'), catchConfig)).toBeUndefined()
        expect(resolveDefaultOrgOption(makeResolver('-bad'), catchConfig)).toBeUndefined()
        expect(resolveDefaultOrgOption(makeResolver('a..b'), catchConfig)).toBeUndefined()
        expect(errors.length).toBe(4)

        const baseCfg = buildBaseToolConfig(
            { transport: 'stdio', dbPath: ':memory:', defaultOrg: 'my-org' } as ServerOptions,
            {} as ServerRuntime,
            [],
            null
        )
        expect(baseCfg.defaultOrg).toBe('my-org')
    })

    it('normalizeDispatchParams uses defaultOrg for exact 2-segment owner/repo slug matching', async () => {
        const tool = {
            name: 'list_github_issues',
            description: 'stub',
            group: 'github',
            inputSchema: z.object({
                repo: z.string().optional(),
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
            }),
            handler: () => Promise.resolve({ success: true }),
        } as unknown as ToolDefinition
        const sessionContext = {
            config: {
                defaultOrg: 'my-org',
                projectRegistry: {
                    'memory-journal-mcp': { path: '/home/dev/desktop/memory-journal-mcp', project_number: 5 },
                },
            },
        } as unknown as ToolContext

        const matching = await normalizeDispatchParams(
            tool,
            { repo: 'my-org/memory-journal-mcp' },
            { sessionContext, projectId: 5, workspaceId: 'memory-journal-mcp', explicitWorkspace: true }
        )
        expect('params' in matching ? matching.params['workspace_id'] : undefined).toBe('memory-journal-mcp')

        const foreign = await normalizeDispatchParams(
            tool,
            { repo: 'desktop/memory-journal-mcp' },
            { sessionContext, projectId: 5, workspaceId: 'memory-journal-mcp', explicitWorkspace: true }
        )
        expect('params' in foreign ? foreign.params['workspace_id'] : undefined).toBeUndefined()

        const threeSeg = await normalizeDispatchParams(
            tool,
            { repo: 'my-org/sub/memory-journal-mcp' },
            { sessionContext, projectId: 5, workspaceId: 'memory-journal-mcp', explicitWorkspace: true }
        )
        expect('params' in threeSeg ? threeSeg.params['workspace_id'] : undefined).toBeUndefined()
    })

    it('preserves/rejects relationship and analytics alias keys when agentHealing is false', () => {
        requestContextStorage.run({ agentHealing: false }, () => {
            const linkOut = LinkEntriesSchemaMcp.parse({ from: 1, to: 2, type: 'resolves' })
            expect(LinkEntriesSchema.safeParse(linkOut).success).toBe(false)

            const unlinkOut = UnlinkEntriesSchemaMcp.parse({ from_id: 1, to_id: 2, rel: 'resolves' })
            expect(UnlinkEntriesSchema.safeParse(unlinkOut).success).toBe(false)

            const vizOut = VisualizeInputSchemaMcp.parse({ id: 1, limit: 999 })
            expect(VisualizeInputSchema.safeParse(vizOut).success).toBe(false)

            expect(omitNonStrictCrossProjectKeys({ query: 'x', limit: 5 })).toEqual({
                query: 'x',
                limit: 5,
            })

            const analyticsTools = getAnalyticsTools({ db: {} as IDatabaseAdapter })
            const statsTool = analyticsTools.find((t) => t.name === 'get_statistics')
            expect(statsTool).toBeDefined()
            const res = statsTool?.handler({ timeframe: 'day' }, {
                db: {} as IDatabaseAdapter,
            } as unknown as ToolContext) as { success?: boolean } | undefined
            expect(res?.success).toBe(false)
        })
    })

    it('normalizeLinkRelationship matches canonical synonym and case/camelCase folding', () => {
        expect(normalizeLinkRelationship('documents')).toBe('clarifies')
        expect(normalizeLinkRelationship('buildsOn')).toBe('evolves_from')
        expect(normalizeLinkRelationship('follows-up')).toBe('evolves_from')
        expect(normalizeLinkRelationship('caused_by')).toBe('caused_by')
    })

    it('applyReloadedBriefingScope reports scopeAccepted: false on conflicting workspace/project scope', () => {
        const bc = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultWorkspaceId: 'alpha',
            defaultProjectNumber: 1,
            projectRegistry: {
                alpha: { path: '/repo/alpha', project_number: 1 },
                beta: { path: '/repo/beta', project_number: 2 },
            },
        }
        const baseline = {
            rawToolFilter: undefined,
            codemodeInternalFullAccess: undefined,
            initialCodemodeFullAccess: false,
            briefingBaseline: new Map(),
            unfilteredScope: { workspaceId: undefined, projectNumber: undefined },
            unfilteredProjectRegistry: undefined,
            registryAllowedRoots: undefined,
        }
        const res = applyReloadedBriefingScope(
            { defaultWorkspaceId: 'alpha', defaultProjectNumber: 2, projectRegistry: bc.projectRegistry },
            bc,
            baseline
        )
        expect(res.scopeAccepted).toBe(false)
        expect(res.changed).toBe(false)
    })

    it('registerMcpProtocolRoutes teardown logs rejected transport close promises', async () => {
        const errSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
        const app = express()
        const sseTransports = new Map<string, { close: () => Promise<void> }>()
        sseTransports.set('s1', {
            close: () => Promise.reject(new Error('boom-close')),
        })
        try {
            const shutdown = registerMcpProtocolRoutes(
                app,
                {
                    port: 0,
                    host: '127.0.0.1',
                    enableCors: false,
                    corsOrigins: [],
                    enableRateLimit: false,
                    stateless: true,
                    trustProxy: false,
                } as unknown as Parameters<typeof registerMcpProtocolRoutes>[1],
                () => {
                    throw new Error('not called')
                },
                new Set(),
                sseTransports as unknown as Parameters<typeof registerMcpProtocolRoutes>[4]
            )
            await shutdown()
            expect(errSpy).toHaveBeenCalledWith(
                'Error closing HTTP protocol handler/transport',
                expect.objectContaining({ module: 'HTTP', error: 'boom-close' })
            )
        } finally {
            errSpy.mockRestore()
        }
    })
})
