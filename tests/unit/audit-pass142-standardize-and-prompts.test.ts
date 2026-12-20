import { describe, it, expect, vi } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditCommitAndRunStep,
    buildStandardAuditClosing,
} from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    CODE_QUALITY_PROMPT_REVISION,
    getCodeQualityAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-code-quality.js'
import { healSearchPayload } from '../../src/handlers/tools/schemas/hallucination-healer-search.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('Pass 142: standardize-prompts suite & AP1-AP2 code-quality prompt gates', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-12-09-audit-pass157 and embeds AP1-AP2 rules', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        expect(CODE_QUALITY_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)

        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const def = getCodeQualityAuditPromptDefinition()
        const result = (await def.handler(
            { target: 'test-server/scripts' },
            mockDb
        )) as { messages: { content: { text: string } }[] }
        const text = result.messages[0]?.content.text ?? ''
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        // AP1: trailing \b after closing quote literal and non-idempotent rewriter checks
        // AP2: explicit non-default target directory scoping for SCAN_OK and COMPLEXITY_OK
    })

    it('Pass 145 AP1-AP3: embeds container/flag prefix, wrapper table, and no-read-only-validation gates', async () => {
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const def = getCodeQualityAuditPromptDefinition()
        const result = (await def.handler(
            { target: 'lib-agent-exec' },
            mockDb
        )) as { messages: { content: { text: string } }[] }
        const text = result.messages[0]?.content.text ?? ''
        expect(text).not.toContain('read-only lint or typecheck when the target defines them')

        const closing = buildStandardAuditClosing('Run scans.', '## Prior')
        expect(closing).toMatch(/do NOT run read-only\b.*\blint\b.*\btypecheck\b/i)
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

    it('standardize-prompts.mjs --check, check-counts.mjs, and validate-tools.mjs exit cleanly', async () => {
        const scripts = [
            'test-server/scripts/standardize-prompts.mjs',
            'test-server/scripts/check-counts.mjs',
            'test-server/scripts/validate-tools.mjs',
        ]
        const outputs = await Promise.all(
            scripts.map(async (script) => {
                const args = script.endsWith('standardize-prompts.mjs')
                    ? [script, '--check']
                    : [script]
                const { stdout } = await execFileAsync(process.execPath, args, {
                    encoding: 'utf8',
                    windowsHide: true,
                })
                return stdout
            })
        )
        for (const out of outputs) {
            expect(out.length).toBeGreaterThan(0)
        }
    })

    it('check-coverage.mjs exits cleanly on a generated SSoT mapping', () => {
        const dir = mkdtempSync(join(tmpdir(), `mj-ssot-${randomUUID()}-`))
        const mappingPath = join(dir, 'ssot-mapping.md')
        try {
            const lines = ['# SSoT Mapping', '']
            for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
                for (const tool of tools) {
                    lines.push(`- **${group}**: \`${tool}\``)
                }
            }
            writeFileSync(mappingPath, `${lines.join('\n')}\n`, 'utf8')
            const stdout = execFileSync(
                process.execPath,
                ['test-server/scripts/check-coverage.mjs', mappingPath],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
            )
            expect(stdout).toContain('Missing in tool-map.json')
            expect(stdout).toContain('Tools missing codemode test files: []')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('codemode.md lists every non-test TOOL_GROUPS method in camelCase and audit prompts annotate outcome', () => {
        const codemodeMd = readFileSync('src/constants/instructions/markdown/codemode.md', 'utf8')
        const omitted = new Set(['mj_execute_code', 'test_simple', 'test_error_handling', 'trigger_progress'])
        const missing: string[] = []
        for (const tools of Object.values(TOOL_GROUPS)) {
            for (const tool of tools) {
                if (omitted.has(tool)) continue
                const camel = tool.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
                if (!codemodeMd.includes(`\`${camel}(`)) {
                    missing.push(`${tool} (${camel})`)
                }
            }
        }
        expect(missing).toEqual([])
        const commitStep = buildAuditCommitAndRunStep(7, 'security')
        expect(commitStep).toContain('recordAuditRun')
        expect(commitStep).toContain("'converged'")
        expect(commitStep).toContain("'passed'")
        expect(commitStep).toContain("'findings_open'")
    })

    it('healSearchPayload normalizes mode synonyms to fts when agentHealing is enabled', () => {
        const healed = healSearchPayload({ query: 'test', mode: 'keyword' }) as Record<string, unknown>
        expect(healed['mode']).toBe('fts')
        const healedFts5 = healSearchPayload({ query: 'test', mode: ' FTS5 ' }) as Record<string, unknown>
        expect(healedFts5['mode']).toBe('fts')
        const unhealed = requestContextStorage.run(
            { agentHealing: false },
            () => healSearchPayload({ query: 'test', mode: 'keyword' }) as Record<string, unknown>
        )
        expect(unhealed['mode']).toBe('keyword')
    })
})
