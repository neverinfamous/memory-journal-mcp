import * as vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { shareBatchEntriesWithTeam } from '../../src/handlers/tools/admin/batch-create-helpers.js'
import { safeDeleteVectors } from '../../src/handlers/tools/admin/batch-vector-helpers.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
} from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { linkRequestedRelationships } from '../../src/handlers/tools/relationship-linking.js'
import { cleanupDeletedVectors } from '../../src/handlers/tools/team/admin-tools/batch-delete-helpers.js'

function assertDetectedBypassVector(code: string): void {
    expect(() => new vm.Script(`"use strict";\n(async () => {\n${code}\n})()`)).not.toThrow()
    const transformed = transformAutoReturn(code)
    const res = validateSandboxCode(code)
    expect(res.valid).toBe(false)
    expect(res.strippedCode).toContain('eval')
    expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
    const transRes = validateSandboxCode(transformed)
    expect(transRes.valid).toBe(false)
    expect(transRes.strippedCode).toContain('eval')
    const spans = buildNonCodeSpans(code)
    expect(isOffsetInNonCodeSpan(spans, code.indexOf('eval('))).toBe(false)
}

describe('Security Audit Pass 116 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('H1: control-flow keyword method names in objects/classes do not leak outer async scope', () => {
        for (const kw of ['if', 'for', 'while', 'with', 'catch', 'switch']) {
            assertDetectedBypassVector(`({ ${kw}() { let await = 10\n return await / eval(1) / 1 } })`)
        }
        assertDetectedBypassVector('class C { if() { let await = 10\n return await / eval(1) / 1 } }')
        assertDetectedBypassVector("if (true) { await /'/; eval(1) // '\n}")
        assertDetectedBypassVector("for (const x of [1]) { await /'/; eval(1) // '\n}")
    })

    it('H2: nested switch inside outer case expression preserves outer case :label pruning', () => {
        const poc = [
            'function f() { let await = 10',
            '  switch (0) { case async () => (() => { switch (1) { case 2: break } })(): await / eval(1) / 1 } }',
            'f',
        ].join('\n')
        assertDetectedBypassVector(poc)
    })

    it('H3: nextTokenContinuesExpression treats Annex B --> line comments across continuations cleanly', () => {
        const poc = [
            'function g() { let await = 10',
            '  const h = async () => { const f = () => 1',
            '--> c',
            '  + await / eval(1) / 1 } }',
            'g',
        ].join('\n')
        assertDetectedBypassVector(poc)
    })

    it('M1-M4: batch delete, batch create share/vector, team batch delete, and relationship linking scrub errors', async () => {
        const secretErr = new Error('SQLITE_CANTOPEN at /Users/alice/secret.db Bearer tok_secret_999')

        const batchVecWarnings = safeDeleteVectors(
            { deleteVectors: vi.fn().mockImplementation(() => { throw secretErr }) } as never,
            [1, 2]
        )
        expect(batchVecWarnings[0]).not.toContain('/Users/alice')
        expect(batchVecWarnings[0]).not.toContain('tok_secret_999')

        const perEntryWarnings = safeDeleteVectors(
            {} as never,
            [1],
            { removeEntry: vi.fn().mockImplementation(() => { throw secretErr }) } as never
        )
        expect(perEntryWarnings[0]).not.toContain('/Users/alice')
        expect(perEntryWarnings[0]).not.toContain('tok_secret_999')

        const shareFail = await shareBatchEntriesWithTeam(
            {
                db: {} as never,
                teamDb: {
                    createEntry: vi.fn().mockImplementation(() => { throw secretErr }),
                } as never,
            },
            [{ input: { content: 'c', entryType: 'note', workspaceId: 'ws', projectNumber: 1 }, shareWithTeam: true }],
            [0]
        )
        expect(shareFail.warnings[0]).not.toContain('/Users/alice')
        expect(shareFail.warnings[0]).not.toContain('tok_secret_999')

        const shareVecFail = await shareBatchEntriesWithTeam(
            {
                db: {} as never,
                teamDb: {
                    createEntry: vi.fn().mockReturnValue({ id: 10 }),
                    flushSave: vi.fn(),
                } as never,
                teamVectorManager: {
                    addEntry: vi.fn().mockRejectedValue(secretErr),
                } as never,
            },
            [{ input: { content: 'c', entryType: 'note', workspaceId: 'ws', projectNumber: 1 }, shareWithTeam: true }],
            [0]
        )
        expect(shareVecFail.warnings[0]).not.toContain('/Users/alice')
        expect(shareVecFail.warnings[0]).not.toContain('tok_secret_999')

        const teamBatchVecWarnings = await cleanupDeletedVectors(
            { db: {} as never },
            { deleteVectors: vi.fn().mockImplementation(() => { throw secretErr }) } as never,
            [1]
        )
        expect(teamBatchVecWarnings[0]).not.toContain('/Users/alice')
        expect(teamBatchVecWarnings[0]).not.toContain('tok_secret_999')

        const teamPerVecWarnings = await cleanupDeletedVectors(
            { db: {} as never },
            { deleteVector: vi.fn().mockImplementation(() => { throw secretErr }) } as never,
            [1]
        )
        expect(teamPerVecWarnings[0]).not.toContain('/Users/alice')
        expect(teamPerVecWarnings[0]).not.toContain('tok_secret_999')

        const linkWarnings = linkRequestedRelationships(
            {
                getEntryById: vi.fn().mockReturnValue({ projectNumber: 1 }),
                linkEntries: vi.fn().mockImplementation(() => { throw secretErr }),
            },
            1,
            [{ targetId: 2, relationType: 'relates_to' }],
            'ws',
            1
        )
        expect(linkWarnings[0]).not.toContain('/Users/alice')
        expect(linkWarnings[0]).not.toContain('tok_secret_999')
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass118 and embeds Pass 116 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass135')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass135')
        expect(text).toContain('handleOpenParenPunctuation')
        expect(text).toContain('caseStack')
        expect(text).toContain('lineOnlyWs = true')
        expect(text).toContain('relationship-linking')
    })
})
