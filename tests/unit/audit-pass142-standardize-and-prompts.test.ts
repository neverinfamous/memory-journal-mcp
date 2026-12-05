import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
    AUDIT_PROMPT_REVISION,
    buildStandardAuditClosing,
} from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    CODE_QUALITY_PROMPT_REVISION,
    getCodeQualityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-code-quality.js'

describe('Pass 142: standardize-prompts suite & AP1-AP2 code-quality prompt gates', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-12-05-audit-pass145 and embeds AP1-AP2 rules', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass145')
        expect(CODE_QUALITY_PROMPT_REVISION).toBe('2026-12-05-audit-pass145')

        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const def = getCodeQualityAuditPromptDefinition()
        const result = (await def.handler(
            { target: 'test-server/scripts' },
            mockDb
        )) as { messages: { content: { text: string } }[] }
        const text = result.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass145')
        // AP1: trailing \b after closing quote literal and non-idempotent rewriter checks
        expect(text).toContain('trailing `\\b` anchors placed immediately after closing quote literals')
        expect(text).toContain('non-idempotent `.replace(re, body)` script/prompt rewriters')
        // AP2: explicit non-default target directory scoping for SCAN_OK and COMPLEXITY_OK
        expect(text).toContain('non-default source directory such as `test-server/scripts`')
    })

    it('Pass 145 AP1-AP3: embeds container/flag prefix, wrapper table, and no-read-only-validation gates', async () => {
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const def = getCodeQualityAuditPromptDefinition()
        const result = (await def.handler(
            { target: 'lib-agent-exec' },
            mockDb
        )) as { messages: { content: { text: string } }[] }
        const text = result.messages[0]?.content.text ?? ''
        expect(text).toContain('path-qualified or mixed-case container/CLI targets')
        expect(text).toContain('unambiguous top-level or subcommand long-flag prefixes')
        expect(text).toContain('CLI wrapper/flag/alias/category lookup tables')
        expect(text).toContain('do NOT run read-only `lint`, `typecheck`, `test`, or `build` during audit passes')
        expect(text).not.toContain('read-only lint or typecheck when the target defines them')

        const closing = buildStandardAuditClosing('Run scans.', '## Prior')
        expect(closing).toContain('do NOT run read-only `lint`, `typecheck`, `test`, or `build` during audit passes')
    })

    it('standardize-prompts.mjs fails closed on unknown CLI flags', () => {
        let exitCode = 0
        let stderr = ''
        try {
            execFileSync(
                process.execPath,
                ['test-server/scripts/standardize-prompts.mjs', '--unknown-flag'],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
            )
        } catch (err: unknown) {
            if (typeof err === 'object' && err !== null && 'status' in err) {
                exitCode = typeof err.status === 'number' ? err.status : 1
            }
            if (typeof err === 'object' && err !== null && 'stderr' in err) {
                stderr = String(err.stderr)
            }
        }
        expect(exitCode).toBe(1)
        expect(stderr).toContain('Unknown argument(s): --unknown-flag')
    })

    it('standardize-prompts.mjs --check, check-counts.mjs, and validate-tools.mjs exit cleanly', () => {
        for (const script of [
            'test-server/scripts/standardize-prompts.mjs',
            'test-server/scripts/check-counts.mjs',
            'test-server/scripts/validate-tools.mjs',
        ]) {
            const args = script.endsWith('standardize-prompts.mjs') ? [script, '--check'] : [script]
            const out = execFileSync(process.execPath, args, { encoding: 'utf8' })
            expect(out.length).toBeGreaterThan(0)
        }
    })
})
