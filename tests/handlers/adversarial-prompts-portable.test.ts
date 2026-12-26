import { describe, it, expect, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    CODE_QUALITY_PROMPT_REVISION,
    getCodeQualityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-code-quality.js'
import {
    COMMENTS_PROMPT_REVISION,
    getCommentsAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-comments.js'
import {
    PERFORMANCE_PROMPT_REVISION,
    getPerformanceAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-performance.js'
import {
    SECURITY_PROMPT_REVISION,
    getSecurityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-security.js'
import { AUDIT_LANGUAGES } from '../../src/handlers/prompts/language-profiles/index.js'
import { getPrompt } from '../../src/handlers/prompts/index.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'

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

describe('Portable multi-language adversarial audit prompts (Pass 158)', () => {
    it('shares AUDIT_PROMPT_REVISION AUDIT_PROMPT_REVISION across all 4 prompts', () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        expect(CODE_QUALITY_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
        expect(COMMENTS_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
        expect(PERFORMANCE_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
        expect(SECURITY_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
    })

    it('stays compact under size ceilings and free of memory-journal-mcp-specific symbols across all language modes', () => {
        const cqDef = getCodeQualityAuditPromptDefinition()
        const commentsDef = getCommentsAuditPromptDefinition()
        const perfDef = getPerformanceAuditPromptDefinition()
        const secDef = getSecurityAuditPromptDefinition()

        for (const language of AUDIT_LANGUAGES) {
            const cq = renderPrompt(cqDef, { target: 'example-repo', language })
            const comments = renderPrompt(commentsDef, { target: 'example-repo', language })
            const perf = renderPrompt(perfDef, { target: 'example-repo', language })
            const sec = renderPrompt(secDef, { target: 'example-repo', language })

            expect(cq.length, `CQ length exceeded for ${language}`).toBeLessThanOrEqual(22_000)
            expect(comments.length, `Comments length exceeded for ${language}`).toBeLessThanOrEqual(
                15_000
            )
            expect(perf.length, `Perf length exceeded for ${language}`).toBeLessThanOrEqual(15_000)
            expect(sec.length, `Sec length exceeded for ${language}`).toBeLessThanOrEqual(15_000)

            for (const text of [cq, comments, perf, sec]) {
                expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
                expect(text).toContain('mj.git.recordAuditRun')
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
        expect(sec).toContain('RBAC/importer, and storage scope-pairing backstops')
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

    it('embeds AP1 RBAC/scope classification, conditional MCP gate, and <= 15,000-char portability in adversarial-plan-review across all language modes', async () => {
        const mockDb = {
            searchEntries: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
        } as never
        for (const language of AUDIT_LANGUAGES) {
            const res = await getPrompt(
                'adversarial-plan-review',
                { topic: 'new-prompt', language },
                mockDb
            )
            const text = res.messages[0]?.content.text ?? ''
            expect(text.length, `plan-review length exceeded for ${language}`).toBeLessThanOrEqual(
                15_000
            )
            expect(text).toContain(
                'verify RBAC/scope classification and audit-attribution allowlists include it'
            )
            expect(text).toContain('Conditional MCP Server Gate (MCP Targets Only)')
            expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            for (const sym of REPO_SPECIFIC_SYMBOLS) {
                expect(text).not.toContain(sym)
            }
        }
    })

    it('keeps non-language adversarial, optimizer, cms, and workflow prompts free of host-specific tokens', async () => {
        const mockDb = {
            getRecentEntries: vi.fn().mockReturnValue([]),
            searchEntries: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),
        } as never
        const promptNames = [
            'adversarial-plan-review',
            'adversarial-audit-seo',
            'adversarial-audit-skill',
            'adversarial-build-skill',
            'optimize-journal',
            'cms-rem-supervisor',
            'session-summary',
            'create-entry',
            'update-entry',
        ]
        for (const name of promptNames) {
            const promptArgs =
                name === 'adversarial-plan-review'
                    ? { topic: 'example' }
                    : name === 'cms-rem-supervisor' || name === 'optimize-journal'
                      ? {}
                      : name.startsWith('adversarial-')
                        ? { target: 'example-repo' }
                        : { target: 'example-repo', topic: 'example' }
            const res = (await getPrompt(name, promptArgs, mockDb)) as {
                messages: { content: { text: string } }[]
            }
            const text = res.messages[0]?.content.text ?? ''
            expect(text, `${name} leaked invoke_subagent`).not.toContain('invoke_subagent')
            expect(text, `${name} leaked manage_subagents`).not.toContain('manage_subagents')
            expect(text, `${name} leaked Model: 'inherit'`).not.toContain("Model: 'inherit'")
            expect(text, `${name} leaked mysql-mcp`).not.toContain('mysql-mcp')
            expect(text, `${name} leaked <appDataDir>\\brain`).not.toContain('<appDataDir>\\brain')
        }
    })

    it('keeps detector ownership, comments protocol, portability, and copilot opt-in clean (pass 192)', async () => {
        const mockDb = {
            searchEntries: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
        } as never

        const cq = renderPrompt(getCodeQualityAuditPromptDefinition())
        const comments = renderPrompt(getCommentsAuditPromptDefinition())
        const perf = renderPrompt(getPerformanceAuditPromptDefinition())
        const sec = renderPrompt(getSecurityAuditPromptDefinition())

        expect(cq).toContain('parent-owned Detector 3')
        expect(comments).not.toContain('parent-owned Detector 3')
        expect(perf).not.toContain('parent-owned Detector 3')
        expect(sec).not.toContain('Detector 3 (complexity) is parent-owned.')

        expect(comments).not.toContain('scope/authz/mutation defects')
        expect(comments).not.toContain('storage scope-pairing backstops')
        expect(perf).not.toContain('scope/authz/mutation')
        expect(perf).not.toContain('--no-file-parallelism')
        expect(perf).not.toContain('Object.isFrozen')

        const codeMapRes = await getPrompt('maintain-code-map', { mode: 'refresh' }, mockDb)
        const codeMapText = codeMapRes.messages[0]?.content.text ?? ''
        expect(codeMapText).not.toContain('AUDIT_PROMPT_REVISION')
        expect(codeMapText).toContain('`CM*`')

        const buildSkillRes = await getPrompt('adversarial-build-skill', { target: 'example-skill' }, mockDb)
        const buildSkillText = buildSkillRes.messages[0]?.content.text ?? ''
        expect(buildSkillText).toContain('continue the build')
        expect(buildSkillText).not.toContain('continue the audit')

        const onboardRes = await getPrompt('onboard-audit', { audit_kind: 'custom-audit' }, mockDb)
        const onboardText = onboardRes.messages[0]?.content.text ?? ''
        expect(onboardText).not.toContain('AUDIT_PROMPT_REVISION')
        expect(METHOD_ALIASES['git']?.['getAuditRuns']).toBe('listAuditRuns')
        expect(METHOD_ALIASES['git']?.['get_audit_runs']).toBe('listAuditRuns')

        const allNames = [
            'adversarial-plan-review',
            'adversarial-audit-code-quality',
            'adversarial-audit-comments',
            'adversarial-audit-performance',
            'adversarial-audit-security',
            'adversarial-audit-seo',
            'adversarial-audit-skill',
            'adversarial-build-skill',
        ]
        for (const name of allNames) {
            const args =
                name === 'adversarial-plan-review'
                    ? { topic: 'example-topic' }
                    : { target: 'example-repo' }
            const res = await getPrompt(name, args, mockDb)
            const text = res.messages[0]?.content.text ?? ''
            expect(text, `${name} leaked Cursor tool hint`).not.toContain(
                'In Cursor use the Task tool'
            )
            expect(text, `${name} leaked disabled copilot command`).not.toContain(
                'gh copilot -- -p'
            )
            if (name === 'adversarial-audit-seo' || name === 'adversarial-audit-skill') {
                expect(text, `${name} missing conditional recordAuditRun`).toContain(
                    'mj.git.recordAuditRun'
                )
            }
        }
    })

    it('keeps rendered Markdown bullets <= 500 chars post-interpolation across all adversarial prompts and language modes (AP1)', async () => {
        const mockDb = {
            searchEntries: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
        } as never
        const promptNames = [
            'adversarial-plan-review',
            'adversarial-audit-code-quality',
            'adversarial-audit-comments',
            'adversarial-audit-performance',
            'adversarial-audit-security',
            'adversarial-audit-skill',
        ]
        const languages = ['auto', 'polyglot', 'typescript', 'python', 'powershell', 'go', 'rust']
        const longBullets: string[] = []
        for (const name of promptNames) {
            const langModes = name === 'adversarial-audit-skill' ? ['default'] : languages
            for (const language of langModes) {
                const args =
                    name === 'adversarial-plan-review'
                        ? { topic: 'example-topic', depth: 'deep', language }
                        : name === 'adversarial-audit-skill'
                          ? { target: 'example-skill' }
                          : { target: 'example-repo', language }
                const res = await getPrompt(name, args, mockDb)
                const text = res.messages[0]?.content.text ?? ''
                let inFence = false
                for (const [idx, line] of text.split('\n').entries()) {
                    if (line.trimStart().startsWith('```')) {
                        inFence = !inFence
                        continue
                    }
                    if (inFence) continue
                    if (/^\s*(?:[-*]|\d+\.)\s+/.test(line) && line.length > 500) {
                        longBullets.push(`${name}[${language}]:${String(idx + 1)} (${String(line.length)}c)`)
                    }
                }
            }
        }
        expect(longBullets).toEqual([])
    })

    it('preserves pass 211 prompt parity: HITL ordering, *_gen.go exclusion, language-neutral gates, go.work, and # ty: ignore', async () => {
        const mockDb = {
            searchEntries: vi.fn().mockReturnValue({ entries: [], total: 0 }),
            searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
        } as never

        const buildSkillRes = await getPrompt(
            'adversarial-build-skill',
            { target: 'example-skill' },
            mockDb
        )
        const buildSkillText = buildSkillRes.messages[0]?.content.text ?? ''
        expect(buildSkillText).toContain('execute in Step 10 after Step 9 HITL approval')
        expect(buildSkillText).toContain('planned validation steps')
        expect(buildSkillText).toContain('register and run the Step 5 skill validator/linter')

        const cqRes = await getPrompt(
            'adversarial-audit-code-quality',
            { target: 'example-repo', language: 'auto' },
            mockDb
        )
        const cqText = cqRes.messages[0]?.content.text ?? ''
        expect(cqText).toContain('`*_gen.go`')
        expect(cqText).toContain('`go.mod`/`go.work` -> `go`')
        expect(cqText).toContain('unguarded HTTP response construction inside async event/callback handlers')
        expect(cqText).not.toContain('EventEmitter')

        const planRes = await getPrompt(
            'adversarial-plan-review',
            { topic: 'example-topic', depth: 'deep', language: 'auto' },
            mockDb
        )
        const planText = planRes.messages[0]?.content.text ?? ''
        expect(planText).toContain('immediate write transactions')
        expect(planText).toContain('settle-all parallel subprocess teardown')
        expect(planText).not.toContain('`.immediate()`')

        const pyCommentsRes = await getPrompt(
            'adversarial-audit-comments',
            { target: 'example-repo', language: 'python' },
            mockDb
        )
        const pyCommentsText = pyCommentsRes.messages[0]?.content.text ?? ''
        expect(pyCommentsText).toContain('`# ty: ignore`')
    })
})
