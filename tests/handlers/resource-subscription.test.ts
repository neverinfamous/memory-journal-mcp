import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ProtocolError, ProtocolErrorCode, type McpServer } from '@modelcontextprotocol/server'
import { validateResourceSubscription } from '../../src/handlers/resources/index.js'
import { handleSubscribeRequest, handleUnsubscribeRequest } from '../../src/server/mcp-server/tool-registration/resource-read-errors.js'
import { SubscriptionManager } from '../../src/server/subscription-manager.js'
import { ResourceNotFoundError, PermissionError } from '../../src/types/errors.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { AuditLogger } from '../../src/audit/index.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import type { ServerContext, ServerOptions } from '../../src/server/mcp-server/types.js'

describe('validateResourceSubscription', () => {
    let mockRuntime: ServerRuntime

    beforeEach(() => {
        // Create a minimal mock ServerRuntime
        const mockAuditLogger = {
            logDenial: vi.fn(),
            logAccess: vi.fn(),
            logMutation: vi.fn(),
            logSystem: vi.fn()
        } as unknown as AuditLogger

        mockRuntime = {
            auditLogger: mockAuditLogger,
            maintenanceManager: {
                withActiveJob: vi.fn().mockImplementation((fn) => fn())
            }
        } as unknown as ServerRuntime
    })

    it('throws ResourceNotFoundError for completely invalid URIs', () => {
        expect(() => {
            validateResourceSubscription('memory://does-not-exist', mockRuntime)
        }).toThrow(ResourceNotFoundError)
    })

    it('passes validation for a public/read resource without auth (stdio mode)', () => {
        // stdio mode (no auth context)
        expect(() => {
            validateResourceSubscription('memory://recent', mockRuntime)
        }).not.toThrow()
    })

    it('passes validation for template resources', () => {
        expect(() => {
            validateResourceSubscription('memory://github/status/owner/repo', mockRuntime)
        }).not.toThrow()
    })

    describe('with OAuth context', () => {
        it('throws PermissionError when accessing audit resource with only read scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'user1', scopes: ['read'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://audit', mockRuntime)
                    }).toThrow(PermissionError)
                    expect(mockRuntime.auditLogger?.logDenial).toHaveBeenCalledWith(
                        'memory://audit',
                        'Insufficient scope',
                        expect.objectContaining({ scope: 'audit' })
                    )
                }
            )
        })

        it('passes validation when accessing audit resource with audit scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['audit'], claims: { sub: 'user1', scopes: ['audit'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://audit', mockRuntime)
                    }).not.toThrow()
                }
            )
        })

        it('throws PermissionError when accessing team resource with only read scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'user1', scopes: ['read'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://team/recent', mockRuntime)
                    }).toThrow(PermissionError)
                }
            )
        })

        it('passes validation when accessing team resource with team scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['team'], claims: { sub: 'user1', scopes: ['team'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://team/recent', mockRuntime)
                    }).not.toThrow()
                }
            )
        })

        it('passes validation when accessing admin resource with admin scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['admin'], claims: { sub: 'user1', scopes: ['admin'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://audit', mockRuntime)
                    }).not.toThrow()
                }
            )
        })

        it('throws PermissionError instead of ResourceNotFoundError when scopes are empty (no existence oracle)', () => {
            runWithAuthContext(
                { authenticated: true, scopes: [], claims: { sub: 'user1', scopes: [], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://does-not-exist', mockRuntime)
                    }).toThrow(PermissionError)
                }
            )
        })

        it('throws ResourceNotFoundError for unknown URIs when caller has read scope', () => {
            runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'user1', scopes: ['read'], exp: 9999999999, iat: 1234567890 } },
                () => {
                    expect(() => {
                        validateResourceSubscription('memory://does-not-exist', mockRuntime)
                    }).toThrow(ResourceNotFoundError)
                }
            )
        })
    })

    it('fails closed on sessionless HTTP resources/subscribe with InvalidRequest', () => {
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        const context = {
            runtime: mockRuntime,
            configManager,
            allowedIoRoots: [],
            teamDb: null,
        } as unknown as ServerContext
        const options = {
            transport: 'http',
            dbPath: ':memory:',
        } as ServerOptions
        const mockServer = {} as McpServer

        let caught: unknown
        try {
            handleSubscribeRequest(mockServer, context, options, 'memory://recent', {})
        } catch (err: unknown) {
            caught = err
        }
        expect(caught).toBeInstanceOf(ProtocolError)
        expect((caught as ProtocolError).code).toBe(ProtocolErrorCode.InvalidRequest)
    })

    it('rejects leading/trailing whitespace-padded URIs in validate, unsubscribe, and SubscriptionManager', async () => {
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        const context = {
            runtime: mockRuntime,
            configManager,
            allowedIoRoots: [],
            teamDb: null,
        } as unknown as ServerContext
        const options = {
            transport: 'stdio',
            dbPath: ':memory:',
        } as ServerOptions
        const sendResourceUpdated = vi.fn().mockResolvedValue(undefined)
        const mockServer = { server: { sendResourceUpdated } } as unknown as McpServer
        const manager = new SubscriptionManager()
        manager.registerServer('session-1', mockServer)

        for (const paddedUri of [' memory://recent', 'memory://recent ', '  memory://recent  ']) {
            let validateErr: unknown
            try {
                validateResourceSubscription(paddedUri, mockRuntime)
            } catch (err: unknown) {
                validateErr = err
            }
            expect(validateErr).toBeInstanceOf(ProtocolError)
            expect((validateErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams)

            let unsubErr: unknown
            try {
                handleUnsubscribeRequest(context, options, paddedUri, {})
            } catch (err: unknown) {
                unsubErr = err
            }
            expect(unsubErr).toBeInstanceOf(ProtocolError)
            expect((unsubErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams)

            expect(manager.subscribe(paddedUri, 'session-1')).toBe(false)
        }

        let fragErr: unknown
        try {
            handleUnsubscribeRequest(context, options, 'memory://briefing#frag', {})
        } catch (err: unknown) {
            fragErr = err
        }
        expect(fragErr).toBeInstanceOf(ProtocolError)
        expect((fragErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams)
        expect((fragErr as ProtocolError).message).toMatch(/fragments/i)

        await manager.notifyResourceUpdated('memory://recent')
        expect(sendResourceUpdated).not.toHaveBeenCalled()
    })
})
