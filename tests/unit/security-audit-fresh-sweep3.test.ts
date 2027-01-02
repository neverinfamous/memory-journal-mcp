/**
 * Regression tests for the full fresh adversarial security audit sweep (8 Moderate, 9 Low).
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { ValidationError } from '../../src/types/errors.js'
import { stripAnsiAndControlChars } from '../../src/utils/sanitize-value-helpers.js'
import { isPrivateOrLoopbackAddress } from '../../src/utils/network-safety.js'
import { sanitizeValidationToken } from '../../src/codemode/normalizers/shared-utils.js'
import { TokenMissingError } from '../../src/auth/errors.js'
import { OAuthResourceServer } from '../../src/auth/oauth-resource-server.js'
import { buildExplicitAttributionArgs } from '../../src/handlers/prompts/workflow-helpers.js'
import { getLoadBriefingPromptDefinitions } from '../../src/handlers/prompts/load-briefing.js'
import { applyArgInterceptions } from '../../src/handlers/tools/arg-interceptions.js'
import { resolveImportedFileContext } from '../../src/markdown/importer-scope.js'
import { runWithFenceNonce } from '../../src/server/resource-query-registration.js'

// eslint-disable-next-line no-control-regex -- verify control characters are stripped in regression tests
const C0_C1_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/
// eslint-disable-next-line no-control-regex -- verify control and line separator characters are stripped
const C0_C1_AND_LINE_SEP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/

function createTempDbPath(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-sec-sweep3-'))
    return { dir, dbPath: path.join(dir, 'test.db') }
}

describe('security audit fresh sweep 3 regressions', () => {
    it('audit-runs rejects empty/traversal scopePaths and invalid tier/outcome with ValidationError', async () => {
        const { dir, dbPath } = createTempDbPath()
        const adapter = new DatabaseAdapter(dbPath)
        try {
            await adapter.initialize()
            expect(() =>
                adapter.recordAuditRun({
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    auditKind: 'security',
                    tier: 'core',
                    scopePaths: ['../escape'],
                    headSha: 'abcdef1',
                    passCount: 1,
                    outcome: 'passed',
                })
            ).toThrow(ValidationError)

            expect(() =>
                adapter.recordAuditRun({
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    auditKind: 'security',
                    tier: 'core',
                    scopePaths: [],
                    headSha: 'abcdef1',
                    passCount: 1,
                    outcome: 'passed',
                })
            ).toThrow(ValidationError)

            expect(() =>
                adapter.recordAuditRun({
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    auditKind: 'security',
                    tier: 'invalid' as never,
                    scopePaths: ['src'],
                    headSha: 'abcdef1',
                    passCount: 1,
                    outcome: 'passed',
                })
            ).toThrow(ValidationError)

            expect(() =>
                adapter.recordAuditRun({
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    auditKind: 'security',
                    tier: 'core',
                    scopePaths: ['src'],
                    headSha: 'abcdef1',
                    passCount: 1,
                    outcome: 'bogus' as never,
                })
            ).toThrow(ValidationError)
        } finally {
            adapter.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('consolidateAuthors rejects wildcard and forbidden workspaceId keys', async () => {
        const { dir, dbPath } = createTempDbPath()
        const adapter = new DatabaseAdapter(dbPath)
        try {
            await adapter.initialize()
            expect(() => adapter.consolidateAuthors('alice', '*')).toThrow(ValidationError)
            expect(() => adapter.consolidateAuthors('alice', '__proto__')).toThrow(ValidationError)
        } finally {
            adapter.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('workflow-helpers fences non-canonical workspace_id in buildExplicitAttributionArgs', async () => {
        await runWithFenceNonce(async () => {
            const out = buildExplicitAttributionArgs('ws<inject>evil', undefined, 5)
            expect(out).not.toContain('<inject>')
            expect(out).toContain('untrusted_remote_content_')
        })
    })

    it('load-briefing fences non-canonical active workspace labels', async () => {
        const prompt = getLoadBriefingPromptDefinitions()[0]
        expect(prompt).toBeDefined()
        await runWithFenceNonce(async () => {
            const res = prompt!.handler(
                {},
                {} as never,
                undefined,
                undefined,
                {
                    projectRegistry: {
                        'safe-repo': { path: '/repo', project_number: 1 },
                        'evil<tag>repo': { path: '/evil', project_number: 2 },
                    },
                    defaultWorkspaceId: 'evil<tag>repo',
                }
            )
            const text = res.messages.map((m) => m.content.text).join('\n')
            expect(text).toContain('**Active**:')
            expect(text).toContain('untrusted_remote_content_')
            expect(text).not.toContain('**Active**: evil<tag>repo')
        })
    })

    it('arg-interceptions preserves null prototype when stripping use_test_db with own __proto__', () => {
        const payload = JSON.parse('{"use_test_db":true,"__proto__":{"polluted":true}}') as Record<
            string,
            unknown
        >
        const res = applyArgInterceptions('create_entry', [payload])
        if ('error' in res) {
            expect(res.error['success']).toBe(false)
            return
        }
        const first = res.args[0] as Record<string, unknown>
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
        expect(Object.getPrototypeOf(first)).not.toBe(
            payload['__proto__']
        )
    })

    it('stripAnsiAndControlChars handles repeated unclosed C1 bytes in linear time', () => {
        const start = performance.now()
        const oscInput = '\x9d'.repeat(20_000)
        const strInput = '\x90'.repeat(20_000)
        const oscOut = stripAnsiAndControlChars(oscInput)
        const strOut = stripAnsiAndControlChars(strInput)
        const elapsed = performance.now() - start
        expect(oscOut).toBe('')
        expect(strOut).toBe('')
        expect(elapsed).toBeLessThan(200)
    })

    it('auth WWW-Authenticate header helpers strip C0/C1 control characters', () => {
        const err = new TokenMissingError('realm\x00\x1b\x9d"test')
        expect(err.wwwAuthenticate).not.toMatch(C0_C1_CONTROL_RE)

        const rs = new OAuthResourceServer({
            resource: 'https://example.com/\x00\x1b\x9d',
            authorizationServers: ['https://auth.example.com'],
            scopesSupported: ['read'],
        })
        const header = rs.getWWWAuthenticateHeader('invalid\x07', 'desc\x9b\r\n')
        expect(header).not.toMatch(C0_C1_CONTROL_RE)
    })

    it('network-safety blocks RFC 3849 and RFC 9637 IPv6 documentation ranges', () => {
        expect(isPrivateOrLoopbackAddress('2001:db8::1')).toBe(true)
        expect(isPrivateOrLoopbackAddress('3fff::1')).toBe(true)
        expect(isPrivateOrLoopbackAddress('3fff:0fff::1')).toBe(true)
    })

    it('sanitizeValidationToken strips control chars/line separators and truncates to 64 chars', () => {
        const dirty = `abc\x1b\x9d\r\n\u2028\u2029def${'x'.repeat(100)}`
        const clean = sanitizeValidationToken(dirty)
        expect(clean.length).toBe(64)
        expect(clean.startsWith('abcdef')).toBe(true)
        expect(clean).not.toMatch(C0_C1_AND_LINE_SEP_RE)
    })

    it('importer-scope does not serve stale cached owner for unfrozen mutable registries', () => {
        const mutableRegistry: Record<string, { path: string; project_number: number }> = {
            'ws-one': { path: '/one', project_number: 10 },
        }
        const first = resolveImportedFileContext(
            {
                content: 'hi',
                metadata: { workspace_id: 'ws-one', project_number: 10 },
            } as never,
            { config: { projectRegistry: mutableRegistry } }
        )
        expect(first.effectiveWsId).toBe('ws-one')
        expect(first.effectiveProjNum).toBe(10)

        // Mutate the unfrozen registry in place so project 10 moves to ws-two
        mutableRegistry['ws-two'] = { path: '/two', project_number: 10 }
        delete mutableRegistry['ws-one']

        const second = resolveImportedFileContext(
            {
                content: 'hi',
                metadata: { workspace_id: 'ws-two', project_number: 10 },
            } as never,
            { config: { projectRegistry: mutableRegistry } }
        )
        expect(second.effectiveWsId).toBe('ws-two')
        expect(second.effectiveProjNum).toBe(10)

        expect(() =>
            resolveImportedFileContext(
                {
                    content: 'hi',
                    metadata: { workspace_id: 'ws-one', project_number: 10 },
                } as never,
                { config: { projectRegistry: mutableRegistry } }
            )
        ).toThrow(ValidationError)
    })
})
