import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import {
    cleanupPrivateTempDir,
    createPrivateTempFile,
} from '../../src/vendor/commit/commit-security.js'
import { resolveInProcessEntryModule } from '../../src/vendor/commit/commit-journal-bridge.js'
import { cliSchema } from '../../src/vendor/commit/commit-cli-schema.js'

describe('Pass 97 Commit Pipeline Hardening & Portable Prompts (SEC-L1, SEC-L2, PERF-L1, AP1–AP2)', () => {
    it('enforces single-segment temp filenames, pre-split --tags/--relate bounds, and deduplicated in-process entry resolution', () => {
        for (const badName of ['', '.', '..', '../escape.md', 'sub/file.md', 'CON.md', 'a:b.md']) {
            expect(() => createPrivateTempFile('journal-', badName, 'test')).toThrow()
        }
        const ok = createPrivateTempFile('journal-', 'abcdef123456.md', 'ok')
        try {
            expect(path.basename(ok.filePath)).toBe('abcdef123456.md')
        } finally {
            cleanupPrivateTempDir(ok.dirPath)
        }

        const hugeTags = cliSchema.safeParse({
            msg: 'fix(cli): bound raw tags',
            impact: '0.5',
            confidence: '0.9',
            validation: 'passed',
            tags: ['a,'.repeat(40_000)],
        })
        expect(hugeTags.success).toBe(false)

        const hugeRelate = cliSchema.safeParse({
            msg: 'fix(cli): bound raw relate',
            impact: '0.5',
            confidence: '0.9',
            validation: 'passed',
            relate: ['1,'.repeat(40_000)],
        })
        expect(hugeRelate.success).toBe(false)

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass97-entry-'))
        try {
            const distDir = path.join(tmpDir, 'dist')
            const cmdDir = path.join(distDir, 'cli', 'commands')
            fs.mkdirSync(cmdDir, { recursive: true })
            fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'memory-journal-mcp' }), 'utf8')
            const cliJs = path.join(distDir, 'cli.js')
            const entryJs = path.join(cmdDir, 'entry.js')
            fs.writeFileSync(cliJs, '// cli\n', 'utf8')
            fs.writeFileSync(entryJs, 'export async function createEntryFromFileInProcess() { return 0 }\n', 'utf8')
            expect(resolveInProcessEntryModule({ command: 'node', prefixArgs: [cliJs] })).toBe(entryJs)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('AP1–AP2: bumps AUDIT_PROMPT_REVISION to 2026-11-25-audit-pass97 and embeds Pass 97 portable rules', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass115')

        const adapter = new DatabaseAdapter(':memory:', { projectRegistry: {} })
        try {
            await adapter.initialize()
            const cqRes = await getCodeQualityAuditPromptDefinition().handler(
                { target: 'src', copilot: 'false' },
                adapter
            )
            const cqText = cqRes.messages[0]?.content.text ?? ''
            expect(cqText).toContain('Prompt revision: 2026-11-26-audit-pass115')
            expect(cqText).toContain('-Sdeadbeef')
            expect(cqText).toContain('--filter-prod')
            expect(cqText).toContain('explore')
            expect(cqText).toContain('generalPurpose')
            expect(cqText).not.toMatch(/[A-Z]:\\Users\\/i)

            const secRes = await getSecurityAuditPromptDefinition().handler(
                { target: 'src', copilot: 'false' },
                adapter
            )
            const secText = secRes.messages[0]?.content.text ?? ''
            expect(secText).toContain('Prompt revision: 2026-11-26-audit-pass115')
            expect(secText).toContain('pre-split raw string length bounds')
            expect(secText).toContain('single-segment basename validation')
            expect(secText).toContain('--inter-hunk-context')
            expect(secText).toContain('explore')
            expect(secText).toContain('generalPurpose')
            expect(secText).not.toMatch(/[A-Z]:\\Users\\/i)
        } finally {
            adapter.close()
        }
    })
})
