import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { registerResources, registerPrompts, type PromptDefinition } from '../../src/server/registration.js'
import { getPrompts } from '../../src/handlers/prompts/index.js'
import { createResourceReadHandler } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ConfigurationError, PermissionError } from '../../src/types/errors.js'
import { InsufficientScopeError } from '../../src/auth/errors.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getResources } from '../../src/handlers/resources/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolHandlerConfig, ToolRegistration } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { globalSubscriptionManager } from '../../src/server/subscription-manager.js'
import type { ServerContext, ServerOptions } from '../../src/server/mcp-server/types.js'

describe('Registration Helpers', () => {
    describe('registerResources', () => {
        it('should throw ConfigurationError if runtime is missing for template resource', async () => {
            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerResource = vi.fn()

            registerResources(server, [{ name: 'test', uri: 'test://{var}' }], vi.fn())

            const handler = vi.mocked(server.registerResource).mock.calls[0][3] as Function
            await expect(handler(new URL('test://abc'), { var: 'abc' })).rejects.toThrow(
                ConfigurationError
            )
        })

        it('should throw ConfigurationError if runtime is missing for static resource', async () => {
            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerResource = vi.fn()

            registerResources(server, [{ name: 'test', uri: 'test://static' }], vi.fn())

            const handler = vi.mocked(server.registerResource).mock.calls[0][3] as Function
            await expect(handler(new URL('test://static'))).rejects.toThrow(ConfigurationError)
        })

        it('translates ResourceNotFoundError into ProtocolError(-32002) in createResourceReadHandler', async () => {
            const runtime = new ServerRuntime()
            const readHandler = createResourceReadHandler(
                {
                    db: {} as unknown as IDatabaseAdapter,
                    vectorManager: undefined,
                    github: undefined,
                    teamDb: null,
                    runtime,
                    allowedIoRoots: [],
                    configManager: {
                        getConfig: () => ({
                            toolFilterConfig: {
                                enabledTools: new Set<string>(),
                                rules: [],
                            },
                            briefingConfig: {},
                        }),
                    },
                } as unknown as ServerContext,
                {} as ServerOptions
            )

            let caught: unknown
            try {
                await readHandler(new URL('memory://nonexistent-resource-path'), 'application/json')
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.ResourceNotFound)
        })

        it('sanitizes unexpected internal errors to ProtocolError(-32603) in createResourceReadHandler', async () => {
            const runtime = new ServerRuntime()
            const readHandler = createResourceReadHandler(
                {
                    db: {
                        getRecentEntries: () => {
                            throw new Error('Bearer ghp_secretToken12345 at C:\\Users\\dev\\journal.db')
                        },
                    } as unknown as IDatabaseAdapter,
                    vectorManager: undefined,
                    github: undefined,
                    teamDb: null,
                    runtime,
                    allowedIoRoots: [],
                    configManager: {
                        getConfig: () => ({
                            toolFilterConfig: {
                                enabledTools: new Set<string>(),
                                rules: [],
                            },
                            briefingConfig: {},
                        }),
                    },
                } as unknown as ServerContext,
                {} as ServerOptions
            )

            await expect(readHandler(new URL('memory://recent'), 'application/json')).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof ProtocolError &&
                    err.code === ProtocolErrorCode.InternalError &&
                    !err.message.includes('ghp_secretToken12345') &&
                    !err.message.includes('C:\\Users\\dev')
            )
        })
    })

    describe('registerPrompts', () => {
        it('should throw ConfigurationError if runtime is missing', () => {
            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerPrompt = vi.fn()

            registerPrompts(server, [{ name: 'test-prompt' }], {} as unknown as IDatabaseAdapter)

            const handler = vi.mocked(server.registerPrompt).mock.calls[0][2] as Function
            expect(() => handler({})).toThrow(ConfigurationError)
        })

        it('translates ValidationError and ResourceNotFoundError into ProtocolError(-32602)', async () => {
            const mockDb = {} as unknown as IDatabaseAdapter
            const mockRuntime = {
                auditLogger: undefined,
                maintenanceManager: {
                    withActiveJob: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()),
                },
            } as unknown as ServerRuntime

            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerPrompt = vi.fn()

            registerPrompts(
                server,
                [
                    { name: 'nonexistent-prompt' },
                    {
                        name: 'prepare-standup',
                        arguments: [{ name: 'topic', description: 'Topic', required: false }],
                    },
                    {
                        name: 'adversarial-plan-review',
                        arguments: [{ name: 'depth', description: 'Depth', required: false }],
                    },
                ],
                mockDb,
                undefined,
                mockRuntime
            )

            const unknownHandler = vi.mocked(server.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(unknownHandler({})).rejects.toSatisfy((err: unknown) => {
                return (
                    err instanceof ProtocolError &&
                    err.code === ProtocolErrorCode.InvalidParams &&
                    /not found/i.test(err.message)
                )
            })

            const oversizedHandler = vi.mocked(server.registerPrompt).mock.calls[1]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(oversizedHandler({ topic: 'x'.repeat(10_001) })).rejects.toSatisfy(
                (err: unknown) => {
                    return (
                        err instanceof ProtocolError &&
                        err.code === ProtocolErrorCode.InvalidParams &&
                        /maximum length/i.test(err.message)
                    )
                }
            )

            const zodInvalidHandler = vi.mocked(server.registerPrompt).mock.calls[2]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(zodInvalidHandler({ depth: 'invalid' })).rejects.toSatisfy(
                (err: unknown) => {
                    return (
                        err instanceof ProtocolError &&
                        err.code === ProtocolErrorCode.InvalidParams &&
                        err.message.length > 0
                    )
                }
            )
        })

        it('sanitizes unexpected internal errors to ProtocolError(-32603) and passes through PermissionError/InsufficientScopeError', async () => {
            const secretErrorDb = {
                getRecentEntries: vi.fn().mockImplementation(() => {
                    throw new Error('Bearer ghp_secretToken12345 at C:\\Users\\dev\\journal.db')
                }),
            } as unknown as IDatabaseAdapter
            const permissionErrorDb = {
                getRecentEntries: vi.fn().mockImplementation(() => {
                    throw new PermissionError('Denied by RBAC')
                }),
            } as unknown as IDatabaseAdapter
            const scopeErrorDb = {
                getRecentEntries: vi.fn().mockImplementation(() => {
                    throw new InsufficientScopeError('admin')
                }),
            } as unknown as IDatabaseAdapter
            const mockRuntime = {
                auditLogger: undefined,
                maintenanceManager: {
                    withActiveJob: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()),
                },
            } as unknown as ServerRuntime

            const server1 = new McpServer({ name: 'test', version: '1.0' })
            server1.registerPrompt = vi.fn()
            registerPrompts(server1, [{ name: 'session-summary' }], secretErrorDb, undefined, mockRuntime)
            const secretHandler = vi.mocked(server1.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(secretHandler({})).rejects.toSatisfy((err: unknown) => {
                return (
                    err instanceof ProtocolError &&
                    err.code === ProtocolErrorCode.InternalError &&
                    !err.message.includes('ghp_secretToken12345') &&
                    !err.message.includes('C:\\Users\\dev')
                )
            })

            const server2 = new McpServer({ name: 'test', version: '1.0' })
            server2.registerPrompt = vi.fn()
            registerPrompts(server2, [{ name: 'session-summary' }], permissionErrorDb, undefined, mockRuntime)
            const permHandler = vi.mocked(server2.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(permHandler({})).rejects.toThrow(PermissionError)

            const server3 = new McpServer({ name: 'test', version: '1.0' })
            server3.registerPrompt = vi.fn()
            registerPrompts(server3, [{ name: 'session-summary' }], scopeErrorDb, undefined, mockRuntime)
            const scopeHandler = vi.mocked(server3.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(scopeHandler({})).rejects.toThrow(InsufficientScopeError)

            const pathValidationDb = {
                getRecentEntries: vi.fn().mockImplementation(() => {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        'Bad path at C:\\Users\\dev\\secret\\file.ts',
                        { leakedPath: 'C:\\Users\\dev\\secret\\file.ts' }
                    )
                }),
            } as unknown as IDatabaseAdapter
            const server4 = new McpServer({ name: 'test', version: '1.0' })
            server4.registerPrompt = vi.fn()
            registerPrompts(server4, [{ name: 'session-summary' }], pathValidationDb, undefined, mockRuntime)
            const pathHandler = vi.mocked(server4.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            await expect(pathHandler({})).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof ProtocolError &&
                    err.code === ProtocolErrorCode.InvalidParams &&
                    !err.message.includes('C:\\Users\\dev') &&
                    err.message.includes('<sanitized_path>') &&
                    err.data === undefined
            )
        })

        it('omits argsSchema on zero-arg prompts, includes it on optional-arg prompts, and strips prototype keys', async () => {
            const mockDb = {
                getRecentEntries: vi.fn().mockReturnValue([]),
                getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),
            } as unknown as IDatabaseAdapter
            const mockRuntime = {
                auditLogger: undefined,
                maintenanceManager: {
                    withActiveJob: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()),
                },
            } as unknown as ServerRuntime

            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerPrompt = vi.fn()

            registerPrompts(
                server,
                [
                    { name: 'prepare-standup' },
                    {
                        name: 'session-summary',
                        arguments: [{ name: 'workspace_id', description: 'Workspace', required: false }],
                    },
                ],
                mockDb,
                undefined,
                mockRuntime
            )

            const zeroArgMeta = vi.mocked(server.registerPrompt).mock.calls[0]?.[1]
            const optArgMeta = vi.mocked(server.registerPrompt).mock.calls[1]?.[1]
            expect(zeroArgMeta?.argsSchema).toBeUndefined()
            expect(optArgMeta?.argsSchema).toBeDefined()
            expect(
                (optArgMeta?.argsSchema as z.ZodType | undefined)?.safeParse({
                    workspace_id: 'default',
                    extra_key: 'bad',
                }).success
            ).toBe(false)

            // Prototype-key injection on zero-arg prompt must not throw or pollute Object.prototype
            const zeroArgHandler = vi.mocked(server.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            const poisoned = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z"}') as unknown
            await expect(zeroArgHandler(poisoned)).resolves.toBeDefined()
        })

        it('ignores SDK v2 RequestHandlerExtra passed positionally to zero-arg prompt callbacks', async () => {
            const mockDb = {
                getRecentEntries: vi.fn().mockReturnValue([]),
                getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),
            } as unknown as IDatabaseAdapter
            const logSpy = vi.fn()
            const mockRuntime = {
                auditLogger: {
                    config: { enabled: true, auditReads: true, redact: true },
                    log: logSpy,
                },
                maintenanceManager: {
                    withActiveJob: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()),
                },
            } as unknown as ServerRuntime

            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerPrompt = vi.fn()
            registerPrompts(server, [{ name: 'prepare-standup' }], mockDb, undefined, mockRuntime)

            const zeroArgHandler = vi.mocked(server.registerPrompt).mock.calls[0]?.[2] as (
                args: unknown
            ) => Promise<unknown>
            const fakeExtra = {
                sessionId: 'leaked-session-id',
                requestId: 'leaked-request-id',
                workspace_id: 'leaked-workspace',
                project_number: '999',
            }
            const res = await zeroArgHandler(fakeExtra)
            expect(res).toBeDefined()
            expect(logSpy).toHaveBeenCalledTimes(1)
            const entry = vi.mocked(logSpy).mock.calls[0]?.[0] as Record<string, unknown>
            expect(entry['workspaceId']).not.toBe('leaked-workspace')
            expect(entry['projectNumber']).not.toBe(999)
        })

        it('rejects unknown prompt argument keys with -32602 through McpServer prompts/get', async () => {
            const mockDb = {
                getRecentEntries: vi.fn().mockReturnValue([]),
                searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
                getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),
            } as unknown as IDatabaseAdapter
            const mockRuntime = {
                auditLogger: undefined,
                maintenanceManager: {
                    withActiveJob: vi.fn().mockImplementation(async (fn: () => Promise<unknown>) => fn()),
                },
            } as unknown as ServerRuntime

            const realServer = new McpServer({ name: 'test', version: '1.0' })
            registerPrompts(
                realServer,
                getPrompts() as PromptDefinition[],
                mockDb,
                undefined,
                mockRuntime
            )
            const rawServer: unknown = realServer.server
            const handlers =
                typeof rawServer === 'object' &&
                rawServer !== null &&
                '_requestHandlers' in rawServer &&
                rawServer._requestHandlers instanceof Map
                    ? rawServer._requestHandlers
                    : undefined
            const getPromptHandler = handlers?.get('prompts/get') as
                | ((req: unknown, extra: unknown) => Promise<unknown>)
                | undefined
            expect(getPromptHandler).toBeDefined()

            const mockExtra = { mcpReq: { requestState: () => undefined } }
            await expect(
                getPromptHandler!(
                    {
                        method: 'prompts/get',
                        params: {
                            name: 'adversarial-audit-seo',
                            arguments: { language: 'typescript' },
                        },
                    },
                    mockExtra
                )
            ).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof ProtocolError && err.code === ProtocolErrorCode.InvalidParams
            )

            await expect(
                getPromptHandler!(
                    {
                        method: 'prompts/get',
                        params: {
                            name: 'onboard-audit',
                            arguments: { extra_key: 'unexpected' },
                        },
                    },
                    mockExtra
                )
            ).rejects.toSatisfy(
                (err: unknown) =>
                    err instanceof ProtocolError && err.code === ProtocolErrorCode.InvalidParams
            )
        })
    })

    describe('OAuth read scope on list handlers and resources/unsubscribe', () => {
        function getRequestHandler(
            server: McpServer,
            method: string
        ): (req: unknown, extra: unknown) => unknown {
            const rawServer: unknown = server.server
            if (typeof rawServer === 'object' && rawServer !== null && '_requestHandlers' in rawServer) {
                const handlers = rawServer._requestHandlers
                if (handlers instanceof Map) {
                    const found: unknown = handlers.get(method)
                    if (typeof found === 'function') {
                        return found as (req: unknown, extra: unknown) => unknown
                    }
                }
            }
            throw new Error(`Request handler not found: ${method}`)
        }

        function createTestServerWithHandlers(): McpServer {
            const runtime = new ServerRuntime()
            const configManager = new ConfigManager({
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            runtime.configManager = configManager
            const context = {
                db: {} as unknown as IDatabaseAdapter,
                teamDb: null,
                runtime,
                vectorManager: undefined,
                github: undefined,
                configManager,
                allowedIoRoots: [],
            } as unknown as ServerContext
            const options: ServerOptions = { transport: 'stdio', dbPath: ':memory:' }
            const sampleTool: ToolRegistration = {
                name: 'get_recent_entries',
                title: 'Recent Entries',
                description: 'Read recent entries',
                group: 'core',
                inputSchema: z.object({}),
                annotations: { readOnlyHint: true },
                handler: async () => ({ entries: [] }),
            }
            const resources = [
                {
                    name: 'briefing',
                    uri: 'memory://briefing',
                    mimeType: 'application/json',
                    handler: () => ({ data: {} }),
                },
                {
                    name: 'help-group',
                    uri: 'memory://help/{group}',
                    mimeType: 'text/markdown',
                    handler: () => ({ data: '' }),
                },
            ]
            const prompts = [
                {
                    name: 'load-briefing',
                    description: 'Load briefing',
                    arguments: [{ name: 'projects', description: 'Projects', required: false }],
                },
                {
                    name: 'team-session-summary',
                    description: 'Team session summary',
                    capabilities: { requiresTeamScope: true },
                },
                {
                    name: 'onboard-audit',
                    description: 'Onboard audit',
                    capabilities: { requiresAdminScope: true },
                },
            ]
            return createServerInstance(
                context,
                options,
                prompts,
                resources,
                [sampleTool],
                new Set([sampleTool.name]),
                {} as ToolHandlerConfig
            )
        }

        it('rejects OAuth tokens lacking read scope on tools/list, resources/list, resources/templates/list, prompts/list, and resources/unsubscribe', async () => {
            const server = createTestServerWithHandlers()
            const extra = { sessionId: 'oauth-test', mcpReq: { requestState: () => undefined } }
            const noReadAuth = {
                authenticated: true,
                scopes: [],
                claims: { sub: 'no-read-user', scopes: [] },
            }
            const readAuth = {
                authenticated: true,
                scopes: ['read'],
                claims: { sub: 'read-user', scopes: ['read'] },
            }

            const cases: { method: string; req: Record<string, unknown> }[] = [
                { method: 'tools/list', req: { method: 'tools/list', params: {} } },
                { method: 'resources/list', req: { method: 'resources/list', params: {} } },
                {
                    method: 'resources/templates/list',
                    req: { method: 'resources/templates/list', params: {} },
                },
                { method: 'prompts/list', req: { method: 'prompts/list', params: {} } },
                {
                    method: 'resources/unsubscribe',
                    req: { method: 'resources/unsubscribe', params: { uri: 'memory://recent' } },
                },
            ]

            await runWithAuthContext(noReadAuth, async () => {
                for (const c of cases) {
                    const handler = getRequestHandler(server, c.method)
                    await expect(
                        Promise.resolve().then(() => handler(c.req, extra))
                    ).rejects.toThrow(PermissionError)
                }
            })

            await runWithAuthContext(readAuth, async () => {
                for (const c of cases) {
                    const handler = getRequestHandler(server, c.method)
                    const result = await Promise.resolve().then(() => handler(c.req, extra))
                    expect(result).toBeDefined()
                }
            })
        })

        it('enforces OAuth scopes and authz-before-validation ordering on live prompts/get', async () => {
            const server = createTestServerWithHandlers()
            const extra = { sessionId: 'oauth-prompt-test', mcpReq: { requestState: () => undefined } }
            const noReadAuth = {
                authenticated: true,
                scopes: [],
                claims: { sub: 'no-read-user', scopes: [] },
            }
            const readOnlyAuth = {
                authenticated: true,
                scopes: ['read'],
                claims: { sub: 'read-user', scopes: ['read'] },
            }
            const handler = getRequestHandler(server, 'prompts/get')

            await runWithAuthContext(noReadAuth, async () => {
                await expect(
                    Promise.resolve().then(() =>
                        handler({ method: 'prompts/get', params: { name: 'load-briefing' } }, extra)
                    )
                ).rejects.toThrow(PermissionError)

                // Authz must run before strict argument validation (-32602).
                await expect(
                    Promise.resolve().then(() =>
                        handler(
                            {
                                method: 'prompts/get',
                                params: { name: 'load-briefing', arguments: { unexpected: 'x' } },
                            },
                            extra
                        )
                    )
                ).rejects.toThrow(PermissionError)
            })

            await runWithAuthContext(readOnlyAuth, async () => {
                await expect(
                    Promise.resolve().then(() =>
                        handler(
                            { method: 'prompts/get', params: { name: 'team-session-summary' } },
                            extra
                        )
                    )
                ).rejects.toThrow(PermissionError)

                await expect(
                    Promise.resolve().then(() =>
                        handler(
                            { method: 'prompts/get', params: { name: 'onboard-audit' } },
                            extra
                        )
                    )
                ).rejects.toThrow(PermissionError)
            })
        })

        it('rejects oversized URIs on resources/unsubscribe with ProtocolError(-32602)', async () => {
            const server = createTestServerWithHandlers()
            const handler = getRequestHandler(server, 'resources/unsubscribe')
            const oversizedUri = `memory://recent?q=${'a'.repeat(8192)}`
            let caught: unknown
            try {
                await handler(
                    { method: 'resources/unsubscribe', params: { uri: oversizedUri } },
                    { sessionId: 'stdio' }
                )
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.InvalidParams)
        })

        it('rejects sessionless resources/unsubscribe on HTTP/network transports with InvalidRequest', async () => {
            const runtime = new ServerRuntime()
            runtime.networkTransport = true
            const configManager = new ConfigManager({
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            runtime.configManager = configManager
            const context = {
                db: {} as unknown as IDatabaseAdapter,
                teamDb: null,
                runtime,
                vectorManager: undefined,
                github: undefined,
                configManager,
                allowedIoRoots: [],
            } as unknown as ServerContext
            const server = createServerInstance(
                context,
                { transport: 'http', dbPath: ':memory:' },
                [],
                [],
                [],
                new Set(),
                {} as ToolHandlerConfig
            )
            const handler = getRequestHandler(server, 'resources/unsubscribe')
            let caught: unknown
            try {
                await handler(
                    { method: 'resources/unsubscribe', params: { uri: 'memory://recent' } },
                    {}
                )
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.InvalidRequest)
        })

        it('records resource error telemetry for unknown URIs without double-counting matched template errors', async () => {
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                const runtime = new ServerRuntime()
                const configManager = new ConfigManager({
                    rawToolFilter: undefined,
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                })
                runtime.configManager = configManager
                const context = {
                    db,
                    teamDb: null,
                    runtime,
                    vectorManager: undefined,
                    github: undefined,
                    configManager,
                    allowedIoRoots: [],
                } as unknown as ServerContext
                const options: ServerOptions = { transport: 'stdio', dbPath: ':memory:' }
                const resourceDefs = getResources().map((r) => {
                    const def = r as {
                        uri: string
                        name: string
                        title?: string
                        description?: string
                        mimeType?: string
                    }
                    return {
                        uri: def.uri,
                        name: def.name,
                        ...(def.title !== undefined ? { title: def.title } : {}),
                        ...(def.description !== undefined ? { description: def.description } : {}),
                        ...(def.mimeType !== undefined ? { mimeType: def.mimeType } : {}),
                    }
                })
                const server = createServerInstance(
                    context,
                    options,
                    [],
                    resourceDefs,
                    [],
                    new Set<string>(),
                    {} as ToolHandlerConfig
                )
                const handler = getRequestHandler(server, 'resources/read')
                const extra = { sessionId: 'stdio', mcpReq: { requestState: () => undefined } }

                await expect(
                    handler(
                        { method: 'resources/read', params: { uri: 'memory://nonexistent?foo=1' } },
                        extra
                    )
                ).rejects.toThrow(/Resource not found/i)

                await expect(
                    handler(
                        { method: 'resources/read', params: { uri: 'memory://help/nonexistentgroup' } },
                        extra
                    )
                ).rejects.toThrow(/not found/i)

                const recentResult = await handler(
                    { method: 'resources/read', params: { uri: 'memory://recent' } },
                    extra
                )
                expect(recentResult).toBeDefined()

                const templatesResult = (await handler(
                    { method: 'resources/read', params: { uri: 'memory://help/templates' } },
                    extra
                )) as { contents: { uri: string; mimeType: string; text: string }[] }
                expect(templatesResult.contents[0]?.mimeType).toBe('text/markdown')
                expect(templatesResult.contents[0]?.text).toContain('# Content Templates')

                const summary = runtime.metrics.getSummary()
                expect(summary.totalResourceReads).toBe(4)
                expect(summary.resourceBreakdown['memory://nonexistent']).toEqual(
                    expect.objectContaining({ readCount: 1, errorCount: 1 })
                )
                expect(summary.resourceBreakdown['memory://help/nonexistentgroup']).toEqual(
                    expect.objectContaining({ readCount: 1, errorCount: 1 })
                )
                expect(summary.resourceBreakdown['memory://recent']).toEqual(
                    expect.objectContaining({ readCount: 1, errorCount: 0 })
                )
                expect(summary.resourceBreakdown['memory://help/templates']).toEqual(
                    expect.objectContaining({ readCount: 1, errorCount: 0 })
                )
            } finally {
                db.close()
            }
        })

        it('does not call registerServer when subscribe rejects due to quota', async () => {
            const server = createTestServerWithHandlers()
            const handler = getRequestHandler(server, 'resources/subscribe')
            const subscribeSpy = vi
                .spyOn(globalSubscriptionManager, 'subscribe')
                .mockReturnValue(false)
            const registerSpy = vi.spyOn(globalSubscriptionManager, 'registerServer')
            try {
                await expect(
                    handler(
                        { method: 'resources/subscribe', params: { uri: 'memory://recent' } },
                        { sessionId: 'quota-test-sess' }
                    )
                ).rejects.toThrow('Resource subscription limit reached')
                expect(registerSpy).not.toHaveBeenCalled()
            } finally {
                subscribeSpy.mockRestore()
                registerSpy.mockRestore()
            }
        })

        it('emits ttlMs: 0 in cacheHint when cacheScope is none even if ttlMs is omitted or positive', () => {
            const server = new McpServer({ name: 'test', version: '1.0' })
            server.registerResource = vi.fn()
            registerResources(
                server,
                [
                    {
                        name: 'no-cache-test',
                        uri: 'memory://no-cache-test',
                        annotations: { cacheScope: 'none' },
                    },
                    {
                        name: 'no-cache-override-test',
                        uri: 'memory://no-cache-override-test',
                        annotations: { cacheScope: 'none', ttlMs: 60_000 },
                    },
                ],
                vi.fn()
            )
            const meta1 = vi.mocked(server.registerResource).mock.calls[0]?.[2] as
                | { cacheHint?: { ttlMs?: number; cacheScope?: string } }
                | undefined
            const meta2 = vi.mocked(server.registerResource).mock.calls[1]?.[2] as
                | { cacheHint?: { ttlMs?: number; cacheScope?: string } }
                | undefined
            expect(meta1?.cacheHint).toEqual({ ttlMs: 0, cacheScope: 'private' })
            expect(meta2?.cacheHint).toEqual({ ttlMs: 0, cacheScope: 'private' })
        })
    })
})
