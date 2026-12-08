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

function renderPrompt(def: ReturnType<typeof getCodeQualityAuditPromptDefinition>): string {
    const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
    const result = def.handler({ target: 'example-repo' }, mockDb) as {
        messages: { content: { text: string } }[]
    }
    return result.messages[0]?.content.text ?? ''
}

describe('Portable adversarial audit prompts (Pass 146)', () => {
    it('shares AUDIT_PROMPT_REVISION 2026-12-07-audit-pass154 across all 3 prompts', () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-07-audit-pass154')
        expect(CODE_QUALITY_PROMPT_REVISION).toBe('2026-12-07-audit-pass154')
        expect(PERFORMANCE_PROMPT_REVISION).toBe('2026-12-07-audit-pass154')
        expect(SECURITY_PROMPT_REVISION).toBe('2026-12-07-audit-pass154')
    })

    it('stays compact under size ceilings and free of memory-journal-mcp-specific symbols', () => {
        const cq = renderPrompt(getCodeQualityAuditPromptDefinition())
        const perf = renderPrompt(getPerformanceAuditPromptDefinition())
        const sec = renderPrompt(getSecurityAuditPromptDefinition())

        expect(cq.length).toBeLessThanOrEqual(22_000)
        expect(perf.length).toBeLessThanOrEqual(15_000)
        expect(sec.length).toBeLessThanOrEqual(15_000)

        for (const text of [cq, perf, sec]) {
            expect(text).toContain('Prompt revision: 2026-12-07-audit-pass154')
            expect(text).toContain('Shift-Left Graduation First')
            expect(text).toContain('NEVER append repo-specific symbol names')
            for (const sym of REPO_SPECIFIC_SYMBOLS) {
                expect(text).not.toContain(sym)
            }
        }
    })

    it('preserves core detectors, SCAN_OK, COMPLEXITY_OK, and SECURITY.md checks', () => {
        const cq = renderPrompt(getCodeQualityAuditPromptDefinition())
        expect(cq).toContain('SCAN_OK')
        expect(cq).toContain('COMPLEXITY_OK')
        expect(cq).toContain('11. **Safety Gate**')

        const perf = renderPrompt(getPerformanceAuditPromptDefinition())
        expect(perf).toContain('1. **SQLite Query Plan')
        expect(perf).toContain('6. **Benchmark Suite Realism')

        const sec = renderPrompt(getSecurityAuditPromptDefinition())
        expect(sec).toContain('SECURITY.md')
        expect(sec).toContain('6. **End-to-End Backstop Verification')
    })
})
