import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { buildNonCodeSpans, isOffsetInNonCodeSpan } from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { McpLogger } from '../../src/utils/mcp-logger.js'
import { sanitizeErrorForLogging } from '../../src/utils/security-utils.js'
import { isCrossRealmDate } from '../../src/utils/sanitize-value-helpers.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { assertSafeTableAndIndexDdl } from '../../src/database/sqlite-adapter/backup-ddl-validators.js'
import { getTeamAnalyticsTools } from '../../src/handlers/tools/team/analytics-tools.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

describe('Security Audit Pass 113 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('H1: template literals reset pendingAsyncMode across stripper, auto-return, and healer', () => {
        const code = [
            'function f() {',
            '  const async = () => {};',
            '  async`${() => {',
            '    const await = 2;',
            '    return await / 1 + globalThis.process / 2;',
            '  }}`;',
            '}',
            'f',
        ].join('\n')
        const res = validateSandboxCode(code)
        expect(res.valid).toBe(false)
        expect(res.strippedCode).toContain('process')
        expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
        const spans = buildNonCodeSpans(code)
        expect(isOffsetInNonCodeSpan(spans, code.indexOf('globalThis.process'))).toBe(false)
        expect(transformAutoReturn(code)).toContain('\nreturn f')
    })

    it('H2: nested async [computed]() headers preserve inner async scope via depth stack', () => {
        const code = `({ async [({ async [y]() { await /'/; globalThis.process // '/\n } })]() {} })`
        const res = validateSandboxCode(code)
        expect(res.valid).toBe(false)
        expect(res.strippedCode).toContain('process')
        expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
        const spans = buildNonCodeSpans(code)
        expect(isOffsetInNonCodeSpan(spans, code.indexOf('globalThis.process'))).toBe(false)
    })

    it('M1: array branch of exceedsMaxToolInputElements avoids 2^d blowup and enforces remaining budget', () => {
        // 20-level nested singleton array must not trigger 2^20 blowup
        let nested: unknown = [1]
        for (let i = 0; i < 20; i++) nested = [nested]
        expect(exceedsMaxToolInputElements(nested, 25_000)).toBe(false)

        // Sparse array with expando keys must enforce remaining budget cleanly
        const sparse = new Array<unknown>(10)
        for (let i = 0; i < 20; i++) {
            Object.defineProperty(sparse, `exp_${String(i)}`, { value: 1, enumerable: true })
        }
        expect(exceedsMaxToolInputElements(sparse, 15)).toBe(true)
    })

    it('L1, L3, L4: McpLogger slices loggerName, sanitizeErrorForLogging scrubs non-HTTP URL creds, and isCrossRealmDate rejects spoofed Date', () => {
        const mcp = new McpLogger()
        const sendMock = vi.fn()
        mcp.setServer({ sendLoggingMessage: sendMock })
        mcp.setLevel('info')
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const longLogger = 'L'.repeat(5000) + 'Authorization: Bearer secret_token_xyz'
        mcp.info(longLogger, 'msg')
        const sentLogger = String(sendMock.mock.calls[0]?.[0]?.logger ?? '')
        expect(sentLogger.length).toBeLessThanOrEqual(4096)
        expect(sentLogger).not.toContain('secret_token_xyz')

        expect(sanitizeErrorForLogging('redis://:supersecret@cache.internal:6379/0')).toBe(
            'redis://:[REDACTED]@cache.internal:6379/0'
        )
        expect(sanitizeErrorForLogging('postgres://user:pass123@db.internal:5432/app')).toBe(
            'postgres://user:[REDACTED]@db.internal:5432/app'
        )
        expect(sanitizeErrorForLogging('https://:tok@host.example/api')).toBe(
            'https://:[REDACTED]@host.example/api'
        )

        const spoofed = { [Symbol.toStringTag]: 'Date' }
        expect(isCrossRealmDate(spoofed)).toBe(false)
        expect(isCrossRealmDate(Object.create(Date.prototype))).toBe(false)
        expect(isCrossRealmDate(new Date('2026-11-26T00:00:00Z'))).toBe(true)
    })

    it('L5: result-compactor rejects oversized keys inside compaction and bounds Error own-property loops', () => {
        const hugeKey = 'k'.repeat(150 * 1024)
        const res = { success: true, result: { [hugeKey]: 1 } }
        serializeAndEnforceEgress(res, 100 * 1024)
        expect(res.success).toBe(false)
        expect(res.error).toContain('Output limit exceeded')

        const bigErr = Object.assign(new Error('boom'), { [hugeKey]: 'val' })
        const errRes = { success: true, result: bigErr }
        serializeAndEnforceEgress(errRes, 100 * 1024)
        expect(errRes.success).toBe(false)
    })

    it('L6: assertSafeTableAndIndexDdl rejects non-parenthesized expression indexes', () => {
        expect(() =>
            assertSafeTableAndIndexDdl(
                'index',
                'idx_amp',
                'CREATE INDEX idx_amp ON memory_journal(content || content)'
            )
        ).toThrow(/Disallowed SQLite index expression/)
        expect(() =>
            assertSafeTableAndIndexDdl(
                'index',
                'idx_case',
                'CREATE INDEX idx_case ON memory_journal(CASE WHEN 1 THEN content END)'
            )
        ).toThrow(/Disallowed SQLite index expression/)
        expect(() =>
            assertSafeTableAndIndexDdl(
                'index',
                'idx_ok',
                'CREATE INDEX idx_ok ON memory_journal(LOWER("workspace_id"), timestamp DESC)'
            )
        ).not.toThrow()
    })

    it('L7: team_get_statistics sanitizes authorStatsError warning egress', async () => {
        const mockTeamDb = {
            getStatistics: vi.fn().mockReturnValue({ totalEntries: 0, byType: {}, byPeriod: {} }),
            getAuthorStatistics: vi.fn().mockImplementation(() => {
                throw new Error('SQLite failed at /Users/alice/secret.db with Bearer tok123456')
            }),
        }
        const tools = getTeamAnalyticsTools({ db: {} as never, teamDb: mockTeamDb as never })
        const statsTool = tools.find((t) => t.name === 'team_get_statistics')!
        const out = (await statsTool.handler({ project_number: 1 })) as { warning?: string }
        expect(out.warning).toBeDefined()
        expect(out.warning).not.toContain('/Users/alice')
        expect(out.warning).not.toContain('tok123456')
    })

    it('L8: PRAGMA trusted_schema = OFF works cleanly on readonly SQLite DBs', () => {
        const tmpDb = path.join(os.tmpdir(), `mj-p113-${String(process.pid)}-${Date.now()}.db`)
        const rw = new Database(tmpDb)
        rw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
        rw.close()
        try {
            const ro = new Database(tmpDb, { readonly: true, fileMustExist: true })
            ro.pragma('trusted_schema = OFF')
            expect(ro.pragma('trusted_schema', { simple: true })).toBe(0)
            ro.close()
        } finally {
            fs.rmSync(tmpDb, { force: true })
        }
    })

    it('AP1-AP3: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass118 and embeds Pass 113 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass144')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass144')
        expect(text).toContain('pendingAsyncMode` on template literals')
        expect(text).toContain('assertSafeIndexDdl')
        expect(text).toContain('util.types.isDate')
        expect(text).toContain('team_get_statistics')
    })
})
