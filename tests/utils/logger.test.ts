/**
 * Logger Tests
 *
 * Tests the stderr Logger class: level filtering, formatting, sanitization.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { McpServer } from '@modelcontextprotocol/server'
import { createMcpSdkLogger, logger } from '../../src/utils/logger.js'

describe('Logger', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        logger.setLevel('info')
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        errorSpy.mockRestore()
        // Reset to default level
        logger.setLevel('info')
    })

    afterAll(() => {
        logger.setLevel('error')
    })

    // ========================================================================
    // Level filtering
    // ========================================================================

    describe('level filtering', () => {
        it('should log messages at or below the configured level', () => {
            logger.setLevel('info')
            logger.info('info message')
            logger.error('error message')

            expect(errorSpy).toHaveBeenCalledTimes(2)
        })

        it('should suppress messages above the configured level', () => {
            logger.setLevel('error')
            logger.debug('debug message')
            logger.info('info message')
            logger.notice('notice message')
            logger.warning('warning message')

            expect(errorSpy).not.toHaveBeenCalled()
        })

        it('should allow debug messages at debug level', () => {
            logger.setLevel('debug')
            logger.debug('debug message')

            expect(errorSpy).toHaveBeenCalledTimes(1)
        })

        it('should log critical messages at any level', () => {
            logger.setLevel('critical')
            logger.critical('critical failure')

            expect(errorSpy).toHaveBeenCalledTimes(1)
        })
    })

    // ========================================================================
    // Formatting
    // ========================================================================

    describe('formatting', () => {
        it('should include timestamp, level, and message', () => {
            logger.info('test message')
            const output = errorSpy.mock.calls[0]?.[0] as string

            // [timestamp] [LEVEL   ] message
            expect(output).toMatch(/^\[.+\] \[INFO\s+\]/)
            expect(output).toContain('test message')
        })

        it('should include module when provided', () => {
            logger.info('test', { module: 'TestModule' })
            const output = errorSpy.mock.calls[0]?.[0] as string

            expect(output).toContain('[TestModule]')
        })

        it('should include operation when provided', () => {
            logger.info('test', { operation: 'doSomething' })
            const output = errorSpy.mock.calls[0]?.[0] as string

            expect(output).toContain('[doSomething]')
        })

        it('should include extra context fields as JSON', () => {
            logger.info('test', { module: 'M', entityId: 42 })
            const output = errorSpy.mock.calls[0]?.[0] as string

            expect(output).toContain('"entityId":42')
        })

        it('should omit extras JSON when no extra fields', () => {
            logger.info('plain message')
            const output = errorSpy.mock.calls[0]?.[0] as string

            // Should not contain JSON braces (from extras)
            expect(output).not.toContain('{')
        })
    })

    // ========================================================================
    // Sanitization
    // ========================================================================

    describe('sanitization', () => {
        it('should sanitize error field containing tokens', () => {
            const token = 'ghp_' + 'X'.repeat(36)
            logger.error('Request failed', {
                module: 'GitHub',
                error: `Token ${token} expired`,
            })
            const output = errorSpy.mock.calls[0]?.[0] as string

            expect(output).not.toContain(token)
            expect(output).toContain('[REDACTED]')
        })

        it('should not sanitize non-string error fields', () => {
            logger.error('Error occurred', {
                module: 'DB',
                error: 500,
            })
            const output = errorSpy.mock.calls[0]?.[0] as string

            expect(output).toContain('"error":500')
        })
    })

    // ========================================================================
    // setLevel
    // ========================================================================

    describe('setLevel', () => {
        it('should change the minimum log level', () => {
            logger.setLevel('critical')
            logger.error('should not appear')
            expect(errorSpy).not.toHaveBeenCalled()

            logger.setLevel('error')
            logger.error('should appear')
            expect(errorSpy).toHaveBeenCalledTimes(1)
        })
    })

    // ========================================================================
    // Convenience methods
    // ========================================================================

    describe('convenience methods', () => {
        it('should log via debug()', () => {
            logger.setLevel('debug')
            logger.debug('debug msg')
            const output = errorSpy.mock.calls[0]?.[0] as string
            expect(output).toContain('DEBUG')
        })

        it('should log via notice()', () => {
            logger.notice('notice msg')
            const output = errorSpy.mock.calls[0]?.[0] as string
            expect(output).toContain('NOTICE')
        })

        it('should log via warning()', () => {
            logger.warning('warning msg')
            const output = errorSpy.mock.calls[0]?.[0] as string
            expect(output).toContain('WARNING')
        })

        it('should log via critical()', () => {
            logger.setLevel('critical')
            logger.critical('critical msg')
            const output = errorSpy.mock.calls[0]?.[0] as string
            expect(output).toContain('CRITICAL')
        })
    })
})

describe('createMcpSdkLogger', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>
    let warnSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        logger.setLevel('info')
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
        errorSpy.mockRestore()
        warnSpy.mockRestore()
        logger.setLevel('info')
    })

    afterAll(() => {
        logger.setLevel('error')
    })

    it('routes warn() through structured stderr logger with module tag and never calls console.warn', () => {
        const sdkLogger = createMcpSdkLogger('McpHttpHandler')
        sdkLogger.warn?.('Session expired')

        expect(warnSpy).not.toHaveBeenCalled()
        expect(errorSpy).toHaveBeenCalledTimes(1)
        const output = errorSpy.mock.calls[0]?.[0] as string
        expect(output).toContain('[WARNING ]')
        expect(output).toContain('[McpHttpHandler]')
        expect(output).toContain('Session expired')
    })

    it('respects logger.setLevel() for debug() calls', () => {
        const sdkLogger = createMcpSdkLogger()
        sdkLogger.debug?.('suppressed debug')
        expect(errorSpy).not.toHaveBeenCalled()

        logger.setLevel('debug')
        sdkLogger.debug?.('visible debug')
        expect(errorSpy).toHaveBeenCalledTimes(1)
        const output = errorSpy.mock.calls[0]?.[0] as string
        expect(output).toContain('[DEBUG   ]')
        expect(output).toContain('[McpSdk]')
        expect(output).toContain('visible debug')
    })

    it('formats variadic args, Error instances, plain objects, empty calls, and redacts secrets/newlines', () => {
        const sdkLogger = createMcpSdkLogger('McpSdk')

        sdkLogger.warn?.()
        expect(errorSpy).not.toHaveBeenCalled()

        sdkLogger.warn?.('line1\nline2', { token: 'super-secret-token', count: 2 })
        const firstOutput = errorSpy.mock.calls[0]?.[0] as string
        expect(firstOutput).toContain('line1line2')
        expect(firstOutput).not.toContain('super-secret-token')
        expect(firstOutput).toContain('[REDACTED]')
        expect(firstOutput).toContain('"count":2')

        sdkLogger.warn?.(new Error('boom'), { code: 'E_FAIL' })
        const errorOutput = errorSpy.mock.calls[1]?.[0] as string
        expect(errorOutput).toContain('Error: boom')
        expect(errorOutput).toContain('"code":"E_FAIL"')

        sdkLogger.warn?.({ detail: 'object-first' })
        const objOutput = errorSpy.mock.calls[2]?.[0] as string
        expect(objOutput).toContain('SDK diagnostic')
        expect(objOutput).toContain('"detail":"object-first"')
    })

    it('routes McpServer SDK warnings through createMcpSdkLogger instead of console.warn', () => {
        const server = new McpServer(
            { name: 'test-sdk-logger', version: '1.0.0' },
            { logger: createMcpSdkLogger('McpSdk') }
        )

        server.registerTool('invalid tool name', { description: 'triggers SDK name warning' }, () => ({
            content: [{ type: 'text', text: 'ok' }],
        }))

        expect(warnSpy).not.toHaveBeenCalled()
        expect(errorSpy).toHaveBeenCalled()
        const combined = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
        expect(combined).toContain('[McpSdk]')
        expect(combined).toContain('[WARNING ]')
    })
})
