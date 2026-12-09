import { describe, it, expect, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    CODE_QUALITY_PROMPT_REVISION,
    getCodeQualityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-code-quality.js'
import {
    PERFORMANCE_PROMPT_REVISION,
    getPerformanceAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-performance.js'
import {
    SECURITY_PROMPT_REVISION,
    getSecurityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-security.js'
import { AUDIT_LANGUAGES } from '../../src/handlers/prompts/language-profiles/index.js'

const REPO_SPECIFIC_SYMBOLS = [
    'FROZEN_SANDBOX_PROCESS_OBJECT',
    'createAppendInterceptor',
    'resolveMoveUpdateScope',
    'extractMetadataContextAliases',
    'normalizeAutoRouteArg',
    'wrapTeamAutoRoute',
    'collapseTeamMirrors',
    'progressiveSearchVectorResults',
    'buildActiveSandboxStatusResponse',
    'domain-tool-interceptions.ts',
    'sql-prepared-recovery.ts',
    'json-entry-recovery.ts',
    'pairStoredScope',
    'ws_entries',
    'fts_hits',
    'idx_memory_journal_recent',
    'tryQueueBatchImportUpdate',
    'security-stripper.ts',
    'backup-ddl-validators.ts',
    'issue-logger.ts',
    'TOOL_GROUP_SCOPES',
    'ALWAYS_ENABLED_TOOLS',
    'memory://graph/{+repo}',
]

function renderPrompt(
    def: ReturnType<typeof getCodeQualityAuditPromptDefinition>,
    args: Record<string, string> = { target: 'example-repo' }
): string {
    const mockDb = {
        searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
    } as never
    const result = def.handler(args, mockDb) as {
        messages: { content: { text: string } }[]
    }
    return result.messages[0]?.content.text ?? ''
}

describe('Portable multi-language adversarial audit prompts (Pass 156)', () => {
    it('shares AUDIT_PROMPT_REVISION 2026-12-09-audit-pass157 across all 3 prompts', () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-09-audit-pass157')
        expect(CODE_QUALITY_PROMPT_REVISION).toBe('2026-12-09-audit-pass157')
        expect(PERFORMANCE_PROMPT_REVISION).toBe('2026-12-09-audit-pass157')
        expect(SECURITY_PROMPT_REVISION).toBe('2026-12-09-audit-pass157')
    })

    it('stays compact under size ceilings and free of memory-journal-mcp-specific symbols across all language modes', () => {
        const cqDef = getCodeQualityAuditPromptDefinition()
        const perfDef = getPerformanceAuditPromptDefinition()
        const secDef = getSecurityAuditPromptDefinition()

        for (const language of AUDIT_LANGUAGES) {
            const cq = renderPrompt(cqDef, { target: 'example-repo', language })
            const perf = renderPrompt(perfDef, { target: 'example-repo', language })
            const sec = renderPrompt(secDef, { target: 'example-repo', language })

            expect(cq.length, `CQ length exceeded for ${language}`).toBeLessThanOrEqual(22_000)
            expect(perf.length, `Perf length exceeded for ${language}`).toBeLessThanOrEqual(15_000)
            expect(sec.length, `Sec length exceeded for ${language}`).toBeLessThanOrEqual(15_000)

            for (const text of [cq, perf, sec]) {
                expect(text).toContain('Prompt revision: 2026-12-09-audit-pass157')
                expect(text).toContain('Shift-Left Graduation First')
                expect(text).toContain('NEVER append repo-specific symbol names')
                expect(text).not.toContain('invoke_subagent')
                for (const sym of REPO_SPECIFIC_SYMBOLS) {
                    expect(text).not.toContain(sym)
                }
            }
        }
    })

    it('preserves core detectors, polyglot SCAN_OK, COMPLEXITY_OK, and SECURITY.md checks', () => {
        const cq = renderPrompt(getCodeQualityAuditPromptDefinition())
        expect(cq).toContain('SCAN_OK')
        expect(cq).toContain('COMPLEXITY_OK')
        expect(cq).toContain('11. **Safety Gate**')
        expect(cq).toContain('py|ps1|psm1|psd1|go|rs')
        expect(cq).toContain('memory://help/audit/{lang}')

        const perf = renderPrompt(getPerformanceAuditPromptDefinition())
        expect(perf).toContain('1. **SQLite Query Plan')
        expect(perf).toContain('6. **Benchmark Suite Realism')
        expect(perf).toContain('SCAN_OK')
        expect(perf).toContain('COMPLEXITY_OK')

        const sec = renderPrompt(getSecurityAuditPromptDefinition())
        expect(sec).toContain('SECURITY.md')
        expect(sec).toContain('6. **End-to-End Backstop Verification')
        expect(sec).toContain('ANSI/CSI scanners')
        expect(sec).toContain('string-vs-object schema depth parity')
    })

    it('normalizes language aliases, infers language from file targets, and rejects unknown languages fail-closed', () => {
        const cqDef = getCodeQualityAuditPromptDefinition()
        const secDef = getSecurityAuditPromptDefinition()

        expect(renderPrompt(cqDef, { target: 'cmd/api/main.go' })).toContain(
            'Active Language Overlay — Go'
        )
        expect(renderPrompt(secDef, { target: 'crates/core/src/lib.rs' })).toContain(
            'Active Language Overlay — Rust'
        )
        expect(renderPrompt(cqDef, { target: 'scripts/deploy.ps1' })).toContain(
            'Active Language Overlay — PowerShell'
        )
        expect(renderPrompt(cqDef, { target: 'src/worker.py' })).toContain(
            'Active Language Overlay — Python'
        )
        expect(renderPrompt(cqDef, { target: 'repo', language: 'golang' })).toContain(
            'Active Language Overlay — Go'
        )
        expect(renderPrompt(cqDef, { target: 'repo', language: 'pwsh' })).toContain(
            'Active Language Overlay — PowerShell'
        )
        expect(renderPrompt(cqDef, { target: 'repo', language: 'rs' })).toContain(
            'Active Language Overlay — Rust'
        )

        expect(() => renderPrompt(cqDef, { target: 'repo', language: 'cobol' })).toThrow()
    })
})
