import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { enforceAccessBoundary } from '../../src/auth/validation.js'
import { PermissionError } from '../../src/types/errors.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'

describe('enforceAccessBoundary', () => {
    let originalEnv: NodeJS.ProcessEnv

    beforeEach(() => {
        originalEnv = process.env
        process.env = { ...originalEnv }
        vi.clearAllMocks()
    })

    afterEach(() => {
        process.env = originalEnv
    })

    it('should throw if target is team and no auth or TEAM_AUTHOR is present even when USERNAME/USER exist', () => {
        delete process.env['TEAM_AUTHOR']
        process.env['USERNAME'] = 'ambient-win-user'
        process.env['USER'] = 'ambient-posix-user'
        process.env['CODEMODE_INTERNAL_FULL_ACCESS'] = 'false'

        expect(() => enforceAccessBoundary('memory://team/test', 'resource')).toThrow(
            PermissionError
        )
        expect(() => enforceAccessBoundary('memory://team/test', 'resource')).toThrow(
            /missing TEAM_AUTHOR or active OAuth session/
        )
    })

    it('should not allow CODEMODE_INTERNAL_FULL_ACCESS env var to bypass unauthenticated team access', () => {
        delete process.env['TEAM_AUTHOR']
        delete process.env['USERNAME']
        delete process.env['USER']
        process.env['CODEMODE_INTERNAL_FULL_ACCESS'] = 'true'

        expect(() => enforceAccessBoundary('memory://team/test', 'resource')).toThrow(
            PermissionError
        )
    })

    it('should require audit or admin scope for memory://audit resource', () => {
        const mockAuditLogger = {
            logDenial: vi.fn(),
        }

        runWithAuthContext(
            {
                authenticated: true,
                claims: { sub: 'test', scopes: ['read'], exp: 0, iat: 0, iss: '', aud: '' },
                scopes: ['read'],
            },
            () => {
                expect(() =>
                    enforceAccessBoundary('memory://audit', 'resource', undefined, mockAuditLogger as any)
                ).toThrow(PermissionError)
            }
        )
        expect(mockAuditLogger.logDenial).toHaveBeenCalledWith(
            'memory://audit',
            'Insufficient scope',
            expect.objectContaining({ scope: 'audit', category: 'audit' })
        )
    })

    it('should allow if audit or admin scope is present for memory://audit', () => {
        runWithAuthContext(
            {
                authenticated: true,
                claims: { sub: 'test', scopes: ['audit'], exp: 0, iat: 0, iss: '', aud: '' },
                scopes: ['audit'],
            },
            () => {
                expect(() => enforceAccessBoundary('memory://audit', 'resource')).not.toThrow()
            }
        )

        runWithAuthContext(
            {
                authenticated: true,
                claims: { sub: 'test', scopes: ['admin'], exp: 0, iat: 0, iss: '', aud: '' },
                scopes: ['admin'],
            },
            () => {
                expect(() => enforceAccessBoundary('memory://audit', 'resource')).not.toThrow()
            }
        )
    })

    it('should log denial with team category when team scope is missing', () => {
        process.env['TEAM_AUTHOR'] = 'test-author'

        const mockAuditLogger = {
            logDenial: vi.fn(),
        }

        runWithAuthContext(
            {
                authenticated: true,
                claims: { sub: 'test', scopes: ['read'], exp: 0, iat: 0, iss: '', aud: '' },
                scopes: ['read'],
            },
            () => {
                expect(() =>
                    enforceAccessBoundary(
                        'team_create_entry',
                        'tool',
                        { requiresTeamScope: true },
                        mockAuditLogger as any
                    )
                ).toThrow(PermissionError)
            }
        )
        expect(mockAuditLogger.logDenial).toHaveBeenCalledWith(
            'team_create_entry',
            'Insufficient scope',
            expect.objectContaining({ category: 'team' })
        )
    })
})
