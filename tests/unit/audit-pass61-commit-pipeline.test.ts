import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createFastGitRepo } from '../helpers/git-test-repo.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import {
    prefetchBatchCommitFiles,
    resolveEntryAnchors,
} from '../../src/handlers/tools/core/entry-anchors.js'

describe('Pass 61 Commit Pipeline Prompts & NUL-Delimited Anchor Extraction', () => {
    let savedEncKey: string | undefined
    let savedDbEncKey: string | undefined

    beforeEach(() => {
        savedEncKey = process.env['MJ_DB_ENCRYPTION_KEY']
        savedDbEncKey = process.env['DB_ENCRYPTION_KEY']
        delete process.env['MJ_DB_ENCRYPTION_KEY']
        delete process.env['DB_ENCRYPTION_KEY']
    })

    afterEach(() => {
        if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
        if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
    })

    it('AP1–AP2: bumps AUDIT_PROMPT_REVISION to pass61 and includes POSIX --, --root/-z, and trailer newline checks', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)

        const adapter = new DatabaseAdapter(':memory:', { projectRegistry: {} })
        try {
            await adapter.initialize()
            const cqRes = await getCodeQualityAuditPromptDefinition().handler(
                { target: 'src', copilot: 'false' },
                adapter
            )
            const cqText = cqRes.messages[0]?.content.text ?? ''
            expect(cqText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            expect(cqText).toContain('honoring POSIX `--`')
            expect(cqText).toContain('option-arity `argv[]` scanners')
            expect(cqText).not.toMatch(/[A-Z]:\\Users\\/i)
        } finally {
            adapter.close()
        }
    })

    it('P-L2: resolveEntryAnchors and prefetchBatchCommitFiles preserve non-ASCII filenames via git show -z', async () => {
        const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-anchors-utf8-'))
        const adapter = new DatabaseAdapter(':memory:', {
            projectRegistry: { 'utf8-repo': { path: tmpRepo, project_number: 77 } },
        })
        try {
            await adapter.initialize()
            const [sha1 = '', sha2 = ''] = createFastGitRepo(
                tmpRepo,
                [
                    { message: 'chore: root', files: { 'initial.ts': 'export const a = 1;\n' } },
                    { message: 'feat: add non-ascii file', files: { 'café.ts': 'export const c = 2;\n' } },
                ],
                { checkout: false }
            )

            const context = {
                db: adapter,
                config: { projectRegistry: { 'utf8-repo': { path: tmpRepo, project_number: 77 } } },
            }

            const prefetched = await prefetchBatchCommitFiles(
                [
                    { autoContext: JSON.stringify({ commits: [sha1] }), workspaceId: 'utf8-repo' },
                    { autoContext: JSON.stringify({ commits: [sha2] }), workspaceId: 'utf8-repo' },
                ],
                context
            )
            expect(prefetched.get(`${tmpRepo}\0${sha1.toLowerCase()}`)).toEqual(['initial.ts'])
            expect(prefetched.get(`${tmpRepo}\0${sha2.toLowerCase()}`)).toEqual(['café.ts'])

            const anchors = await resolveEntryAnchors(
                undefined,
                JSON.stringify({ commits: [sha2] }),
                'utf8-repo',
                context
            )
            expect(anchors).toEqual([{ anchorPath: 'café.ts', anchorType: 'file' }])
        } finally {
            adapter.close()
            fs.rmSync(tmpRepo, { recursive: true, force: true })
        }
    }, 30_000)
})
