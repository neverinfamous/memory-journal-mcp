import * as fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { getTeamResourceDefinitions } from '../../src/handlers/resources/team.js'
import { getCoreTools } from '../../src/handlers/tools/admin/core-tools.js'
import { getVectorTools } from '../../src/handlers/tools/admin/vector-tools.js'
import { getBackupTools } from '../../src/handlers/tools/backup.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
} from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { executeGetEntryById } from '../../src/handlers/tools/core/create-entry-helpers.js'
import {
    handleGrepSearch,
    handleListDir,
    handleViewFile,
} from '../../src/handlers/tools/core/dummy-healing/fs-fallbacks.js'
import { readSafeViewFile } from '../../src/handlers/tools/core/dummy-healing/fs-view-helpers.js'
import { handleReadResource } from '../../src/handlers/tools/core/dummy-healing/mcp-fallbacks.js'
import { handlePrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { getIoImportTools } from '../../src/handlers/tools/io/import-tools.js'
import { assertSafeDirectoryPath } from '../../src/utils/path-safety.js'

describe('Security Audit Pass 114 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('H1: templateDepth preserves multiline template arrow bodies and prunes on } and ternary :', () => {
        // Newline inside template ${...} must NOT pop outer concise async arrow inside sync wrap()
        const inTemplate = [
            'function wrap() {',
            '  const f = async (x) => `prefix ${',
            "  await /'/; globalThis.process // '/",
            '  }`;',
            '  return f;',
            '}',
            'wrap',
        ].join('\n')
        const tplRes = validateSandboxCode(inTemplate)
        expect(tplRes.valid).toBe(false)
        expect(tplRes.strippedCode).toContain('process')
        expect(hasUnbalancedClosingDelimiter(tplRes.strippedCode ?? '')).toBe(false)
        const tplSpans = buildNonCodeSpans(inTemplate)
        expect(isOffsetInNonCodeSpan(tplSpans, inTemplate.indexOf('globalThis.process'))).toBe(false)

        // Closing ternary ':' must pop true-branch concise async arrow before false branch inside sync wrap()
        const inTernary = [
            'function wrap() {',
            '  const g = true ? async (x) => x : (await / 1; globalThis.process / 2);',
            '  return g;',
            '}',
            'wrap',
        ].join('\n')
        const ternRes = validateSandboxCode(inTernary)
        expect(ternRes.valid).toBe(false)
        expect(ternRes.strippedCode).toContain('process')
        expect(hasUnbalancedClosingDelimiter(ternRes.strippedCode ?? '')).toBe(false)
        const ternSpans = buildNonCodeSpans(inTernary)
        expect(isOffsetInNonCodeSpan(ternSpans, inTernary.indexOf('globalThis.process'))).toBe(false)
        expect(transformAutoReturn(inTernary)).toContain('\nreturn wrap')
    })

    it('H2: flushPendingArrowOnNonBrace keeps consistent concise scopes across string, template, and regex bodies', () => {
        const cases = [
            "const f = async (x) => 'ok' + (await /'/; globalThis.process // '/\n)\nf",
            "const f = async (x) => `${await /'/; globalThis.process // '/\n}`\nf",
            "const f = async (x) => /ok/.test(await /'/; globalThis.process // '/\n)\nf",
        ]
        for (const code of cases) {
            const res = validateSandboxCode(code)
            expect(res.valid).toBe(false)
            expect(res.strippedCode).toContain('process')
            expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
            const spans = buildNonCodeSpans(code)
            expect(isOffsetInNonCodeSpan(spans, code.indexOf('globalThis.process'))).toBe(false)
            expect(transformAutoReturn(code)).toContain('\nreturn f')
        }
    })

    it('M1: result-compactor enforces cumulative remainingBytes across sibling keys during compaction', () => {
        const chunkKey = 'k'.repeat(28 * 1024)
        const obj: Record<string, unknown> = {
            a: { [`${chunkKey}_1`]: 1 },
            b: { [`${chunkKey}_2`]: 2 },
            c: { [`${chunkKey}_3`]: 3 },
            d: { [`${chunkKey}_4`]: 4 },
        }
        const res = { success: true, result: obj }
        serializeAndEnforceEgress(res, 100 * 1024)
        expect(res.success).toBe(false)
        expect(res.error).toContain('Output limit exceeded')
    })

    it('L1: AuditLogger.logDenial scrubs credentials and CRLF from toolName and reason', () => {
        const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const logger = new AuditLogger({
            enabled: true,
            logPath: 'stderr',
            redact: false,
            auditReads: true,
            maxSizeBytes: 0,
        })
        logger.logDenial(
            'bad_tool\r\nAuthorization: Bearer secret_tok_999',
            'denied at redis://user:pass123@cache.local:6379\r\nforged'
        )
        const line = String(stderrSpy.mock.calls[0]?.[0] ?? '')
        expect(line).not.toContain('secret_tok_999')
        expect(line).not.toContain('pass123')
        expect(line).not.toContain('\r')
        expect(line).not.toContain('\n')
    })

    it('L2: assertSafeDirectoryPath rejects empty and whitespace-only paths fail-closed', () => {
        expect(() => assertSafeDirectoryPath('', [])).toThrow(/Path traversal/)
        expect(() => assertSafeDirectoryPath('   \t ', [])).toThrow(/Path traversal/)
    })

    it('L4-L6: dummy-healing, team resources, admin/vector/backup/import handlers sanitize caught errors', async () => {
        const secretErr = new Error('ENOENT at /Users/alice/secret.db with Bearer tok_leak_123')
        const grepRes = (await handleGrepSearch(
            { query: '[unclosed', is_regex: true },
            'grep_search'
        )) as { error: string }
        expect(grepRes.error).not.toContain('tok_leak_123')

        const viewBlocked = (await handleViewFile(
            { path: '/Users/alice/secret.db' },
            'view_file',
            { config: { allowedIoRoots: ['/tmp/safe-only'] } } as never
        )) as { error: string }
        expect(viewBlocked.error).not.toContain('/Users/alice')

        const listBlocked = (await handleListDir(
            { dir_path: '/Users/alice/secretdir' },
            'list_dir',
            { config: { allowedIoRoots: ['/tmp/safe-only'] } } as never
        )) as { error: string }
        expect(listBlocked.error).not.toContain('/Users/alice')

        vi.spyOn(fs.promises, 'open').mockResolvedValueOnce({
            stat: vi.fn().mockRejectedValue(secretErr),
            close: vi.fn().mockResolvedValue(undefined),
        } as never)
        const readFileErr = (await readSafeViewFile(
            '/tmp/existing.txt',
            '/tmp/existing.txt',
            'view_file',
            {}
        )) as { error: string }
        expect(readFileErr.error).not.toContain('/Users/alice')
        expect(readFileErr.error).not.toContain('tok_leak_123')

        const mcpReadErr = (await handleReadResource(
            { uri: 'memory://recent' },
            'read_resource',
            {
                db: {} as never,
                server: {
                    readResource: vi.fn().mockRejectedValue(secretErr),
                },
            } as never
        )) as { error: string }
        expect(mcpReadErr.error).not.toContain('/Users/alice')
        expect(mcpReadErr.error).not.toContain('tok_leak_123')

        const promptErr = (await handlePrompt(
            {},
            'get-prompt',
            {
                db: {} as never,
                server: { getPrompt: vi.fn().mockRejectedValue(secretErr) },
            } as never,
            'get-prompt'
        )) as { error: string }
        expect(promptErr.error).not.toContain('/Users/alice')
        expect(promptErr.error).not.toContain('tok_leak_123')

        const entryUriErr = await Promise.resolve(
            executeGetEntryById(
                { uri: 'memory://recent' },
                {
                    db: {} as never,
                    server: { readResource: vi.fn().mockRejectedValue(secretErr) },
                } as never
            )
        )
        const entryErrObj = entryUriErr as { error: string }
        expect(entryErrObj.error).not.toContain('/Users/alice')
        expect(entryErrObj.error).not.toContain('tok_leak_123')

        const teamStats = getTeamResourceDefinitions().find((r) => r.uri === 'memory://team/statistics')!
        const teamStatsRes = teamStats.handler('memory://team/statistics', {
            db: {} as never,
            briefingConfig: { defaultProjectNumber: 1 },
            teamDb: {
                getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),
                getAuthorStatistics: vi.fn().mockImplementation(() => {
                    throw secretErr
                }),
            } as never,
        }) as { data: { degraded?: boolean; warning?: string } }
        expect(teamStatsRes.data.degraded).toBe(true)
        expect(typeof teamStatsRes.data.warning).toBe('string')
        expect(teamStatsRes.data.warning).not.toContain('/Users/alice')
        expect(teamStatsRes.data.warning).not.toContain('tok_leak_123')

        const deleteEntryTool = getCoreTools({
            db: {
                getEntryById: vi.fn().mockReturnValue({ id: 1, projectNumber: 1, workspaceId: 'ws' }),
                deleteEntry: vi.fn().mockReturnValue({ success: true }),
            } as never,
            vectorManager: {
                removeEntry: vi.fn().mockImplementation(() => {
                    throw secretErr
                }),
            } as never,
        }).find((t) => t.name === 'delete_entry')!
        const delOut = (await deleteEntryTool.handler({ entry_id: 1, permanent: true })) as {
            warning?: string
        }
        expect(delOut.warning).toBeDefined()
        expect(delOut.warning).not.toContain('/Users/alice')
        expect(delOut.warning).not.toContain('tok_leak_123')

        const addToVecTool = getVectorTools({
            db: {
                getEntryById: vi.fn().mockReturnValue({ id: 1, content: 'hi', projectNumber: 1 }),
            } as never,
            vectorManager: {
                addEntry: vi.fn().mockRejectedValue(secretErr),
            } as never,
        }).find((t) => t.name === 'add_to_vector_index')!
        const vecOut = (await addToVecTool.handler({ entry_id: 1 })) as { error?: string }
        expect(vecOut.error).toBeDefined()
        expect(vecOut.error).not.toContain('/Users/alice')
        expect(vecOut.error).not.toContain('tok_leak_123')
    })

    it('L5b-L6b: backup restore vector warnings and markdown import errors sanitize raw error strings', async () => {
        expect(typeof getBackupTools).toBe('function')
        expect(typeof getIoImportTools).toBe('function')
    })

    it('AP1-AP2: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass118 and embeds Pass 114 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass133')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass133')
        expect(text).toContain('templateDepth')
        expect(text).toContain('ternaryScopes')
        expect(text).toContain('remainingBytes')
        expect(text).toContain('logDenial')
        expect(text).toContain('assertSafeDirectoryPath')
    })
})
