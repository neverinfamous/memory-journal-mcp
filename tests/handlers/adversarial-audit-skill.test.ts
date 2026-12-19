import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getPrompt, getPrompts } from '../../src/handlers/prompts/index.js'

describe('adversarial-audit-skill prompt', () => {
    let db: DatabaseAdapter
    let tempDir: string

    beforeAll(async () => {
        tempDir = path.join(os.tmpdir(), `mj-skill-prompt-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tempDir, 'test.db'))
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('exposes closed-loop AP*/SK* self-improvement guidance portably', async () => {
        const promptMeta = getPrompts().find((p) => p.name === 'adversarial-audit-skill')
        expect(promptMeta?.description).toContain('closed-loop')

        const defaultRes = await getPrompt('adversarial-audit-skill', {}, db)
        const text = defaultRes.messages[0]?.content.text ?? ''

        expect(text).toContain('Closed-Loop Self-Improvement')
        expect(text).toContain('Closed-Loop Self-Improvement')
        expect(text).toContain('wrapped starter prompts')
        expect(text).toContain('AP1')
        expect(text).toContain('SK1')
        expect(text).toContain('adversarial-build-skill')
        expect(text).toContain('AUDIT_PROMPT_REVISION')
        expect(text).toContain("host's read-only subagent tool")
        expect(text).toContain('None needed')
        expect(text).toContain('**Optional (Skip by default)**')

        expect(text).toContain('executing automation/sidecar prompt')
        expect(text).toContain('interactive HITL')
        expect(text).toContain('repo-local workflow skills')
        expect(text).toContain('Subagent Lifecycle Safety')
        expect(text).toContain('detached-child cleanup')
        expect(text).toContain('Upstream / Third-Party Skill Scope (Tiered)')
        expect(text).toContain('upstream merge churn')
        expect(text).not.toContain('A-upstream')
        expect(text).not.toContain('preserveCustomizations')
        expect(text).not.toContain('pairStoredScope')
        expect(text).not.toContain('Detector 3 (complexity)')
        expect(text).not.toContain('C:\\Users')
        expect(text).not.toContain('invoke_subagent')
        expect(text).not.toContain('bun path/to/commit.ts')

        const buildRes = await getPrompt('adversarial-build-skill', {}, db)
        const buildText = buildRes.messages[0]?.content.text ?? ''
        expect(buildText).toContain('closed-loop self-improvement')
        expect(buildText).toContain('wrapped starter prompts')
        expect(buildText).toContain('executing automation/sidecar prompt')
        expect(buildText).toContain('Self-Improvement Proposals')
        expect(buildText).not.toContain('pairStoredScope')
        expect(buildText).not.toContain('C:\\Users')

        const copilotRes = await getPrompt('adversarial-audit-skill', { copilot: 'true' }, db)
        const copilotText = copilotRes.messages[0]?.content.text ?? ''
        expect(copilotText).toContain('Run `gh copilot -- -p')
        expect(copilotText).not.toContain('**Optional (Skip by default)**')
    })
})
