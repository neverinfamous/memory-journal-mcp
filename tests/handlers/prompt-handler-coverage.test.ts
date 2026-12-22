/**
 * Prompt Handler Coverage Tests
 *
 * Tests for handlers/prompts/index.ts uncovered paths:
 * - getPrompt with unknown name
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getPrompts, getPrompt } from '../../src/handlers/prompts/index.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'

describe('Prompt Handlers - Coverage', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-prompts-cov.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        await db.initialize()
        // Seed entries for query tests
        db.createEntry({ content: 'Prompt test entry 1', tags: ['prompt-test'] })
        db.createEntry({ content: 'Prompt test entry 2', tags: ['prompt-test'] })
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // ========================================================================
    // getPrompts
    // ========================================================================

    describe('getPrompts', () => {
        it('should return all prompt definitions', () => {
            const prompts = getPrompts()
            expect(prompts.length).toBeGreaterThan(0)

            for (const p of prompts) {
                const prompt = p as { name: string; description: string }
                expect(typeof prompt.name).toBe('string')
                expect(typeof prompt.description).toBe('string')
            }
        })
    })

    // ========================================================================
    // getPrompt
    // ========================================================================

    describe('getPrompt', () => {
        it('should throw for unknown prompt name', () => {
            expect(() => getPrompt('nonexistent_prompt', {}, db)).toThrow(
                'Prompt not found: nonexistent_prompt'
            )
        })

        it('should throw ConfigurationError if teamDb is missing for team-session-summary', async () => {
            process.env['TEAM_AUTHOR'] = 'test-author'
            await expect(getPrompt('team-session-summary', {}, db)).rejects.toThrow(
                'Team database not configured'
            )
        })

        it('should return messages for a valid prompt', async () => {
            const prompts = getPrompts()
            const firstName = (prompts[0] as { name: string }).name
            const result = await getPrompt(firstName, { pr_number: '123' }, db)
            expect(result.messages).toBeDefined()
            expect(result.messages.length).toBeGreaterThan(0)
        })

        it('should cover all adversarial-* prompts in both default (copilot omitted) and copilot: "true" modes', async () => {
            const adversarialNames = [
                'adversarial-plan-review',
                'adversarial-audit-code-quality',
                'adversarial-audit-comments',
                'adversarial-audit-security',
                'adversarial-audit-performance',
                'adversarial-audit-seo',
                'adversarial-audit-skill',
                'adversarial-build-skill',
            ]

            for (const name of adversarialNames) {
                const defaultRes = await getPrompt(name, {}, db)
                const defaultText = defaultRes.messages[0]?.content.text ?? ''
                expect(defaultText).toContain('**Optional (Skip by default)**')
                expect(defaultText).toContain("opt-in (`copilot: 'true'`)")
                expect(defaultText).not.toContain('gh copilot -- -p')
                // Every adversarial audit/review prompt must be closed-loop (propose + apply).
                expect(defaultText).toContain('Closed-Loop Self-Improvement')
                expect(defaultText).toContain('AP1')
                expect(defaultText).toContain('AUDIT_PROMPT_REVISION')

                if (name === 'adversarial-plan-review') {
                    expect(defaultText).toContain('**Depth**: deep')
                }
                if (name === 'adversarial-audit-seo') {
                    expect(defaultText).toContain('deep multi-pass SEO audit')
                    expect(defaultText).toContain('At wrap-up, apply any user-approved')
                    expect(defaultText).not.toContain('memory://help/audit/{lang}')
                }
                if (name === 'adversarial-build-skill') {
                    expect(defaultText).toContain('At wrap-up, apply any user-approved `AP*`/`SK*`')
                    expect(defaultText).not.toContain('`AP*`/`SP*`')
                    expect(defaultText).not.toContain('and At wrap-up')
                }

                const enabledRes = await getPrompt(name, { copilot: 'true' }, db)
                const enabledText = enabledRes.messages[0]?.content.text ?? ''
                expect(enabledText).toContain('Run `gh copilot -- -p')
                expect(enabledText).not.toContain('**Optional (Skip by default)**')

                if (name === 'adversarial-audit-code-quality') {
                    expect(defaultText).toContain('code-quality-audit')
                    expect(defaultText).toContain('SCAN_OK scanned=')
                    expect(defaultText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
                    expect(defaultText).toContain('add an audit plan file to the repository')
                    expect(defaultText).not.toContain('docs/audits/')
                    expect(defaultText).not.toContain('Cursor canvas')
                    expect(defaultText).not.toContain('invoke_subagent')
                    expect(defaultText).not.toContain('bun path/to/commit.ts')
                    expect(enabledText).toContain('audit on {target}')
                }
                if (name === 'adversarial-audit-security') {
                    expect(defaultText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
                    expect(defaultText).toContain('ANSI/CSI scanners')
                    expect(defaultText).toContain('string-vs-object schema depth parity')
                    expect(defaultText).toContain('SECURITY.md')
                    expect(defaultText).not.toContain('invoke_subagent')
                    expect(defaultText).not.toContain('bun path/to/commit.ts')
                }
                if (
                    name === 'adversarial-audit-performance' ||
                    name === 'adversarial-audit-seo' ||
                    name === 'adversarial-audit-skill' ||
                    name === 'adversarial-build-skill'
                ) {
                    if (name === 'adversarial-audit-skill') {
                        expect(defaultText).toContain("host's read-only subagent tool")
                        expect(defaultText).toContain('Sequential Clarity & Retry Bounds')
                        expect(defaultText).toContain('bounded retry caps')
                    }
                    expect(defaultText).not.toContain('invoke_subagent')
                    expect(defaultText).not.toContain('bun path/to/commit.ts')
                }
            }
        })
    })
})
