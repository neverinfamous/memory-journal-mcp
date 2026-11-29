import { describe, it, expect, vi } from 'vitest'
import { registerResources, registerPrompts } from '../../src/server/registration.js'
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ConfigurationError } from '../../src/types/errors.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ServerRuntime } from '../../src/utils/maintenance-lock.js'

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
                    { name: 'prepare-standup' },
                    { name: 'adversarial-plan-review' },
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
    })
})
