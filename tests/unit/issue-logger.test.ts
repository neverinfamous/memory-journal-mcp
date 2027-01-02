import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { logAgentIssue, flushAgentIssues } from '../../src/utils/issue-logger.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('logAgentIssue Environment Filtering', () => {
    const originalEnv = { ...process.env }
    const __filename = fileURLToPath(import.meta.url)
    let rootDir = path.dirname(__filename)
    while (!fs.existsSync(path.join(rootDir, 'package.json')) && rootDir !== path.parse(rootDir).root) {
        rootDir = path.dirname(rootDir)
    }
    const logFile = path.join(rootDir, 'logs', 'agent-issues.jsonl')
    const getLogSize = (): number => {
        try {
            return fs.statSync(logFile).size
        } catch {
            return 0
        }
    }

    beforeEach(() => {
        process.env = { ...originalEnv }
    })

    afterEach(() => {
        process.env = originalEnv
    })

    it('should suppress issue logging when VITEST is defined', () => {
        process.env['VITEST'] = 'true'
        delete process.env['NODE_ENV']

        const initialSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0

        logAgentIssue({
            source: 'MCP',
            action: 'test_action',
            input: {},
            error: 'Test error',
        })

        const finalSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0
        expect(finalSize).toBe(initialSize)
    })

    it('should suppress issue logging when DISABLE_ISSUE_LOGGING is set to true', () => {
        delete process.env['NODE_ENV']
        delete process.env['VITEST']
        delete process.env['VITEST_WORKER_ID']
        process.env['DISABLE_ISSUE_LOGGING'] = 'true'

        const initialSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0

        logAgentIssue({
            source: 'CLI',
            action: 'cli_action',
            input: {},
            error: 'Test CLI error',
        })

        const finalSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0
        expect(finalSize).toBe(initialSize)
    })

    it('should suppress issue logging when requestContext.useTestDb is true', async () => {
        delete process.env['NODE_ENV']
        delete process.env['VITEST']
        delete process.env['VITEST_WORKER_ID']
        delete process.env['PLAYWRIGHT_TEST']
        delete process.env['E2E_TEST']
        delete process.env['DISABLE_ISSUE_LOGGING']

        const initialSize = getLogSize()

        requestContextStorage.run({ useTestDb: true }, () => {
            logAgentIssue({
                source: 'MCP',
                action: 'create_entry',
                input: { content: '' },
                error: 'content: content cannot be empty',
            })
        })
        await flushAgentIssues()

        const finalSize = getLogSize()
        expect(finalSize).toBe(initialSize)
    })

    it('should suppress issue logging when input has use_test_db or useTestDb true', async () => {
        delete process.env['NODE_ENV']
        delete process.env['VITEST']
        delete process.env['VITEST_WORKER_ID']
        delete process.env['PLAYWRIGHT_TEST']
        delete process.env['E2E_TEST']
        delete process.env['DISABLE_ISSUE_LOGGING']

        const initialSize = getLogSize()

        logAgentIssue({
            source: 'MCP',
            action: 'team_import_external',
            input: { use_test_db: true, unknown_key_xyz: 123 },
            error: 'Unrecognized key: "unknown_key_xyz"',
        })
        logAgentIssue({
            source: 'MCP',
            action: 'team_import_external',
            input: { useTestDb: true, unknown_key_xyz: 123 },
            error: 'Unrecognized key: "unknown_key_xyz"',
        })
        await flushAgentIssues()

        const finalSize = getLogSize()
        expect(finalSize).toBe(initialSize)
    })

    it('should chmod 0o600 before writeFile on non-win32 when log mode is loose', async () => {
        delete process.env['NODE_ENV']
        delete process.env['VITEST']
        delete process.env['VITEST_WORKER_ID']
        delete process.env['PLAYWRIGHT_TEST']
        delete process.env['E2E_TEST']
        delete process.env['DISABLE_ISSUE_LOGGING']

        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })

        const callOrder: string[] = []
        const mockStat = {
            isSymbolicLink: () => false,
            isFile: () => true,
            size: 100n,
            dev: 1n,
            ino: 2n,
            mode: 0o100644n,
        }
        const mockHandle = {
            stat: vi.fn(async () => mockStat),
            chmod: vi.fn(async (mode: number) => {
                callOrder.push(`chmod:${String(mode)}`)
            }),
            writeFile: vi.fn(async () => {
                callOrder.push('writeFile')
            }),
            close: vi.fn(async () => undefined),
        }

        vi.resetModules()
        vi.doMock('node:fs/promises', async (importOriginal) => {
            const actual = await importOriginal<typeof import('node:fs/promises')>()
            return {
                ...actual,
                mkdir: vi.fn(async () => undefined),
                lstat: vi.fn(async () => mockStat),
                open: vi.fn(async () => mockHandle),
            }
        })

        try {
            const isolatedLogger = await import('../../src/utils/issue-logger.js')
            isolatedLogger.logAgentIssue({
                source: 'MCP',
                action: 'chmod_order_test',
                input: {},
                error: 'test',
            })
            await isolatedLogger.flushAgentIssues()
            expect(callOrder).toEqual(['chmod:384', 'writeFile'])
        } finally {
            vi.doUnmock('node:fs/promises')
            vi.resetModules()
            vi.restoreAllMocks()
            if (originalPlatform) {
                Object.defineProperty(process, 'platform', originalPlatform)
            }
        }
    })
})
