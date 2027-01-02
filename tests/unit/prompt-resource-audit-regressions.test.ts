import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getPrompt } from '../../src/handlers/prompts/index.js'
import { optimizeJournalArgsSchema } from '../../src/handlers/prompts/optimizer-args.js'
import { registerPrompts } from '../../src/server/registration.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

describe('prompt-resource-audit regressions (2026-12-29)', () => {
    let tempDir = ''
    let db: DatabaseAdapter

    beforeAll(async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pra-reg-'))
        db = new DatabaseAdapter(path.join(tempDir, 'test.db'))
        await db.initialize()
    })

    afterAll(() => {
        try {
            db.close()
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true })
        }
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('registration-prompts wraps prompts/get errors through mapPromptReadError', async () => {
        const server = new McpServer({ name: 'test', version: '1.0.0' })
        const runtime = new ServerRuntime()
        const requestHandlers = (
            server.server as unknown as {
                _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>
            }
        )._requestHandlers

        // Seed a handler before registerPrompts wraps it
        requestHandlers.set('prompts/get', async (req: unknown) => {
            const name =
                typeof req === 'object' &&
                req !== null &&
                'params' in req &&
                typeof (req as { params?: { name?: unknown } }).params?.name === 'string'
                    ? (req as { params: { name: string } }).params.name
                    : ''
            if (name === 'boom-protocol') {
                const err = new ProtocolError(
                    ProtocolErrorCode.InvalidParams,
                    'bad path C:\\Users\\alice\\secret.txt'
                )
                err.data = { leaked: true }
                throw err
            }
            throw new Error('pre-handler crash C:\\Users\\alice\\db.sqlite')
        })

        // Prevent registerPrompt from overwriting our seeded prompts/get handler
        vi.spyOn(server, 'registerPrompt').mockImplementation(() => ({}) as never)

        registerPrompts(
            server,
            [
                { name: 'boom-protocol', description: 'test' },
                { name: 'boom-internal', description: 'test' },
            ],
            db,
            undefined,
            runtime
        )

        const wrapped = requestHandlers.get('prompts/get')
        expect(wrapped).toBeDefined()

        await expect(
            wrapped!({ method: 'prompts/get', params: { name: 'boom-protocol' } }, {})
        ).rejects.toSatisfy((err: unknown) => {
            expect(err).toBeInstanceOf(ProtocolError)
            const pe = err as ProtocolError
            expect(pe.code).toBe(ProtocolErrorCode.InvalidParams)
            expect(pe.message).not.toContain('alice')
            expect(pe.message).toContain('<sanitized_path>')
            expect(pe.data).toBeUndefined()
            return true
        })

        await expect(
            wrapped!({ method: 'prompts/get', params: { name: 'boom-internal' } }, {})
        ).rejects.toSatisfy((err: unknown) => {
            expect(err).toBeInstanceOf(ProtocolError)
            const pe = err as ProtocolError
            expect(pe.code).toBe(ProtocolErrorCode.InternalError)
            expect(pe.message).not.toContain('alice')
            return true
        })
    })

    it('optimizeJournalArgsSchema enforces project max/control-char and preprocessor length guards', () => {
        expect(optimizeJournalArgsSchema.safeParse({ project: 'a'.repeat(256) }).success).toBe(
            false
        )
        expect(optimizeJournalArgsSchema.safeParse({ project: 'foo\nbar' }).success).toBe(false)
        expect(optimizeJournalArgsSchema.safeParse({ project: 'foo\0bar' }).success).toBe(false)
        expect(optimizeJournalArgsSchema.safeParse({ autoRun: ' '.repeat(10_001) }).success).toBe(
            false
        )
        expect(optimizeJournalArgsSchema.safeParse({ mode: ' '.repeat(10_001) }).success).toBe(
            false
        )
        expect(
            optimizeJournalArgsSchema.safeParse({ targetDimension: ' '.repeat(10_001) }).success
        ).toBe(false)
        expect(optimizeJournalArgsSchema.safeParse({ project: 'alpha' }).success).toBe(true)
    })

    it('workflow prompt sanitizes non-canonical projectOwners in shared project_number errors', async () => {
        const craftedA = 'bad<owner>"\n' + 'x'.repeat(80)
        const craftedB = 'second`owner`\r\n'
        await expect(
            getPrompt(
                'session-summary',
                { project_number: '7' },
                db,
                undefined,
                undefined,
                {
                    projectRegistry: {
                        [craftedA]: { path: tempDir, project_number: 7 },
                        [craftedB]: { path: tempDir, project_number: 7 },
                    },
                }
            )
        ).rejects.toSatisfy((err: unknown) => {
            expect(err).toBeInstanceOf(Error)
            const msg = (err as Error).message
            expect(msg).toContain('shared by multiple workspaces')
            expect(msg).not.toContain('\n')
            expect(msg).not.toContain('\r')
            expect(msg).not.toContain('<owner>')
            expect(msg).not.toContain('`owner`')
            expect(msg).not.toContain('x'.repeat(80))
            return true
        })
    })

    it('cms-rem-supervisor scopes mj.git.getAuditTrust to memory-journal-mcp', async () => {
        const res = await getPrompt(
            'cms-rem-supervisor',
            {},
            db,
            undefined,
            undefined,
            {
                projectRegistry: {
                    'memory-journal-mcp': { path: tempDir, project_number: 5 },
                },
            }
        )
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain("mj.git.getAuditTrust({ workspace_id: 'memory-journal-mcp' })")
        expect(text).not.toContain('mj.git.getAuditTrust({})')
    })

    it('load-briefing omits wildcard and unregistered mixed-case default as active label', async () => {
        const wildcardRes = await getPrompt('load-briefing', {}, db, undefined, undefined, {
            defaultWorkspaceId: '*',
            projectRegistry: {
                alpha: { path: tempDir, project_number: 1 },
            },
        })
        const wildcardText = wildcardRes.messages[0]?.content.text ?? ''
        expect(wildcardText).toContain('alpha')
        expect(wildcardText).not.toMatch(/\*\*Active\*\*:.*>\*<\//)

        const defaultRes = await getPrompt('load-briefing', {}, db, undefined, undefined, {
            defaultWorkspaceId: 'DEFAULT',
            projectRegistry: {
                alpha: { path: tempDir, project_number: 1 },
            },
        })
        const defaultText = defaultRes.messages[0]?.content.text ?? ''
        expect(defaultText).toContain('alpha')
        expect(defaultText).not.toMatch(/\*\*Active\*\*:.*DEFAULT/)
    })
})
