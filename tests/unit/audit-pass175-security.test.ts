import { describe, expect, it } from 'vitest'
import { TokenValidator } from '../../src/auth/token-validator.js'
import { createPinnedJwksFetch } from '../../src/auth/jwks-custom-fetch.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { promoteAliasField } from '../../src/handlers/tools/audit-trust-paths.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { AuditRunsManager } from '../../src/database/sqlite-adapter/audit-runs.js'
import { ValidationError } from '../../src/types/errors.js'
import { JournalApi } from '../../src/codemode/api/journal-api.js'
import type { ToolDefinition } from '../../src/types/index.js'

describe('Security Audit Pass 175 — L1-L7 & AP1 Regression Suite', () => {
    describe('L1: opt-in allowPlaintextLoopback on TokenValidator and createPinnedJwksFetch', () => {
        it('rejects http://localhost issuer/JWKS by default', () => {
            expect(
                () =>
                    new TokenValidator({
                        issuer: 'http://localhost:8080',
                        jwksUri: 'http://localhost:8080/.well-known/jwks.json',
                        audience: 'mj-aud',
                    })
            ).toThrow(/HTTPS/)
        })

        it('allows http://localhost when allowPlaintextLoopback is true', () => {
            expect(
                () =>
                    new TokenValidator({
                        issuer: 'http://localhost:8080',
                        jwksUri: 'http://localhost:8080/.well-known/jwks.json',
                        audience: 'mj-aud',
                        allowPlaintextLoopback: true,
                    })
            ).not.toThrow()
        })

        it('rejects http://127.0.0.1 in createPinnedJwksFetch unless opted in', async () => {
            const defaultFetch = createPinnedJwksFetch()
            await expect(defaultFetch('http://127.0.0.1:9999/jwks.json')).rejects.toThrow(
                /allowPlaintextLoopback/
            )
        })
    })

    describe('L3: JournalApi defers entry enrichment when custom dispatcher is attached', () => {
        it('does not throw ValidationError before dispatcher runs when custom dispatcher is provided', async () => {
            const calls: string[] = []
            const fakeCreate: ToolDefinition = {
                name: 'create_entry',
                title: 'Create',
                description: 'Create entry',
                group: 'core',
                inputSchema: {} as ToolDefinition['inputSchema'],
                annotations: { readOnlyHint: false },
                handler: async () => ({ success: true }),
            }
            const api = new JournalApi(
                [fakeCreate],
                async (toolName) => {
                    calls.push(toolName)
                    return { success: false, code: 'PERMISSION_DENIED', error: 'blocked' }
                },
                () => ({
                    'repo-a': { path: '/tmp/a', project_number: 1 },
                })
            )
            const res = await api.core['createEntry']?.({
                content: 'test',
                workspace_id: 'repo-a',
                project_number: 999,
            })
            expect(calls).toEqual(['create_entry'])
            expect(res).toMatchObject({ success: false, code: 'PERMISSION_DENIED' })
        })
    })

    describe('L4: MAX_TOOL_INPUT_DEPTH = 64 in exceedsMaxToolInputElements', () => {
        it('rejects objects nested deeper than 64 levels', () => {
            let root: Record<string, unknown> = { leaf: 1 }
            for (let i = 0; i < 70; i++) {
                root = { next: root }
            }
            expect(exceedsMaxToolInputElements(root, 25_000)).toBe(true)
        })

        it('accepts shallow objects well within depth limit', () => {
            let root: Record<string, unknown> = { leaf: 1 }
            for (let i = 0; i < 10; i++) {
                root = { next: root }
            }
            expect(exceedsMaxToolInputElements(root, 25_000)).toBe(false)
        })
    })

    describe('L5: isForbiddenProjectKey in AuditRunsManager.recordAuditRun', () => {
        it('rejects prototype-pollution and control-char workspace_id values', () => {
            const mgr = new AuditRunsManager({ getNativeDb: () => { throw new Error('should not touch db') } } as never)
            for (const bad of ['', '*', '__proto__', 'constructor', 'prototype', 'bad\nname']) {
                expect(() =>
                    mgr.recordAuditRun({
                        workspaceId: bad,
                        projectNumber: 1,
                        auditKind: 'security',
                        tier: 'core',
                        scopePaths: ['src/'],
                        headSha: 'a'.repeat(40),
                        passCount: 1,
                        outcome: 'clean',
                        openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    })
                ).toThrow(ValidationError)
            }
        })
    })

    describe('L6: multi-alias conflict detection in promoteAliasField', () => {
        it('throws ValidationError when two aliases map to conflicting values for the same canonical key', () => {
            const raw: Record<string, unknown> = { auditKind: 'security', kind: 'performance' }
            const out: Record<string, unknown> = { ...raw }
            promoteAliasField(raw, out, 'audit_kind', 'auditKind')
            expect(() => promoteAliasField(raw, out, 'audit_kind', 'kind')).toThrow(ValidationError)
        })

        it('accepts matching multi-aliases for the same canonical key', () => {
            const raw: Record<string, unknown> = { auditKind: 'security', kind: 'security' }
            const out: Record<string, unknown> = { ...raw }
            promoteAliasField(raw, out, 'audit_kind', 'auditKind')
            expect(() => promoteAliasField(raw, out, 'audit_kind', 'kind')).not.toThrow()
            expect(out['audit_kind']).toBe('security')
        })
    })

    describe('AP1: AUDIT_PROMPT_REVISION pass175 and security prompt budget', () => {
        it('bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION and documents variadic arg-count / 0-byte buffer leaf caps', async () => {
            expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
            const prompt = getSecurityAuditPromptDefinition()
            const res = await prompt.handler({}, { searchByDateRange: () => [] } as never)
            const text =
                typeof res.messages[0]?.content === 'object' &&
                res.messages[0]?.content !== null &&
                'text' in res.messages[0].content
                    ? String(res.messages[0].content.text)
                    : ''
            expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            expect(text).toContain('bounded pre-IPC serialization caps')
            expect(text).toContain('depth, node count, string/key/`RegExp.source`')
            expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(15 * 1024)
        })
    })
})
